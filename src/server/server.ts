import type { ServerWebSocket } from "bun";
import { CHAT_ENGINES, type ChatEngine, findEngine } from "../runtime/engines.ts";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import pkg from "../../package.json" with { type: "json" };
import { loadConfig, saveConfig, type Config, type PermissionMode } from "../config.ts";
import { gitCheckpoints } from "../core/checkpoints-git.ts";
import { isMode, MODES } from "../core/modes.ts";
import { DEFAULT_MODELS } from "../models/defaults.ts";
import { renderRecipe } from "../core/recipes.ts";
import { findRecipe, listRecipes, removeRecipe, saveRecipe } from "../core/recipes-fs.ts";
import { deleteSession, getSessionMessages, listSessions, type Attachment } from "../core/session.ts";
import { fitFor, freeBytes } from "../models/disk.ts";
import { searchHf } from "../models/hf.ts";
import { diskUsage, gcApply, gcScan, listAll, removeModel, resolveSpec } from "../models/manager.ts";
import { listChoices } from "../models/select.ts";
import { listNotes, removeNote, writeNote, type Scope } from "../memory/memory.ts";
import { ensureDirs } from "../paths.ts";
import { addRoutine, listRoutines, removeRoutine, setRoutineEnabled } from "../orchestra/routines.ts";
import { createTask, decideApproval, listApprovals, listTasks, taskEvents, updateTask, type TaskStatus } from "../orchestra/tasks.ts";
import { findLlamaServer, serverState, startServer, stopServer } from "../runtime/llamacpp.ts";
import { ollamaAvailable } from "../runtime/ollama.ts";
import { addSkills, approveSkill, listSkills, removeSkill } from "../skills/skills.ts";
import appJs from "../web/app.js" with { type: "text" };
import indexHtmlBundle from "../web/index.html" with { type: "text" };
import styleCss from "../web/style.css" with { type: "text" };
import { hub, type HubMessage } from "./hub.ts";
import { MEDIA_KINDS } from "../media/catalog.ts";
import type { MakeRequest } from "../media/make.ts";
import { findSdServer } from "../media/sdcpp.ts";
import { listOutputs, mediaFile, mimeOf, removeOutput } from "../media/store.ts";
import modelViewerJs from "../web/vendor/model-viewer.min.js" with { type: "text" };

// Bun types .html imports as bundles; with type "text" it is the file's text.
const indexHtml = indexHtmlBundle as unknown as string;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);
const json = (data: unknown, status = 200) => Response.json(data, { status });
const bad = (msg: string, status = 400) => json({ error: msg }, status);

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const PREVIEW_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".glb": "model/gltf-binary",
  ".css": "text/css",
  ".js": "text/javascript",
  ".md": "text/plain",
  ".txt": "text/plain",
  ".json": "application/json",
};

export interface ServeOptions {
  host: string;
  port: number;
  token?: string;
  cwd: string;
  /** Lets the web pages in server.allowOrigins connect with this token (`lvw serve --allow-web`). */
  webToken?: string;
  allowOrigins?: string[];
}

export function createServer(opts: ServeOptions) {
  hub.defaultCwd = opts.cwd;
  const needAuth = Boolean(opts.token);
  const authed = (req: Request) => {
    if (!needAuth) return true;
    const header = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    const cookie = /(?:^|;\s*)lvw_token=([^;]+)/.exec(req.headers.get("cookie") ?? "")?.[1];
    const given = header ?? (cookie ? decodeURIComponent(cookie) : undefined);
    return Boolean(given && safeEqual(given, opts.token!));
  };
  // Without a token the server trusts loopback, so refuse what a web page could send: a foreign
  // Origin (cross-site requests, WebSockets) or a foreign Host (DNS rebinding).
  const sameOrigin = (req: Request) => {
    const host = req.headers.get("host") ?? "";
    if (!needAuth && !LOOPBACK.has(host.replace(/:\d+$/, "").replace(/^\[|\]$/g, ""))) return false;
    const origin = req.headers.get("origin");
    if (!origin) return true;
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  };
  // Connect mode: a page from an allowed origin (the LvW web UI) may call the API, but only with
  // the web token, even on loopback. Browsers can't set headers on WebSockets, so /ws takes ?token=.
  const allowOrigins = new Set(opts.allowOrigins ?? []);
  const webOrigin = (req: Request) => {
    const origin = req.headers.get("origin");
    return origin && allowOrigins.has(origin) && !sameOrigin(req) ? origin : undefined;
  };
  const webAuthed = (req: Request) => {
    if (!opts.webToken) return false;
    const header = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    const given = header ?? new URL(req.url).searchParams.get("token") ?? undefined;
    return Boolean(given && (safeEqual(given, opts.webToken) || (opts.token && safeEqual(given, opts.token))));
  };
  const cors = (origin: string, res: Response) => {
    res.headers.set("access-control-allow-origin", origin);
    res.headers.set("vary", "Origin");
    return res;
  };
  const preflight = (req: Request, origin: string) =>
    cors(
      origin,
      new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
          "access-control-allow-headers": "authorization, content-type",
          "access-control-max-age": "600",
          ...(req.headers.get("access-control-request-private-network") === "true" ? { "access-control-allow-private-network": "true" } : {}),
        },
      }),
    );
  const body = async <T>(req: Request) => (await req.json().catch(() => ({}))) as T;
  const guard =
    (fn: (req: Request & { params: Record<string, string> }) => Response | Promise<Response>) =>
    async (req: Request & { params: Record<string, string> }) => {
      const web = webOrigin(req);
      if (web) {
        if (req.method === "OPTIONS") return preflight(req, web);
        if (!opts.webToken) return cors(web, bad("This LvW-harness doesn't accept web connections. Start it with `lvw serve --allow-web`.", 403));
        if (!webAuthed(req)) return cors(web, bad("Wrong or missing token.", 401));
        try {
          return cors(web, await fn(req));
        } catch (err) {
          return cors(web, bad((err as Error).message, 500));
        }
      }
      if (!sameOrigin(req)) return bad("Cross-site request refused.", 403);
      if (!authed(req)) return bad("Log in first.", 401);
      try {
        return await fn(req);
      } catch (err) {
        return bad((err as Error).message, 500);
      }
    };
  // Object routes only answer the methods they list, so give every one a preflight answer.
  const withPreflight = <T extends Record<string, unknown>>(routes: T): T => {
    for (const v of Object.values(routes)) if (v && typeof v === "object" && !("OPTIONS" in v)) (v as Record<string, unknown>).OPTIONS = guard(() => new Response(null, { status: 204 }));
    return routes;
  };

  const server = Bun.serve<{ off?: () => void }>({
    hostname: opts.host,
    port: opts.port,
    idleTimeout: 120,
    routes: withPreflight({
      "/": () => new Response(indexHtml, { headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' data: blob:; media-src 'self' blob: data:; connect-src 'self' blob: data:; worker-src 'self' blob:; frame-src 'self'; style-src 'self' 'unsafe-inline'" } }),
      "/app.js": () => new Response(appJs, { headers: { "content-type": "text/javascript; charset=utf-8" } }),
      "/style.css": () => new Response(styleCss, { headers: { "content-type": "text/css; charset=utf-8" } }),
      "/vendor/model-viewer.min.js": () => new Response(modelViewerJs, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "max-age=86400" } }),
      "/media/*": guard((req) => {
        const rel = decodeURIComponent(new URL(req.url).pathname.slice("/media/".length));
        const p = mediaFile(rel);
        if (!p) return bad("No such file.", 404);
        return new Response(Bun.file(p), { headers: { "content-type": mimeOf(p), "content-security-policy": "sandbox; default-src 'none'", "x-content-type-options": "nosniff" } });
      }),
      "/api/media": guard(async () => {
        const { mediaStatus } = await import("../media/make.ts");
        return json({ catalog: await mediaStatus(), outputs: listOutputs(60), sdServer: Boolean(findSdServer()), uv: Boolean(Bun.which("uv")), jobs: [...hub.mediaJobs.values()].map(({ ctrl: _, ...j }) => j) });
      }),
      "/api/media/make": {
        POST: guard(async (req) => {
          const b = await body<MakeRequest & { image?: string; audio?: string }>(req);
          if (!MEDIA_KINDS.includes(b.kind as never) || b.kind === ("listen" as never)) return bad("kind must be image, video, speech, transcribe, music or 3d");
          const bytes = (s?: string) => (s ? new Uint8Array(Buffer.from(s.replace(/^data:[^,]*,/, ""), "base64")) : undefined);
          const num = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : Number(v));
          return json(
            hub.startMedia("make", {
              kind: b.kind,
              prompt: typeof b.prompt === "string" ? b.prompt : undefined,
              image: bytes(b.image),
              audio: bytes(b.audio),
              model: b.model || undefined,
              negative: b.negative || undefined,
              width: num(b.width),
              height: num(b.height),
              steps: num(b.steps),
              seed: num(b.seed),
              frames: num(b.frames),
              seconds: num(b.seconds),
              voice: b.voice || undefined,
              lyrics: b.lyrics || undefined,
              language: b.language || undefined,
              translate: Boolean(b.translate),
            }),
          );
        }),
      },
      "/api/media/pull": {
        POST: guard(async (req) => {
          const b = await body<{ id?: string }>(req);
          if (!b.id) return bad("id is required");
          if (!findSdServer() && b.id) {
            const { findEntry } = await import("../media/catalog.ts");
            if (findEntry(b.id)?.engine === "sdcpp") await (await import("../media/sdcpp.ts")).installSd();
          }
          return json(hub.startMedia("pull", b.id));
        }),
      },
      "/api/media/models/:id": {
        DELETE: guard(async (req) => {
          const { removeMedia } = await import("../media/make.ts");
          return json({ removed: await removeMedia(decodeURIComponent(req.params.id)) });
        }),
      },
      "/api/media/out/*": {
        DELETE: guard((req) => json({ removed: removeOutput(decodeURIComponent(new URL(req.url).pathname.slice("/api/media/out/".length))) })),
      },
      "/api/login": {
        POST: async (req: Request) => {
          if (!sameOrigin(req)) return bad("Cross-site request refused.", 403);
          const { token } = await body<{ token?: string }>(req);
          if (needAuth && !(token && safeEqual(token, opts.token!))) return bad("Wrong token.", 401);
          return new Response(JSON.stringify({ ok: true }), {
            headers: { "content-type": "application/json", "set-cookie": `lvw_token=${encodeURIComponent(token ?? "")}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${opts.host !== "127.0.0.1" ? "; Secure" : ""}` },
          });
        },
      },
      "/api/status": guard(async () => {
        const cfg = loadConfig();
        return json({ version: pkg.version, model: cfg.model, permissions: cfg.permissions, running: serverState(), free: freeBytes(ensureDirs().models), ollama: await ollamaAvailable(), cwd: opts.cwd, auth: needAuth });
      }),
      "/api/models": guard(async () => json(await listAll())),
      "/api/models/inspect": guard(async (req) => {
        const spec = new URL(req.url).searchParams.get("spec");
        if (!spec) return bad("spec is required");
        const r = await resolveSpec(spec);
        const ctx = loadConfig().llama.ctx;
        return json({ dir: r.dir, name: r.name, note: r.note, selected: r.selected.map((f) => f.path), choices: listChoices(r.available).map((ch) => ({ ...ch, fit: ch.size ? fitFor(ch.size, ctx).fit : undefined })) });
      }),
      "/api/models/search": guard(async (req) => json(await searchHf(new URL(req.url).searchParams.get("q") ?? "", 25))),
      "/api/models/pull": {
        POST: guard(async (req) => {
          const b = await body<{ spec?: string; pattern?: string; all?: boolean; name?: string }>(req);
          if (!b.spec) return bad("spec is required");
          const { ctrl: _, ...job } = hub.startPull(b.spec, b);
          return json(job);
        }),
      },
      "/api/jobs": guard(() => json(hub.listJobs())),
      "/api/jobs/:id/cancel": { POST: guard((req) => (hub.cancelJob(req.params.id), json({ ok: true }))) },
      "/api/models/stop": { POST: guard(async () => json({ stopped: await stopServer() })) },
      "/api/models/:name": {
        DELETE: guard(async (req) => {
          const r = await removeModel(decodeURIComponent(req.params.name));
          const cfg = loadConfig();
          if (cfg.model === r.name) {
            delete cfg.model;
            saveConfig(cfg);
          }
          return json(r);
        }),
      },
      "/api/models/:name/run": { POST: guard(async (req) => json(await startServer(decodeURIComponent(req.params.name)))) },
      "/api/models/:name/default": {
        POST: guard((req) => {
          const cfg = loadConfig();
          cfg.model = decodeURIComponent(req.params.name);
          saveConfig(cfg);
          return json({ model: cfg.model });
        }),
      },
      "/api/disk": guard(() => json(diskUsage())),
      "/api/gc": {
        GET: guard(() => json(gcScan())),
        POST: guard(() => json({ freed: gcApply(gcScan()) })),
      },
      "/api/sessions": guard(() => json(listSessions())),
      "/api/sessions/:id": {
        GET: guard((req) => json(getSessionMessages(req.params.id))),
        DELETE: guard(async (req) => {
          await hub.close(req.params.id);
          deleteSession(req.params.id);
          return json({ ok: true });
        }),
      },
      "/api/tasks": {
        GET: guard(() => json({ tasks: listTasks({ includeDone: true }), approvals: listApprovals() })),
        POST: guard(async (req) => {
          const b = await body<{ title?: string; description?: string }>(req);
          if (!b.title) return bad("title is required");
          const t = createTask({ title: b.title, description: b.description, owner: "you" });
          hub.emit({ type: "tasks" });
          return json(t);
        }),
      },
      "/api/tasks/:id": {
        GET: guard((req) => json(taskEvents(Number(req.params.id)))),
        PATCH: guard(async (req) => {
          const b = await body<{ status?: TaskStatus; note?: string }>(req);
          const t = updateTask(Number(req.params.id), b);
          hub.emit({ type: "tasks" });
          return json(t);
        }),
      },
      "/api/tasks/:id/run": {
        POST: guard(async (req) => {
          const b = await body<{ model?: string }>(req);
          void hub.runTask(Number(req.params.id), { model: b.model });
          return json({ ok: true });
        }),
      },
      "/api/approvals/:id": {
        POST: guard(async (req) => {
          const b = await body<{ approved?: boolean }>(req);
          const a = decideApproval(Number(req.params.id), Boolean(b.approved));
          hub.emit({ type: "tasks" });
          return json(a);
        }),
      },
      "/api/routines": {
        GET: guard(() => json(listRoutines())),
        POST: guard(async (req) => {
          const b = await body<{ name?: string; cron?: string; prompt?: string; cwd?: string }>(req);
          if (!b.name || !b.cron || !b.prompt) return bad("name, cron and prompt are required");
          return json(addRoutine(b.name, b.cron, b.prompt, b.cwd));
        }),
      },
      "/api/routines/:id": {
        DELETE: guard((req) => (removeRoutine(Number(req.params.id)), json({ ok: true }))),
        PATCH: guard(async (req) => {
          const b = await body<{ enabled?: boolean }>(req);
          setRoutineEnabled(Number(req.params.id), Boolean(b.enabled));
          return json({ ok: true });
        }),
      },
      "/api/memory": {
        GET: guard(() => json(listNotes(opts.cwd))),
        PUT: guard(async (req) => {
          const b = await body<{ name?: string; content?: string; scope?: Scope }>(req);
          if (!b.name || b.content === undefined) return bad("name and content are required");
          return json({ path: writeNote(b.name, b.content, b.scope ?? "global", opts.cwd) });
        }),
      },
      "/api/memory/:name": { DELETE: guard((req) => json({ path: removeNote(decodeURIComponent(req.params.name), opts.cwd) })) },
      "/api/skills": {
        GET: guard(() => json(listSkills(opts.cwd, true))),
        POST: guard(async (req) => {
          const b = await body<{ spec?: string }>(req);
          if (!b.spec) return bad("spec is required");
          return json(await addSkills(b.spec));
        }),
      },
      "/api/skills/:name/approve": { POST: guard((req) => json({ path: approveSkill(req.params.name) })) },
      "/api/skills/:name": { DELETE: guard((req) => json(removeSkill(decodeURIComponent(req.params.name), opts.cwd))) },
      "/api/defaults": guard(async () => {
        const { mediaStatus } = await import("../media/make.ts");
        const media = await mediaStatus().catch(() => []);
        const pulled = (await listAll()).map((m) => (m as { spec?: string }).spec ?? "");
        const nativeSize: Record<string, number> = { chat: 2.18, vision: 1.48 };
        return json(
          DEFAULT_MODELS.map((d) => {
            const isMedia = d.role !== "chat" && d.role !== "vision";
            const entry = isMedia ? media.find((e) => e.id === d.native) : undefined;
            return { ...d, spec: d.native, media: isMedia, sizeGB: entry?.sizeGB ?? nativeSize[d.role], installed: isMedia ? Boolean(entry?.ready) : pulled.some((p) => p.includes(d.repo)) };
          }),
        );
      }),
      "/api/modes": guard(() => {
        const cfg = loadConfig();
        return json({ modes: Object.values(MODES), current: cfg.mode, pinned: cfg.modes });
      }),
      "/api/settings": {
        GET: guard(() => {
          const cfg = loadConfig();
          // exo and ktransformers are only connected to, so they count as there.
          const installed = Object.fromEntries(CHAT_ENGINES.filter((e) => e !== "llama").map((e) => [e, e === "exo" || e === "kt" || Boolean(findEngine(e))]));
          return json({ mode: cfg.mode, modes: cfg.modes, checks: cfg.checks, critic: cfg.critic, visionModel: cfg.visionModel ?? null, model: cfg.model ?? null, engine: cfg.engine, engines: { ...installed, llama: Boolean(findLlamaServer()) } });
        }),
        PUT: guard(async (req) => {
          const b = await body<{ mode?: string; modes?: Config["modes"]; checks?: Partial<Config["checks"]>; critic?: Partial<Config["critic"]>; visionModel?: string | null; engine?: string }>(req);
          const cfg = loadConfig();
          if (b.mode !== undefined) {
            if (!isMode(b.mode)) return bad(`Unknown mode ${b.mode}`);
            cfg.mode = b.mode;
          }
          if (b.modes) cfg.modes = Object.fromEntries(Object.entries(b.modes).filter(([k]) => isMode(k))) as Config["modes"];
          if (b.checks) cfg.checks = { ...cfg.checks, ...b.checks, maxRounds: Math.max(1, Math.min(6, Number(b.checks.maxRounds ?? cfg.checks.maxRounds))) };
          if (b.critic) cfg.critic = { ...cfg.critic, ...b.critic };
          if (b.visionModel !== undefined) cfg.visionModel = b.visionModel || undefined;
          if (b.engine !== undefined) {
            if (!CHAT_ENGINES.includes(b.engine as ChatEngine)) return bad(`Unknown engine ${b.engine}`);
            cfg.engine = b.engine as ChatEngine;
          }
          saveConfig(cfg);
          return json({ ok: true });
        }),
      },
      "/api/checkpoints": guard(async (req) => {
        const store = gitCheckpoints(new URL(req.url).searchParams.get("cwd") || opts.cwd);
        return json(store ? await store.list(40) : []);
      }),
      "/api/checkpoints/diff": guard(async (req) => {
        const q = new URL(req.url).searchParams;
        const store = gitCheckpoints(q.get("cwd") || opts.cwd);
        if (!store) return bad("Checkpoints don't work in this folder.");
        return json({ diff: await store.diff(q.get("id") ?? "") });
      }),
      "/api/checkpoints/restore": {
        POST: guard(async (req) => {
          const b = await body<{ cwd?: string; id?: string }>(req);
          const store = gitCheckpoints(b.cwd || opts.cwd);
          if (!store || !b.id) return bad("Nothing to restore.");
          return json(await store.restore(b.id));
        }),
      },
      "/api/recipes": {
        GET: guard((req) => {
          const cwd = new URL(req.url).searchParams.get("cwd") || opts.cwd;
          return json(listRecipes(cwd).map((r) => ({ ...r, text: existsSync(r.path) ? readFileSync(r.path, "utf8") : "" })));
        }),
        PUT: guard(async (req) => {
          const b = await body<{ text?: string; scope?: "project" | "user"; cwd?: string }>(req);
          return json({ path: saveRecipe(String(b.text ?? ""), b.cwd || opts.cwd, b.scope === "project" ? "project" : "user") });
        }),
      },
      "/api/recipes/:name": {
        DELETE: guard((req) => json({ path: removeRecipe(decodeURIComponent(req.params.name), new URL(req.url).searchParams.get("cwd") || opts.cwd) })),
      },
      "/api/recipes/:name/render": {
        POST: guard(async (req) => {
          const b = await body<{ values?: Record<string, string>; cwd?: string }>(req);
          const r = findRecipe(decodeURIComponent(req.params.name), b.cwd || opts.cwd).recipe!;
          return json({ prompt: renderRecipe(r, b.values ?? {}), mode: r.mode ?? null, model: r.model ?? null });
        }),
      },
      "/api/compare": {
        POST: guard(async (req) => {
          const b = await body<{ prompt?: string; models?: string[] }>(req);
          if (!b.prompt || !b.models?.length) return bad("prompt and models are required");
          const { compareModels } = await import("./compare.ts");
          return json(await compareModels(b.prompt, b.models));
        }),
      },
      "/api/preview": guard((req) => {
        // Files the agent made, shown in a sandboxed iframe (open-design's live preview idea).
        const url = new URL(req.url);
        const cwd = url.searchParams.get("cwd") || opts.cwd;
        const p = resolve(cwd, url.searchParams.get("path") ?? "");
        const rel = relative(cwd, p);
        if (rel.startsWith("..") || isAbsolute(rel) || !existsSync(p) || !statSync(p).isFile()) return bad("Not a file in the working directory.", 404);
        return new Response(readFileSync(p), {
          headers: { "content-type": PREVIEW_TYPES[extname(p).toLowerCase()] ?? "application/octet-stream", "content-security-policy": "sandbox allow-scripts; default-src 'self' data: 'unsafe-inline'" },
        });
      }),
    }),
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/ws") {
        const web = webOrigin(req);
        if (web ? !webAuthed(req) : !sameOrigin(req)) return bad(web ? "Wrong or missing token." : "Cross-site request refused.", web ? 401 : 403);
        if (!web && !authed(req)) return bad("Log in first.", 401);
        if (srv.upgrade(req, { data: {} })) return undefined;
        return bad("WebSocket upgrade failed");
      }
      return bad("Not found", 404);
    },
    websocket: {
      maxPayloadLength: 32 * 1024 * 1024,
      open(ws: ServerWebSocket<{ off?: () => void }>) {
        ws.data.off = hub.on((m: HubMessage) => ws.send(JSON.stringify(m)));
      },
      close(ws) {
        ws.data.off?.();
      },
      async message(ws, raw) {
        let msg: { type: string; [k: string]: unknown };
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (msg.type === "chat") {
          hub
            .prompt({ agentMode: isMode(msg.agentMode) ? msg.agentMode : undefined, text: String(msg.text ?? ""), attachments: Array.isArray(msg.attachments) ? (msg.attachments as Attachment[]).filter((a) => typeof a?.data === "string" && typeof a?.mime === "string").slice(0, 8) : undefined, sessionId: msg.sessionId as string | undefined, model: (msg.model as string) || undefined, cwd: (msg.cwd as string) || undefined, permissions: (msg.permissions as PermissionMode) || undefined, mode: msg.mode === "research" ? "research" : "default" })
            .catch((err: Error) => ws.send(JSON.stringify({ type: "error", sessionId: msg.sessionId, error: err.message })));
        } else if (msg.type === "abort") hub.abort(String(msg.sessionId));
        else if (msg.type === "approve") hub.answer(String(msg.id), (msg.answer as "yes" | "no" | "always") ?? "no");
      },
    },
  });
  return server;
}

export async function serveCommand(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { host: { type: "string" }, port: { type: "string" }, cwd: { type: "string" }, "no-scheduler": { type: "boolean" }, "allow-web": { type: "boolean" } } });
  const cfg = loadConfig();
  const host = values.host ?? cfg.server.host;
  const port = Number(values.port ?? process.env.PORT ?? cfg.server.port);
  let token = process.env.LVW_TOKEN ?? cfg.server.token;
  if (!LOOPBACK.has(host) && !token) {
    // Never listen on the network without a login.
    token = randomBytes(24).toString("base64url");
    cfg.server.token = token;
    saveConfig(cfg);
    console.log(`Created a login token (saved in ${ensureDirs().config}):\n  ${token}\n`);
  }
  // Connect mode: the web UI (server.allowOrigins) may use this harness with its own token.
  let webToken = process.env.LVW_WEB_TOKEN ?? cfg.server.webToken;
  if (values["allow-web"] && !webToken) {
    webToken = randomBytes(24).toString("base64url");
    cfg.server.webToken = webToken;
    saveConfig(cfg);
  }
  const server = createServer({ host, port, token: LOOPBACK.has(host) ? process.env.LVW_TOKEN : token, cwd: values.cwd ?? process.cwd(), webToken: values["allow-web"] ? webToken : undefined, allowOrigins: cfg.server.allowOrigins });
  if (values["allow-web"] && webToken) {
    const local = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${server.port}`;
    console.log(`Web connections allowed from: ${cfg.server.allowOrigins.join(", ")}`);
    console.log(`Connect the web UI with this link (the token stays in your browser):\n  https://gitguy268.github.io/LvW-harness/webui/#connect=${encodeURIComponent(local)}&token=${webToken}\n`);
  }
  if (!values["no-scheduler"]) hub.startScheduler();
  console.log(`LvW web UI on http://${host === "0.0.0.0" ? "localhost" : host}:${server.port}  ${LOOPBACK.has(host) ? "(this machine only)" : "(login required)"}`);
}

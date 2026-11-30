import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform } from "node:os";
import { basename, dirname, join } from "node:path";
import { loadConfig } from "../config.ts";
import { modelPath } from "../models/manager.ts";
import { touchModel } from "../models/registry.ts";
import { isProjector } from "../models/select.ts";
import type { ModelRecord } from "../models/types.ts";
import { ensureDirs, paths } from "../paths.ts";
import { findFile, installRelease } from "./ghrelease.ts";
import { procState, startProc, stopProc } from "./proc.ts";
import pyengineSource from "./pyengine.py" with { type: "text" };

/**
 * Chat engines besides llama-server and Ollama. Each one runs a local OpenAI-style server:
 *   omni    omni.cpp (MIT): GGUF and ONNX; Llama and Qwen run on MLX on Apple silicon
 *   shimmy  shimmy (Apache-2.0), a pure-Rust GGUF server; tested by its authors on Qwen3 and Llama 3.2
 *   python  our pyengine.py in a uv venv: llama-cpp-python (MIT), or omni's Python binding;
 *           faster-whisper (MIT) for speech to text
 */
export type ChatEngine = "llama" | "omni" | "shimmy" | "python";
export const CHAT_ENGINES: ChatEngine[] = ["llama", "omni", "shimmy", "python"];
export type ExtraEngine = Exclude<ChatEngine, "llama">;

export const OMNI_REPO = "Gitguy268/omni.cpp";
export const OMNI_TAG = "latest"; // the rolling release; it carries libomni and, on macOS, MLX
export const SHIMMY_REPO = "Michael-A-Kuykendall/shimmy";
export const SHIMMY_TAG = "v2.6.7";

const root = (e: ExtraEngine) => join(ensureDirs().runtime, e);
const venv = () => join(root("python"), "venv");
const venvPython = () => (platform() === "win32" ? join(venv(), "Scripts", "python.exe") : join(venv(), "bin", "python"));
const exe = (name: string) => (platform() === "win32" ? `${name}.exe` : name);

function releasePattern(e: "omni" | "shimmy"): RegExp {
  const os = platform(), cpu = arch();
  if (e === "omni") {
    if (os === "darwin" && cpu === "arm64") return /^omni-macos-arm64\.tar\.gz$/;
    if (os === "linux") return cpu === "arm64" ? /^omni-linux-arm64\.tar\.gz$/ : /^omni-linux-x86_64\.tar\.gz$/;
    throw new Error(`omni has no build for ${os} ${cpu} yet. Build it from source and set engines.omni.binary.`);
  }
  if (os === "darwin" && cpu === "arm64") return /^shimmy-macos-arm64\.tar\.gz$/;
  if (os === "linux") return cpu === "arm64" ? /^shimmy-linux-arm64\.tar\.gz$/ : /^shimmy-linux-x86_64\.tar\.gz$/;
  if (os === "win32") return /^shimmy-windows-x86_64\.zip$/;
  throw new Error(`shimmy has no build for ${os} ${cpu}.`);
}

/** The engine's program: config path, LvW's install, then PATH. */
export function findEngine(e: ExtraEngine): string | undefined {
  const cfg = loadConfig().engines[e];
  if (cfg.binary && existsSync(cfg.binary)) return cfg.binary;
  if (e === "python") return existsSync(join(root("python"), "ready")) ? venvPython() : undefined;
  const own = findFile(root(e), exe(e));
  if (own) return own;
  if (e === "omni") return Bun.which("omni") ?? (existsSync("/opt/homebrew/bin/omni") ? "/opt/homebrew/bin/omni" : undefined);
  return Bun.which(e) ?? undefined;
}

function uv() {
  const p = Bun.which("uv");
  if (!p) throw new Error("The Python engine is installed with uv. Install it first: https://docs.astral.sh/uv/");
  return p;
}

async function run(argv: string[], env: Record<string, string>, onLine?: (s: string) => void) {
  const proc = Bun.spawn(argv, { env, stdout: "pipe", stderr: "pipe" });
  let tail = "";
  const pump = async (s: ReadableStream<Uint8Array>) => {
    for await (const chunk of s as unknown as AsyncIterable<Uint8Array>) {
      const t = new TextDecoder().decode(chunk);
      tail = (tail + t).slice(-2000);
      for (const line of t.split(/\r?\n/)) if (line.trim()) onLine?.(line.trim().slice(0, 160));
    }
  };
  await Promise.all([pump(proc.stdout), pump(proc.stderr)]);
  if ((await proc.exited) !== 0) throw new Error(`${argv.slice(0, 3).join(" ")} failed:\n${tail.split("\n").slice(-10).join("\n")}`);
}

const pyEnv = () => ({ ...(process.env as Record<string, string>), UV_PYTHON_INSTALL_DIR: join(paths().home, "sidecars", "python"), UV_LINK_MODE: "copy" });

/** Download (omni, shimmy) or set up (python) an engine. */
export async function installEngine(e: ExtraEngine, opts: { onProgress?: (done: number, total?: number) => void; onLine?: (s: string) => void } = {}): Promise<string> {
  if (e === "omni" || e === "shimmy") {
    const dir = await installRelease({
      repo: e === "omni" ? OMNI_REPO : SHIMMY_REPO,
      tag: e === "omni" ? OMNI_TAG : SHIMMY_TAG,
      pattern: releasePattern(e),
      root: root(e),
      executables: [exe(e)],
      onProgress: opts.onProgress,
    });
    const bin = findFile(dir, exe(e));
    if (!bin) throw new Error(`The ${e} download has no ${exe(e)}.`);
    return bin;
  }
  const dir = root("python");
  mkdirSync(dir, { recursive: true });
  rmSync(join(dir, "ready"), { force: true });
  opts.onLine?.("Making a Python environment…");
  await run([uv(), "venv", "--allow-existing", "--python", "3.12", venv()], pyEnv(), opts.onLine);
  opts.onLine?.("Installing llama-cpp-python and faster-whisper…");
  // llama-cpp-python's own wheel index has Metal (macOS) and CPU builds, so nothing compiles here.
  const index = platform() === "darwin" ? "https://abetlen.github.io/llama-cpp-python/whl/metal" : "https://abetlen.github.io/llama-cpp-python/whl/cpu";
  await run([uv(), "pip", "install", "--python", venvPython(), "--extra-index-url", index, "--only-binary", "llama-cpp-python", "llama-cpp-python", "faster-whisper"], pyEnv(), opts.onLine);
  writeFileSync(join(dir, "pyengine.py"), pyengineSource);
  writeFileSync(join(dir, "ready"), new Date().toISOString());
  return venvPython();
}

export function removeEngine(e: ExtraEngine) {
  rmSync(root(e), { recursive: true, force: true });
}

export interface EngineServer {
  engine: ExtraEngine;
  port: number;
  baseUrl: string;
  modelName: string;
  ctx: number;
  sees: boolean;
  hears: boolean;
}

async function post(url: string, body: unknown) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const json = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) throw new Error(json?.error?.message ?? `${url} returned ${res.status}`);
  return json;
}

/** Start an engine with a registry model (or reuse it). */
export async function startEngine(e: ExtraEngine, m: ModelRecord, opts: { ctx?: number; onStatus?: (s: string) => void } = {}): Promise<EngineServer> {
  if (!m.mainFile) throw new Error(`${m.name} is ${m.format}; ${e} needs a GGUF file.`);
  const bin = findEngine(e);
  if (!bin) throw new Error(`${e} isn't installed. Run \`lvw runtime install ${e}\`.`);
  const cfg = loadConfig();
  const ctx = opts.ctx ?? cfg.llama.ctx;
  const port = cfg.engines[e].port;
  const file = modelPath(m);
  const key = `${m.id}|${ctx}|${cfg.engines.python.backend}`;
  const label = `${m.name} on ${e}`;
  const base = `http://127.0.0.1:${port}`;
  let sees = false;
  let hears = false;
  if (e === "omni") {
    // omni serve keeps one model; it only loads from the folder it is given.
    await startProc("omni", { argv: [bin, "serve", "--port", String(port), "--models", dirname(file), ...cfg.engines.omni.args], port, key: `${dirname(file)}`, healthPath: "/v1/health", label: "omni", onStatus: opts.onStatus });
    // omni serve keeps one model: { loaded: { path, info } }. Load only when it's a different one.
    const listed = (await (await fetch(`${base}/v1/models`)).json()) as { loaded?: { path?: string; info?: Record<string, any> } | null };
    const projector = m.files.find(isProjector);
    const loaded = listed.loaded?.path && basename(listed.loaded.path) === basename(file);
    const info = loaded
      ? { info: listed.loaded!.info }
      : await post(`${base}/v1/load`, { path: basename(file), options: { ctx, ...(projector ? { mmproj: modelPath(m, projector) } : {}) } });
    const caps = info?.info?.capabilities ?? {};
    sees = Boolean(caps.vision);
    hears = Boolean(caps.audio_input);
  } else if (e === "shimmy") {
    await startProc("shimmy", { argv: [bin, "serve", "--model-path", file, "--bind", `127.0.0.1:${port}`, "--ctx", String(ctx), ...cfg.engines.shimmy.args], port, key, healthPath: "/v1/models", label, onStatus: opts.onStatus });
  } else {
    const script = join(root("python"), "pyengine.py");
    writeFileSync(script, pyengineSource); // keep it current with this LvW version
    const env: Record<string, string> = { ...(process.env as Record<string, string>) };
    if (cfg.engines.python.backend === "omni") {
      const omni = findEngine("omni");
      const lib = omni ? findFile(dirname(dirname(omni)), platform() === "darwin" ? "libomni.dylib" : "libomni.so") : undefined;
      if (!lib) throw new Error("engines.python.backend is omni, which needs omni installed: `lvw runtime install omni`.");
      env.OMNI_LIB = lib;
    }
    await startProc("pyengine", {
      argv: [bin, script, "--port", String(port), "--model", file, "--backend", cfg.engines.python.backend, "--ctx", String(ctx)],
      port,
      key,
      healthPath: "/health",
      env,
      label,
      onStatus: opts.onStatus,
    });
  }
  touchModel(m.id);
  // shimmy names the model itself; the others accept any name.
  let modelName = m.name;
  if (e === "shimmy") {
    const ids = ((await (await fetch(`${base}/v1/models`)).json()) as { data?: { id: string }[] }).data ?? [];
    modelName = ids[0]?.id ?? m.name;
  }
  return { engine: e, port, baseUrl: `${base}/v1`, modelName, ctx, sees, hears };
}

export async function stopEngine(e: ExtraEngine) {
  return stopProc(e === "python" ? "pyengine" : e);
}

export function engineRunning(e: ExtraEngine) {
  return procState(e === "python" ? "pyengine" : e);
}

import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { arch, homedir, platform } from "node:os";
import { basename, dirname, join } from "node:path";
import { loadConfig } from "../config.ts";
import { modelPath } from "../models/manager.ts";
import { touchModel } from "../models/registry.ts";
import { isProjector } from "../models/select.ts";
import type { ModelRecord } from "../models/types.ts";
import { ensureDirs, paths } from "../paths.ts";
import { findFile, installRelease } from "./ghrelease.ts";
import { procLog, procState, startProc, stopProc } from "./proc.ts";
import pyengineSource from "./pyengine.py" with { type: "text" };

/**
 * Chat engines besides llama-server and Ollama. Each one runs a local OpenAI-style server:
 *   omni    omni.cpp (MIT): GGUF and ONNX; Llama and Qwen run on MLX on Apple silicon
 *   shimmy  shimmy (Apache-2.0), a pure-Rust GGUF server; tested by its authors on Qwen3 and Llama 3.2
 *   python  our pyengine.py in a uv venv: llama-cpp-python (MIT), omni's Python binding, or
 *           AirLLM (Apache-2.0) for models bigger than memory; faster-whisper (MIT) for speech to text
 *   colibri colibri (Apache-2.0): runs very large MoE GGUFs from disk; its `coli` launcher is Python
 *   mistralrs mistral.rs (MIT): one Rust binary, GGUF
 * Engines with their own model catalog: LvW never hands them a file, the model id comes from
 * engines.<name>.model (or strata:<id>), picked from the engine's /v1/models.
 *   strata  Strata (MIT): its own Qwen packs; LvW starts a strata found on this computer
 *   exo     exo (Apache-2.0): attach to the exo app's API
 *   kt      ktransformers (Apache-2.0): attach to its server (Linux + NVIDIA)
 */
export type ChatEngine = "llama" | "omni" | "shimmy" | "python" | "colibri" | "mistralrs" | "strata" | "exo" | "kt";
export const CHAT_ENGINES: ChatEngine[] = ["llama", "omni", "shimmy", "python", "colibri", "mistralrs", "strata", "exo", "kt"];
export type ExtraEngine = Exclude<ChatEngine, "llama">;
export type CatalogEngine = "strata" | "exo" | "kt";
export type FileEngine = Exclude<ExtraEngine, CatalogEngine>;
export const CATALOG_ENGINES: CatalogEngine[] = ["strata", "exo", "kt"];
export const isCatalogEngine = (e: string): e is CatalogEngine => CATALOG_ENGINES.includes(e as CatalogEngine);

export const OMNI_REPO = "Gitguy268/omni.cpp";
export const OMNI_TAG = "latest"; // the rolling release; it carries libomni and, on macOS, MLX
export const SHIMMY_REPO = "Michael-A-Kuykendall/shimmy";
export const SHIMMY_TAG = "v2.6.7";
export const COLIBRI_REPO = "JustVugg/colibri";
export const COLIBRI_TAG = "v2.4.0";
export const MISTRALRS_REPO = "EricLBuehler/mistral.rs";
export const MISTRALRS_TAG = "v0.9.5";
/** sha256 of each pinned asset, checked on top of the digest GitHub reports. */
export const PINNED_SHA256: Record<string, string> = {
  "colibri-v2.4.0-macos-arm64.tar.gz": "987a337afdf6de744b5d47ca641457ae0431c8347b12bd51aed3fc9a9f0369ef",
  "colibri-v2.4.0-linux-x86_64.tar.gz": "0391c357e8100bdc45c31dfa90aca9968a8012fd359171c6fd174b49ce105a76",
  "colibri-v2.4.0-linux-aarch64.tar.gz": "42c12f1617d7b97e688c2f04a562769508c0fdaf6c65eca34103ecc6df84c3c8",
  "colibri-v2.4.0-windows-x86_64.zip": "7ca472458bb8770c10f3cc6aebda528a9af97e92fc5dcce2c547a831612a5bd0",
  "mistralrs-metal-aarch64-apple-darwin.tar.gz": "dcfb2e6c43692e391e3bfa8a0f1e3140447a492d5af0ae00731476eb67641815",
  "mistralrs-cpu-x86_64-unknown-linux-gnu.tar.gz": "9b542da90b6541abd599ff275e3246fa6e144885bdcd67d1f0aefdba1729f7b5",
  "mistralrs-cpu-aarch64-unknown-linux-gnu.tar.gz": "760f10bf201a1b26ce6b1caa6cd9f09b091f7ba3252af40493975ab50312ec1a",
  "mistralrs-cpu-x86_64-pc-windows-msvc.zip": "64d567c299a5c97ef265aa0362649aafb968af47706810df640f74fe8ea4702a",
};

const root = (e: FileEngine) => join(ensureDirs().runtime, e);
const venv = () => join(root("python"), "venv");
const venvPython = () => (platform() === "win32" ? join(venv(), "Scripts", "python.exe") : join(venv(), "bin", "python"));
const exe = (name: string) => (platform() === "win32" ? `${name}.exe` : name);

type Downloaded = "omni" | "shimmy" | "colibri" | "mistralrs";
const RELEASES: Record<Downloaded, { repo: string; tag: string }> = {
  omni: { repo: OMNI_REPO, tag: OMNI_TAG },
  shimmy: { repo: SHIMMY_REPO, tag: SHIMMY_TAG },
  colibri: { repo: COLIBRI_REPO, tag: COLIBRI_TAG },
  mistralrs: { repo: MISTRALRS_REPO, tag: MISTRALRS_TAG },
};
/** The program each download is run through. colibri's `coli` is a Python script beside the engine. */
const program = (e: Downloaded) => (e === "colibri" ? "coli" : exe(e));

export function releasePattern(e: Downloaded, os: string = platform(), cpu: string = arch()): RegExp {
  if (e === "colibri") {
    if (os === "darwin" && cpu === "arm64") return /^colibri-v2\.4\.0-macos-arm64\.tar\.gz$/;
    if (os === "linux") return cpu === "arm64" ? /^colibri-v2\.4\.0-linux-aarch64\.tar\.gz$/ : /^colibri-v2\.4\.0-linux-x86_64\.tar\.gz$/;
    if (os === "win32" && cpu === "x64") return /^colibri-v2\.4\.0-windows-x86_64\.zip$/;
    throw new Error(`colibri has no build for ${os} ${cpu}.`);
  }
  if (e === "mistralrs") {
    if (os === "darwin" && cpu === "arm64") return /^mistralrs-metal-aarch64-apple-darwin\.tar\.gz$/;
    if (os === "linux") return cpu === "arm64" ? /^mistralrs-cpu-aarch64-unknown-linux-gnu\.tar\.gz$/ : /^mistralrs-cpu-x86_64-unknown-linux-gnu\.tar\.gz$/;
    if (os === "win32" && cpu === "x64") return /^mistralrs-cpu-x86_64-pc-windows-msvc\.zip$/;
    throw new Error(`mistral.rs has no build for ${os} ${cpu}.`);
  }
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

/** The engine's program: config path, LvW's install, then PATH. Attach-only engines have none. */
export function findEngine(e: ExtraEngine): string | undefined {
  if (e === "exo" || e === "kt") return undefined;
  const cfg = loadConfig().engines[e];
  if (cfg.binary && existsSync(cfg.binary)) return cfg.binary;
  if (e === "python") return existsSync(join(root("python"), "ready")) ? venvPython() : undefined;
  if (e === "strata") {
    const home = join(homedir(), ".local", "bin", exe("strata")); // where Strata's install.sh puts it
    return Bun.which("strata") ?? (existsSync(home) ? home : undefined);
  }
  const own = findFile(root(e), program(e));
  if (own) return own;
  if (e === "omni") return Bun.which("omni") ?? (existsSync("/opt/homebrew/bin/omni") ? "/opt/homebrew/bin/omni" : undefined);
  return Bun.which(program(e)) ?? undefined;
}

/** What this computer lacks to run an engine, or undefined. */
export function engineNeeds(e: ExtraEngine): string | undefined {
  if (e === "colibri") {
    if (!Bun.which("python3") && !Bun.which("python")) return "Python 3 (colibri's `coli` launcher is a Python script)";
    if (platform() === "darwin" && !existsSync("/opt/homebrew/opt/libomp/lib/libomp.dylib") && !existsSync("/usr/local/opt/libomp/lib/libomp.dylib")) return "libomp: run `brew install libomp` once";
  }
  if (e === "strata" && !findEngine("strata")) return "Strata, installed with its own installer from https://github.com/Niko1221/Strata";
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
  if (e === "strata") throw new Error("LvW doesn't download Strata: it installs itself and updates on its own. Get it from https://github.com/Niko1221/Strata, then LvW finds `strata`.");
  if (e === "exo" || e === "kt") throw new Error(`${e} isn't installed by LvW: start its server yourself and LvW connects to engines.${e}.baseUrl.`);
  if (e !== "python") {
    const dir = await installRelease({
      ...RELEASES[e],
      pattern: releasePattern(e),
      root: root(e),
      executables: e === "colibri" ? ["coli", "colibri"] : [exe(e)],
      pinned: e === "colibri" || e === "mistralrs" ? PINNED_SHA256 : undefined, // omni is a rolling release; shimmy keeps GitHub's digest
      onProgress: opts.onProgress,
    });
    const bin = findFile(dir, program(e));
    if (!bin) throw new Error(`The ${e} download has no ${program(e)}.`);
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
  if (loadConfig().engines.python.backend === "airllm") {
    opts.onLine?.("Installing AirLLM (torch and transformers, a few GB)…");
    // On macOS AirLLM runs on MLX, which it doesn't list as a dependency.
    await run([uv(), "pip", "install", "--python", venvPython(), "airllm", ...(platform() === "darwin" ? ["mlx"] : [])], pyEnv(), opts.onLine);
  }
  writeFileSync(join(dir, "pyengine.py"), pyengineSource);
  writeFileSync(join(dir, "ready"), new Date().toISOString());
  return venvPython();
}

export function removeEngine(e: ExtraEngine) {
  if (isCatalogEngine(e)) return; // LvW installs none of these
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
export async function startEngine(e: FileEngine, m: ModelRecord, opts: { ctx?: number; onStatus?: (s: string) => void } = {}): Promise<EngineServer> {
  const cfg = loadConfig();
  // AirLLM loads a Hugging Face folder (safetensors) layer by layer; every other engine runs a GGUF.
  const airllm = e === "python" && cfg.engines.python.backend === "airllm";
  if (airllm ? m.format !== "safetensors" : !m.mainFile) throw new Error(`${m.name} is ${m.format}; ${e}${airllm ? " with AirLLM needs a safetensors model" : " needs a GGUF file"}.`);
  const bin = findEngine(e);
  if (!bin) throw new Error(`${e} isn't installed. Run \`lvw runtime install ${e}\`.`);
  const need = engineNeeds(e);
  if (need) throw new Error(`${e} needs ${need}.`);
  const ctx = opts.ctx ?? cfg.llama.ctx;
  const port = cfg.engines[e].port;
  const file = airllm ? join(ensureDirs().models, m.dir) : modelPath(m);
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
  } else if (e === "colibri") {
    const python = (Bun.which("python3") ?? Bun.which("python"))!;
    const dir = join(root("colibri"), "models", `${m.id}.colibri`);
    // `coli import` writes the GGUF's absolute path into the folder, so import again whenever a
    // different model (or a moved models folder) starts. It links, so it takes under a second.
    if (procState("colibri")?.key !== key) {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dirname(dir), { recursive: true });
      const r = Bun.spawnSync([python, bin, "import", file, "--out", dir]);
      if (r.exitCode !== 0) throw new Error(`colibri couldn't import ${m.name}:\n${(r.stderr.toString() || r.stdout.toString()).trim().split("\n").slice(-5).join("\n")}`);
    }
    await startProc("colibri", { argv: [python, bin, "serve", "--model", dir, "--host", "127.0.0.1", "--port", String(port), "--model-id", m.name, ...cfg.engines.colibri.args], port, key, healthPath: "/v1/models", label, onStatus: opts.onStatus });
  } else if (e === "mistralrs") {
    // mistral.rs listens on 0.0.0.0 unless told otherwise.
    await startProc("mistralrs", { argv: [bin, "--token-source", "none", "serve", "--host", "127.0.0.1", "-p", String(port), "-m", dirname(file), "-f", basename(file), ...cfg.engines.mistralrs.args], port, key, healthPath: "/v1/models", label, onStatus: opts.onStatus });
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
  // shimmy names the model itself and mistral.rs calls it "default"; the others accept any name.
  let modelName = e === "mistralrs" ? "default" : m.name;
  if (e === "shimmy") {
    const ids = ((await (await fetch(`${base}/v1/models`)).json()) as { data?: { id: string }[] }).data ?? [];
    modelName = ids[0]?.id ?? m.name;
  }
  return { engine: e, port, baseUrl: `${base}/v1`, modelName, ctx, sees, hears };
}

const strataMark = () => join(ensureDirs().runtime, "strata-started.json");

async function modelIds(base: string): Promise<string[] | undefined> {
  try {
    const res = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return undefined;
    return (((await res.json()) as { data?: { id: string }[] }).data ?? []).map((d) => d.id);
  } catch {
    return undefined;
  }
}

/** Where an engine with its own catalog answers: Strata on its port here, exo and ktransformers at their configured URL. */
export function catalogBase(e: CatalogEngine) {
  const cfg = loadConfig().engines;
  return (e === "strata" ? `http://127.0.0.1:${cfg.strata.port}` : cfg[e].baseUrl).replace(/\/+$/, "");
}

/**
 * Use an engine that runs only its own models. Strata is started if it isn't serving yet (never with
 * `--yes`: a missing model pack is downloaded by the user, not by LvW); exo and ktransformers must
 * already be running. The model id must be one the engine lists.
 */
export async function connectEngine(e: CatalogEngine, model?: string, opts: { onStatus?: (s: string) => void } = {}): Promise<EngineServer> {
  const cfg = loadConfig();
  const base = catalogBase(e);
  let ids = await modelIds(base);
  if (!ids && e === "strata") {
    const bin = findEngine("strata");
    if (!bin) throw new Error(`strata needs ${engineNeeds("strata")}.`);
    opts.onStatus?.("Starting Strata…");
    const fd = openSync(procLog("strata"), "w");
    const proc = Bun.spawn([bin, "launch", "--access", "local", "--port", String(cfg.engines.strata.port), "--no-tui", ...cfg.engines.strata.args], { stdin: "ignore", stdout: fd, stderr: fd });
    writeFileSync(strataMark(), JSON.stringify({ port: cfg.engines.strata.port }));
    let code: number | undefined;
    proc.exited.then((c) => (code = c));
    const deadline = Date.now() + 10 * 60_000;
    // `strata launch --no-tui` returns once its server runs on its own, so exit 0 means keep waiting.
    while (!(ids = await modelIds(base)) && Date.now() < deadline) {
      if (code !== undefined && code !== 0) {
        rmSync(strataMark(), { force: true });
        throw new Error(`Strata didn't start. If it has no model pack yet, run \`strata launch\` once yourself to pick and download one. Last log lines:\n${readFileSync(procLog("strata"), "utf8").split("\n").slice(-12).join("\n")}`);
      }
      await Bun.sleep(1000);
    }
    if (!ids) throw new Error(`Strata didn't answer on ${base} in 10 minutes. See ${procLog("strata")}.`);
  }
  if (!ids) throw new Error(e === "exo" ? `exo isn't running at ${base}. Start the exo app (or \`uv run exo\`), or set engines.exo.baseUrl.` : `ktransformers isn't running at ${base}. It runs on Linux with an NVIDIA GPU; start its server and set engines.kt.baseUrl.`);
  const want = model ?? cfg.engines[e].model;
  if (!want) throw new Error(`Pick a ${e} model: \`lvw config set engines.${e}.model '"<id>"'\`, or use ${e}:<id>. It has: ${ids.join(", ") || "none"}.`);
  if (!ids.includes(want)) throw new Error(`${e} has no model "${want}". It has: ${ids.join(", ") || "none"}.`);
  return { engine: e, port: Number(new URL(base).port), baseUrl: `${base}/v1`, modelName: want, ctx: cfg.llama.ctx, sees: false, hears: false };
}

export async function stopEngine(e: ExtraEngine) {
  if (e === "strata") {
    // Only a Strata that LvW started is stopped; one you started yourself keeps running.
    const bin = findEngine("strata");
    if (!existsSync(strataMark()) || !bin) return false;
    Bun.spawnSync([bin, "launch", "--stop"]);
    rmSync(strataMark(), { force: true });
    return true;
  }
  if (e === "exo" || e === "kt") return false;
  return stopProc(e === "python" ? "pyengine" : e);
}

export function engineRunning(e: ExtraEngine) {
  if (e === "strata") return existsSync(strataMark()) ? (JSON.parse(readFileSync(strataMark(), "utf8")) as { port: number }) : undefined;
  if (e === "exo" || e === "kt") return undefined;
  return procState(e === "python" ? "pyengine" : e);
}

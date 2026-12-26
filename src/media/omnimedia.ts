import { basename, dirname, join } from "node:path";
import { arch, platform } from "node:os";
import { loadConfig } from "../config.ts";
import { findEngine } from "../runtime/engines.ts";
import { paths } from "../paths.ts";
import { startProc, stopProc } from "../runtime/proc.ts";
import pyengineSource from "../runtime/pyengine.py" with { type: "text" };
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";

/**
 * Media through omni.cpp's server (speech to text, text to speech, images), and speech to text
 * through faster-whisper in the Python engine. Both are separate processes from the chat engines,
 * so a chat model and a media model can be loaded at the same time.
 */
const OMNI_PROC = "omni-media";
const PY_PROC = "pyengine-whisper";

/** media.ane is on and this computer has a Neural Engine: every Apple silicon Mac does. */
export const useAne = () => loadConfig().media.ane && platform() === "darwin" && arch() === "arm64";

/** Where whisper.cpp looks for a model's Neural Engine file: name-q4_1.gguf goes with name-encoder.mlmodelc. */
export const coremlEncoder = (model: string) => `${model.replace(/\.[^./]+$/, "").replace(/-q\d_\w$/, "")}-encoder.mlmodelc`;

/** The zip holds one folder, named after whisper.cpp's own copy of the model. */
export async function unpackEncoder(zip: string, dest: string) {
  const tmp = `${dest}.unpacking`;
  rmSync(tmp, { recursive: true, force: true });
  try {
    const p = Bun.spawn(["/usr/bin/ditto", "-xk", zip, tmp], { stderr: "pipe" });
    if ((await p.exited) !== 0) throw new Error(`Couldn't unpack ${zip}: ${(await new Response(p.stderr).text()).trim()}`);
    renameSync(join(tmp, basename(zip, ".zip")), dest);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(zip, { force: true });
  }
}

async function call(url: string, init: RequestInit, signal?: AbortSignal) {
  const res = await fetch(url, { ...init, signal });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new Error(body.error?.message ?? `${url} returned ${res.status}`);
  }
  return res;
}

/** Start omni serve for this model's folder (or reuse it) and make sure the model is the loaded one. */
async function omniReady(model: string, mmproj: string | undefined, onStatus?: (s: string) => void, ane = false) {
  const bin = findEngine("omni");
  if (!bin) throw new Error("omni isn't installed. Run `lvw runtime install omni`.");
  const port = loadConfig().media.omniPort;
  const base = `http://127.0.0.1:${port}`;
  await startProc(OMNI_PROC, { argv: [bin, "serve", "--port", String(port), "--models", dirname(model)], port, key: `${dirname(model)}${ane ? "|ane" : ""}`, healthPath: "/v1/health", label: "omni", onStatus });
  const listed = (await (await fetch(`${base}/v1/models`)).json()) as { loaded?: { path?: string } | null };
  if (!listed.loaded?.path || basename(listed.loaded.path) !== basename(model)) {
    onStatus?.(`Loading ${basename(model)}…`);
    await call(`${base}/v1/load`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: basename(model), options: { ...(mmproj ? { mmproj } : {}), ...(ane ? { ane } : {}) } }) });
  }
  return base;
}

export async function omniTranscribe(model: string, wav: Uint8Array, opts: { language?: string; signal?: AbortSignal; onStatus?: (s: string) => void } = {}) {
  const ane = useAne() && existsSync(coremlEncoder(model));
  if (useAne() && !ane) opts.onStatus?.("media.ane is on, but this model's Neural Engine file is missing: run `lvw media pull` for it again.");
  const base = await omniReady(model, undefined, opts.onStatus, ane);
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "audio.wav");
  if (opts.language) form.append("language", opts.language);
  const res = await call(`${base}/v1/audio/transcriptions`, { method: "POST", body: form }, opts.signal);
  return ((await res.json()) as { text: string }).text.trim();
}

export async function omniSpeak(model: string, mmproj: string | undefined, text: string, opts: { voice?: string; signal?: AbortSignal; onStatus?: (s: string) => void } = {}) {
  const base = await omniReady(model, mmproj, opts.onStatus);
  opts.onStatus?.("Speaking…");
  const res = await call(`${base}/v1/audio/speech`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: text, voice: opts.voice }) }, opts.signal);
  return new Uint8Array(await res.arrayBuffer());
}

export async function omniImage(model: string, req: { prompt: string; width?: number; height?: number; steps?: number; seed?: number; negative?: string }, opts: { signal?: AbortSignal; onStatus?: (s: string) => void } = {}) {
  const base = await omniReady(model, undefined, opts.onStatus);
  opts.onStatus?.("Drawing…");
  const body = { prompt: req.prompt, size: `${req.width ?? 512}x${req.height ?? 512}`, steps: req.steps, seed: req.seed, negative: req.negative };
  const res = await call(`${base}/v1/images/generations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, opts.signal);
  const b64 = ((await res.json()) as { data: { b64_json: string }[] }).data[0].b64_json;
  return new Uint8Array(Buffer.from(b64, "base64"));
}

/** faster-whisper on the CPU (CTranslate2 int8) via pyengine.py; folder = a CTranslate2 model folder. */
export async function fasterWhisperTranscribe(folder: string, wav: Uint8Array, opts: { language?: string; signal?: AbortSignal; onStatus?: (s: string) => void } = {}) {
  const py = findEngine("python");
  if (!py) throw new Error("The Python engine isn't installed. Run `lvw runtime install python`.");
  const port = loadConfig().media.pyWhisperPort;
  const script = join(paths().home, "runtime", "python", "pyengine.py");
  writeFileSync(script, pyengineSource); // keep it current with this LvW version
  await startProc(PY_PROC, { argv: [py, script, "--port", String(port), "--whisper", folder], port, key: folder, healthPath: "/health", label: "faster-whisper", onStatus: opts.onStatus });
  opts.onStatus?.("Listening…");
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "audio.wav");
  if (opts.language) form.append("language", opts.language);
  const res = await call(`http://127.0.0.1:${port}/v1/audio/transcriptions`, { method: "POST", body: form }, opts.signal);
  return ((await res.json()) as { text: string }).text.trim();
}

export async function stopOmniMedia() {
  await stopProc(OMNI_PROC);
  await stopProc(PY_PROC);
}

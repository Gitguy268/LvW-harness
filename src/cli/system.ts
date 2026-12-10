import { defaultFor } from "../models/defaults.ts";
import { existsSync, rmSync } from "node:fs";
import { totalmem } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig, setConfigValue } from "../config.ts";
import { getToken, setToken, type Service } from "../credentials.ts";
import { formatBytes, freeBytes } from "../models/disk.ts";
import { listModels } from "../models/registry.ts";
import { ensureDirs, paths } from "../paths.ts";
import { catalogBase, CHAT_ENGINES, type ChatEngine, COLIBRI_TAG, engineNeeds, engineRunning, type ExtraEngine, findEngine, installEngine, isCatalogEngine, MISTRALRS_TAG, removeEngine, SHIMMY_TAG, stopEngine } from "../runtime/engines.ts";
import { findLlamaServer, installLlama, installedBuilds, latestBuildTag, serverState } from "../runtime/llamacpp.ts";
import { ollamaAvailable } from "../runtime/ollama.ts";
import { askSecret, c, confirm, fail, progressBar, table } from "./ui.ts";

const EXTRA: ExtraEngine[] = ["omni", "shimmy", "python", "colibri", "mistralrs", "strata", "exo", "kt"];
const isExtra = (s?: string): s is ExtraEngine => EXTRA.includes(s as ExtraEngine);

export async function runtimeCommand(argv: string[]) {
  const [cmd, ...rest] = argv;
  if ((cmd === "install" || cmd === "update") && isExtra(rest[0])) {
    const bar = progressBar();
    const bin = await installEngine(rest[0], { onProgress: (d, t) => bar.update(rest[0], d, t ?? 0), onLine: (l) => console.log(c.dim(l)) });
    bar.end();
    return console.log(`${c.green("installed")} ${rest[0]}  ${c.dim(bin)}`);
  }
  if (cmd === "rm" && isExtra(rest[0])) {
    await stopEngine(rest[0]);
    removeEngine(rest[0]);
    return console.log(`removed LvW's ${rest[0]}`);
  }
  switch (cmd) {
    case "install": {
      const variant = rest.find((a) => a.startsWith("--variant="))?.split("=")[1];
      const tag = rest.find((a) => a.startsWith("--tag="))?.split("=")[1];
      const bar = progressBar();
      const r = await installLlama({ tag, variant, onProgress: (d, t) => bar.update("llama.cpp", d, t ?? 0) });
      bar.end();
      console.log(`${c.green("installed")} llama.cpp ${r.tag}  ${c.dim(r.server)}`);
      return;
    }
    case "update": {
      const latest = await latestBuildTag();
      if (installedBuilds()[0] === latest) return console.log(`llama.cpp ${latest} is the newest build.`);
      return runtimeCommand(["install", `--tag=${latest}`]);
    }
    case "rm": {
      const dir = join(ensureDirs().runtime, "llama.cpp");
      rmSync(dir, { recursive: true, force: true });
      console.log("removed LvW's llama.cpp builds");
      return;
    }
    default: {
      const bin = findLlamaServer();
      const s = serverState();
      console.log(`llama-server  ${bin ? c.green(bin) : c.yellow("not installed (lvw runtime install)")}`);
      console.log(`running       ${s ? `${s.modelName} on :${s.port} (pid ${s.pid})` : c.dim("no")}`);
      console.log(`ollama        ${(await ollamaAvailable()) ? c.green(loadConfig().ollamaUrl) : c.dim("not running")}`);
      for (const e of EXTRA) {
        const run = engineRunning(e);
        if (e === "exo" || e === "kt") {
          console.log(`${e.padEnd(14)}${c.dim(`connects to ${catalogBase(e)}`)}`);
          continue;
        }
        const bin = findEngine(e);
        const need = bin && engineNeeds(e);
        const missing = e === "strata" ? "not found (install it from github.com/Niko1221/Strata)" : `not installed (lvw runtime install ${e})`;
        console.log(`${e.padEnd(14)}${bin ? c.green(bin) : c.dim(missing)}${need ? c.yellow(`  needs ${need}`) : ""}${run ? `  running on :${run.port}` : ""}`);
      }
    }
  }
}

export async function engineCommand(argv: string[]) {
  const [cmd, name] = argv;
  if (cmd === "use") {
    if (!CHAT_ENGINES.includes(name as ChatEngine)) fail(`lvw engine use ${CHAT_ENGINES.join("|")}`);
    if (name !== "llama" && !isCatalogEngine(name) && !findEngine(name as ExtraEngine)) console.log(c.yellow(`${name} isn't installed yet: lvw runtime install ${name}`));
    if (isCatalogEngine(name)) console.log(c.dim(`${name} runs its own models: set engines.${name}.model, or use ${name}:<id> as the model`));
    setConfigValue("engine", JSON.stringify(name));
    return console.log(`${c.green("ok")} downloaded models now run on ${name}`);
  }
  const current = loadConfig().engine;
  const about: Record<ChatEngine, string> = {
    llama: "llama.cpp's llama-server",
    omni: "omni.cpp: GGUF and ONNX, MLX on Apple silicon",
    shimmy: `shimmy ${SHIMMY_TAG} (Rust); tested by its authors on Qwen3 and Llama 3.2`,
    python: `Python: ${{ omni: "omni.cpp's binding", airllm: "AirLLM (layer by layer, for models bigger than memory)", "llama-cpp": "llama-cpp-python" }[loadConfig().engines.python.backend]}, faster-whisper for speech`,
    colibri: `colibri ${COLIBRI_TAG}: big MoE GGUFs streamed from disk`,
    mistralrs: `mistral.rs ${MISTRALRS_TAG} (Rust), GGUF`,
    strata: "Strata: its own Qwen packs, started from your strata install",
    exo: `exo: connects to ${catalogBase("exo")}`,
    kt: `ktransformers: connects to ${catalogBase("kt")} (Linux + NVIDIA)`,
  };
  table(
    CHAT_ENGINES.map((e) => [
      e === current ? c.green("*") : " ",
      e,
      e === "llama" ? (findLlamaServer() ? "installed" : "not installed") : e === "exo" || e === "kt" ? "connect" : findEngine(e) ? "installed" : "not installed",
      about[e],
    ]),
  );
  console.log(c.dim("lvw engine use <name> switches; omni:<model>, colibri:<model>, py:<model> … picks one for a single model; strata:<id>, exo:<id>, kt:<id> use that engine's own model."));
}

export async function loginCommand(argv: string[], logout = false) {
  const service = argv[0] as Service;
  if (!["hf", "gh", "gl", "telegram", "openai", "replicate"].includes(service)) fail(`lvw ${logout ? "logout" : "login"} hf|gh|gl|telegram|openai|replicate`);
  if (logout) {
    setToken(service, undefined);
    return console.log(`removed the ${service} token`);
  }
  const where = {
    hf: "Create a read-only token at https://huggingface.co/settings/tokens",
    gh: "Create a read-only token at https://github.com/settings/tokens",
    gl: "Create a read-only token at https://gitlab.com/-/user_settings/personal_access_tokens",
    telegram: "Create a bot with @BotFather in Telegram and paste its token",
    openai: "An API key for OpenAI or any OpenAI-compatible server (set media.api.openai.baseUrl for others). Used only as a media fallback",
    replicate: "Create a token at https://replicate.com/account/api-tokens. Used only as a media fallback",
  }[service];
  console.log(c.dim(where));
  const token = await askSecret("Token: ");
  if (!token) fail("no token given");
  setToken(service, token);
  console.log(`${c.green("saved")} to ${paths().credentials} (only you can read it)`);
}

export async function doctorCommand() {
  const p = ensureDirs();
  const free = freeBytes(p.home);
  const rows: string[][] = [];
  const check = (name: string, ok: boolean | "warn", detail: string) => rows.push([ok === true ? c.green("ok") : ok === "warn" ? c.yellow("!!") : c.red("--"), name, detail]);
  check("bun", true, Bun.version);
  check("home", true, p.home);
  check("disk", free > 10 * 1024 ** 3 ? true : "warn", `${formatBytes(free)} free${free < 10 * 1024 ** 3 ? " (keep models small)" : ""}`);
  check("memory", true, formatBytes(totalmem()));
  const bin = findLlamaServer();
  check("llama-server", bin ? true : "warn", bin ?? "missing: lvw runtime install");
  for (const e of EXTRA) {
    if (e === "exo" || e === "kt") {
      check(e, true, `connects to ${catalogBase(e)} when used`);
      continue;
    }
    const at = findEngine(e);
    const need = at && engineNeeds(e);
    const how = e === "strata" ? "not found (optional): install it from github.com/Niko1221/Strata" : `not installed (optional): lvw runtime install ${e}`;
    check(e, at && !need ? true : loadConfig().engine === e ? false : "warn", need ? `${at}, needs ${need}` : (at ?? how));
  }
  check("engine", true, loadConfig().engine);
  check("ollama", (await ollamaAvailable()) ? true : "warn", (await ollamaAvailable()) ? loadConfig().ollamaUrl : "not running (optional)");
  check("models", listModels().length ? true : "warn", `${listModels().length} downloaded`);
  check("default model", loadConfig().model ? true : "warn", loadConfig().model ?? "none: lvw model use <name>");
  if (loadConfig().browser.enabled) {
    const { browserVersion, closeBrowser } = await import("../tools/browser.ts");
    const v = await browserVersion(loadConfig()).catch((err: Error) => err);
    await closeBrowser();
    check("browser", typeof v === "string" ? true : "warn", typeof v === "string" ? `${v} (headless)` : v.message.split("\n")[0]);
  }
  const docker = Bun.which("docker");
  check("docker", docker ? true : "warn", docker ? "available for --sandbox docker" : "missing (optional sandbox)");
  check("git", Bun.which("git") ? true : "warn", Bun.which("git") ? "ok" : "missing: needed for skill add from git hosts");
  const { mediaStatus } = await import("../media/make.ts");
  const { findSdServer } = await import("../media/sdcpp.ts");
  const sd = findSdServer();
  check("sd-server", sd ? true : "warn", sd ?? "missing (optional): lvw media install image");
  const media = await mediaStatus().catch(() => []);
  const ready = (kind: string) => media.filter((m) => m.ready && m.kinds.includes(kind as never)).map((m) => m.id);
  for (const kind of ["image", "video", "speech", "transcribe", "3d", "music"]) {
    const ids = ready(kind);
    check(`media: ${kind}`, ids.length ? true : "warn", ids.length ? ids.join(", ") : `not set up (optional): lvw media install ${kind}`);
  }
  const { findWhisperServer } = await import("../media/whispercpp.ts");
  const { findAudioCpp } = await import("../media/audiocpp.ts");
  const { idolInstalled, idolMissingAccess, idolAccessHelp } = await import("../media/idol.ts");
  const whisper = findWhisperServer();
  check("whisper-server", whisper ? true : "warn", whisper ?? "missing (optional): lvw media install transcribe");
  const acpp = findAudioCpp();
  check("audio.cpp", acpp ? true : "warn", acpp ?? "missing (optional, Yue2 music): lvw media install music");
  if (idolInstalled()) {
    const missing = await idolMissingAccess().catch(() => ["(couldn't reach Hugging Face)"]);
    check("idol access", missing.length ? "warn" : true, missing.length ? idolAccessHelp(missing) : "DINOv3 and FLUX.2-dev encoders readable");
  } else check("idol", "warn", "not installed (optional, picture to 3D): lvw media install 3d");
  check("uv", Bun.which("uv") ? true : "warn", Bun.which("uv") ? "ok" : "missing: needed for 3D and music");
  check("ffmpeg", Bun.which("ffmpeg") ? true : "warn", Bun.which("ffmpeg") ? "ok" : "missing (optional): only WAV audio can be transcribed");
  for (const s of ["hf", "gh", "gl"] as const) check(`${s} token`, getToken(s) ? true : "warn", getToken(s) ? "set" : "not set (only for gated/private models)");
  table(rows);
}

export function configCommand(argv: string[]) {
  const [cmd, key, value] = argv;
  if (cmd === "path") return console.log(paths().config);
  if (cmd === "set" && key && value !== undefined) {
    setConfigValue(key, value);
    return console.log(`${key} = ${value}`);
  }
  const cfg = loadConfig() as unknown as Record<string, unknown>;
  if (cmd === "get" && key) {
    const v = key.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], cfg);
    return console.log(typeof v === "object" ? JSON.stringify(v, null, 2) : String(v));
  }
  if (!existsSync(paths().config)) saveConfig(loadConfig());
  console.log(JSON.stringify({ ...cfg, server: { ...(cfg.server as object), token: (cfg.server as { token?: string }).token ? "(set)" : undefined } }, null, 2));
}

export async function setupCommand(argv: string[]) {
  const yes = argv.includes("--yes") || argv.includes("-y");
  ensureDirs();
  console.log(c.bold("LvW-harness setup\n"));
  if (!findLlamaServer()) {
    if (yes || (await confirm("Download llama.cpp (llama-server, about 30 MB)?", true))) await runtimeCommand(["install"]);
  } else console.log(`${c.green("ok")} llama-server found`);

  const { installBundledSkills } = await import("../skills/skills.ts");
  const n = installBundledSkills();
  if (n) console.log(`${c.green("ok")} installed ${n} bundled skills`);

  if (!listModels().length) {
    const chat = defaultFor("chat");
    console.log(`\nThe suggested chat model is ${c.bold(chat.name)} (${chat.native}, about 2.2 GB, ${chat.licence}). It makes tool calls and reasons.`);
    if (yes || (await confirm("Download it now?", true))) {
      const { modelCommand } = await import("./models.ts");
      await modelCommand(["pull", chat.native, "--yes"]);
      const first = listModels()[0];
      if (first) {
        const cfg = loadConfig();
        cfg.model = first.name;
        saveConfig(cfg);
      }
    }
  }
  if (!loadConfig().visionModel) {
    const vision = defaultFor("vision");
    console.log(`\nFor pictures, the suggested vision model is ${c.bold(vision.name)} (about 1.5 GB with its projector, ${vision.licence}). It answers turns that carry an image when the chat model can't see.`);
    if (yes || (await confirm("Download it now?", true))) {
      const { modelCommand } = await import("./models.ts");
      const before = new Set(listModels().map((m) => m.id));
      await modelCommand(["pull", vision.native, "--yes"]);
      const added = listModels().find((m) => !before.has(m.id)) ?? listModels().find((m) => m.spec?.includes("lfm3-vl"));
      if (added) {
        const cfg = loadConfig();
        cfg.visionModel = added.name;
        saveConfig(cfg);
      }
    }
  }
  console.log(`\nDone. Start chatting with ${c.bold("lvw chat")}, or open the web UI with ${c.bold("lvw serve")}.`);
}

export { DEFAULT_MODEL } from "../models/defaults.ts";

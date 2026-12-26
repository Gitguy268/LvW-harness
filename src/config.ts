import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { ensureDirs } from "./paths.ts";

export type PermissionMode = "ask" | "auto" | "readonly";

export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

/** How the agent works: what it may change and how it is told to think. See src/core/modes.ts. */
export type AgentMode = "code" | "plan" | "ask" | "debug" | "architect" | "research";

export interface Config {
  /** Default model: a registry name, "local", "ollama:<name>" or "<provider>:<model-id>". */
  model?: string;
  /** Answers turns that carry a picture when the chat model can't see (a registry name with an mmproj). */
  visionModel?: string;
  /** Turns requests into commands for `lvw cmd` and the nl2cmd tool (a registry name; default LvW-CLI-Copilot). */
  nl2cmdModel?: string;
  /** The mode new chats start in. */
  mode: AgentMode;
  /** A model pinned to a mode (Kilo-style sticky models). architect.model plans, architect.editor carries out. */
  modes: Partial<Record<AgentMode, { model?: string; editor?: string }>>;
  /** Test and lint commands run after a turn that changed files; failures go back to the agent. */
  checks: { test?: string; lint?: string; auto: boolean; maxRounds: number };
  /** A second look at the finished work. */
  critic: { enabled: boolean; model?: string };
  permissions: PermissionMode;
  sandbox: "host" | "docker";
  sandboxImage: string;
  sandboxNetwork: "none" | "bridge";
  /** allowOrigins: web pages (like the LvW web UI on GitHub Pages) that may connect with the token. */
  server: { host: string; port: number; token?: string; webToken?: string; allowOrigins: string[] };
  /** visionPort: the second llama-server that runs visionModel; nl2cmdPort: the one that runs nl2cmdModel. */
  llama: { port: number; ctx: number; args: string[]; binary?: string; visionPort: number; nl2cmdPort: number };
  /** What runs downloaded GGUF chat models: llama.cpp's llama-server, omni.cpp, shimmy (Rust) or Python. */
  engine: "llama" | "omni" | "shimmy" | "python" | "colibri" | "mistralrs" | "strata" | "exo" | "kt";
  /** backend (python): llama-cpp is llama-cpp-python; omni is omni.cpp's Python binding. */
  engines: {
    omni: { port: number; args: string[]; binary?: string };
    shimmy: { port: number; args: string[]; binary?: string };
    python: { port: number; args: string[]; binary?: string; backend: "llama-cpp" | "omni" | "airllm" };
    colibri: { port: number; args: string[]; binary?: string };
    mistralrs: { port: number; args: string[]; binary?: string };
    /** Engines with their own catalog: `model` is one of the ids their /v1/models lists. */
    strata: { port: number; args: string[]; binary?: string; model?: string };
    exo: { baseUrl: string; model?: string };
    kt: { baseUrl: string; model?: string };
  };
  ollamaUrl: string;
  /** Context window the Ollama server gives a model. Compaction and offloading are sized from it. */
  ollamaCtx: number;
  /** Refuse downloads that would leave less than this much free disk. */
  minFreeGB: number;
  searxngUrl?: string;
  browser: { enabled: boolean; executablePath?: string; cdpUrl?: string; headless: boolean };
  budgets: { maxTurns: number; maxTokens: number };
  mcpServers: Record<string, McpServerConfig>;
  telegram: { allowedChatIds: number[] };
  media: MediaConfig;
}

export interface MediaConfig {
  /** Ports for the local engines LvW starts. */
  sdPort: number;
  threeDPort: number;
  musicPort: number;
  whisperPort: number;
  idolPort: number;
  /** omni serve for media models, and the Python engine with faster-whisper. */
  omniPort: number;
  pyWhisperPort: number;
  /** Whisper on omni uses the Neural Engine of an Apple silicon Mac. `lvw media pull` then also gets the file it needs. */
  ane: boolean;
  /** Path to whisper-server, audiocpp_cli if you built them yourself. */
  whisperServer?: string;
  audiocpp?: string;
  /** Path to sd-server if you built it yourself. */
  sdServer?: string;
  /** Extra sd-server arguments, e.g. ["--flash-attn","on"]. */
  sdArgs: string[];
  /** Catalog ids to use per kind when none is given. */
  defaults: Partial<Record<"image" | "video" | "speech" | "transcribe" | "listen" | "music" | "3d", string>>;
  /** Hosted fallbacks, used only when no local engine is set up for a kind. Keys come from `lvw login openai|replicate` or the environment. */
  api: {
    openai?: { baseUrl?: string; image?: string; speech?: string; voice?: string; transcribe?: string };
    replicate?: { image?: string; video?: string; music?: string; "3d"?: string };
  };
}

export const DEFAULTS: Config = {
  permissions: "ask",
  sandbox: "host",
  sandboxImage: "debian:stable-slim",
  sandboxNetwork: "none",
  mode: "code",
  modes: {},
  checks: { auto: true, maxRounds: 3 },
  critic: { enabled: false },
  server: { host: "127.0.0.1", port: 7878, allowOrigins: ["https://gitguy268.github.io"] },
  llama: { port: 7879, ctx: 16384, args: [], visionPort: 7885, nl2cmdPort: 7894 },
  engine: "llama",
  engines: {
    omni: { port: 7886, args: [] },
    shimmy: { port: 7887, args: [] },
    python: { port: 7888, args: [], backend: "llama-cpp" },
    colibri: { port: 7891, args: [] },
    mistralrs: { port: 7892, args: [] },
    strata: { port: 7893, args: [] },
    exo: { baseUrl: "http://127.0.0.1:52415" },
    kt: { baseUrl: "http://127.0.0.1:30000" },
  },
  ollamaUrl: process.env.OLLAMA_HOST ? normalizeOllama(process.env.OLLAMA_HOST) : "http://127.0.0.1:11434",
  ollamaCtx: 32768,
  minFreeGB: 2,
  browser: { enabled: true, headless: true },
  budgets: { maxTurns: 40, maxTokens: 400_000 },
  mcpServers: {},
  telegram: { allowedChatIds: [] },
  media: { sdPort: 7880, threeDPort: 7881, musicPort: 7882, whisperPort: 7883, idolPort: 7884, omniPort: 7889, pyWhisperPort: 7890, ane: false, sdArgs: [], defaults: {}, api: {} },
};

function normalizeOllama(host: string) {
  return host.startsWith("http") ? host : `http://${host}`;
}

function merge<T>(base: T, over: unknown): T {
  if (!over || typeof over !== "object" || Array.isArray(over)) return (over ?? base) as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over)) {
    const b = (base as Record<string, unknown>)[k];
    out[k] = b && typeof b === "object" && !Array.isArray(b) ? merge(b, v) : v;
  }
  return out as T;
}

export function loadConfig(): Config {
  const p = ensureDirs();
  if (!existsSync(p.config)) return structuredClone(DEFAULTS);
  return merge(structuredClone(DEFAULTS), JSON.parse(readFileSync(p.config, "utf8")));
}

export function saveConfig(cfg: Config) {
  const p = ensureDirs();
  writeFileSync(p.config, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
}

/** Set a dotted key, e.g. `server.port`, parsing JSON values where possible. */
export function setConfigValue(key: string, raw: string) {
  const cfg = loadConfig() as unknown as Record<string, unknown>;
  let value: unknown = raw;
  try {
    value = JSON.parse(raw);
  } catch {}
  const parts = key.split(".");
  let node = cfg;
  for (const part of parts.slice(0, -1)) {
    if (typeof node[part] !== "object" || node[part] === null) node[part] = {};
    node = node[part] as Record<string, unknown>;
  }
  node[parts.at(-1)!] = value;
  saveConfig(cfg as unknown as Config);
}

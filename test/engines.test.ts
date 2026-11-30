import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createServer as netServer } from "node:net";
import { join } from "node:path";
import { loadConfig, setConfigValue } from "../src/config.ts";
import { catalog, parseComponent } from "../src/media/catalog.ts";
import { CHAT_ENGINES, findEngine } from "../src/runtime/engines.ts";
import { inlineImageProtocol, inlineImageSequence } from "../src/cli/inline-image.ts";
import { pythonTool } from "../src/tools/python.ts";
import { tempHome } from "./helpers.ts";

let home: ReturnType<typeof tempHome>;
beforeAll(() => (home = tempHome()));
afterAll(() => home.cleanup());

describe("engines", () => {
  test("defaults: llama.cpp, with ports for the other engines", () => {
    const cfg = loadConfig();
    expect(cfg.engine).toBe("llama");
    expect(CHAT_ENGINES).toEqual(["llama", "omni", "shimmy", "python"]);
    const ports = [cfg.llama.port, cfg.llama.visionPort, cfg.engines.omni.port, cfg.engines.shimmy.port, cfg.engines.python.port, cfg.media.omniPort, cfg.media.pyWhisperPort];
    expect(new Set(ports).size).toBe(ports.length);
    expect(cfg.engines.python.backend).toBe("llama-cpp");
  });

  test("a configured binary wins", () => {
    setConfigValue("engines.shimmy.binary", JSON.stringify(process.execPath));
    expect(findEngine("shimmy")).toBe(process.execPath);
    setConfigValue("engines.shimmy.binary", "null");
  });

  test("the Python engine is not there until it is installed", () => {
    expect(findEngine("python")).toBeUndefined();
  });

  test("new media entries are well formed", () => {
    const ids = ["omni-whisper-large-v3-turbo", "faster-whisper-base.en", "omni-kokoro-82m", "omni-sd-turbo"];
    for (const id of ids) {
      const e = catalog().find((x) => x.id === id);
      expect(e).toBeDefined();
      for (const spec of Object.values(e!.components ?? {})) expect(() => parseComponent(spec)).not.toThrow();
    }
  });
});

describe("python tool (Monty sandbox)", () => {
  const tool = pythonTool();
  const run = async (code: string) => ((await tool.execute("t", { code })) as { content: { text: string }[] }).content[0].text;

  test("prints and returns the last value", async () => {
    const out = await run("print('hi')\nsum(i * i for i in range(10))");
    expect(out).toContain("hi");
    expect(out).toContain("=> 285");
  });

  test("has no file access", async () => {
    expect(await run("open('/etc/hosts').read()")).toContain("PermissionError");
  });

  test("needs no approval", () => {
    expect(tool.risk).toBe("read");
  });
});

describe("inline images", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  test("iTerm2 and kitty escapes", () => {
    expect(inlineImageSequence(png, "iterm")).toStartWith("\x1b]1337;File=inline=1;");
    const kitty = inlineImageSequence(png, "kitty");
    expect(kitty).toStartWith("\x1b_Gf=100,a=T,");
    expect(kitty).toContain(Buffer.from(png).toString("base64"));
  });
  test("off when asked, or when not a terminal", () => {
    expect(inlineImageProtocol({ LVW_INLINE_IMAGES: "0", TERM_PROGRAM: "iTerm.app" })).toBeUndefined();
  });
});

describe("pyengine.py", () => {
  test("starts with no model and answers health and models", async () => {
    const python = Bun.which("python3");
    if (!python) return;
    const port = await new Promise<number>((res) => {
      const s = netServer().listen(0, () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => res(p));
      });
    });
    const child = spawn(python, [join(import.meta.dir, "../src/runtime/pyengine.py"), "--port", String(port)], { stdio: "ignore" });
    try {
      let health: Response | undefined;
      for (let i = 0; i < 50 && !health; i++) {
        health = await fetch(`http://127.0.0.1:${port}/health`).catch(() => undefined);
        if (!health) await Bun.sleep(100);
      }
      expect((await health!.json()).status).toBe("ok");
      const chat = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", body: JSON.stringify({ messages: [] }) });
      expect(chat.status).toBe(409);
      const cross = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: { origin: "https://evil.example" }, body: "{}" });
      expect(cross.status).toBe(403);
    } finally {
      child.kill();
    }
  });
});

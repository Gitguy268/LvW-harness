import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "./tool.ts";

/**
 * Python in pydantic's Monty sandbox (MIT): a Python interpreter written in Rust, with no file
 * system, network or subprocess access unless the host grants it (LvW grants none). Good for
 * arithmetic, data wrangling and checking a small algorithm without touching the machine, so it
 * needs no approval, unlike the shell.
 */
let pool: { checkout: (o: unknown) => Promise<any> } | undefined;

export const MONTY_VERSION = "1.7.0";

// The same sandbox through its Python package, for builds that can't load the npm package's native
// module (the single-file `lvw` binary). uv fetches pydantic-monty once and caches it.
const PY_RUNNER = `
import json, sys
import pydantic_monty as pm
code = sys.stdin.read()
out = pm.CollectString()
try:
    with pm.Monty() as pool:
        with pool.checkout() as s:
            v = s.feed_run(code, print_callback=out)
    try:
        shown = v if isinstance(v, str) else json.dumps(v, indent=2, default=repr)
    except Exception:
        shown = repr(v)
    print(json.dumps({"printed": out.output, "value": None if v is None else shown}))
except Exception as e:
    print(json.dumps({"printed": out.output, "error": f"{type(e).__name__}: {e}"}))
`;

async function viaUv(code: string): Promise<string> {
  const uv = Bun.which("uv");
  if (!uv) throw new Error("needs uv (https://docs.astral.sh/uv/) in this build");
  const proc = Bun.spawn([uv, "run", "--quiet", "--no-project", "--with", `pydantic-monty==${MONTY_VERSION}`, "python", "-c", PY_RUNNER], { stdin: new Blob([code]), stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  const line = out.trim().split("\n").pop() ?? "";
  let r: { printed?: string; value?: string | null; error?: string };
  try {
    r = JSON.parse(line);
  } catch {
    throw new Error(err.trim().split("\n").pop() || "the sandbox gave no answer");
  }
  if (r.error) return `${r.printed ?? ""}${r.printed ? "\n" : ""}Error: ${r.error}`;
  return [(r.printed ?? "").trimEnd(), r.value != null && r.value !== "" ? `=> ${r.value}` : ""].filter(Boolean).join("\n") || "(no output)";
}

async function session() {
  if (!pool) {
    const { Monty } = await import("@pydantic/monty");
    pool = (await Monty.create()) as never;
  }
  return pool!.checkout({ limits: { maxMemory: 256_000_000, maxFeedDurationSecs: 20 } });
}

export function pythonTool() {
  return defineTool({
    name: "python",
    label: "Python (sandboxed)",
    description:
      "Run a short Python snippet in a sandbox with no file, network or process access. Returns what it prints and the value of its last expression. " +
      "Use it for calculations, parsing and checking logic; it supports most of the language and standard types but not every library (no numpy).",
    risk: "read",
    parameters: Type.Object({ code: Type.String({ description: "Python source; the last expression is returned" }) }),
    async execute({ code }) {
      let s;
      try {
        s = await session();
      } catch (err) {
        try {
          return await viaUv(code);
        } catch (err2) {
          return `The Python sandbox isn't available here (${(err2 as Error).message.split("\n")[0]}). Use the shell tool instead.`;
        }
      }
      let printed = "";
      try {
        const value = await s.feedRun(code, { printCallback: (_stream: string, text: string) => (printed += text) });
        const shown = value === undefined || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value, null, 2);
        return [printed.trimEnd(), shown && `=> ${shown}`].filter(Boolean).join("\n") || "(no output)";
      } catch (err) {
        return `${printed}${printed ? "\n" : ""}Error: ${(err as Error).message}`;
      } finally {
        await s[Symbol.asyncDispose]?.();
      }
    },
  });
}

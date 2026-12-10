import { suggestCommand } from "../nl2cmd/suggest.ts";
import { c, confirm } from "./ui.ts";

/** lvw cmd "<request>" [--json]: suggest one checked command, then ask before running it. */
export async function cmdCommand(argv: string[]) {
  const json = argv.includes("--json");
  const request = argv.filter((a) => a !== "--json").join(" ").trim();
  if (!request) {
    console.log('usage: lvw cmd "<what to do>" [--json]');
    process.exitCode = 1;
    return;
  }
  const s = await suggestCommand(request, { onStatus: (m) => console.error(c.dim(m)) });
  if (json) {
    console.log(JSON.stringify(s));
    if (s.errors.length) process.exitCode = 1;
    return;
  }
  console.log(c.bold(s.command || "(no answer)"));
  if (s.errors.length) {
    console.error(c.red(`Not run: no valid command after ${s.tries} tries.`));
    for (const e of s.errors) console.error(c.dim(`  ${e}`));
    process.exitCode = 1;
    return;
  }
  console.log(c.dim(`Flags checked${s.tries > 1 ? ` (answer ${s.tries})` : ""}.`));
  // A generated command always asks, even one that only reads.
  if (!(await confirm(c.hazard(" Run it? ")))) return;
  const p = Bun.spawn(["/bin/sh", "-c", s.command], { stdio: ["inherit", "inherit", "inherit"] });
  process.exitCode = await p.exited;
}

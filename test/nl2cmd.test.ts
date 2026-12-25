import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import cases from "./fixtures/nl2cmd-cases.json" with { type: "json" };
import { cleanAnswer, nl2cmdPrompt, suggestCommand } from "../src/nl2cmd/suggest.ts";
import { tokenize, validate } from "../src/nl2cmd/validate.ts";
import { nl2cmdTools } from "../src/tools/nl2cmd.ts";
import { tempHome } from "./helpers.ts";

let home: ReturnType<typeof tempHome>;
beforeAll(() => (home = tempHome()));
afterAll(() => home.cleanup());

// The same cases run against validate.py in Gitguy268/cli-copilot, so the two validators can't drift.
describe("nl2cmd validator (shared cases)", () => {
  test("valid commands pass", () => {
    const bad = cases.valid.filter((c) => validate(c).length).map((c) => [c, validate(c)]);
    expect(bad).toEqual([]);
  });
  test("invented flags, subcommands and binaries fail", () => {
    expect(cases.invalid.filter((c) => !validate(c).length)).toEqual([]);
  });
});

describe("tokenize", () => {
  test("matches Python shlex with punctuation_chars", () => {
    expect(tokenize(`git log --since='2 weeks ago' -n 5`)).toEqual(["git", "log", "--since=2 weeks ago", "-n", "5"]);
    expect(tokenize(`printf '%s\\n' "$PW" | skyhold push --password-stdin`)).toEqual(["printf", "%s\\n", "$PW", "|", "skyhold", "push", "--password-stdin"]);
    expect(tokenize(`a&&b; c >>log 2>/dev/null`)).toEqual(["a", "&&", "b", ";", "c", ">>", "log", "2", ">", "/dev/null"]);
    expect(tokenize(`echo "say \\"hi\\" \\$x"`)).toEqual(["echo", 'say "hi" \\$x']);
    expect(() => tokenize("echo 'open")).toThrow();
  });
});

describe("suggestCommand", () => {
  test("keeps the first answer that validates, retrying with sampling", async () => {
    const answers = ["skyhold backup ~/Photos", "</think>\n\nskyhold add ~/Photos\nextra line"];
    const seen: [string, number][] = [];
    const s = await suggestCommand("back up my photos", {
      ask: async (prompt, temperature) => {
        seen.push([prompt, temperature]);
        return answers.shift()!;
      },
    });
    expect(s).toEqual({ command: "skyhold add ~/Photos", errors: [], tries: 2 });
    expect(seen).toEqual([[nl2cmdPrompt("back up my photos"), 0], [nl2cmdPrompt("back up my photos"), 0.7]]);
  });
  test("reports errors when no answer validates", async () => {
    const s = await suggestCommand("x", { ask: async () => "rm -rf /" });
    expect(s.tries).toBe(4);
    expect(s.errors).toEqual(["unknown command: rm"]);
  });
  test("cleanAnswer drops think blocks and extra lines", () => {
    expect(cleanAnswer("<think>\n\n</think>\n\nfd -e py\n")).toBe("fd -e py");
  });
  test("the tool is offered only when the model is downloaded", () => {
    expect(nl2cmdTools()).toEqual([]);
  });
});

import { Type } from "@earendil-works/pi-ai";
import { nl2cmdModel, suggestCommand } from "../nl2cmd/suggest.ts";
import { defineTool, type LvwTool } from "./tool.ts";

/** Offered only when the command model is downloaded. It suggests; running stays with `bash` and its approval. */
export function nl2cmdTools(): LvwTool[] {
  if (!nl2cmdModel()) return [];
  return [
    defineTool({
      name: "nl2cmd",
      label: "Command",
      description:
        "Turn a plain request into one exact command for skyhold, needle, container, text, pakket, rclone, ffmpeg, git, tar, fd or rg (and pipes through xargs, jq, head, sort, wc, grep). The command is checked against each tool's real flags. This only suggests: run it with bash if it fits.",
      risk: "read",
      parameters: Type.Object({ request: Type.String({ description: "What to do, in plain English or Dutch" }) }),
      async execute({ request }, signal) {
        const s = await suggestCommand(request, { signal });
        return s.errors.length
          ? `No valid command after ${s.tries} tries. Last answer: ${s.command}\nProblems: ${s.errors.join("; ")}`
          : `${s.command}\n[checked against the flag lists; ${s.tries === 1 ? "first answer" : `answer ${s.tries}`}]`;
      },
    }),
  ];
}

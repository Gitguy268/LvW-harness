#!/usr/bin/env bun
import pkg from "../../package.json" with { type: "json" };
import { c } from "./ui.ts";

const HELP = `${c.bold("lvw")}: LvW-harness ${pkg.version}, a local-first agent harness

${c.bold("Models")}
  lvw model search|info|pull|ls|rm|du|gc|run|stop|use   download, run and remove models
  lvw runtime [install|update|rm] [omni|shimmy|python]   engines: llama.cpp (default), omni.cpp, shimmy (Rust), Python
  lvw engine [use llama|omni|shimmy|python]             which engine runs downloaded models (or omni:<model> per model)
  lvw login|logout hf|gh|gl|telegram|openai|replicate   tokens for gated models, the Telegram bot and media APIs

${c.bold("Media")}
  lvw media ls|install|pull|rm|use|out|stop              image, video, speech, 3D and music engines
  lvw make image|video|speech|music|3d "<prompt>"         make something (--image file for edits, image-to-video, image-to-3D)
  lvw transcribe <audio-file>                           speech to text

${c.bold("Agent")}
  lvw chat [--model m] [--mode m] [--auto|--readonly] [--sandbox docker]   terminal chat
  lvw run "<task>" [--mode m] [--yes] [--json]          one task, no questions
     modes: code (default), plan, ask, debug, architect, research
  lvw recipe ls|new|add|show|rm|run <name> [-p k=v]     shareable YAML task recipes
  lvw undo [id]   lvw checkpoints [--diff id]           roll back what the agent changed
  lvw research "<question>"                             deep research report
  lvw cmd "<request>" [--json]                          one checked command for your CLI tools, asks before running
  lvw serve [--host h] [--port p] [--allow-web]         web UI and API (default 127.0.0.1:7878); --allow-web lets the online web UI connect with a token
  lvw telegram                                          talk to LvW from Telegram
  lvw improve "<task>" [--name p]                       experimental: tune a prompt profile (--profile p)

${c.bold("Extras")}
  lvw repo init                     add AGENTS.md and a repo map, keeping what exists
  lvw skill ls|add|browse|rm|show|approve   lvw memory ls|search|add|rm
  lvw task ls|add|show|run|done      lvw task approve|reject <id>
  lvw routine ls|add|rm|on|off
  lvw mcp ls|add|rm                  lvw tool install|rm scrapling
  lvw plugin ls

${c.bold("Setup")}
  lvw setup [--yes]   lvw doctor   lvw config [get|set|path]   lvw version
`;

async function main(argv: string[]) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "model":
    case "models":
      return (await import("./models.ts")).modelCommand(rest);
    case "pull":
      return (await import("./models.ts")).modelCommand(["pull", ...rest]);
    case "ls":
      return (await import("./models.ts")).modelCommand(["ls", ...rest]);
    case "rm":
      return (await import("./models.ts")).modelCommand(["rm", ...rest]);
    case "media":
      return (await import("./media.ts")).mediaCommand(rest);
    case "make":
      return (await import("./media.ts")).makeCommand(rest);
    case "transcribe":
      return (await import("./media.ts")).transcribeCommand(rest);
    case "runtime":
      return (await import("./system.ts")).runtimeCommand(rest);
    case "engine":
    case "engines":
      return (await import("./system.ts")).engineCommand(rest);
    case "login":
      return (await import("./system.ts")).loginCommand(rest);
    case "logout":
      return (await import("./system.ts")).loginCommand(rest, true);
    case "doctor":
      return (await import("./system.ts")).doctorCommand();
    case "config":
      return (await import("./system.ts")).configCommand(rest);
    case "setup":
      return (await import("./system.ts")).setupCommand(rest);
    case "chat":
      return (await import("./chat.ts")).chatCommand(rest);
    case "run":
      return (await import("./run.ts")).runCommand(rest);
    case "cmd":
      return (await import("./nl2cmd.ts")).cmdCommand(rest);
    case "research":
      return (await import("./run.ts")).runCommand(rest, "research");
    case "serve":
      return (await import("../server/server.ts")).serveCommand(rest);
    case "improve":
      return (await import("./improve.ts")).improveCommand(rest);
    case "telegram":
      return (await import("../channels/telegram.ts")).telegramCommand(rest);
    case "skill":
    case "skills":
      return (await import("./extras.ts")).skillCommand(rest);
    case "repo":
      return (await import("./extras.ts")).repoCommand(rest);
    case "recipe":
    case "recipes":
      return (await import("./features.ts")).recipeCommand(rest);
    case "checkpoints":
      return (await import("./features.ts")).checkpointCommand(rest);
    case "undo":
      return (await import("./features.ts")).checkpointCommand(rest, true);
    case "memory":
      return (await import("./extras.ts")).memoryCommand(rest);
    case "task":
    case "tasks":
      return (await import("./extras.ts")).taskCommand(rest);
    case "routine":
    case "routines":
      return (await import("./extras.ts")).routineCommand(rest);
    case "mcp":
      return (await import("./extras.ts")).mcpCommand(rest);
    case "tool":
      return (await import("./extras.ts")).toolCommand(rest);
    case "plugin":
    case "plugins":
      return (await import("./extras.ts")).pluginCommand();
    case "version":
    case "--version":
    case "-v":
      return console.log(pkg.version);
    default:
      console.log(HELP);
      if (cmd && cmd !== "help" && cmd !== "--help" && cmd !== "-h") process.exitCode = 1;
  }
}

main(process.argv.slice(2)).catch((err: Error) => {
  console.error(c.red("error: ") + (process.env.LVW_DEBUG ? err.stack : err.message));
  process.exit(1);
});

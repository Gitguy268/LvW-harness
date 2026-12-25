/**
 * Plain request -> one command, from the local LvW-CLI-Copilot GGUF on its own llama-server slot.
 * Every answer is checked with validate(); a command that fails is never returned as valid.
 */
import { loadConfig } from "../config.ts";
import { findModel } from "../models/registry.ts";
import { startServer } from "../runtime/llamacpp.ts";
import { validate } from "./validate.ts";

export const NL2CMD_MODEL = "LvW-CLI-Copilot";
export const NL2CMD_PULL = "hf:Lucasgitguy-co/LvW-CLI-Copilot-2B-GGUF:Q8_0";
/** Must match the training prompt (cli-copilot build_dataset.py). */
export const nl2cmdPrompt = (request: string) => `Translate the request into one shell command. Output only the command.\n\nRequest: ${request}`;
const TRIES = 4;

export interface Suggestion {
  command: string;
  errors: string[];
  tries: number;
}

/** The registry record of the command model, or undefined when it isn't downloaded. */
export function nl2cmdModel() {
  try {
    return findModel(loadConfig().nl2cmdModel ?? NL2CMD_MODEL);
  } catch {
    return undefined;
  }
}

/** First line after any think block. */
export const cleanAnswer = (text: string) => (text.split("</think>").at(-1) ?? "").trim().split("\n")[0].trim();

/** Ask the model up to four times (greedy, then sampled) and keep the first command that validates. */
export async function suggestCommand(request: string, opts: { onStatus?: (s: string) => void; signal?: AbortSignal; ask?: (prompt: string, temperature: number) => Promise<string> } = {}): Promise<Suggestion> {
  let ask = opts.ask;
  if (!ask) {
    const record = nl2cmdModel();
    if (!record) throw new Error(`The command model isn't downloaded. Run \`lvw model pull ${NL2CMD_PULL}\`.`);
    const state = await startServer(record, { slot: "nl2cmd", ctx: 2048, onStatus: opts.onStatus });
    ask = async (prompt, temperature) => {
      const res = await fetch(`http://127.0.0.1:${state.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: opts.signal,
        body: JSON.stringify({ messages: [{ role: "user", content: prompt }], temperature, max_tokens: 160, chat_template_kwargs: { enable_thinking: false } }),
      });
      if (!res.ok) throw new Error(`The command model answered ${res.status}: ${await res.text()}`);
      return ((await res.json()) as { choices: { message: { content: string } }[] }).choices[0].message.content;
    };
  }
  let best: Suggestion = { command: "", errors: ["no answer"], tries: 0 };
  for (let i = 0; i < TRIES; i++) {
    const command = cleanAnswer(await ask(nl2cmdPrompt(request), i === 0 ? 0 : 0.7));
    const errors = command ? validate(command) : ["empty answer"];
    if (i === 0 || errors.length < best.errors.length) best = { command, errors, tries: i + 1 };
    if (!errors.length) return { command, errors, tries: i + 1 };
  }
  return { ...best, tries: TRIES };
}

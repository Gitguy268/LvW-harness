import { readFileSync } from "node:fs";

/**
 * Show a PNG or JPEG inside the terminal, for terminals that draw pictures: iTerm2 (and WezTerm,
 * which reads the same escape code) and kitty's graphics protocol (kitty, Ghostty, Konsole).
 * Elsewhere it prints nothing. The idea comes from tech-thinker/eyez (GPL-3.0); no code from it.
 * LVW_INLINE_IMAGES=0 turns it off.
 */
export function inlineImageProtocol(env = process.env): "iterm" | "kitty" | undefined {
  if (env.LVW_INLINE_IMAGES === "0" || !process.stdout.isTTY) return undefined;
  if (env.TERM_PROGRAM === "iTerm.app" || env.TERM_PROGRAM === "WezTerm") return "iterm";
  if (env.KITTY_WINDOW_ID || env.TERM === "xterm-kitty" || env.TERM_PROGRAM === "ghostty" || env.KONSOLE_VERSION) return "kitty";
  return undefined;
}

/** The escape sequence that draws `data` (a PNG) about `cols` characters wide. */
export function inlineImageSequence(data: Uint8Array, protocol: "iterm" | "kitty", cols = 40): string {
  const b64 = Buffer.from(data).toString("base64");
  if (protocol === "iterm") return `\x1b]1337;File=inline=1;width=${cols};preserveAspectRatio=1;size=${data.length}:${b64}\x07\n`;
  // kitty: PNG (f=100), transmit and show (a=T), sent in 4096-byte chunks.
  let out = "";
  for (let i = 0; i < b64.length; i += 4096) {
    const chunk = b64.slice(i, i + 4096);
    const more = i + 4096 < b64.length ? 1 : 0;
    out += i === 0 ? `\x1b_Gf=100,a=T,c=${cols},m=${more};${chunk}\x1b\\` : `\x1b_Gm=${more};${chunk}\x1b\\`;
  }
  return out + "\n";
}

export function showInline(path: string, cols = 40) {
  const protocol = inlineImageProtocol();
  if (!protocol || !/\.png$/i.test(path)) return;
  try {
    process.stdout.write(inlineImageSequence(readFileSync(path), protocol, cols));
  } catch {}
}

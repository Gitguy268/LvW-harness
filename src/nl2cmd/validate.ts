/**
 * Checks a shell command against schemas.json: known binaries, subcommands and flags only.
 * A port of validate.py from Gitguy268/cli-copilot; both run the same validator-cases.json.
 * Browser-safe: no node imports.
 */
import SCHEMAS from "./schemas.json" with { type: "json" };

export interface SchemaNode {
  flags: Record<string, boolean>;
  subcommands?: Record<string, SchemaNode>;
  aliases?: Record<string, string>;
  positional_root?: boolean;
  clusters?: boolean;
  spec?: string[];
  canon?: Record<string, string>;
  rest_command?: string[];
  stop_after_positionals?: number;
}
export type Schemas = Record<string, SchemaNode>;

const OPERATORS = new Set(["|", "||", "&&", ";", "&"]);
const REDIRECTS = new Set([">", ">>", "<", "2>", "2>>", "&>"]);
const PUNCT = "|&;<>";

/** POSIX-shell-like split, as Python's shlex(posix=True, punctuation_chars="|&;<>", whitespace_split=True). */
export function tokenize(cmd: string): string[] {
  const out: string[] = [];
  let tok = "";
  let has = false;
  let i = 0;
  const push = () => {
    if (has) out.push(tok);
    tok = "";
    has = false;
  };
  while (i < cmd.length) {
    const ch = cmd[i];
    if (ch === "'") {
      const end = cmd.indexOf("'", i + 1);
      if (end < 0) throw new Error("No closing quotation");
      tok += cmd.slice(i + 1, end);
      has = true;
      i = end + 1;
    } else if (ch === '"') {
      i++;
      has = true;
      for (;;) {
        if (i >= cmd.length) throw new Error("No closing quotation");
        const c = cmd[i];
        if (c === '"') break;
        if (c === "\\" && (cmd[i + 1] === '"' || cmd[i + 1] === "\\")) {
          tok += cmd[i + 1];
          i += 2;
          continue;
        }
        tok += c;
        i++;
      }
      i++;
    } else if (ch === "\\") {
      if (i + 1 >= cmd.length) throw new Error("No escaped character");
      tok += cmd[i + 1];
      has = true;
      i += 2;
    } else if (/\s/.test(ch)) {
      push();
      i++;
    } else if (PUNCT.includes(ch)) {
      push();
      let p = "";
      while (i < cmd.length && PUNCT.includes(cmd[i])) p += cmd[i++];
      out.push(p);
    } else {
      tok += ch;
      has = true;
      i++;
    }
  }
  push();
  return out;
}

function lookup(node: SchemaNode, name: string): string | undefined {
  if (name in node.flags) return name;
  const base = name.split(":", 1)[0];
  if (base !== name && node.spec?.includes(base) && base in node.flags) return base;
  return undefined;
}

const isNumber = (s: string) => /^\d+$/.test(s.replaceAll(".", "")) && s.length > 0;

export interface Segment {
  bin: string;
  path: string[];
  flags: [string, string | null][];
  args: string[];
}

function parseSegment(tokens: string[], errors: string[], schemas: Schemas): { seg?: Segment; nested: string[][] } {
  const nested: string[][] = [];
  if (!tokens.length) {
    errors.push("empty command");
    return { nested };
  }
  const binary = tokens[0];
  const root = schemas[binary];
  if (!root) {
    errors.push(`unknown command: ${binary}`);
    return { nested };
  }
  const canon = root.canon ?? {};
  const where = (path: string[]) => `${binary}${path.length ? " " + path.join(" ") : ""}`;
  const c = (f: string) => canon[f] ?? f;
  let node = root;
  const path: string[] = [];
  const flags: [string, string | null][] = [];
  const args: string[] = [];
  let levelArgs = 0;
  let i = 1;
  const missingValue = () => i + 1 >= tokens.length || OPERATORS.has(tokens[i + 1]);
  while (i < tokens.length) {
    const tok = tokens[i];
    const stop = node.stop_after_positionals;
    if (stop !== undefined && levelArgs >= stop) {
      args.push(...tokens.slice(i));
      break;
    }
    if (tok === "--") {
      args.push(...tokens.slice(i + 1));
      break;
    }
    if (REDIRECTS.has(tok)) {
      i += 2;
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1 && (lookup(node, tok) || !isNumber(tok.slice(1)))) {
      if (tok.startsWith("--")) {
        const eq = tok.indexOf("=");
        const name = eq < 0 ? tok : tok.slice(0, eq);
        let val: string | null = eq < 0 ? null : tok.slice(eq + 1);
        const known = lookup(node, name);
        if (!known) {
          errors.push(`${where(path)}: unknown flag ${name}`);
          i++;
          continue;
        }
        if (root.rest_command?.includes(known)) {
          flags.push([c(known), null]);
          nested.push(tokens.slice(i + 1));
          break;
        }
        if (node.flags[known]) {
          if (val === null) {
            if (missingValue()) {
              errors.push(`${binary}: ${name} needs a value`);
              i++;
              continue;
            }
            val = tokens[++i];
          }
        } else if (val !== null && val !== "true" && val !== "false") {
          errors.push(`${binary}: ${name} takes no value`);
        }
        flags.push([c(known), node.flags[known] ? val : null]);
        i++;
        continue;
      }
      const known = lookup(node, tok);
      if (known && root.rest_command?.includes(known)) {
        flags.push([c(known), null]);
        nested.push(tokens.slice(i + 1));
        break;
      }
      if (known) {
        let val: string | null = null;
        if (node.flags[known]) {
          if (missingValue()) {
            errors.push(`${binary}: ${tok} needs a value`);
            i++;
            continue;
          }
          val = tokens[++i];
        }
        flags.push([c(known), val]);
        i++;
        continue;
      }
      if (root.clusters && tok.length > 2) {
        for (let j = 1; j < tok.length; j++) {
          const f = "-" + tok[j];
          if (!(f in node.flags)) {
            errors.push(`${binary}: unknown flag ${f} in ${tok}`);
            break;
          }
          if (node.flags[f]) {
            let rest = tok.slice(j + 1);
            if (!rest) {
              if (missingValue()) {
                errors.push(`${binary}: ${f} needs a value`);
                break;
              }
              rest = tokens[++i];
            }
            flags.push([c(f), rest]);
            break;
          }
          flags.push([c(f), null]);
        }
        i++;
        continue;
      }
      errors.push(`${where(path)}: unknown flag ${tok}`);
      i++;
      continue;
    }
    const subs = node.subcommands ?? {};
    if (Object.keys(subs).length && levelArgs === 0) {
      const name = node.aliases?.[tok] ?? tok;
      if (name in subs) {
        node = subs[name];
        path.push(name);
        i++;
        continue;
      }
      if (!node.positional_root) {
        errors.push(`${where(path)}: unknown subcommand ${tok}`);
        return { nested };
      }
    }
    if (binary === "xargs") {
      nested.push(tokens.slice(i));
      break;
    }
    args.push(tok);
    levelArgs++;
    i++;
  }
  return { seg: { bin: binary, path, flags, args }, nested };
}

export function parse(cmd: string, schemas: Schemas = SCHEMAS as Schemas): { segments: Segment[]; errors: string[] } {
  const errors: string[] = [];
  let tokens: string[];
  try {
    tokens = tokenize(cmd);
  } catch (e) {
    return { segments: [], errors: [`cannot split: ${(e as Error).message}`] };
  }
  if (!tokens.length) return { segments: [], errors: ["empty command"] };
  const segments: Segment[] = [];
  const pending = [tokens];
  while (pending.length) {
    const toks = pending.shift()!;
    let cur: string[] = [];
    for (const t of [...toks, "|"]) {
      if (OPERATORS.has(t)) {
        if (cur.length) {
          const { seg, nested } = parseSegment(cur, errors, schemas);
          if (seg) segments.push(seg);
          pending.push(...nested.filter((n) => n.length));
        }
        cur = [];
      } else cur.push(t);
    }
  }
  return { segments, errors };
}

/** Problems with the command; empty when every binary, subcommand and flag is known. */
export const validate = (cmd: string, schemas?: Schemas) => parse(cmd, schemas).errors;

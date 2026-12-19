// S-70 (D-67): agents reach Spill only through the `spill` command. `spill call TOOL` runs one
// Spill tool as the agent, with arguments as flags, JSON on stdin, or JSON as the last argument,
// and `spill help TOOL` says what a tool takes.
import { existsSync, fstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Board } from "./board";
import { cut, writeLog } from "./log";
import type { Store } from "./store";
import { TOOLS, type Tool } from "./tools";

type Content = { type: string; text?: string; data?: string; mimeType?: string };
export type ToolResult = { ok: boolean; text: string; content: Content[] };

type Schema = { type?: string | string[]; items?: Schema; description?: string; enum?: string[]; properties?: Record<string, Schema> };

export function findTool(name: string): Tool | undefined {
  return TOOLS.find((t) => t.name === name || t.name === `spill_${name}`);
}

const props = (t: Tool) => t.inputSchema.properties as Record<string, Schema>;

// Req 3: a tool's arguments, with their types and which are required.
function typeName(s: Schema): string {
  if (s.enum) return s.enum.join("|");
  const t = Array.isArray(s.type) ? s.type.join("|") : s.type ?? "any";
  if (t === "array") return `${s.items ? typeName(s.items) : "any"} list`;
  return t;
}

export function toolList(): string {
  return TOOLS.filter((t) => !t.hidden)
    .map((t) => `${t.name.padEnd(30)} ${t.description.split(/(?<=[.:]) /)[0]}`)
    .join("\n");
}

export function toolHelp(name: string): string {
  const t = findTool(name);
  if (!t) throw new Error(`No tool ${name}. Run \`spill help\` for the list.`);
  const req = new Set(t.inputSchema.required ?? []);
  const args = Object.entries(props(t)).map(([k, s]) => {
    const head = `  --${k} <${typeName(s)}>${req.has(k) ? "  (required)" : ""}`;
    return s.description ? `${head}\n      ${s.description}` : head;
  });
  return [
    `spill call ${t.name}${args.length ? " [--flag value ...]" : ""}`,
    "",
    t.description,
    "",
    args.length ? `Arguments:\n${args.join("\n")}` : "No arguments.",
    "",
    "Lists: repeat the flag or separate with commas (--done 3,4). Objects and lists of objects: JSON (--results '[...]').",
    "Or put every argument in one JSON object in a file and pass it with @: spill call TOOL @args.json",
  ].join("\n");
}

// Req 2: --key value / --key=value, typed by the tool's schema.
const camel = (k: string) => k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

function convert(key: string, raw: string, s: Schema): unknown {
  const types = (Array.isArray(s.type) ? s.type : [s.type ?? ""]).map((t) => (t === "integer" ? "number" : t));
  const json = () => {
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(`--${key} takes JSON; got ${raw}`);
    }
  };
  if (types.includes("boolean") && /^(true|false)$/.test(raw)) return raw === "true";
  if (types.includes("number") && raw.trim() !== "" && !Number.isNaN(Number(raw))) return Number(raw);
  if (types.includes("string")) return raw;
  if (types.includes("number")) throw new Error(`--${key} takes a number; got ${raw}`);
  if (types.includes("boolean")) throw new Error(`--${key} takes true or false; got ${raw}`);
  if (types.includes("object")) return json();
  if (types.includes("array")) {
    if (raw.trim().startsWith("[")) return json();
    const item = s.items ?? {};
    const itemTypes = Array.isArray(item.type) ? item.type : [item.type ?? "string"];
    if (itemTypes.includes("object")) return [json()];
    return raw.split(",").map((p) => p.trim()).filter(Boolean).map((p) => convert(key, p, item));
  }
  // No type in the schema: JSON when it parses, else the text.
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function parseFlags(t: Tool, argv: string[]): Record<string, unknown> {
  const schema = props(t);
  const out: Record<string, unknown> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error(`Unexpected ${a}: arguments are --flag value pairs (see \`spill help ${t.name}\`)`);
    let [key, value] = a.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
    key = schema[key] ? key : camel(key);
    const s = schema[key];
    if (!s) throw new Error(`${t.name} has no --${key}. It takes: ${Object.keys(schema).map((k) => `--${k}`).join(", ") || "no arguments"}`);
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (value === undefined) {
      const next = argv[i + 1];
      if (types.includes("boolean") && (next === undefined || next.startsWith("--") || !/^(true|false)$/.test(next))) value = "true";
      else if (next === undefined) throw new Error(`--${key} needs a value`);
      else value = argv[++i];
    }
    const v = convert(key, value, s);
    // A repeated list flag adds to the list.
    out[key] = types.includes("array") && Array.isArray(out[key]) ? [...(out[key] as unknown[]), ...(v as unknown[])] : v;
  }
  return out;
}

// JSON from a pipe or file. A pipe nobody writes to must not hang a call without arguments.
async function stdinText(wait: boolean): Promise<string> {
  const s = fstatSync(0);
  if (!wait && !s.isFIFO() && !s.isFile() && !s.isSocket()) return "";
  const text = Bun.stdin.text();
  return wait ? text : Promise.race([text, Bun.sleep(2000).then(() => "")]);
}

export async function readArgs(t: Tool, argv: string[]): Promise<Record<string, unknown>> {
  if (argv.length && argv[0].startsWith("--")) return parseFlags(t, argv);
  // @path: the arguments as one JSON object in a file, so no shell quoting or redirection is needed.
  if (argv.length === 1 && argv[0].startsWith("@")) {
    const f = argv[0].slice(1);
    if (!existsSync(f)) throw new Error(`No such file: ${f}`);
    argv = [readFileSync(f, "utf8")];
  }
  const raw = !argv.length || argv[0] === "-" ? await stdinText(argv[0] === "-") : argv.join(" ");
  let args: unknown;
  try {
    args = raw.trim() ? JSON.parse(raw) : {};
  } catch (e) {
    throw new Error(`The arguments are not valid JSON: ${(e as Error).message}. Flags avoid quoting: see \`spill help ${t.name}\``);
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("The arguments must be one JSON object");
  return args as Record<string, unknown>;
}

// One tool call as the agent. A failure is logged (S-54) with its arguments, cut.
export function runTool(store: Store, name: string, args: Record<string, unknown>): ToolResult {
  const tool = findTool(name);
  if (!tool) return { ok: false, text: `No tool ${name}. Run \`spill help\` for the list.`, content: [] };
  try {
    // Req 4: a missing required argument fails naming the flag, with the tool's own reason when it gives one.
    const missing = (tool.inputSchema.required ?? []).filter((k) => args[k] === undefined || args[k] === null || args[k] === "");
    const need = `${tool.name} needs ${missing.map((k) => `--${k}`).join(", ")} (see \`spill help ${tool.name}\`)`;
    let out: ReturnType<Tool["run"]>;
    try {
      out = tool.run(new Board(store, "claude"), args);
    } catch (e) {
      throw missing.length ? new Error(`${need}. ${(e as Error).message}`) : e;
    }
    if (missing.length && typeof out === "string") throw new Error(need);
    const content: Content[] = typeof out === "string" ? [{ type: "text", text: out }] : out.content;
    const ok = typeof out === "string" || !out.isError;
    return { ok, text: content.filter((c) => c.type === "text").map((c) => c.text).join("\n"), content };
  } catch (e) {
    const msg = (e as Error).message;
    writeLog(store, { source: "agent", level: "error", what: tool.name, card: typeof args.id === "string" ? args.id : typeof args.spec === "string" ? args.spec : undefined, message: `${msg} (arguments: ${JSON.stringify(cut(args))})` });
    return { ok: false, text: msg, content: [{ type: "text", text: msg }] };
  }
}

// Req 1: images (design screenshots) are saved as PNG files and their paths printed.
export function printable(r: ToolResult, dir = process.env.TMPDIR ?? "/tmp"): string {
  return r.content
    .map((c, i) => {
      if (c.type === "text") return c.text;
      const f = join(dir, `spill-${Date.now()}-${i}.png`);
      writeFileSync(f, Buffer.from(c.data ?? "", "base64"));
      return `Image saved to ${f}`;
    })
    .join("\n");
}

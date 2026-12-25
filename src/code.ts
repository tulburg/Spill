// S-70 (D-92): code mode. An agent sends Spill one script (`spill code`) that calls the board's
// functions, src/tools.ts, and uses what they return. The script runs in src/engine.ts, which can
// reach nothing else; this file runs its calls on the board, checks their arguments, and prints what
// the script prints.
import { Board } from "./board";
import type { Store } from "./store";
import { cut, writeLog } from "./log";
import { selfCommand } from "./self";
import type { FromEngine } from "./engine";
import { ConfirmFirst, type Schema, TOOLS, type Tool } from "./tools";

const TIME_LIMIT = 30_000;
const OUTPUT_LIMIT = 20_000;

const fields = (t: Tool) => t.inputSchema.properties as Record<string, Schema>;

// Finds a function by any way of writing it: setStatus, spill.setStatus, or the old spill_set_status.
export function findTool(name: string): Tool | undefined {
  const n = name.replace(/^spill[._]/, "").replace(/\(.*$/, "");
  const camel = n.replace(/^design_/, "design.").replace(/_([a-z])/g, (_, c) => c.toUpperCase());
  return TOOLS.find((t) => t.name === camel);
}

export function closest(word: string, among: string[]): string | undefined {
  const w = word.toLowerCase();
  const far = (a: string, b: string) => {
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) row = row.reduce<number[]>((r, up, j) => (j ? [...r, Math.min(up + 1, r[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))] : [i]), []);
    return row[b.length];
  };
  const best = among.map((x) => ({ x, d: x.toLowerCase().startsWith(w) && w.length > 2 ? 0.5 : far(w, x.toLowerCase()) })).sort((a, b) => a.d - b.d)[0];
  return best && best.d <= Math.max(1, Math.floor(word.length / 3)) ? best.x : undefined;
}

// Req 10: the signatures.
function typeName(s: Schema): string {
  if (s.enum) return s.enum.map((e) => JSON.stringify(e)).join(" | ");
  const one = (t: string): string => {
    if (t === "array") {
      const item = s.items ? typeName(s.items) : "any";
      return item.includes("|") ? `(${item})[]` : `${item}[]`;
    }
    if (t === "object") return s.properties ? objectType(s.properties, s.required) : "{ [property]: string | number }";
    return t === "integer" ? "number" : t;
  };
  return (Array.isArray(s.type) ? s.type : [s.type ?? "any"]).map(one).join(" | ");
}
const objectType = (p: Record<string, Schema>, required: string[] = []) =>
  `{ ${Object.entries(p)
    .map(([k, s]) => `${k}${required.includes(k) ? "" : "?"}: ${typeName(s)}`)
    .join(", ")} }`;

export function signature(t: Tool): string {
  const p = fields(t);
  const req = t.inputSchema.required ?? [];
  const inOrder = t.pos && Object.keys(p).every((k) => t.pos!.includes(k));
  const args = inOrder
    ? t.pos!.map((k) => `${k}${req.includes(k) ? "" : "?"}: ${typeName(p[k])}`).join(", ")
    : Object.keys(p).length
      ? `${(t.pos ?? []).map((k) => `${k}${req.includes(k) ? "" : "?"}: ${typeName(p[k])}, `).join("")}${objectType(Object.fromEntries(Object.entries(p).filter(([k]) => !t.pos?.includes(k))), req)}${req.some((k) => !t.pos?.includes(k)) ? "" : "?"}`
      : "";
  return `spill.${t.name}(${args.replace(/\}\?$/, "} (optional)")}): ${t.returns}`;
}

// What goes in one argument, short: [{text, done?}], [cardId], new|changed|removed.
function shape(k: string, s: Schema): string {
  if (s.enum) return s.enum.join("|");
  const type = Array.isArray(s.type) ? s.type[0] : s.type;
  if (type === "array") return `[${s.items ? shape(k, { description: s.description, ...s.items }) : ""}]`;
  if (s.properties) {
    const inner = Object.entries(s.properties).map(([n, x]) => `${n}${s.required?.includes(n) ? "" : "?"}${x.enum || x.type === "array" ? `: ${shape(n, x)}` : ""}`);
    return `{${inner.join(", ")}}`;
  }
  if (type === "string" && /^(blocks|depends_on|discussing|next)$/.test(k)) return "cardId";
  return type === "integer" ? "number" : (type ?? "any");
}
// The whole list in a few lines, for the connect reply. A plain text or true/false argument is only
// named; lists, objects and fixed choices show what goes in them, so an agent need not guess.
export function shortList(): string {
  return TOOLS.map((t) => {
    const req = t.inputSchema.required ?? [];
    const rest = Object.keys(fields(t)).filter((k) => !t.pos?.includes(k));
    const name = (k: string) => {
      const s = fields(t)[k];
      return `${k}${req.includes(k) ? "" : "?"}${s.enum || ["array", "object"].includes(String(s.type)) ? `: ${shape(k, s)}` : ""}`;
    };
    return `${t.name}(${[...(t.pos ?? []).map(name), ...(rest.length ? [`{${rest.map(name).join(", ")}}`] : [])].join(", ")})`;
  }).join("  ");
}

// S-70 req 24: always this one command, so that allowing it once covers every script.
export const SCRIPT_FILE = ".spill/script.ts";
export const howToRun = (script: string, command = "spill code") => `Write this to ${SCRIPT_FILE} with your file tool:\n${script}\nthen run: ${command}`;
export const INBOX_SCRIPT = "for (const e of spill.inbox()) print(e.by, e.action, e.card, e.text);";
export const CODE_EXAMPLE = howToRun(INBOX_SCRIPT);

export function functionList(): string {
  return [
    "Agents work the board with a script, in JavaScript or TypeScript. It calls these functions and prints what it needs:",
    "",
    CODE_EXAMPLE,
    "",
    "Card: { id, kind, status, title, section, version, links }. FullCard adds body, comments [{ by, at, text }] and files.",
    "Event: { at, by, action, card, title, text, thread }. `spill help NAME` explains one function, with an example.",
    "",
    ...TOOLS.map((t) => `${signature(t)}\n    ${t.description.split(/(?<=[.:]) /)[0]}`),
  ].join("\n");
}

export function functionHelp(name: string): string {
  const t = findTool(name);
  if (!t) {
    const near = closest(name.replace(/^spill[._]/, ""), TOOLS.map((x) => x.name));
    throw new Error(`No function ${name}.${near ? ` Did you mean ${near}?` : ""}\nSee them all with: spill help`);
  }
  const req = new Set(t.inputSchema.required ?? []);
  const args = Object.entries(fields(t)).map(([k, s]) => `  ${k}: ${typeName(s)}${req.has(k) ? "  (required)" : ""}${s.description ? `\n      ${s.description}` : ""}`);
  return [signature(t), "", "Example:", `  ${t.example}`, "", ...(args.length ? ["Arguments:", ...args, ""] : []), t.description].join("\n");
}

// Req 11: arguments are checked against the function's schema before it runs.
function check(at: string, v: unknown, s: Schema): unknown {
  const types = (Array.isArray(s.type) ? s.type : s.type ? [s.type] : []).map((t) => (t === "integer" ? "number" : t));
  if (types.includes("array") && !Array.isArray(v) && v !== null) v = [v];
  // A text where an object with one required text goes, steps: ["Write the parser"], is that text.
  const only = s.required?.length === 1 && s.properties?.[s.required[0]]?.type === "string" ? s.required[0] : undefined;
  if (typeof v === "string" && only && types.includes("object")) v = { [only]: v };
  const is = v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
  if (types.length && !types.includes(is)) throw new Error(`${at} takes ${typeName(s)}; got ${is === "string" ? JSON.stringify(cut(v)) : is}`);
  if (s.enum && !s.enum.includes(v as string)) throw new Error(`${at} is one of ${s.enum.join(", ")}; got ${JSON.stringify(v)}`);
  if (Array.isArray(v)) return s.items ? v.map((x, i) => check(`${at}[${i}]`, x, s.items!)) : v;
  if (is === "object" && s.properties) return checkObject(at, v as Record<string, unknown>, s.properties, s.required);
  return v;
}
function checkObject(at: string, o: Record<string, unknown>, p: Record<string, Schema>, required: string[] = []): Record<string, unknown> {
  const names = Object.keys(p);
  const missing = required.filter((k) => o[k] === undefined || o[k] === null || o[k] === "");
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (!names.includes(k)) {
      const near = closest(k, names) ?? (missing.length === 1 ? missing[0] : undefined);
      throw new Error(`${at} has no ${k}${near ? `; did you mean ${near}?` : `. It takes: ${names.join(", ") || "no arguments"}`}`);
    }
    if (v !== undefined && v !== null) out[k] = check(`${at} ${k}`, v, p[k]);
  }
  const why = missing.length === 1 ? p[missing[0]].description : undefined;
  if (missing.length) throw new Error(`${at} needs ${missing.join(", ")}${why ? `: ${why}` : ""}`);
  return out;
}

// spill.comment("S-3", "text"), spill.comment({ id, text }) and spill.get("S-3") all give one object.
export function toArgs(t: Tool, given: unknown[]): Record<string, unknown> {
  const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  while (given.length && given.at(-1) === null) given = given.slice(0, -1); // undefined arrives as null
  const last = given.at(-1);
  // One object where a list goes in order, files("S-3", { path, change }), is that list's one item.
  const item = isObject(last) && given.length > 1 && fields(t)[t.pos?.[given.length - 1] ?? ""]?.type === "array" && !Object.keys(last).some((k) => k in fields(t));
  const named = isObject(last) && !item ? last : undefined;
  const ordered = named ? given.slice(0, -1) : given;
  if (ordered.length > (t.pos?.length ?? 0)) throw new Error(`${t.name} takes ${t.pos ? `${t.pos.join(", ")}${Object.keys(fields(t)).length > t.pos.length ? ", then an object" : ""}` : Object.keys(fields(t)).length ? "one object" : "no arguments"}: ${signature(t)}`);
  const o = { ...Object.fromEntries(ordered.map((v, i) => [t.pos![i], v])), ...named };
  return checkObject(t.name, o, fields(t), t.inputSchema.required);
}

export type CallResult = { ok: boolean; text: string; data?: unknown; note?: string; reads?: boolean; confirm?: boolean };

// One function call as the agent. A failure is logged (S-54) with its arguments, cut.
export function runTool(store: Store, name: string, given: unknown[]): CallResult {
  const t = findTool(name);
  if (!t) return { ok: false, text: `No function ${name}` };
  let args: Record<string, unknown> = {};
  try {
    args = toArgs(t, given);
    const r = t.run(new Board(store, "claude"), args);
    return { ok: true, ...r, reads: t.reads || (t.name === "rejections" && !args.resolve) };
  } catch (e) {
    if (e instanceof ConfirmFirst) return { ok: false, text: e.message, confirm: true };
    const msg = plainError(e as Error);
    writeLog(store, { source: "agent", level: "error", what: t.name, card: typeof args.id === "string" ? args.id : typeof args.spec === "string" ? args.spec : undefined, message: `${msg} (arguments: ${JSON.stringify(cut(given))})` });
    return { ok: false, text: msg };
  }
}

// Req 16: a write the agent's sandbox stopped reads like a Spill failure unless it is named.
export function plainError(e: Error): string {
  const x = e as NodeJS.ErrnoException;
  return ["EPERM", "EACCES", "EROFS"].includes(x.code ?? "") ? `Can't write ${x.path ?? "a file"}: your sandbox blocks it (this is not a Spill failure)` : e.message;
}

export type CodeResult = { ok: boolean; out: string; error?: string };

// Run a script and gather what it prints. On a failure, what it already changed is listed, so the
// agent does not do it twice; and an inbox it read is unread again, so nothing the user did is lost.
export async function runCode(store: Store, script: string, opts: { timeoutMs?: number } = {}): Promise<CodeResult> {
  if (!script.trim()) return { ok: false, out: "", error: `There is no script to run. ${CODE_EXAMPLE}\nFAILED: the script is empty` };
  let ts: string | undefined;
  let tsError: { message: string; line?: number } | undefined;
  try {
    ts = new Bun.Transpiler({ loader: "ts" }).transformSync(`globalThis.__s = async () => {${script}\n}`).replace(/^\s*globalThis\.__s = async \(\) => \{/, "").replace(/\}\s*;?\s*$/, "");
  } catch (e) {
    const x = ((e as AggregateError).errors?.[0] ?? e) as { message: string; position?: { line: number } };
    tsError = { message: x.message, line: x.position?.line };
  }

  let out = "";
  let long = false;
  const print = (s: string) => {
    if (out.length < OUTPUT_LIMIT) out += `${s}\n`;
    if (out.length >= OUTPUT_LIMIT) long = true;
  };
  const did: string[] = [];
  const notes = new Set<string>();
  let failed: { text: string; name: string; confirm?: boolean } | undefined;
  const cursor = store.inboxCursor();
  let readInbox = false;

  const p = Bun.spawn(selfCommand("code-engine"), { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const write = (m: object) => {
    p.stdin.write(`${JSON.stringify(m)}\n`);
    p.stdin.flush();
  };
  // Only the script's own time counts, not the time Spill takes to answer it (a first screenshot
  // compiles the renderer).
  let leftMs = opts.timeoutMs ?? TIME_LIMIT;
  let since = Date.now();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout>;
  const running = () => {
    since = Date.now();
    timer = setTimeout(() => {
      timedOut = true;
      p.kill(9);
    }, Math.max(1, leftMs));
  };
  running();
  write({ names: TOOLS.map((t) => t.name), js: script, ts });

  let end: Extract<FromEngine, { end: true }> | undefined;
  let buf = "";
  const text = new TextDecoder();
  for await (const c of p.stdout) {
    buf += text.decode(c, { stream: true });
    for (let nl = buf.indexOf("\n"); nl >= 0 && !timedOut; nl = buf.indexOf("\n")) {
      const m = JSON.parse(buf.slice(0, nl)) as FromEngine;
      buf = buf.slice(nl + 1);
      if ("print" in m) print(m.print);
      else if ("end" in m) end = m;
      else {
        clearTimeout(timer!);
        leftMs -= Date.now() - since;
        const r = runTool(store, m.call, m.args);
        if (r.ok) {
          if (m.call === "inbox") readInbox = true;
          const [first, ...rest] = r.text.split("\n");
          if (!r.reads) {
            did.push(first.replace(/\s{2,}/g, " ").trim().slice(0, 90));
            if (rest.length) notes.add(rest.join("\n").trim());
          }
          if (r.note) notes.add(r.note);
          write({ value: r.data ?? null });
        } else {
          failed = { text: r.text, name: m.call, confirm: r.confirm };
          write({ error: r.text });
        }
        running();
      }
    }
  }
  clearTimeout(timer!);
  await p.exited;

  if (long) out = `${out.slice(0, OUTPUT_LIMIT).trimEnd()}\n[cut at ${OUTPUT_LIMIT} characters: print less, or filter in the script]\n`;
  const said = notes.size ? `${out && !out.endsWith("\n") ? "\n" : ""}\n${[...notes].map((n) => `Note: ${n}`).join("\n")}\n` : "";
  if (end && !end.error) {
    // Nothing printed: say what changed, so a script of writes is not answered with silence.
    const quiet = out ? "" : did.length ? `${did.join("\n")}\n` : "The script ran and printed nothing. Use print(...) to see a result.\n";
    return { ok: true, out: (out + quiet + said).trimEnd() };
  }

  if (readInbox) store.setInboxCursor(cursor);
  const seconds = (opts.timeoutMs ?? TIME_LIMIT) / 1000;
  let line = end?.line;
  let why = timedOut ? `The script was stopped after ${seconds} seconds` : (end?.error ?? "The script engine stopped unexpectedly");
  if (end?.ts) line = originalLine(script, ts!, line);
  else if (/^SyntaxError/.test(why) && tsError) (why = `SyntaxError: ${tsError.message}`), (line = tsError.line ?? line);
  if (/No module loader/.test(why) || (/^SyntaxError/.test(why) && /^\s*import\b/m.test(script))) why = "a script can't import anything; it has the spill functions, print and plain JavaScript";
  let fn = failed && why === failed.text ? findTool(failed.name) : undefined;
  const unknown = /^spill\.(\S+) is not a Spill function/.exec(why)?.[1];
  if (unknown) {
    const near = closest(unknown, TOOLS.map((x) => x.name));
    fn = findTool(near ?? "");
    if (near) why = `there is no spill.${unknown}; did you mean spill.${near}?`;
  }
  const confirm = !!fn && !unknown && failed?.confirm;
  const fix = timedOut ? "Do less in one script, and check its loops end." : fn ? `This works: ${fn.example}` : "See the functions with: spill help";
  return {
    ok: false,
    out: out.trimEnd(),
    // Req 13: the reason comes last, where an agent that reads only the end of the output sees it.
    error: [...(confirm ? [] : [fix]), ...(did.length ? [`Already done, so don't repeat it: ${did.join("; ")}`] : []), ...(readInbox ? ["Your inbox is unread again."] : []), confirm ? `${line ? `Line ${line}: ` : ""}${why}` : `FAILED${line ? ` at line ${line}` : ""}: ${why.replace(/\s*\n\s*/g, " ")}`].join("\n"),
  };
}

// TypeScript is stripped before it runs, which can move lines: find the line the agent wrote.
function originalLine(script: string, ts: string, line?: number): number | undefined {
  const words = (s: string) => new Set(s.match(/[\w$]+/g) ?? []);
  const want = words(ts.split("\n")[(line ?? 0) - 1] ?? "");
  if (!want.size) return undefined;
  const scores = script.split("\n").map((l) => [...want].filter((w) => words(l).has(w)).length / want.size);
  const best = Math.max(...scores);
  return best >= 0.6 && scores.filter((x) => x === best).length === 1 ? scores.indexOf(best) + 1 : undefined;
}

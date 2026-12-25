// S-70 req 19: runs one script in macOS's own JavaScriptCore, in a fresh context that has nothing but
// the language: no files, network, processes, environment or imports. Agents may run `spill` without
// asking, so a script must not be able to do more than call the board's functions.
//
// This runs in a process of its own (`spill code-engine`), which src/code.ts starts, talks to over
// stdin and stdout with one JSON object per line, and stops when the script takes too long. The board
// is only ever touched by the parent, so stopping this process never cuts a change in half.
import { dlopen, FFIType as T, JSCallback, ptr, toArrayBuffer } from "bun:ffi";
import { readSync, writeSync } from "node:fs";

export type FromEngine = { call: string; args: unknown[] } | { print: string } | { end: true; error?: string; line?: number; ts?: boolean };
export type ToEngine = { names: string[]; js: string; ts?: string } | { value: unknown } | { error: string };

const chunk = Buffer.alloc(65536);
let left = Buffer.alloc(0);
function readLine(): string {
  for (;;) {
    const nl = left.indexOf(10);
    if (nl >= 0) {
      const line = left.toString("utf8", 0, nl);
      left = left.subarray(nl + 1);
      return line;
    }
    let n = 0;
    try {
      n = readSync(0, chunk);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EAGAIN") throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
      continue;
    }
    if (!n) process.exit(1); // the parent is gone
    left = Buffer.concat([left, chunk.subarray(0, n)]);
  }
}
function send(m: FromEngine): void {
  const b = Buffer.from(`${JSON.stringify(m)}\n`);
  for (let at = 0; at < b.length; ) {
    try {
      at += writeSync(1, b, at);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EAGAIN") throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    }
  }
}

// The functions as the script sees them, and print. The bridge is taken off the global object first.
const PRELUDE = `(names => {
  const bridge = globalThis.__bridge; delete globalThis.__bridge;
  const { parse, stringify } = JSON;
  const call = (name, args) => { const r = parse(bridge("call", stringify({ call: name, args }))); if ("error" in r) throw new Error(r.error); return r.value; };
  const show = v => { if (typeof v === "string") return v; if (v instanceof Error) return String(v); try { return stringify(v, null, v && typeof v === "object" && stringify(v).length > 100 ? 1 : 0) ?? String(v); } catch { return String(v); } };
  const print = (...v) => { bridge("print", v.map(show).join(" ")); };
  const spill = {};
  for (const n of names) { const [a, b] = n.split("."); const f = (...args) => call(n, args); if (b) (spill[a] ??= {})[b] = f; else spill[a] = f; }
  const known = names.map(n => n.split(".").pop());
  const guard = (o, path) => new Proxy(Object.freeze(o), { get(t, k) { if (k in t || typeof k === "symbol" || k === "then" || k === "toJSON") return t[k]; throw new Error(path + "." + k + " is not a Spill function. They are: " + Object.keys(t).join(", ")); } });
  for (const k of Object.keys(spill)) if (typeof spill[k] === "object") spill[k] = guard(spill[k], "spill." + k);
  const fixed = (k, value) => Object.defineProperty(globalThis, k, { value, writable: false, configurable: false });
  fixed("spill", guard(spill, "spill")); fixed("print", print);
  fixed("console", Object.freeze({ log: print, info: print, warn: print, error: print }));
  let end = { end: true, error: "The script stopped waiting for something that never finishes" };
  fixed("__run", (run) => { run().then(() => { end = { end: true }; }, e => { end = { end: true, error: e instanceof Error ? (e.name === "Error" ? "" : e.name + ": ") + e.message : String(e), line: Number(/(?:^|@|\\b)script:(\\d+)/m.exec(e?.stack ?? "")?.[1]) || undefined }; }); });
  fixed("__end", () => stringify(end));
})`;

export function runEngine(): void {
  const { symbols: J } = dlopen("/System/Library/Frameworks/JavaScriptCore.framework/JavaScriptCore", {
    JSGlobalContextCreate: { args: [T.ptr], returns: T.ptr },
    JSContextGetGlobalObject: { args: [T.ptr], returns: T.ptr },
    JSStringCreateWithUTF8CString: { args: [T.ptr], returns: T.ptr },
    JSStringGetMaximumUTF8CStringSize: { args: [T.ptr], returns: T.u64 },
    JSStringGetUTF8CString: { args: [T.ptr, T.ptr, T.u64], returns: T.u64 },
    JSStringRelease: { args: [T.ptr], returns: T.void },
    JSCheckScriptSyntax: { args: [T.ptr, T.ptr, T.ptr, T.i32, T.ptr], returns: T.bool },
    JSEvaluateScript: { args: [T.ptr, T.ptr, T.ptr, T.ptr, T.i32, T.ptr], returns: T.ptr },
    JSValueToStringCopy: { args: [T.ptr, T.ptr, T.ptr], returns: T.ptr },
    JSValueMakeString: { args: [T.ptr, T.ptr], returns: T.ptr },
    JSValueToNumber: { args: [T.ptr, T.ptr, T.ptr], returns: T.f64 },
    JSObjectGetProperty: { args: [T.ptr, T.ptr, T.ptr, T.ptr], returns: T.ptr },
    JSObjectMakeFunctionWithCallback: { args: [T.ptr, T.ptr, T.function], returns: T.ptr },
    JSObjectSetProperty: { args: [T.ptr, T.ptr, T.ptr, T.ptr, T.u32, T.ptr], returns: T.void },
  });
  const ctx = J.JSGlobalContextCreate(null)!;
  const js = (s: string) => J.JSStringCreateWithUTF8CString(ptr(Buffer.from(`${s.replaceAll("\0", "")}\0`)))!;
  const str = (v: unknown): string => {
    const s = J.JSValueToStringCopy(ctx, v as never, null)!;
    const b = Buffer.alloc(Number(J.JSStringGetMaximumUTF8CStringSize(s)));
    const n = Number(J.JSStringGetUTF8CString(s, ptr(b), BigInt(b.length)));
    J.JSStringRelease(s);
    return b.toString("utf8", 0, n - 1);
  };
  const bridge = new JSCallback(
    (_ctx: number, _fn: number, _this: number, _n: number, args: number) => {
      const a = new BigUint64Array(toArrayBuffer(args as never, 0, 16));
      const what = str(Number(a[0]));
      const text = str(Number(a[1]));
      let answer = "";
      if (what === "print") send({ print: text });
      else {
        send(JSON.parse(text));
        answer = readLine();
      }
      const s = js(answer);
      const v = J.JSValueMakeString(ctx, s);
      J.JSStringRelease(s);
      return v;
    },
    { args: [T.ptr, T.ptr, T.ptr, T.u64, T.ptr, T.ptr], returns: T.ptr },
  );
  J.JSObjectSetProperty(ctx, J.JSContextGetGlobalObject(ctx), js("__bridge"), J.JSObjectMakeFunctionWithCallback(ctx, js("bridge"), bridge.ptr as never), 0, null);

  const start = JSON.parse(readLine()) as Extract<ToEngine, { js: string }>;
  J.JSEvaluateScript(ctx, js(`${PRELUDE}(${JSON.stringify(start.names)})`), null, null, 1, null);
  // On the script's own first line, so its line numbers are the ones the agent wrote.
  const wrap = (code: string) => js(`__run(async () => {${code}\n})`);
  const exc = new BigUint64Array(1);
  const file = js("script");
  const valid = (code: string) => J.JSCheckScriptSyntax(ctx, wrap(code), file, 1, ptr(exc));
  const ts = !valid(start.js) && start.ts !== undefined;
  if (ts ? !valid(start.ts!) : exc[0]) {
    const e = Number(exc[0]);
    const line = J.JSValueToNumber(ctx, J.JSObjectGetProperty(ctx, e as never, js("line"), null), null);
    return send({ end: true, error: str(e), line: line || undefined, ...(ts ? { ts } : {}) });
  }
  J.JSEvaluateScript(ctx, wrap(ts ? start.ts! : start.js), null, file, 1, null);
  const end = JSON.parse(str(J.JSEvaluateScript(ctx, js("__end()"), null, null, 1, null)));
  send(ts ? { ...end, ts } : end);
}

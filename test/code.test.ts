// S-70 v2: agents work the board in code mode.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agents, takeWaitingJoins } from "../src/agents";
import { Board } from "../src/board";
import { CODE_EXAMPLE, closest, findTool, functionHelp, functionList, runCode, signature } from "../src/code";
import { Designs } from "../src/designs";
import { readLog } from "../src/log";
import { RULES, SHIPPED, rulesHash } from "../src/rules";
import { CONNECT_LIMIT, connectText, setupFiles, setupNext, updatePointer } from "../src/setup";
import { Store } from "../src/store";
import { TOOLS } from "../src/tools";

const REPO = join(import.meta.dir, "..");
const CLI = join(REPO, "src", "cli.ts");
const made: string[] = [];
const temp = (name = "spill-code-") => {
  const d = mkdtempSync(join(tmpdir(), name));
  made.push(d);
  return d;
};
process.env.SPILL_LOG_DIR ??= temp("spill-logs-");
for (const k of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_HOST_SESSION_ID", "SPILL_AGENT"]) delete process.env[k];
const agentsFile = process.env.SPILL_AGENTS_FILE;
afterAll(() => {
  if (agentsFile === undefined) delete process.env.SPILL_AGENTS_FILE;
  else process.env.SPILL_AGENTS_FILE = agentsFile;
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

let root: string;
let store: Store;
let claude: Board;
let user: Board;
beforeEach(() => {
  root = temp();
  process.env.SPILL_AGENTS_FILE = join(root, "agents.json");
  mkdirSync(join(root, ".spill", "cards"), { recursive: true });
  cpSync(join(REPO, ".spill", "config.json"), join(root, ".spill", "config.json"));
  store = new Store(join(root, ".spill"));
  claude = new Board(store, "claude");
  user = new Board(store, "user");
});
const code = (script: string, timeoutMs?: number) => runCode(store, script, { timeoutMs });
const sh = (args: string[], stdin?: string) => {
  const r = Bun.spawnSync([process.execPath, CLI, ...args], { cwd: root, env: process.env, stdin: stdin === undefined ? "ignore" : Buffer.from(stdin) });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};
const lastLine = (s?: string) => (s ?? "").trimEnd().split("\n").at(-1)!;

// A board with every card the examples name: S-1 done, S-2 discussing with a design and a reviewed
// pin, S-3 queued, S-4 rejected, S-5 active, Q-1 open and blocking S-2, the agent "helper" and T-1.
async function exampleBoard(at: string): Promise<Store> {
  mkdirSync(join(at, ".spill", "cards"), { recursive: true });
  cpSync(join(REPO, ".spill", "config.json"), join(at, ".spill", "config.json"));
  // Two specs are active: one being built, and one the setStatus example starts.
  const config = join(at, ".spill", "config.json");
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), maxActiveSpecs: 3 }));
  const s = new Store(join(at, ".spill"));
  const c = new Board(s, "claude");
  const u = new Board(s, "user");
  c.section({ title: "Tides" });
  for (const title of ["Tide source", "Tide times", "Alerts", "Tide times again", "Widgets"]) c.draftSpec({ title, section: "SEC-1", body: "## Purpose\nx\n\n## Requirements\n1. One" });
  for (const id of ["S-1", "S-5"]) {
    u.build({ id });
    c.setStatus({ id, status: "active" });
  }
  c.setStatus({ id: "S-1", status: "done" });
  u.build({ id: "S-3" });
  c.setStatus({ id: "S-2", status: "discussing" });
  u.setStatus({ id: "S-4", status: "rejected", note: "Same as S-2" });
  c.ask({ title: "Which beach?", body: "- A. Ericeira\n- B. Peniche", blocks: ["S-2"] });
  u.message("Hello");
  new Agents().add("helper", ["true"]);
  c.task({ spec: "S-3", agent: "helper", text: "x" });
  const d = new Designs(s);
  d.createArtboard({ spec: "S-2", title: "Today", styles: { width: 390, height: 844 } });
  const ud = new Designs(s, "user");
  ud.pin({ spec: "S-2", artboard: "ab-1", x: 10, y: 10, text: "Bigger" });
  ud.sendReview("S-2");
  return s;
}

describe("every function (S-70 reqs 9 to 11)", () => {
  test("has a signature, help, and an example that runs as printed", async () => {
    const list = functionList();
    const results = await Promise.all(
      TOOLS.map(async (t, i) => {
        expect(list).toContain(signature(t));
        expect(functionHelp(t.name)).toContain(t.example);
        const s = await exampleBoard(join(root, String(i)));
        const r = await runCode(s, t.example);
        return `${t.name}: ${r.error ?? "ok"}`;
      }),
    );
    expect(results).toEqual(TOOLS.map((t) => `${t.name}: ok`));
  }, 120_000);

  test("every tool agents had before code mode has a function", () => {
    const old = "board get ask section draft_spec update set_status comment link unlink record files propose_replace propose_delete delete rejections agents assign task task_done focus checks progress reply inbox design_list design_create_artboard design_write_html design_read design_update_styles design_duplicate design_delete design_screenshot design_feedback design_reply logs".split(" ");
    for (const n of old) expect(`${n} ${!!findTool(`spill_${n}`)}`).toBe(`${n} true`);
    expect(TOOLS.length).toBe(old.length);
  });

  test("a chain reads, filters and writes, and prints only what it prints", async () => {
    store = await exampleBoard(join(root, "x"));
    const r = await code(`
      type Row = { id: string; by: string[] };
      const rows: Row[] = spill.board({ kind: "spec", status: "discussing" }).map((s: any) => ({ id: s.id, by: s.links.filter((l: any) => l.type === "blocked_by").map((l: any) => l.target) }));
      for (const x of rows) print(x.id, x.by.join());
      const s = spill.draftSpec({ title: "New", checked: "none related" });
      spill.comment(s.id, "It's \\"quoted\\"\\nand long");
      print(spill.get(s.id).comments.at(-1).text);`);
    expect(r.error).toBeUndefined();
    expect(r.out).toStartWith('S-2 Q-1\nIt\'s "quoted"\nand long');
    expect(store.events().at(-1)).toMatchObject({ actor: "claude", action: "comment", card: "S-6" });
  });

  test("the closest specs come back as a readable list, not as a failure (S-61)", async () => {
    claude.draftSpec({ title: "Tide alerts before low tide", body: "## Purpose\nWarn surfers an hour before low tide." });
    const r = await code('spill.draftSpec({ title: "Low tide alerts", body: "## Purpose\\nWarn surfers before low tide." });');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^Line 1: Nothing was created\..*\nThe closest specs:\nS-1 \(draft\) Tide alerts before low tide\n   Warn surfers an hour/);
    expect(r.error).toEndWith('call draftSpec again with checked: { "S-1": "why nothing overlaps" }');
    expect(r.error).not.toMatch(/FAILED|This works/);
    expect(store.all().filter((c) => c.kind === "spec").length).toBe(1);
  });

  test("one text is a list of one, and a misspelled field or function names the right one", async () => {
    claude.draftSpec({ title: "a" });
    claude.draftSpec({ title: "b" });
    expect((await code('spill.ask({ title: "Q", blocks: "S-2" });')).ok).toBe(true);
    expect(store.get("Q-1").links).toEqual([{ type: "blocks", target: "S-2" }]);
    expect(lastLine((await code('spill.comment({ id: "S-1", body: "x" })')).error)).toBe("FAILED at line 1: comment has no body; did you mean text?");
    expect((await code('spill.files("S-1", { path: "a.ts", change: "new" })')).ok).toBe(true);
    expect((await code('spill.files("S-1", "a.ts")')).error).toContain('spill.files("S-3", [{ path:');
    expect((await code('spill.coment("S-1", "x")')).error).toContain("did you mean spill.comment?");
    expect(lastLine((await code('spill.setStatus("S-1")')).error)).toStartWith("FAILED at line 1: setStatus needs status");
    user.build({ id: "S-1" });
    claude.setStatus({ id: "S-1", status: "active" });
    expect((await code('spill.progress("S-1", { steps: ["One", { text: "Two" }] }); spill.progress({ id: "S-1", done: 1 });')).ok).toBe(true);
    expect(store.todos()["S-1"].items.map((x) => [x.text, x.done])).toEqual([["One", true], ["Two", false]]);
    expect(lastLine((await code('spill.focus({ discussing: "S-1", next: "Press Build" })')).error)).toContain('focus next takes card ids like "S-3"; words go in note');
    expect((await code('spill.focus({ discussing: "S-1" }); spill.focus({ discussing: [], next: [] })')).ok).toBe(true);
    expect(store.focus()).toBeNull();
    // In order, and by name, both work.
    expect((await code('spill.focus("S-1", "Building it"); spill.checks("S-1", [{ name: "a", pass: true }]); spill.checks("S-1", { running: true }); spill.checks("S-1", { results: [{ name: "b", pass: true }] });')).error).toBeUndefined();
    expect(store.focus()).toMatchObject({ discussing: ["S-1"], note: "Building it" });
    expect(store.checks()["S-1"].results.map((x) => x.name)).toEqual(["b"]);
    expect(closest("bord", ["board", "build"])).toBe("board");
    expect(store.get("S-1").comments).toBe("");
  });
});

describe("a script that fails (S-70 reqs 12, 13)", () => {
  test("a failed ask takes no number, and a script can catch it and go on", async () => {
    const r = await code('try { spill.ask({ title: "x", blocks: ["S-9"] }); } catch (e) { print(e.message); }\nprint(spill.ask({ title: "y" }).id);');
    expect(r.out).toBe("No card S-9\nQ-1");
    expect(store.all().length).toBe(1);
  });

  test("lists what it already did, says the line, and leaves the inbox unread", async () => {
    claude.draftSpec({ title: "a" });
    user.comment({ id: "S-1", text: "Look at this" });
    const r = await code('print(spill.inbox().length);\nspill.comment("S-1", "one");\nspill.ask({ title: "Two" });\nspill.setStatus("S-1", "queued");\nspill.comment("S-1", "never");');
    expect(r.ok).toBe(false);
    expect(r.out).toBe("1");
    expect(r.error).toContain("Already done, so don't repeat it: Commented on S-1; Created Q-1");
    expect(lastLine(r.error)).toStartWith("FAILED at line 4: Only the user can set queued");
    expect(store.get("S-1").comments).not.toContain("never");
    expect(claude.inbox().map((e) => e.detail)).toContain("Look at this");
    expect(readLog(store)[0]).toMatchObject({ source: "agent", what: "setStatus", card: "S-1" });
  });

  test("syntax and TypeScript errors give the line the agent wrote", async () => {
    expect(lastLine((await code("const a = 1;\nconst b = ;")).error)).toStartWith("FAILED at line 2: SyntaxError");
    expect(lastLine((await code("type X = {\n  id: string;\n};\nconst a: X = { id: 'x' };\n\nmissing(a);")).error)).toStartWith("FAILED at line 6: ReferenceError");
  });

  test("there is nothing to build, reject or answer with", () => {
    expect(TOOLS.map((t) => t.name).filter((n) => /build|reject$|approve|answer|revert/.test(n))).toEqual([]);
  });
});

describe("what a script can reach (S-70 reqs 19 to 21)", () => {
  test("no files, network, environment, programs or imports", async () => {
    const names = ["fetch", "process", "require", "Bun", "Deno", "XMLHttpRequest", "WebSocket", "EventSource", "Worker", "setTimeout", "load", "readFile", "importScripts", "$vm", "$", "__bridge", "module", "exports", "navigator"];
    const r = await code(`
      const g = Function("return this")();
      print("found:" + ${JSON.stringify(names)}.filter((n) => n in g || (0, eval)("typeof " + n) !== "undefined").join());
      print(spill.comment.constructor("return typeof process")());`);
    expect(r).toEqual({ ok: true, out: "found:\nundefined" });
    for (const s of ['await import("node:fs")', 'import fs from "node:fs";\nprint(fs)', 'await import("https://example.com/x.js")']) expect((await code(s)).error).toContain("can't import anything");
    expect((await code("spill.get = 2; print(typeof spill.get)")).out).not.toContain("number");
  });

  test("an endless loop is stopped and what it did is listed", async () => {
    claude.draftSpec({ title: "a" });
    const at = Date.now();
    const r = await code('spill.comment("S-1", "x"); for (;;) {}', 1500);
    expect(Date.now() - at).toBeLessThan(6000);
    expect(r.error).toContain("Commented on S-1");
    expect(lastLine(r.error)).toBe("FAILED: The script was stopped after 1.5 seconds");
  }, 15_000);

  test("long output is cut, with a note", async () => {
    const r = await code('for (let i = 0; i < 5000; i++) print("line " + i);');
    expect(r.out.length).toBeLessThan(20_200);
    expect(r.out).toEndWith("[cut at 20000 characters: print less, or filter in the script]");
  });

  test.if(existsSync("/usr/bin/sandbox-exec"))("runs, and connects, in a sandbox with no network and no writes outside the project", () => {
    claude.draftSpec({ title: "a" });
    const real = Bun.spawnSync(["/bin/pwd", "-P"], { cwd: root }).stdout.toString().trim();
    const profile = `(version 1)(allow default)(deny network*)(deny file-write*)(allow file-write* (subpath "${real}/.spill") (literal "/dev/null"))`;
    const run = (args: string[], stdin = "") => {
      const r = Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", profile, process.execPath, CLI, ...args], { cwd: root, env: process.env, stdin: Buffer.from(stdin) });
      return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
    };
    const r = run(["code"], 'spill.comment("S-1", "boxed"); print(spill.get("S-1").comments.length);');
    expect(r).toMatchObject({ code: 0, out: "1\n" });
    const c = run(["agent", "connect", "--name", "boxed"]);
    expect(c.err).toBe("");
    expect(c.out).toContain("Connected as boxed");
    expect(existsSync(process.env.SPILL_AGENTS_FILE!)).toBe(false);
    takeWaitingJoins(store);
    expect(readFileSync(process.env.SPILL_AGENTS_FILE!, "utf8")).toContain('"boxed"');
    expect(existsSync(join(root, ".spill", "joined.json"))).toBe(false);
    const shut = run(["agent", "add", "x", "--", "true"]);
    expect(shut.code).toBe(1);
    expect(shut.err).toContain("agents.json: your sandbox blocks it (this is not a Spill failure)");
  });
});

describe("the spill command (S-70 reqs 13, 14)", () => {
  test("spill code reads stdin or a file, and a failure ends with FAILED on stderr", () => {
    claude.draftSpec({ title: "a" });
    expect(sh(["code"], 'print("in")')).toEqual({ code: 0, out: "in\n", err: "" });
    writeFileSync(join(root, "plan.ts"), "const n: number = 2;\nprint(n);");
    expect(sh(["code", "plan.ts"]).out).toBe("2\n");
    // The file SPILL.md names is removed once it has run, and kept after a failure; others are kept.
    expect(existsSync(join(root, "plan.ts"))).toBe(true);
    const script = join(root, ".spill", "script.ts");
    writeFileSync(script, 'spill.get("S-7");');
    expect(sh(["code", ".spill/script.ts"]).code).toBe(1);
    expect(existsSync(script)).toBe(true);
    writeFileSync(script, 'print(spill.get("S-1").id);');
    expect(sh(["code", ".spill/script.ts"]).out).toBe("S-1\n");
    expect(existsSync(script)).toBe(false);
    const r = sh(["code"], 'print("a");\nspill.get("S-7");');
    expect(r).toMatchObject({ code: 1, out: "a\n" });
    expect(lastLine(r.err)).toBe("FAILED at line 2: No card S-7");
    expect(sh(["code"]).err).toContain("FAILED: the script is empty");
    // v3 req 24: the one command every script runs with.
    writeFileSync(script, 'print("file");');
    expect(sh(["code"], 'print("piped");').out).toBe("piped\n");
    expect(sh(["code"]).out).toBe("file\n");
    expect(existsSync(script)).toBe(false);
    writeFileSync(script, 'spill.get("S-7");');
    expect(sh(["code"]).code).toBe(1);
    expect(existsSync(script)).toBe(true);
    expect(sh(["code", "nope.ts"]).err).toContain("FAILED: no such file: nope.ts");
  });

  test("a pipe left open with nothing in it does not hide the script file", async () => {
    writeFileSync(join(root, ".spill", "script.ts"), 'print("file");');
    const p = Bun.spawn([process.execPath, CLI, "code"], { cwd: root, env: { ...process.env }, stdin: "pipe", stdout: "pipe" });
    expect(await new Response(p.stdout).text()).toBe("file\n");
    p.stdin.end();
  });

  test("no instruction or example teaches a script typed into the command line", () => {
    const texts = [functionList(), CODE_EXAMPLE, connectText(store, "Muse"), setupNext(true), ...[".spill/SPILL.md", "README.md", "CLAUDE.md"].map((f) => readFileSync(join(REPO, f), "utf8"))];
    for (const t of texts) expect(t).not.toMatch(/spill code[^\n]*<</);
  });

  test("the connect reply gives the narrow rule for the agent's own tool (D-101)", () => {
    const agents = new Agents();
    const reply = (name: string, kind?: string) => connectText(store, agents.join(name, root, { kind }).name);
    expect(reply("A", "claude")).toContain('"Bash(spill code:*)" and "Edit(/.spill/script.ts)"');
    expect(reply("B", "codex")).toContain('prefix_rule(pattern=["spill", "code"], decision="allow")');
    expect(reply("C", "opencode")).toContain('"resource": "spill code *"');
    expect(reply("D")).toContain("allow commands that start with `spill code`");
    for (const n of ["Claude Code", "Codex", "OpenCode", "D"]) {
      expect(connectText(store, n)).not.toContain("spill:*");
      expect(connectText(store, n).length).toBeLessThanOrEqual(6000);
    }
  });

  test.if(existsSync("/usr/bin/sandbox-exec"))("a script runs with everything outside the project closed to writing (v3 req 26)", () => {
    writeFileSync(join(root, ".spill", "script.ts"), 'spill.draftSpec({ title: "Tides", body: "x", checked: "none related" }); print("ok");');
    const profile = `(version 1)(allow default)(deny file-write*)(allow file-write* (subpath "${realpathSync(root)}") (subpath "/dev"))`;
    const p = Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", profile, process.execPath, CLI, "code"], { cwd: root, env: { ...process.env, SPILL_AGENTS_FILE: join(temp(), "agents.json"), SPILL_LOG_DIR: temp() } });
    expect(p.stderr.toString() + p.stdout.toString()).toContain("ok");
    expect(store.has("S-1")).toBe(true);
  });

  test("--help on any command only prints help", () => {
    const before = store.events().length;
    for (const c of ["code", "setup", "update", "board", "show", "build", "approve", "reject", "revert", "answer", "comment", "ask", "log", "logs", "focus", "message", "app", "run", "agent"]) {
      const r = sh([c, "--help"]);
      expect(`${c} ${r.code} ${r.out.includes(`spill ${c}`)}`).toBe(`${c} 0 true`);
    }
    expect(sh(["agent", "connect", "--help"]).out).toContain("spill agent connect");
    expect(new Agents().joinedTo(root)).toEqual([]);
    expect(store.events().length).toBe(before);
  }, 30_000);

  test("spill call and spill help tools are gone and say what to use", () => {
    claude.draftSpec({ title: "a" });
    for (const a of [["call", "spill_comment", "--id", "S-1", "--text", "x"], ["call", "spill_inbox", "--help"], ["help", "tools"]]) {
      const r = sh(a);
      expect(r.code).toBe(1);
      expect(r.err).toContain("spill code");
      expect(r.err).toContain("spill setup");
    }
    expect(store.get("S-1").comments).toBe("");
    expect(sh(["bord"]).err).toContain("Did you mean spill board?");
    expect(sh(["inbox"]).err).toContain("inbox is a function");
    expect(sh(["help"]).out).toContain("spill.setStatus(");
    expect(sh(["help", "setStatus"]).out).toContain("Example:");
  });
});

const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: REPO }).stdout.toString();
const committed = () => [...new Set(git("log", "--format=%H", "--", ".spill/SPILL.md").split("\n").filter(Boolean).map((c) => git("show", `${c}:.spill/SPILL.md`)))];

describe("connecting and setting up (S-70 reqs 15 to 17, 22)", () => {
  test("connect prints at most 6,000 characters, whatever is on the board", () => {
    for (const long of [false, true]) {
      user.message(long ? "A tide clock. ".repeat(900) : "A tide clock for surfers");
      const first = connectText(store, "codex");
      expect(first.length).toBeLessThanOrEqual(CONNECT_LIMIT);
      expect(first).toContain("A tide clock");
      expect(first).toContain("build it from the user's first message");
      expect(first.includes("[cut: read all of it")).toBe(long);
    }
    for (let i = 0; i < 80; i++) claude.draftSpec({ title: `Spec number ${i} with a title of some length` });
    const t = connectText(store, "codex");
    expect(t.length).toBeLessThanOrEqual(CONNECT_LIMIT);
    expect(t).toContain("S-1 draft");
    expect(t).toMatch(/and \d+ more: spill\.board\(\)/);
    expect(t).toContain(join(store.dir, "SPILL.md"));
    for (const f of TOOLS) expect(t).toContain(`${f.name}(`);
    expect(claude.inbox().length).toBe(2);
  });

  test("SPILL.md is under 20,000 characters, is what setup writes, and nothing teaches a removed command", () => {
    const r = temp();
    setupFiles(r, r);
    const rules = readFileSync(join(REPO, ".spill", "SPILL.md"), "utf8");
    expect(readFileSync(join(r, ".spill", "SPILL.md"), "utf8")).toBe(rules);
    expect(rules.length).toBeLessThan(20_000);
    for (const f of [".spill/SPILL.md", "CLAUDE.md", "README.md"]) {
      const text = readFileSync(join(REPO, f), "utf8");
      expect(`${f}: ${text.match(/spill call|spill_\w+|spill mcp|spill help tools/g) ?? "ok"}`).toBe(`${f}: ok`);
      for (const m of text.matchAll(/`spill\.((?:design\.)?[a-z]\w*)/gi)) if (!["design", "md", "app", "zip"].includes(m[1])) expect(`${f} ${m[1]} ${!!findTool(m[1])}`).toBe(`${f} ${m[1]} true`);
    }
  });

  test.if(committed().length > 0)("setup updates every SPILL.md ever committed, keeps an edited one, and a second run changes nothing", async () => {
    const r = temp();
    setupFiles(r, r);
    const file = join(r, ".spill", "SPILL.md");
    const s = new Store(join(r, ".spill"));
    for (const text of committed().filter((t) => t !== RULES)) {
      // A version missing here was changed without adding its hash to SHIPPED (src/rules.ts).
      expect(`${rulesHash(text)} ${SHIPPED.has(rulesHash(text))}`).toBe(`${rulesHash(text)} true`);
      writeFileSync(file, text);
      expect((await runCode(s, "spill.inbox()")).out).toContain("out of date");
      expect(setupFiles(r, r).join()).toContain("Updated .spill/SPILL.md");
      expect(readFileSync(file, "utf8")).toBe(RULES);
      expect(setupFiles(r, r)).toEqual([]);
    }
    expect((await runCode(s, "spill.inbox()")).out).not.toContain("out of date");
    writeFileSync(file, `${RULES}\nOurs.\n`);
    expect(setupFiles(r, r).join()).toContain("Kept .spill/SPILL.md");
    expect(readFileSync(file, "utf8")).toEndWith("Ours.\n");
  }, 30_000);

  test("setup corrects what earlier setups wrote in CLAUDE.md and keeps the rest, with a backup", () => {
    const r = temp();
    const lines = [
      "- If the Spill MCP server is not connected, use the file fallback in `.spill/` described in\n  `SPILL.md`, and say so once.",
      "- Reach the board with the `spill` command (`spill call TOOL --flag value`, `spill help tools` lists the tools). If it fails, say so; never edit the files in `.spill/` by hand.",
      "- Reach the board with the `spill` command (`spill call TOOL --flag value`; `spill help tools` lists\n  the tools). If it fails, say so.",
      "You reach the board with the `spill` command: `spill help` lists its tools, `spill help TOOL` says what one takes.",
      "Check `spill_inbox`, then `spill_board`.",
    ];
    for (const l of lines) {
      writeFileSync(join(r, "CLAUDE.md"), `# Mine\n\nRules in [\`.spill/SPILL.md\`](.spill/SPILL.md).\n${l}\n\n## Also mine\n- Keep this.\n`);
      expect(setupFiles(r, r).join()).toContain("CLAUDE.md");
      const now = readFileSync(join(r, "CLAUDE.md"), "utf8");
      expect(now).not.toMatch(/spill call|MCP|help tools|help TOOL|spill_/);
      expect(now).toMatch(/spill code|spill\.inbox/);
      expect(now).toStartWith("# Mine\n\nRules in");
      expect(now).toEndWith("\n\n## Also mine\n- Keep this.\n");
      expect(updatePointer(now)).toBe(now);
      expect(setupFiles(r, r)).toEqual([]);
    }
    expect(Bun.spawnSync(["grep", "-rl", "spill_inbox", join(r, ".spill", "backups")]).stdout.toString()).toContain("CLAUDE.md");
  });
});

// S-75 v2: an agent picks how it is woken, proves it once, and then gets the user's actions.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agents, setProjectDefault } from "../src/agents";
import { Board } from "../src/board";
import { boardHandler } from "../src/server";
import { Store, actAs } from "../src/store";
import type { Wake, WakeResult } from "../src/wake";
import { readLog } from "../src/log";
import { Waker, desktopClaude, liveSession, loginMissing, relayResult } from "../src/waker";

const REPO = join(import.meta.dir, "..");
const CLI = join(REPO, "src", "cli.ts");
const made: string[] = [];
const temp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "spill-waker-")));
  made.push(d);
  return d;
};
process.env.SPILL_LOG_DIR ??= temp();
const agentsFile = process.env.SPILL_AGENTS_FILE;
const AGENT_VARS = /^(CLAUDECODE|CLAUDE_CODE_.*|CODEX_.*|OPENCODE.*|GEMINI_CLI|SPILL_AGENT)$/;
for (const k of Object.keys(process.env)) if (AGENT_VARS.test(k)) delete process.env[k];

let home: string, root: string, store: Store, agents: Agents, waker: Waker | undefined;
let sent: { wake: Wake; agent: string; message: string }[];
let answer: WakeResult;
afterAll(() => {
  actAs(undefined);
  if (agentsFile === undefined) delete process.env.SPILL_AGENTS_FILE;
  else process.env.SPILL_AGENTS_FILE = agentsFile;
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  waker?.close();
  actAs(undefined);
  home = temp();
  root = join(home, "tides");
  process.env.SPILL_AGENTS_FILE = join(home, "agents.json");
  mkdirSync(join(root, ".spill", "cards"), { recursive: true });
  cpSync(join(REPO, ".spill", "config.json"), join(root, ".spill", "config.json"));
  store = new Store(join(root, ".spill"));
  agents = new Agents();
  sent = [];
  answer = { taken: true };
  waker = new Waker(store, {
    waits: { gather: 20, retry: [20, 20, 20] },
    answerMs: 60,
    deliver: async (wake, m) => (sent.push({ wake, agent: m.agent, message: m.message }), answer),
  });
});
const sh = (args: string[], env: Record<string, string> = {}, cwd = root) => {
  const p = Bun.spawnSync([process.execPath, CLI, ...args], { cwd, env: { ...process.env, HOME: home, ...env } });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};
const link = (n: string) => agents.names()[n]?.link;
const ready = (name: string, code: string) => (actAs(name), store.log({ actor: "claude", action: "wake_answer", card: "-", detail: code }), actAs(undefined), waker!.poke());
const code = () => /agent ready (\S+)/.exec(sent.at(-1)!.message)![1];
async function connect(name: string, wake: Wake = { kind: "listener" }) {
  agents.join(name, root);
  agents.setWake(name, wake);
  waker!.poke();
  await Bun.sleep(5);
  ready(name, code());
  expect(link(name)?.state).toBe("connected");
  sent = [];
}

describe("picking a wake technique", () => {
  test("connect lists only what fits the session, and never says connected by itself", () => {
    const plain = sh(["agent", "connect", root, "--name", "Muse"]).out;
    for (const f of ["--command COMMAND", "--start COMMAND", "--listen", "--none"]) expect(plain).toContain(`agent wake Muse ${f}`);
    expect(plain).not.toContain("--session");
    expect(sh(["agent", "connect", root, "--name", "Claude Code"], { CLAUDECODE: "1", CLAUDE_CODE_HOST_SESSION_ID: "local_1" }).out).toContain("agent wake 'Claude Code' --session");
    waker!.poke();
    expect(link("Muse")).toBeUndefined();
    expect(sent).toEqual([]);
  });

  test("the agent picks one by command; a session needs a Claude desktop session", () => {
    sh(["agent", "connect", root, "--name", "Muse"]);
    expect(sh(["agent", "wake", "Muse", "--session"]).err).toContain("not a session of the Claude desktop app");
    expect(sh(["agent", "wake", "Muse", "--command"]).err).toContain("needs the command");
    expect(sh(["agent", "wake", "Muse"]).err).toContain("Usage");
    expect(sh(["agent", "wake", "Muse", "--listen"]).out).toContain("wait --as Muse");
    expect(agents.names().Muse.wake).toEqual({ kind: "listener" });
    expect(sh(["agent", "wake", "Muse", "--command", "lane48", "wake", "--session", "x"]).out).toContain("allows this command on the board first");
    expect(agents.names().Muse.wake).toEqual({ kind: "command", command: ["lane48", "wake", "--session", "x"] });
    expect(readFileSync(join(store.dir, "events.jsonl"), "utf8")).not.toContain("lane48");
  });

  test("a command waits for the user's Allow on the board, and a changed one asks again", async () => {
    agents.join("Muse", root);
    agents.setWake("Muse", { kind: "command", command: ["muse", "a b"] });
    const b = boardHandler(store);
    const ask = async () => (await (await b.handle(new Request("spill://localhost/api/board"))).json()).names.Muse.ask;
    const post = async (body: object) => (await b.handle(new Request("spill://localhost/api/agents", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }))).json();
    waker!.poke();
    expect(sent).toEqual([]);
    const shown = await ask();
    expect(shown).toBe("muse 'a b'");
    expect((await post({ action: "allow", name: "Muse", command: "muse other" })).error).toContain("changed");
    waker!.poke();
    expect(sent).toEqual([]);
    expect((await post({ action: "allow", name: "Muse", command: shown })).error).toBeUndefined();
    expect(await ask()).toBeUndefined();
    waker!.poke();
    expect(sent.length).toBe(1);
    agents.setWake("Muse", { kind: "command", command: ["muse", "c"] });
    waker!.poke();
    expect(sent.length).toBe(1);
    expect(await ask()).toBe("muse c");
    await post({ action: "refuse", name: "Muse", command: "muse c" });
    expect(agents.names().Muse.wake).toEqual({ kind: "none" });
    b.close();
  });

  test("an allowed start command becomes an agent Spill runs; refusing or changing it does not run", () => {
    agents.join("Muse", root);
    agents.setWake("Muse", { kind: "start", command: ["muse", "-p"] });
    expect(agents.get("Muse")).toBeUndefined();
    agents.allowWake("Muse", ["muse", "-p"], true);
    expect(agents.get("Muse")?.command).toEqual(["muse", "-p"]);
    agents.setWake("Muse", { kind: "listener" });
    expect(agents.get("Muse")).toBeUndefined();
  });
});

describe("the round trip", () => {
  test("only the right code connects, and only once", async () => {
    agents.join("Muse", root);
    agents.setWake("Muse", { kind: "listener" });
    waker!.poke();
    expect(link("Muse")?.step).toBe("Sent");
    await Bun.sleep(5);
    expect(link("Muse")).toMatchObject({ state: "checking", step: "Taken" });
    ready("Muse", "nope");
    expect(link("Muse")?.state).toBe("checking");
    const c = code();
    ready("Muse", c);
    expect(link("Muse")).toMatchObject({ state: "connected", step: "Answered" });
    agents.setLink("Muse", { ...link("Muse")!, state: "checking" });
    ready("Muse", c);
    expect(link("Muse")?.state).toBe("checking");
  });

  test("a failed test names its step and why; no answer stops at Answered", async () => {
    agents.join("Muse", root);
    agents.setWake("Muse", { kind: "listener" });
    answer = { taken: false, error: "exit code 1" };
    waker!.poke();
    await Bun.sleep(5);
    expect(link("Muse")).toMatchObject({ state: "unreachable", step: "Sent", error: "exit code 1" });
    waker!.poke();
    expect(sent.length).toBe(1); // it does not try again by itself
    answer = { taken: true };
    agents.setLink("Muse", undefined);
    waker!.poke();
    await Bun.sleep(80);
    waker!.poke();
    expect(link("Muse")).toMatchObject({ state: "unreachable", step: "Answered" });
  });
});

describe("real messages", () => {
  test("a burst is one wake, with ids and titles and no comment text; reading the inbox ends it", async () => {
    await connect("Muse");
    setProjectDefault(store, "Muse");
    const u = new Board(store, "user");
    const s = new Board(store, "claude").draftSpec({ title: "Low tide alerts", body: "x" });
    waker!.poke();
    for (const t of ["secret one", "secret two", "secret three"]) (u.comment({ id: s.id, text: t }), waker!.poke());
    await Bun.sleep(35);
    expect(sent.length).toBe(1);
    expect(sent[0].message.match(/Low tide alerts/g)?.length).toBe(3);
    expect(sent[0].message).not.toContain("secret");
    actAs("Muse");
    new Board(store, "claude").inbox();
    actAs(undefined);
    waker!.poke();
    await Bun.sleep(60);
    expect(sent.length).toBe(1);
  });

  test("not heard after every retry: can't reach, with the count; Try again connects it", async () => {
    await connect("Muse");
    setProjectDefault(store, "Muse");
    answer = { taken: false, error: "exit code 1" };
    new Board(store, "user").message("Hello");
    waker!.poke();
    await Bun.sleep(150);
    expect(link("Muse")).toMatchObject({ state: "unreachable", error: "exit code 1", missed: 1, tries: 4 });
    expect(sent.length).toBe(4);
    agents.setLink("Muse", undefined); // Try again
    answer = { taken: true };
    waker!.poke();
    await Bun.sleep(5);
    ready("Muse", code());
    expect(link("Muse")?.state).toBe("connected");
    expect(link("Muse")?.missed).toBeUndefined();
  });

  test("a message starting with a name wakes only that agent; an action never wakes them all", async () => {
    await connect("Muse");
    await connect("Nova");
    setProjectDefault(store, "Nova");
    const u = new Board(store, "user");
    u.message("Muse, check the tides");
    waker!.poke();
    await Bun.sleep(30);
    expect([...new Set(sent.map((s) => s.agent))]).toEqual(["Muse"]);
    sent = [];
    waker!.close();
    u.message("Anyone?");
    waker!.poke();
    await Bun.sleep(30);
    expect([...new Set(sent.map((s) => s.agent))]).toEqual(["Nova"]);
  });
});

describe("the techniques themselves", () => {
  test("a wake command answers through the command line, and spill wait prints and exits", async () => {
    const w = new Waker(store, { waits: { gather: 20, retry: [2000, 2000, 2000] } });
    const tick = setInterval(() => w.poke(), 50);
    const bin = join(home, "muse.sh");
    writeFileSync(bin, `#!/bin/sh\necho "$SPILL_MESSAGE" >> '${home}/got'\nc=$(echo "$SPILL_MESSAGE" | sed -n 's/.*agent ready \\([^ ]*\\) .*/\\1/p')\n[ -z "$c" ] || (cd "$SPILL_BOARD" && '${process.execPath}' '${CLI}' agent ready "$c" --as Muse > '${home}/said' 2>&1)\n`);
    chmodSync(bin, 0o755);
    agents.join("Muse", root);
    agents.setWake("Muse", { kind: "command", command: [bin] });
    agents.allowWake("Muse", [bin], true);
    for (let i = 0; i < 80 && link("Muse")?.state !== "connected"; i++) await Bun.sleep(50);
    expect(link("Muse")?.state).toBe("connected");
    agents.join("Nova", root);
    agents.setWake("Nova", { kind: "listener" });
    const p = Bun.spawn([process.execPath, CLI, "wait", "--as", "Nova"], { cwd: root, env: { ...process.env, HOME: home }, stdout: "pipe" });
    expect(await new Response(p.stdout).text()).toContain("agent ready");
    expect(await p.exited).toBe(0);
    for (let i = 0; i < 60 && !existsSaid(); i++) await Bun.sleep(50);
    expect(readFileSync(join(home, "said"), "utf8")).toContain("Connected");
    clearInterval(tick);
    w.close();
  }, 15000);
  const existsSaid = () => {
    try {
      return readFileSync(join(home, "said"), "utf8").length > 0;
    } catch {
      return false;
    }
  };

  test("the desktop app's Mac copy of claude is used, never the Linux one", () => {
    const dir = temp();
    const put = (d: string, head: string) => (mkdirSync(join(dir, d), { recursive: true }), writeFileSync(join(dir, d, "claude"), Buffer.from(head, "hex"), { mode: 0o755 }));
    put("claude-code/1/claude.app/Contents/MacOS", "cffaedfe00");
    put("claude-code-vm/2", "7f454c4600");
    expect(desktopClaude(dir)).toBe(join(dir, "claude-code/1/claude.app/Contents/MacOS/claude"));
  });

  test("a closed Claude session is not found, and only a reported success counts", () => {
    const dir = temp();
    writeFileSync(join(dir, "999999.json"), JSON.stringify({ sessionId: "a", hostSessionId: "local_a", messagingSocketPath: "/tmp/x.sock" }));
    writeFileSync(join(dir, `${process.pid}.json`), JSON.stringify({ sessionId: "b", hostSessionId: "local_b", messagingSocketPath: "/tmp/y.sock" }));
    expect(liveSession("local_a", dir)).toBeUndefined();
    expect(liveSession("local_b", dir)).toBe("/tmp/y.sock");
    expect(relayResult(JSON.stringify({ result: '{"success":true}' }), 0)).toEqual({ taken: true });
    expect(relayResult(JSON.stringify({ result: "No agent named x", is_error: false }), 0).taken).toBe(false);
    expect(relayResult("", 1).taken).toBe(false);
  });
});

test("the same agent on two boards: an action on one wakes only its session there (S-74 req 11)", async () => {
  const other = join(home, "other");
  mkdirSync(join(other, ".spill", "cards"), { recursive: true });
  cpSync(join(REPO, ".spill", "config.json"), join(other, ".spill", "config.json"));
  const wakeOf = (session: string): Wake => ({ kind: "session", session });
  for (const [board, session] of [[root, "a"], [other, "b"]]) {
    agents.join("Claude Code", board, { kind: "claude", session });
    agents.setWake("Claude Code", wakeOf(session), board);
    agents.setLink("Claude Code", { for: JSON.stringify(wakeOf(session)), board, state: "connected" }, board);
  }
  const elsewhere: Wake[] = [];
  const second = new Waker(new Store(join(other, ".spill")), { waits: { gather: 20, retry: [20] }, deliver: async (w) => (elsewhere.push(w), { taken: true }) });
  new Board(store, "user").message("Hello");
  waker!.poke();
  second.poke();
  await Bun.sleep(60);
  second.close();
  // It is tried again until the agent reads its inbox, each time in the same session.
  expect(sent.length).toBeGreaterThan(0);
  expect(sent.every((s) => s.wake.kind === "session" && s.wake.session === "a")).toBe(true);
  expect(elsewhere).toEqual([]);
});

describe("connections that stay (S-75 v3)", () => {
  const session: Wake = { kind: "session", session: "local_x" };
  let problem: WakeResult | undefined;
  const LOGIN: WakeResult = { taken: false, error: "Claude login required: run claude auth login", why: "login" };
  const make = (retry = [20, 20, 20]) =>
    new Waker(store, { waits: { gather: 10, retry }, probeMs: 40, check: async () => problem, deliver: async (wake, m) => (problem ? problem : (sent.push({ wake, agent: m.agent, message: m.message }), answer)) });
  const run = async (ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(5)) waker!.poke();
  };
  const readInbox = (n: string) => (actAs(n), new Board(store, "claude").inbox(), actAs(undefined));
  const wakes = () => sent.filter((s) => s.message.includes("the user acted")).length;
  beforeEach(async () => {
    waker!.close();
    problem = undefined;
    waker = make();
    agents.join("Claude Code", root, { kind: "claude", session: "local_x" });
    agents.setWake("Claude Code", session, root);
    setProjectDefault(store, "Claude Code");
  });
  const linkNow = () => agents.names(root)["Claude Code"].link;
  const joinIt = async () => {
    await run(20);
    ready("Claude Code", code());
    expect(linkNow()?.state).toBe("connected");
    sent = [];
  };

  test("while connecting, a missing login is its own state, and it connects by itself once it is back", async () => {
    problem = LOGIN;
    await run(100);
    expect(linkNow()).toMatchObject({ state: "login", why: "login" });
    expect(sent).toEqual([]);
    problem = undefined;
    await run(100);
    expect(sent.length).toBe(1);
    ready("Claude Code", code());
    expect(linkNow()?.state).toBe("connected");
    expect(linkNow()?.why).toBeUndefined();
    expect(linkNow()?.error).toBeUndefined();
  });

  test("messages wait for the login and then arrive as one wake", async () => {
    await joinIt();
    problem = LOGIN;
    const u = new Board(store, "user");
    u.message("one");
    await run(60);
    u.message("two");
    await run(60);
    expect(linkNow()).toMatchObject({ state: "login", missed: 2 });
    expect(sent).toEqual([]);
    problem = undefined;
    for (let i = 0; i < 40 && !sent.length; i++) await run(5);
    expect(sent.length).toBe(1);
    expect(sent[0].message.match(/^message/gm)?.length).toBe(2);
    readInbox("Claude Code");
    await run(20);
    expect(linkNow()?.state).toBe("connected");
    expect(linkNow()?.missed).toBeUndefined();
    const n = sent.length;
    await run(120);
    expect(sent.length).toBe(n);
  });

  test("a login that goes missing shows with nothing waiting", async () => {
    await joinIt();
    problem = LOGIN;
    waker!.close();
    waker = make();
    await run(30);
    expect(linkNow()?.state).toBe("login");
  });

  test("reading the inbox by itself does not make a failing connection connected", async () => {
    await joinIt();
    answer = { taken: false, error: "no answer" };
    new Board(store, "user").message("one");
    await run(20);
    expect(linkNow()?.state).toBe("unreachable"); // from the first failed try
    await run(120);
    expect(linkNow()?.missed).toBe(1);
    readInbox("Claude Code");
    await run(30);
    expect(linkNow()).toMatchObject({ state: "unreachable" });
    expect(linkNow()?.missed).toBeUndefined();
    answer = { taken: true };
    new Board(store, "user").message("two");
    await run(30);
    readInbox("Claude Code");
    await run(20);
    expect(linkNow()?.state).toBe("connected");
  });

  test("after the last retry the message waits for the next action or Try again", async () => {
    await joinIt();
    answer = { taken: false, error: "no answer" };
    new Board(store, "user").message("one");
    await run(150);
    const n = sent.length;
    expect(n).toBe(4);
    await run(80);
    expect(sent.length).toBe(n);
    answer = { taken: true };
    const b = boardHandler(store);
    await b.handle(new Request("spill://localhost/api/agents", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "retry", name: "Claude Code" }) }));
    b.close();
    expect(linkNow()?.state).toBe("checking");
    await run(15);
    expect(sent.length).toBe(n + 1);
    expect(sent.at(-1)!.message).toContain("the user acted");
  });

  test("a restarted board sends what was waiting, and nothing already read", async () => {
    await joinIt();
    problem = LOGIN;
    const u = new Board(store, "user");
    u.message("read already");
    readInbox("Claude Code");
    u.message("still waiting");
    await run(30);
    waker!.close();
    waker = make([5000]);
    problem = undefined;
    await run(120);
    expect(wakes()).toBe(1);
    readInbox("Claude Code");
    await run(20);
    expect(readLog(store).filter((l) => l.what === "wake Claude Code").at(-1)?.message).toBe("can be reached again");
    expect(sent.at(-1)!.message.match(/^message/gm)?.length).toBe(1);
    readInbox("Claude Code");
    await run(20);
    waker!.close();
    sent = [];
    waker = make([5000]);
    await run(60);
    expect(wakes()).toBe(0);
  });

  test("failures and the first success after one are in the log, without the message, a code or a token", async () => {
    answer = { taken: false, error: "could not", detail: `it said: agent ready abcd1234 --as x and sk-ant-${"a".repeat(40)}` };
    await run(30);
    answer = { taken: false, error: "the wake command ended with exit code 3: secret words" };
    agents.setLink("Claude Code", undefined, root);
    await run(20);
    answer = { taken: true };
    agents.setLink("Claude Code", undefined, root);
    await run(20);
    ready("Claude Code", code());
    const log = readLog(store).filter((l) => l.what === "wake Claude Code").map((l) => l.message).slice(-3);
    expect(log[0]).toContain("session, step Sent, try 1: it said");
    expect(log[1]).toEndWith("exit code 3");
    expect(log[2]).toBe("can be reached again");
    expect(log.join()).not.toMatch(/abcd1234|sk-ant-a|secret/);
  });

  test("the login check believes only a clear no; a run that cannot authenticate counts as one", async () => {
    const fake = (body: string) => {
      const f = join(temp(), "claude");
      writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return f;
    };
    expect(await loginMissing(fake(`echo '{"loggedIn": false}'; exit 1`))).toBe(true);
    expect(await loginMissing(fake(`echo '{"loggedIn": true}'`))).toBe(false);
    expect(await loginMissing(fake("echo unknown command; exit 1"))).toBe(false);
    expect(await loginMissing("/nowhere/claude")).toBe(false);
    const said = "Failed to authenticate: this login reached its time limit and cannot be renewed.";
    expect(relayResult(JSON.stringify({ is_error: true, result: said }), 1)).toMatchObject({ taken: false, why: "auth", error: "Claude login required: run claude auth login" });
    // The same words in a message that got through are not a failure.
    expect(relayResult(JSON.stringify({ is_error: false, result: `{"success":true} ${said}` }), 0)).toEqual({ taken: true });
    const env = { CLAUDECODE: "1", CLAUDE_CODE_HOST_SESSION_ID: "local_x", SPILL_CLAUDE: fake(`echo '{"loggedIn": false}'; exit 1`) };
    expect(sh(["agent", "wake", "Claude Code", "--session"], env).out).toContain("Claude login required. Tell the user now");
    expect(sh(["agent", "wake", "Claude Code", "--session"], { ...env, SPILL_CLAUDE: fake(`echo '{"loggedIn": true}'`) }).out).not.toContain("login required");
  });

  test("an agent that never chose how it is woken is told at each inbox read, until it has", () => {
    sh(["agent", "connect", root, "--name", "Muse"]);
    writeFileSync(join(root, ".spill", "script.ts"), "spill.inbox();");
    const read = () => (writeFileSync(join(root, ".spill", "script.ts"), "spill.inbox();"), sh(["code", "--as", "Muse"]).out);
    expect(read()).toContain("You have not chosen how Spill wakes you");
    expect(read()).toContain("agent wake Muse --listen");
    sh(["agent", "wake", "Muse", "--none"]);
    expect(read()).not.toContain("You have not chosen");
  });
});

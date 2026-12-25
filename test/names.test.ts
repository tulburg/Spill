// S-74 v2, v3: agents go by their real names, unique on a board, with accents and their own inboxes, and setup connects its agent.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCENTS, Agents, agentFor, agentFromEnv, applyRenames, projectDefault, setProjectDefault, takeWaitingJoins, whoRuns } from "../src/agents";
import { Board } from "../src/board";
import { boardHandler } from "../src/server";
import { connectText } from "../src/setup";
import { Store, actAs } from "../src/store";

const REPO = join(import.meta.dir, "..");
const CLI = join(REPO, "src", "cli.ts");
const made: string[] = [];
const temp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "spill-names-")));
  made.push(d);
  return d;
};
process.env.SPILL_LOG_DIR ??= temp();
const agentsFile = process.env.SPILL_AGENTS_FILE;
// The tests may run inside an agent's session, whose variables would name it.
const AGENT_VARS = /^(CLAUDECODE|CLAUDE_CODE_.*|CODEX_.*|OPENCODE.*|GEMINI_CLI|SPILL_AGENT)$/;
for (const k of Object.keys(process.env)) if (AGENT_VARS.test(k)) delete process.env[k];
afterAll(() => {
  actAs(undefined);
  if (agentsFile === undefined) delete process.env.SPILL_AGENTS_FILE;
  else process.env.SPILL_AGENTS_FILE = agentsFile;
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

let home: string;
let root: string;
let store: Store;
let agents: Agents;
beforeEach(() => {
  actAs(undefined);
  home = temp();
  root = join(home, "tides");
  process.env.SPILL_AGENTS_FILE = join(home, "agents.json");
  mkdirSync(join(root, ".spill", "cards"), { recursive: true });
  cpSync(join(REPO, ".spill", "config.json"), join(root, ".spill", "config.json"));
  store = new Store(join(root, ".spill"));
  agents = new Agents();
});
const sh = (args: string[], opts: { env?: Record<string, string>; stdin?: string; cwd?: string } = {}) => {
  const r = Bun.spawnSync([process.execPath, CLI, ...args], {
    cwd: opts.cwd ?? root,
    env: { ...process.env, HOME: home, ...opts.env },
    stdin: opts.stdin === undefined ? "ignore" : Buffer.from(opts.stdin),
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

describe("names and accents (S-74 reqs 7, 10, 11)", () => {
  test("each agent gets the next unused accent, added or joined, and both can be changed", () => {
    agents.add("codex", ["codex"]);
    agents.join("Muse", root);
    agents.join("Rio", root, { accent: "pink" });
    const all = Object.keys(ACCENTS);
    expect(Object.fromEntries(Object.entries(agents.names()).map(([n, x]) => [n, x.accent]))).toEqual({ codex: all[0], Muse: all[1], Rio: "pink" });
    agents.setAccent("muse", "teal");
    expect(agents.names().Muse.accent).toBe("teal");
    expect(() => agents.setAccent("Muse", "beige")).toThrow("clay, blue");
    expect(() => agents.join("Kit", root, { accent: "beige" })).toThrow("An accent is one of");
  });

  test("agents saved before accents existed get one", () => {
    writeFileSync(process.env.SPILL_AGENTS_FILE!, JSON.stringify({ agents: [{ name: "old", command: ["x"], input: "arg" }], default: "old" }));
    expect(new Agents().names().old.accent).toBe(Object.keys(ACCENTS)[0]);
  });

  test("a held name is refused in any case with a free one suggested; the same agent rejoins", () => {
    agents.join("Qwen", root);
    expect(() => agents.join("qwen", root)).toThrow("--name 'Qwen 2'");
    agents.join("Qwen 2", root);
    expect(() => agents.join("QWEN", root)).toThrow("'Qwen 3'");
    expect(agents.join("qwen", root, { again: true }).name).toBe("Qwen");
    expect(agents.joinedTo(root).map((j) => j.name).sort()).toEqual(["Qwen", "Qwen 2"]);
    // A command added under a joined agent's name belongs to that agent.
    expect(agents.add("qwen", ["x"]).name).toBe("Qwen");
  });

  test("a second session of one agent is numbered, and takes the name over once the first is quiet and can't be woken", () => {
    const quiet = () => {
      const file = process.env.SPILL_AGENTS_FILE!;
      const f = JSON.parse(readFileSync(file, "utf8"));
      for (const j of f.joined) j.seen = new Date(Date.now() - 11 * 60_000).toISOString();
      writeFileSync(file, JSON.stringify(f));
    };
    const claude = (session: string) => agents.join("Claude Code", root, { kind: "claude", session }).name;
    expect(claude("a")).toBe("Claude Code");
    expect(claude("b")).toBe("Claude Code 2");
    expect(claude("a")).toBe("Claude Code");
    quiet();
    const wake = { kind: "session" as const, session: "a" };
    agents.setWake("Claude Code", wake, root);
    agents.setLink("Claude Code", { for: JSON.stringify(wake), board: root, state: "connected" }, root);
    expect(claude("c")).toBe("Claude Code 3");
    quiet();
    agents.setLink("Claude Code", undefined, root);
    expect(claude("d")).toBe("Claude Code");
    // How the first session was woken is not how this one is.
    expect(agents.names(root)["Claude Code"]).toMatchObject({ session: "d" });
    expect(agents.names(root)["Claude Code"].wake).toBeUndefined();
  });

  test("the same agent on two boards has one name and color, and its own session and wake on each", () => {
    const other = join(home, "other");
    agents.join("Claude Code", root, { kind: "claude", session: "a", accent: "teal" });
    expect(agents.join("Claude Code", other, { kind: "claude", session: "b" }).name).toBe("Claude Code");
    agents.setWake("Claude Code", { kind: "session", session: "a" }, root);
    agents.setWake("Claude Code", { kind: "listener" }, other);
    expect(agents.names(root)["Claude Code"]).toEqual({ accent: "teal", kind: "claude", session: "a", wake: { kind: "session", session: "a" } });
    expect(agents.names(other)["Claude Code"]).toEqual({ accent: "teal", kind: "claude", session: "b", wake: { kind: "listener" } });
    expect(agents.ofSession(root, "b")).toBeUndefined();
  });

  test("a recognized agent goes by its real name, whatever it asks for (req 10)", () => {
    expect(agents.join("Harbor", root, { kind: "claude", session: "a" }).name).toBe("Claude Code");
    expect(agents.join("Muse", root, { kind: "codex", session: "b" }).name).toBe("Codex");
    expect(agents.join("Muse Glimmer", root).name).toBe("Muse Glimmer");
  });

  test("made-up names from before are corrected, and what they held stays with them (req 15)", () => {
    const wake = { kind: "session", session: "a" };
    const at = new Date().toISOString();
    writeFileSync(process.env.SPILL_AGENTS_FILE!, JSON.stringify({
      agents: [],
      joined: [{ name: "Harbor", board: root, at, seen: at }, { name: "Qwen", board: root, at, seen: at }, { name: "Wren", board: "/elsewhere", at, seen: at }],
      names: { Harbor: { accent: "blue", kind: "claude", session: "a", wake, was: ["Pike"] }, Qwen: { accent: "clay" }, Wren: { accent: "green", kind: "claude", session: "b" } },
    }));
    const s = new Board(store, "claude").draftSpec({ title: "Tides" });
    const card = store.get(s.id);
    card.agent = "Harbor";
    store.save(card);
    writeFileSync(join(store.dir, "config.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(store.dir, "config.json"), "utf8")), agent: "Harbor" }));
    applyRenames(store);
    expect(agents.names(root)["Claude Code"]).toEqual({ accent: "blue", kind: "claude", session: "a", wake, was: ["Pike", "Harbor"] } as never);
    expect(store.get(s.id).agent).toBe("Claude Code");
    expect(projectDefault(store)).toBe("Claude Code");
    expect(agents.joinedTo(root).map((j) => j.name).sort()).toEqual(["Claude Code", "Qwen"]);
    expect(agents.nameOf("harbor", root)).toBe("Claude Code");
    // The other board's agent is its own, and is corrected when that board is opened.
    expect(agents.joinedTo("/elsewhere")[0]).toMatchObject({ name: "Wren", session: "b" });
    agents.correct("/elsewhere");
    expect(agents.names("/elsewhere")["Claude Code"]).toMatchObject({ accent: "blue", session: "b", was: ["Wren"] });
  });

  test("the environment names the agent running a command", () => {
    expect(agentFromEnv({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s" })).toEqual({ name: "Claude Code", kind: "claude", session: "s" });
    expect(agentFromEnv({ CODEX_SANDBOX: "seatbelt" })?.name).toBe("Codex");
    expect(agentFromEnv({ OPENCODE: "1" })?.name).toBe("OpenCode");
    expect(agentFromEnv({ GEMINI_CLI: "1" })?.name).toBe("Gemini CLI");
    expect(agentFromEnv({})).toBeUndefined();
  });

  test("a renamed agent keeps its specs, tasks, inbox and default", () => {
    agents.join("Muse", root);
    const b = new Board(store, "claude");
    const s = b.draftSpec({ title: "Tides" });
    const card = store.get(s.id);
    card.agent = "Muse";
    store.save(card);
    store.setInboxCursor(1, "Muse");
    setProjectDefault(store, "Muse");
    expect(agents.rename("Muse", "Luna")).toBe("Luna");
    applyRenames(store);
    expect(store.get(s.id).agent).toBe("Luna");
    expect(store.inboxCursor("Luna")).toBe(1);
    expect(agents.nameOf("muse")).toBe("Luna");
    agents.join("Rio", root);
    expect(() => agents.rename("Rio", "luna")).toThrow("Luna is another agent's name");
  });
});

describe("two agents on one board (S-74 req 9)", () => {
  test("each is credited for its calls and has its own inbox", () => {
    for (const n of ["Muse", "Nova"]) expect(sh(["agent", "connect", "--name", n]).code).toBe(0);
    expect(sh(["code", "--as", "muse"], { stdin: 'spill.draftSpec({ title: "Tides", checked: "none related" });' }).err).toBe("");
    expect(sh(["code", "--as", "Nova"], { stdin: 'spill.comment("S-1", "Looks right.");' }).err).toBe("");
    const by = (action: string) => store.events().findLast((e) => e.action === action)?.agent;
    expect(by("draft_spec")).toBe("Muse");
    expect(by("comment")).toBe("Nova");
    expect(store.get("S-1").comments).toContain("Nova");
    new Board(store, "user").comment({ id: "S-1", text: "Use feet." });
    const inbox = (n: string) => sh(["code", "--as", n], { stdin: "print(spill.inbox().map((e) => e.text).join());" }).out;
    expect(inbox("Muse")).toContain("Use feet.");
    expect(inbox("Nova")).toContain("Use feet.");
    expect(inbox("Muse")).not.toContain("Use feet.");
  });

  test("a refused name and an unknown --as say what to run", () => {
    sh(["agent", "connect", "--name", "Muse"]);
    const taken = sh(["agent", "connect", "--name", "muse"]);
    expect(taken.code).toBe(1);
    expect(taken.err).toContain("--name 'Muse 2'");
    const r = sh(["code", "--as", "Pike"], { stdin: "print(1);" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("spill agent connect --name NAME");
    expect(sh(["code", "--as"], { stdin: "print(1);" }).err).toContain("--as needs a value");
  });

  test("a call without --as is the agent that joined from the same session", () => {
    const env = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s1" };
    const r = sh(["agent", "connect", "--name", "Harbor"], { env });
    expect(r.out).toContain("You are Claude Code, so you are connected as Claude Code, not Harbor");
    sh(["code"], { env, stdin: 'spill.draftSpec({ title: "Tides", checked: "none related" });' });
    expect(store.events().findLast((e) => e.action === "draft_spec")?.agent).toBe("Claude Code");
    // Connecting again keeps the name it has.
    expect(sh(["agent", "connect"], { env }).out).toContain("--as 'Claude Code'");
    expect(agents.joinedTo(root).map((j) => j.name)).toEqual(["Claude Code"]);
  });

  test("an agent Spill can't recognize has to say its real name (req 10)", () => {
    const r = sh(["agent", "connect"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("your real name as NAME");
    expect(agents.joinedTo(root)).toEqual([]);
  });

  test("no agent acts as another session's (req 13)", () => {
    const env = (s: string) => ({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: s });
    sh(["agent", "connect"], { env: env("a") });
    sh(["agent", "connect"], { env: env("b") });
    sh(["agent", "connect", "--name", "Qwen"]);
    const as = (n: string, e = {}) => sh(["code", "--as", n], { env: e, stdin: "print(1);" });
    expect(as("Claude Code", env("a")).code).toBe(0);
    expect(as("Claude Code", env("b")).err).toContain("You are Claude Code 2: use --as 'Claude Code 2'");
    expect(as("Claude Code", env("c")).err).toContain("Connect as yourself: spill agent connect");
    expect(as("Claude Code").err).toContain("you can't act as it");
    expect(as("Qwen", env("a")).err).toContain("Qwen on this board is another agent");
    expect(as("Qwen").code).toBe(0);
  });

  test("the board gets every agent's color and old names; a removed agent's name is free and gray", async () => {
    agents.join("Muse", root, { accent: "violet" });
    agents.add("Codex", ["codex"]);
    agents.rename("Muse", "Luna");
    const b = boardHandler(store);
    const board = async () => (await b.handle(new Request("spill://localhost/api/board"))).json();
    expect((await board()).names).toEqual({ Luna: { color: ACCENTS.violet, was: ["Muse"], here: true }, Codex: { color: ACCENTS.clay } });
    expect((await board()).primary).toBe("Codex");
    agents.remove("Codex");
    expect(Object.keys((await board()).names)).toEqual(["Luna"]);
    b.close();
  });

  test("edits and review replies keep the agent that made them", () => {
    agents.join("Muse", root);
    actAs("Muse");
    const c = new Board(store, "claude");
    const s = c.draftSpec({ title: "Tides", body: "One." });
    c.update({ id: s.id, body: "Two." });
    actAs(undefined);
    expect(store.versions(s.id).map((v) => v.agent)).toEqual(["Muse", "Muse"]);
  });

  test("the connect reply's commands carry the name, quoted when it needs it", () => {
    agents.join("Muse 2", root);
    expect(connectText(store, "Muse 2")).toContain("code --as 'Muse 2'");
  });

  test("an agent picks its color from a list and changes its own name; its work follows", () => {
    const first = sh(["agent", "connect", "--name", "Muse"]).out;
    expect(first).toContain("Your color on the board is clay");
    expect(first).toContain("COLOR one of blue, green");
    sh(["code", "--as", "Muse"], { stdin: 'spill.draftSpec({ title: "Tides", checked: "none related" });' });
    setProjectDefault(store, "Muse");
    expect(sh(["agent", "connect", "--as", "muse", "--name", "Luna", "--accent", "teal"]).out).toContain("Your color on the board is teal");
    expect(agents.joinedTo(root).map((j) => j.name)).toEqual(["Luna"]);
    expect(agents.names().Luna).toMatchObject({ accent: "teal", was: ["Muse"] });
    expect(projectDefault(store)).toBe("Luna");
    // Coming back, by the name it has.
    expect(sh(["agent", "connect", "--as", "Luna"]).code).toBe(0);
    expect(agents.joinedTo(root).length).toBe(1);
    expect(sh(["agent", "connect", "--as", "Nova"]).err).toContain("No agent named Nova");
  });

  test("a sandboxed join waits with its name, and works before it lands", () => {
    writeFileSync(join(store.dir, "joined.json"), JSON.stringify([{ name: "Muse", accent: "teal" }]));
    expect(whoRuns(store, "muse")).toBe("Muse");
    takeWaitingJoins(store);
    expect(agents.joinedTo(root).map((j) => j.name)).toEqual(["Muse"]);
    expect(agents.names().Muse.accent).toBe("teal");
  });

  test("Spill hands no other agent the work of a joined default", () => {
    agents.add("codex", ["codex"]);
    agents.join("Muse", root);
    expect(agentFor(store)?.name).toBe("codex");
    setProjectDefault(store, "Muse");
    expect(agentFor(store)).toBeUndefined();
  });
});

describe("setup connects the agent that runs it (S-74 req 12)", () => {
  const fresh = () => {
    const d = join(home, "new");
    mkdirSync(d);
    return d;
  };
  const at = (d: string) => new Store(join(d, ".spill"));

  test("from its environment or --as, as the default; a second agent leaves the default alone", () => {
    const cwd = fresh();
    const r = sh(["setup", "--no-open"], { cwd, env: { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s" } });
    expect(r.err).toBe("");
    expect(r.out).toContain("--as 'Claude Code'");
    expect(agents.joinedTo(cwd).map((j) => j.name)).toEqual(["Claude Code"]);
    expect(projectDefault(at(cwd))).toBe("Claude Code");
    sh(["setup", "--no-open", "--as", "Muse"], { cwd });
    expect(agents.joinedTo(cwd).map((j) => j.name).sort()).toEqual(["Claude Code", "Muse"]);
    expect(projectDefault(at(cwd))).toBe("Claude Code");
  });

  test("the same agent on another board keeps its name on this one", () => {
    agents.join("Claude Code", root, { kind: "claude", session: "other" });
    const cwd = fresh();
    const env = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s" };
    expect(sh(["setup", "--no-open"], { cwd, env }).out).toContain("--as 'Claude Code'");
    expect(agents.ofSession(cwd, "s")).toBe("Claude Code");
  });

  test("nothing an agent reads asks it to pick a name (req 14)", () => {
    const cwd = fresh();
    const said = [sh(["setup", "--no-open"], { cwd }).out, sh(["agent", "connect", "--name", "Qwen"]).out, sh(["--help"]).out, readFileSync(join(REPO, ".spill", "SPILL.md"), "utf8"), readFileSync(join(REPO, "README.md"), "utf8")].join("\n");
    expect(said).not.toMatch(/pick (a|your|its)( short| own)* name|name you pick|picks its own name|change it or your name/i);
  });

  test("New Project connects nobody; an agent it can't tell gets the command", () => {
    const cwd = fresh();
    expect(sh(["setup", "--no-open", "--by-user"], { cwd, env: { CLAUDECODE: "1" } }).code).toBe(0);
    const r = sh(["setup", "--no-open"], { cwd });
    expect(r.out).toContain("spill agent connect --name NAME");
    expect(agents.joinedTo(cwd)).toEqual([]);
    expect(projectDefault(at(cwd))).toBeUndefined();
  });
});

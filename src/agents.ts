// S-74: the agents the user has connected. Spill does not sort them into kinds (D-69): an agent is a
// name, the command that starts it and how it takes its prompt, and it is available or not. The
// list is app-wide (~/.spill/agents.json); a project can pick its own default in .spill/config.json.
import type { Link, Wake } from "./wake";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Card, Store } from "./store";

export type AgentInput = "arg" | "stdin";
export interface Agent {
  name: string;
  command: string[];
  input: AgentInput;
  // S-75 (D-73): the command stays open and takes each piece of work as a stream-json message on
  // stdin, answering with stream-json lines and a "result" line when its turn ends.
  session?: boolean;
  state?: "available" | "not available";
  error?: string;
  testedAt?: string;
}
// S-73 (D-87): a session that joined a board itself with `spill agent connect`. Spill does not start
// it; it is listed so the board can show who is connected and when it was last seen.
export interface Joined {
  name: string;
  board: string;
  at: string;
  seen: string;
  // S-74 v3 (req 11): the same agent can be on several boards, so what belongs to one session is here.
  kind?: string;
  session?: string;
  was?: string[];
  wake?: Wake;
  link?: Link;
}
// S-74 v2: what Spill knows about an agent by its name, however it is connected. The accent is the
// same on every board; the rest is the agent's on one board (Agents.names). `was` holds its earlier
// names, so what it did under them still shows as its own.
export interface Named {
  accent: string;
  kind?: string; // which agent it is (claude, codex...), when its environment says
  session?: string; // the session it last connected from, when its environment says
  was?: string[];
  wake?: Wake; // S-75: how Spill wakes it, and whether that got through
  link?: Link;
}
// Req 7: accents that read on both themes; the first one no other agent uses is given out.
export const ACCENTS: Record<string, string> = {
  clay: "#d97757",
  blue: "#4c8bf5",
  green: "#2fa36b",
  violet: "#8f6ff0",
  amber: "#c98a1b",
  pink: "#d9579b",
  teal: "#1f9fae",
  red: "#dc5a5a",
};

// S-74 v3 (req 10): the real names of the agents Spill recognizes. They go by these and no other.
const PRODUCTS: Record<string, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode", gemini: "Gemini CLI" };
const plain = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");
// Which of them a name means: "claude-code", "Claude" and "Claude Code 2" are all Claude Code.
const kindOfName = (name: string): string | undefined => Object.keys(PRODUCTS).find((k) => [plain(k), plain(PRODUCTS[k])].includes(plain(name)));
const isReal = (name: string, kind: string) => name === PRODUCTS[kind] || (name.startsWith(`${PRODUCTS[kind]} `) && /^\d+$/.test(name.slice(PRODUCTS[kind].length + 1)));
export const REAL_NAME = "your real name as NAME: the model you run on (such as Qwen), or your product's name if you have no model name. Never one you make up";

// Req 10: which agent runs this process, from the variables its tool sets for the commands it runs.
export function agentFromEnv(env: Record<string, string | undefined> = process.env): { name: string; kind: string; session?: string } | undefined {
  if (env.CLAUDECODE) return { name: PRODUCTS.claude, kind: "claude", session: env.CLAUDE_CODE_HOST_SESSION_ID || env.CLAUDE_CODE_SESSION_ID };
  if (env.CODEX_SANDBOX || env.CODEX_THREAD_ID || env.CODEX_HOME) return { name: PRODUCTS.codex, kind: "codex", session: env.CODEX_THREAD_ID };
  if (env.OPENCODE) return { name: PRODUCTS.opencode, kind: "opencode" };
  if (env.GEMINI_CLI) return { name: PRODUCTS.gemini, kind: "gemini" };
  return undefined;
}
const checkName = (name: string): string => {
  const n = name.trim().replace(/\s+/g, " ");
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u.test(n)) throw new Error("An agent's name is up to 40 letters, digits, spaces, dots, dashes and underscores");
  return n;
};
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

// What a connecting agent says, or its environment says, about itself.
export interface Who {
  kind?: string;
  session?: string;
  accent?: string;
  again?: boolean;
}

interface AgentFile {
  agents: Agent[];
  names?: Record<string, Named>;
  default?: string;
  joined?: Joined[];
}

// S-75: one user message in the stream-json format a long-running agent reads on stdin.
export function streamMessage(text: string): string {
  return `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`;
}

// How long an agent is quiet before a new session of the same kind may take its name back.
const QUIET_MS = 10 * 60_000;
const kindOfCommand = (a?: Agent): string | undefined => (a ? ["claude", "codex", "opencode", "gemini"].find((k) => a.command[0]?.split("/").at(-1) === k) : undefined);

export const TEST_PROMPT = "Reply with the single word: ready";

// SPILL_AGENTS_FILE points a test or a scratch board at its own list.
export function agentsFile(home?: string): string {
  if (!home && process.env.SPILL_AGENTS_FILE) return process.env.SPILL_AGENTS_FILE;
  return join(home ?? homedir(), ".spill", "agents.json");
}

export class Agents {
  constructor(private file = agentsFile()) {}

  private read(): AgentFile {
    if (!existsSync(this.file)) return { agents: [] };
    const raw = JSON.parse(readFileSync(this.file, "utf8"));
    const f: AgentFile = { agents: Array.isArray(raw.agents) ? raw.agents : [], default: raw.default, joined: Array.isArray(raw.joined) ? raw.joined : [], names: raw.names && typeof raw.names === "object" ? raw.names : {} };
    // Before S-74 v3 a name was one session, app-wide: what it held moves to the boards it is on.
    for (const [name, x] of Object.entries(f.names ?? {})) {
      const on = f.joined!.filter((j) => j.name === name).sort((a, b) => b.at.localeCompare(a.at));
      if (!on.length) continue;
      const { accent, kind, session, was, wake, link } = x;
      for (const j of on) {
        if (kind) j.kind ??= kind;
        if (session) j.session ??= session;
        if (was) j.was ??= was;
      }
      if (wake) on[0].wake ??= wake;
      if (link) on[0].link ??= link;
      f.names![name] = { accent };
    }
    return f;
  }
  private at(f: AgentFile, name: string, board?: string): Joined | undefined {
    return (f.joined ?? []).filter((j) => j.name === name && (!board || j.board === board)).sort((a, b) => b.at.localeCompare(a.at))[0];
  }
  // The entry for a name, made with the next unused accent when there is none.
  private entry(f: AgentFile, name: string): Named {
    f.names ??= {};
    const used = Object.values(f.names).map((x) => x.accent);
    const all = Object.keys(ACCENTS);
    return (f.names[name] ??= { accent: all.find((a) => !used.includes(a)) ?? all[Object.keys(f.names).length % all.length] });
  }
  private write(f: AgentFile): void {
    // A removed agent frees its name; what it did stays under it, in gray.
    const held = [...f.agents, ...(f.joined ?? [])].map((x) => x.name);
    if (f.names) f.names = Object.fromEntries(Object.entries(f.names).filter(([n]) => held.includes(n)));
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, `${JSON.stringify(f, null, 2)}\n`);
  }

  list(): Agent[] {
    return this.read().agents;
  }
  get(name: string): Agent | undefined {
    return this.list().find((a) => same(a.name, name)) ?? this.list().find((a) => a.name === this.nameOf(name));
  }

  // Every named agent, with its accent's color, and what each one on this board is and how it is woken
  // (with no board: on the one it joined last). Agents connected before names had accents get theirs.
  names(board?: string): Record<string, Named> {
    const f = this.read();
    for (const n of [...f.agents, ...(f.joined ?? [])].map((x) => x.name)) this.entry(f, n);
    return Object.fromEntries(
      Object.entries(f.names ?? {}).map(([n, x]) => {
        const j = this.at(f, n, board);
        return [n, { ...x, ...(j?.kind ? { kind: j.kind } : {}), ...(j?.session ? { session: j.session } : {}), ...(j?.was ? { was: j.was } : {}), ...(j?.wake ? { wake: j.wake } : {}), ...(j?.link ? { link: j.link } : {}) }];
      }),
    );
  }
  // The name an agent goes by now, from any case of it or a name it had before. With a board: only
  // the agents on it, and the ones Spill runs, which are on every board.
  nameOf(name: string, board?: string): string | undefined {
    const f = this.read();
    const all = Object.entries(this.names(board)).filter(([n]) => !board || this.at(f, n, board) || f.agents.some((a) => a.name === n));
    return (all.find(([n]) => same(n, name)) ?? all.find(([, x]) => x.was?.some((w) => same(w, name))))?.[0];
  }
  // Req 11: the first free name like this one: Muse 2.
  free(name: string, board?: string): string {
    for (let i = 2; ; i++) if (!this.nameOf(`${name} ${i}`, board)) return `${name} ${i}`;
  }
  // S-75: how an agent is woken on a board. Kept here only, never in a project's .spill folder (req 9).
  // A command the user allowed before stays allowed while it is the same.
  setWake(name: string, wake: Wake, board?: string): void {
    const f = this.read();
    const n = this.nameOf(name, board);
    const j = n ? this.at(f, n, board) : undefined;
    if (!n || !j) throw new Error(`No agent named ${name}`);
    const old = j.wake;
    j.wake = "command" in wake && old && old.kind === wake.kind && "allowed" in old && old.allowed ? { ...wake, allowed: old.allowed } : wake;
    if (j.wake.kind !== "start" && old?.kind === "start" && !f.joined!.some((x) => x.name === n && x.wake?.kind === "start")) f.agents = f.agents.filter((a) => a.name !== n);
    delete j.link;
    this.write(f);
  }
  // Req 9: the user's Allow or Don't allow on the command an agent gave.
  allowWake(name: string, command: string[], yes: boolean, board?: string): void {
    const f = this.read();
    const n = this.nameOf(name, board);
    const j = n ? this.at(f, n, board) : undefined;
    const w = j?.wake;
    if (!n || !j || !w || !("command" in w) || JSON.stringify(w.command) !== JSON.stringify(command)) throw new Error("The command changed; look at it again");
    if (!yes) j.wake = { kind: "none" };
    else {
      j.wake = { ...w, allowed: w.command };
      if (w.kind === "start" && !f.agents.some((a) => a.name === n)) f.agents.push({ name: n, command: w.command, input: "arg" });
      else if (w.kind === "start") f.agents = f.agents.map((a) => (a.name === n ? { name: n, command: w.command, input: "arg" as const } : a));
    }
    delete j.link;
    this.write(f);
  }
  setLink(name: string, link: Link | undefined, board?: string): void {
    const f = this.read();
    const j = this.at(f, this.nameOf(name, board) ?? name, board);
    if (!j) return;
    if (link) j.link = link;
    else delete j.link;
    this.write(f);
  }
  setAccent(name: string, accent: string): void {
    if (!ACCENTS[accent]) throw new Error(`An accent is one of ${Object.keys(ACCENTS).join(", ")}`);
    const n = this.nameOf(name);
    if (!n) throw new Error(`No agent named ${name}`);
    const f = this.read();
    this.entry(f, n).accent = accent;
    this.write(f);
  }
  // With a board, only the agent there gets the new name: another session may have the old one elsewhere.
  rename(from: string, to: string, board?: string): string {
    const old = this.nameOf(from, board);
    if (!old) throw new Error(`No agent named ${from}`);
    const name = checkName(to);
    const holder = this.nameOf(name, board);
    if (holder && holder !== old) throw new Error(`${holder} is another agent's name; ${this.free(holder, board)} is free`);
    if (name === old) return name;
    const f = this.read();
    const e = this.entry(f, old);
    const add = (was: string[] = []) => [...was, old].filter((w, i, all) => !same(w, name) && all.findIndex((x) => same(x, w)) === i);
    for (const j of f.joined ?? []) if (j.name === old && (!board || j.board === board)) Object.assign(j, { name, was: add(j.was) });
    // An agent Spill runs is on every board, so it is renamed unless another board still has it.
    const elsewhere = f.joined!.some((j) => j.name === old);
    const run = f.agents.find((a) => a.name === old);
    if (run && !elsewhere) {
      run.name = name;
      if (f.default === old) f.default = name;
    }
    const left = elsewhere || f.agents.some((a) => a.name === old);
    if (!f.names![name]) f.names![name] = left ? this.entry(f, name) : { ...e };
    if (run && !elsewhere && !this.at(f, name)) f.names![name].was = add(e.was);
    if (!left) delete f.names![old];
    this.write(f);
    return name;
  }
  // Req 15: agents that joined under a made-up name get their real one where Spill knows what they are.
  correct(board: string): void {
    for (const { name, kind: said } of [...this.joinedTo(board)].reverse()) {
      const kind = said ?? kindOfName(name);
      if (!kind || !PRODUCTS[kind] || isReal(name, kind) || this.list().some((a) => a.name === name)) continue;
      const real = PRODUCTS[kind];
      this.rename(name, this.nameOf(real, board) ? this.free(real, board) : real, board);
    }
  }
  // Req 10: who a command is from when it carries no name: the agent that joined from this session.
  ofSession(board: string, session?: string): string | undefined {
    return session ? this.joinedTo(board).find((j) => j.session === session)?.name : undefined;
  }
  appDefault(): string | undefined {
    return this.read().default;
  }

  // Reqs 10, 11: the name an agent joins a board under. One Spill recognizes goes by its real name,
  // whatever it asked for; the same session keeps the name it has. Another session of the same agent
  // gets the next number, unless the first has gone quiet and Spill can't wake it: then it takes over.
  // An agent Spill can't tell apart is asked instead.
  nameFor(given: string, board: string, who: Who = {}): string {
    const here = this.joinedTo(board);
    const known = who.kind ? PRODUCTS[who.kind] : PRODUCTS[kindOfName(given) ?? ""];
    const mine = this.ofSession(board, who.session) ?? (who.again ? this.nameOf(given, board) : undefined);
    if (mine) return mine;
    const name = known ?? checkName(given);
    const held = this.nameOf(name, board);
    if (!held) return name;
    const j = here.find((x) => x.name === held);
    const quiet = !!j && Date.now() - Date.parse(j.seen) > QUIET_MS;
    const wakes = j?.link?.state === "connected" && ["session", "command"].includes(j.wake?.kind ?? "");
    const sameKind = !!who.kind && who.kind === (j?.kind ?? kindOfCommand(this.get(held)));
    if (sameKind && (!j?.session || !who.session || (quiet && !wakes))) return held;
    if (j && !j.kind && !j.session && !this.get(held) && quiet) return held;
    if (who.kind) return this.free(name, board);
    throw new Error(`${held} is already connected to this board. If you are that ${held}, coming back: --as ${/\s/.test(held) ? `'${held}'` : held}. If you are another session of it: --name '${this.free(held, board)}'`);
  }

  // S-73: a session joins a board (its project folder). Joining again refreshes it.
  join(given: string, board: string, who: Who = {}): Joined {
    if (who.accent && !ACCENTS[who.accent]) throw new Error(`An accent is one of ${Object.keys(ACCENTS).join(", ")}`);
    const name = this.nameFor(given, board, who);
    const f = this.read();
    const e = this.entry(f, name);
    if (who.accent) e.accent = who.accent;
    const now = new Date().toISOString();
    const old = this.at(f, name, board);
    // Another session took the name over: how the first one was woken is not how this one is.
    const { wake, link, ...rest } = old ?? ({} as Partial<Joined>);
    const keeps = !old?.session || !who.session || old.session === who.session;
    const j: Joined = { ...rest, ...(keeps && wake ? { wake } : {}), ...(keeps && link ? { link } : {}), name, board, at: now, seen: now, ...(who.kind ? { kind: who.kind } : {}), ...(who.session ? { session: who.session } : {}) };
    f.joined = [...(f.joined ?? []).filter((x) => !(x.board === board && x.name === name)), j];
    this.write(f);
    return j;
  }
  // The sessions joined to a board, the most recently seen first.
  joinedTo(board: string): Joined[] {
    return (this.read().joined ?? []).filter((j) => j.board === board).sort((a, b) => b.seen.localeCompare(a.seen));
  }
  // A script from a session Spill does not run marks the board's latest joined session as seen
  // (at most once a minute, so calls stay cheap).
  touch(board: string, now = new Date(), name?: string): void {
    const f = this.read();
    const last = (f.joined ?? []).filter((j) => j.board === board && (!name || j.name === name)).sort((a, b) => b.seen.localeCompare(a.seen))[0];
    if (!last || now.getTime() - Date.parse(last.seen) < 60_000) return;
    last.seen = now.toISOString();
    this.write(f);
  }
  leave(name: string, board: string): void {
    const f = this.read();
    f.joined = (f.joined ?? []).filter((j) => !(j.board === board && j.name === name));
    this.write(f);
  }

  // Connecting an agent again replaces its command; the first one connected becomes the default.
  add(given: string, command: string[], input: AgentInput = "arg", session = false): Agent {
    const n = checkName(given);
    const name = this.nameOf(n) ?? n;
    if (!command.length || !command[0]) throw new Error(`Give the command that starts ${name}: spill agent add ${name} -- COMMAND...`);
    const f = this.read();
    const agent: Agent = { name, command, input, ...(session ? { session: true } : {}) };
    f.agents = [...f.agents.filter((a) => a.name !== name), agent];
    f.default ??= name;
    this.entry(f, name);
    this.write(f);
    return agent;
  }

  // Disconnecting never touches cards: they keep the agent's name as history.
  remove(name: string): void {
    const f = this.read();
    if (!f.agents.some((a) => a.name === name)) throw new Error(`No agent named ${name}`);
    f.agents = f.agents.filter((a) => a.name !== name);
    if (f.default === name) f.default = f.agents[0]?.name;
    this.write(f);
  }

  setDefault(name: string): void {
    const f = this.read();
    if (!f.agents.some((a) => a.name === name)) throw new Error(`No agent named ${name}; connect it first with spill agent add`);
    f.default = name;
    this.write(f);
  }

  // Run the agent once with a short prompt: available when it exits cleanly with some answer.
  async test(name: string, timeoutMs = 120_000): Promise<Agent> {
    const a = this.get(name);
    if (!a) throw new Error(`No agent named ${name}`);
    let state: Agent["state"] = "not available";
    let error: string | undefined;
    try {
      const cmd = a.input === "arg" && !a.session ? [...a.command, TEST_PROMPT] : a.command;
      const stdin = a.session ? new Blob([streamMessage(TEST_PROMPT)]) : a.input === "stdin" ? new Blob([`${TEST_PROMPT}\n`]) : "ignore";
      const p = Bun.spawn(cmd, { stdin, stdout: "pipe", stderr: "pipe" });
      const timer = setTimeout(() => p.kill(), timeoutMs);
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      clearTimeout(timer);
      if (code === 0 && out.trim() && (!a.session || /"type"\s*:\s*"result"/.test(out))) state = "available";
      else error = (err.trim() || out.trim() || (p.signalCode ? `stopped after ${timeoutMs / 1000} s with no answer` : `exited with code ${code} and no answer`)).split("\n").slice(-3).join(" ").slice(0, 300);
    } catch (e) {
      const m = (e as Error).message;
      // The compiled binary says "Executable not found in $PATH" where bun from source says ENOENT.
      error = /ENOENT|Executable not found/.test(m) ? `command not found: ${a.command[0]}` : m;
    }
    const f = this.read();
    const updated = { ...a, state, error, testedAt: new Date().toISOString() };
    if (!error) delete updated.error;
    f.agents = f.agents.map((x) => (x.name === name ? updated : x));
    this.write(f);
    return updated;
  }
}

// S-70 req 16: an agent's sandbox may block ~/.spill. Then the join waits in the project's own
// .spill/joined.json, and the app adds it to the list the next time it reads the board.
const waiting = (store: Store) => join(store.dir, "joined.json");
type Waiting = { name: string } & Omit<Who, "again">;
const waitingJoins = (store: Store): Waiting[] => (existsSync(waiting(store)) ? JSON.parse(readFileSync(waiting(store), "utf8")) : []);
// Returns the name it joined under.
export function joinBoard(store: Store, name: string, agents = new Agents(), who: Who = {}): string {
  try {
    return agents.join(name, dirname(store.dir), who).name;
  } catch (e) {
    if (!["EPERM", "EACCES", "EROFS"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    const { again, ...rest } = who;
    const as = agents.nameFor(name, dirname(store.dir), who);
    writeFileSync(waiting(store), `${JSON.stringify([...waitingJoins(store).filter((w) => !same(w.name, as)), { name: as, ...rest }])}\n`);
    return as;
  }
}

// S-74 req 9: the agent a command says it is (--as), or the one that joined from this session.
export function whoRuns(store: Store, as: string | undefined, agents = new Agents()): string | undefined {
  const root = dirname(store.dir);
  const waits = waitingJoins(store);
  const env = agentFromEnv();
  const session = env?.session;
  if (!as) return agents.ofSession(root, session) ?? (session ? waits.find((w) => w.session === session)?.name : undefined);
  const name = agents.nameOf(as, root);
  const connectFirst = `spill agent connect${env ? "" : " --name NAME"}`;
  if (name) {
    // Req 13: a name is its session's own, where Spill can tell one from another.
    const j = agents.joinedTo(root).find((x) => x.name === name);
    const kind = j?.kind ?? kindOfName(name);
    if (j && !agents.list().some((a) => a.name === name) && (j.session ? j.session !== session : env && kind !== env.kind)) {
      const mine = agents.ofSession(root, session);
      throw new Error(`${name} on this board is another ${j.session && kind === env?.kind ? "session" : "agent"}, and you can't act as it. ${mine ? `You are ${mine}: use --as ${/\s/.test(mine) ? `'${mine}'` : mine}` : `Connect as yourself: ${connectFirst}`}`);
    }
    return name;
  }
  const w = waits.find((x) => same(x.name, as));
  if (w) return w.name;
  throw new Error(`No agent named ${as} is connected to this board. Connect first: ${connectFirst}${env ? "" : `, with ${REAL_NAME}`}`);
}

// An agent renamed in Settings keeps its specs, tasks and inbox on this board.
export function applyRenames(store: Store, agents = new Agents()): void {
  const root = dirname(store.dir);
  try {
    agents.correct(root);
  } catch {} // the list can't be written from here (a sandbox): the app does it
  const names = Object.entries(agents.names(root)).flatMap(([now, x]) => (x.was ?? []).map((w) => [w.toLowerCase(), now] as const));
  if (!names.length) return;
  const now = new Map(names);
  // A name in use again belongs to the agent that has it.
  const to = (n?: string) => (n && now.get(n.toLowerCase()) !== undefined && agents.nameOf(n, root) !== n ? now.get(n.toLowerCase()) : undefined);
  for (const c of store.all()) if (to(c.agent)) (c.agent = to(c.agent)), store.save(c);
  const tasks = store.tasks();
  if (tasks.some((t) => to(t.agent) || to(t.from))) store.saveTasks(tasks.map((t) => ({ ...t, agent: to(t.agent) ?? t.agent, from: to(t.from) ?? t.from })));
  store.renameCursors(to);
  const own = projectDefault(store);
  if (to(own)) setProjectDefault(store, to(own)!, agents);
}
export function takeWaitingJoins(store: Store, agents = new Agents()): void {
  try {
    if (!existsSync(waiting(store))) return;
    for (const { name, ...who } of waitingJoins(store))
      try {
        agents.join(name, dirname(store.dir), who);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code) throw e;
        agents.join(agents.free(name, dirname(store.dir)), dirname(store.dir), who); // taken meanwhile
      }
    rmSync(waiting(store));
  } catch {} // it waits for the next read
}

// The project's own default, in .spill/config.json ("agent"), wins over the app-wide one.
export function projectDefault(store: Store): string | undefined {
  try {
    const v = JSON.parse(readFileSync(join(store.dir, "config.json"), "utf8")).agent;
    return typeof v === "string" && v ? v : undefined;
  } catch {
    return undefined;
  }
}

export function setProjectDefault(store: Store, name: string | null, agents = new Agents()): void {
  // S-74 req 12: an agent that joined this board can be its default too.
  if (name && !agents.get(name) && !agents.joinedTo(dirname(store.dir)).some((j) => j.name === name)) throw new Error(`No agent named ${name}; connect it first`);
  const file = join(store.dir, "config.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  if (name) raw.agent = name;
  else delete raw.agent;
  writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
}

// Who a piece of work goes to: the agent the spec names, else the project's default, else the app's.
export function agentFor(store: Store, spec?: Pick<Card, "agent">, agents = new Agents()): Agent | undefined {
  for (const name of [spec?.agent, projectDefault(store), agents.appDefault()]) {
    if (!name) continue;
    const a = agents.get(name);
    if (a) return a;
    // It joined the board itself, so its work is not Spill's to hand to another agent.
    if (agents.joinedTo(dirname(store.dir)).some((j) => j.name === (agents.nameOf(name, dirname(store.dir)) ?? name))) return undefined;
  }
  return undefined;
}

// Whose inbox gets the user's actions on cards no agent was given. A joined agent shares them unless
// the project names its default (S-74 req 9), since Spill has no other agent it knows is listening.
export function defaultReader(store: Store, me: string, agents = new Agents()): string | undefined {
  const own = projectDefault(store);
  if (own) return agents.nameOf(own, dirname(store.dir)) ?? own;
  return agents.get(me) ? agents.appDefault() : undefined;
}

// S-76 req 5: how many specs may build at once on this board, 1 to 3 (default 3), in .spill/config.json.
export function parallelLimit(store: Store): number {
  try {
    const v = Number(JSON.parse(readFileSync(join(store.dir, "config.json"), "utf8")).parallel);
    return v >= 1 && v <= 3 ? Math.floor(v) : 3;
  } catch {
    return 3;
  }
}
export function setParallelLimit(store: Store, n: number): void {
  if (!Number.isInteger(n) || n < 1 || n > 3) throw new Error("Specs building at once is 1, 2 or 3");
  const file = join(store.dir, "config.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  raw.parallel = n;
  writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
}

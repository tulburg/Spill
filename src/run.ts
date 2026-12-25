// S-75: Spill runs the agent. When the user acts on the board (Build, an answer, a message, a
// review), the project's agent gets it as input at once: nothing polls and nothing has to be woken.
// D-73: an agent marked as a session stays open and takes each piece of work as its next message;
// every other agent is started once per piece of work and exits when it is done or waiting.
// S-76: several agents on one board. Each connected agent has its own slot and its own inbox; work
// about a spec goes to the agent the spec was given to, the rest to the default agent, and
// assignments, tasks and task results go to the agent they name.
import type { Subprocess } from "bun";
import { CODE_EXAMPLE } from "./code";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Agent, Agents, agentFor, parallelLimit, streamMessage } from "./agents";
import { writeLog } from "./log";
import { type Card, type SpillEvent, type Store, currentAgent } from "./store";
import { pidAlive } from "./wake";
import type { Waker } from "./waker";

export type AgentState = "working" | "waiting" | "idle" | "failed";
export interface AgentStatus {
  agent: string;
  state: AgentState;
  at: string;
  spec?: string; // working: the active spec
  question?: string; // waiting: the question it waits on
  task?: string; // working on a task (T-n)
  error?: string; // failed: why
  stopped?: boolean; // idle because the user pressed Stop
}

// How long to gather the user's clicks before handing them over as one piece of work.
export const GATHER_MS = 3_000;

export function statusFile(store: Store): string {
  return join(store.dir, "agent.json");
}

// Every agent's state, by name. (S-75 kept one agent's state at the top level; that is read too.)
export function readStatuses(store: Store): Record<string, AgentStatus> {
  try {
    const raw = JSON.parse(readFileSync(statusFile(store), "utf8"));
    if (raw?.agents) return raw.agents;
    return raw?.agent ? { [raw.agent]: raw } : {};
  } catch {
    return {};
  }
}

// One agent's state; without a name, the one that changed last.
export function readStatus(store: Store, name?: string): AgentStatus | null {
  const all = readStatuses(store);
  if (name) return all[name] ?? null;
  return Object.values(all).sort((a, b) => b.at.localeCompare(a.at))[0] ?? null;
}

const activeOf = (store: Store, agent: string, isDefault: boolean): Card | undefined =>
  store.all().find((c) => c.kind === "spec" && c.status === "active" && (c.agent === agent || (!c.agent && isDefault)));

// S-76 req 2: who else the agent can hand work to. Information for the agent; Spill acts on none of it.
export function agentsLine(store: Store, agents = new Agents(), me = currentAgent()): string {
  const joined = agents.joinedTo(dirname(store.dir)).filter((j) => !agents.get(j.name));
  const all: Pick<Agent, "name" | "state">[] = [...agents.list(), ...joined];
  if (!all.length) return "No agents are connected. The user connects them with spill agent add.";
  const st = readStatuses(store);
  const lines = all.map((a) => {
    const s = st[a.name];
    const what = s ? `${s.state}${s.spec ? ` on ${s.spec}` : ""}${s.task ? ` on ${s.task}` : ""}` : "idle";
    return `- ${a.name}${a.name === me ? " (you)" : ""}: ${a.state === "not available" ? "not available" : what}`;
  });
  // S-76 v2 req 5: the main agent decides who builds what, up to the board's limit at once.
  const building = store.all().filter((c) => c.kind === "spec" && c.status === "active");
  // An overview (a spec other specs depend on) finishes with its children, so it is not handed out.
  const cards = store.all();
  const overview = (id: string) => cards.some((c) => c.kind === "spec" && c.links.some((l) => l.type === "depends_on" && l.target === id));
  // Build order: when each spec was last queued, as the panel's Up next shows it.
  // The log's order, not its timestamps, which can tie within a millisecond.
  const queuedAt = new Map<string, number>();
  store.events().forEach((e, i) => e.action === "status" && / -> queued/.test(e.detail ?? "") && queuedAt.set(e.card, i));
  const queued = cards
    .filter((c) => c.kind === "spec" && c.status === "queued" && !c.agent && !overview(c.id))
    .sort((a, b) => (queuedAt.get(a.id) ?? -1) - (queuedAt.get(b.id) ?? -1));
  const limit = parallelLimit(store);
  const room = `Building ${building.length} of up to ${limit} at once${building.length ? ` (${building.map((c) => `${c.id}${c.agent ? ` by ${c.agent}` : ""}`).join(", ")})` : ""}.${queued.length && building.length < limit ? ` Queued and unassigned, in Build order: ${queued.map((c) => c.id).join(", ")}; you may give up to ${limit - building.length} of them to idle agents.` : ""}`;
  return `Connected agents:\n${lines.join("\n")}\n${room}\nGive one a spec with spill.assign, or a smaller task with spill.task.`;
}

// The work, in words: what happened (ids, actions and titles; never the text of an answer), and
// where to read it. The agent reads the details with spill.inbox.
export function workPrompt(store: Store, events: SpillEvent[], agents?: Agents, me?: string): string {
  const project = store.config().project || "this board";
  const title = (id: string) => (id && id !== "-" && store.has(id) ? ` "${store.get(id).title.slice(0, 60)}"` : "");
  const what = (e: SpillEvent) => (e.action === "status" ? (/-> (\w+)/.exec(e.detail ?? "")?.[1] ?? "status") : e.action);
  const who = (e: SpillEvent) => (e.actor === "claude" ? `${e.agent ?? "an agent"}: ` : "");
  const lines = events.slice(0, 8).map((e) => `- ${who(e)}${e.card === "-" ? "board" : e.card} ${what(e)}${title(e.card)}`);
  if (events.length > 8) lines.push(`- and ${events.length - 8} more`);
  const tasks = store.tasks().filter((t) => me && t.agent === me && t.state !== "finished" && t.state !== "failed");
  return [
    `Spill (${project}): there is work for you on the board.`,
    ...lines,
    ...(tasks.length ? ["Your tasks (report each with spill.taskDone(\"T-n\", \"result\")):", ...tasks.map((t) => `- ${t.id} from ${t.from}, under ${t.spec}: ${t.text}`)] : []),
    `Read it and act on it: work in ${dirname(store.dir)}. ${CODE_EXAMPLE}\nFollow .spill/SPILL.md; \`spill help\` lists the functions.`,
    ...(agents && agents.list().length > 1 ? [agentsLine(store, agents, me)] : []),
    "Spill gives you your work: when you finish, or need the user, end your turn. Never wait or poll.",
  ].join("\n");
}

type Proc = Subprocess<"pipe" | "ignore", "pipe", "pipe">;
type Spawn = (cmd: string[], opts: { cwd: string; stdin: "pipe" | "ignore"; env: Record<string, string | undefined> }) => Proc;
// Its own process group, so Stop also ends whatever the agent started (tools, shells).
const realSpawn: Spawn = (cmd, opts) => Bun.spawn(cmd, { ...opts, stdout: "pipe", stderr: "pipe", detached: true } as any) as Proc;

function killGroup(p: { pid: number; exitCode: number | null; kill: () => void }): void {
  if (p.exitCode !== null) return;
  try {
    process.kill(-p.pid, "SIGTERM");
  } catch {
    p.kill();
  }
}

// One agent's place in the runner.
interface Slot {
  proc: Proc | null;
  session: { proc: Proc; turn: (() => void) | null } | null;
  busy: boolean;
  stopping: boolean;
  firstSeen: number | null;
  handed: number; // the event count the last handed-over work covered
}

export class Runner {
  private slots = new Map<string, Slot>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private store: Store,
    private opts: { agents?: Agents; spawn?: Spawn; waker?: Waker; gatherMs?: number; now?: () => number; onChange?: () => void } = {},
  ) {}

  private get agents() {
    return this.opts.agents ?? new Agents();
  }
  private now() {
    return this.opts.now?.() ?? Date.now();
  }
  private slot(name: string): Slot {
    let s = this.slots.get(name);
    if (!s) this.slots.set(name, (s = { proc: null, session: null, busy: false, stopping: false, firstSeen: null, handed: -1 }));
    return s;
  }

  // The default agent (the project's, else the app's): it gets the work no other agent was given.
  agent(): Agent | undefined {
    return agentFor(this.store, undefined, this.agents);
  }

  start(everyMs = 500): void {
    this.timer = setInterval(() => void this.poke(), everyMs);
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const name of this.slots.keys()) this.kill(name);
    this.opts.waker?.close();
    const file = join(this.store.dir, "agent.lock");
    if (existsSync(file) && readFileSync(file, "utf8").trim() === String(process.pid)) rmSync(file);
  }

  status(name?: string): AgentStatus | null {
    return readStatus(this.store, name);
  }

  private setStatus(s: Omit<AgentStatus, "at">): void {
    const next: AgentStatus = { ...s, at: new Date().toISOString() };
    for (const k of Object.keys(next) as (keyof AgentStatus)[]) if (next[k] === undefined) delete next[k];
    const all = { ...readStatuses(this.store), [s.agent]: next };
    writeFileSync(statusFile(this.store), `${JSON.stringify({ agents: all }, null, 2)}\n`);
    this.opts.onChange?.();
  }

  // After a turn: waiting when an open question holds the agent's active spec, else idle.
  private settle(agent: string, extra: Partial<AgentStatus> = {}): void {
    const active = activeOf(this.store, agent, this.agent()?.name === agent);
    const held = active?.links
      .filter((l) => l.type === "blocked_by")
      .map((l) => (this.store.has(l.target) ? this.store.get(l.target) : null))
      .find((q) => q?.kind === "question" && q.status === "open");
    if (held && !extra.stopped) this.setStatus({ agent, state: "waiting", spec: active!.id, question: held.id });
    else this.setStatus({ agent, state: "idle", ...extra });
  }

  // One runner per board: the app's board process or a spill run, whichever came first. The lock
  // names its pid; a dead holder's lock is taken over.
  private owns(): boolean {
    const file = join(this.store.dir, "agent.lock");
    const pid = Number(existsSync(file) ? readFileSync(file, "utf8").trim() : 0);
    if (pid === process.pid) return true;
    if (pid > 0 && pidAlive(pid)) return false;
    writeFileSync(file, String(process.pid));
    return Number(readFileSync(file, "utf8").trim()) === process.pid;
  }

  // The events that are this agent's work, past its inbox cursor. The default agent also gets the
  // user's actions about cards no agent was given.
  private workFor(agent: Agent, events: SpillEvent[], from: number): SpillEvent[] {
    const isDefault = this.agent()?.name === agent.name;
    return events.slice(from).filter((e) => {
      if (e.to) return e.to === agent.name;
      if (e.actor === "claude") return false;
      const owner = this.store.ownerOf(e.card);
      return owner ? owner === agent.name : isDefault;
    });
  }

  // One step: hand each agent its unread work once the gather window has passed.
  async poke(): Promise<void> {
    if (!this.owns()) return;
    const events = this.store.events();
    this.opts.waker?.poke(events);
    const started: Promise<void>[] = [];
    for (const agent of this.agents.list()) {
      const s = this.slot(agent.name);
      if (s.busy || s.stopping) continue;
      const cursor = this.store.inboxCursor(agent.name);
      // Only work the agent has not been handed yet: a run that ended without reading its inbox is
      // not started again for the same events (that would loop); the next action starts it.
      if (!this.workFor(agent, events, Math.max(cursor, s.handed)).length) {
        s.firstSeen = null;
        continue;
      }
      s.firstSeen ??= this.now();
      if (this.now() - s.firstSeen < (this.opts.gatherMs ?? GATHER_MS)) continue;
      s.firstSeen = null;
      s.handed = events.length;
      started.push(this.hand(agent, workPrompt(this.store, this.workFor(agent, events, cursor), this.agents, agent.name)));
    }
    await Promise.all(started);
  }

  private async hand(agent: Agent, prompt: string): Promise<void> {
    const s = this.slot(agent.name);
    s.busy = true;
    const isDefault = this.agent()?.name === agent.name;
    const task = this.store.tasks().find((t) => t.agent === agent.name && t.state === "queued");
    if (task) this.setTask(task.id, "working");
    this.setStatus({ agent: agent.name, state: "working", spec: activeOf(this.store, agent.name, isDefault)?.id ?? task?.spec, task: task?.id });
    try {
      if (agent.session) await this.sessionTurn(agent, prompt);
      else await this.runOnce(agent, prompt);
    } catch (e) {
      this.setStatus({ agent: agent.name, state: "failed", error: (e as Error).message });
      writeLog(this.store, { source: "server", level: "error", what: `agent ${agent.name}`, message: (e as Error).message });
    } finally {
      s.busy = false;
    }
    // A task the agent left without a result has failed, so its lead hears back either way.
    for (const t of this.store.tasks()) if (t.agent === agent.name && t.state === "working") this.failTask(t.id, readStatus(this.store, agent.name)?.error ?? `${agent.name} ended without reporting a result`);
    // Work that arrived meanwhile goes next.
    void this.poke();
  }

  private setTask(id: string, state: "working"): void {
    const all = this.store.tasks();
    const t = all.find((x) => x.id === id);
    if (t) (t.state = state), this.store.saveTasks(all);
  }

  private failTask(id: string, why: string): void {
    const all = this.store.tasks();
    const t = all.find((x) => x.id === id);
    if (!t) return;
    t.state = "failed";
    t.result = why;
    this.store.saveTasks(all);
    this.store.log({ actor: "auto", action: "task_done", card: t.spec, detail: `${t.id} failed: ${why}`, to: t.from });
  }

  private env(agent: Agent) {
    return { ...process.env, SPILL_AGENT: agent.name };
  }

  private async runOnce(agent: Agent, prompt: string): Promise<void> {
    const s = this.slot(agent.name);
    const cmd = agent.input === "arg" ? [...agent.command, prompt] : agent.command;
    const p = (this.opts.spawn ?? realSpawn)(cmd, { cwd: dirname(this.store.dir), stdin: agent.input === "stdin" ? "pipe" : "ignore", env: this.env(agent) });
    s.proc = p;
    if (agent.input === "stdin" && p.stdin && typeof p.stdin !== "number") {
      p.stdin.write(`${prompt}\n`);
      p.stdin.end();
    }
    const [, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    s.proc = null;
    if (s.stopping) return this.stopped(agent);
    if (code === 0) this.settle(agent.name);
    else this.setStatus({ agent: agent.name, state: "failed", error: tail(err) || `exited with code ${code}` });
  }

  // D-73: one process kept open; each piece of work is its next message, and a "result" line ends
  // the turn. If it exits, the next piece of work starts it again.
  private async sessionTurn(agent: Agent, prompt: string): Promise<void> {
    const s = this.slot(agent.name);
    if (s.session && s.session.proc.exitCode !== null) this.endSession(agent.name);
    if (!s.session) this.openSession(agent);
    const sess = s.session!;
    const done = new Promise<void>((resolve) => (sess.turn = resolve));
    const w = sess.proc.stdin;
    if (!w || typeof w === "number") throw new Error(`${agent.name} has no stdin`);
    w.write(streamMessage(prompt));
    w.flush();
    await done;
  }

  private openSession(agent: Agent): void {
    const slot = this.slot(agent.name);
    const proc = (this.opts.spawn ?? realSpawn)(agent.command, { cwd: dirname(this.store.dir), stdin: "pipe", env: this.env(agent) });
    const sess = { proc, turn: null as (() => void) | null };
    slot.session = sess;
    let errText = "";
    void new Response(proc.stderr).text().then((t) => (errText = t));
    void (async () => {
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of proc.stdout) {
        buf += dec.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          let msg: any;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg?.type !== "result") continue;
          if (msg.is_error) this.setStatus({ agent: agent.name, state: "failed", error: String(msg.result ?? msg.subtype ?? "the turn failed").slice(0, 300) });
          else this.settle(agent.name);
          const t = sess.turn;
          sess.turn = null;
          t?.();
        }
      }
      const code = await proc.exited;
      if (slot.session === sess) slot.session = null;
      // It exited in the middle of a turn: that turn failed, unless the user stopped it.
      if (sess.turn) {
        const t = sess.turn;
        sess.turn = null;
        if (slot.stopping) this.stopped(agent);
        else this.setStatus({ agent: agent.name, state: "failed", error: tail(errText) || `exited with code ${code}` });
        t();
      }
    })();
  }

  private endSession(name: string): void {
    const s = this.slot(name);
    const sess = s.session;
    s.session = null;
    if (sess) killGroup(sess.proc);
  }

  private stopped(agent: Agent): void {
    this.slot(agent.name).stopping = false;
    this.settle(agent.name, { stopped: true });
  }

  private kill(name: string): void {
    const s = this.slot(name);
    if (s.proc) killGroup(s.proc);
    this.endSession(name);
  }

  // The user's Stop: ends that agent's current work (without a name, every working agent's). A
  // session agent is ended too; the next action starts it again.
  stop(name?: string): boolean {
    let any = false;
    for (const [n, s] of this.slots) {
      if ((name && n !== name) || !s.busy) continue;
      s.stopping = true;
      this.kill(n);
      any = true;
    }
    return any;
  }
}

function tail(text: string): string {
  return text.trim().split("\n").slice(-3).join(" ").slice(0, 300);
}

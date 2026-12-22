// S-74: the agents the user has connected. Spill does not sort them into kinds (D-69): an agent is a
// name, the command that starts it and how it takes its prompt, and it is available or not. The
// list is app-wide (~/.spill/agents.json); a project can pick its own default in .spill/config.json.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
}
interface AgentFile {
  agents: Agent[];
  default?: string;
  joined?: Joined[];
}

// S-75: one user message in the stream-json format a long-running agent reads on stdin.
export function streamMessage(text: string): string {
  return `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`;
}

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
    return { agents: Array.isArray(raw.agents) ? raw.agents : [], default: raw.default, joined: Array.isArray(raw.joined) ? raw.joined : [] };
  }
  private write(f: AgentFile): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, `${JSON.stringify(f, null, 2)}\n`);
  }

  list(): Agent[] {
    return this.read().agents;
  }
  get(name: string): Agent | undefined {
    return this.list().find((a) => a.name === name);
  }
  appDefault(): string | undefined {
    return this.read().default;
  }

  // S-73: a session joins a board (its project folder). Joining again under the same name refreshes it.
  join(name: string, board: string): Joined {
    if (!/^[\w.-]+$/.test(name)) throw new Error("An agent's name is letters, digits, dots, dashes and underscores");
    const f = this.read();
    const now = new Date().toISOString();
    const j: Joined = { name, board, at: now, seen: now };
    f.joined = [...(f.joined ?? []).filter((x) => !(x.board === board && x.name === name)), j];
    this.write(f);
    return j;
  }
  // The sessions joined to a board, the most recently seen first.
  joinedTo(board: string): Joined[] {
    return (this.read().joined ?? []).filter((j) => j.board === board).sort((a, b) => b.seen.localeCompare(a.seen));
  }
  // A spill call from a session Spill does not run marks the board's latest joined session as seen
  // (at most once a minute, so calls stay cheap).
  touch(board: string, now = new Date()): void {
    const f = this.read();
    const last = (f.joined ?? []).filter((j) => j.board === board).sort((a, b) => b.seen.localeCompare(a.seen))[0];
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
  add(name: string, command: string[], input: AgentInput = "arg", session = false): Agent {
    if (!/^[\w.-]+$/.test(name)) throw new Error("An agent's name is letters, digits, dots, dashes and underscores");
    if (!command.length || !command[0]) throw new Error(`Give the command that starts ${name}: spill agent add ${name} -- COMMAND...`);
    const f = this.read();
    const agent: Agent = { name, command, input, ...(session ? { session: true } : {}) };
    f.agents = [...f.agents.filter((a) => a.name !== name), agent];
    f.default ??= name;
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
  if (name && !agents.get(name)) throw new Error(`No agent named ${name}; connect it first with spill agent add`);
  const file = join(store.dir, "config.json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  if (name) raw.agent = name;
  else delete raw.agent;
  writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
}

// Who a piece of work goes to: the agent the spec names, else the project's default, else the app's.
export function agentFor(store: Store, spec?: Pick<Card, "agent">, agents = new Agents()): Agent | undefined {
  for (const name of [spec?.agent, projectDefault(store), agents.appDefault()]) {
    const a = name ? agents.get(name) : undefined;
    if (a) return a;
  }
  return undefined;
}

// S-39 v2: a command typed in Settings, split like a shell would split simple words and quotes.
export function splitCommand(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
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

import { randomBytes } from "node:crypto";

// S-75 replaced the wake path (S-59's spill wait, S-60's relay, S-62's background waker; D-76 to
// D-78): Spill runs the agent and hands it the user's actions, so nothing polls. v2 adds
// waking an agent Spill did not start, with the technique that agent picked when it connected.

// S-75: the first line of every spill.inbox reply.
export function inboxLine(env: Record<string, string | undefined> = process.env, me?: { name: string; wake?: Wake }): string {
  if (env.SPILL_AGENT) return `Spill runs you (agent ${env.SPILL_AGENT}) and hands you each action the user takes. When you are done or need the user, end your turn; never wait or poll.`;
  if (me?.wake?.kind === "listener") return `Spill tells you when the user acts through your listener: keep \`spill wait --as '${me.name}'\` running in the background, and start it again each time it exits.`;
  // v3 req 21: it joined and never picked a way; tools.ts adds the commands.
  if (me && !me.wake) return "You have not chosen how Spill wakes you, so nothing tells you when the user acts. Choose now:";
  if (me?.wake && me.wake.kind !== "none" && wakeAllowed(me.wake)) return "Spill wakes you when the user acts. When you are done or need the user, end your turn; never wait or poll.";
  return "Spill does not run this session, so nothing tells you when the user acts: call spill.inbox before each step and before you end your turn.";
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// S-75 v2 req 6: how Spill reaches an agent, as the agent picked it. "start" is a command Spill runs with
// the work itself (src/run.ts), once the user allows it.
export type Wake =
  | { kind: "session"; session: string }
  // allowed holds the command the user allowed; a changed command no longer matches it (req 9).
  | { kind: "command"; command: string[]; allowed?: string[] }
  | { kind: "start"; command: string[]; allowed?: string[] }
  | { kind: "listener" }
  | { kind: "none" };

export const wakeAllowed = (w: Wake): boolean => (w.kind !== "command" && w.kind !== "start") || JSON.stringify(w.command) === JSON.stringify(w.allowed);

// Req 12: where an agent's connection stands. No link yet is "joined": it ran connect and nothing more.
export interface Link {
  state: "checking" | "connected" | "unreachable" | "login"; // login: Claude isn't logged in for Spill's runs (v3 req 23)
  for: string; // the technique this is about; a changed one is tested again
  board: string;
  step?: "Sent" | "Taken" | "Answered"; // the step reached, or the one that failed
  error?: string;
  sent?: string;
  taken?: string;
  answered?: string;
  missed?: number; // user actions it did not get, after how many tries
  tries?: number;
  why?: WakeWhy; // what to look for before trying again (v3 req 18)
  again?: true; // the user pressed Try again
}

// Why a wake failed, when Spill can tell: the login check failed, a run could not authenticate though
// the check passed, the session is closed, or the listener isn't running.
export type WakeWhy = "login" | "auth" | "closed" | "listener";
export const needsLogin = (why?: WakeWhy) => why === "login" || why === "auth";
export const LOGIN_COMMAND = "claude auth login";
export const LOGIN_ERROR = `Claude login required: run ${LOGIN_COMMAND}`;

export interface WakeAction {
  card: string;
  action: string;
  title: string;
}

// Req 10: what a wake says, the same for every technique. Card ids, actions and titles only: never the
// text of a comment or message.
export function wakeText(board: string, actions: WakeAction[], read: string): string {
  const flat = (t: string) => t.replace(/\s+/g, " ").trim();
  const lines = actions.slice(0, 5).map((a) => `${a.card}  ${a.action}  ${flat(a.title).slice(0, 80)}`.trim());
  if (actions.length > 5) lines.push(`and ${actions.length - 5} more`);
  return [`Spill: the user acted on the board at ${board}`, ...lines, `Read your inbox: ${read}`].join("\n");
}

// detail is for the log only.
export type WakeResult = { taken: true } | { taken: false; error: string; why?: WakeWhy; detail?: string };

// Req 7: run the agent's wake command. The message goes in the environment, never into a shell line.
// Exit 0 means the agent has it; anything else, or no exit in time, means it has not.
export async function runWakeCommand(command: string[], m: { agent: string; board: string; id: string; message: string }, timeoutMs = 120_000): Promise<WakeResult> {
  try {
    const p = Bun.spawn(command, {
      env: { ...process.env, SPILL_AGENT: m.agent, SPILL_BOARD: m.board, SPILL_WAKE_ID: m.id, SPILL_MESSAGE: m.message },
      stdin: "ignore",
      // A command may leave an app running that keeps its output open, so stdout is not read.
      stdout: "ignore",
      stderr: "pipe",
      detached: true,
    });
    let err = "";
    void (async () => {
      const text = new TextDecoder();
      for await (const c of p.stderr) if (err.length < 2000) err += text.decode(c, { stream: true });
    })().catch(() => {});
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-p.pid, "SIGKILL");
      } catch {
        p.kill(9);
      }
    }, timeoutMs);
    const code = await p.exited;
    clearTimeout(timer);
    if (timedOut) return { taken: false, error: `the wake command did not finish in ${timeoutMs / 1000} seconds` };
    if (code === 0) return { taken: true };
    await Bun.sleep(20);
    const why = err.trim().split("\n").slice(-1)[0]?.slice(0, 200);
    return { taken: false, error: `the wake command ended with exit code ${code}${why ? `: ${why}` : ""}` };
  } catch (e) {
    const m = (e as Error).message;
    return { taken: false, error: /ENOENT|Executable not found/.test(m) ? `${command[0]} was not found` : m };
  }
}

// Req 11: the one-time codes of a round trip. The right code answers once.
export class WakeCodes {
  private codes = new Map<string, string>();
  issue(agent: string): string {
    const code = randomBytes(4).toString("hex");
    this.codes.set(agent.toLowerCase(), code);
    return code;
  }
  answer(agent: string, code: string): boolean {
    const k = agent.toLowerCase();
    if (!code || this.codes.get(k) !== code) return false;
    this.codes.delete(k);
    return true;
  }
}

// Req 15: the one agent an action wakes: the one given the spec, else the one a message starts with
// ("Muse, ..."), else the project's default.
export function wakeWho(names: string[], a: { assigned?: string; text?: string; fallback?: string }): string | undefined {
  const find = (n?: string) => (n ? names.find((x) => x.toLowerCase() === n.toLowerCase()) : undefined);
  const said = a.text ? names.filter((n) => a.text!.toLowerCase().startsWith(n.toLowerCase()) && /^\s*[,:]/.test(a.text!.slice(n.length))) : [];
  return find(a.assigned) ?? said.sort((x, y) => y.length - x.length)[0] ?? find(a.fallback);
}

// Req 14: one agent's real wakes. Actions close together go as one wake; it counts as heard when the
// agent reads its inbox, and until then it is sent again after each retry wait. After the last one, or
// at once when a login is missing, the actions stay here, parked, until kick() or the next action (v3 req 18).
export class WakeQueue {
  private waiting: WakeAction[] = [];
  private tries = 0;
  private sending = false;
  private timer?: ReturnType<typeof setTimeout>;
  private round = 0;
  private parked = false;
  private took = false; // the last send was taken
  constructor(
    private send: (actions: WakeAction[]) => Promise<WakeResult>,
    private unreached: (error: string, actions: number, tries: number) => void,
    private waits = { gather: 3000, retry: [30_000, 120_000, 600_000] },
    private sent: (r: WakeResult, tries: number, heard: boolean) => void = () => {},
  ) {}
  get size(): number {
    return this.waiting.length;
  }
  add(a: WakeAction): void {
    this.waiting.push(a);
    if (this.parked) (this.parked = false), (this.tries = 0);
    // A wake already on its way, or waiting to be sent again, takes the new action with it.
    if (!this.timer && !this.sending) this.later(this.waits.gather);
  }
  // Send what is waiting now, with every retry again. False when there is nothing to send.
  kick(): boolean {
    if (!this.waiting.length) return false;
    if (this.sending) return true;
    clearTimeout(this.timer);
    this.parked = false;
    this.tries = 0;
    this.later(0);
    return true;
  }
  // The agent read its inbox: everything up to now is heard. True when a wake had got through to it.
  heard(): boolean {
    const took = this.took;
    this.round++;
    this.waiting = [];
    this.tries = 0;
    this.parked = this.took = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    return took;
  }
  close(): void {
    this.heard();
  }
  private later(ms: number): void {
    this.timer = setTimeout(() => void this.go(), ms);
  }
  private async go(): Promise<void> {
    this.timer = undefined;
    this.sending = true;
    const round = this.round;
    const r = await this.send([...this.waiting]).catch((e): WakeResult => ({ taken: false, error: (e as Error).message }));
    this.sending = false;
    this.took = r.taken && round === this.round;
    this.sent(r, this.tries + 1, round !== this.round);
    if (round !== this.round) {
      // Heard while it was being sent; actions since then still need a wake.
      if (this.waiting.length) this.later(this.waits.gather);
      return;
    }
    const wait = this.waits.retry[this.tries++];
    if (wait !== undefined && !(!r.taken && needsLogin(r.why))) return this.later(wait);
    this.parked = true;
    this.unreached(r.taken ? "it took the message but did not read its inbox" : r.error, this.waiting.length, this.tries);
  }
}

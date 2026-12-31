#!/usr/bin/env bun
import { LOGIN_COMMAND, type Wake, wakeAllowed } from "./wake";
import { listen, loginMissing } from "./waker";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, fstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Board } from "./board";
import { CODE_EXAMPLE, SCRIPT_FILE, howToRun, closest, findTool, functionHelp, functionList, plainError, runCode } from "./code";
import { formatLog, logFile, readLog } from "./log";
import { connectText, setupFiles, setupNext, setupRoot, shq, spillCommand } from "./setup";
import { runPipe } from "./pipe";
import { Runner } from "./run";
import { type Agent, ACCENTS, Agents, REAL_NAME, agentFromEnv, applyRenames, joinBoard, projectDefault, setProjectDefault, whoRuns } from "./agents";
import { COMPILED } from "./self";
import { VERSION, checkUpdate, installUpdate } from "./update";
import { Store, actAs, currentAgent, findSpillDir, hasBoard } from "./store";
import { event, focusLine, full, summary } from "./tools";

const USAGE = `spill: the spec board, from the terminal

  spill setup [--as NAME]         give this project a board and open it; an agent running it is connected too
  spill code [FILE] [--as NAME]   run an agent's script on the board, from .spill/script.ts, FILE or stdin, as the agent NAME
  spill --version                 the installed version
  spill update [--check]          install the latest version from GitHub Releases (or only say if there is one)
  spill help [NAME]               the functions an agent's script can call, and this list; with NAME, one in full
  spill board                     list every card
  spill show ID                   one card in full
  spill build S-n                 approve a spec and queue it for the agent to build
  spill approve S-n [note]        same as build
  spill reject S-n reason         reject a spec
  spill revert S-n [reason]       take a queued, active or done spec back to discussing
  spill answer Q-n text           answer a question (records a D-n)
  spill comment ID text           comment on a card
  spill ask "title" [body]        add a question for Claude
  spill log [n]                   last n events (default 20)
  spill logs [--errors] [n]       the diagnostic log: what failed and why (default last 50)
  spill focus                     what the agent is discussing now and next
  spill message text [--file p]   message Claude, not about any card, optionally with files
  spill app                       open the board in a Spill window (adds a window if Spill is open)
  spill run                       run this board's agent without the app: it gets each action you take
  spill agent [list]              the connected agents, their state and the default
  spill agent add NAME [--stdin | --session] -- COMMAND...   connect an agent: the prompt goes last, on stdin,
                                  or (--session) it stays open and takes stream-json messages
  spill agent test NAME           run it once and report whether it is available
  spill agent remove NAME         disconnect it (its cards stay)
  spill agent default NAME [--project]   the default agent, app-wide or for this project (none clears it)
  spill agent wake NAME --session | --command COMMAND | --start COMMAND | --listen | --none
                                  how Spill wakes a connected agent when the user acts; the agent picks it
  spill agent ready CODE --as NAME   answer Spill's test message
  spill wait --as NAME            wait for the user's next action, print it and exit (for --listen)
  spill agent connect [PATH] [--name NAME] [--accent COLOR] [--as NAME]
                                  join this session to the board at PATH (default here) and print how to work it;
                                  NAME is your real name (the model or product you are); Claude Code, Codex,
                                  OpenCode and Gemini CLI are recognized and need none.
                                  COLOR is ${Object.keys(ACCENTS).join(", ")}; --as says which
                                  connected agent you are, to come back or to change your color`;

// S-70 req 14: --help on any command prints its lines of the list above and does nothing else.
function commandHelp(cmd: string): string {
  const lines = USAGE.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++)
    if (new RegExp(`^  spill ${cmd}( |$)`).test(lines[i])) {
      out.push(lines[i]);
      while (/^ {10}/.test(lines[i + 1] ?? "")) out.push(lines[++i]);
    }
  return cmd === "code" ? `${out.join("\n")}\n\n${functionList()}` : out.join("\n");
}
const COMMANDS = [...new Set([...USAGE.matchAll(/^  spill ([a-z]+)/gm)].map((m) => m[1]))];
const REMOVED = `spill call is gone, and nothing was changed. Send the board a script instead:
${CODE_EXAMPLE}
\`spill help\` lists the functions. If this project's instructions still say \`spill call\`, run \`spill setup\` in its folder to update them.`;

// The script on stdin. With nothing piped in there is no script, so it never waits for a keyboard.
// Some agents leave a pipe open with nothing in it: with a script file waiting, one second is enough.
async function stdinScript(waiting: boolean): Promise<string> {
  const s = fstatSync(0);
  if (!(s.isFIFO() || s.isFile() || s.isSocket())) return "";
  const text = Bun.stdin.text();
  return waiting ? Promise.race([text, Bun.sleep(1000).then(() => "")]) : text;
}

const TAURI_DIR = join(import.meta.dir, "..", "src-tauri");

// macOS shows an app's icon (Dock, app switcher) only for a bundle, so run the built binary from a
// minimal Spill Dev.app beside it, refreshed whenever the binary or the icon changes.
function appBundle(built: string): string {
  // Its own name and id, so Spotlight and macOS never open it in place of the installed Spill.
  const app = join(dirname(built), "Spill Dev.app", "Contents");
  const exe = join(app, "MacOS", "Spill");
  const icon = join(TAURI_DIR, "icons", "icon.icns");
  const stale = (src: string, dst: string) => !existsSync(dst) || statSync(src).mtimeMs > statSync(dst).mtimeMs;
  if (!stale(built, exe) && !stale(icon, join(app, "Resources", "icon.icns"))) return exe;
  mkdirSync(join(app, "MacOS"), { recursive: true });
  mkdirSync(join(app, "Resources"), { recursive: true });
  copyFileSync(built, exe);
  copyFileSync(icon, join(app, "Resources", "icon.icns"));
  const keys: Record<string, string> = { CFBundleExecutable: "Spill", CFBundleIdentifier: "co.rhjacobs.spill.dev", CFBundleName: "Spill Dev", CFBundleDisplayName: "Spill Dev", CFBundleIconFile: "icon", CFBundlePackageType: "APPL", NSHighResolutionCapable: "true" };
  const body = Object.entries(keys).map(([k, v]) => (v === "true" ? `  <key>${k}</key><true/>` : `  <key>${k}</key><string>${v}</string>`)).join("\n");
  writeFileSync(join(app, "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n${body}\n</dict>\n</plist>\n`);
  return exe;
}

// S-36 (D-22): one Spill app holds every project window and runs each board itself (S-71: over a
// pipe, no port). Hand this project to the running app, or start the app with it.
// From source it starts the installed Spill; SPILL_DEV=1, or no installed Spill, builds and runs the
// one in src-tauri, always fresh, so an old build is never opened.
// With detach the app starts on its own, and the command returns (spill setup).
async function openApp(store: Store, detach = false): Promise<void> {
  const root = dirname(store.dir);
  const name = store.config().project || root;
  const handed = await new Promise<boolean>((done) => {
    const s = createConnection(join(homedir(), ".spill", "app.sock"));
    s.on("connect", () => s.write(`open\t${root}\t\n`));
    s.on("data", () => (s.end(), done(true)));
    s.on("error", () => done(false));
    s.setTimeout(5000, () => {
      s.destroy();
      console.error("Spill is open but isn't answering. Force quit it (Cmd+Option+Esc), then try again.");
      process.exit(1);
    });
  });
  if (handed) return console.log(`Opened ${name} in the running Spill app`);
  let cmd: string[];
  let env: Record<string, string | undefined> = { ...process.env, SPILL_OPEN: root };
  if (COMPILED) {
    // S-72: the installed spill is Spill.app/Contents/Resources/bin/spill (PATH holds a link to it).
    const app = join(dirname(realpathSync(process.execPath)), "..", "..", "MacOS", "Spill");
    if (!existsSync(app)) throw new Error(`the Spill app was not found beside this spill (${app}); run the spill inside Spill.app`);
    cmd = [app];
  } else {
    const installed = [join(homedir(), "Applications"), "/Applications"].map((d) => join(d, "Spill.app", "Contents", "MacOS", "Spill")).find((p) => existsSync(p));
    if (installed && !process.env.SPILL_DEV) cmd = [installed];
    else {
      if (!Bun.which("cargo")) throw new Error("Spill is not installed, and building it from source needs cargo");
      const r = Bun.spawnSync(["cargo", "build", "--quiet", "--manifest-path", join(TAURI_DIR, "Cargo.toml")], { stdout: "inherit", stderr: "inherit" });
      if (!r.success) throw new Error("The Spill app did not build");
      cmd = [appBundle(join(TAURI_DIR, "target", "debug", "Spill"))];
    }
    if (cmd[0] !== installed) env = { ...env, SPILL_BUN: process.execPath, SPILL_CLI: join(import.meta.dir, "cli.ts") };
  }
  console.log(`Opening ${name} in Spill`);
  if (detach) {
    return void spawn(cmd[0], cmd.slice(1), { env, detached: true, stdio: "ignore" }).unref();
  }
  const child = Bun.spawn(cmd, { env, stdout: "inherit", stderr: "inherit" });
  process.exit(await child.exited);
}

// The value after a flag.
function flag(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  if (at < 0) return undefined;
  if (!args[at + 1] || args[at + 1].startsWith("--")) throw new Error(`${name} needs a value`);
  return args[at + 1];
}

// S-73, S-74 reqs 9 to 11: joins the agent running this to the board and returns its name. One Spill
// recognizes goes by its real name; any other has to say its own.
function connect(store: Store, given: string | undefined, opts: { accent?: string; as?: string } = {}): string {
  const env = agentFromEnv();
  const agents = new Agents();
  const root = dirname(store.dir);
  applyRenames(store, agents);
  let me = opts.as ? whoRuns(store, opts.as, agents) : agents.ofSession(root, env?.session);
  if (!me && !env && !given) throw new Error(`Say which agent you are: spill agent connect --name NAME, with ${REAL_NAME}.`);
  // An agent Spill can't recognize may correct its own name.
  if (me && given && !env && given.toLowerCase() !== me.toLowerCase() && agents.nameOf(me, root)) {
    me = agents.rename(me, given, root);
    applyRenames(store, agents);
  }
  const name = joinBoard(store, me ?? env?.name ?? given!, agents, { kind: env?.kind, session: env?.session, accent: opts.accent, ...(me ? { again: true } : {}) });
  if (env && given && given.toLowerCase() !== name.toLowerCase()) console.log(`You are ${env.name}, so you are connected as ${name}, not ${given}: agents go by their real names on the board.\n`);
  actAs(name);
  store.log({ actor: "claude", action: "connect", card: "-", detail: `${name} connected` });
  return name;
}

// S-74: the connected agents. App-wide, so it works outside a project too; --project needs one.
async function agentCommand(args: string[]): Promise<void> {
  const agents = new Agents();
  const [sub, name] = args;
  const project = () => new Store(findSpillDir(process.cwd()));
  const line = (a: Agent, def?: string) =>
    `${a.name === def ? "*" : " "} ${a.name.padEnd(14)} ${(a.state ?? "not tested").padEnd(14)} ${a.session ? "(stays open) " : a.input === "stdin" ? "(prompt on stdin) " : ""}${a.command.join(" ")}${a.error ? `\n                  ${a.error}` : ""}`;
  switch (sub) {
    case "add": {
      const dash = args.indexOf("--");
      if (!name || name === "--" || dash < 0) throw new Error("Usage: spill agent add NAME [--stdin | --session] -- COMMAND [ARGS...]");
      const opts = args.slice(0, dash);
      const a = agents.add(name, args.slice(dash + 1), opts.includes("--stdin") ? "stdin" : "arg", opts.includes("--session"));
      console.log(`Connected ${a.name}: ${a.command.join(" ")}${agents.appDefault() === a.name ? " (default)" : ""}\nTest it with: spill agent test ${a.name}`);
      return;
    }
    case "remove":
      if (!name) throw new Error("Usage: spill agent remove NAME");
      agents.remove(name);
      return console.log(`Disconnected ${name}; its cards stay`);
    case "test": {
      if (!name) throw new Error("Usage: spill agent test NAME");
      console.log(`Testing ${name}...`);
      // S-75 req 13: a joined agent is tested with its own technique, by the open board.
      const root = hasBoard(process.cwd()) ? dirname(project().dir) : undefined;
      const me = agents.nameOf(name, root);
      if (me && !agents.get(me) && agents.names(root)[me].wake) {
        const store = project();
        const board = dirname(store.dir);
        agents.setLink(me, undefined, board);
        store.log({ actor: "auto", action: "wake", card: "-", detail: `test ${me}` });
        for (let i = 0, last = ""; i < 1500; i++) {
          await Bun.sleep(400);
          const l = agents.names(board)[me]?.link;
          if (l && l.step !== last && l.state === "checking") console.log((last = l.step!));
          if (l?.state === "connected") return console.log(`Answered. ${me} is connected`);
          if (l?.state === "unreachable") throw new Error(`${me} can't be reached. Stopped at ${l.step}: ${l.error}`);
          if (!l && i > 25) throw new Error("The board is not open in Spill, so nothing sends the test");
        }
        throw new Error(`${me} did not answer`);
      }
      const a = await agents.test(name);
      if (a.state !== "available") throw new Error(`${name} is not available: ${a.error}`);
      return console.log(`${name} is available`);
    }
    case "default": {
      const proj = args.includes("--project");
      if (!name || name.startsWith("--")) {
        const p = proj || hasBoard(process.cwd()) ? projectDefault(project()) : undefined;
        return console.log(p ? `${p} (this project)` : (agents.appDefault() ?? "No agent connected"));
      }
      if (proj) {
        setProjectDefault(project(), name === "none" ? null : name, agents);
        return console.log(name === "none" ? "This project uses the app's default agent again" : `${name} is this project's default agent`);
      }
      agents.setDefault(name);
      return console.log(`${name} is the default agent`);
    }
    // S-73 (D-87, D-88): a session joins the board itself and gets everything it needs in one reply.
    case "connect": {
      const pathArg = args.slice(1).find((a, i, all) => !a.startsWith("--") && !["--name", "--accent", "--as"].includes(all[i - 1]));
      const dir = (pathArg ?? process.cwd()).replace(/^~(?=$|\/)/, homedir());
      const store = new Store(findSpillDir(dir));
      return console.log(connectText(store, connect(store, flag(args, "--name"), { accent: flag(args, "--accent"), as: flag(args, "--as") })));
    }
    // S-75 req 8: a joined agent picks how Spill wakes it.
    case "wake": {
      const at = args.findIndex((a, i) => i > 0 && a.startsWith("--"));
      const how = args[at];
      const command = args.slice(at + 1);
      const usage = "Usage: spill agent wake NAME --session | --command COMMAND... | --start COMMAND... | --listen | --none";
      if (!name || name.startsWith("--") || at < 0) throw new Error(usage);
      const store = project();
      const me = whoRuns(store, name, agents)!;
      const board = dirname(store.dir);
      if (!agents.nameOf(me, board)) throw new Error("Spill can't save this from inside your sandbox, because it is kept in ~/.spill. Run it again with access to ~/.spill.");
      const session = agentFromEnv()?.session;
      if (how === "--session" && !process.env.CLAUDE_CODE_HOST_SESSION_ID) throw new Error("This is not a session of the Claude desktop app, so Spill can't send it a message. Pick another way.");
      if ((how === "--command" || how === "--start") && !command.length) throw new Error(`${how} needs the command to run`);
      const wake: Wake | undefined = { "--session": { kind: "session" as const, session: session! }, "--command": { kind: "command" as const, command }, "--start": { kind: "start" as const, command }, "--listen": { kind: "listener" as const }, "--none": { kind: "none" as const } }[how];
      if (!wake) throw new Error(usage);
      agents.setWake(me, wake, board);
      actAs(me);
      store.log({ actor: "claude", action: "wake", card: "-", detail: wake.kind });
      // S-75 v3 req 23: a missing login is said here too, so the agent can tell the user.
      const login = wake.kind === "session" && (await loginMissing()) ? `Claude login required. Tell the user now: "Spill needs you to sign in to Claude before it can wake ${me}. Run \`${LOGIN_COMMAND}\` in a terminal and sign in. Spill connects by itself after that."\n` : "";
      const waitLine = `Start this now in the background, and again each time it exits: ${spillCommand()} wait --as ${shq(me)}\n`;
      return console.log(
        wake.kind === "none"
          ? "Spill will not wake you. Read your inbox before each step and before you end your turn."
          : `${login}${wake.kind === "listener" ? waitLine : wakeAllowed(agents.names(board)[me].wake!) ? "" : "The user allows this command on the board first; you have nothing to do for that.\n"}${wake.kind === "start" ? "Spill then starts you once to check that you answer." : "Spill then sends you a test message. Run the command in it as soon as it arrives; you are connected once you have."}`,
      );
    }
    case "ready": {
      const store = project();
      const me = whoRuns(store, flag(args, "--as"), agents);
      if (!name || name.startsWith("--") || !me) throw new Error("Usage: spill agent ready CODE --as NAME");
      actAs(me);
      const board = dirname(store.dir);
      const before = agents.names(board)[me]?.link;
      store.log({ actor: "claude", action: "wake_answer", card: "-", detail: name });
      for (let i = 0; i < 25; i++) {
        await Bun.sleep(200);
        const now = agents.names(board)[me]?.link;
        if (now?.state === "connected" && now.answered !== before?.answered) return console.log("Connected: Spill wakes you when the user acts. Now read your inbox: anything the user did meanwhile is there.");
      }
      throw new Error("That code did not match the last test message, or the board is not open in Spill");
    }
    case "list":
    case undefined: {
      const all = agents.list();
      if (!all.length) return console.log("No agents connected. Connect one with: spill agent add NAME -- COMMAND");
      let def = agents.appDefault();
      try {
        def = projectDefault(project()) ?? def;
      } catch {}
      return console.log(`  ${"name".padEnd(14)} ${"state".padEnd(14)} command\n${all.map((a) => line(a, def)).join("\n")}\n(* = the default here)`);
    }
    default:
      throw new Error("Usage: spill agent [list|connect|wake|ready|add|remove|test|default] ...");
  }
}

// S-62: everything "setup spill" needs, in one command the agent runs.
async function setup(open: boolean, as: string | undefined, byUser: boolean): Promise<void> {
  const root = setupRoot(process.cwd());
  const did = setupFiles(root);
  const store = new Store(join(root, ".spill"));
  console.log(`Spill is set up in ${root}\n${did.join("\n") || "Every file was already there; nothing changed"}`);
  if (open) await openApp(store, true).catch((e) => console.log(`The app did not open: ${e.message}`));
  // S-74 req 12: the agent that sets up a board is connected to it, and is its default when it has none.
  if (!byUser && (as || agentFromEnv())) {
    const name = connect(store, as);
    try {
      if (!projectDefault(store)) setProjectDefault(store, name);
    } catch {} // the agents list could not be written (a sandbox): it is joined, without being the default
    return console.log(`\n${connectText(store, name)}`);
  }
  if (!byUser && !process.stdin.isTTY) console.log(`\nIf you are an agent, connect yourself to this board now: spill agent connect --name NAME, with ${REAL_NAME}.`);
  console.log(`\n${setupNext(new Board(store, "claude").blank())}`);
}

function main(argv: string[]): void {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h") return void console.log(USAGE);
  if (cmd === "call" || (cmd === "help" && rest[0] === "tools")) throw new Error(REMOVED);
  if (cmd === "help") return void console.log(!rest[0] ? `${functionList()}\n\n${USAGE}` : COMMANDS.includes(rest[0]) && !findTool(rest[0]) ? commandHelp(rest[0]) : functionHelp(rest[0]));
  // Started by runCode for each script (src/engine.ts).
  if (cmd === "code-engine") return void import("./engine").then((m) => (m.runEngine(), process.exit(0)));
  if (cmd !== "board-pipe" && cmd !== "version" && cmd !== "--version" && !COMMANDS.includes(cmd)) {
    const t = findTool(cmd);
    const near = closest(cmd, COMMANDS);
    throw new Error(`No command ${cmd}.${t ? ` ${t.name} is a function; call it in a script. ${howToRun(t.example)}` : near ? ` Did you mean spill ${near}?` : ""}\nSee every command with: spill --help`);
  }
  const own = rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest;
  if (own.includes("--help") || own.includes("-h")) return void console.log(commandHelp(cmd));
  const fail = (e: Error) => {
    console.error(plainError(e));
    process.exit(1);
  };
  // S-69: the version stamped into this build, and the update from GitHub Releases.
  if (cmd === "--version" || cmd === "version") return void console.log(VERSION);
  if (cmd === "update") {
    checkUpdate()
      .then(async (r) => {
        if (!r) return console.log(`Spill ${VERSION} is the latest version.`);
        if (rest.includes("--check")) return console.log(`Spill ${r.version} is available (you have ${VERSION}): ${r.page}`);
        console.log(await installUpdate(r));
      })
      .catch(fail);
    return;
  }
  if (cmd === "setup") return void Promise.resolve().then(() => setup(!rest.includes("--no-open"), flag(rest, "--as"), rest.includes("--by-user"))).catch(fail);
  if (cmd === "agent") return void agentCommand(rest).catch(fail);
  const store = new Store(findSpillDir(process.cwd()));
  // S-75: run the project's agent without the app: hand it each action on the board until stopped.
  if (cmd === "run") {
    const runner = new Runner(store);
    const a = runner.agent();
    if (!a) return fail(new Error("No agent connected. Connect one with: spill agent add NAME -- COMMAND"));
    console.log(`Running ${a.name} for this board: it gets each action you take. Ctrl-C stops.`);
    let last = "";
    const report = () => {
      const s = runner.status();
      const line = s ? `${s.agent} ${s.state}${s.spec ? ` ${s.spec}` : ""}${s.question ? ` on ${s.question}` : ""}${s.error ? `: ${s.error}` : ""}` : "";
      if (line && line !== last) console.log((last = line));
    };
    runner.start();
    setInterval(report, 500);
    process.on("SIGINT", () => {
      runner.close();
      process.exit(0);
    });
    return;
  }
  // D-93: blocks until Spill has something for this agent, prints it and exits, which wakes the agent.
  if (cmd === "wait") {
    const me = whoRuns(store, flag(rest, "--as"));
    if (!me) return fail(new Error("Say who you are: spill wait --as NAME"));
    return void listen(store, me).then((m) => console.log(m), fail);
  }
  if (cmd === "code") {
    // S-74 req 9: the script is the agent's that --as names, or the one joined from this session.
    if (!process.env.SPILL_AGENT) {
      actAs(whoRuns(store, flag(rest, "--as")));
      try {
        // S-73: a call from a session Spill does not run marks it as seen.
        new Agents().touch(dirname(store.dir), new Date(), currentAgent());
      } catch {}
    }
    const named = rest.filter((a, i) => a !== "--as" && rest[i - 1] !== "--as")[0];
    let file = named && named !== "-" ? named : undefined;
    // S-70 req 24: with nothing named or piped in, the script is the one in .spill/script.ts.
    const waiting = join(dirname(store.dir), SCRIPT_FILE);
    if (file && !existsSync(file)) return fail(new Error(`${CODE_EXAMPLE}\nFAILED: no such file: ${file.split("\n")[0].slice(0, 80)}`));
    (file ? Promise.resolve(readFileSync(file, "utf8")) : stdinScript(existsSync(waiting)))
      .then((script) => (script.trim() || file || !existsSync(waiting) ? script : readFileSync((file = waiting), "utf8")))
      .then((script) => runCode(store, script))
      .then((r) => {
        if (r.out) console.log(r.out);
        if (!r.ok) console.error(r.error);
        // The one script file SPILL.md names goes once it has run, so agents leave none behind.
        else if (file && resolve(file) === join(store.dir, "script.ts")) rmSync(file, { force: true });
        // A pipe left open by the caller must not keep the process alive.
        process.exit(r.ok ? 0 : 1);
      })
      .catch(fail);
    return;
  }
  // S-71: the app runs one of these per open project and talks to it over stdin and stdout.
  if (cmd === "board-pipe") {
    runPipe(store);
    return;
  }
  if (cmd === "app") {
    openApp(store).catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
    return;
  }

  const b = new Board(store, "user");
  const need = (n: number, what: string) => {
    if (rest.length < n) throw new Error(`Usage: spill ${cmd} ${what}`);
  };
  const text = (from: number) => rest.slice(from).join(" ");

  switch (cmd) {
    case "board":
      console.log(b.board().map((c) => summary(c, c.kind === "spec" ? b.versionLabel(c) : undefined)).join("\n") || "The board is empty.");
      break;
    case "show":
      need(1, "ID");
      console.log(full(b.get(rest[0])));
      break;
    case "approve":
      need(1, "S-n [note]");
      // S-29 v2: an alias of build.
      console.log(`Queued ${summary(b.build({ id: rest[0], note: text(1) || undefined }))}`);
      break;
    case "build":
      need(1, "S-n");
      console.log(`Queued ${summary(b.build({ id: rest[0] }))}`);
      break;
    case "reject":
      need(2, "S-n reason");
      console.log(`Rejected ${summary(b.setStatus({ id: rest[0], status: "rejected", note: text(1) }))}`);
      break;
    case "revert":
      need(1, "S-n [reason]");
      console.log(`Reverted ${summary(b.revert({ id: rest[0], reason: text(1) }))}`);
      break;
    case "answer": {
      need(2, "Q-n text");
      const q = b.get(rest[0]);
      // "A" or "A,C" picks options; anything else is a free answer.
      let letters: string[] | undefined = /^[A-Z](\s*,\s*[A-Z])*$/.test(text(1)) ? text(1).split(/\s*,\s*/) : undefined;
      if (letters && !letters.every((l) => new RegExp(`^\\s*-\\s*${l}\\.\\s`, "m").test(q.body))) letters = undefined;
      const d = letters ? b.answer({ id: q.id, picks: letters }) : b.answer({ id: q.id, text: text(1) });
      console.log(d.kind === "question" ? `Sent your answer to ${q.id}; the agent will act on it` : `Answered ${q.id} as ${summary(d)}`);
      break;
    }
    case "comment":
      need(2, "ID text");
      console.log(`Commented on ${b.comment({ id: rest[0], text: text(1) }).id}`);
      break;
    case "ask":
      need(1, '"title" [body]');
      console.log(`Created ${summary(b.ask({ title: rest[0], body: text(1) }))}`);
      break;
    case "message": {
      // S-8: `--file path` (repeatable) attaches files.
      const files: string[] = [];
      const words: string[] = [];
      for (let i = 0; i < rest.length; i++) rest[i] === "--file" && rest[i + 1] ? files.push(rest[++i]) : words.push(rest[i]);
      if (!words.length && !files.length) need(1, "text [--file path]");
      for (const f of files) if (!existsSync(f)) throw new Error(`No such file: ${f}`);
      b.message(words.join(" "), files.map((f) => store.saveAttachment(f, new Uint8Array(readFileSync(f)))));
      console.log("Sent to the agent");
      break;
    }
    case "focus":
      console.log(focusLine(b.focus()));
      break;
    case "log": {
      const n = Number(rest[0] ?? 20);
      console.log(store.events().slice(-n).map(event).join("\n") || "No events yet.");
      break;
    }
    // S-54 req 8: the diagnostic log, newest last.
    case "logs": {
      const errors = rest.includes("--errors");
      const n = Number(rest.find((r) => /^\d+$/.test(r)) ?? 50);
      const lines = readLog(store, { limit: n, level: errors ? "error" : undefined }).map(formatLog);
      console.log(lines.join("\n") || `The log is empty (${logFile(store)}).`);
      break;
    }
    default:
      throw new Error(`Unknown command ${cmd}\n\n${USAGE}`);
  }
}

try {
  main(process.argv.slice(2));
} catch (e) {
  console.error(plainError(e as Error));
  process.exit(1);
}

#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Board } from "./board";
import { toolHelp, toolList } from "./call";
import { formatLog, logFile, readLog } from "./log";
import { callTool, connectText, setupFiles, setupNext, setupRoot } from "./setup";
import { runPipe } from "./pipe";
import { Runner } from "./run";
import { type Agent, Agents, projectDefault, setProjectDefault } from "./agents";
import { COMPILED } from "./self";
import { VERSION, checkUpdate, installUpdate } from "./update";
import { Store, findSpillDir } from "./store";
import { event, focusLine, full, summary } from "./tools";

const USAGE = `spill: the spec board, from the terminal

  spill setup                     give this project a board and open it
  spill call TOOL [--flag value]  run a Spill tool as the agent (@file or - for JSON arguments)
  spill --version                 the installed version
  spill update [--check]          install the latest version from GitHub Releases (or only say if there is one)
  spill help [TOOL]               this list; with TOOL, the Spill tools' flags (\`spill help tools\` lists them)
  spill board                     list every card
  spill show ID                   one card in full
  spill build S-n                 approve a spec and queue it for Claude to build
  spill approve S-n [note]        same as build
  spill reject S-n reason         reject a spec
  spill revert S-n [reason]       take a queued, active or done spec back to discussing
  spill answer Q-n text           answer a question (records a D-n)
  spill comment ID text           comment on a card
  spill ask "title" [body]        add a question for Claude
  spill log [n]                   last n events (default 20)
  spill logs [--errors] [n]       the diagnostic log: what failed and why (default last 50)
  spill focus                     what Claude is discussing now and next
  spill message text [--file p]   message Claude, not about any card, optionally with files
  spill app                       open the board in a Spill window (adds a window if Spill is open)
  spill run                       run this board's agent without the app: it gets each action you take
  spill agent [list]              the connected agents, their state and the default
  spill agent add NAME [--stdin | --session] -- COMMAND...   connect an agent: the prompt goes last, on stdin,
                                  or (--session) it stays open and takes stream-json messages
  spill agent test NAME           run it once and report whether it is available
  spill agent remove NAME         disconnect it (its cards stay)
  spill agent default NAME [--project]   the default agent, app-wide or for this project (none clears it)
  spill agent connect [PATH] [--name NAME]   join this session to the board at PATH (default here) and print how to work it`;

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
      const a = await agents.test(name);
      if (a.state !== "available") throw new Error(`${name} is not available: ${a.error}`);
      return console.log(`${name} is available`);
    }
    case "default": {
      const proj = args.includes("--project");
      if (!name || name.startsWith("--")) {
        const p = proj || existsSync(join(process.cwd(), ".spill")) ? projectDefault(project()) : undefined;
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
      const nameAt = args.indexOf("--name");
      const given = nameAt > 0 ? args[nameAt + 1] : undefined;
      const pathArg = args.slice(1).find((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--name");
      const dir = (pathArg ?? process.cwd()).replace(/^~(?=$|\/)/, homedir());
      const store = new Store(findSpillDir(dir));
      const root = dirname(store.dir);
      const who = given ?? (process.env.CLAUDECODE ? "claude-code" : process.env.CODEX_SANDBOX || process.env.CODEX_HOME ? "codex" : process.env.OPENCODE ? "opencode" : "agent");
      agents.join(who, root);
      store.log({ actor: "claude", action: "connect", card: "-", detail: `${who} connected` });
      return console.log(await connectText(store, who));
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
      throw new Error("Usage: spill agent [list|add|remove|test|default] ...");
  }
}

// S-62: everything "setup spill" needs, in one command the agent runs.
async function setup(open: boolean): Promise<void> {
  const root = setupRoot(process.cwd());
  const did = setupFiles(root);
  const store = new Store(join(root, ".spill"));
  console.log(`Spill is set up in ${root}\n${did.join("\n") || "Every file was already there; nothing changed"}`);
  if (open) await openApp(store, true).catch((e) => console.log(`The app did not open: ${e.message}`));
  console.log(`\n${setupNext(new Board(store, "claude").blank())}`);
}

function main(argv: string[]): void {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    // S-70 req 3: `spill help tools` lists the agent's tools; `spill help TOOL` gives one tool's flags.
    const t = cmd === "help" ? rest[0] : undefined;
    console.log(!t ? USAGE : t === "tools" ? toolList() : toolHelp(t));
    return;
  }
  const fail = (e: Error) => {
    console.error(e.message);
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
  if (cmd === "setup") return void setup(!rest.includes("--no-open")).catch(fail);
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
  if (cmd === "call") {
    if (rest[0] && (rest[1] === "--help" || rest[1] === "-h")) return void console.log(toolHelp(rest[0]));
    // S-73: a call from a session Spill does not run marks the board's joined session as seen.
    if (!process.env.SPILL_AGENT)
      try {
        new Agents().touch(dirname(store.dir));
      } catch {}
    callTool(store, rest[0], rest.slice(1))
      .then((r) => (r.ok ? console.log(r.text) : fail(new Error(r.text))))
      // A pipe left open by the caller must not keep the process alive.
      .then(() => process.exit(0), fail);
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
      console.log(d.kind === "question" ? `Sent your answer to ${q.id}; Claude will act on it` : `Answered ${q.id} as ${summary(d)}`);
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
      console.log("Sent to Claude");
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
  console.error((e as Error).message);
  process.exit(1);
}

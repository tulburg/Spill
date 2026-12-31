// S-62: `spill setup` gives a project its board, so "setup spill" is the only message the user sends:
// it writes the board files and opens the app. S-70: in a project set up earlier it brings the
// instructions up to date.
import { ACCENTS, Agents, REAL_NAME, agentFromEnv } from "./agents";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Board } from "./board";
import { CODE_EXAMPLE, INBOX_SCRIPT, SCRIPT_FILE, howToRun, findTool, shortList } from "./code";
import { RULES, rulesState } from "./rules";
import { Store } from "./store";
import { inboxLine } from "./wake";
import { COMPILED } from "./self";

// S-72: the templates are bundled into spill, so setup works from the installed binary.
import TEMPLATE_CONFIG from "../.spill/config.json";

// The folder to set up: the one above with a board already, else this one.
export function setupRoot(cwd: string): string {
  for (let d = resolve(cwd); ; d = dirname(d)) {
    if (existsSync(join(d, ".spill", "config.json"))) return d;
    if (dirname(d) === d) break;
  }
  if (resolve(cwd) === homedir()) throw new Error("Run spill setup in the project's folder, not in your home folder");
  return resolve(cwd);
}

const HOW = "You reach the board with the `spill` command: `spill code` runs a script of its functions, and `spill help` lists them.";

// S-70 req 17: the lines earlier setups wrote about how to reach the board, as they should read now.
export function updatePointer(text: string): string {
  return text
    .replace(/^- If the Spill MCP server is not connected, use the file fallback[\s\S]*?(?:say so once\.|(?=\n- |\n\n|$(?![\s\S])))/m, "- Reach the board with the `spill` command (`spill code` runs a script of its functions; `spill help` lists them).\n  If it fails, say so; never edit the files in `.spill/` by hand.")
    .replace(/\(`spill call TOOL --flag value`[,;]\s+`spill\s+help\s+tools`\s+lists\s+the\s+tools[^)]*\)/g, "(`spill code` runs a script of its functions; `spill help` lists them)")
    .replace("You reach the board with the `spill` command: `spill help` lists its tools, `spill help TOOL` says what one takes.", HOW)
    .replace(/\bspill_[a-z_]+\b/g, (old) => {
      const f = findTool(old);
      return f ? `spill.${f.name}` : old;
    });
}

// Req 1: writes what is missing; what the user wrote keeps its content. Returns a line per change.
export function setupFiles(root: string, home = homedir()): string[] {
  const did: string[] = [];
  // A file is copied to ~/.spill/backups before setup changes it, once per run.
  const backups = join(home, ".spill", "backups", `${new Date().toISOString().replace(/[:.]/g, "-")}-${basename(root)}`);
  const replace = (path: string, text: string) => {
    mkdirSync(backups, { recursive: true });
    copyFileSync(path, join(backups, basename(path)));
    writeFileSync(path, text);
  };
  const dir = join(root, ".spill");
  mkdirSync(join(dir, "cards"), { recursive: true });
  const config = join(dir, "config.json");
  if (!existsSync(config)) {
    const c = structuredClone(TEMPLATE_CONFIG) as Record<string, unknown>;
    writeFileSync(config, `${JSON.stringify({ ...c, project: basename(root), sections: [] }, null, 2)}\n`);
    did.push("Created .spill/config.json");
  }
  const rules = join(dir, "SPILL.md");
  const state = rulesState(dir);
  if (state === "missing") {
    writeFileSync(rules, RULES);
    did.push("Created .spill/SPILL.md");
  } else if (state === "old") {
    replace(rules, RULES);
    did.push(`Updated .spill/SPILL.md to this version of Spill (the old one is in ${backups})`);
  } else if (state === "edited") did.push("Kept .spill/SPILL.md as it is, because it was edited. If it still says `spill call`, delete it and run spill setup again for the current one");

  // S-70 req 6: agents use the spill command, so a spill server entry an earlier setup wrote goes.
  // Other entries, and a .mcp.json that is not valid JSON, are left alone.
  const mcp = join(root, ".mcp.json");
  if (existsSync(mcp)) {
    try {
      const m = JSON.parse(readFileSync(mcp, "utf8"));
      const e = m?.mcpServers?.spill;
      if (e && Array.isArray(e.args) && e.args.includes("mcp")) {
        delete m.mcpServers.spill;
        replace(mcp, `${JSON.stringify(m, null, 2)}\n`);
        did.push("Removed the old spill entry from .mcp.json (agents use the spill command now)");
      }
    } catch {}
  }

  const files = ["CLAUDE.md", "AGENTS.md"].filter((f) => existsSync(join(root, f)));
  for (const f of files) {
    const text = readFileSync(join(root, f), "utf8");
    // Only a file that is about Spill: other text may use the same words for something else.
    const now = text.includes(".spill/") ? updatePointer(text) : text;
    if (now === text) continue;
    replace(join(root, f), now);
    did.push(`Corrected how ${f} says to reach the board (the old one is in ${backups})`);
  }
  if (!files.some((f) => readFileSync(join(root, f), "utf8").includes(".spill/SPILL.md"))) {
    const f = files[0] ?? "CLAUDE.md";
    const text = files.length ? readFileSync(join(root, f), "utf8") : "";
    const gap = !text ? "" : text.endsWith("\n") ? "\n" : "\n\n";
    writeFileSync(join(root, f), `${text}${gap}## Specs live in Spill\n\nEvery spec, question and decision for this project is on its Spill board. Read [\`.spill/SPILL.md\`](.spill/SPILL.md) at the start of every session and follow it. ${HOW}\n`);
    did.push(`${text ? "Added the Spill section to" : "Created"} ${f}`);
  }
  return did;
}

// Req 3: what the agent does next.
export function setupNext(blank: boolean, env: Record<string, string | undefined> = process.env): string {
  return [
    "Next, for you, the agent:",
    "1. Read .spill/SPILL.md now; it is how you work on this board.",
    "2. You reach the board with the spill command, from this folder: `spill code` runs a script that calls its functions (`spill help` lists them). Read your inbox now:",
    CODE_EXAMPLE,
    `3. ${inboxLine(env)} If you are an agent, connect first: \`spill agent connect --name NAME\`, with ${REAL_NAME}.`,
    `4. ${blank ? "Tell the user the board is open: they describe the project in Spill's chat box, and you draft nothing until that first message arrives." : "Tell the user the board is open."} Never ask the user to start a new session, restart or send another message here: everything else happens on the board.`,
  ].join("\n");
}

// S-73 (D-88): the one line the user pastes into any agent to connect it to this board. It names
// `spill` when spill is on the PATH, else the app's own copy, so it works with nothing installed.
export function spillOnPath(): string | null {
  return ["/usr/local/bin/spill", join(homedir(), ".local", "bin", "spill"), "/opt/homebrew/bin/spill", join(homedir(), ".bun", "bin", "spill")].find((p) => existsSync(p)) ?? null;
}
export function spillCommand(): string {
  if (spillOnPath() || !COMPILED) return "spill";
  return process.execPath;
}
export const shq = (p: string) => (/^[\w./~-]+$/.test(p) ? p : `'${p.replace(/'/g, "'\\''")}'`);
export function connectLine(root: string): string {
  const home = homedir();
  const path = root === home || root.startsWith(`${home}/`) ? `~${root.slice(home.length)}` : root;
  return `Connect to my Spill board: run \`${shq(spillCommand())} agent connect ${shq(path)} --name NAME\`, with your real name as NAME (the agent or model you are, never a made-up one), and follow what it prints.`;
}

// S-73 req 3, S-70 req 15: what an agent gets in one step when it connects, in at most CONNECT_LIMIT
// characters, because small models and agents cut long command output short: what to do, the user's
// messages (the first message, on a new board), the open cards, the main rules and the functions. The
// inbox is left unread, so the agent's own spill.inbox() still shows what is new.
export const CONNECT_LIMIT = 6000;

// S-70 reqs 25, 26 (D-101): a script only reaches the board, so the agent's tool need not ask about it.
// The agent checks that itself; Spill never writes an agent's settings.
export function allowances(kind: string | undefined, spill: string): string {
  const code = `${spill} code`;
  const rule: Record<string, string> = {
    claude: `in .claude/settings.local.json, permissions.allow: "Bash(${code}:*)" and "Edit(/${SCRIPT_FILE})"`,
    codex: `in ~/.codex/rules/default.rules: prefix_rule(pattern=["${spill}", "code"], decision="allow")`,
    opencode: `in opencode.jsonc, permissions: { "action": "shell", "resource": "${code} *", "effect": "allow" }`,
  };
  return [
    `Check that your tool lets you run \`${code}\` and write ${SCRIPT_FILE} without asking the user each time. That is safe to allow: a Spill script reaches only this board, never files, the network or other programs.`,
    `   If it asks, add this rule and nothing wider, the way your tool lets you: ${rule[kind ?? ""] ?? `allow commands that start with \`${code}\`, and writing ${SCRIPT_FILE}`}.`,
    "   If you can't add it, run your first script and tell the user to pick \"always allow\" when your tool asks. If the user or your tool says no, leave it at that and never work around it.",
  ].join("\n");
}

// S-75 req 8: the ways this session can be woken, the best fit first, each with the command that picks it.
export function wakeChoices(name: string, spill: string, board: string): string {
  const wake = new Agents().names(board)[name]?.wake;
  const pick = `${spill} agent wake ${shq(name)}`;
  const how = { session: "through your Claude session", command: "with your wake command", start: "by starting you", listener: "through your listener", none: "" };
  if (wake && wake.kind !== "none") return `Spill wakes you ${how[wake.kind]} when the user acts. To change that: ${pick}.`;
  return ["Choose how Spill wakes you when the user acts, by running the first of these that fits you. You are connected once you answer the test message it sends:", ...wakePicks(name, spill)].join("\n");
}
export function wakePicks(name: string, spill: string): string[] {
  const pick = `${spill} agent wake ${shq(name)}`;
  return [
    ...(process.env.CLAUDE_CODE_HOST_SESSION_ID ? [`   ${pick} --session   (you are a Claude desktop session: Spill sends you a message)`] : []),
    `   ${pick} --command COMMAND   (your app takes messages from outside: COMMAND gets it in $SPILL_MESSAGE and exits 0 once it has it)`,
    `   ${pick} --start COMMAND   (one command runs you with a prompt as its last argument: Spill starts you with each piece of work)`,
    `   ${pick} --listen   (none of those: you keep ${spill} wait running in the background)`,
    `   ${pick} --none   (you can't be woken: you see the board when you look)`,
  ];
}

// S-74: the agent picks its own color, from the ones no other agent has.
function yourColor(name: string, spill: string): string[] {
  const names = new Agents().names();
  const mine = names[name]?.accent;
  if (!mine) return [];
  const free = Object.keys(ACCENTS).filter((a) => !Object.values(names).some((x) => x.accent === a));
  return [`Your color on the board is ${mine}. To change it: ${spill} agent connect --as ${shq(name)} --accent COLOR${free.length ? `, COLOR one of ${free.join(", ")}` : ""}.`];
}

export function connectText(store: Store, name: string): string {
  const root = dirname(store.dir);
  const spill = shq(spillCommand());
  // S-74 req 9: its commands carry its name, so two agents on one board stay apart.
  const code = `${spill} code --as ${shq(name)}`;
  const messages = store.events().filter((e) => e.card === "-" && e.action === "message" && e.actor === "user");
  const cards = new Board(store, "claude").board();
  const empty = !cards.some((c) => c.kind !== "section");
  const head = [
    `Connected as ${name} to the Spill board of ${store.config().project || basename(root)}.`,
    "",
    "Do this now:",
    `1. Work from the project folder: cd ${shq(root)}`,
    `2. ${allowances(new Agents().names(root)[name]?.kind ?? agentFromEnv()?.kind, spill)}`,
    `3. Read ${join(store.dir, "SPILL.md")}. It is how you work here; this reply is only the start of it.`,
    `4. ${wakeChoices(name, spill, root)}`,
    empty && messages.length
      ? "5. The board has no cards yet: build it from the user's first message below (sections, draft specs, questions for what it leaves open), then answer with spill.reply."
      : empty
        ? "5. The board is blank: the user has not written the first message yet. Tell them to describe the project in Spill's chat box, and draft nothing until it arrives."
        : "5. Read your inbox and act on what is new.",
    "",
    `You work the board with scripts, always with --as ${shq(name)} so your work carries your name${spill === "spill" ? "" : `. spill is not on the PATH, so write ${spill} wherever you see spill`}:`,
    howToRun(INBOX_SCRIPT, code),
    "Always that file and that command, so your tool has one thing to allow. The file is removed once it has run; after a failure it stays.",
    ...yourColor(name, spill),
    "",
  ];
  const tail = [
    "Rules:",
    "- Build only a spec that is queued (the user pressed Build), one at a time: set it active, record progress, checks and files, then set it done.",
    "- Never leave a spec active when you are not building it. Only the user builds, rejects or reverts.",
    "- Ask on the board (spill.ask), not only in chat. Any overlap with an existing spec, or the same topic, makes a change an update to that spec, done or not.",
    "- Everything happens on the board: never ask the user to come back to this chat.",
    "",
    `Functions, each called as spill.NAME (? is optional, {} is one object; ${spill} help NAME explains one):`,
    shortList(),
  ];
  let room = CONNECT_LIMIT - [...head, ...tail].join("\n").length - 200;
  const said: string[] = [];
  if (messages.length) {
    const texts = (empty ? messages : messages.slice(-3)).map((e) => `${e.at.slice(0, 16).replace("T", " ")}  ${e.detail ?? ""}`).join("\n");
    // The cards need some of the room too.
    const most = Math.floor(room * (empty ? 1 : 0.5));
    const cutNote = `\n[cut: read all of it with spill.inbox(), or in ${join(store.dir, "events.jsonl")}]`;
    said.push(empty ? "The user's first message:" : "The user's latest messages:", texts.length > most ? texts.slice(0, Math.max(0, most - cutNote.length)) + cutNote : texts, "");
    room -= said.join("\n").length;
  }
  const open = cards.filter((c) => c.kind !== "section" && !["done", "answered", "dropped", "rejected", "replaced"].includes(c.status) && c.kind !== "decision");
  const order = ["active", "queued", "open", "discussing", "approved", "draft"];
  open.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
  const lines: string[] = [];
  for (const c of open) {
    const line = `${c.id} ${c.status}  ${c.title}`;
    if ((room -= line.length + 1) < 0) break;
    lines.push(line);
  }
  if (lines.length < open.length) lines.push(`and ${open.length - lines.length} more: spill.board()`);
  return [...head, ...said, ...(open.length ? ["Open cards:", ...lines, ""] : []), ...tail].join("\n");
}

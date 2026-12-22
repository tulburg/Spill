// S-62: `spill setup` gives a project its board, so "setup spill" is the only message the user sends:
// it writes the board files and opens the app. S-70: `spill call`
// is how every agent runs the Spill tools.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { findTool, printable, readArgs, runTool, toolList } from "./call";
import { Store } from "./store";
import { inboxLine } from "./wake";
import { COMPILED } from "./self";

// S-72: the templates are bundled into spill, so setup works from the installed binary.
import TEMPLATE_RULES from "../.spill/SPILL.md" with { type: "text" };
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

// Req 1: writes only what is missing; what exists keeps its content. Returns a line per change.
export function setupFiles(root: string): string[] {
  const did: string[] = [];
  const dir = join(root, ".spill");
  mkdirSync(join(dir, "cards"), { recursive: true });
  const config = join(dir, "config.json");
  if (!existsSync(config)) {
    const c = structuredClone(TEMPLATE_CONFIG) as Record<string, unknown>;
    writeFileSync(config, `${JSON.stringify({ ...c, project: basename(root), sections: [] }, null, 2)}\n`);
    did.push("Created .spill/config.json");
  }
  const rules = join(dir, "SPILL.md");
  if (!existsSync(rules)) {
    writeFileSync(rules, TEMPLATE_RULES);
    did.push("Created .spill/SPILL.md");
  }

  // S-70 req 6: agents use the spill command, so a spill server entry an earlier setup wrote goes.
  // Other entries, and a .mcp.json that is not valid JSON, are left alone.
  const mcp = join(root, ".mcp.json");
  if (existsSync(mcp)) {
    try {
      const m = JSON.parse(readFileSync(mcp, "utf8"));
      const e = m?.mcpServers?.spill;
      if (e && Array.isArray(e.args) && e.args.includes("mcp")) {
        delete m.mcpServers.spill;
        writeFileSync(mcp, `${JSON.stringify(m, null, 2)}\n`);
        did.push("Removed the old spill entry from .mcp.json (agents use the spill command now)");
      }
    } catch {}
  }

  const agent = ["CLAUDE.md", "AGENTS.md"].find((f) => existsSync(join(root, f))) ?? "CLAUDE.md";
  const file = join(root, agent);
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (!text.includes(".spill/SPILL.md")) {
    const gap = !text ? "" : text.endsWith("\n") ? "\n" : "\n\n";
    writeFileSync(file, `${text}${gap}## Specs live in Spill\n\nEvery spec, question and decision for this project is on its Spill board. Read [\`.spill/SPILL.md\`](.spill/SPILL.md) at the start of every session and follow it. You reach the board with the \`spill\` command: \`spill help\` lists its tools, \`spill help TOOL\` says what one takes.\n`);
    did.push(`${text ? "Added the Spill section to" : "Created"} ${agent}`);
  }
  return did;
}

// Req 3: what the agent does next.
export function setupNext(blank: boolean, env: Record<string, string | undefined> = process.env): string {
  return [
    "Next, for you, the agent:",
    "1. Read .spill/SPILL.md now; it is how you work on this board.",
    "2. You reach the board with the spill command, from this folder: `spill call TOOL --flag value` (`spill help` lists the tools, `spill help TOOL` gives a tool's flags). Run `spill call spill_inbox` now.",
    `3. ${inboxLine(env)} To have Spill run an agent for this board instead, connect one with \`spill agent add\` (see SPILL.md).`,
    `4. ${blank ? "Tell the user the board is open: they describe the project in Spill's chat box, and you draft nothing until that first message arrives." : "Tell the user the board is open."} Never ask the user to start a new session, restart or send another message here: everything else happens on the board.`,
  ].join("\n");
}

// Req 4 (S-70): one tool call as the agent: flags, JSON on stdin, or JSON as the last argument.
export async function callTool(store: Store, name: string | undefined, argv: string[] = []): Promise<{ ok: boolean; text: string }> {
  if (!name) return { ok: true, text: toolList() };
  const tool = findTool(name);
  if (!tool) return { ok: false, text: `No tool ${name}. Run \`spill help\` for the list.` };
  let args: Record<string, unknown>;
  try {
    args = await readArgs(tool, argv);
  } catch (e) {
    return { ok: false, text: (e as Error).message };
  }
  const r = runTool(store, tool.name, args);
  return { ok: r.ok, text: printable(r) };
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
const shq = (p: string) => (/^[\w./~-]+$/.test(p) ? p : `'${p.replace(/'/g, "'\\''")}'`);
export function connectLine(root: string): string {
  const home = homedir();
  const path = root === home || root.startsWith(`${home}/`) ? `~${root.slice(home.length)}` : root;
  return `Connect to my Spill board: run \`${shq(spillCommand())} agent connect ${shq(path)}\` and follow what it prints.`;
}

// S-73 req 3: what an agent gets in one step when it connects: what to do, the user's messages (the
// first message, on a new board), the board, then how to work. The messages come first and the long
// instructions last, because agents cut long command output short; and the inbox is left unread, so
// the agent's own spill_inbox still shows what is new.
export async function connectText(store: Store, name: string): Promise<string> {
  const root = dirname(store.dir);
  const spill = shq(spillCommand());
  const rulesFile = join(store.dir, "SPILL.md");
  const rules = existsSync(rulesFile) ? readFileSync(rulesFile, "utf8") : TEMPLATE_RULES;
  const board = await callTool(store, "spill_board");
  const messages = store.events().filter((e) => e.card === "-" && e.action === "message");
  const empty = !store.all().some((c) => c.kind !== "section");
  return [
    `Connected as ${name} to the Spill board of ${store.config().project || basename(root)} (${root}).`,
    "",
    "What to do now:",
    `1. Work from the project folder: cd ${shq(root)}. Reach the board with \`${spill} call TOOL --flag value\` (\`${spill} help tools\` lists the tools${spill === "spill" ? "" : "; spill is not on the PATH, so use this full path"}).`,
    `2. Read the instructions: ${rulesFile} (also printed at the end of this reply). They are how you work here.`,
    empty && messages.length
      ? "3. The board has no cards yet: build it from the user's first message below (sections, draft specs, questions for what it leaves open), then reply with spill_reply. From then on work the board as the instructions say."
      : empty
        ? "3. The board is blank: the user has not written the first message yet. Tell them to describe the project in Spill's chat box, and draft nothing until it arrives."
        : "3. Call spill_inbox and act on what is new, as the instructions say.",
    "Never ask the user to come back to this chat: everything happens on the board.",
    "",
    ...(messages.length
      ? [`===== ${empty ? "The user's first message" : "The user's messages"} =====`, ...messages.slice(empty ? 0 : -5).map((e) => `${e.at.slice(0, 16).replace("T", " ")}  ${e.detail ?? ""}`), ""]
      : []),
    "===== The board (spill_board) =====",
    board.text,
    "",
    `===== ${rulesFile} =====`,
    rules.trim(),
  ].join("\n");
}

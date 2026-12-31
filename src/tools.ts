import { Board } from "./board";
import { Designs, type Artboard } from "./designs";
import { formatLog, readLog } from "./log";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { screenshot } from "./render";
import { type Card, type Focus, type SpillEvent, type Store, currentAgent } from "./store";
import { Agents } from "./agents";
import { shq, spillCommand, wakePicks } from "./setup";
import { inboxLine } from "./wake";
import { agentsLine } from "./run";
import { rulesNote } from "./rules";

// S-75: the joined agent reading its inbox, and how Spill wakes it.
const reader = (store: Store) => {
  const name = currentAgent();
  return name ? { name, wake: new Agents().names(dirname(store.dir))[name]?.wake } : undefined;
};

// S-49: ver is a spec's version label ("v3", "v3 new"), shown after its status.
export function summary(c: Card, ver?: string): string {
  return `${c.id.padEnd(6)} ${c.status.padEnd(10)} ${ver ? `${ver.padEnd(7)}` : ""}${c.title}${c.section ? `  [${c.section}]` : ""}`;
}

export function full(c: Card, ver?: string): string {
  const links = c.links.length ? c.links.map((l) => `${l.type} ${l.target}`).join(", ") : "none";
  return [
    `${c.id}${ver ? ` ${ver}` : ""} (${c.kind}, ${c.status}) ${c.title}`,
    `Section: ${c.section ?? "none"}`,
    `Links: ${links}`,
    "",
    c.body.trim(),
    "",
    "## Comments",
    c.comments.trim() || "(none)",
  ].join("\n");
}

// What reading a card gives a script. Comments are the thread's entries, oldest first.
export function brief(b: Board, c: Card): Record<string, unknown> {
  return { id: c.id, kind: c.kind, status: c.status, title: c.title, section: c.section ?? null, ...(c.kind === "spec" ? { version: b.versionLabel(c) } : {}), ...(c.agent ? { agent: c.agent } : {}), links: c.links };
}
export function commentList(text: string): { by: string; at: string; text: string }[] {
  const heads = [...text.matchAll(/^- (.{1,60}?) \((\d{4}-\d\d-\d\d)\): /gm)];
  return heads.map((m, i) => ({ by: m[1], at: m[2], text: text.slice(m.index + m[0].length, heads[i + 1]?.index ?? text.length).trim() }));
}

function minute(at: string): string {
  return at.slice(0, 16).replace("T", " ");
}

export function event(e: SpillEvent): string {
  // S-30: message lines name their thread by its first message's time.
  const thread = e.action === "message" ? (e.thread && e.thread !== e.at ? `  (in thread of ${minute(e.thread)})` : "  (new thread)") : "";
  return `${minute(e.at)}  ${e.actor.padEnd(6)} ${e.action.padEnd(10)} ${e.card}${e.detail ? `  ${e.detail}` : ""}${thread}`;
}

export function rejectionLine(b: Board): string | null {
  const r = b.rejections();
  return r.length ? `Rejections waiting: ${r.map((x) => x.card.id).join(", ")} (see spill.rejections)` : null;
}

export function focusLine(f: Focus | null): string {
  if (!f) return "Spotlight: none";
  const parts = [f.discussing.length ? `discussing ${f.discussing.join(", ")}` : "", f.next.length ? `next ${f.next.join(", ")}` : ""];
  return `Spotlight: ${parts.filter(Boolean).join("; ")}${f.note ? ` (${f.note})` : ""}`;
}

// S-61: specs that share the most words with a change, whatever their status (no meaning, just words).
const COMMON = new Set("that this with from when then than they them their there what which while where will would should could have been were each only into also more most some such your just like make made over very none every other after before about spec specs user card cards board claude shows show same does done".split(" "));
// Headings are left out: every spec has the same ones.
const words = (t: string) => new Set((t.replace(/^#+ .*$/gm, "").toLowerCase().match(/[a-z][a-z-]{3,}/g) ?? []).filter((w) => !COMMON.has(w)));
export function similarSpecs(b: Board, c: { title: string; body?: string }, limit = 3): Card[] {
  const mine = words(`${c.title} ${c.title} ${c.body ?? ""}`);
  if (!mine.size) return [];
  return b
    .board()
    .filter((x) => x.kind === "spec")
    .map((x) => {
      const theirs = words(`${x.title} ${x.title} ${x.body}`);
      const shared = [...mine].filter((w) => theirs.has(w)).length;
      return { x, shared, score: shared / Math.min(mine.size, theirs.size || 1) };
    })
    .filter((r) => r.shared >= 3 && r.score >= 0.25)
    .sort((p, q) => q.score - p.score)
    .slice(0, limit)
    .map((r) => r.x);
}

// S-61 v2 (the user's rule): overlap decides. Every place that states the rule uses these words.
export const OVERLAP_RULE = "If any part of a change overlaps an existing spec, or is on the same topic, it is an update to that spec, whatever its status.";
export const NO_REASON = "That the spec is done, that the change is large, that it was out of scope there, or that it needs another spec first, is no reason for a new one.";
const EXCUSE = /\b(too (large|big|long)|(it|that|this|spec|S-\d+)('s| is| was)( already)? (done|finished|shipped|built)|already (done|finished|shipped|built)|out of (its |the |their )?scope|out-of-scope|needs? (another|S-\d+) .{0,20}first)\b/i;

// The agent has something to confirm first: an expected answer, not a failure to log or explain.
export class ConfirmFirst extends Error {}

// Req 9: nothing is created until each of the closest specs is named with what sets the change apart.
function confirmNew(b: Board, a: { title: string; body?: string; checked?: unknown }): string {
  const near = similarSpecs(b, a);
  const how = near.length ? `checked: { ${near.map((s) => `"${s.id}": "why nothing overlaps"`).join(", ")} }` : 'checked: "none related"';
  const refuse = (why: string): never => {
    const purpose = (s: Card) => (s.body.match(/## Purpose\s+([\s\S]*?)(?=\n\n|\n## |$)/)?.[1] ?? s.body).replace(/\s+/g, " ").trim().slice(0, 240);
    const list = near.length ? `The closest specs:\n${near.map((s) => `${s.id} (${s.status}) ${s.title}\n   ${purpose(s)}`).join("\n")}\n` : "No spec on the board is close to it.\n";
    throw new ConfirmFirst(`Nothing was created. ${why}\n${list}${OVERLAP_RULE} ${NO_REASON}\n${near.length ? "Read them. If it overlaps one, update that spec and set it to draft. If it overlaps none, " : "If you agree, "}call draftSpec again with ${how}`);
  };
  if (!a.checked || (typeof a.checked === "string" && !a.checked.trim())) refuse("First confirm that this is not an update to an existing spec.");
  if (typeof a.checked === "string") {
    if (near.length) refuse(`"${a.checked.trim().slice(0, 80)}" does not answer for each of the closest specs.`);
    return a.checked.trim();
  }
  const why = Object.entries(a.checked as Record<string, unknown>).map(([id, r]) => [id, typeof r === "string" ? r.trim() : ""] as const);
  if (!why.length) refuse("checked names no spec.");
  for (const [id, r] of why) {
    if (b.get(id).kind !== "spec") refuse(`${id} is not a spec.`);
    if (!r) refuse(`checked gives no reason for ${id}.`);
    if (EXCUSE.test(r)) refuse(`"${r.slice(0, 80)}" is no reason for a new spec next to ${id}: say what topic sets them apart.`);
  }
  const missed = near.filter((s) => !why.some(([id]) => id === s.id));
  if (missed.length) refuse(`checked does not mention ${missed.map((s) => s.id).join(", ")}.`);
  return why.map(([id, r]) => `${id}: ${r}`).join("\n");
}

const str = { type: "string" };
const strList = { type: "array", items: { type: "string" } };

export type Schema = { type?: string | string[]; items?: Schema; description?: string; enum?: string[]; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: Schema };

// S-70 (D-92): one function an agent's script calls as spill.NAME. It returns `data`; the first line
// of `text` says what it changed, and the lines after it (or `note`) are advice for the agent.
export interface Out {
  text: string;
  data: unknown;
  note?: string;
}
const out = (text: string, data: unknown, note?: string): Out => ({ text, data, note });

export interface Tool {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  // Arguments that can also be given in order: spill.comment("S-3", "text").
  pos?: string[];
  returns: string;
  // A script line that runs as it is; test/code.test.ts runs every one.
  example: string;
  // Reads only: it is not listed among what a script changed.
  reads?: boolean;
  run: (b: Board, a: any) => Out;
}

// S-48 v2 req 7: the reply to a progress report.
function progressReply(id: string, items: { text: string; done: boolean }[]): string {
  const done = items.filter((x) => x.done).length;
  const next = items.findIndex((x) => !x.done);
  let out = `${id}: ${done} of ${items.length} steps (${Math.round((done / items.length) * 100)}%).`;
  out += next >= 0 ? ` Next: step ${next + 1}, ${items[next].text}. Report it with done: [${next + 1}] as soon as it is finished.` : " Every step is done.";
  if (items.length < 20) out += ` Only ${items.length} steps: break the build into smaller steps (one edit, one test run, one check each; aim for about 1% of the build each, 30 to 100 steps) and send the full list again, so the user sees the bar move as you work.`;
  return out;
}

const PROGRESS_NUDGE = (id: string) => `\nProgress: you have reported no step on ${id} since your last comment. Report the steps you finished with spill.progress (done: [step numbers]); comments do not move the progress bar.`;

const made = (b: Board, verb: string, c: Card, note = "") => out(`${verb} ${summary(c)}${note}`, brief(b, c));

// The board in words: the connect reply shows it.
export function boardText(b: Board): string {
  return [rejectionLine(b), focusLine(b.focus()), "", b.board().map((c) => summary(c, c.kind === "spec" ? b.versionLabel(c) : undefined)).join("\n") || (b.blank() ? "Blank board: waiting for the user's first message. Ask the user to describe the project in Spill's chat box, and draft nothing until it arrives." : "No cards yet: build the board from the user's first message (in spill.inbox): sections, specs in draft, and questions for what it leaves open.")].filter((l) => l !== null).join("\n");
}

export const TOOLS: Tool[] = [
  {
    name: "board",
    returns: "Card[]",
    example: "for (const q of spill.board({ kind: \"question\", status: \"open\" })) print(q.id, q.title);",
    reads: true,
    description: "Every card on the board, or only those of a kind, status or section. A spec's version is \"v2\", or \"v3 new\" when a newer version waits for the user's Build.",
    inputSchema: { type: "object", properties: { kind: { type: "string", enum: ["section", "question", "spec", "decision"] }, status: str, section: str } },
    run: (b, a) => {
      const cards = b.board().filter((c) => (!a.kind || c.kind === a.kind) && (!a.status || c.status === a.status) && (!a.section || c.section === a.section));
      return out(boardText(b), cards.map((c) => brief(b, c)), [rejectionLine(b), b.board().length ? null : boardText(b).split("\n").at(-1)].filter(Boolean).join("\n"));
    },
  },
  {
    name: "get",
    pos: ["id"],
    returns: "FullCard",
    example: "const s = spill.get(\"S-2\"); print(s.status, s.body, s.comments.at(-1));",
    reads: true,
    description: "Read one card in full, with its links, comments and the files recorded for it. For a spec whose text changed since it was last built, changes lists them, so you can explain them.",
    inputSchema: { type: "object", properties: { id: str }, required: ["id"] },
    run: (b, a) => {
      const c = b.get(a.id);
      // S-35: the files Claude recorded building the spec.
      const files = b.files(c.id);
      const ver = c.kind === "spec" ? b.versionLabel(c) : undefined;
      const base = files.length ? `${full(c, ver)}\n\n## Files\n${files.map((f) => `${f.change.padEnd(8)} ${f.path}`).join("\n")}` : full(c, ver);
      // S-34: what changed since the approved version, so Claude can explain the update.
      const ch = b.changesSinceApproved(c);
      const data = { ...brief(b, c), body: c.body.trim(), comments: commentList(c.comments), files: files.map((f) => ({ path: f.path, change: f.change })) };
      if (!ch) return out(base, data);
      const n = (op: string) => ch.lines.filter((l) => l.op === op).length;
      const shown = ch.lines.filter((l) => l.text.trim()).slice(0, 20).map((l) => `${l.op === "add" ? "+" : l.op === "mod" ? "~" : "-"} ${l.text}`);
      return out(`${base}\n\n## Changes since the approved version (${minute(ch.at)}): +${n("add")} -${n("del")} ~${n("mod")} lines\n${shown.join("\n")}`, { ...data, changes: ch.lines.filter((l) => l.op !== "same" && l.text.trim()).map((l) => `${l.op === "add" ? "+" : l.op === "mod" ? "~" : "-"} ${l.text}`) });
    },
  },
  {
    name: "ask",
    returns: "Card",
    example: "spill.ask({ title: \"Which beach comes first?\", body: \"Only one fits in v1.\\n\\n- A. Ericeira (Recommended)\\n- B. Peniche\", blocks: [\"S-2\"] });",
    description:
      'Create a Q-n question for the user, optionally blocking specs. One question per card. Body: context in the first paragraph, then options as "- A. text" lines (the app turns them into answer buttons). If the answer picks no option, it is a redirect: record it if it is an answer of its own, drop the question if the user says it should not exist, or rewrite this same question if it was unclear. Never ask a new one for the same thing. For the design sign-off of a spec (the only way a spec with designs is approved) pass design: true, blocking exactly that spec, and list no options: the app builds them from the designs, one per variant ("Variant A: ...") or "Approve this design", then "Needs changes". A variant or "Approve this design" approves the spec and marks it chosen.',
    inputSchema: {
      type: "object",
      properties: {
        title: str,
        body: str,
        section: str,
        blocks: { ...strList, description: "Spec IDs this question blocks. Always set it when the question stops work on a spec, including an active one." },
        multi: { type: "boolean", description: "The user may pick several options (multi select). Default: pick one." },
        design: { type: "boolean", description: "The spec's design sign-off. Options are built from its designs (and rebuilt on spill.update and on reopen); a picked variant (or Approve this design) marks it chosen and enables the spec's Build. Never list options in the body." },
      },
      required: ["title"],
    },
    run: (b, a) => made(b, "Created", b.ask(a)),
  },
  {
    name: "section",
    pos: ["title", "body"],
    returns: "Card",
    example: "const sec = spill.section(\"Booking\", \"Lessons and slots.\"); print(sec.id);",
    description: "Create a section (SEC-n), a group on the canvas for a feature or area, such as \"Booking\" or \"Payments\". body is one line on what belongs in it. Make the sections first when you build a board from the first message, then pass each one's id as section on its specs and questions.",
    inputSchema: { type: "object", properties: { title: str, body: str }, required: ["title"] },
    run: (b, a) => made(b, "Created", b.section(a)),
  },
  {
    name: "draftSpec",
    returns: "Card",
    example: "spill.draftSpec({ title: \"Low tide alerts\", section: \"SEC-1\", checked: \"none related\", body: \"## Purpose\\nTell surfers.\\n\\n## Requirements\\n1. An alert one hour before low tide.\\n\\n## Out of scope\\n- SMS.\\n\\n## Acceptance checks\\n- The alert arrives.\" });",
    description: "Create an S-n spec in draft, for a topic no existing spec covers (S-61). " + OVERLAP_RULE + " " + NO_REASON + " Call it without checked first: it creates nothing and lists the closest specs, any status. Read them; if the change overlaps one, update that spec instead (several: the one whose topic it is, with a comment on the others). Otherwise call it again with checked, naming each listed spec and why nothing overlaps; it becomes the card's first comment. Body sections: Purpose, Requirements (numbered, testable), Out of scope, Acceptance checks. Keep each spec small enough to build and check as one piece; when one grows too large (at any point before done), ask the user to split it, and draft the parts with depends_on the original once they agree. Pass follows only when the user asks for a separate spec next to a done one.",
    inputSchema: {
      type: "object",
      properties: {
        title: str,
        body: str,
        section: str,
        checked: { type: ["object", "string"], additionalProperties: str, description: "Each of the closest specs with why nothing in the change overlaps it, { \"S-3\": \"why\" }, or \"none related\" when none is close" },
        depends_on: { ...strList, description: "Parent spec IDs: this spec is a part of them and is drawn under them. Not for order or prerequisites." },
        follows: { ...str, description: "A done spec this one branches from, only when the user asked for a separate spec" },
      },
      required: ["title"],
    },
    run: (b, a) => {
      const checked = confirmNew(b, a);
      const c = b.draftSpec(a);
      b.comment({ id: c.id, text: `Checked before drafting: ${checked}` });
      return made(b, "Created", c);
    },
  },
  {
    name: "update",
    pos: ["id"],
    returns: "Card",
    example: "const s = spill.get(\"S-2\"); spill.update(\"S-2\", { body: s.body + \"\\n4. It works offline.\" });",
    description: "Edit a card's title, body, or section. Body replaces the whole card text above the comments; on a design question the options are rebuilt from the designs, so leave them out. Changing what a queued, active or done spec requires needs the user's Build again: set it to draft in the same step and comment what changed.",
    inputSchema: { type: "object", properties: { id: str, title: str, body: str, section: str }, required: ["id"] },
    run: (b, a) => {
      const before = a.body !== undefined ? b.get(a.id) : undefined;
      const c = b.update(a);
      const hint =
        c.kind === "spec" && before && before.body !== c.body && ["approved", "queued", "active", "done"].includes(c.status)
          ? `\n${c.id} is ${c.status} and its text changed. If this changes what it requires, set it to draft now (spill.setStatus("${c.id}", "draft")) and comment what changed: the user must press Build again before you build the change.`
          : "";
      return made(b, "Updated", c, hint);
    },
  },
  {
    name: "setStatus",
    pos: ["id", "status", "note"],
    returns: "Card",
    example: "spill.setStatus(\"S-3\", \"active\", \"Starting on your Build.\");",
    description:
      "Move a card to a new status. Specs: draft, discussing, active (only a queued spec, or a done spec with an open update request; one at a time, before you write code), done (after recording checks), replaced (a done spec whose replacement the user confirmed with A on spill.proposeReplace's question, after you removed its code and recorded the removed files). Questions: open (to reopen a question), answered, dropped (also when a redirect says the question should not exist). Cannot set approved, queued or rejected; only the user can. Check the card's current status first. Never leave a spec active when you stop building it: set done, block it with a question, or set discussing in the same step.",
    inputSchema: { type: "object", properties: { id: str, status: str, note: { ...str, description: "Optional comment added with the change" } }, required: ["id", "status"] },
    run: (b, a) => {
      const c = b.setStatus(a);
      // S-48: the moment a build starts is when the progress steps are due.
      const todo = c.kind === "spec" && c.status === "active" ? `\nNext: record this build's progress steps with spill.progress before writing code: small steps (one edit, one test run, one check each; about 1% of the build each, 30 to 100 steps). Then report each step right after finishing it with done: [step number]. It drives the card's progress bar.` : "";
      return made(b, "Moved", c, todo);
    },
  },
  {
    name: "comment",
    pos: ["id", "text"],
    returns: "Card",
    example: "spill.comment(\"S-2\", \"Req 2 needs the **tide source** first.\");",
    description: 'Add a comment to a card\'s thread. On a spec this is its discussion (S-68): the user writes to you in the spec\'s discussion window, which reaches your inbox as a comment on that spec, and you answer there with spill.comment on the same spec. Those messages are chat, never a change request, even on a done spec: if one asks for a change to a done spec, say so and point the user to the sheet\'s update box. On an active spec, "Req 2 done" or "Reqs 1-3 done" moves its progress bar. Write in Markdown (headings, lists, checklists, code, links): the app shows it formatted.',
    inputSchema: { type: "object", properties: { id: str, text: str }, required: ["id", "text"] },
    run: (b, a) => {
      const c = b.comment(a);
      return out(`Commented on ${c.id}${b.actor === "claude" && b.progressStale(c.id) ? PROGRESS_NUDGE(c.id) : ""}`, brief(b, c));
    },
  },
  {
    name: "link",
    pos: ["from", "type", "to"],
    returns: "Card",
    example: "spill.link(\"Q-1\", \"blocks\", \"S-3\");",
    description: "Link two cards: blocks, answers, depends_on, or follows. The inverse link is added for blocks, answers and follows. A question that stops work on a spec must block it, even an active one. depends_on makes the spec a child of the target (drawn under it; the parent goes to done by itself when every child spec is done): use it only for parts of a bigger spec, never for order or prerequisites. follows marks a spec as branched from a done spec (drawn next to it).",
    inputSchema: { type: "object", properties: { from: str, type: { type: "string", enum: ["blocks", "answers", "depends_on", "follows"] }, to: str }, required: ["from", "type", "to"] },
    run: (b, a) => {
      b.link(a);
      return out(`Linked ${a.from} ${a.type} ${a.to}`, brief(b, b.get(a.from)));
    },
  },
  {
    name: "unlink",
    pos: ["from", "type", "to"],
    returns: "Card",
    example: "spill.unlink(\"Q-1\", \"blocks\", \"S-2\");",
    description: "Remove a link between two cards (and its inverse). Use it when reorganizing, e.g. moving a question or child spec from a spec being split to the part that now owns it: spill.unlink the old link, then spill.link the new one.",
    inputSchema: { type: "object", properties: { from: str, type: { type: "string", enum: ["blocks", "answers", "depends_on", "follows"] }, to: str }, required: ["from", "type", "to"] },
    run: (b, a) => {
      b.unlink(a);
      return out(`Unlinked ${a.from} ${a.type} ${a.to}`, brief(b, b.get(a.from)));
    },
  },
  {
    name: "record",
    returns: "Card",
    example: "spill.record({ title: \"Start with Ericeira\", question: \"Q-1\" });",
    description:
      "Record a D-n decision. When it answers a question, pass that Q-n; the question is closed as answered. A free answer to a question (a redirect) that gives an answer of its own is recorded here too; one that says the question is wrong or unclear is not a decision. Recording an answer to a design question marks no variant chosen and builds nothing: tell the user the spec's Build button is now enabled.",
    inputSchema: { type: "object", properties: { title: str, body: str, question: str, section: str }, required: ["title"] },
    run: (b, a) => {
      const d = b.record(a);
      // A recorded answer to a design question approves nothing; say what the user does next.
      const q = a.question ? b.get(a.question) : undefined;
      const spec = q?.design ? q.links.find((l) => l.type === "blocks")?.target : undefined;
      return out(`Recorded ${summary(d)}${spec ? `\n${q!.id} is answered, so ${spec}'s Build button is enabled for the user. This answer marks no variant chosen and builds nothing: tell the user to press Build when ready.` : ""}`, brief(b, d));
    },
  },
  {
    name: "files",
    pos: ["id", "files"],
    returns: "File[]",
    example: "spill.files(\"S-3\", [{ path: \"src/tide.ts\", change: \"new\" }]);",
    description:
      "Record the files you touched building a spec: path (relative to the project root) and change (new, changed, or removed). Record them as you build, before setting the spec done; the spec shows them as its Files list, and a replacement proposal names them. Recording a path again updates it; after removing a replaced spec's code, record those paths as removed.",
    inputSchema: {
      type: "object",
      properties: {
        id: str,
        files: { type: "array", items: { type: "object", properties: { path: str, change: { type: "string", enum: ["new", "changed", "removed"] } }, required: ["path", "change"] } },
      },
      required: ["id", "files"],
    },
    run: (b, a) => {
      const files = b.recordFiles(a).map((f) => ({ path: f.path, change: f.change }));
      return out(`${a.id} files: ${files.map((f) => `${f.change} ${f.path}`).join(", ")}`, files);
    },
  },
  {
    name: "proposeReplace",
    returns: "Card",
    example: "spill.proposeReplace({ id: \"S-1\", by: \"S-2\", reason: \"You asked to start this over.\" });",
    description:
      "Propose deleting and replacing a done spec (id) with another spec (by), when the user wants it gone and its code replaced. An update, however large, belongs on the spec itself. Creates a question naming both specs and the files from id's Files list, blocking by. Nothing is deleted until the user picks A. On A: remove id's implementation, record the removed files with spill.files, then spill.setStatus id replaced with a note on what was removed. On B: keep id and spill.link by follows id instead.",
    inputSchema: { type: "object", properties: { id: str, by: str, reason: { ...str, description: "One or two sentences on why the spec should go instead of being updated" } }, required: ["id", "by"] },
    run: (b, a) => made(b, "Created", b.proposeReplace(a)),
  },
  {
    name: "proposeDelete",
    pos: ["id", "reason"],
    returns: "Card",
    example: "spill.proposeDelete(\"S-4\", \"It duplicates S-2.\");",
    description:
      "Propose deleting an approved or rejected spec that should not exist: a duplicate, or a change drafted as a new spec that belongs on an existing one. (Drafts need no question: delete them with spill.delete.) Creates a question \"Delete <id>?\" (A. Delete it / B. Keep it) with your reason. Nothing is deleted until the user picks A; then the card, every link to it, its open questions that block nothing else, and a spec's designs and versions are removed. A spec queued since you asked is still deleted on A; one being built or done reopens the question with the reason. A done spec goes through spill.proposeReplace. Never use it to undo the user's rejection. On B, keep the card and do not propose it again unless something changes.",
    inputSchema: { type: "object", properties: { id: str, reason: { ...str, description: "One or two sentences on why the card should not exist" } }, required: ["id", "reason"] },
    run: (b, a) => made(b, "Created", b.proposeDelete(a)),
  },
  {
    name: "delete",
    pos: ["id", "reason"],
    returns: "null",
    example: "spill.delete(\"S-2\", \"Folded into S-3.\");",
    description:
      "Delete a draft right away, no question: a spec in draft or discussing (whatever its version or decisions) or an open or dropped question. Drafts are yours to rearrange, delete and organize freely. Removes the card, every link to it, its open questions that block nothing else, and a spec's designs and versions; decisions stay as the record. Approved and rejected specs need the user's say (spill.proposeDelete); queued and active specs are refused; done specs go through spill.proposeReplace.",
    inputSchema: { type: "object", properties: { id: str, reason: { ...str, description: "One sentence on why, for the user's record" } }, required: ["id", "reason"] },
    run: (b, a) => out(b.deleteDraft(a), null),
  },
  {
    name: "rejections",
    returns: "{ id, title, at, reason }[]",
    example: "for (const r of spill.rejections()) print(r.id, r.reason);",
    description:
      "The rejection queue: specs the user rejected that are still waiting on you, oldest first, with the full reason. A card leaves the queue when you revise it and move it to discussing, or when you pass resolve (its ID) and a note to leave it rejected for good.",
    inputSchema: { type: "object", properties: { resolve: { ...str, description: "Card ID to take off the queue, leaving it rejected" }, note: str } },
    run: (b, a) => {
      if (a.resolve) return out(`Resolved ${b.resolveRejection({ id: a.resolve, note: a.note }).id}; it stays rejected`, []);
      const r = b.rejections();
      return out(r.length ? r.map((x) => `${x.card.id} ${x.card.title}\n  rejected ${x.at.slice(0, 16).replace("T", " ")}: ${x.reason || "(no reason)"}`).join("\n") : "No rejections waiting.", r.map((x) => ({ id: x.card.id, title: x.card.title, at: x.at, reason: x.reason })));
    },
  },
  // S-76: several agents on one board.
  {
    name: "agents",
    returns: "string",
    example: "print(spill.agents());",
    reads: true,
    description:
      "The agents connected to Spill and what each is doing now (working, waiting, idle, failed). Information for you, the main agent: you can give one of them a spec (spill.assign) or a smaller task (spill.task).",
    inputSchema: { type: "object", properties: {} },
    run: (b) => out(agentsLine(b.store), agentsLine(b.store)),
  },
  {
    name: "assign",
    pos: ["id", "agent"],
    returns: "Card",
    example: "spill.assign(\"S-3\", \"helper\");",
    description:
      "Give a spec to another connected agent: it becomes that agent's work, Spill starts it, and only it can set the spec active. Use it when you lead and another agent should build a spec.",
    inputSchema: { type: "object", properties: { id: { ...str, description: "The spec (S-n)" }, agent: { ...str, description: "A connected agent's name (spill.agents lists them)" } }, required: ["id", "agent"] },
    run: (b, a) => {
      const c = b.assign(a);
      return out(`Assigned ${c.id} to ${c.agent}; Spill hands it to ${c.agent} now`, brief(b, c));
    },
  },
  {
    name: "task",
    pos: ["spec", "agent", "text"],
    returns: "Task",
    example: "spill.task(\"S-3\", \"helper\", \"Run the tests and report what fails.\");",
    description:
      "Launch another connected agent on a smaller task under a spec: fix or investigate one requirement, run a check. Spill starts that agent with the task; its result comes back to your inbox and shows on the spec.",
    inputSchema: {
      type: "object",
      properties: { spec: { ...str, description: "The spec (S-n) the task comes from" }, agent: { ...str, description: "A connected agent's name" }, text: { ...str, description: "What to do, in one or two sentences, with what to report back" } },
      required: ["spec", "agent", "text"],
    },
    run: (b, a) => {
      const t = b.task(a);
      return out(`Created ${t.id} for ${t.agent} under ${t.spec}; its result will reach your inbox`, t);
    },
  },
  {
    name: "taskDone",
    pos: ["id", "result"],
    returns: "Task",
    example: "spill.taskDone(\"T-1\", \"All 12 tests pass.\");",
    description: "Report the result of a task another agent gave you (T-n): what you found or did. Pass failed: true when you could not do it, with why.",
    inputSchema: { type: "object", properties: { id: { ...str, description: "The task (T-n)" }, result: str, failed: { type: "boolean" } }, required: ["id", "result"] },
    run: (b, a) => {
      const t = b.taskDone(a);
      return out(`${t.id} ${t.state}; ${t.from} gets the result`, t);
    },
  },
  {
    name: "focus",
    pos: ["discussing", "note"],
    returns: "Focus",
    example: "spill.focus([\"S-2\"], \"The tide source\", { next: [\"S-3\"] });",
    description:
      "Set the spotlight the user sees: the cards being discussed right now and the cards up next, in order. Update it whenever the conversation moves to another card. Pass clear: true to remove it.",
    inputSchema: {
      type: "object",
      properties: {
        discussing: { ...strList, description: "Card IDs being discussed now" },
        next: { ...strList, description: "Card IDs up next, in order" },
        note: { ...str, description: "One line on what is being discussed" },
        clear: { type: "boolean" },
      },
    },
    run: (b, a) => {
      for (const k of ["discussing", "next"]) for (const id of a[k] ?? []) if (!/^(SEC|[QSD])-?\d+$/i.test(id)) throw new Error(`focus ${k} takes card ids like "S-3"; words go in note. Got ${JSON.stringify(id)}`);
      // Empty lists mean nothing is in the spotlight.
      const none = (a.discussing || a.next) && !a.discussing?.length && !a.next?.length;
      const f = b.setFocus(none ? { clear: true } : a);
      return out(focusLine(f).replace("Spotlight: none", "Spotlight cleared"), f);
    },
  },
  {
    name: "checks",
    pos: ["id", "results"],
    returns: "Checks",
    example: "spill.checks(\"S-3\", [{ name: \"bun test passes\", pass: true }]);",
    description:
      "Record a spec's acceptance check results so its card shows them. Call with running: true when you start running the checks, then with results (one per check: name, pass, optional detail) when they finish.",
    inputSchema: {
      type: "object",
      properties: {
        id: str,
        running: { type: "boolean" },
        results: {
          type: "array",
          items: { type: "object", properties: { name: str, pass: { type: "boolean" }, detail: str }, required: ["name", "pass"] },
        },
      },
      required: ["id"],
    },
    run: (b, a) => {
      const r = b.checks(a);
      if (r.running) return out(`Checks running on ${a.id}`, r);
      const failed = r.results.filter((x) => !x.pass);
      return out(`${a.id}: ${r.results.length - failed.length} of ${r.results.length} checks pass${failed.length ? `; failing: ${failed.map((x) => x.name).join(", ")}` : ""}`, r);
    },
  },
  {
    name: "progress",
    pos: ["id", "steps"],
    returns: "{ done, total }",
    example: "spill.progress(\"S-5\", [\"Read the code\", \"Write the parser\"]); spill.progress(\"S-5\", { done: [1] });",
    description:
      "Report your progress through the spec you are building (active); it fills the left part of the card's progress bar as you work, so report often. Right after setting the spec active, before writing code, record the build as small steps (steps: [{text, done}]): one edit, one test run, one check each, about 1% of the build each, 30 to 100 steps for a typical build. Then, right after finishing each step, report it with done: [step number] (no need to resend the list). Send steps again to add, split or reword steps. Comments do not move the bar. Requirements met (\"Reqs 1-n done\") fill the right part. Each new build starts at 0. The steps also show in the spec's Activity tab: the planned list, then each report with the steps it finished checked off.",
    inputSchema: {
      type: "object",
      properties: { id: str, steps: { ...{ type: "array", items: { type: "object", properties: { text: str, done: { type: "boolean" } }, required: ["text"] } }, description: "The full list of steps; replaces the current one" }, done: { type: "array", items: { type: "integer" }, description: "Numbers (from 1) of the steps you just finished" } },
      required: ["id"],
    },
    run: (b, a) => {
      const { items } = b.progress(a);
      return out(progressReply(a.id, items), { done: items.filter((x) => x.done).length, total: items.length });
    },
  },
  {
    name: "reply",
    pos: ["text", "thread"],
    returns: "null",
    example: "spill.reply(\"Drafted 3 specs and 1 question.\");",
    description:
      "Answer a board-level message from the user (inbox lines with action \"message\"). Goes to the latest thread still waiting on you, or to thread (the time an inbox line gives, \"in thread of YYYY-MM-DD HH:MM\"). The reply shows in that thread's card by the app's message button; missed replies leave a badge there. Write in Markdown (headings, lists, checklists, code, links): the app shows it formatted.",
    inputSchema: { type: "object", properties: { text: str, thread: { ...str, description: "Thread to answer, by its first message's time; default the latest open thread" } }, required: ["text"] },
    run: (b, a) => (b.message(a.text, [], a.thread), out("Replied", null)),
  },
  {
    name: "inbox",
    returns: "Event[]",
    example: "for (const e of spill.inbox()) print(e.by, e.action, e.card, e.text);",
    reads: true,
    description:
      'What the user changed since your last inbox call: Build presses ("-> queued": start that spec), ready notes (actor "auto", action "ready": a spec was settled and its Build is enabled; not a go), rejections, reverts (status lines ending "(reverted)": stop work), answers, redirects (action "redirect": the user answered in their own words; record it, drop the question, or rewrite it, depending on what they said), comments (including "Fix failing check: <name>" requests), update requests on done specs (action "update_request": decide whether it fits the spec as written, needs a question, needs the spec updated and re-approved, or is too big), new questions, board-level messages (answer those with spill.reply; files the user attached are listed as "[attached: path, ...]", read them) (the first message on a board with no cards describes the project: build the board from it). Call at the start of every session and between steps.',
    inputSchema: { type: "object", properties: {} },
    run: (b) => {
      const events = b.inbox();
      const body = events.length ? events.map(event).join("\n") : "Nothing new from the user.";
      const r = rejectionLine(b);
      // S-75: the first line says whether Spill runs this agent.
      const title = (id: string) => (id !== "-" && b.store.has(id) ? b.store.get(id).title : undefined);
      const data = events.map((e) => ({ at: e.at, by: e.actor, action: e.action, card: e.card, title: title(e.card), text: e.detail ?? "", ...(e.action === "message" ? { thread: e.thread ?? e.at } : {}) }));
      const me = reader(b.store);
      const wakes = [inboxLine(process.env, me), ...(me && !me.wake && !process.env.SPILL_AGENT ? wakePicks(me.name, shq(spillCommand())) : [])].join("\n");
      return out([wakes, r, body].filter(Boolean).join("\n\n"), data, [wakes, r, rulesNote(b.store)].filter(Boolean).join("\n"));
    },
  },
  // S-44: design tools, named and shaped after OpenDraw's MCP tools.
  ...designTools(),
  {
    name: "logs",
    returns: "Log[]",
    example: "for (const l of spill.logs({ limit: 5, level: \"error\" })) print(l.at, l.what, l.message);",
    reads: true,
    description: "The project's diagnostic log (S-54): failed board requests, failed tool calls, errors in the board page, clicks on disabled buttons with the reason, and the board server's output in the app. Read it when the user reports something that did not work. Newest last.",
    inputSchema: { type: "object", properties: { limit: { type: "number", description: "Last n entries (default 50)" }, level: { type: "string", enum: ["error", "warn", "info"], description: "Only entries of this level" } } },
    run: (b, a) => {
      const log = readLog(b.store, { limit: a.limit ?? 50, level: a.level });
      return out(log.map(formatLog).join("\n") || "The log is empty.", log);
    },
  },
];

function boardLine(x: Artboard): string {
  return `${x.id.padEnd(6)} ${x.variant ? `${x.variant}  ` : ""}${x.width} x ${x.height}  ${x.status.padEnd(8)} ${x.title}`;
}

function designTools(): Tool[] {
  const spec = { type: "string", description: "The spec (S-n) the designs belong to" };
  const styleMap = { type: "object", additionalProperties: { type: ["string", "number", "null"] }, description: "CSS properties, camelCase or kebab-case. Bare numbers are px; null removes a property." };
  const d = (b: Board) => new Designs(b.store);
  return [
    {
      name: "design.list",
      pos: ["spec"],
      returns: "Artboard[]",
      example: "for (const a of spill.design.list(\"S-2\")) print(a.id, a.title, a.status);",
      reads: true,
      description: "A spec's artboards (or every spec's, without spec): id, size, status and title, grouped by variant when the spec has variants.",
      inputSchema: { type: "object", properties: { spec } },
      run: (b, a) => {
        const all = d(b).list(a.spec);
        const lines = all.flatMap((s) => {
          const head = `${s.spec}: ${s.artboards.length} artboard${s.artboards.length === 1 ? "" : "s"}`;
          const variants = [...new Set(s.artboards.map((x) => x.variant))].sort();
          if (variants.length === 1 && !variants[0]) return [head, ...s.artboards.map((x) => `  ${boardLine(x)}`)];
          return [head, ...variants.flatMap((v) => [`  ${v ? `Variant ${v}` : "No variant"}`, ...s.artboards.filter((x) => x.variant === v).map((x) => `    ${boardLine(x)}`)])];
        });
        return out(lines.join("\n") || (a.spec ? `${a.spec} has no designs yet.` : "No designs yet."), all.flatMap((s) => s.artboards.map((x) => ({ spec: s.spec, ...x }))));
      },
    },
    {
      name: "design.createArtboard",
      returns: "Artboard",
      example: "const ab = spill.design.createArtboard({ spec: \"S-2\", title: \"Today\", styles: { width: 390, height: 844, display: \"flex\" } }); print(ab.id);",
      description:
        "Creates an artboard (a top-level frame) for a spec's design and returns its id. styles must include width and height (e.g. 1440px, 390px); add a background and layout (display flex, flexDirection, padding, gap). Most specs have one design and need no variant: leave variant out. Pass variant (A, B, C) only when you offer the user several directions to choose from; the app then shows them side by side on the board.",
      inputSchema: { type: "object", properties: { spec, title: str, variant: str, styles: styleMap }, required: ["spec", "title", "styles"] },
      run: (b, a) => {
        const x = d(b).createArtboard(a);
        return out(`Created ${boardLine(x)}`, x);
      },
    },
    {
      name: "design.writeHtml",
      returns: "string[] (new node ids)",
      example: "spill.design.writeHtml({ spec: \"S-2\", target: \"ab-1\", mode: \"insert-children\", html: \"<div style=\\\"padding:16px\\\">Low tide 14:20</div>\" });",
      description:
        'Turns HTML with inline styles into design nodes. "insert-children" appends them inside target (an artboard or node id); "replace" removes target and puts them in its place. Every element gets a data-node id (ids in the HTML are replaced). Write one visual group per call (a header, a card, a row). Layout is flexbox with padding and gap. Returns the new top-level node ids.',
      inputSchema: {
        type: "object",
        properties: { spec, html: str, target: { ...str, description: "In insert-children mode the parent; in replace mode the node to replace" }, mode: { type: "string", enum: ["insert-children", "replace"] } },
        required: ["spec", "html", "target", "mode"],
      },
      run: (b, a) => {
        const ids = d(b).writeHtml(a);
        return out(`Wrote ${ids.join(", ")}`, ids);
      },
    },
    {
      name: "design.read",
      pos: ["spec", "node"],
      returns: "string (HTML)",
      example: "print(spill.design.read(\"S-2\", \"ab-1\"));",
      reads: true,
      description: "The HTML of an artboard or node, with its data-node ids, so you can edit part of it.",
      inputSchema: { type: "object", properties: { spec, node: { ...str, description: "Artboard or node id" } }, required: ["spec", "node"] },
      run: (b, a) => {
        const html = d(b).read(a);
        return out(html, html);
      },
    },
    {
      name: "design.updateStyles",
      pos: ["spec", "updates"],
      returns: "string[] (node ids)",
      example: "spill.design.updateStyles(\"S-2\", [{ nodeIds: [\"ab-1\"], styles: { background: \"#ffffff\" } }]);",
      description: "Changes inline styles on nodes without touching their children. Each update sets styles on every node in nodeIds; null removes a property. On an artboard, width and height also update the artboard's size.",
      inputSchema: {
        type: "object",
        properties: { spec, updates: { type: "array", items: { type: "object", properties: { nodeIds: strList, styles: styleMap }, required: ["nodeIds", "styles"] } } },
        required: ["spec", "updates"],
      },
      run: (b, a) => {
        const ids = d(b).updateStyles(a);
        return out(`Styled ${ids.join(", ")}`, ids);
      },
    },
    {
      name: "design.duplicate",
      pos: ["spec", "nodes"],
      returns: "string[] (new ids)",
      example: "spill.design.duplicate(\"S-2\", [{ id: \"ab-1\", title: \"Today, dark\" }]);",
      description:
        "Copies nodes with fresh ids. A node copy goes right after the original, or at the end of parentId. An artboard copy is a new artboard in the same variant; pass variant to start another direction from it (only when offering several directions), and title to name it. Returns the new ids in order.",
      inputSchema: {
        type: "object",
        properties: { spec, nodes: { type: "array", items: { type: "object", properties: { id: str, parentId: str, variant: str, title: str }, required: ["id"] } } },
        required: ["spec", "nodes"],
      },
      run: (b, a) => {
        const ids = d(b).duplicate(a);
        return out(`Duplicated as ${ids.join(", ")}`, ids);
      },
    },
    {
      name: "design.delete",
      pos: ["spec", "nodeIds"],
      returns: "string[] (deleted ids)",
      example: "spill.design.delete(\"S-2\", [\"ab-1\"]);",
      description: "Deletes nodes and everything inside them. An artboard id deletes the whole artboard.",
      inputSchema: { type: "object", properties: { spec, nodeIds: strList }, required: ["spec", "nodeIds"] },
      run: (b, a) => {
        const ids = d(b).delete(a);
        return out(`Deleted ${ids.join(", ")}`, ids);
      },
    },
    {
      name: "design.screenshot",
      pos: ["spec", "node", "scale"],
      returns: "string (PNG path)",
      example: "print(spill.design.screenshot(\"S-2\", \"ab-1\"));",
      reads: true,
      description: "Renders an artboard or node to PNG with WebKit, so you can check your work after meaningful changes, and returns the file's path: read that file to see it. scale 1 or 2 (default 1).",
      inputSchema: { type: "object", properties: { spec, node: str, scale: { type: "number" } }, required: ["spec", "node"] },
      run: (b, a) => {
        const file = join(mkdtempSync(join(tmpdir(), "spill-")), `${a.node}.png`);
        writeFileSync(file, screenshot(d(b), a));
        return out(`Image saved to ${file}`, file);
      },
    },
    // S-46: the user's review of a spec's designs.
    {
      name: "design.feedback",
      pos: ["spec"],
      returns: "{ chosen, pins, comments, open, resolved } | null",
      example: "const f = spill.design.feedback(\"S-2\"); print(f);",
      reads: true,
      description:
        "The user's review of a spec's designs: which variant (or the whole design) the design question chose, if answered; every open pin with its number, artboard, position (x, y in artboard px from the top left) and note; open comments; the replies on each; and a count of resolved notes (resolved ones are cleared from the user's view and not listed). Notes reach you only after the user sends the review, as one design_review line in spill.inbox; notes still being written are not listed. Work through the open notes: change the design for each, then reply with what changed and resolve it in the same spill.design.reply call. Leave a note open only when you need the user's answer; reply with the question.",
      inputSchema: { type: "object", properties: { spec }, required: ["spec"] },
      run: (b, a) => {
        const f = d(b).feedback(a.spec);
        if (!f.artboards.length) return out(`${a.spec} has no designs yet.`, null);
        const keys = f.keys.length ? f.keys : [""];
        const replies = (rs: { by: string; text: string }[], pad: string) => rs.map((r) => `${pad}${r.by === "claude" ? "You" : "User"}: ${r.text}`);
        const lines: string[] = [];
        for (const k of keys) {
          lines.push(`${k ? `Variant ${k}` : "Design"}: ${f.chosen && f.chosen.variant === k ? "chosen" : "waiting"}`);
          for (const p of f.pins.filter((x) => !x.resolved && (f.pinKey[x.n] ?? "") === k)) {
            const ab = f.artboards.find((x) => x.id === p.artboard);
            lines.push(`  Pin ${p.n} on ${p.artboard}${ab ? ` "${ab.title}"` : ""} at (${p.x}, ${p.y}): ${p.text}`, ...replies(p.replies, "    "));
          }
          for (const n of f.notes.filter((x) => !x.resolved && x.variant === k)) lines.push(`  Comment ${n.id}: ${n.text}`, ...replies(n.replies, "    "));
        }
        const done = f.pins.filter((x) => x.resolved).length + f.notes.filter((x) => x.resolved).length;
        const open = f.pins.length + f.notes.length - done;
        lines.push(`${open} open note${open === 1 ? "" : "s"}, ${done} resolved.`);
        const live = <T extends { resolved?: boolean }>(xs: T[]) => xs.filter((x) => !x.resolved);
        return out(lines.join("\n"), { chosen: f.chosen ?? null, pins: live(f.pins), comments: live(f.notes), open, resolved: done });
      },
    },
    {
      name: "design.reply",
      returns: "null",
      example: "spill.design.reply({ spec: \"S-2\", pin: 1, text: \"Made the time larger.\", resolve: true });",
      description: "Reply to a pin (pin: its number) or a comment (comment: c-n) on a spec's design. resolve: true marks it resolved once you changed the design for it, which clears it from the user's view; pass text with what changed in the same call. Only you resolve; the user cannot.",
      inputSchema: { type: "object", properties: { spec, pin: { type: "number" }, comment: str, text: str, resolve: { type: "boolean" } }, required: ["spec"] },
      run: (b, a) => out(d(b).reply(a), null),
    },
  ];
}

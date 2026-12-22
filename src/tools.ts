import { Board } from "./board";
import { Designs, type Artboard } from "./designs";
import { cut, formatLog, readLog, writeLog } from "./log";
import { screenshot } from "./render";
import type { Card, Focus, SpillEvent } from "./store";
import { inboxLine } from "./wake";
import { agentsLine } from "./run";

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
  return r.length ? `Rejections waiting: ${r.map((x) => x.card.id).join(", ")} (see spill_rejections)` : null;
}

export function focusLine(f: Focus | null): string {
  if (!f) return "Spotlight: none";
  const parts = [f.discussing.length ? `discussing ${f.discussing.join(", ")}` : "", f.next.length ? `next ${f.next.join(", ")}` : ""];
  return `Spotlight: ${parts.filter(Boolean).join("; ")}${f.note ? ` (${f.note})` : ""}`;
}

// S-61 req 3: specs that share the most words with a new draft (no meaning, just words).
const COMMON = new Set("that this with from when then than they them their there what which while where will would should could have been were each only into also more most some such your just like make made over very none every other after before about spec specs user card cards board claude shows show same does done".split(" "));
const words = (t: string) => new Set((t.toLowerCase().match(/[a-z][a-z-]{3,}/g) ?? []).filter((w) => !COMMON.has(w)));
export function similarSpecs(b: Board, c: Card, limit = 3): Card[] {
  const mine = words(`${c.title} ${c.title} ${c.body}`);
  if (!mine.size) return [];
  return b
    .board()
    .filter((x) => x.kind === "spec" && x.id !== c.id && x.status !== "rejected")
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

const str = { type: "string" };
const strList = { type: "array", items: { type: "string" } };

interface Tool {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  // A string is sent as text; content is sent as is (S-44: screenshots are images).
  run: (b: Board, a: any) => string | { content: object[]; isError?: boolean };
  // Still callable but left out of tools/list (S-48 v2 req 10: spill_todos).
  hidden?: boolean;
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

const PROGRESS_NUDGE = (id: string) => `\nProgress: you have reported no step on ${id} since your last comment. Report the steps you finished with spill_progress (done: [step numbers]); comments do not move the progress bar.`;

export const TOOLS: Tool[] = [
  {
    name: "spill_board",
    description: "Summary of every card on the board: id, status, version (specs: v2, or \"v3 new\" when a newer version waits for the user's Build), title, section.",
    inputSchema: { type: "object", properties: {} },
    run: (b) => [rejectionLine(b), focusLine(b.focus()), "", b.board().map((c) => summary(c, c.kind === "spec" ? b.versionLabel(c) : undefined)).join("\n") || (b.blank() ? "Blank board: waiting for the user's first message. Ask the user to describe the project in Spill's chat box, and draft nothing until it arrives." : "No cards yet: build the board from the user's first message (in spill_inbox): sections, specs in draft, and questions for what it leaves open.")].filter((l) => l !== null).join("\n"),
  },
  {
    name: "spill_get",
    description: "Read one card in full, with its links, comments and the files recorded for it. For a spec whose text changed since it was last built, it ends with those changes, so you can explain them.",
    inputSchema: { type: "object", properties: { id: str }, required: ["id"] },
    run: (b, a) => {
      const c = b.get(a.id);
      // S-35: the files Claude recorded building the spec.
      const files = b.files(c.id);
      const ver = c.kind === "spec" ? b.versionLabel(c) : undefined;
      const base = files.length ? `${full(c, ver)}\n\n## Files\n${files.map((f) => `${f.change.padEnd(8)} ${f.path}`).join("\n")}` : full(c, ver);
      // S-34: what changed since the approved version, so Claude can explain the update.
      const ch = b.changesSinceApproved(c);
      if (!ch) return base;
      const n = (op: string) => ch.lines.filter((l) => l.op === op).length;
      const shown = ch.lines.filter((l) => l.text.trim()).slice(0, 20).map((l) => `${l.op === "add" ? "+" : l.op === "mod" ? "~" : "-"} ${l.text}`);
      return `${base}\n\n## Changes since the approved version (${minute(ch.at)}): +${n("add")} -${n("del")} ~${n("mod")} lines\n${shown.join("\n")}`;
    },
  },
  {
    name: "spill_ask",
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
        design: { type: "boolean", description: "The spec's design sign-off. Options are built from its designs (and rebuilt on spill_update and on reopen); a picked variant (or Approve this design) marks it chosen and enables the spec's Build. Never list options in the body." },
      },
      required: ["title"],
    },
    run: (b, a) => `Created ${summary(b.ask(a))}`,
  },
  {
    name: "spill_section",
    description: "Create a section (SEC-n), a group on the canvas for a feature or area, such as \"Booking\" or \"Payments\". body is one line on what belongs in it. Make the sections first when you build a board from the first message, then pass each one's id as section on its specs and questions.",
    inputSchema: { type: "object", properties: { title: str, body: str }, required: ["title"] },
    run: (b, a) => `Created ${summary(b.section(a))}`,
  },
  {
    name: "spill_draft_spec",
    description: "Create an S-n spec in draft. Before drafting, check whether the change belongs on an existing spec (any status, done included): update that spec, branch from a done one with follows, add a part with depends_on, or draft a new spec only when none fits (S-61). checked is required: the related spec ids you looked at with one line on why this is still a new spec, or \"none related\"; it becomes the card's first comment. The reply lists the existing specs that share the most words with the draft. Body sections: Purpose, Requirements (numbered, testable), Out of scope, Acceptance checks. Keep each spec small enough to build and check as one piece; when one grows too large (at any point before done), ask to split it and draft the parts with depends_on the original. To branch from a done spec (an update too big for it that does not replace it), pass follows: the new spec is linked to it and drawn next to it.",
    inputSchema: {
      type: "object",
      properties: {
        title: str,
        body: str,
        section: str,
        checked: { ...str, description: "The related specs you checked (ids) and why this is still a new spec, or \"none related\"" },
        depends_on: { ...strList, description: "Parent spec IDs: this spec is a part of them and is drawn under them. Not for order or prerequisites." },
        follows: { ...str, description: "A done spec this one branches from" },
      },
      required: ["title", "checked"],
    },
    run: (b, a) => {
      // S-61 req 2: the check happens before drafting, so it can't be skipped.
      if (typeof a.checked !== "string" || !a.checked.trim())
        throw new Error('Pass checked: before drafting, look for an existing spec this change belongs on (any status, done included) and name the ones you checked with why this is still a new spec, or "none related" (S-61).');
      const c = b.draftSpec(a);
      b.comment({ id: c.id, text: `Checked before drafting: ${a.checked.trim()}` });
      const near = similarSpecs(b, c);
      const tail = near.length ? `\nSimilar specs:\n${near.map((x) => `  ${summary(x)}`).join("\n")}\nIf this change belongs on one of these, update it instead and propose deleting this draft.` : "";
      return `Created ${summary(c)}${tail}`;
    },
  },
  {
    name: "spill_update",
    description: "Edit a card's title, body, or section. Body replaces the whole card text above the comments; on a design question the options are rebuilt from the designs, so leave them out. Changing what a queued, active or done spec requires needs the user's Build again: set it to draft in the same step and comment what changed.",
    inputSchema: { type: "object", properties: { id: str, title: str, body: str, section: str }, required: ["id"] },
    run: (b, a) => {
      const before = a.body !== undefined ? b.get(a.id) : undefined;
      const c = b.update(a);
      const hint =
        c.kind === "spec" && before && before.body !== c.body && ["approved", "queued", "active", "done"].includes(c.status)
          ? `\n${c.id} is ${c.status} and its text changed. If this changes what it requires, set it to draft now (spill_set_status ${c.id} draft) and comment what changed: the user must press Build again before you build the change.`
          : "";
      return `Updated ${summary(c)}${hint}`;
    },
  },
  {
    name: "spill_set_status",
    description:
      "Move a card to a new status. Specs: draft, discussing, active (only a queued spec, or a done spec with an open update request; one at a time, before you write code), done (after recording checks), replaced (a done spec whose replacement the user confirmed with A on spill_propose_replace's question, after you removed its code and recorded the removed files). Questions: open (to reopen a question), answered, dropped (also when a redirect says the question should not exist). Cannot set approved, queued or rejected; only the user can. Check the card's current status first. Never leave a spec active when you stop building it: set done, block it with a question, or set discussing in the same step.",
    inputSchema: { type: "object", properties: { id: str, status: str, note: { ...str, description: "Optional comment added with the change" } }, required: ["id", "status"] },
    run: (b, a) => {
      const c = b.setStatus(a);
      // S-48: the moment a build starts is when the progress steps are due.
      const todo = c.kind === "spec" && c.status === "active" ? `\nNext: record this build's progress steps with spill_progress before writing code: small steps (one edit, one test run, one check each; about 1% of the build each, 30 to 100 steps). Then report each step right after finishing it with done: [step number]. It drives the card's progress bar.` : "";
      return `Moved ${summary(c)}${todo}`;
    },
  },
  {
    name: "spill_comment",
    description: 'Add a comment to a card\'s thread. On a spec this is its discussion (S-68): the user writes to you in the spec\'s discussion window, which reaches your inbox as a comment on that spec, and you answer there with spill_comment on the same spec. Those messages are chat, never a change request, even on a done spec: if one asks for a change to a done spec, say so and point the user to the sheet\'s update box. On an active spec, "Req 2 done" or "Reqs 1-3 done" moves its progress bar. Write in Markdown (headings, lists, checklists, code, links): the app shows it formatted.',
    inputSchema: { type: "object", properties: { id: str, text: str }, required: ["id", "text"] },
    run: (b, a) => {
      const c = b.comment(a);
      return `Commented on ${c.id}${b.actor === "claude" && b.progressStale(c.id) ? PROGRESS_NUDGE(c.id) : ""}`;
    },
  },
  {
    name: "spill_link",
    description: "Link two cards: blocks, answers, depends_on, or follows. The inverse link is added for blocks, answers and follows. A question that stops work on a spec must block it, even an active one. depends_on makes the spec a child of the target (drawn under it; the parent goes to done by itself when every child spec is done): use it only for parts of a bigger spec, never for order or prerequisites. follows marks a spec as branched from a done spec (drawn next to it).",
    inputSchema: { type: "object", properties: { from: str, type: { type: "string", enum: ["blocks", "answers", "depends_on", "follows"] }, to: str }, required: ["from", "type", "to"] },
    run: (b, a) => {
      b.link(a);
      return `Linked ${a.from} ${a.type} ${a.to}`;
    },
  },
  {
    name: "spill_unlink",
    description: "Remove a link between two cards (and its inverse). Use it when reorganizing, e.g. moving a question or child spec from a spec being split to the part that now owns it: spill_unlink the old link, then spill_link the new one.",
    inputSchema: { type: "object", properties: { from: str, type: { type: "string", enum: ["blocks", "answers", "depends_on", "follows"] }, to: str }, required: ["from", "type", "to"] },
    run: (b, a) => {
      b.unlink(a);
      return `Unlinked ${a.from} ${a.type} ${a.to}`;
    },
  },
  {
    name: "spill_record",
    description:
      "Record a D-n decision. When it answers a question, pass that Q-n; the question is closed as answered. A free answer to a question (a redirect) that gives an answer of its own is recorded here too; one that says the question is wrong or unclear is not a decision. Recording an answer to a design question marks no variant chosen and builds nothing: tell the user the spec's Build button is now enabled.",
    inputSchema: { type: "object", properties: { title: str, body: str, question: str, section: str }, required: ["title"] },
    run: (b, a) => {
      const d = b.record(a);
      // A recorded answer to a design question approves nothing; say what the user does next.
      const q = a.question ? b.get(a.question) : undefined;
      const spec = q?.design ? q.links.find((l) => l.type === "blocks")?.target : undefined;
      return `Recorded ${summary(d)}${spec ? `\n${q!.id} is answered, so ${spec}'s Build button is enabled for the user. This answer marks no variant chosen and builds nothing: tell the user to press Build when ready.` : ""}`;
    },
  },
  {
    name: "spill_files",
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
    run: (b, a) => `${a.id} files: ${b.recordFiles(a).map((f) => `${f.change} ${f.path}`).join(", ")}`,
  },
  {
    name: "spill_propose_replace",
    description:
      "Propose deleting and replacing a done spec (id) with another spec (by), when an update is too big for it and it should not stay. Creates a question naming both specs and the files from id's Files list, blocking by. Nothing is deleted until the user picks A. On A: remove id's implementation, record the removed files with spill_files, then spill_set_status id replaced with a note on what was removed. On B: keep id and spill_link by follows id instead.",
    inputSchema: { type: "object", properties: { id: str, by: str, reason: { ...str, description: "One or two sentences on why the update needs a replacement" } }, required: ["id", "by"] },
    run: (b, a) => `Created ${summary(b.proposeReplace(a))}`,
  },
  {
    name: "spill_propose_delete",
    description:
      "Propose deleting an approved or rejected spec that should not exist: a duplicate, or a change drafted as a new spec that belongs on an existing one. (Drafts need no question: delete them with spill_delete.) Creates a question \"Delete <id>?\" (A. Delete it / B. Keep it) with your reason. Nothing is deleted until the user picks A; then the card, every link to it, its open questions that block nothing else, and a spec's designs and versions are removed. A spec queued since you asked is still deleted on A; one being built or done reopens the question with the reason. A done spec goes through spill_propose_replace. Never use it to undo the user's rejection. On B, keep the card and do not propose it again unless something changes.",
    inputSchema: { type: "object", properties: { id: str, reason: { ...str, description: "One or two sentences on why the card should not exist" } }, required: ["id", "reason"] },
    run: (b, a) => `Created ${summary(b.proposeDelete(a))}`,
  },
  {
    name: "spill_delete",
    description:
      "Delete a draft right away, no question: a spec in draft or discussing (whatever its version or decisions) or an open or dropped question. Drafts are yours to rearrange, delete and organize freely. Removes the card, every link to it, its open questions that block nothing else, and a spec's designs and versions; decisions stay as the record. Approved and rejected specs need the user's say (spill_propose_delete); queued and active specs are refused; done specs go through spill_propose_replace.",
    inputSchema: { type: "object", properties: { id: str, reason: { ...str, description: "One sentence on why, for the user's record" } }, required: ["id", "reason"] },
    run: (b, a) => b.deleteDraft(a),
  },
  {
    name: "spill_rejections",
    description:
      "The rejection queue: specs the user rejected that are still waiting on you, oldest first, with the full reason. A card leaves the queue when you revise it and move it to discussing, or when you pass resolve (its ID) and a note to leave it rejected for good.",
    inputSchema: { type: "object", properties: { resolve: { ...str, description: "Card ID to take off the queue, leaving it rejected" }, note: str } },
    run: (b, a) => {
      if (a.resolve) return `Resolved ${b.resolveRejection({ id: a.resolve, note: a.note }).id}; it stays rejected`;
      const r = b.rejections();
      return r.length ? r.map((x) => `${x.card.id} ${x.card.title}\n  rejected ${x.at.slice(0, 16).replace("T", " ")}: ${x.reason || "(no reason)"}`).join("\n") : "No rejections waiting.";
    },
  },
  // S-76: several agents on one board.
  {
    name: "spill_agents",
    description:
      "The agents connected to Spill and what each is doing now (working, waiting, idle, failed). Information for you, the main agent: you can give one of them a spec (spill_assign) or a smaller task (spill_task).",
    inputSchema: { type: "object", properties: {} },
    run: (b) => agentsLine(b.store),
  },
  {
    name: "spill_assign",
    description:
      "Give a spec to another connected agent: it becomes that agent's work, Spill starts it, and only it can set the spec active. Use it when you lead and another agent should build a spec.",
    inputSchema: { type: "object", properties: { id: { ...str, description: "The spec (S-n)" }, agent: { ...str, description: "A connected agent's name (spill_agents lists them)" } }, required: ["id", "agent"] },
    run: (b, a) => {
      const c = b.assign(a);
      return `Assigned ${c.id} to ${c.agent}; Spill hands it to ${c.agent} now`;
    },
  },
  {
    name: "spill_task",
    description:
      "Launch another connected agent on a smaller task under a spec: fix or investigate one requirement, run a check. Spill starts that agent with the task; its result comes back to your inbox and shows on the spec.",
    inputSchema: {
      type: "object",
      properties: { spec: { ...str, description: "The spec (S-n) the task comes from" }, agent: { ...str, description: "A connected agent's name" }, text: { ...str, description: "What to do, in one or two sentences, with what to report back" } },
      required: ["spec", "agent", "text"],
    },
    run: (b, a) => {
      const t = b.task(a);
      return `Created ${t.id} for ${t.agent} under ${t.spec}; its result will reach your inbox`;
    },
  },
  {
    name: "spill_task_done",
    description: "Report the result of a task another agent gave you (T-n): what you found or did. Pass failed: true when you could not do it, with why.",
    inputSchema: { type: "object", properties: { id: { ...str, description: "The task (T-n)" }, result: str, failed: { type: "boolean" } }, required: ["id", "result"] },
    run: (b, a) => {
      const t = b.taskDone(a);
      return `${t.id} ${t.state}; ${t.from} gets the result`;
    },
  },
  {
    name: "spill_focus",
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
    run: (b, a) => focusLine(b.setFocus(a)).replace("Spotlight: none", "Spotlight cleared"),
  },
  {
    name: "spill_checks",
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
      if (r.running) return `Checks running on ${a.id}`;
      const failed = r.results.filter((x) => !x.pass);
      return `${a.id}: ${r.results.length - failed.length} of ${r.results.length} checks pass${failed.length ? `; failing: ${failed.map((x) => x.name).join(", ")}` : ""}`;
    },
  },
  {
    name: "spill_progress",
    description:
      "Report your progress through the spec you are building (active); it fills the left part of the card's progress bar as you work, so report often. Right after setting the spec active, before writing code, record the build as small steps (steps: [{text, done}]): one edit, one test run, one check each, about 1% of the build each, 30 to 100 steps for a typical build. Then, right after finishing each step, report it with done: [step number] (no need to resend the list). Send steps again to add, split or reword steps. Comments do not move the bar. Requirements met (\"Reqs 1-n done\") fill the right part. Each new build starts at 0. The steps also show in the spec's Activity tab: the planned list, then each report with the steps it finished checked off.",
    inputSchema: {
      type: "object",
      properties: { id: str, steps: { ...{ type: "array", items: { type: "object", properties: { text: str, done: { type: "boolean" } }, required: ["text"] } }, description: "The full list of steps; replaces the current one" }, done: { type: "array", items: { type: "integer" }, description: "Numbers (from 1) of the steps you just finished" } },
      required: ["id"],
    },
    run: (b, a) => progressReply(a.id, b.progress(a).items),
  },
  {
    name: "spill_todos",
    hidden: true,
    description: "Old name of spill_progress.",
    inputSchema: { type: "object", properties: { id: str, items: { type: "array", items: { type: "object", properties: { text: str, done: { type: "boolean" } }, required: ["text"] } }, done: { type: "array", items: { type: "integer" } } }, required: ["id"] },
    run: (b, a) => progressReply(a.id, b.progress(a).items),
  },
  {
    name: "spill_reply",
    description:
      "Answer a board-level message from the user (inbox lines with action \"message\"). Goes to the latest thread still waiting on you, or to thread (the time an inbox line gives, \"in thread of YYYY-MM-DD HH:MM\"). The reply shows in that thread's card by the app's message button; missed replies leave a badge there. Write in Markdown (headings, lists, checklists, code, links): the app shows it formatted.",
    inputSchema: { type: "object", properties: { text: str, thread: { ...str, description: "Thread to answer, by its first message's time; default the latest open thread" } }, required: ["text"] },
    run: (b, a) => (b.message(a.text, [], a.thread), "Replied"),
  },
  {
    name: "spill_inbox",
    description:
      'What the user changed since your last inbox call: Build presses ("-> queued": start that spec), ready notes (actor "auto", action "ready": a spec was settled and its Build is enabled; not a go), rejections, reverts (status lines ending "(reverted)": stop work), answers, redirects (action "redirect": the user answered in their own words; record it, drop the question, or rewrite it, depending on what they said), comments (including "Fix failing check: <name>" requests), update requests on done specs (action "update_request": decide whether it fits the spec as written, needs a question, needs the spec updated and re-approved, or is too big), new questions, board-level messages (answer those with spill_reply; files the user attached are listed as "[attached: path, ...]", read them) (the first message on a board with no cards describes the project: build the board from it). Call at the start of every session and between steps.',
    inputSchema: { type: "object", properties: {} },
    run: (b) => {
      const events = b.inbox();
      const body = events.length ? events.map(event).join("\n") : "Nothing new from the user.";
      const r = rejectionLine(b);
      // S-75: the first line says whether Spill runs this agent.
      return [inboxLine(), r, body].filter(Boolean).join("\n\n");
    },
  },
  // S-44: design tools, named and shaped after OpenDraw's MCP tools.
  ...designTools(),
  {
    name: "spill_batch",
    description:
      "Run several Spill tool calls in one turn, in order, through the same code as calling them one by one (S-56). calls: [{tool, args}], 1 to 50, any Spill tool except spill_batch and spill_design_screenshot. Every tool name and required argument is checked first; if any is wrong nothing runs. It stops at the first call that fails: calls before it stay done, and the reply lists each call's reply, the error, and the calls that did not run. Use it for board calls that go together: starting a build (spill_get, set active, progress steps, focus), finishing one (checks, files, comment, set done, focus), drafting a board from the first message (specs, questions, links, focus, reply), reorganizing (unlink and link), and design notes (one spill_design_reply each).",
    inputSchema: {
      type: "object",
      properties: {
        calls: {
          type: "array",
          items: { type: "object", properties: { tool: { ...str, description: "A Spill tool name, such as spill_set_status" }, args: { type: "object", description: "That tool's arguments" } }, required: ["tool"] },
          description: "The calls to run, in order",
        },
      },
      required: ["calls"],
    },
    run: (b, a) => runBatch(b, a.calls),
  },
  {
    name: "spill_logs",
    description: "The project's diagnostic log (S-54): failed board requests, failed tool calls, errors in the board page, clicks on disabled buttons with the reason, and the board server's output in the app. Read it when the user reports something that did not work. Newest last.",
    inputSchema: { type: "object", properties: { limit: { type: "number", description: "Last n entries (default 50)" }, level: { type: "string", enum: ["error", "warn", "info"], description: "Only entries of this level" } } },
    run: (b, a) => readLog(b.store, { limit: a.limit ?? 50, level: a.level }).map(formatLog).join("\n") || "The log is empty.",
  },
];

// S-56: tools a batch cannot run: itself, and the screenshot (an image, not a line of text).
const NOT_IN_BATCH = new Set(["spill_batch", "spill_design_screenshot"]);

function runBatch(b: Board, calls: unknown): string | { content: object[]; isError: true } {
  if (!Array.isArray(calls) || !calls.length) throw new Error("Pass calls: [{tool, args}], 1 to 50 of them");
  if (calls.length > 50) throw new Error(`${calls.length} calls; a batch takes 1 to 50`);
  // Req 2: check every call before running any, so a typo does not leave a half-run batch.
  const bad: string[] = [];
  const runs = calls.map((c: any, i) => {
    const tool = TOOLS.find((t) => t.name === c?.tool);
    const args = c?.args ?? {};
    if (!tool) bad.push(`${i + 1}. ${c?.tool ?? "(no tool)"}: no such tool`);
    else if (NOT_IN_BATCH.has(tool.name)) bad.push(`${i + 1}. ${tool.name}: cannot run in a batch`);
    else if (typeof args !== "object" || Array.isArray(args)) bad.push(`${i + 1}. ${tool.name}: args must be an object`);
    else {
      const missing = (tool.inputSchema.required ?? []).filter((k) => args[k] === undefined);
      if (missing.length) bad.push(`${i + 1}. ${tool.name}: missing ${missing.join(", ")}`);
    }
    return { tool: tool!, args };
  });
  if (bad.length) throw new Error(`Nothing ran; fix these calls:\n${bad.join("\n")}`);
  const out: string[] = [];
  for (const [i, { tool, args }] of runs.entries()) {
    try {
      // A fresh Board per call, as each call on its own gets.
      const r = tool.run(new Board(b.store, b.actor), args);
      const text = typeof r === "string" ? r : r.content.map((x: any) => (x.type === "text" ? x.text : `[${x.type}]`)).join("\n");
      out.push(`${i + 1}. ${tool.name}: ${text}`);
    } catch (e) {
      // Req 3: logged as the call would be on its own (S-54), then the rest is skipped.
      const msg = (e as Error).message;
      writeLog(b.store, { source: "agent", level: "error", what: tool.name, card: typeof args.id === "string" ? args.id : typeof args.spec === "string" ? args.spec : undefined, message: `${msg} (arguments: ${JSON.stringify(cut(args))}; in spill_batch, call ${i + 1})` });
      out.push(`${i + 1}. ${tool.name} failed: ${msg}`);
      const rest = runs.slice(i + 1).map((r, j) => `${i + j + 2}. ${r.tool.name}`);
      if (rest.length) out.push(`Not run: ${rest.join(", ")}`);
      return { content: [{ type: "text", text: out.join("\n") }], isError: true };
    }
  }
  return out.join("\n");
}

function boardLine(x: Artboard): string {
  return `${x.id.padEnd(6)} ${x.variant ? `${x.variant}  ` : ""}${x.width} x ${x.height}  ${x.status.padEnd(8)} ${x.title}`;
}

function designTools(): Tool[] {
  const spec = { type: "string", description: "The spec (S-n) the designs belong to" };
  const styleMap = { type: "object", additionalProperties: { type: ["string", "number", "null"] }, description: "CSS properties, camelCase or kebab-case. Bare numbers are px; null removes a property." };
  const d = (b: Board) => new Designs(b.store);
  return [
    {
      name: "spill_design_list",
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
        return lines.join("\n") || (a.spec ? `${a.spec} has no designs yet.` : "No designs yet.");
      },
    },
    {
      name: "spill_design_create_artboard",
      description:
        "Creates an artboard (a top-level frame) for a spec's design and returns its id. styles must include width and height (e.g. 1440px, 390px); add a background and layout (display flex, flexDirection, padding, gap). Most specs have one design and need no variant: leave variant out. Pass variant (A, B, C) only when you offer the user several directions to choose from; the app then shows them side by side on the board.",
      inputSchema: { type: "object", properties: { spec, title: str, variant: str, styles: styleMap }, required: ["spec", "title", "styles"] },
      run: (b, a) => `Created ${boardLine(d(b).createArtboard(a))}`,
    },
    {
      name: "spill_design_write_html",
      description:
        'Turns HTML with inline styles into design nodes. "insert-children" appends them inside target (an artboard or node id); "replace" removes target and puts them in its place. Every element gets a data-node id (ids in the HTML are replaced). Write one visual group per call (a header, a card, a row). Layout is flexbox with padding and gap. Returns the new top-level node ids.',
      inputSchema: {
        type: "object",
        properties: { spec, html: str, target: { ...str, description: "In insert-children mode the parent; in replace mode the node to replace" }, mode: { type: "string", enum: ["insert-children", "replace"] } },
        required: ["spec", "html", "target", "mode"],
      },
      run: (b, a) => `Wrote ${d(b).writeHtml(a).join(", ")}`,
    },
    {
      name: "spill_design_read",
      description: "The HTML of an artboard or node, with its data-node ids, so you can edit part of it.",
      inputSchema: { type: "object", properties: { spec, node: { ...str, description: "Artboard or node id" } }, required: ["spec", "node"] },
      run: (b, a) => d(b).read(a),
    },
    {
      name: "spill_design_update_styles",
      description: "Changes inline styles on nodes without touching their children. Each update sets styles on every node in nodeIds; null removes a property. On an artboard, width and height also update the artboard's size.",
      inputSchema: {
        type: "object",
        properties: { spec, updates: { type: "array", items: { type: "object", properties: { nodeIds: strList, styles: styleMap }, required: ["nodeIds", "styles"] } } },
        required: ["spec", "updates"],
      },
      run: (b, a) => `Styled ${d(b).updateStyles(a).join(", ")}`,
    },
    {
      name: "spill_design_duplicate",
      description:
        "Copies nodes with fresh ids. A node copy goes right after the original, or at the end of parentId. An artboard copy is a new artboard in the same variant; pass variant to start another direction from it (only when offering several directions), and title to name it. Returns the new ids in order.",
      inputSchema: {
        type: "object",
        properties: { spec, nodes: { type: "array", items: { type: "object", properties: { id: str, parentId: str, variant: str, title: str }, required: ["id"] } } },
        required: ["spec", "nodes"],
      },
      run: (b, a) => `Duplicated as ${d(b).duplicate(a).join(", ")}`,
    },
    {
      name: "spill_design_delete",
      description: "Deletes nodes and everything inside them. An artboard id deletes the whole artboard.",
      inputSchema: { type: "object", properties: { spec, nodeIds: strList }, required: ["spec", "nodeIds"] },
      run: (b, a) => `Deleted ${d(b).delete(a).join(", ")}`,
    },
    {
      name: "spill_design_screenshot",
      description: "Renders an artboard or node to PNG with WebKit, so you can check your work after meaningful changes. scale 1 or 2 (default 1).",
      inputSchema: { type: "object", properties: { spec, node: str, scale: { type: "number" } }, required: ["spec", "node"] },
      run: (b, a) => ({ content: [{ type: "image", data: Buffer.from(screenshot(d(b), a)).toString("base64"), mimeType: "image/png" }] }),
    },
    // S-46: the user's review of a spec's designs.
    {
      name: "spill_design_feedback",
      description:
        "The user's review of a spec's designs: which variant (or the whole design) the design question chose, if answered; every open pin with its number, artboard, position (x, y in artboard px from the top left) and note; open comments; the replies on each; and a count of resolved notes (resolved ones are cleared from the user's view and not listed). Notes reach you only after the user sends the review, as one design_review line in spill_inbox; notes still being written are not listed. Work through the open notes: change the design for each, then reply with what changed and resolve it in the same spill_design_reply call. Leave a note open only when you need the user's answer; reply with the question.",
      inputSchema: { type: "object", properties: { spec }, required: ["spec"] },
      run: (b, a) => {
        const f = d(b).feedback(a.spec);
        if (!f.artboards.length) return `${a.spec} has no designs yet.`;
        const keys = f.keys.length ? f.keys : [""];
        const replies = (rs: { by: string; text: string }[], pad: string) => rs.map((r) => `${pad}${r.by === "claude" ? "You" : "User"}: ${r.text}`);
        const out: string[] = [];
        for (const k of keys) {
          out.push(`${k ? `Variant ${k}` : "Design"}: ${f.chosen && f.chosen.variant === k ? "chosen" : "waiting"}`);
          for (const p of f.pins.filter((x) => !x.resolved && (f.pinKey[x.n] ?? "") === k)) {
            const ab = f.artboards.find((x) => x.id === p.artboard);
            out.push(`  Pin ${p.n} on ${p.artboard}${ab ? ` "${ab.title}"` : ""} at (${p.x}, ${p.y}): ${p.text}`, ...replies(p.replies, "    "));
          }
          for (const n of f.notes.filter((x) => !x.resolved && x.variant === k)) out.push(`  Comment ${n.id}: ${n.text}`, ...replies(n.replies, "    "));
        }
        const done = f.pins.filter((x) => x.resolved).length + f.notes.filter((x) => x.resolved).length;
        const open = f.pins.length + f.notes.length - done;
        out.push(`${open} open note${open === 1 ? "" : "s"}, ${done} resolved.`);
        return out.join("\n");
      },
    },
    {
      name: "spill_design_reply",
      description: "Reply to a pin (pin: its number) or a comment (comment: c-n) on a spec's design. resolve: true marks it resolved once you changed the design for it, which clears it from the user's view; pass text with what changed in the same call. Only you resolve; the user cannot.",
      inputSchema: { type: "object", properties: { spec, pin: { type: "number" }, comment: str, text: str, resolve: { type: "boolean" } }, required: ["spec"] },
      run: (b, a) => d(b).reply(a),
    },
  ];
}

import { type DiffLine, lineDiff } from "../src/diff";
import type { Card, CheckRun, Focus, SpillEvent, Version } from "../src/store";
import { type Thread, threads } from "../src/threads";
import { pendingUpdate } from "../src/updates";
import { type Inline, type RichTextEditor, createEditor, numberLines, parseInline, parseMarkdown } from "richtext.md";

interface AgentStatus {
  agent: string;
  task?: string;
  state: "working" | "waiting" | "idle" | "failed";
  at: string;
  spec?: string;
  question?: string;
  error?: string;
  stopped?: boolean;
}
interface Task {
  id: string;
  spec: string;
  agent: string;
  from: string;
  text: string;
  state: "queued" | "working" | "finished" | "failed";
  result?: string;
  at: string;
}
interface BoardData {
  project: string;
  names?: Record<string, { color: string; was?: string[]; here?: true; how?: string; ask?: string; link?: { state: string; step?: string; error?: string; sent?: string; answered?: string; missed?: number; tries?: number } }>; // S-74: agents by name; S-75: how each here is woken
  primary?: string | null;
  agents?: AgentStatus[];
  tasks?: Task[];
  cards: Card[];
  focus: Focus | null;
  rejections: { id: string; reason: string; at: string }[];
  events: SpillEvent[];
  checks: Record<string, CheckRun>;
  todos?: Record<string, { at: string; items: { text: string; done: boolean }[] }>;
  messageState?: "received" | "working" | null;
  // S-30: every board message, older than the event window too.
  messages?: SpillEvent[];
  root?: string;
  // S-34: versions of every spec whose text has changed, oldest first.
  versions?: Record<string, (Version & { approved: boolean; v?: number; edit?: number })[]>;
  specVersions?: Record<string, { v: number; isNew: boolean; prevApprovedAt?: string }>;
  // S-35: the files Claude recorded building each spec.
  files?: Record<string, { path: string; change: "new" | "changed" | "removed" }[]>;
  // S-45: each spec's artboards, with v changing whenever an artboard's file does.
  designs?: Record<string, Artboard[]>;
  // S-46: each spec's design review: pins, comments and accept or reject per variant.
  feedback?: Record<string, DesignFeedback>;
  // S-47: each spec's approved design snapshots, with the index of the version that was approved (-1: none yet).
  approvedDesigns?: Record<string, SnapRef[]>;
  // S-67: blank until the board has a card or the user's first message.
  blank?: boolean;
}

interface Node {
  card: Card;
  depth: number;
  children: Node[];
}

// ---------- tiny DOM helper ----------

type Child = Node_ | string | null | undefined | false;
type Node_ = HTMLElement | SVGElement;
function h(tag: string, attrs: Record<string, any> = {}, ...kids: (Child | Child[])[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, String(v));
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(typeof kid === "string" ? document.createTextNode(kid) : kid);
  }
  return el;
}
function svg(markup: string): SVGElement {
  const t = document.createElement("template");
  t.innerHTML = markup.trim();
  return t.content.firstElementChild as SVGElement;
}

const ICON = {
  approved: `<svg width="16" height="16" viewBox="0 0 14 14"><circle cx="7" cy="7" r="6.5" fill="var(--green-strong)"/><path d="M4.3 7.2l1.8 1.8 3.6-3.8" fill="none" stroke="var(--on-color)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  active: `<svg width="16" height="16" viewBox="0 0 14 14"><circle cx="7" cy="7" r="6" fill="none" stroke="var(--text)" stroke-width="1.5"/><path d="M7 2.5a4.5 4.5 0 0 1 0 9z" fill="var(--text)"/></svg>`,
  draft: `<svg width="16" height="16" viewBox="0 0 14 14"><circle cx="7" cy="7" r="6" fill="none" stroke="var(--faint)" stroke-width="1.4" stroke-dasharray="2.2 2"/></svg>`,
  discussing: `<svg width="16" height="16" viewBox="0 0 14 14"><circle cx="7" cy="7" r="6" fill="none" stroke="var(--amber-strong)" stroke-width="1.4"/><path d="M7 7V1a6 6 0 0 1 6 6z" fill="var(--amber-strong)"/></svg>`,
  rejected: `<svg width="16" height="16" viewBox="0 0 14 14"><circle cx="7" cy="7" r="6" fill="none" stroke="var(--faint)" stroke-width="1.4"/><path d="M4.8 4.8l4.4 4.4M9.2 4.8l-4.4 4.4" stroke="var(--faint)" stroke-width="1.4" stroke-linecap="round"/></svg>`,
  replaced: `<svg width="16" height="16" viewBox="0 0 14 14"><circle cx="7" cy="7" r="6" fill="none" stroke="var(--faint)" stroke-width="1.4"/><path d="M4 7h6" stroke="var(--faint)" stroke-width="1.4" stroke-linecap="round"/></svg>`,
  done: `<svg width="16" height="16" viewBox="0 0 14 14"><circle cx="7" cy="7" r="6.5" fill="var(--faint)"/><path d="M4.3 7.2l1.8 1.8 3.6-3.8" fill="none" stroke="var(--done-bg)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  question: `<svg width="16" height="16" viewBox="0 0 14 14"><circle cx="7" cy="7" r="6" fill="none" stroke="var(--amber-strong)" stroke-width="1.4"/><path d="M5.4 5.4a1.7 1.7 0 1 1 2.3 1.6c-.5.2-.7.5-.7 1v.3" fill="none" stroke="var(--amber-strong)" stroke-width="1.3" stroke-linecap="round"/><circle cx="7" cy="10.2" r=".8" fill="var(--amber-strong)"/></svg>`,
  questionDone: `<svg width="16" height="16" viewBox="0 0 14 14"><circle cx="7" cy="7" r="6" fill="none" stroke="var(--faint)" stroke-width="1.4"/><path d="M4.5 7.2l1.7 1.7 3.3-3.4" fill="none" stroke="var(--faint)" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  seal: `<svg width="14" height="14" viewBox="0 0 14 14"><path d="M7 1l1.6 1.3 2-.2.6 2 1.7 1.1-.7 1.9.7 1.9-1.7 1.1-.6 2-2-.2L7 13l-1.6-1.3-2 .2-.6-2-1.7-1.1.7-1.9-.7-1.9 1.7-1.1.6-2 2 .2z" fill="var(--teal)"/><path d="M4.6 7.1l1.6 1.6 3.2-3.3" fill="none" stroke="var(--on-color)" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  lock: `<svg width="12" height="12" viewBox="0 0 12 12"><rect x="2.5" y="5" width="7" height="5" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M4 5V3.8a2 2 0 0 1 4 0V5" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>`,
  chev: `<svg class="chev" width="10" height="10" viewBox="0 0 10 10"><path d="M2 3.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
};

const SECTION_COLORS = [1, 2, 3, 4, 5, 6].map((n) => `var(--sec-${n})`);
const SPEC_STATUS_LABEL: Record<string, string> = {
  draft: "Draft",
  discussing: "Needs your Build",
  approved: "Approved",
  queued: "Queued",
  active: "Building",
  rejected: "Rejected",
  done: "Done",
  replaced: "Replaced",
};

// ---------- data helpers ----------

let data: BoardData = { project: "", cards: [], focus: null, rejections: [], events: [], checks: {} };
const byId = new Map<string, Card>();

// ---------- agents' names and colors (S-74) ----------
// The name an agent goes by now: one it had before, or another case of it, reads as its own.
function named(name?: string | null): string {
  if (!name) return "Agent";
  const all = data.names ?? {};
  if (all[name]) return name;
  const n = name.toLowerCase();
  return Object.keys(all).find((k) => k.toLowerCase() === n || all[k].was?.some((w) => w.toLowerCase() === n)) ?? name;
}
// The dot beside a name is always that agent's color; one Spill doesn't know is gray.
function agentDot(name?: string | null, cls = "adot"): HTMLElement {
  const color = data.names?.[named(name)]?.color;
  return h("i", { class: cls, ...(color ? { style: `background:${color}` } : {}) });
}
const actorName = (e: { actor: string; agent?: string }) => (e.actor === "user" ? "You" : e.actor === "auto" ? "Spill" : named(e.agent));
const actorDot = (e: { actor: string; agent?: string }) => (e.actor === "claude" ? agentDot(e.agent, "who") : h("i", { class: `who ${e.actor}` }));
// Who works on a card: the agent it was given to, the last one that touched it, or the primary one.
const workerOf = (c?: Card): string | undefined => c?.agent ?? (c && data.events.findLast((e) => e.card === c.id && e.actor === "claude" && e.agent)?.agent) ?? data.primary ?? undefined;
const worker = (c?: Card) => (workerOf(c) ? named(workerOf(c)) : "the agent");

const num = (id: string) => Number(id.split("-")[1]);
const linksOf = (c: Card, type: string) => c.links.filter((l) => l.type === type).map((l) => l.target);

function ago(iso: string): string {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function firstEvent(id: string) {
  return data.events.find((e) => e.card === id);
}

// S-1 req 3: a new card keeps its "New" pill until the user opens or hovers it.
const seenNew: Set<string> = (() => {
  try {
    return new Set(JSON.parse(localStorage.getItem("spill.seenNew") ?? "[]"));
  } catch {
    return new Set();
  }
})();
function markSeen(id: string) {
  if (seenNew.has(id)) return false;
  seenNew.add(id);
  try {
    localStorage.setItem("spill.seenNew", JSON.stringify([...seenNew]));
  } catch {}
  return true;
}
function isNew(c: Card): boolean {
  const e = firstEvent(c.id);
  return !!e && e.actor === "claude" && Date.now() - new Date(e.at).getTime() < 30 * 60 * 1000 && !seenNew.has(c.id);
}

// The first paragraph of the Purpose section, or of the body.
function whyLine(c: Card): string {
  const purpose = /##\s*Purpose\s*\n+([\s\S]*?)(\n\s*\n|\n##|$)/.exec(c.body);
  const text = purpose ? purpose[1] : c.body.replace(/^##.*$/gm, "");
  return text.trim().split("\n")[0]?.trim() ?? "";
}

function options(c: Card): { letter: string; text: string }[] {
  return [...c.body.matchAll(/^\s*-\s*([A-Z])\.\s+(.+)$/gm)].map((m) => ({ letter: m[1], text: m[2] }));
}

// A question's options are drawn as buttons, so they leave its text; its other lists stay.
function withoutOptions(el: HTMLElement): HTMLElement {
  el.querySelectorAll("ul").forEach((u) => {
    u.querySelectorAll("li").forEach((li) => /^[A-Z]\.\s/.test(li.textContent ?? "") && li.remove());
    if (!u.children.length) u.remove();
  });
  return el;
}

function requirementsCount(c: Card): number {
  const m = /##\s*Requirements\s*\n([\s\S]*?)(\n##(?!#)|$)/.exec(c.body);
  return m ? (m[1].match(/^\d+\./gm) ?? []).length : 0;
}

// ---------- building (S-2) ----------

// Requirements Claude has checked off in comments: "Req 2 done", "Reqs 1, 3 and 4 done", "Reqs 1-3 done".
function progress(c: Card): { done: number; total: number } {
  const total = requirementsCount(c);
  const done = new Set<number>();
  for (const line of c.comments.split("\n")) {
    if (!line.startsWith("- ") || line.startsWith("- User")) continue;
    for (const m of line.matchAll(/\bReq(?:uirement)?s?\s+((?:\d+(?:\s*-\s*\d+)?(?:\s*,\s*|\s+and\s+)?)+)\s+done/gi))
      for (const part of m[1].match(/\d+(?:\s*-\s*\d+)?/g) ?? []) {
        // "1-3" is a range.
        const [a, b = a] = part.split("-").map((x) => +x.trim());
        for (let n = a; n <= b; n++) if (n >= 1 && n <= total) done.add(n);
      }
  }
  return { done: done.size, total };
}

function activeSince(c: Card): string | undefined {
  return [...data.events].reverse().find((e) => e.card === c.id && e.action === "status" && /-> active/.test(e.detail ?? ""))?.at;
}

// The latest thing Claude did on the card, as one line.
function latestAction(c: Card): string | null {
  const e = [...data.events].reverse().find((e) => e.card === c.id && e.actor === "claude" && e.action !== "status" && e.action !== "focus");
  if (!e) return null;
  const verb: Record<string, string> = { comment: "Commented", update: "Updated", link: "Linked", draft_spec: "Drafted", record: "Recorded" };
  // S-56: progress steps read as what was planned or finished, not as their raw detail.
  if (e.action.startsWith("steps_")) {
    const s = stepsOf(e);
    return e.action === "steps_done" ? `Finished: ${s.steps.at(-1)?.text ?? ""}` : e.action === "steps_planned" ? `Planned ${s.total} steps` : `Updated the steps (${s.total} in all)`;
  }
  // S-76: hand-offs between agents read as sentences.
  if (e.action === "assign") return `${named(e.agent)} gave it to ${named(e.to)}`;
  if (e.action === "task") return `${named(e.agent)} asked ${named(e.to)}: ${(e.detail ?? "").replace(/^T-\d+ for [^:]+: /, "")}`;
  if (e.action === "task_done") return `Task result: ${(e.detail ?? "").replace(/^T-\d+ \w+: /, "")}`;
  return `${verb[e.action] ?? e.action}: ${e.detail ?? ""}`;
}

function elapsed(at: string): string {
  const s = Math.max(0, Math.floor((Date.now() - Date.parse(at)) / 1000));
  const hms = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, "0"));
  return s >= 3600 ? hms.join(":") : hms.slice(1).join(":");
}
setInterval(() => {
  for (const el of document.querySelectorAll<HTMLElement>("[data-since]")) el.textContent = elapsed(el.dataset.since!);
}, 1000);

// Redraws rebuild every card; a negative delay keeps looping animations in phase instead of restarting.
function phase(ms: number): string {
  return `animation-delay:-${(Date.now() % ms) / 1000}s`;
}

const SPINNER = `<svg class="spin" width="12" height="12" viewBox="0 0 12 12"><circle cx="6" cy="6" r="4.5" fill="none" stroke="var(--border)" stroke-width="2"/><path d="M6 1.5a4.5 4.5 0 0 1 4.5 4.5" fill="none" stroke="var(--text)" stroke-width="2" stroke-linecap="round"/></svg>`;

function progressBar(c: Card, compact = false): HTMLElement | null {
  const p = progress(c);
  if (!p.total) return null;
  const bar = h("div", { class: "bar" }, h("i", { style: `width:${Math.round((p.done / p.total) * 100)}%;--d:-${(Date.now() % 2000) / 1000}s` }));
  if (compact) return h("div", { class: "prog compact" }, bar, h("span", { class: "n" }, `${p.done}/${p.total}`));
  return h("div", { class: "prog" }, h("div", { class: "row" }, h("span", {}, "Progress"), h("span", { class: "sp" }), h("span", { class: "n" }, `${p.done} of ${p.total}`)), bar);
}

// S-48: the building card's bar, split 75/25: Claude's progress steps for this build on the left,
// requirements met on the right (carried over between builds).
function buildProgress(c: Card): HTMLElement {
  const p = progress(c);
  const items = data.todos?.[c.id]?.items ?? [];
  const td = items.filter((x) => x.done).length;
  const d = `--d:-${(Date.now() % 2000) / 1000}s`;
  const fill = (n: number, of: number) => h("div", { class: "bar" }, h("i", { style: `width:${of ? Math.round((n / of) * 100) : 0}%;${d}` }));
  // Labels share one row (a quarter is too narrow for its own): steps at the left edge of the left
  // bar, requirements at the right edge of the right bar.
  return h(
    "div",
    { class: "prog split" },
    h("div", { class: "row" }, h("span", { class: `n${items.length ? "" : " none"}` }, items.length ? `${td} of ${items.length} steps` : "No progress yet"), h("span", { class: "sp" }), h("span", { class: "n" }, p.total ? `${p.done} of ${p.total} reqs` : "No reqs")),
    h("div", { class: "halves" }, h("div", { class: "half todo" }, fill(td, items.length)), h("div", { class: "half reqs" }, fill(p.done, p.total))),
  );
}

const seenLatest = new Map<string, string>();
function latestLine(c: Card): HTMLElement | null {
  const text = latestAction(c);
  if (!text) return null;
  const fresh = seenLatest.has(c.id) && seenLatest.get(c.id) !== text;
  seenLatest.set(c.id, text);
  return h("div", { class: `latest${fresh ? " fresh" : ""}`, title: text }, text);
}

// A spec that just went from active to done shows a check in the panel for a moment.
let prevActive = new Set<string>();
let justDone: { id: string; until: number } | null = null;
// S-4: specs built (approved and queued in one press, S-29 v2) while the app is open get one certifying sweep.
let prevApproved: Set<string> | null = null;
const certified = new Map<string, number>();
function trackApproved() {
  const now = new Set(data.cards.filter((c) => c.kind === "spec" && ["approved", "queued"].includes(c.status)).map((c) => c.id));
  if (prevApproved)
    for (const id of now)
      if (!prevApproved.has(id)) {
        certified.set(id, Date.now());
        setTimeout(render, 1450);
      }
  prevApproved = now;
}
function certifying(id: string): boolean {
  return Date.now() - (certified.get(id) ?? 0) < 1400;
}

function trackDone() {
  const now = new Set(data.cards.filter((c) => c.kind === "spec" && c.status === "active").map((c) => c.id));
  for (const id of prevActive) if (!now.has(id) && byId.get(id)?.status === "done") {
    justDone = { id, until: Date.now() + 1500 };
    setTimeout(render, 1550);
  }
  prevActive = now;
  if (justDone && Date.now() > justDone.until) justDone = null;
}

function buildingGroup(): HTMLElement | null {
  const c = data.cards.find((x) => x.kind === "spec" && x.status === "active");
  if (justDone && !c)
    return h(
      "div",
      { class: "group" },
      h("div", { class: "hd" }, h("b", { class: "build" }, "Building")),
      h("div", { class: "item build done-check", onclick: () => panTo(justDone!.id) }, svg(ICON.approved), h("span", { class: "id" }, justDone.id), h("span", { class: "t" }, "Shipped")),
    );
  if (!c) return null;
  const since = activeSince(c);
  const held = stalledOn(c);
  const quiet = quietFor(c);
  if (quiet)
    return h(
      "div",
      { class: "group" },
      h("div", { class: "hd" }, h("b", { class: "quiet" }, `No update from ${worker(c)}`)),
      h("div", { class: "item build quiet", onclick: () => panTo(c.id) }, h("div", { class: "top" }, h("span", { class: "id" }, c.id), h("span", { class: "t" }, c.title)), h("div", { class: "why" }, `Still active, but ${worker(c)} has not updated the board in ${quietLabel(quiet).replace("No update in ", "")}. Its session may have stopped.`)),
    );
  if (held.length)
    return h(
      "div",
      { class: "group" },
      h("div", { class: "hd" }, h("b", { class: "waiting" }, "Waiting on you")),
      h("div", { class: "item build held", onclick: () => panTo(held[0].id) }, h("div", { class: "top" }, h("span", { class: "id" }, c.id), h("span", { class: "t" }, c.title)), h("div", { class: "why" }, `${waitingLabel(held)} before building can go on`)),
    );
  return h(
    "div",
    { class: "group" },
    h("div", { class: "hd" }, h("b", { class: "build" }, svg(SPINNER), "Building"), since ? h("span", { class: "timer", "data-since": since }, elapsed(since)) : null),
    h(
      "div",
      { class: "item build", style: `--d:-${(Date.now() % 2000) / 1000}s`, onclick: () => panTo(c.id) },
      h("div", { class: "top" }, h("span", { class: "id" }, c.id), h("span", { class: "t" }, c.title)),
      progressBar(c, true),
    ),
  );
}

function hasChecks(c: Card): boolean {
  return /##\s*Acceptance checks/.test(c.body);
}

function isOpen(c: Card | undefined): boolean {
  if (!c) return false;
  if (c.kind === "question") return c.status === "open";
  if (c.kind === "spec") return !["approved", "queued", "active", "done", "replaced"].includes(c.status);
  return false;
}

// Cards this card waits on (S-14): open blockers only.
function waitsOn(c: Card): Card[] {
  return linksOf(c, "blocked_by")
    .map((id) => byId.get(id))
    .filter((b): b is Card => isOpen(b));
}

// An active spec held by open questions is not being built: Claude is waiting on the user.
function stalledOn(c: Card): Card[] {
  return c.kind === "spec" && c.status === "active" ? waitsOn(c).filter((q) => q.kind === "question") : [];
}
const waitingLabel = (qs: Card[]) => `Waiting on ${qs.map((q) => q.id).join(", ")}`;

// An active spec Claude has not touched the board about for a while has probably stopped: the
// session ended or moved on without updating it. Shown as quiet rather than building.
const QUIET_MIN = 20;
function quietFor(c: Card): number {
  if (c.kind !== "spec" || c.status !== "active" || stalledOn(c).length) return 0;
  const last = [activeSince(c), data.events.findLast((e) => e.actor === "claude")?.at].filter(Boolean).sort().at(-1);
  if (!last) return 0;
  const mins = Math.floor((Date.now() - Date.parse(last)) / 60000);
  return mins >= QUIET_MIN ? mins : 0;
}
const quietLabel = (mins: number) => `No update in ${mins >= 60 ? `${Math.floor(mins / 60)}h` : `${mins}m`}`;
// Quiet is time-based, so redraw now and then while a spec is active.
setInterval(() => {
  if (!data.cards.some((x) => x.kind === "spec" && x.status === "active")) return;
  if (mouseDown) renderPending = true;
  else render();
  if (discussId) void fetchDiscussion(discussId);
}, 60000);

function blocksOpen(c: Card): Card[] {
  return data.cards.filter((o) => waitsOn(o).some((b) => b.id === c.id));
}

function needsYou(c: Card): boolean {
  return (c.kind === "question" && c.status === "open" && redirectNote(c) === null) || (c.kind === "spec" && c.status === "discussing") || (c.kind === "spec" && waitsOn(c).some((q) => q.kind === "question" && redirectNote(q) === null)) || failingChecks(c).length > 0;
}

// S-13: failing checks from the spec's latest finished run.
function failingChecks(c: Card) {
  const run = data.checks?.[c.id];
  return c.kind === "spec" && run && !run.running ? run.results.filter((r) => !r.pass) : [];
}

// Specs a decision changed (S-12): specs blocked by the question it answers, and specs depending on it.
function changedBy(d: Card): string[] {
  const out = new Set<string>();
  for (const q of linksOf(d, "answers")) {
    const qc = byId.get(q);
    if (qc) for (const s of linksOf(qc, "blocks")) out.add(s);
  }
  for (const c of data.cards) if (linksOf(c, "depends_on").includes(d.id)) out.add(c.id);
  return [...out];
}

// Hierarchy (S-17 requirement 3).
function parentOf(c: Card): string | undefined {
  const pick = (type: string, kind: string) => linksOf(c, type).find((id) => byId.get(id)?.kind === kind);
  if (c.kind === "question") return pick("blocks", "spec");
  if (c.kind === "decision") {
    const q = pick("answers", "question");
    return timelineSpec(q ? byId.get(q) : undefined) ?? q;
  }
  if (c.kind === "spec") return pick("depends_on", "spec");
  return undefined;
}

function buildTree(): Node[] {
  const kids = new Map<string, Card[]>();
  const roots: Card[] = [];
  for (const c of data.cards) {
    if (c.kind === "section" || timelineSpec(c)) continue;
    const p = parentOf(c);
    if (p && byId.has(p) && p !== c.id) {
      if (!kids.has(p)) kids.set(p, []);
      kids.get(p)!.push(c);
    } else if (c.kind === "spec") roots.push(c);
    else roots.push(c);
  }
  const order = (a: Card, b: Card) => {
    const rank = (c: Card) => ({ question: 0, decision: 1, spec: 2, section: 3 })[c.kind];
    return rank(a) - rank(b) || num(a.id) - num(b.id);
  };
  const seen = new Set<string>();
  const make = (c: Card, depth: number): Node => {
    seen.add(c.id);
    const children = (kids.get(c.id) ?? []).filter((k) => !seen.has(k.id)).sort(order).map((k) => make(k, depth + 1));
    return { card: c, depth, children };
  };
  // S-35: a branched spec is drawn right after the done spec it follows.
  const sorted = roots.sort(order);
  const followed = (c: Card) => linksOf(c, "follows").find((id) => sorted.some((r) => r.id === id));
  const placed = sorted.filter((c) => !followed(c));
  for (const c of sorted.filter((c) => followed(c))) {
    let i = placed.findIndex((r) => r.id === followed(c));
    while (i + 1 < placed.length && followed(placed[i + 1]) === followed(c)) i++;
    placed.splice(i + 1, 0, c);
  }
  return placed.map((c) => make(c, 0));
}

// ---------- actions ----------

async function post(path: string, body: object): Promise<string | undefined> {
  let r: Response;
  try {
    r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch (e) {
    logUI("error", `POST ${path}`, `Could not reach the board: ${(e as Error).message}`);
    return "Could not reach the board. Is it still running?";
  }
  // A refused request is logged by the server itself (S-54 req 2).
  if (!r.ok) return (await r.json().catch(() => ({}))).error ?? "Something went wrong";
}

// ---------- diagnostic log (S-54) ----------

// Sends one entry to the project's diagnostic log. Never throws, and never logs its own failure.
function logUI(level: "error" | "warn" | "info", what: string, message: string, card?: string) {
  fetch("/api/log", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ level, what, message: message.slice(0, 2000), card }), keepalive: true }).catch(() => {});
}
window.addEventListener("error", (e) => logUI("error", "page", e.error?.stack ?? `${e.message} (${e.filename}:${e.lineno})`));
window.addEventListener("unhandledrejection", (e) => logUI("error", "page", (e.reason as Error)?.stack ?? String(e.reason)));
// S-54 req 5: a press on a disabled button does nothing visible, so log it with the reason it is
// disabled (its tooltip). Browsers send no click to a disabled button; the pointerdown still lands
// on the page, so look for a disabled button under the pointer.
document.addEventListener(
  "pointerdown",
  (e) => {
    const b = document.elementsFromPoint(e.clientX, e.clientY).find((el) => el instanceof HTMLButtonElement) as HTMLButtonElement | undefined;
    if (!b?.disabled) return;
    const card = b.closest<HTMLElement>("[data-id]")?.dataset.id ?? (b.closest(".sheet") ? openId ?? undefined : undefined);
    logUI("info", `disabled button "${b.textContent?.trim().slice(0, 40) ?? ""}"`, b.title ? `disabled: ${b.title}` : "disabled, no reason shown", card);
  },
  true,
);

// ---------- focus (S-12, S-14) ----------

function focus(ids: string[], src?: HTMLElement) {
  const canvas = document.getElementById("canvas")!;
  canvas.classList.add("focusing");
  src?.closest(".card")?.classList.add("focus-src");
  for (const id of ids) document.querySelector(`[data-id="${id}"]`)?.classList.add("ring");
}
function unfocus() {
  document.getElementById("canvas")?.classList.remove("focusing");
  document.querySelectorAll(".ring, .focus-src").forEach((e) => e.classList.remove("ring", "focus-src"));
}
function panTo(id: string, smooth = true) {
  // S-68: a question that blocks a spec is on its timeline, not the canvas.
  const onSpec = timelineSpec(byId.get(id));
  if (onSpec) return openDiscussion(onSpec, id);
  // A card inside a collapsed section is not on the canvas: open the section first.
  const key = sectionOf.get(id);
  if (!document.querySelector(`[data-id="${id}"]`) && key && collapsed.has(key)) {
    toggleSection(key);
    return requestAnimationFrame(() => panTo(id, smooth));
  }
  const el = document.querySelector(`[data-id="${id}"]`) as HTMLElement | null;
  if (!el) return;
  el.scrollIntoView({ behavior: smooth ? "smooth" : "instant", block: "center", inline: "center" });
  el.classList.remove("flash");
  void el.offsetWidth;
  el.classList.add("flash");
}

// ---------- spotlight (S-18) ----------

// S-31: the bottom-left panel starts open and stays as the user leaves it (D-14).
let panelCollapsed = (() => {
  try {
    return localStorage.getItem("spill.panel") === "collapsed";
  } catch {
    return false;
  }
})();
function togglePanel() {
  panelCollapsed = !panelCollapsed;
  try {
    localStorage.setItem("spill.panel", panelCollapsed ? "collapsed" : "open");
  } catch {}
  render();
}
let spotSeen = "";
const sectionOf = new Map<string, string>();

function spotRole(id: string): { now: boolean; next: number } {
  const f = data.focus;
  const holding = data.cards.some((c) => stalledOn(c).some((q) => q.id === id));
  return { now: holding || !!f?.discussing.includes(id), next: f ? f.next.indexOf(id) + 1 : 0 };
}

function spotItem(id: string, n?: number): HTMLElement {
  const c = byId.get(id);
  return h(
    "div",
    { class: "item spot", onclick: () => panTo(id) },
    n ? h("span", { class: "k" }, String(n)) : null,
    h("span", { class: "id" }, id),
    h("span", { class: "t" }, c?.title ?? ""),
  );
}

function spotClass(c: Card): string {
  const r = spotRole(c.id);
  return r.now ? " spot-now" : r.next ? " spot-next" : "";
}

function spotTag(c: Card): HTMLElement | null {
  const r = spotRole(c.id);
  if (stalledOn(c).length) return h("span", { class: "spot-tag waiting" }, waitingLabel(stalledOn(c)));
  if (quietFor(c)) return h("span", { class: "spot-tag quiet" }, quietLabel(quietFor(c)));
  if (c.kind === "spec" && c.status === "active") return h("span", { class: "spot-tag build" }, h("i", {}), "Building");
  if (r.now) return h("span", { class: "spot-tag now" }, "In discussion");
  if (r.next) return h("span", { class: "spot-tag" }, `Next ${r.next}`);
  return null;
}

// Rejections waiting on Claude (S-19), at the top of the bottom-left panel.
function rejectionsPanel(): HTMLElement | null {
  const r = data.rejections ?? [];
  if (!r.length) return null;
  return h(
    "div",
    { class: "group" },
    h("div", { class: "hd" }, h("b", { class: "rej" }, `Rejected, waiting on ${worker()}`), h("span", {}, String(r.length))),
    r.map((x) =>
      h(
        "div",
        { class: "item rej", title: x.reason, onclick: () => panTo(x.id) },
        h("div", { class: "top" }, h("span", { class: "id" }, x.id), h("span", { class: "t" }, byId.get(x.id)?.title ?? ""), h("span", { class: "a" }, ago(x.at).replace(" ago", ""))),
        x.reason ? h("div", { class: "why" }, x.reason) : null,
      ),
    ),
  );
}

// The spotlight lives in the bottom-left panel. S-31 v2: decisions are not shown there.
// S-28 / S-29 v2: specs waiting for the user's Build, unblocked ones first, oldest first.
const statusSince = (c: Card) => lastStatusEvent(c)?.at ?? firstEvent(c.id)?.at ?? "";
// Specs already showing in the spotlight are not listed again in the groups below it.
function inSpotlight(): Set<string> {
  const f = data.focus;
  return new Set(f ? [...(data.cards.some((c) => c.kind === "spec" && c.status === "active") ? [] : f.discussing), ...f.next] : []);
}
function pendingSpecs(): Card[] {
  const since = statusSince;
  const blockers = (c: Card) => waitsOn(c).filter((q) => q.kind === "question");
  const shown = inSpotlight();
  const pending = data.cards
    .filter((c) => c.kind === "spec" && ["draft", "discussing", "approved"].includes(c.status) && !shown.has(c.id))
    .sort((a, b) => Number(blockers(a).length > 0) - Number(blockers(b).length > 0) || since(a).localeCompare(since(b)));
  return pending;
}
function pendingGroup(): HTMLElement | null {
  const since = statusSince;
  const blockers = (c: Card) => waitsOn(c).filter((q) => q.kind === "question");
  const specs = pendingSpecs();
  if (!specs.length) return null;
  return h(
    "div",
    { class: "group" },
    h("div", { class: "hd" }, h("b", { class: "pend" }, "Pending approval"), h("span", {}, `All ${specs.length}`)),
    specs.slice(0, 3).map((c) => {
      const q = blockers(c);
      const at = since(c);
      return h(
        "div",
        { class: `item pend${q.length ? " blocked" : ""}`, onmouseenter: () => focus([c.id]), onmouseleave: unfocus, onclick: () => panTo(c.id) },
        h("span", { class: "id" }, c.id),
        h("span", { class: "t" }, c.title),
        q.length ? h("span", { class: "a q" }, svg(ICON.lock), q[0].id) : at ? h("span", { class: "a" }, ago(at).replace(" ago", "")) : null,
      );
    }),
  );
}
// S-75: the build's steps as a bar and "Step n of m: what" (the next step not done).
function stepsLine(c: Card): HTMLElement | null {
  const items = data.todos?.[c.id]?.items ?? [];
  if (!items.length) return progressBar(c, true);
  const done = items.filter((x) => x.done).length;
  const next = items.findIndex((x) => !x.done);
  return h(
    "div",
    { class: "steps" },
    h("div", { class: "bar" }, h("i", { style: `width:${Math.round((done / items.length) * 100)}%;--d:-${(Date.now() % 2000) / 1000}s` })),
    h("span", { class: "sub" }, next < 0 ? `All ${items.length} steps done` : `Step ${next + 1} of ${items.length}: ${items[next].text}`),
  );
}

// S-75: the agent Spill runs for this board: working (with Stop), waiting on you, idle or failed.
function agentBlock(a: AgentStatus): HTMLElement {
  const label = { working: "working", waiting: "waiting on you", idle: "idle", failed: "failed" }[a.state];
  // The spec it is on now: it may have started one since its state was written.
  const many = (data.agents?.length ?? 0) > 1;
  const spec = (a.state === "working" ? data.cards.find((c) => c.kind === "spec" && c.status === "active" && ((c.agent && named(c.agent) === named(a.agent)) || (!c.agent && !many))) : undefined) ?? (a.spec ? byId.get(a.spec) : undefined);
  const task = a.task ? data.tasks?.find((t) => t.id === a.task) : undefined;
  const q = a.question ? byId.get(a.question) : undefined;
  const body =
    a.state === "working"
      ? spec
        ? h(
            "div",
            { class: "item build", style: `--d:-${(Date.now() % 2000) / 1000}s`, onclick: () => panTo(spec.id) },
            h("div", { class: "top" }, h("span", { class: "id" }, spec.id), h("span", { class: "t" }, spec.title)),
            stepsLine(spec),
          )
        : task
          ? h("div", { class: "box", onclick: () => openSheet(task.spec, true) }, h("span", { class: "t" }, task.text), h("span", { class: "sub" }, `${task.id} from ${named(task.from)}, under ${task.spec}`))
          : h("div", { class: "box" }, h("span", { class: "t" }, "Reading what happened on the board"))
      : a.state === "waiting"
        ? h("div", { class: "box", onclick: () => q && panTo(q.id) }, h("span", { class: "t" }, q ? `${q.id} ${q.title}` : "A question"), h("span", { class: "sub" }, `Answer it and ${named(a.agent)} carries on`))
        : a.state === "failed"
          ? h("div", { class: "box" }, h("span", { class: "t" }, a.error || "It stopped with an error"), h("span", { class: "sub" }, "It starts again on your next action"))
          : h("span", { class: "sub" }, a.stopped ? "Stopped. Starts on your next Build, answer or message" : "Starts on your next Build, answer or message");
  const stop =
    a.state === "working"
      ? h(
          "button",
          {
            class: "stop",
            onclick: async (ev: Event) => {
              ev.stopPropagation();
              const err = await post("/api/agent/stop", { agent: a.agent });
              if (err) logUI("error", "agent stop", err);
            },
          },
          "Stop",
        )
      : null;
  return h("div", { class: `agent-state ${a.state}` }, h("div", { class: "top" }, agentDot(a.agent), h("b", {}, named(a.agent)), h("span", { class: "st" }, label), stop), body);
}

// S-76: one block per agent that is doing something, or the default's block when none is.
function agentGroup(): HTMLElement | null {
  const all = data.agents ?? [];
  if (!all.length) return null;
  const busy = all.filter((a) => a.state !== "idle");
  const shown = busy.length ? busy : [[...all].sort((a, b) => b.at.localeCompare(a.at))[0]];
  return h("div", { class: "agent-list" }, shown.map(agentBlock));
}

function spotlightPanel(): HTMLElement | null {
  const agent = agentGroup();
  const rest = spotlightRest();
  if (!agent) return rest;
  return h("div", { class: "group" }, agent, rest);
}

function spotlightRest(): HTMLElement | null {
  const f = data.focus;
  // A working or waiting agent's block already shows the active spec and what holds it.
  const building = (data.agents ?? []).some((a) => a.state === "working" || a.state === "waiting") ? null : buildingGroup();
  if (!f) return building;
  return h(
    "div",
    { class: "group" },
    ...(building ? [building] : [h("div", { class: "hd" }, f.discussing.length || f.note ? h("b", { class: "now" }, h("i", {}), "Discussing") : h("b", {}, "Spotlight")), ...f.discussing.map((id) => spotItem(id)), f.note ? h("div", { class: "note" }, f.note) : null]),
    f.next.length ? h("div", { class: "hd sub" }, h("b", { class: "now" }, "Up next in the spotlight")) : null,
    f.next.map((id, i) => spotItem(id, i + 1)),
  );
}

// S-31: queued specs in the order Build was pressed, and the latest shipped specs.
function queuedSpecs(): Card[] {
  const shown = inSpotlight();
  return data.cards.filter((c) => c.kind === "spec" && c.status === "queued" && !shown.has(c.id)).sort((a, b) => statusSince(a).localeCompare(statusSince(b)));
}
function builtSpecs(): Card[] {
  return data.cards.filter((c) => c.kind === "spec" && c.status === "done").sort((a, b) => statusSince(b).localeCompare(statusSince(a)));
}
const openQuestions = () => data.cards.filter((c) => c.kind === "question" && c.status === "open" && redirectNote(c) === null);

function upNextGroup(): HTMLElement | null {
  const specs = queuedSpecs();
  if (!specs.length) return null;
  return h(
    "div",
    { class: "group" },
    h("div", { class: "hd" }, h("b", {}, "Up next"), specs.length > 3 ? h("span", {}, `All ${specs.length}`) : null),
    specs.slice(0, 3).map((c, i) => h("div", { class: "item queued", onclick: () => panTo(c.id) }, h("span", { class: "k" }, String(i + 1)), h("span", { class: "id" }, c.id), h("span", { class: "t" }, c.title))),
  );
}
function lastBuiltGroup(): HTMLElement | null {
  const specs = builtSpecs();
  if (!specs.length) return null;
  return h(
    "div",
    { class: "group" },
    h("div", { class: "hd" }, h("b", { class: "built" }, "Last built"), specs.length > 3 ? h("span", {}, `All ${specs.length}`) : null),
    specs.slice(0, 3).map((c) => {
      const at = statusSince(c);
      return h("div", { class: "item built", onclick: () => panTo(c.id) }, svg(CHIP.built), h("span", { class: "id" }, c.id), h("span", { class: "t" }, c.title), at ? h("span", { class: "a" }, ago(at).replace(" ago", "")) : null);
    }),
  );
}
const CHIP = {
  rejected: `<svg width="12" height="12" viewBox="0 0 12 12"><circle cx="6" cy="6" r="5" fill="none" stroke="var(--red-text)" stroke-width="1.4"/><path d="M4.2 4.2l3.6 3.6M7.8 4.2l-3.6 3.6" stroke="var(--red-text)" stroke-width="1.4" stroke-linecap="round"/></svg>`,
  held: `<svg width="12" height="12" viewBox="0 0 12 12"><circle cx="6" cy="6" r="4.6" fill="none" stroke="var(--amber)" stroke-width="1.6"/><path d="M4.6 4v4M7.4 4v4" stroke="var(--amber-text)" stroke-width="1.4" stroke-linecap="round"/></svg>`,
  quiet: `<svg width="12" height="12" viewBox="0 0 12 12"><circle cx="6" cy="6" r="4.6" fill="none" stroke="var(--faint)" stroke-width="1.6" stroke-dasharray="1.8 1.6"/></svg>`,
  spot: `<svg width="12" height="12" viewBox="0 0 12 12"><circle cx="6" cy="6" r="4.5" fill="none" stroke="var(--indigo)" stroke-width="1.4"/><circle cx="6" cy="6" r="2" fill="var(--indigo)"/></svg>`,
  question: `<svg width="12" height="12" viewBox="0 0 12 12"><circle cx="6" cy="6" r="5" fill="var(--amber)"/><path d="M4.6 4.7a1.5 1.5 0 1 1 2 1.4c-.4.2-.6.5-.6.9" fill="none" stroke="var(--on-color)" stroke-width="1.2" stroke-linecap="round"/><circle cx="6" cy="8.7" r=".7" fill="var(--on-color)"/></svg>`,
  pending: `<svg width="12" height="12" viewBox="0 0 12 12"><circle cx="6" cy="6" r="4.5" fill="none" stroke="var(--amber-text)" stroke-width="1.4" stroke-dasharray="2 1.6"/></svg>`,
  queued: `<svg width="12" height="12" viewBox="0 0 12 12"><path d="M3 2.5l4 3.5-4 3.5M7 2.5l3 3.5-3 3.5" fill="none" stroke="var(--text-2)" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  built: `<svg width="12" height="12" viewBox="0 0 12 12"><circle cx="6" cy="6" r="5" fill="var(--green-strong)"/><path d="M3.8 6.2l1.5 1.5 3-3.2" fill="none" stroke="var(--on-color)" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
};

// S-31: one chip per group with something in it, at the top of the panel; collapsed, it is the whole panel.
function countsRow(): HTMLElement {
  const chip = (cls: string, icon: string, n: number | string, title: string) => h("span", { class: `chip ${cls}`, title }, svg(icon), h("span", {}, String(n)));
  const active = data.cards.find((x) => x.kind === "spec" && x.status === "active");
  const held = active ? stalledOn(active) : [];
  const quiet = active ? quietFor(active) : 0;
  const f = data.focus;
  const spot = f ? f.discussing.length + f.next.length : 0;
  const rejections = data.rejections?.length ?? 0;
  const chips = [
    rejections ? chip("rej", CHIP.rejected, rejections, `Rejected, waiting on ${worker()}`) : null,
    active
      ? held.length
        ? chip("held", CHIP.held, held[0].id, `${active.id}: ${waitingLabel(held)}`)
        : quiet
          ? chip("quiet", CHIP.quiet, quietLabel(quiet).replace("No update in ", ""), `${active.id}: ${quietLabel(quiet)}`)
          : chip("build", SPINNER, 1, `Building ${active.id}`)
      : null,
    spot ? chip("spot", CHIP.spot, spot, "In the spotlight") : null,
    openQuestions().length ? chip("q", CHIP.question, openQuestions().length, "Open questions waiting on you") : null,
    pendingSpecs().length ? chip("pend", CHIP.pending, pendingSpecs().length, "Pending approval") : null,
    queuedSpecs().length ? chip("queued", CHIP.queued, queuedSpecs().length, "Up next: queued to build") : null,
    builtSpecs().length ? chip("built", CHIP.built, builtSpecs().length, "Built") : null,
  ];
  return h(
    "div",
    { class: "counts", onclick: () => panelCollapsed && togglePanel() },
    h("div", { class: "chips" }, chips),
    h("button", { class: "fold", title: panelCollapsed ? "Expand" : "Collapse", onclick: (e: Event) => (e.stopPropagation(), togglePanel()) }, svg(ICON.chev)),
  );
}

// ---------- cards ----------

// S-13: results come from Claude through spill.checks (D-4). Clicking opens the viewer at Acceptance checks.
function checkRow(c: Card): HTMLElement | null {
  const run = data.checks?.[c.id];
  if (c.kind !== "spec" || (!hasChecks(c) && !run)) return null;
  const open = () => openSheet(c.id, false, "checks");
  if (!run) return h("div", { class: "checks" }, h("i", { class: "dot", style: "background:var(--line)" }), "No checks run");
  if (run.running) return h("div", { class: "checks run", onclick: open }, h("i", { class: "dot running" }), "Running checks", h("span", { class: "sp" }), h("span", {}, ago(run.at)));
  const failed = run.results.filter((r) => !r.pass);
  return h(
    "div",
    { class: `checks ${failed.length ? "fail" : "pass"}`, onclick: open, title: "Open the acceptance checks" },
    h("i", { class: "dot" }),
    h("span", { class: "count" }, `${run.results.length - failed.length} of ${run.results.length} checks`),
    failed.length ? h("span", { class: "failed" }, `${failed[0].name} failed`) : null,
    h("span", { class: "sp" }),
    failed.length ? fixButton(c, failed.map((r) => r.name)) : h("span", { class: "at" }, ago(run.at)),
  );
}

// S-25: a tiny Fix button posts "Fix failing check: <name>" comments for Claude. It reads Sent while a
// fix comment for those checks is newer than the latest run.
function fixSent(c: Card, names: string[]): boolean {
  const run = data.checks?.[c.id];
  if (!run) return false;
  const asked = data.events.filter((e) => e.card === c.id && e.action === "comment" && e.actor === "user" && e.at > run.at).map((e) => e.detail ?? "");
  return names.every((n) => asked.some((d) => d.split("\n").includes(`Fix failing check: ${n}`)));
}
function fixButton(c: Card, names: string[]): HTMLElement {
  const sent = fixSent(c, names);
  const b = h("button", { class: "fix", disabled: sent, title: sent ? `Sent to ${worker(c)}` : `Ask ${worker(c)} to fix ${names.length > 1 ? "these checks" : "this check"}` }, sent ? "Sent" : "Fix") as HTMLButtonElement;
  b.onclick = async (ev) => {
    ev.stopPropagation();
    b.disabled = true;
    b.textContent = "Sent";
    const e = await post(`/api/cards/${c.id}/comment`, { text: names.map((n) => `Fix failing check: ${n}`).join("\n") });
    if (e) {
      b.disabled = false;
      b.textContent = "Fix";
      b.title = e;
    }
  };
  return b;
}

function checksBox(c: Card): HTMLElement | null {
  const run = data.checks?.[c.id];
  if (!run) return null;
  const failed = run.results.filter((r) => !r.pass).length;
  return h(
    "div",
    { class: "checkbox" },
    h("div", { class: "hd" }, h("b", {}, "Checks"), h("span", { class: "sp" }), h("span", {}, run.running ? `Running, started ${ago(run.at)}` : `${failed ? `${failed} failing` : `${run.results.length} passing`}, ${ago(run.at)}`)),
    run.results.map((r) => h("div", { class: `r ${r.pass ? "pass" : "fail"}` }, h("i", { class: "dot" }), h("span", { class: "n" }, r.name), r.detail ? h("span", { class: "d" }, r.detail) : null, ...(!r.pass && !run.running ? [fixButton(c, [r.name])] : []))),
  );
}

// S-14 requirement 5: once every blocker is resolved, the card shows "Ready" until the user clicks it away.
const readySeen: Set<string> = (() => {
  try {
    return new Set(JSON.parse(localStorage.getItem("spill.ready") ?? "[]"));
  } catch {
    return new Set();
  }
})();
function isReady(c: Card): boolean {
  const blockers = linksOf(c, "blocked_by");
  return c.kind === "spec" && ["draft", "discussing"].includes(c.status) && blockers.length > 0 && !waitsOn(c).length && !readySeen.has(c.id);
}
function dismissReady(id: string) {
  readySeen.add(id);
  try {
    localStorage.setItem("spill.ready", JSON.stringify([...readySeen]));
  } catch {}
  render();
}

function blockMarkers(c: Card): HTMLElement | null {
  // S-68: open questions show as the card's Question and Design badges instead.
  const waits = waitsOn(c).filter((b) => b.kind !== "question");
  const blocks = blocksOpen(c);
  const ready = isReady(c);
  if (!waits.length && !blocks.length && !ready) return null;
  return h(
    "div",
    { class: "foot" },
    ready
      ? h("span", { class: "pill ready", title: `Unblocked: ${linksOf(c, "blocked_by").join(", ")} resolved. Click to dismiss.`, onclick: () => dismissReady(c.id) }, "Ready")
      : null,
    waits.map((b) =>
      h(
        "span",
        {
          class: "waits",
          onmouseenter: (e: Event) => focus([b.id], e.currentTarget as HTMLElement),
          onmouseleave: unfocus,
          onclick: () => panTo(b.id),
        },
        svg(ICON.lock),
        `Waits on ${b.id}`,
      ),
    ),
    h("span", { class: "sp" }),
    blocks.length
      ? h(
          "span",
          {
            class: "pill blocks",
            onmouseenter: (e: Event) => focus(blocks.map((b) => b.id), e.currentTarget as HTMLElement),
            onmouseleave: unfocus,
          },
          `Blocks ${blocks.length}`,
        )
      : null,
  );
}

// S-68: what a spec waits on from you; a click opens its discussion at the first of them.
function waitBadges(c: Card): HTMLElement[] {
  const w = specWaits(c);
  const badge = (kind: string, qs: Card[]) =>
    h("button", { class: `wbadge ${kind}`, title: qs.map((q) => `${q.id}: ${q.title}`).join("\n"), onclick: (e: Event) => (e.stopPropagation(), openDiscussion(c.id, qs[0].id)) }, h("i", {}), kind === "design" ? "Design" : qs.length > 1 ? `${qs.length} Questions` : "Question");
  return [w.questions.length ? badge("question", w.questions) : null, w.designs.length ? badge("design", w.designs) : null].filter((x): x is HTMLElement => !!x);
}

// S-76, S-74: the agent that builds a spec, was given it, or drafted it. Its state is the status beside it.
function agentPill(c: Card): HTMLElement | null {
  if (["done", "replaced", "rejected"].includes(c.status)) return null;
  const first = c.status === "draft" && !c.agent ? firstEvent(c.id) : null;
  const who = c.agent ?? (c.status === "active" ? workerOf(c) : first?.actor === "claude" ? (first.agent ?? "Agent") : undefined);
  if (!who) return null;
  return h("span", { class: "agent-pill", title: `${named(who)} ${c.status === "active" ? "is building it" : first ? "drafted it" : "was given it"}` }, agentDot(who), named(who));
}

// S-76: tasks a lead agent handed to other agents under this spec.
function tasksBox(c: Card): HTMLElement | null {
  const ts = (data.tasks ?? []).filter((t) => t.spec === c.id);
  if (!ts.length) return null;
  const label = { queued: "queued", working: "working", finished: "finished", failed: "failed" };
  return h(
    "div",
    { class: "taskbox" },
    h("div", { class: "hd" }, h("b", {}, "Agent tasks")),
    ts.map((t) =>
      h(
        "div",
        { class: `task ${t.state}` },
        h("div", { class: "top" }, agentDot(t.agent), h("b", {}, named(t.agent)), h("span", { class: "st" }, label[t.state]), h("span", { class: "sp" }), h("span", { class: "from" }, `${t.id} from ${named(t.from)}`)),
        h("div", { class: "t" }, t.text),
        t.result ? h("div", { class: "res" }, `Result: ${t.result}`) : null,
      ),
    ),
  );
}

function provenance(c: Card): string | null {
  const e = firstEvent(c.id);
  if (!e) return null;
  const who = e.actor === "claude" ? named(e.agent) : "you";
  const verb = c.kind === "question" ? "Asked by" : c.kind === "decision" ? "Recorded by" : e.actor === "claude" ? "Drafted by" : "Added by";
  // S-76: who gave the spec to the agent building it.
  const assign = [...data.events].reverse().find((x) => x.card === c.id && x.action === "assign");
  const by = assign ? ` Assigned to ${named(assign.to)} by ${assign.actor === "claude" ? named(assign.agent) : "you"}.` : "";
  return `${verb} ${who}, ${ago(e.at)}.${by}`.replace(/\.$/, "");
}

function lastStatusEvent(c: Card) {
  return [...data.events].reverse().find((e) => e.card === c.id && e.action === "status");
}

// `draft` is the side sheet comment box: text there is the reject reason, with no second field.
function specActions(c: Card, draft?: () => string): HTMLElement | null {
  if (!["draft", "discussing", "approved", "queued"].includes(c.status)) return null;
  const wrap = h("div", { class: "actions-wrap", style: "display:flex;flex-direction:column;gap:6px" });
  const err = h("div", { class: "err" });
  // S-29 v2 (D-45): one button, Build, approves and queues; Reject stays until the build starts.
  const approve = h("button", { class: "btn primary" }, "Build") as HTMLButtonElement;
  const reject = h("button", { class: "btn danger" }, "Reject") as HTMLButtonElement;
  // S-21: open questions must be answered before Build.
  const openQs = waitsOn(c).filter((b) => b.kind === "question");
  if (openQs.length) {
    approve.disabled = true;
    approve.title = "Answer the open questions first";
  }
  approve.onclick = async () => {
    approve.disabled = reject.disabled = true;
    const e = await post(`/api/cards/${c.id}/build`, {});
    if (e) {
      err.textContent = e;
      approve.disabled = reject.disabled = false;
    } else if (openId === c.id) closeSheet(); // S-22 req 8
  };
  reject.onclick = async () => {
    const reason = draft?.().trim();
    if (reason) {
      approve.disabled = reject.disabled = true;
      const e = await post(`/api/cards/${c.id}/reject`, { reason });
      if (e) {
        err.textContent = e;
        approve.disabled = reject.disabled = false;
      } else {
        commentDraft = "";
        if (openId === c.id) closeSheet();
      }
      return;
    }
    // S-41: a three-line box that grows as you type, with Reject below it.
    const input = h("textarea", { placeholder: "Why reject it?", rows: "3" }) as HTMLTextAreaElement;
    const confirm = h("button", { class: "btn danger", disabled: "" }, "Reject") as HTMLButtonElement;
    const send = async () => {
      if (!input.value.trim()) return;
      confirm.disabled = true;
      const e = await post(`/api/cards/${c.id}/reject`, { reason: input.value.trim() });
      if (e) {
        err.textContent = e;
        confirm.disabled = false;
      } else if (openId === c.id) closeSheet(); // S-22 req 8
    };
    const grow = () => {
      input.style.height = "auto";
      input.style.height = `${Math.min(input.scrollHeight + 2, 200)}px`;
    };
    confirm.onclick = send;
    input.oninput = () => {
      confirm.disabled = !input.value.trim();
      grow();
    };
    input.onkeydown = (ev) => {
      if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
        ev.preventDefault();
        send();
      }
      if (ev.key === "Escape") render();
    };
    wrap.replaceChildren(h("div", { class: "reason reject" }, input, h("div", { class: "row" }, confirm)), err);
    input.focus();
  };
  wrap.append(
    h("div", { class: "actions" }, c.status === "queued" ? null : approve, reject),
    ...(openQs.length
      ? [h("div", { class: "gate" }, "Answer ", openQs.flatMap((q, i) => [i ? (i === openQs.length - 1 ? " and " : ", ") : "", h("button", { class: "qid", onclick: () => panTo(q.id) }, q.id)]), " to build")]
      : []),
    err,
  );
  return wrap;
}

// S-24 req 6: open questions blocking this spec, for the header badge.

// S-5: the latest revert, while the spec has not been approved again since.
function revertNote(c: Card): { reason: string; at: string } | null {
  if (c.kind !== "spec" || !["draft", "discussing"].includes(c.status)) return null;
  const evs = data.events.filter((e) => e.card === c.id && e.action === "status");
  const i = evs.findLastIndex((e) => /\(reverted\)/.test(e.detail ?? ""));
  if (i < 0 || evs.slice(i + 1).some((e) => /-> (approved|queued)/.test(e.detail ?? ""))) return null;
  return { reason: (evs[i].detail ?? "").replace(/^.*?\(reverted\):?\s*/, ""), at: evs[i].at };
}

// S-5: Revert in the side sheet for approved, active and done specs. Comment box text is the reason.
function revertAction(c: Card, draft: () => string): HTMLElement | null {
  // S-33 / D-16: a done spec is updated, not reverted.
  if (c.kind !== "spec" || !["approved", "queued", "active"].includes(c.status)) return null;
  const err = h("div", { class: "err" });
  const btn = h("button", { class: "btn" }, "Revert") as HTMLButtonElement;
  btn.title = "Take this spec back to discussing. Text in the comment box becomes the reason.";
  btn.onclick = async () => {
    btn.disabled = true;
    const e = await post(`/api/cards/${c.id}/revert`, { reason: draft().trim() });
    if (e) {
      err.textContent = e;
      btn.disabled = false;
    } else commentDraft = "";
  };
  return h("div", { style: "display:flex;flex-direction:column;gap:6px" }, h("div", { class: "actions" }, btn), err);
}

function commentCount(c: Card): number {
  return (c.comments.match(/^- /gm) ?? []).length;
}
// S-10: what hangs off a spec in the Branches column, by kind.
function branches(c: Card) {
  const under = (p: string, kind: string) => data.cards.filter((k) => k.kind === kind && parentOf(k) === p);
  const qs = under(c.id, "question");
  return { open: qs.filter(isOpen), decisions: qs.flatMap((q) => under(q.id, "decision")), specs: under(c.id, "spec") };
}
// S-46: a design question links to the designs of the spec it signs off, in the viewer (or to an
// outside board link in older questions).
function designLink(c: Card): HTMLElement | null {
  if (!c.design) return null;
  const spec = linksOf(c, "blocks")[0];
  if (spec && designsOf(spec).length)
    return h("button", { class: "opendesign", onclick: (e: Event) => (e.stopPropagation(), openDesigns(spec, variantsOf(spec).length ? "board" : "one")) }, "Open designs");
  const url = designBoards(c)[0];
  return url ? h("a", { class: "opendesign", href: url, target: "_blank", onclick: (e: Event) => e.stopPropagation() }, "Open design") : null;
}
function designBoards(c: Card): string[] {
  return [...new Set(c.body.match(/https?:\/\/(?:[\w-]+\.)*(?:paper\.design|figma\.com)\/[^\s)>\]]*/g) ?? [])];
}
function sectionChip(c: Card): HTMLElement | null {
  const secs = data.cards.filter((k) => k.kind === "section");
  const i = secs.findIndex((k) => k.id === c.section);
  if (i < 0) return null;
  return h("span", { class: "secchip", title: secs[i].title }, h("i", { style: `background:${SECTION_COLORS[i % SECTION_COLORS.length]}` }), h("span", {}, secs[i].title));
}
function branchChips(c: Card): HTMLElement | null {
  const b = branches(c);
  const chip = (cards: Card[], label: string, cls = "") =>
    cards.length
      ? h(
          "span",
          {
            class: `bchip${cls}`,
            onmouseenter: (e: Event) => focus(cards.map((k) => k.id), e.currentTarget as HTMLElement),
            onmouseleave: unfocus,
            onclick: (e: Event) => (e.stopPropagation(), panTo(cards[0].id)),
          },
          h("b", {}, String(cards.length)),
          label,
        )
      : null;
  const chips = [chip(b.open, "open", " amber"), chip(b.decisions, b.decisions.length === 1 ? "decision" : "decisions"), chip(b.specs, b.specs.length === 1 ? "child spec" : "child specs")].filter(Boolean);
  return chips.length ? h("div", { class: "bchips" }, chips) : null;
}
function specFacts(c: Card): HTMLElement[] {
  const row = (k: string, v: string) => h("div", { class: "row" }, h("span", { class: "k" }, k), h("span", {}, v));
  const reqs = requirementsCount(c);
  if (["draft", "discussing"].includes(c.status)) {
    const waits = waitsOn(c);
    return [
      ...(reqs ? [row("Scope", `${reqs} requirement${reqs === 1 ? "" : "s"}`)] : []),
      ...(waits.length ? [row("Blocked", `by ${waits.map((w) => w.id).join(", ")}`)] : []),
    ];
  }
  if (c.status === "replaced") {
    const removed = filesOf(c).filter((f) => f.change === "removed").length;
    const decided = branches(c).decisions.length;
    return [
      ...(removed ? [row("Removed", `${removed} file${removed === 1 ? "" : "s"}`)] : []),
      ...(decided ? [row("Kept", `${decided} decision${decided === 1 ? "" : "s"}`)] : []),
    ];
  }
  if (["approved", "queued", "done"].includes(c.status)) {
    const decided = branches(c).decisions.length;
    return [
      ...(reqs ? [row(c.status === "done" ? "Produced" : "Scope", c.status === "done" ? `${reqs} of ${reqs} requirements` : `${reqs} requirement${reqs === 1 ? "" : "s"}`)] : []),
      ...(decided ? [row("Decided", `${decided} rule${decided === 1 ? "" : "s"}`)] : []),
    ];
  }
  return [];
}
// S-29 v2 req 7: what settled the spec ("Ready: all questions answered"), and who pressed Build.
function readyNote(c: Card): string | null {
  const evs = data.events.filter((e) => e.card === c.id && (e.action === "status" || e.action === "ready"));
  const r = evs.findLast((e) => e.action === "ready");
  if (!r || evs.slice(evs.indexOf(r) + 1).some((e) => e.action === "status" && !/-> queued/.test(e.detail ?? ""))) return null;
  return (r.detail ?? "").replace(/^Ready to build: /, "Ready: ");
}
function approvalNote(c: Card): string | null {
  const evs = data.events.filter((e) => e.card === c.id && e.action === "status");
  const ready = readyNote(c);
  if (c.status === "queued") {
    const q = evs.findLast((e) => /-> queued/.test(e.detail ?? ""));
    if (q) return `${ready ? `${ready}. ` : ""}Built by you, ${ago(q.at)}`;
  }
  // A card left approved by v1 of S-29.
  const a = evs.findLast((e) => /-> approved/.test(e.detail ?? ""));
  if (c.status === "approved" && a) return `${a.actor === "auto" ? "Auto-approved" : "Approved by you"}, ${ago(a.at)}; press Build`;
  return ready;
}
function specCard(c: Card): HTMLElement {
  const isNewDraft = c.status === "draft" && isNew(c);
  const icon = ICON[(c.status === "queued" ? "approved" : c.status) as keyof typeof ICON] ?? ICON.draft;
  let status: HTMLElement;
  if (c.status === "approved" || c.status === "queued")
    status = h("span", { class: "seal" }, svg(`<svg width="14" height="14" viewBox="0 0 14 14"><circle cx="7" cy="7" r="6.5" fill="var(--on-color)"/><path d="M4.3 7.2l1.8 1.8 3.6-3.8" fill="none" stroke="var(--green-strong)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`), c.status === "queued" ? "Queued" : "Approved");
  else if (isNewDraft) status = h("span", { class: "pill", style: "background:var(--indigo-bg);color:var(--indigo-text)" }, h("i", { class: "dot", style: "background:var(--indigo)" }), "New");
  else if (stalledOn(c).length) status = h("span", { class: "status held" }, waitingLabel(stalledOn(c)));
  else if (updateOf(c)) status = h("span", { class: "status upd" }, "Update requested");
  else if (quietFor(c)) status = h("span", { class: "status quiet" }, quietLabel(quietFor(c)));
  else if (c.status === "active")
    status = h("span", { class: "status building" }, "Building", h("span", { class: "dots" }, h("i", { style: phase(1200) }), h("i", { style: phase(1200) }), h("i", { style: phase(1200) })));
  else if (c.status === "replaced") status = h("span", { class: "status replaced" }, linksOf(c, "replaced_by").length ? `Replaced by ${linksOf(c, "replaced_by")[0]}` : "Replaced");
  else if (c.status === "draft") status = h("span", { class: "status" }, firstEvent(c.id) && firstEvent(c.id)!.actor !== "claude" ? "Draft by you" : "Draft");
  else
    status = h(
      "span",
      { class: "status", style: c.status === "active" ? "color:var(--text);font-weight:600" : c.status === "discussing" ? "color:var(--amber-text);font-weight:600" : "" },
      SPEC_STATUS_LABEL[c.status] ?? c.status,
    );

  const st = lastStatusEvent(c);
  const facts = specFacts(c);
  const rev = revertNote(c);
  if (rev) facts.unshift(h("div", { class: "row reverted" }, h("span", { class: "k" }, "Reverted"), h("span", {}, `${rev.reason || "No reason given"}, ${ago(rev.at)}`)));
  if (c.status === "rejected" && st?.detail?.includes(": "))
    facts.push(h("div", { class: "row" }, h("span", { class: "k" }, "Reason"), h("span", {}, st.detail.split(": ").slice(1).join(": "))));

  let foot: string | null = provenance(c);
  const active = c.status === "active";
  const since = active ? activeSince(c) : undefined;
  if (since) foot = `Started ${ago(since)}`;
  if (st && c.status === "rejected" && st.actor === "user") foot = `Rejected by you, ${ago(st.at)}`;
  if (["approved", "queued"].includes(c.status)) foot = approvalNote(c) ?? foot;
  else if (["draft", "discussing"].includes(c.status) && !waitsOn(c).some((q) => q.kind === "question")) foot = readyNote(c) ?? foot;
  if (rev) foot = `Reverted by you, ${ago(rev.at)}`;
  const boards = designBoards(c);

  return h(
    "div",
    {
      class: `card spec s-${c.status}${stalledOn(c).length ? " held" : quietFor(c) ? " quiet" : updateOf(c) ? " upd" : ""}${c.status === "queued" ? " s-approved" : ""}${["approved", "queued"].includes(c.status) && certifying(c.id) ? " certify" : ""}${isNewDraft ? " is-new" : ""}${Date.now() - (entered.get(c.id) ?? 0) < 600 ? " entering" : ""}${spotClass(c)}`,
      "data-id": c.id,
      // A redraw mid-sweep continues it rather than restarting.
      style: active ? phase(2400) : ["approved", "queued"].includes(c.status) && certifying(c.id) ? `--cd:-${Date.now() - certified.get(c.id)!}ms` : undefined,
      onmouseenter: isNewDraft ? () => markSeen(c.id) && setTimeout(render, 0) : undefined,
    },
    spotTag(c),
    h(
      "div",
      { class: "head" },
      active && !stalledOn(c).length && !quietFor(c) ? svg(SPINNER.replace('width="12" height="12"', 'width="16" height="16"')) : svg(icon),
      h("span", { class: "id" }, c.id),
      sectionChip(c),
      linksOf(c, "follows").length ? h("span", { class: "follows", onclick: (e: Event) => (e.stopPropagation(), panTo(linksOf(c, "follows")[0])) }, `Follows ${linksOf(c, "follows")[0]}`) : null,
      c.status === "discussing" && commentCount(c) ? h("span", { class: "ccount", title: "Comments" }, svg(MSG_ICON.replace('width="16" height="16"', 'width="12" height="12"')), String(commentCount(c))) : null,
      h("span", { class: "sp" }),
      status,
      agentPill(c),
      waitBadges(c),
      verTag(c),
    ),
    h("div", { style: "display:flex;flex-direction:column;gap:4px" }, h("div", { class: "title" }, c.title), active ? latestLine(c) : whyLine(c) ? h("div", { class: "why" }, whyLine(c)) : null),
    active ? buildProgress(c) : facts.length ? h("div", { class: "facts" }, facts.slice(0, 3)) : null,
    specActions(c),
    branchChips(c),
    blockMarkers(c),
    foot || boards.length || designsOf(c.id).length
      ? h(
          "div",
          { class: "foot" },
          foot ? h("span", {}, foot) : null,
          h("span", { class: "sp" }),
          designsChip(c),
          boards.length ? h("a", { class: "boards", href: boards[0], target: "_blank", title: boards.join("\n"), onclick: (e: Event) => e.stopPropagation() }, `${boards.length} board${boards.length === 1 ? "" : "s"}`) : null,
        )
      : null,
    checkRow(c),
  );
}

// S-20: an answer in progress lives here so live redraws keep it.
const answerDrafts = new Map<string, { pick?: string; picks?: string[]; text: string; focused?: boolean; error?: string }>();
const answerSending = new Set<string>();

function answerForm(c: Card, opts: { letter: string; text: string }[]): HTMLElement {
  const d = answerDrafts.get(c.id) ?? { text: "" };
  const set = (patch: Partial<typeof d>) => {
    answerDrafts.set(c.id, { ...d, ...patch });
    render();
  };
  const multi = c.select === "multi";
  // S-53 v2 req 11: an answer is sent once. A second click while it is on its way does nothing, and a
  // question already answered (by that first click, or elsewhere) just shows as answered.
  const sending = answerSending.has(c.id);
  const send = async (text: string, picks?: string[]) => {
    if (answerSending.has(c.id) || (!text.trim() && !picks?.length)) return;
    answerSending.add(c.id);
    render();
    const e = await post(`/api/cards/${c.id}/answer`, picks?.length ? { picks, text } : { text });
    answerSending.delete(c.id);
    if (e && !/is not an open question/.test(e)) set({ error: e });
    else {
      answerDrafts.delete(c.id);
      if (e) await load();
      else render();
    }
  };
  // S-24: multi select toggles any number of options and keeps Other alongside them.
  const picks = d.picks ?? [];
  const toggle = (l: string) => set({ picks: picks.includes(l) ? picks.filter((p) => p !== l) : [...picks, l].sort(), error: undefined });
  const list = multi
    ? opts.map((o) => h("button", { class: `opt check${picks.includes(o.letter) ? " on" : ""}`, role: "checkbox", "aria-checked": String(picks.includes(o.letter)), onclick: () => toggle(o.letter) }, h("span", { class: "box" }), h("span", { class: "l" }, o.letter), h("span", {}, o.text)))
    : opts.map((o) =>
    h("button", { class: `opt pick${d.pick === o.letter ? " on" : ""}`, onclick: () => set({ pick: d.pick === o.letter ? undefined : o.letter, text: "", error: undefined }) }, h("span", { class: "l" }, o.letter), h("span", {}, o.text)),
  );
  // A free answer can run to several lines: the box grows with it; Enter sends, Shift+Enter breaks the line.
  const input = h("textarea", { rows: 1, placeholder: opts.length ? "Other: type your own answer" : "Type your answer" }) as HTMLTextAreaElement;
  input.value = d.text;
  const grow = () => {
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight + 2}px`;
  };
  requestAnimationFrame(grow);
  input.oninput = () => {
    grow();
    if (multi) {
      const toggled = !d.text.trim() !== !input.value.trim();
      d.text = input.value;
      if (toggled) set({ text: input.value, focused: true });
      else answerDrafts.set(c.id, { ...d, focused: true });
      return;
    }
    const toggled = !d.text.trim() !== !input.value.trim();
    d.text = input.value;
    if (d.pick || toggled) set({ pick: undefined, text: input.value, focused: true });
    else answerDrafts.set(c.id, { ...d, focused: true });
  };
  input.onfocus = () => answerDrafts.set(c.id, { ...d, focused: true });
  // A redraw removes the focused box, which fires blur too; only a real blur (the box still on the
  // page) gives up the focus, or a second quick redraw would drop it.
  input.onblur = () => setTimeout(() => input.isConnected && answerDrafts.has(c.id) && (answerDrafts.get(c.id)!.focused = false), 0);
  input.onkeydown = (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      send(input.value, multi ? picks : undefined);
    }
    if (ev.key === "Escape") {
      answerDrafts.delete(c.id);
      render();
    }
  };
  if (d.focused)
    setTimeout(() => {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }, 0);
  const picked = opts.find((o) => o.letter === d.pick);
  const confirm = multi
    ? h(
        "div",
        { class: "actions" },
        h("button", { class: "btn primary", disabled: sending || (!picks.length && !d.text.trim()), onclick: () => send(d.text, picks) }, picks.length ? `Answer ${picks.join(", ")}` : "Answer"),
        ...(picks.length || d.text.trim() ? [h("button", { class: "btn", onclick: () => (answerDrafts.delete(c.id), render()) }, "Cancel")] : []),
      )
    : picked
    ? h(
        "div",
        { class: "actions" },
        h("button", { class: "btn primary", disabled: sending, onclick: () => send("", [picked.letter]) }, `Answer ${picked.letter}`),
        h("button", { class: "btn", onclick: () => (answerDrafts.delete(c.id), render()) }, "Cancel"),
      )
    : d.text.trim()
      ? h("div", { class: "actions" }, h("button", { class: "btn primary", disabled: sending, onclick: () => send(d.text) }, "Answer"))
      : null;
  return h(
    "div",
    { class: "answer" },
    opts.length ? h("div", { class: "options" }, list) : null,
    h("div", { class: "reason other" }, input),
    confirm,
    d.error ? h("div", { class: "err" }, d.error) : null,
  );
}

// S-20: an answered question shows what was chosen.
function answeredView(c: Card, opts: { letter: string; text: string }[], answer: string): HTMLElement {
  // "B. text" for one pick, "A, C. text; text" for several (S-24).
  const letters = /^([A-Z](?:, [A-Z])*)\.\s/.exec(answer)?.[1].split(", ") ?? [];
  const other = /; Other: (.+)$/.exec(answer)?.[1];
  if (letters.length && letters.every((l) => opts.some((o) => o.letter === l)))
    return h(
      "div",
      { class: "options" },
      opts.map((o) => h("div", { class: `opt${letters.includes(o.letter) ? " chosen" : " dim"}` }, h("span", { class: "l" }, o.letter), h("span", {}, o.text))),
      ...(other ? [h("div", { class: "opt chosen" }, h("span", { class: "l" }, "Other"), h("span", {}, other))] : []),
    );
  return h("div", { class: "options" }, h("div", { class: "opt chosen" }, h("span", { class: "l" }, "Answer"), h("span", {}, answer)));
}

// S-26: a redirect waits until Claude acts on it: an update rewrites the question; recording or dropping closes it.
function redirectNote(c: Card): string | null {
  if (c.kind !== "question" || c.status !== "open") return null;
  // An edit to the question, or any status change (answered, then reopened), settles an earlier
  // redirect; otherwise a reopened question would hide its options behind the old answer.
  const evs = data.events.filter((e) => e.card === c.id && (e.action === "redirect" || e.action === "update" || e.action === "status"));
  const last = evs[evs.length - 1];
  return last?.action === "redirect" ? (last.detail ?? "") : null;
}
function redirectBox(text: string, label = "Your answer"): HTMLElement {
  return h("div", { class: "redirect" }, h("div", { class: "k" }, label), h("div", { class: "t" }, text), h("div", { class: "w" }, h("span", { class: "dots" }, h("i", { style: phase(1200) }), h("i", { style: phase(1200) }), h("i", { style: phase(1200) })), `Waiting on ${worker()}`));
}

function questionCard(c: Card): HTMLElement {
  const opts = options(c);
  const open = c.status === "open";
  const answeredBy = linksOf(c, "answered_by")[0];
  const answer = answeredBy ? byId.get(answeredBy)?.title : undefined;
  const statusText = open ? "Needs you" : c.status === "answered" ? `Answered${answeredBy ? ` in ${answeredBy}` : ""}` : "Dropped";
  const blocks = linksOf(c, "blocks");
  const intro = c.body.split(/\n\s*\n/)[0]?.trim() ?? "";
  return h(
    "div",
    { class: `card question q-${c.status}${spotClass(c)}`, "data-id": c.id },
    spotTag(c),
    h(
      "div",
      { class: "head" },
      svg(open ? ICON.question : ICON.questionDone),
      h("span", { class: "id" }, c.id),
      c.design ? h("span", { class: "kindpill design" }, "Design") : linksOf(c, "replaces").length ? h("span", { class: "kindpill replace" }, "Replacement") : open ? h("span", { class: "kindpill" }, opts.length ? `Pick ${c.select === "multi" ? "any" : "one"} of ${opts.length}` : "Yes or no") : null,
      h("span", { class: "sp" }),
      h("span", { class: "status" }, statusText),
    ),
    designLink(c),
    h("div", { class: "title" }, c.title),
    open && !opts.length && intro ? h("div", { class: "proposal" }, h("span", { class: "k" }, "Context"), h("span", {}, intro)) : null,
    open ? (redirectNote(c) !== null ? redirectBox(redirectNote(c)!) : answerForm(c, opts)) : answer ? answeredView(c, opts, answer) : null,
    h("div", { class: "foot" }, h("span", {}, provenance(c) ?? ""), h("span", { class: "sp" }), blocks.length ? h("span", { style: "color:var(--text-2)" }, `Blocks ${blocks.join(", ")}`) : null),
  );
}

function decisionCard(c: Card): HTMLElement {
  const e = firstEvent(c.id);
  const answers = linksOf(c, "answers")[0];
  const changed = changedBy(c);
  const text = c.body.split(/\n\s*\n/)[0]?.trim() ?? "";
  return h(
    "div",
    { class: `card decision${spotClass(c)}`, "data-id": c.id },
    spotTag(c),
    h("div", { class: "band" }, svg(ICON.seal), h("span", { class: "lbl" }, "DECISION"), h("span", { class: "id" }, c.id), e ? h("span", { class: "age" }, ago(e.at)) : null),
    h(
      "div",
      { class: "dbody" },
      h("div", { class: "title" }, c.title),
      text ? h("div", { class: "dtext" }, text) : null,
      h("div", { class: "foot" }, h("span", {}, answers ? `Answers ${answers}` : "Recorded"), h("span", { class: "sp" }), changed.length ? h("span", { style: "color:var(--text-2)" }, `Changed ${changed.join(", ")}`) : null),
    ),
  );
}

function cardFor(c: Card): HTMLElement {
  if (c.kind === "question") return questionCard(c);
  if (c.kind === "decision") return decisionCard(c);
  return specCard(c);
}

// ---------- layout ----------

function groupTitle(n: Node): HTMLElement {
  const count = (kind: string) => n.children.filter((c) => c.card.kind === kind).length;
  const parts = [
    [count("question"), "question"],
    [count("decision"), "decision"],
    [count("spec"), n.card.kind === "spec" ? "child spec" : "spec"],
  ]
    .filter(([k]) => k)
    .map(([k, w]) => `${k} ${w}${k === 1 ? "" : "s"}`);
  return h("div", { class: "grouptitle" }, `From ${n.card.id} `, h("span", {}, parts.join(", ")));
}

function nodeEl(n: Node): HTMLElement {
  return h(
    "div",
    // A parent with many children gets a wider gutter, so each child's line keeps an 8px lane.
    { class: `node depth${n.depth}`, style: n.children.length > 5 ? `gap:${32 + 8 * (n.children.length - 1)}px` : undefined },
    cardFor(n.card),
    n.children.length ? h("div", { class: "children" }, groupTitle(n), n.children.map(nodeEl)) : null,
  );
}

const collapsed: Set<string> = (() => {
  try {
    return new Set(JSON.parse(localStorage.getItem("spill.collapsed") ?? "[]"));
  } catch {
    return new Set();
  }
})();
function saveCollapsed() {
  try {
    localStorage.setItem("spill.collapsed", JSON.stringify([...collapsed]));
  } catch {}
}
function toggleSection(key: string) {
  collapsed.has(key) ? collapsed.delete(key) : collapsed.add(key);
  saveCollapsed();
  render();
}
// New specs and spotlit cards open their section once; the user can collapse it again after.
const toReveal = new Set<string>();
let spotRevealed = "";
function openSections() {
  const f = data.focus;
  const spot = [...data.cards.flatMap((c) => stalledOn(c)).map((q) => q.id), ...(f?.discussing ?? []), ...(f?.next ?? [])];
  const key = `${f?.at ?? ""} ${spot.join(",")}`;
  if (key !== spotRevealed) {
    spotRevealed = key;
    spot.forEach((id) => toReveal.add(id));
  }
  let changed = false;
  for (const id of toReveal) {
    const sec = sectionOf.get(id);
    if (sec && collapsed.delete(sec)) changed = true;
  }
  toReveal.clear();
  if (changed) saveCollapsed();
}

function subtree(n: Node): Card[] {
  return [n.card, ...n.children.flatMap(subtree)];
}

function sectionEl(key: string, title: string, color: string, roots: Node[]): HTMLElement {
  const specs = roots.filter((r) => r.card.kind === "spec").length;
  const needs = roots.flatMap(subtree).filter(needsYou).length;
  const isCollapsed = collapsed.has(key);
  return h(
    "div",
    { class: `section${isCollapsed ? " collapsed" : ""}`, "data-sec": key },
    h(
      "div",
      { class: "sechead", onclick: () => toggleSection(key) },
      svg(ICON.chev),
      h("i", { class: "sq", style: `background:${color}` }),
      h("span", { class: "name" }, title),
      h("span", { class: "n" }, `${specs} spec${specs === 1 ? "" : "s"}`),
      needs ? h("span", { class: "needs" }, `${needs} ${needs === 1 ? "needs" : "need"} you`) : null,
    ),
    h("div", { class: "roots" }, roots.map(nodeEl)),
  );
}

function drawLines(content: HTMLElement) {
  const old = document.getElementById("lines");
  old?.remove();
  const box = content.getBoundingClientRect();
  const W = content.scrollWidth;
  const H = content.scrollHeight;
  const paths: string[] = [];
  const color = (c: Card) => {
    if (c.kind === "decision") return "var(--teal-line)";
    if (c.kind === "question") return c.status === "open" ? "var(--amber)" : "var(--line)";
    if (c.status === "active") return "var(--text)"; // S-27: ink, like the building ring
    if (c.status === "approved" || c.status === "queued") return "var(--green)";
    if (c.status === "discussing") return "var(--amber)";
    if (isNew(c)) return "var(--indigo-line)";
    return "var(--line)";
  };
  // S-27 req 8: three layers of lines, painted bottom to top: finished cards, the rest, the active card.
  const finished: string[] = [];
  const flows: string[] = [];
  const dots: string[] = [];
  const line = (d: string, c: Card) => {
    const flow = c.status === "active" && !stalledOn(c).length && !quietFor(c);
    const layer = c.status === "active" ? flows : ["done", "rejected", "replaced"].includes(c.status) ? finished : paths;
    layer.push(`<path d="${d}" stroke="${color(c)}"${flow ? ' class="flow"' : ""}/>`);
  };
  const dotColor = (c: Card) => (c.kind === "spec" && c.status === "active" ? "var(--text)" : c.kind === "spec" && ["approved", "queued"].includes(c.status) ? "var(--green)" : c.kind === "question" && c.status === "open" ? "var(--amber)" : "var(--faint)");

  for (const nodeDiv of content.querySelectorAll<HTMLElement>(".node")) {
    const parentCard = nodeDiv.querySelector(":scope > .card") as HTMLElement;
    const kids = nodeDiv.querySelectorAll<HTMLElement>(":scope > .children > .node > .card");
    if (!kids.length || !parentCard.offsetParent) continue;
    const pr = parentCard.getBoundingClientRect();
    const x1 = pr.right - box.left;
    const y1 = pr.top - box.top + 26;
    const pc = byId.get(parentCard.dataset.id!)!;
    // Each child gets its own lane across the gutter, nested so no lines cross: the nearest child
    // turns down closest to the cards, the farthest closest to the parent.
    const n = kids.length;
    kids.forEach((k, i) => {
      const kr = k.getBoundingClientRect();
      const x2 = kr.left - box.left;
      const y2 = kr.top - box.top + 20;
      const c = byId.get(k.dataset.id!)!;
      const span = x2 - x1 - 32;
      const step = n > 1 ? Math.min(8, span / (n - 1)) : 0;
      const mx = x1 + 16 + (n - 1 - i) * step;
      const r = 10;
      const d =
        Math.abs(y2 - y1) < 28
          ? `M${x1} ${y1} C${x1 + 28} ${y1} ${x1 + 28} ${y2} ${x2} ${y2}`
          : `M${x1} ${y1} H${mx - r} Q${mx} ${y1} ${mx} ${y1 + r} V${y2 - r} Q${mx} ${y2} ${mx + r} ${y2} H${x2}`;
      line(d, c);
    });
    dots.push(`<circle cx="${x1}" cy="${y1}" r="3" fill="var(--card)" stroke="${dotColor(pc)}"/>`);
  }
  // Section headers branch down to their specs (S-11).
  for (const sec of content.querySelectorAll<HTMLElement>(".section:not(.collapsed)")) {
    const sq = sec.querySelector(".sechead .sq") as HTMLElement | null;
    if (!sq) continue;
    const sr = sq.getBoundingClientRect();
    const x = sr.left + sr.width / 2 - box.left;
    const y0 = sr.bottom - box.top + 6;
    let any = false;
    for (const k of sec.querySelectorAll<HTMLElement>(":scope > .roots > .node > .card")) {
      const kr = k.getBoundingClientRect();
      const y = kr.top - box.top + 26;
      const x2 = kr.left - box.left;
      const c = byId.get(k.dataset.id!)!;
      line(`M${x} ${y0} V${y - 10} Q${x} ${y} ${x + 10} ${y} H${x2}`, c);
      any = true;
    }
    if (any) dots.push(`<circle cx="${x}" cy="${y0}" r="3" fill="var(--card)" stroke="var(--faint)"/>`);
  }
  // Paint order (S-27 req 8): finished lines, other lines, the line into the active card, then the dots.
  const el = svg(`<svg id="lines" width="${W}" height="${H}" fill="none" stroke-width="1.5">${finished.join("")}${paths.join("")}${flows.join("")}${dots.join("")}</svg>`);
  content.prepend(el);
}

// ---------- designs in the spec viewer (S-45) ----------

interface Artboard {
  id: string;
  title: string;
  variant: string;
  width: string;
  height: string;
  // S-46: "chosen" once the design question picked it. Older snapshots may say accepted or rejected.
  status: "waiting" | "chosen" | "accepted" | "rejected";
  v: number;
  // S-47: the HTML's hash; a snapshot's artboards also carry their HTML.
  h?: string;
  html?: string;
}
interface SnapRef {
  at: string;
  seq: number;
  hash: string;
  version: number;
  v?: number;
}
interface Snapshot {
  artboards: Artboard[];
  feedback: { pins: DPin[]; notes: DNote[]; reviews: DesignFeedback["reviews"]; chosen?: { variant: string } };
}
const designsOf = (id: string): Artboard[] => data.designs?.[id] ?? [];
const px = (v: string) => Math.max(1, parseFloat(v) || 1);
// Variants only count when a spec offers two or more directions.
const variantsIn = (boards: Artboard[]) => {
  const vs = [...new Set(boards.map((a) => a.variant))].filter(Boolean).sort();
  return vs.length >= 2 ? vs : [];
};
const variantsOf = (id: string) => variantsIn(designsOf(id));

// ---- S-47: approved snapshots. Fetched once per hash (they never change), then drawn from here.
const snapCache = new Map<string, Snapshot | null>();
function snapshotFor(spec: string, hash: string): Snapshot | null {
  if (snapCache.has(hash)) return snapCache.get(hash) ?? null;
  snapCache.set(hash, null);
  fetch(`/api/designs/${spec}/approved/${hash}`).then(async (r) => {
    if (!r.ok) return;
    const snap: Snapshot = await r.json();
    snap.artboards = snap.artboards.map((a) => ({ ...a, v: 0 }));
    snapCache.set(hash, snap);
    render();
  });
  return null;
}
const snapRefs = (spec: string): SnapRef[] => data.approvedDesigns?.[spec] ?? [];
// S-49: snapshots carry the approval-round version of the text they were taken with.
const snapLabel = (r: SnapRef) => (r.v ? `v${r.v}` : r.version >= 0 ? `v${r.version + 1}` : "Approved");
// Which designs the Overview shows: the user's pick, else the approved snapshot of the version being
// compared with, else today's.
const designSel = new Map<string, string>();
function shownSnap(c: Card): SnapRef | null {
  const refs = snapRefs(c.id);
  const sel = designSel.get(c.id);
  if (sel === "now") return null;
  if (sel) return refs.find((r) => r.hash === sel) ?? null;
  const ci = compareIndex(c);
  return ci >= 0 ? (refs.findLast((r) => r.version === ci) ?? null) : null;
}
// The snapshot a version would show: the last approval while it was the current version.
const snapOfVersion = (spec: string, i: number) => snapRefs(spec).findLast((r) => r.version === i) ?? null;

// Artboard HTML by spec, id and version; fetched once per version, then redrawn from here.
const designHtml = new Map<string, string>();
const designLoading = new Set<string>();
function htmlFor(spec: string, a: Artboard): string | null {
  const key = `${spec}/${a.id}@${a.v}`;
  const got = designHtml.get(key);
  if (got !== undefined) return got;
  if (!designLoading.has(key)) {
    designLoading.add(key);
    fetch(`/api/designs/${spec}/${a.id}`).then(async (r) => {
      designHtml.set(key, r.ok ? await r.text() : "");
      designLoading.delete(key);
      render();
    });
  }
  // Until the new version arrives, keep showing the last one.
  for (const [k, v] of designHtml) if (k.startsWith(`${spec}/${a.id}@`)) return v;
  return null;
}

// Designs come from Claude, but they never run code: scripts, frames and inline handlers go.
function cleanDesign(html: string): DocumentFragment {
  const t = document.createElement("template");
  t.innerHTML = html;
  t.content.querySelectorAll("script, iframe, object, embed, link[rel=import]").forEach((n) => n.remove());
  t.content.querySelectorAll("*").forEach((el) => {
    for (const at of [...el.attributes]) {
      if (/^on/i.test(at.name) || (/^(href|src|xlink:href|action|formaction)$/i.test(at.name) && /^\s*javascript:/i.test(at.value))) el.removeAttribute(at.name);
    }
  });
  return t.content;
}

// An artboard at scale, in a shadow root: its CSS cannot reach Spill and Spill's cannot reach it,
// and unlike an iframe it survives the board's redraws without reloading.
// Every render rebuilds the page, so a design would be parsed again and its images and fonts
// redrawn, which flashes. A design whose HTML and size have not changed reuses its rendered host;
// one host can sit in one place per render, so a second use in the same render gets a fresh one.
let renderGen = 0;
const designHosts = new Map<string, { host: HTMLElement; html: string | null; gen: number }>();
function designView(spec: string, a: Artboard, scale: number): HTMLElement {
  const html = a.html ?? htmlFor(spec, a);
  const key = `${spec}/${a.id}/${a.width}x${a.height}@${scale}`;
  const got = designHosts.get(key);
  if (got && got.gen !== renderGen && got.html === html) {
    got.gen = renderGen;
    return got.host;
  }
  const host = buildDesign(a, scale, html);
  if (!got || got.gen !== renderGen) designHosts.set(key, { host, html, gen: renderGen });
  return host;
}
function buildDesign(a: Artboard, scale: number, html: string | null): HTMLElement {
  const w = px(a.width);
  const hh = px(a.height);
  const host = h("div", { class: "dz", style: `width:${Math.round(w * scale)}px;height:${Math.round(hh * scale)}px` });
  const root = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = `:host{all:initial;display:block;overflow:hidden;contain:paint}.ab{width:${w}px;height:${hh}px;transform:scale(${scale});transform-origin:0 0;overflow:hidden;font-family:system-ui,sans-serif;color:#000;background:#fff}.ab>*{box-sizing:border-box}.ab,.ab *{cursor:inherit!important}`;
  const ab = document.createElement("div");
  ab.className = "ab";
  if (html) ab.append(cleanDesign(html));
  root.append(style, ab);
  return host;
}

function fitScale(a: Artboard, maxW: number, maxH: number) {
  return Math.min(maxW / px(a.width), maxH / px(a.height));
}

const EXPAND_ICON = `<svg width="12" height="12" viewBox="0 0 12 12"><path d="M7 1.5h3.5V5M5 10.5H1.5V7M10.5 1.5L7 5M1.5 10.5L5 7" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const BOARD_ICON = `<svg width="12" height="12" viewBox="0 0 12 12"><rect x="1" y="2" width="4" height="8" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/><rect x="7" y="2" width="4" height="8" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>`;
const DESIGN_ICON = `<svg width="11" height="11" viewBox="0 0 11 11"><rect x="1" y="1.5" width="9" height="8" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M1 7l2.5-2.5L6 7l1.5-1.5L10 8" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>`;
// S-46: the only status a design shows is the variant (or whole design) its design question chose.
const isChosen = (st: string) => st === "chosen" || st === "accepted";

function thumb(spec: string, a: Artboard, onopen: () => void, badge?: string): HTMLElement {
  const TH = 112;
  return h(
    "div",
    { class: "dz-thumb", onclick: onopen, title: `${a.title}, ${a.width} x ${a.height}` },
    designView(spec, a, fitScale(a, 220, TH - 16)),
    badge ? h("span", { class: "dz-count" }, badge) : h("button", { class: "dz-expand", title: "Expand", onclick: (e: Event) => (e.stopPropagation(), onopen()) }, svg(EXPAND_ICON)),
  );
}

// The Overview's Designs section: one row, artboards when there are no variants, variants otherwise.
function designsSection(c: Card): HTMLElement | null {
  if (c.kind !== "spec") return null;
  // S-47: an approved version's designs, read only, or today's.
  const refs = snapRefs(c.id);
  const ref = shownSnap(c);
  const snap = ref ? snapshotFor(c.id, ref.hash) : null;
  const boards = ref ? (snap?.artboards ?? []) : designsOf(c.id);
  if (!boards.length && !refs.length) return null;
  const variants = variantsIn(boards);
  const open = (mode: "one" | "board", id?: string) => openDesigns(c.id, mode, id, ref?.hash);
  const count = variants.length ? `${variants.length} variants, ${boards.length} artboard${boards.length === 1 ? "" : "s"}` : String(boards.length);
  const row = variants.length
    ? variants.map((v) => {
        const set = boards.filter((a) => a.variant === v);
        const first = set[0];
        return h(
          "div",
          { class: "dz-item" },
          thumb(c.id, first, () => open("board"), `${set.length} artboard${set.length === 1 ? "" : "s"}`),
          h("div", { class: "dz-cap var" }, h("span", { class: "dz-letter" }, v), h("span", { class: "dz-name" }, first.title), isChosen(first.status) ? h("span", { class: "dz-st chosen" }, svg(CHECK_ICON), "Chosen") : null),
        );
      })
    : boards.map((a) =>
        h("div", { class: "dz-item" }, thumb(c.id, a, () => open("one", a.id)), h("div", { class: "dz-cap" }, h("span", { class: "dz-name" }, a.title), h("span", { class: "dz-size" }, `${a.width.replace("px", "")} x ${a.height.replace("px", "")}`))),
      );
  // The switch names the approved version on show, or the latest one.
  const other = ref ?? refs.at(-1);
  const sw = other
    ? h(
        "div",
        { class: "dz-switch" },
        h("button", { class: ref ? "" : "on", onclick: () => (designSel.set(c.id, "now"), render()) }, "Now"),
        h("button", { class: ref ? "on" : "", title: `As approved ${ago(other.at)}`, onclick: () => (designSel.set(c.id, other.hash), render()) }, snapLabel(other)),
      )
    : null;
  return h(
    "section",
    { class: "designs" },
    h(
      "div",
      { class: "dz-head" },
      h("span", { class: "dz-label" }, "Designs"),
      boards.length ? h("span", { class: "dz-n" }, count) : null,
      h("span", { class: "sp" }),
      // S-46: without variants the design is signed off as a whole.
      variants.length || !boards.length || ref ? null : reviewPill(boards[0].status),
      boards.length > 1 ? h("button", { class: "dz-btn", onclick: () => open("board") }, svg(BOARD_ICON), "Open board") : null,
      sw,
    ),
    ref ? h("div", { class: "dz-lock" }, svg(LOCK_ICON), `As approved ${ago(ref.at)}${ref.version >= 0 ? ` (${snapLabel(ref)})` : ""}, read only. Pins as they were.`) : null,
    boards.length ? h("div", { class: "dz-row" }, row) : ref && !snap ? null : h("div", { class: "dz-empty" }, "No designs now."),
  );
}

const LOCK_ICON = `<svg width="11" height="11" viewBox="0 0 11 11"><rect x="2" y="5" width="7" height="5" rx="1" fill="none" stroke="currentColor" stroke-width="1.1"/><path d="M3.5 5V3.5a2 2 0 0 1 4 0V5" fill="none" stroke="currentColor" stroke-width="1.1"/></svg>`;

// S-47 req 3: what changed in the designs since an approved snapshot.
function designChanges(c: Card, ref: SnapRef): HTMLElement | null {
  const snap = snapshotFor(c.id, ref.hash);
  if (!snap) return null;
  const now = designsOf(c.id);
  const before = snap.artboards;
  const vb = variantsIn(before);
  const vn = variantsIn(now);
  const rows: HTMLElement[] = [];
  const line = (op: "add" | "del" | "edit" | "", text: string, ...extra: (HTMLElement | SVGElement | null)[]) =>
    rows.push(h("div", { class: `dzc ${op}` }, h("span", { class: "op" }, op === "add" ? "+" : op === "del" ? "-" : op === "edit" ? "~" : ""), h("span", { class: "t" }, text), ...extra));
  const named = (a: Artboard, vs: string[]) => (vs.includes(a.variant) ? `Variant ${a.variant}, ${a.title}` : a.title);
  for (const v of vn.filter((x) => !vb.includes(x))) {
    const set = now.filter((a) => a.variant === v);
    line("add", `Variant ${v} added, ${set[0].title} (${set.length} artboard${set.length === 1 ? "" : "s"})`);
  }
  for (const v of vb.filter((x) => !vn.includes(x))) line("del", `Variant ${v} removed, ${before.find((a) => a.variant === v)!.title}`);
  const newVariant = (a: Artboard) => vn.includes(a.variant) && !vb.includes(a.variant);
  const goneVariant = (a: Artboard) => vb.includes(a.variant) && !vn.includes(a.variant);
  const fbNow = feedbackOf(c.id);
  for (const a of now.filter((x) => !before.some((b) => b.id === x.id) && !newVariant(x))) line("add", `${named(a, vn)} added`);
  for (const b of before.filter((x) => !now.some((a) => a.id === x.id) && !goneVariant(x))) line("del", `${named(b, vb)} removed`);
  for (const b of before) {
    const a = now.find((x) => x.id === b.id);
    if (!a || !a.h || a.h === b.h) continue;
    const resolved = fbNow.pins.filter((p) => p.artboard === a.id && p.resolved && !snap.feedback.pins.some((q) => q.n === p.n && q.resolved)).length;
    line("edit", `${named(a, vn)} edited`, resolved ? h("span", { class: "dzc-meta" }, `${resolved} pin${resolved === 1 ? "" : "s"} resolved`) : null);
  }
  // S-46: the chosen variant (or the whole design), when it changed.
  const was = snap.feedback.chosen;
  const is = fbNow.chosen;
  if ((was?.variant ?? null) !== (is?.variant ?? null)) line("", is ? (is.variant ? `Variant ${is.variant} chosen` : "Design chosen") : "No design chosen now", was ? h("span", { class: "dzc-meta" }, `was ${was.variant ? `variant ${was.variant}` : "the design"}`) : null);
  return h("div", { class: "dz-changes" }, h("div", { class: "dh" }, `Designs since ${snapLabel(ref)}`), rows.length ? rows : h("div", { class: "fold" }, "Designs unchanged"));
}
const ARROW_ICON = `<svg width="10" height="10" viewBox="0 0 10 10"><path d="M2 5h6M5.5 2.5L8 5 5.5 7.5" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

// The spec card's chip: opens the sheet at the Designs section.
function designsChip(c: Card): HTMLElement | null {
  const n = designsOf(c.id).length;
  if (!n) return null;
  return h("button", { class: "dz-chip", title: "Open designs", onclick: (e: Event) => (e.stopPropagation(), openSheet(c.id, false, "designs")) }, svg(DESIGN_ICON), `${n} design${n === 1 ? "" : "s"}`);
}

// ---- S-46: design review. A review key is a variant letter, or "" for the whole design.

interface DReply {
  by: "user" | "claude";
  agent?: string;
  text: string;
  at: string;
  unsent?: boolean;
}
interface DPin {
  n: number;
  artboard: string;
  x: number;
  y: number;
  text: string;
  at: string;
  replies: DReply[];
  resolved?: string;
  unsent?: boolean;
}
interface DNote {
  id: string;
  variant: string;
  text: string;
  at: string;
  replies: DReply[];
  resolved?: string;
  unsent?: boolean;
}
interface DesignFeedback {
  pins: DPin[];
  notes: DNote[];
  reviews: Record<string, { status: "accepted" | "rejected"; reason?: string; at: string }>;
  chosen?: { variant: string; at: string };
  pinKey: Record<number, string>;
}
const feedbackOf = (spec: string): DesignFeedback => data.feedback?.[spec] ?? { pins: [], notes: [], reviews: {}, pinKey: {} };
const keyOfBoard = (spec: string, a: Artboard) => (variantsIn(vBoards(spec)).includes(a.variant) ? a.variant : "");
// S-46: true while a spec has designs and its design question has not chosen one: Build waits.

// Drafts live outside the DOM so live redraws keep the text, the focus and the caret.
let review: {
  sel: string;
  comment: string;
  pin: { ab: string; x: number; y: number; text: string } | null;
  focus: "" | "comment" | "pin" | "reason" | "edit";
  active: number;
  err: string;
  // S-46 v5: the comment box shows after the title row's Comment button; edit is an unsent note being changed.
  commenting?: boolean;
  edit?: { pin?: number; comment?: string; text: string } | null;
} = { sel: "", comment: "", pin: null, focus: "", active: 0, err: "" };

// A textarea bound to a review draft: grows with its text, keeps focus over redraws.
function draftBox(kind: "comment" | "pin" | "reason" | "edit", placeholder: string, get: () => string, set: (v: string) => void, onsend: () => void, rows = 1): HTMLTextAreaElement {
  const input = h("textarea", { rows, placeholder }) as HTMLTextAreaElement;
  input.value = get();
  const grow = () => {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight + 2, 200)}px`;
  };
  requestAnimationFrame(grow);
  input.oninput = () => {
    set(input.value);
    grow();
    saveDraft();
  };
  input.onfocus = () => (review.focus = kind);
  input.onblur = () => setTimeout(() => input.isConnected && review.focus === kind && document.activeElement !== input && (review.focus = ""), 0);
  input.onkeydown = (e) => {
    // A reject reason runs to several lines: Cmd Enter sends it. Pins and comments send on Enter.
    const send = kind === "reason" ? e.key === "Enter" && (e.metaKey || e.ctrlKey) : e.key === "Enter" && !e.shiftKey;
    if (send) {
      e.preventDefault();
      onsend();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (kind === "pin") review.pin = null;
      if (kind === "edit") review.edit = null;
      if (kind === "comment" && !review.comment.trim()) review.commenting = false;
      saveDraft();
      review.focus = "";
      input.blur();
      render();
    }
  };
  if (review.focus === kind)
    setTimeout(() => {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }, 0);
  return input;
}

async function reviewPost(spec: string, what: string, body: object): Promise<boolean> {
  const e = await post(`/api/designs/${spec}/${what}`, body);
  review.err = e ?? "";
  if (e) render();
  return !e;
}

async function savePin(spec: string) {
  const p = review.pin;
  if (!p || !p.text.trim()) return;
  review.pin = null;
  review.focus = "";
  if (!(await reviewPost(spec, "pin", { artboard: p.ab, x: p.x, y: p.y, text: p.text }))) review.pin = p;
  saveDraft();
  render();
}

async function sendComment(spec: string, key: string) {
  const text = review.comment;
  if (!text.trim()) return;
  review.comment = "";
  review.commenting = false;
  review.focus = "";
  render();
  if (!(await reviewPost(spec, "comment", { variant: key, text }))) ((review.comment = text), (review.commenting = true));
  saveDraft();
}

// S-46 v5: change or drop an unsent note, and send the whole review.
async function saveEdit(spec: string) {
  const e = review.edit;
  if (!e || !e.text.trim()) return;
  review.edit = null;
  review.focus = "";
  if (!(await reviewPost(spec, "unsent", { pin: e.pin, comment: e.comment, text: e.text }))) review.edit = e;
  render();
}
async function removeUnsent(spec: string, target: { pin?: number; comment?: string }) {
  await reviewPost(spec, "unsent", { ...target, remove: true });
}
let reviewSending = false;
async function sendReview(spec: string) {
  if (reviewSending) return;
  reviewSending = true;
  render();
  await reviewPost(spec, "send", {});
  reviewSending = false;
  render();
}
function unsentIn(fb: DesignFeedback): number {
  return [...fb.pins, ...fb.notes].reduce((n, x) => n + (x.unsent ? 1 : 0) + x.replies.filter((r) => r.unsent).length, 0);
}
// The meta line of a note: "Not sent" with Edit and Remove while it waits in the review.
function unsentRow(spec: string, target: { pin?: number; comment?: string }, text: string): HTMLElement {
  return h(
    "div",
    { class: "dzr-meta unsent" },
    h("span", { class: "ns" }, "Not sent"),
    h("button", { class: "lnk", onclick: (e: Event) => (e.stopPropagation(), (review.edit = { ...target, text }), (review.focus = "edit"), render()) }, "Edit"),
    h("button", { class: "lnk", onclick: (e: Event) => (e.stopPropagation(), removeUnsent(spec, target)) }, "Remove"),
  );
}
function editBox(spec: string): HTMLElement {
  const e = review.edit!;
  return h("div", { class: "reason comment", onclick: (ev: Event) => ev.stopPropagation() }, draftBox("edit", "Note", () => e.text, (v) => (e.text = v), () => saveEdit(spec), 2));
}

const CHECK_ICON = `<svg width="10" height="10" viewBox="0 0 10 10"><path d="M2 5.2l2 2 4-4.4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const NOTE_ICON = `<svg width="10" height="10" viewBox="0 0 10 10"><path d="M1.5 2.2c0-.4.3-.7.7-.7h5.6c.4 0 .7.3.7.7v3.9c0 .4-.3.7-.7.7H4L2.2 8.5V6.8h0c-.4 0-.7-.3-.7-.7z" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>`;

// S-46: "Chosen" on the variant (or design) the design question picked; nothing otherwise.
function reviewPill(st: string): HTMLElement | null {
  return isChosen(st) ? h("span", { class: "dzr-pill chosen" }, svg(CHECK_ICON), "Chosen") : null;
}

// Pins on one artboard, positioned in its own pixels; they keep their size at any zoom.
function pinsOn(spec: string, a: Artboard, interactive: boolean): HTMLElement[] {
  const fb = vFeedback(spec);
  const out: HTMLElement[] = fb.pins
    .filter((p) => p.artboard === a.id)
    .map((p) =>
      h(
        "button",
        {
          class: `dzv-pin${p.resolved ? " resolved" : ""}${p.unsent ? " unsent" : ""}${review.active === p.n ? " on" : ""}`,
          style: `left:${p.x}px;top:${p.y}px`,
          title: p.text,
          onclick: (e: Event) => {
            e.stopPropagation();
            review.active = review.active === p.n ? 0 : p.n;
            render();
            document.querySelector(`.dzr-item[data-pin="${p.n}"]`)?.scrollIntoView({ block: "nearest" });
          },
        },
        h("span", {}, String(p.n)),
      ),
    );
  const d = review.pin;
  if (interactive && d && d.ab === a.id) {
    const next = (feedbackOf(spec).pins.reduce((m, p) => Math.max(m, p.n), 0) || 0) + 1;
    const box = draftBox("pin", "What should change here?", () => d.text, (v) => (d.text = v), () => savePin(spec), 2);
    out.push(
      h("div", { class: "dzv-pin draft", style: `left:${d.x}px;top:${d.y}px` }, h("span", {}, String(next))),
      h(
        "div",
        { class: "dzv-pop", style: `left:${d.x}px;top:${d.y}px` },
        box,
        h("div", { class: "row" }, h("span", { class: "hint" }, "Enter to pin, Esc to cancel"), h("button", { class: "btn primary sm", onclick: () => savePin(spec) }, "Pin")),
      ),
    );
  }
  return out;
}

// The panel beside the canvas: pins and comments, then a comment box. Sign-off is the design question (S-46).
function reviewPanel(spec: string, key: string, mode: "one" | "board"): HTMLElement | null {
  const fb = vFeedback(spec);
  const boards = vBoards(spec);
  const variants = variantsIn(boards);
  const readOnly = !!viewer?.snap;
  const first = boards.find((a) => keyOfBoard(spec, a) === key);
  const st = first?.status ?? "waiting";
  const where = key ? `variant ${key}` : "the design";

  const head = h(
    "div",
    { class: "dzr-head" },
    h("div", { class: "dzr-title" }, key ? [h("span", { class: "dz-letter" }, key), h("span", {}, first?.title ?? `Variant ${key}`)] : h("span", { class: "dzr-label" }, "Design"), h("span", { class: "sp" }), reviewPill(st)),
  );
  if (readOnly) {
    // S-47: an approved snapshot, read only.
    const ref = snapRefs(spec).find((x) => x.hash === viewer?.snap);
    head.append(h("div", { class: "dzr-sub" }, `As approved${ref ? ` ${ago(ref.at)}` : ""}.`));
  }

  const replies = (rs: DReply[]) => (rs.length ? h("div", { class: "dzr-replies" }, rs.map((x) => h("div", { class: "dzr-reply" }, h("div", {}, x.text), h("div", { class: "dzr-meta" }, x.unsent ? "You, not sent" : `${x.by === "claude" ? named(x.agent) : "You"}, ${ago(x.at)}`)))) : null);
  const items = [
    ...fb.pins.filter((p) => (fb.pinKey[p.n] ?? "") === key).map((p) => ({ at: p.at, el: pinItem(spec, p, boards, replies) })),
    ...fb.notes
      .filter((n) => n.variant === key)
      .map((n) => ({
        at: n.at,
        el: h(
          "div",
          { class: `dzr-item${n.unsent ? " unsent" : ""}` },
          h("span", { class: "dzr-badge note" }, svg(NOTE_ICON)),
          h(
            "div",
            { class: "dzr-text" },
            review.edit?.comment === n.id ? editBox(spec) : h("div", {}, n.text),
            n.unsent ? unsentRow(spec, { comment: n.id }, n.text) : h("div", { class: "dzr-meta" }, `You, ${ago(n.at)}, on ${where}`),
            replies(n.replies),
          ),
        ),
      })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const list = h(
    "div",
    { class: "dzr-list" },
    items.map((x) => x.el),
  );
  // S-46 req 16: no panel until the review has a note, or the Comment button opened the comment box.
  if (!items.length && !(review.commenting && !readOnly)) return null;
  // Keep the list where it was scrolled; the frame callback runs once it is mounted, before paint.
  const listTop = document.querySelector(".dzr-list")?.scrollTop ?? 0;
  if (listTop) requestAnimationFrame(() => (list.scrollTop = listTop));

  if (readOnly) return h("div", { class: "dzr" }, head, list, h("div", { class: "dzr-foot" }, h("div", { class: "hint" }, "Read only. Pins and comments are added on the current design.")));
  const box = review.commenting ? draftBox("comment", `Comment on ${where}`, () => review.comment, (v) => (review.comment = v), () => sendComment(spec, key)) : null;
  // S-46 req 15: everything unsent goes to Claude together.
  const unsent = unsentIn(feedbackOf(spec));
  const foot =
    box || unsent || review.err
      ? h(
          "div",
          { class: "dzr-foot" },
          box ? h("div", { class: "reason comment" }, box) : null,
          review.err ? h("div", { class: "err" }, review.err) : null,
          unsent
            ? h(
                "div",
                { class: "dzr-send" },
                h("span", { class: "hint" }, `Not sent to ${worker()} yet`),
                h("span", { class: "sp" }),
                h("button", { class: "btn primary sm", disabled: reviewSending ? "" : undefined, title: "Send review (Cmd+Enter)", onclick: () => sendReview(spec) }, reviewSending ? "Sending" : `Send review (${unsent})`),
              )
            : null,
        )
      : null;
  return h("div", { class: "dzr" }, head, list, foot);
}

function pinItem(spec: string, p: DPin, boards: Artboard[], replies: (rs: DReply[]) => HTMLElement | null): HTMLElement {
  const ab = boards.find((a) => a.id === p.artboard);
  const many = boards.length > 1;
  return h(
    "div",
    {
      class: `dzr-item${p.resolved ? " resolved" : ""}${p.unsent ? " unsent" : ""}${review.active === p.n ? " on" : ""}`,
      "data-pin": p.n,
      onclick: () => {
        review.active = review.active === p.n ? 0 : p.n;
        // A pin on another artboard: show that artboard.
        if (viewer && viewer.mode === "one" && viewer.id !== p.artboard && ab) openViewer(spec, "one", ab.id, true);
        else render();
      },
    },
    h("span", { class: `dzr-badge${p.resolved ? " resolved" : ""}` }, String(p.n)),
    h(
      "div",
      { class: "dzr-text" },
      review.edit?.pin === p.n ? editBox(spec) : h("div", { class: "t" }, p.text),
      p.unsent ? unsentRow(spec, { pin: p.n }, p.text) : h("div", { class: "dzr-meta" }, p.resolved ? `Resolved, ${ago(p.resolved)}` : `You, ${ago(p.at)}${many && ab ? `, on ${ab.title}` : ""}`),
      replies(p.replies),
    ),
  );
}



// S-47: snap is an approved snapshot's hash; the viewer then shows it read only.
let viewer: { spec: string; mode: "one" | "board"; id?: string; zoom: number | null; x: number; y: number; snap?: string } | null = null;

// What the viewer shows: today's designs and feedback, or an approved snapshot's.
function vSnap(): Snapshot | null {
  return viewer?.snap ? snapshotFor(viewer.spec, viewer.snap) : null;
}
function vBoards(spec: string): Artboard[] {
  if (viewer?.snap && viewer.spec === spec) return vSnap()?.artboards ?? [];
  return designsOf(spec);
}
function vFeedback(spec: string): DesignFeedback {
  // S-46 req 8: resolved notes are cleared from the live review; an approved snapshot keeps them.
  if (!(viewer?.snap && viewer.spec === spec)) {
    const fb = feedbackOf(spec);
    return { ...fb, pins: fb.pins.filter((p) => !p.resolved), notes: fb.notes.filter((n) => !n.resolved) };
  }
  const snap = vSnap();
  if (!snap) return { pins: [], notes: [], reviews: {}, pinKey: {} };
  const vs = variantsIn(snap.artboards);
  const pinKey: Record<number, string> = {};
  for (const p of snap.feedback.pins) {
    const a = snap.artboards.find((x) => x.id === p.artboard);
    pinKey[p.n] = a && vs.includes(a.variant) ? a.variant : "";
  }
  return { ...snap.feedback, pinKey };
}

// S-45: the design viewer is a window of its own, one per spec. The board opens it: in the desktop
// app (loaded with ?app) the board server asks the app for a native window; in a browser it is a
// tab named after the spec, so opening it again reuses that tab.
const params = new URLSearchParams(location.search);
const IN_APP = params.has("app");
const DESIGN_WIN = /^S-\d+$/.test(params.get("designs") ?? "") ? params.get("designs")! : null;
function designUrl(spec: string, mode: "one" | "board", id?: string, snap?: string): string {
  const q = new URLSearchParams({ designs: spec, view: mode });
  if (id) q.set("id", id);
  if (snap) q.set("snap", snap);
  return `/?${q}`;
}
async function openDesigns(spec: string, mode: "one" | "board", id?: string, snap?: string) {
  if (IN_APP) {
    const r = await fetch("/api/designs-window", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ spec, view: mode, id, snap }) }).catch(() => null);
    if (r?.ok) return;
  }
  window.open(designUrl(spec, mode, id, snap), `spill-designs-${spec}`);
}
// The app calls this when it brings an open design window forward for another view.
(window as any).spillDesigns = (mode: "one" | "board", id?: string, snap?: string) => DESIGN_WIN && openViewer(DESIGN_WIN, mode, id || undefined, false, snap || undefined);

// S-45 req 8: an unsent pin note or comment is kept per spec when the window closes.
const draftKey = (spec: string) => `spill-design-draft-${spec}`;
function saveDraft() {
  if (!viewer) return;
  try {
    localStorage.setItem(draftKey(viewer.spec), JSON.stringify({ comment: review.comment, pin: review.pin?.text.trim() ? review.pin : null }));
  } catch {}
}
function loadDraft(spec: string): { comment: string; pin: typeof review.pin } {
  try {
    const d = JSON.parse(localStorage.getItem(draftKey(spec)) ?? "{}");
    return { comment: typeof d.comment === "string" ? d.comment : "", pin: d.pin && typeof d.pin.text === "string" ? d.pin : null };
  } catch {
    return { comment: "", pin: null };
  }
}

function openViewer(spec: string, mode: "one" | "board", id?: string, keepReview = false, snap?: string) {
  // S-46: from the whole board, focusing an artboard keeps the variant under review.
  const sel = keepReview || viewer?.spec === spec ? review.sel : "";
  if (!keepReview) review = { ...review, sel, pin: null, focus: "", active: 0, err: "" };
  if (!keepReview && viewer?.spec !== spec) Object.assign(review, loadDraft(spec));
  // S-47: moving between one artboard and the whole board stays on the same snapshot.
  const s = keepReview && viewer?.spec === spec ? viewer.snap : snap;
  if (!viewer) setTool("pointer");
  viewer = { spec, mode, id: undefined, zoom: null, x: 0, y: 0, snap: s };
  viewer.id = mode === "one" ? (id ?? vBoards(spec)[0]?.id) : undefined;
  render();
}
// S-46 req 13: the viewer's tool. With the comment tool a plain click pins; C and V switch.
let tool: "pointer" | "comment" = "pointer";
function setTool(t: typeof tool) {
  tool = t;
  document.documentElement.classList.toggle("comment-tool", t === "comment");
}
// Holding Shift shows the comment cursor on the whole board before the click that pins.
function shiftPin(on: boolean) {
  document.documentElement.classList.toggle("shift-pin", on);
}
window.addEventListener("keydown", (e) => e.key === "Shift" && shiftPin(true));
window.addEventListener("keyup", (e) => e.key === "Shift" && shiftPin(false));
window.addEventListener("blur", () => shiftPin(false));

// S-46 req 14: the hint names the current tool.
function pinHint() {
  return tool === "comment" ? "Click to pin, V for pointer" : "Shift+click to pin, C to comment";
}

function closeViewer() {
  // S-45: in a design window, closing the viewer closes the window.
  if (DESIGN_WIN) {
    if (IN_APP) fetch("/api/designs-window/close", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ spec: DESIGN_WIN }) });
    else window.close();
    return;
  }
  viewer = null;
  review = { sel: "", comment: "", pin: null, focus: "", active: 0, err: "" };
  render();
}
const PREV_ICON = `<svg width="10" height="10" viewBox="0 0 10 10"><path d="M6.5 2L3.5 5l3 3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const NEXT_ICON = `<svg width="10" height="10" viewBox="0 0 10 10"><path d="M3.5 2l3 3-3 3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
// S-45 req 13: Previous, "n of m" and Next in the single artboard's bar; same as the arrow keys.
function stepNav(i: number, n: number): HTMLElement {
  return h(
    "div",
    { class: "dzv-step" },
    h("button", { title: "Previous (Left arrow)", disabled: i <= 0, onclick: () => stepViewer(-1) }, svg(PREV_ICON), "Previous"),
    h("span", { class: "dzv-stepn" }, `${i + 1} of ${n}`),
    h("button", { title: "Next (Right arrow)", disabled: i >= n - 1, onclick: () => stepViewer(1) }, "Next", svg(NEXT_ICON)),
  );
}

// S-45 req 13: artboards in the order the whole board shows them (grouped by variant).
function boardOrder(boards: Artboard[]): Artboard[] {
  const vs = variantsIn(boards);
  return vs.length ? [...vs.flatMap((v) => boards.filter((a) => a.variant === v)), ...boards.filter((a) => !a.variant || !vs.includes(a.variant))] : boards;
}

function stepViewer(d: number) {
  if (!viewer || viewer.mode !== "one") return;
  const list = boardOrder(vBoards(viewer.spec));
  const i = list.findIndex((a) => a.id === viewer!.id);
  const next = list[i + d];
  if (!next) return;
  viewer = { ...viewer, id: next.id, zoom: null, x: 0, y: 0 };
  review.pin = null;
  render();
}

function viewerStage(): { stage: HTMLElement; world: HTMLElement } | null {
  const stage = document.querySelector<HTMLElement>(".dzv-stage");
  const world = stage?.querySelector<HTMLElement>(".dzv-world");
  return stage && world ? { stage, world } : null;
}
// Fit: the whole content inside the stage with a margin, never above 200%.
function fitViewer() {
  const s = viewerStage();
  if (!s || !viewer) return;
  // The review panel floats over the stage's right side; fit into the space left of it.
  const panel = document.querySelector<HTMLElement>(".dzv-body .dzr");
  const sw = s.stage.clientWidth - (panel ? panel.offsetWidth + 12 : 0);
  const sh = s.stage.clientHeight;
  const cw = s.world.offsetWidth;
  const ch = s.world.offsetHeight;
  const z = Math.min(2, (sw - 64) / cw, (sh - 64) / ch);
  viewer.zoom = null;
  applyViewer(z, (sw - cw * z) / 2, (sh - ch * z) / 2);
}
let viewerZ = 1;
function applyViewer(z: number, x: number, y: number) {
  const s = viewerStage();
  if (!s || !viewer) return;
  viewerZ = z;
  viewer.x = x;
  viewer.y = y;
  s.world.style.transform = `translate(${x}px, ${y}px) scale(${z})`;
  s.world.style.setProperty("--iz", String(1 / z));
  const pct = document.querySelector(".dzv-pct");
  if (pct) pct.textContent = `${Math.round(z * 100)}%`;
  document.querySelector(".dzv-fit")?.classList.toggle("on", viewer.zoom === null);
}
// Zoom around a point in the stage (its centre by default).
function zoomViewer(z: number, cx?: number, cy?: number) {
  const s = viewerStage();
  if (!s || !viewer) return;
  z = Math.min(8, Math.max(0.05, z));
  const px_ = cx ?? s.stage.clientWidth / 2;
  const py = cy ?? s.stage.clientHeight / 2;
  const wx = (px_ - viewer.x) / viewerZ;
  const wy = (py - viewer.y) / viewerZ;
  viewer.zoom = z;
  applyViewer(z, px_ - wx * z, py - wy * z);
}

function viewerPanel(): HTMLElement | null {
  if (!viewer) return null;
  const v = viewer;
  const c = byId.get(v.spec);
  const boards = vBoards(v.spec);
  // S-47: a snapshot draws once it has loaded.
  if (v.snap && !vSnap()) return null;
  const readOnly = !!v.snap;
  const ref = v.snap ? snapRefs(v.spec).find((x) => x.hash === v.snap) : undefined;
  if (!c || !boards.length) {
    viewer = null;
    return null;
  }
  if (v.mode === "one" && !boards.some((a) => a.id === v.id)) v.id = boards[0].id;
  const one = v.mode === "one" ? boards.find((a) => a.id === v.id)! : null;
  const variants = variantsIn(boards);
  // S-46: what the panel reviews: this artboard's variant, the variant picked on the board, or the whole design.
  if (variants.length && !variants.includes(review.sel)) review.sel = variants[0];
  const key = one ? keyOfBoard(v.spec, one) : variants.length ? review.sel : "";
  const fb = vFeedback(v.spec);
  const stOf = (k: string) => boards.find((a) => a.variant === k)?.status ?? "waiting";

  const abView = (a: Artboard, interactive: boolean) => h("div", { class: "dzv-ab", "data-ab": a.id }, designView(v.spec, a, 1), pinsOn(v.spec, a, interactive));
  const world =
    one
      ? h("div", { class: "dzv-world" }, abView(one, !readOnly))
      : h(
          "div",
          { class: "dzv-world board" },
          (variants.length ? variants : [""]).map((vr) =>
            h(
              "div",
              { class: `dzv-group${vr && vr === key ? " sel" : ""}`, "data-variant": vr },
              vr ? h("div", { class: "dzv-glabel" }, h("span", { class: "dz-letter" }, vr), h("span", {}, boards.find((a) => a.variant === vr)!.title), reviewPill(stOf(vr))) : null,
              h(
                "div",
                { class: "dzv-set" },
                boards
                  .filter((a) => !variants.length || a.variant === vr)
                  .map((a) => h("div", { class: "dzv-item" }, abView(a, !readOnly), h("div", { class: "dzv-cap" }, a.title))),
              ),
            ),
          ),
        );
  const z0 = v.zoom ?? viewerZ;
  world.style.transform = `translate(${v.x}px, ${v.y}px) scale(${z0})`;
  world.style.setProperty("--iz", String(1 / z0));

  const stage = h("div", { class: `dzv-stage${!readOnly ? " can-pin" : ""}` }, world, h("div", { class: "dzv-hint" }, readOnly ? "Read only. Drag to pan, Cmd+scroll to zoom, Esc to close" : one ? `${pinHint()}, Drag to pan, Cmd+scroll to zoom, Arrows to step, Esc to close` : `${pinHint()}, ${variants.length ? "Click to pick a variant, " : ""}Double-click to focus, Esc to close`));
  // Drag pans; a click without a drag drops a pin (one artboard) or picks a variant (whole board).
  // Pinch, Cmd or Ctrl scroll zooms at the pointer; plain scroll pans.
  let drag: { x: number; y: number; vx: number; vy: number; moved: boolean; target: HTMLElement } | null = null;
  stage.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const t = e.target as HTMLElement;
    if (t.closest(".dzv-pin, .dzv-pop")) return;
    drag = { x: e.clientX, y: e.clientY, vx: v.x, vy: v.y, moved: false, target: t };
    stage.setPointerCapture(e.pointerId);
    stage.classList.add("dragging");
  });
  // The stage captures the pointer to pan, so the browser sends clicks and double-clicks to the stage,
  // not the artboard: find the artboard under the pointer to focus it.
  stage.addEventListener("dblclick", (e) => {
    if (one) return;
    const ab = document.elementFromPoint(e.clientX, e.clientY)?.closest(".dzv-item")?.querySelector<HTMLElement>(".dzv-ab");
    if (ab?.dataset.ab) openViewer(v.spec, "one", ab.dataset.ab, true);
  });
  stage.addEventListener("pointermove", (e) => {
    shiftPin(e.shiftKey);
    if (!drag) return;
    if (Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) > 4) drag.moved = true;
    if (drag.moved) applyViewer(viewerZ, drag.vx + e.clientX - drag.x, drag.vy + e.clientY - drag.y);
  });
  stage.addEventListener("pointerup", (e) => {
    const d = drag;
    drag = null;
    stage.classList.remove("dragging");
    if (!d || d.moved) return;
    const ab = d.target.closest<HTMLElement>(".dzv-ab");
    if (ab && !readOnly && (e.shiftKey || tool === "comment")) {
      // S-46 req 1: Shift+click pins, in both views; on the whole board it also picks that artboard's
      // variant, so the panel shows the pin's thread. A plain click pins only with the comment tool.
      const r = ab.getBoundingClientRect();
      const x = Math.round((e.clientX - r.left) / viewerZ);
      const y = Math.round((e.clientY - r.top) / viewerZ);
      const vr = ab.closest<HTMLElement>(".dzv-group")?.dataset.variant;
      if (!one && vr && vr !== review.sel) review.sel = vr;
      // A half-typed pin moves to the new spot instead of being lost.
      review.pin = { ab: one ? one.id : ab.dataset.ab!, x, y, text: review.pin?.text ?? "" };
      review.focus = "pin";
      review.active = 0;
      render();
    } else if (!one) {
      const g = d.target.closest<HTMLElement>(".dzv-group");
      const vr = g?.dataset.variant;
      if (vr && vr !== review.sel) {
        review.sel = vr;
        render();
      }
    } else if (review.pin && !review.pin.text.trim()) {
      review.pin = null;
      render();
    }
  });
  stage.addEventListener("pointercancel", () => ((drag = null), stage.classList.remove("dragging")));
  stage.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const r = stage.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) zoomViewer(viewerZ * Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
      else applyViewer(viewerZ, v.x - e.deltaX, v.y - e.deltaY);
    },
    { passive: false },
  );

  const titleDrag = DESIGN_WIN && IN_APP ? { "data-tauri-drag-region": "" } : {};
  return h(
    "div",
    // The fade-in plays when the viewer opens, not on every update while it stays open.
    { class: `dzv-scrim${document.querySelector(".dzv-scrim") ? " stay" : ""}`, onclick: (e: Event) => !DESIGN_WIN && e.target === e.currentTarget && closeViewer() },
    h(
      "div",
      { class: "dzv" },
      h(
        "div",
        // S-45 req 14: in the app's design window this bar is the title bar (drag it to move the window).
        { class: "dzv-bar", ...titleDrag },
        h("span", { class: "dzv-id", ...titleDrag }, v.spec),
        one && one.variant && variants.length ? h("span", { class: "dz-letter" }, one.variant) : null,
        h("span", { class: "dzv-title", ...titleDrag }, one ? one.title : "All designs"),
        one ? h("span", { class: "dzv-size", ...titleDrag }, `${one.width.replace("px", "")} x ${one.height.replace("px", "")}`) : null,
        // S-47: an approved snapshot says so, with a way back to today's design.
        readOnly ? h("span", { class: "dzv-lock" }, svg(LOCK_ICON), ref && ref.version >= 0 ? `${snapLabel(ref)}, approved ${ago(ref.at)}` : `Approved ${ref ? ago(ref.at) : ""}`.trim()) : null,
        boards.length > 1 ? h("button", { class: "dzv-back", onclick: () => openViewer(v.spec, "board", undefined, true) }, svg(BOARD_ICON), "All designs") : null,
        one && boards.length > 1 ? stepNav(boardOrder(boards).indexOf(one), boards.length) : null,
        h("span", { class: "sp", ...titleDrag }),
        readOnly && designsOf(v.spec).length ? h("button", { class: "dzv-back", onclick: () => openViewer(v.spec, v.mode, v.mode === "one" && designsOf(v.spec).some((a) => a.id === v.id) ? v.id : undefined) }, "Open current") : null,
        // S-46 req 16: a comment that is not about one spot starts here.
        readOnly ? null : h("button", { class: `dzv-back${review.commenting ? " on" : ""}`, title: "Comment on the design", onclick: () => ((review.commenting = true), (review.focus = "comment"), render()) }, "Comment"),
        h(
          "div",
          { class: "dzv-zoom" },
          h("button", { class: `dzv-fit${v.zoom === null ? " on" : ""}`, onclick: () => fitViewer() }, "Fit"),
          h("button", { onclick: () => zoomViewer(1) }, "100%"),
          h("button", { title: "Zoom out", onclick: () => zoomViewer(viewerZ / 1.25) }, "-"),
          h("span", { class: "dzv-pct" }, `${Math.round(viewerZ * 100)}%`),
          h("button", { title: "Zoom in", onclick: () => zoomViewer(viewerZ * 1.25) }, "+"),
        ),
        h("button", { class: "kb", title: "Close (Esc)", onclick: closeViewer }, "Esc"),
      ),
      h("div", { class: "dzv-body" }, stage, reviewPanel(v.spec, key, v.mode)),
    ),
  );
}

// Runs before the sheet's own keys: Esc closes the canvas first, arrows step through artboards.
window.addEventListener(
  "keydown",
  (e) => {
    if (!viewer) return;
    if ((e.target as HTMLElement).closest("input, textarea")) return;
    // S-46 req 15: Cmd+Enter outside a note box sends the review.
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !viewer.snap && unsentIn(feedbackOf(viewer.spec))) {
      sendReview(viewer.spec);
      e.preventDefault();
    } else if (e.key === "Escape" && review.pin) {
      review.pin = null;
      review.focus = "";
      render();
    } else if (e.key === "Escape") closeViewer();
    else if (e.key === "ArrowLeft") stepViewer(-1);
    else if (e.key === "ArrowRight") stepViewer(1);
    else if (e.key === "ArrowUp" || e.key === "ArrowDown") e.preventDefault();
    else if (e.key === "=" || e.key === "+") zoomViewer(viewerZ * 1.25);
    else if (e.key === "-") zoomViewer(viewerZ / 1.25);
    else if (e.key === "0") zoomViewer(1);
    // S-46 req 13: C and V pick the tool on live designs; Cmd+C and Cmd+V stay copy and paste.
    else if ((e.key === "c" || e.key === "v") && !viewer.snap && !e.metaKey && !e.ctrlKey && !e.altKey) {
      setTool(e.key === "c" ? "comment" : "pointer");
      render();
    } else return;
    e.stopImmediatePropagation();
  },
  true,
);

// ---------- side sheet (S-22) ----------

let openId: string | null = decodeURIComponent(location.hash.slice(1)) || null;
let sheetTab: "overview" | "links" | "activity" | "file" | "code" = "overview";
let sheetFile: { id: string; text: string } | null = null;
// S-34: which version the Overview compares the spec with (an index into its versions, or -1 for none).
const compareSel = new Map<string, number>();
const versionsOf = (c: Card) => data.versions?.[c.id] ?? [];
function changedSinceApproved(c: Card): boolean {
  const v = versionsOf(c).find((x) => x.approved);
  return c.kind === "spec" && ["draft", "discussing"].includes(c.status) && !!v && v.body.trim() !== c.body.trim();
}
function compareIndex(c: Card): number {
  const vs = versionsOf(c);
  const sel = compareSel.get(c.id);
  if (sel !== undefined && sel < vs.length) return sel;
  return changedSinceApproved(c) ? vs.findIndex((x) => x.approved) : -1;
}
function versionLabel(vs: (Version & { approved: boolean; v?: number; edit?: number })[], i: number): string {
  const v = vs[i];
  const who = v.actor === "user" ? "you" : v.actor === "auto" ? "Spill" : named(v.agent);
  const what = i === vs.length - 1 ? "Current" : v.approved ? "Approved version" : i === 0 ? "First draft" : "Edited";
  // S-49: numbered by approval round; several edits within one version show as edits of it.
  const n = v.v ?? i + 1;
  const edits = vs.filter((x) => x.v === n).length;
  return `v${n}${edits > 1 && v.edit ? `, edit ${v.edit}` : ""} ${what}, ${who}, ${ago(v.at)}`;
}

// S-49: the spec's version ("v2"), or a newer version waiting for approval ("v3 new").
function verTag(c: Card): HTMLElement | null {
  if (c.kind !== "spec") return null;
  const x = data.specVersions?.[c.id] ?? { v: 1, isNew: false };
  const title = x.isNew ? `v${x.v}, waiting for approval${x.prevApprovedAt ? `. v${x.v - 1} approved ${ago(x.prevApprovedAt)}` : ""}` : `Version ${x.v}`;
  return h("span", { class: `ver${x.isNew ? " new" : ""}`, title }, `v${x.v}`, x.isNew ? h("b", {}, "new") : null);
}
function compareBar(c: Card): HTMLElement | null {
  const vs = versionsOf(c);
  if (vs.length < 2) return null;
  const ci = compareIndex(c);
  const sel = h(
    "select",
    { onchange: (e: Event) => (compareSel.set(c.id, Number((e.target as HTMLSelectElement).value)), designSel.delete(c.id), render()) },
    h("option", { value: "-1" }, "Nothing, show the spec"),
    vs.slice(0, -1).map((_, i) => h("option", { value: String(i), selected: i === ci ? "" : undefined }, versionLabel(vs, i))),
  ) as HTMLSelectElement;
  sel.value = String(ci);
  return compareRow(sel, ci >= 0 ? lineDiff(vs[ci].body, c.body) : null);
}
// The "Compared with" row: the version menu and, once one is picked, the counts.
function compareRow(sel: HTMLElement, d: DiffLine[] | null): HTMLElement {
  const n = (op: string) => (d ?? []).filter((l) => l.op === op).length;
  const mod = n("mod");
  return h("div", { class: "compare" }, h("span", {}, "Compared with"), sel, h("span", { class: "sp" }), d ? h("span", { class: "plus" }, `+${n("add")}`) : null, d ? h("span", { class: "minus" }, `-${n("del")}`) : null, mod ? h("span", { class: "tilde", title: `${mod} changed line${mod === 1 ? "" : "s"}` }, `~${mod}`) : null);
}
function diffView(c: Card): HTMLElement {
  return diffBlocks(versionsOf(c)[compareIndex(c)].body, c.body);
}
// The diff of an earlier text against the current one. Unchanged runs fold into one grey line
// naming their sections; the heading right before a change stays, so each change has its place.
function diffBlocks(before: string, after: string): HTMLElement {
  const lines = lineDiff(before, after).filter((l) => l.text.trim());
  const out: HTMLElement[] = [];
  const heading = (t: string) => /^#{1,6}\s/.test(t);
  const fold = (run: string[]) => {
    if (!run.length) return;
    const names = run.filter(heading).map((t) => t.replace(/^#+\s*/, ""));
    out.push(h("div", { class: "fold" }, names.length ? `${names.join(", ")} unchanged` : `${run.length} unchanged line${run.length === 1 ? "" : "s"}`));
  };
  let run: string[] = [];
  const flush = (beforeChange: boolean) => {
    const hi = beforeChange ? run.findLastIndex(heading) : -1;
    if (hi < 0) {
      if (run.length <= 2 && beforeChange) run.forEach((t) => out.push(h("div", { class: "dl same" }, h("span", { class: "op" }, ""), h("span", {}, t))));
      else fold(run);
    } else {
      fold(run.slice(0, hi));
      out.push(h("div", { class: "dh" }, run[hi].replace(/^#+\s*/, "")));
      const after = run.slice(hi + 1);
      if (after.length <= 2) after.forEach((t) => out.push(h("div", { class: "dl same" }, h("span", { class: "op" }, ""), h("span", {}, t))));
      else fold(after);
    }
    run = [];
  };
  for (const l of lines) {
    if (l.op === "same") {
      run.push(l.text);
      continue;
    }
    if (run.length) flush(true);
    // S-34 req 7: a changed line shows once, with only its removed and added words marked.
    if (l.op === "mod") out.push(h("div", { class: "dl mod" }, h("span", { class: "op" }, ""), h("span", {}, (l.segs ?? []).map((g) => (g.op === "same" ? g.text : h("span", { class: g.op === "add" ? "wa" : "wd" }, g.text))))));
    else out.push(h("div", { class: `dl ${l.op}` }, h("span", { class: "op" }, l.op === "add" ? "+" : "-"), h("span", {}, l.text)));
  }
  flush(false);
  return h("div", { class: "diff" }, out);
}

let commentDraft = "";
let commentFocused = false;
let commentError = "";

// A spec being built opens on its activity, the live record of the build.
function defaultTab(id: string): typeof sheetTab {
  const c = data.cards.find((x) => x.id === id);
  return c?.kind === "spec" && c.status === "active" ? "activity" : "overview";
}

let sheetScrollTo: string | null = null;
function openSheet(id: string, pan = false, scrollTo: string | null = null) {
  // S-68 req 16: a spec in discussion opens in its discussion window, where its latest is.
  const c = byId.get(id);
  if (c?.kind === "spec" && c.status === "discussing") {
    markSeen(id);
    if (openId) closeSheet();
    openDiscussion(id, scrollTo === "designs" && designsOf(id).length ? "designs" : null);
    if (pan) requestAnimationFrame(() => panTo(id));
    return;
  }
  sheetScrollTo = scrollTo;
  markSeen(id);
  if (scrollTo) sheetTab = "overview";
  if (openId !== id) {
    sheetTab = scrollTo ? "overview" : defaultTab(id);
    sheetFile = null;
    commentDraft = "";
    commentError = "";
  }
  openId = id;
  history.replaceState(null, "", `#${id}`);
  render();
  if (pan) requestAnimationFrame(() => panTo(id));
}
function closeSheet() {
  openId = null;
  history.replaceState(null, "", location.pathname);
  render();
}

// Cards in the same column as the open one, in board order.
function columnOf(id: string): string[] {
  const depth = (el: Element) => { let d = 0; for (let p = el.parentElement; p; p = p.parentElement) if (p.classList.contains("children")) d++; return d; };
  const el = document.querySelector(`#content [data-id="${id}"]`);
  if (!el) return [];
  const d = depth(el);
  return [...document.querySelectorAll<HTMLElement>("#content .card[data-id]")].filter((c) => depth(c) === d).map((c) => c.dataset.id!);
}
function stepSheet(by: number) {
  if (!openId) return;
  const col = columnOf(openId);
  const next = col[col.indexOf(openId) + by];
  if (next) openSheet(next, true);
}

window.addEventListener("keydown", (e) => {
  if (!openId) return;
  const t = e.target as HTMLElement;
  if (t.closest("input, textarea")) return;
  if (e.key === "Escape") closeSheet();
  else if (e.key === "ArrowUp") (e.preventDefault(), stepSheet(-1));
  else if (e.key === "ArrowDown") (e.preventDefault(), stepSheet(1));
});

function esc(t: string): string {
  return t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function inline(t: string): string {
  return esc(t).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
}
// Enough markdown for card bodies: headings, numbered and bulleted lists, paragraphs.
function markdown(src: string): HTMLElement {
  const out: string[] = [];
  let list: "ol" | "ul" | "ul in" | null = null; // "ul in": bullets under a numbered item
  const close = () => { if (list) out.push(`</${list.slice(0, 2)}>`); list = null; };
  for (const raw of src.split("\n")) {
    const line = raw.trimEnd();
    let m: RegExpExecArray | null;
    if ((m = /^#{2,}\s+(.*)$/.exec(line))) { close(); out.push(`<h4>${inline(m[1])}</h4>`); }
    else if ((m = /^\s*(\d+)\.\s+(.*)$/.exec(line))) { if (list !== "ol") { close(); out.push("<ol>"); list = "ol"; } out.push(`<li><span class="n">${m[1]}</span><span>${inline(m[2])}</span></li>`); }
    else if ((m = /^\s*[-*]\s+(.*)$/.exec(line))) { const kind = /^\s{2,}/.test(line) && (list === "ol" || list === "ul in") ? "ul in" : "ul"; if (list !== kind) { close(); out.push(kind === "ul" ? "<ul>" : '<ul class="in">'); list = kind; } out.push(`<li>${inline(m[1])}</li>`); }
    else if (!line.trim()) close();
    else { close(); out.push(`<p>${inline(line)}</p>`); }
  }
  close();
  const el = h("div", { class: "md" });
  el.innerHTML = out.join("");
  return el;
}

// S-68 req 17: a message shown as Markdown, in RichText.md's own look (its line types and classes),
// without an editor per message.
function richView(src: string, cls = ""): HTMLElement {
  const lines = parseMarkdown(src.trim());
  const nums = numberLines(lines);
  const el = h("div", { class: `rt-editor rt-view${cls ? ` ${cls}` : ""}` });
  lines.forEach((l, i) => {
    const row = document.createElement("div");
    row.className = "rt-line";
    row.dataset.type = l.type;
    if (l.type === "ul" || l.type === "ol" || l.type === "task") {
      row.dataset.indent = String(l.indent ?? 0);
      row.style.setProperty("--rt-indent", String(l.indent ?? 0));
    }
    if (l.type === "ol") row.dataset.n = String(nums[i] ?? l.start ?? 1);
    if (l.type === "task" && l.checked) row.dataset.checked = "";
    if (l.type === "code") row.textContent = l.text;
    else if (l.type !== "hr") appendInline(row, parseInline(l.text));
    if (!row.childNodes.length && l.type !== "hr") row.appendChild(document.createElement("br"));
    el.appendChild(row);
  });
  return el;
}
function appendInline(parent: Node, toks: Inline[]) {
  for (const t of toks) {
    if (typeof t === "string") parent.appendChild(document.createTextNode(t));
    else if (t.tag === "code") parent.appendChild(h("code", {}, t.text));
    else {
      const e = document.createElement(t.tag);
      if (t.tag === "a" && /^(https?:|mailto:)/i.test(t.href)) {
        e.setAttribute("href", t.href);
        e.setAttribute("target", "_blank");
        e.setAttribute("rel", "noreferrer");
      }
      appendInline(e, t.kids);
      parent.appendChild(e);
    }
  }
}

const LINK_LABEL: Record<string, string> = { blocked_by: "Blocked by", blocks: "Blocks", depends_on: "Depends on", answers: "Answers", answered_by: "Answered by", follows: "Follows", followed_by: "Followed by", replaces: "Replaces", replaced_by: "Replaced by", deletes: "Deletes" };

// S-33: an update the user asked for on a done spec, until Claude acts on it.
const updateOf = (c: Card) => (c.kind === "spec" && c.status === "done" ? pendingUpdate(c, data.cards, data.events) : null);

function statusPill(c: Card): HTMLElement {
  if (updateOf(c)) return h("span", { class: "spill-pill st-upd" }, "Update requested");
  const label = c.kind === "spec" ? (SPEC_STATUS_LABEL[c.status] ?? c.status) : c.status[0].toUpperCase() + c.status.slice(1);
  return h("span", { class: `spill-pill st-${c.status}` }, label);
}

function sheetLinks(c: Card): HTMLElement {
  if (!c.links.length) return h("div", { class: "empty-tab" }, "No links.");
  return h(
    "div",
    { class: "links" },
    c.links.map((l) => {
      const t = byId.get(l.target);
      return h(
        "button",
        // S-53: a deleted card's link stays as plain text.
        { class: "linkrow", disabled: !t, onclick: () => t && openSheet(l.target, true) },
        h("span", { class: "k" }, LINK_LABEL[l.type] ?? l.type),
        h("span", { class: "id" }, l.target),
        h("span", { class: "t" }, t?.title ?? "Deleted"),
        t ? h("span", { class: "s" }, t.kind === "spec" ? (SPEC_STATUS_LABEL[t.status] ?? t.status) : t.status) : null,
      );
    }),
  );
}

// S-56: a progress event's detail is "d of N", then one "n. text" line per step it finished.
function stepsOf(e: SpillEvent): { done: number; total: number; steps: { n: number; text: string }[] } {
  const [head = "", ...rest] = (e.detail ?? "").split("\n");
  const m = /^(\d+) of (\d+)/.exec(head);
  const steps = rest.map((l) => /^(\d+)\.\s*(.*)$/.exec(l)).filter((x): x is RegExpExecArray => !!x).map((x) => ({ n: Number(x[1]), text: x[2] }));
  return { done: m ? Number(m[1]) : 0, total: m ? Number(m[2]) : 0, steps };
}
const CHECK = `<svg width="8" height="8" viewBox="0 0 8 8"><path d="M1.5 4.2 3.2 5.8 6.5 2.3" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
function stepRow(n: number, text: string, done: boolean): HTMLElement {
  const box = h("span", { class: `ck${done ? " on" : ""}` });
  if (done) box.innerHTML = CHECK;
  return h("div", { class: "step" }, box, h("span", { class: "sn" }, String(n)), h("span", { class: "tx" }, text));
}

// Activity reads like a log: oldest at the top, newest at the bottom, where the sheet stays scrolled.
// Entries that arrive while it is open slide in, and a spec being built ends in a live row.
const seenEvents = new Map<string, Set<string>>();
function sheetActivity(c: Card): HTMLElement {
  const evs = data.events.filter((e) => e.card === c.id && e.action !== "focus");
  const held = stalledOn(c);
  const building = c.kind === "spec" && c.status === "active";
  if (!evs.length && !building) return h("div", { class: "empty-tab" }, "No activity yet.");
  const verb: Record<string, string> = { comment: "commented", status: "moved it", update: "updated", link: "linked", unlink: "unlinked", record: "recorded", draft_spec: "drafted it", ask: "asked", create: "created it", checks: "ran checks", redirect: "answered", update_request: "asked for an update" };
  const key = (e: SpillEvent) => `${e.at} ${e.action}`;
  const seen = seenEvents.get(c.id);
  seenEvents.set(c.id, new Set(evs.map(key)));
  // "queued -> active: note" or "draft -> approved (auto: reason)": the two statuses as pills, and
  // anything after the new status as its own line under them.
  const status = (d: string) => {
    const m = /^(\S+) -> (\S+?)(?::\s*|\s+|$)([\s\S]*)$/.exec(d);
    if (!m) return h("div", { class: "d" }, d);
    const note = m[3].trim().replace(/^\((.*)\)$/s, "$1");
    return h(
      "div",
      { class: "d" },
      h("div", { class: "move" }, h("span", { class: "st" }, m[1]), h("span", { class: "arr" }, "\u2192"), h("span", { class: "st to" }, m[2])),
      note ? h("div", { class: "note" }, note) : null,
    );
  };
  return h(
    "div",
    { class: "activity" },
    evs.map((e) =>
      e.action.startsWith("steps_")
        ? stepsEvent(e, seen && !seen.has(key(e)))
        : h(
        "div",
        { class: `ev ${e.actor}${seen && !seen.has(key(e)) ? " fresh" : ""}` },
        actorDot(e),
        h("div", { class: "body" }, h("div", { class: "line" }, h("b", {}, actorName(e)), h("span", {}, verb[e.action] ?? e.action), h("span", { class: "a" }, ago(e.at))), e.detail ? (e.action === "status" ? status(e.detail) : ["comment", "update_request", "redirect"].includes(e.action) ? h("div", { class: "d" }, richView(e.detail)) : h("div", { class: "d" }, e.detail)) : null),
      ),
    ),
    building
      ? quietFor(c)
        ? h("div", { class: "ev live quiet" }, agentDot(workerOf(c), "who"), h("div", { class: "body" }, h("div", { class: "line" }, h("b", {}, named(workerOf(c))), h("span", { class: "s" }, quietLabel(quietFor(c))), h("span", { class: "a" }, "its session may have stopped"))))
        : held.length
        ? h("div", { class: "ev live held" }, agentDot(workerOf(c), "who"), h("div", { class: "body" }, h("div", { class: "line" }, h("b", {}, named(workerOf(c))), h("span", { class: "s" }, waitingLabel(held)), h("span", { class: "a" }, "your answer lets the build go on"))))
        : h("div", { class: "ev live" }, agentDot(workerOf(c), "who"), h("div", { class: "body" }, h("div", { class: "line" }, h("b", {}, named(workerOf(c))), h("span", { class: "s" }, "building"), nextStep(c) ? h("span", { class: "a" }, nextStep(c)) : h("span", { class: "dots" }, h("i", { style: phase(1200) }), h("i", { style: phase(1200) }), h("i", { style: phase(1200) })))))
      : null,
  );
}

// S-56 (variant A): each progress report is its own entry. Planned and updated show the count;
// finished lists the steps it checked off, with the running total on the right.
function stepsEvent(e: SpillEvent, fresh: boolean | undefined): HTMLElement {
  const s = stepsOf(e);
  const title = e.action === "steps_planned" ? `planned ${s.total} steps` : e.action === "steps_updated" ? `updated the steps (${s.total} in all)` : s.steps.length === 1 ? `finished step ${s.steps[0].n}` : `finished ${s.steps.length} steps`;
  const done = e.action === "steps_done";
  return h(
    "div",
    { class: `ev ${e.actor}${fresh ? " fresh" : ""}` },
    actorDot(e),
    h(
      "div",
      { class: "body grow" },
      h("div", { class: "line" }, h("b", {}, actorName(e)), h("span", {}, title), h("span", { class: "a" }, ago(e.at)), done ? h("span", { class: "tot" }, `${s.done} of ${s.total}`) : null),
      done ? h("div", { class: "d steps" }, s.steps.map((x) => stepRow(x.n, x.text, true))) : h("div", { class: "d muted" }, `${s.done} of ${s.total} done`),
    ),
  );
}

// The step the live row names: the first one not done in the current list.
function nextStep(c: Card): string | null {
  const items = data.todos?.[c.id]?.items ?? [];
  const i = items.findIndex((x) => !x.done);
  return i < 0 ? null : `step ${i + 1}, ${items[i].text}`;
}

// S-35 / D-20: the files Claude touched building the spec, named "Code" beside the card's own File tab.
const filesOf = (c: Card) => data.files?.[c.id] ?? [];
function sheetCode(c: Card): HTMLElement {
  const files = filesOf(c);
  if (!files.length) return h("div", { class: "empty-tab" }, "No files recorded.");
  return h(
    "div",
    { class: "codefiles" },
    h("div", { class: "note" }, c.status === "replaced" ? "Recorded while building, and removed when this spec was replaced." : "Recorded while building. Replacing this spec removes these."),
    files.map((f) => h("div", { class: `frow ${f.change}` }, h("span", { class: "p" }, f.path), h("span", { class: "c" }, f.change))),
  );
}

function sheetFileTab(c: Card): HTMLElement {
  if (sheetFile?.id !== c.id) {
    fetch(`/api/cards/${c.id}/file`).then(async (r) => {
      sheetFile = { id: c.id, text: r.ok ? await r.text() : "Could not read the file." };
      if (openId === c.id && sheetTab === "file") render();
    });
    return h("div", { class: "empty-tab" }, "Loading...");
  }
  return h("pre", { class: "file" }, sheetFile.text);
}

function sheet(): HTMLElement | null {
  const c = openId ? byId.get(openId) : undefined;
  if (!c) return null;
  const sec = c.section ? byId.get(c.section) : undefined;
  const col = columnOf(c.id);
  const pos = col.indexOf(c.id);
  const evs = data.events.filter((e) => e.card === c.id && e.action !== "focus");
  const overviewTab: [typeof sheetTab, string, number | null] = ["overview", "Overview", null];
  const activityTab: [typeof sheetTab, string, number | null] = ["activity", "Activity", evs.length];
  const building = c.kind === "spec" && c.status === "active";
  const tabs: [typeof sheetTab, string, number | null][] = [...(building ? [activityTab, overviewTab] : [overviewTab, activityTab]), ["links", "Links", c.links.length], ...(filesOf(c).length ? [["code", "Code", filesOf(c).length] as [typeof sheetTab, string, number | null]] : []), ["file", "File", null]];
  const p = c.kind === "spec" ? progress(c) : null;
  const body =
    sheetTab === "links" ? sheetLinks(c)
    : sheetTab === "activity" ? sheetActivity(c)
    : sheetTab === "file" ? sheetFileTab(c)
    : sheetTab === "code" ? sheetCode(c)
    : h(
        "div",
        { class: "overview" },
        updateOf(c) ? redirectBox(updateOf(c)!.texts.join("\n\n"), "Your update") : null,
        p && p.total && ["active", "done"].includes(c.status) ? h("div", { class: "built" }, `${p.done} of ${p.total} built`) : null,
        // S-12 req 3: what a decision changed.
        c.kind === "decision" && changedBy(c).length
          ? h("div", { class: "changed" }, "Changed: ", changedBy(c).flatMap((id, i) => [i ? ", " : "", h("button", { class: "qid", onclick: () => openSheet(id, true) }, id)]))
          : null,
        compareBar(c),
        compareIndex(c) >= 0 ? diffView(c) : markdown(c.body),
        compareIndex(c) >= 0 && snapOfVersion(c.id, compareIndex(c)) ? designChanges(c, snapOfVersion(c.id, compareIndex(c))!) : null,
        c.kind === "spec" ? null : designsSection(c),
        checksBox(c),
        tasksBox(c),
        c.kind === "question" && c.status === "open" ? (redirectNote(c) !== null ? redirectBox(redirectNote(c)!) : answerForm(c, options(c))) : null,
      );
  // An open question's options are the answer buttons below, not a second list.
  if (c.kind === "question" && c.status === "open" && options(c).length && sheetTab === "overview") withoutOptions(body);

  // A comment can run to several lines: the box grows with it; Enter sends, Shift+Enter breaks the
  // line. Live redraws keep the draft, the focus and the caret.
  // S-33: on a done spec the box asks for an update; while one is open it adds to it.
  const updating = c.kind === "spec" && c.status === "done";
  const pendingUpd = updateOf(c);
  const input = h("textarea", { rows: 1, placeholder: updating ? (pendingUpd ? "Add to the update" : `How should ${c.id} be updated?`) : `Comment to ${worker(c)} about ${c.id}` }) as HTMLTextAreaElement;
  input.value = commentDraft;
  const grow = () => {
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight + 2}px`;
  };
  requestAnimationFrame(grow);
  input.oninput = () => {
    commentDraft = input.value;
    grow();
  };
  input.onfocus = () => (commentFocused = true);
  input.onblur = () => setTimeout(() => input.isConnected && (commentFocused = false), 0);
  if (commentFocused)
    setTimeout(() => {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }, 0);
  const send = async () => {
    const text = input.value;
    if (!text.trim()) return;
    commentDraft = "";
    commentError = "";
    input.value = "";
    grow();
    const e = await post(`/api/cards/${c.id}/${updating ? "update" : "comment"}`, { text });
    if (e) {
      commentDraft = text;
      commentError = e;
      render();
    }
  };
  const updateBtn = updating ? (h("button", { class: "btn primary", onclick: send }, pendingUpd ? "Send" : "Update") as HTMLButtonElement) : null;
  input.onkeydown = (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
    if (e.key === "Escape") input.blur();
  };
  const acts = c.kind === "spec" ? [specActions(c, () => input.value), revertAction(c, () => input.value)].filter((x): x is HTMLElement => !!x) : [];
  const actions = acts.length ? h("div", { style: "display:flex;flex-direction:column;gap:8px" }, acts) : null;

  return h(
    "aside",
    { class: "sheet" },
    h(
      "div",
      { class: "sheet-head" },
      h(
        "div",
        { class: "meta" },
        h("span", { class: "id" }, c.id),
        sec ? h("span", {}, sec.title) : null,
        h("span", { class: "sp" }),
        pos >= 0 ? h("span", { class: "pos" }, `${pos + 1} of ${col.length}`) : null,
        h("button", { class: "kb", title: "Previous (Up)", disabled: pos <= 0, onclick: () => stepSheet(-1) }, "↑"),
        h("button", { class: "kb", title: "Next (Down)", disabled: pos < 0 || pos >= col.length - 1, onclick: () => stepSheet(1) }, "↓"),
        h("button", { class: "kb", title: "Close (Esc)", onclick: closeSheet }, "Esc"),
      ),
      h("h2", {}, c.title),
      h("div", { class: "prov" }, statusPill(c), verTag(c), changedSinceApproved(c) ? h("span", { class: "spill-pill st-changed" }, "Changed since approved") : null, h("span", {}, provenance(c) ?? "")),
      h(
        "div",
        { class: "tabs" },
        tabs.map(([k, label, n]) => h("button", { class: `tab${sheetTab === k ? " on" : ""}`, onclick: () => ((sheetTab = k), render()) }, label, n ? h("span", {}, String(n)) : null)),
      ),
    ),
    h("div", { class: "sheet-body" }, body),
    c.kind === "spec"
      ? h("div", { class: "sheet-foot" }, discussButton(c))
      : h("div", { class: "sheet-foot" }, h("div", { class: `reason comment${updateBtn ? " upd" : ""}` }, input, updateBtn), commentError ? h("div", { class: "err" }, commentError) : null, actions),
  );
}

// S-68 req 1: the spec viewer's comment box is now the button that opens the spec's discussion.
function discussButton(c: Card): HTMLElement {
  const n = commentCount(c);
  const w = specWaits(c);
  const open = w.questions.length + w.designs.length;
  const sub = [n ? `${n} message${n === 1 ? "" : "s"}` : "", open ? `${open} open question${open === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ");
  return h("button", { class: "discuss-btn", onclick: () => openDiscussion(c.id) }, h("b", {}, "Discuss this spec"), sub ? h("span", {}, sub) : null, h("span", { class: "sp" }), svg(EXPAND_ICON));
}

// ---------- message Claude from the top bar (S-23) ----------

let msgOpen = false;
let msgError = "";
// S-8 / S-30: what is typed in each box, by key: "" is the new message box, else a thread being replied to.
type Draft = { text: string; files: { name: string; type: string; size: number; data: string; url?: string }[] };
const drafts = new Map<string, Draft>();
function draft(key: string): Draft {
  let d = drafts.get(key);
  if (!d) drafts.set(key, (d = { text: "", files: [] }));
  return d;
}
function hasDrafts(): boolean {
  return [...drafts.values()].some((d) => d.text.trim() || d.files.length);
}
let msgSending = false;
// S-30: the ring spins from the moment of sending, before the server has the message.
let msgPending = false;
let replyTo: string | null = null;
let olderShown = 3;
let seenAtOpen = "";
// Cards animate in only on the first build after opening, not on later rebuilds.
let animateIn = false;
let unreadTimer: ReturnType<typeof setTimeout> | null = null;
const expanded = new Set<string>();
let lastReplyAt: string | null = null;
let replyUntil = 0;
let seenReplyAt = (() => {
  try {
    return localStorage.getItem("spill.seenReply") ?? "";
  } catch {
    return "";
  }
})();

const MSG_ICON = `<svg width="16" height="16" viewBox="0 0 16 16"><path d="M3 4.5A1.5 1.5 0 0 1 4.5 3h7A1.5 1.5 0 0 1 13 4.5v5A1.5 1.5 0 0 1 11.5 11H7l-3 2.5V11A1 1 0 0 1 3 10z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>`;

function messages() {
  return data.messages ?? data.events.filter((e) => e.card === "-" && (e.action === "message" || e.action === "reply"));
}
function latestReply() {
  return [...messages()].reverse().find((e) => e.action === "reply");
}
function markRepliesSeen() {
  const r = latestReply();
  if (!r || r.at <= seenReplyAt) return;
  seenReplyAt = r.at;
  try {
    localStorage.setItem("spill.seenReply", r.at);
  } catch {}
}
function missedReplies() {
  return messages().filter((e) => e.action === "reply" && e.at > seenReplyAt);
}
function openMessage() {
  msgOpen = true;
  msgError = "";
  olderShown = 3;
  animateIn = true;
  seenAtOpen = seenReplyAt;
  replyUntil = 0;
  markRepliesSeen();
  render();
}
function closeMessage() {
  msgOpen = false;
  replyTo = null;
  render();
}

// A reply that arrives while the app is open drops under the bar for 8 seconds.
function trackReply() {
  const r = latestReply();
  if (lastReplyAt === null) lastReplyAt = r?.at ?? "";
  else if (r && r.at !== lastReplyAt) {
    lastReplyAt = r.at;
    replyUntil = Date.now() + 8000;
    // Seen only if it pops up where the user can see it; otherwise it waits as a badge on the button.
    if (document.visibilityState === "visible" && document.hasFocus()) markRepliesSeen();
    setTimeout(render, 8050);
  }
}

window.addEventListener("keydown", (e) => {
  if (e.key === "," && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    return openSettings();
  }
  if (e.key === "Escape" && settingsOpen) return closeSettings();
  if (e.key === "Escape" && msgOpen) return closeMessage();
  if (e.key !== "/" || msgOpen || e.metaKey || e.ctrlKey) return;
  if ((e.target as HTMLElement).closest("input, textarea")) return;
  e.preventDefault();
  openMessage();
});
// S-8 / S-30: clicking away with nothing typed closes all the cards.
window.addEventListener("mousedown", (e) => {
  if (msgOpen && !hasDrafts() && !(e.target as HTMLElement).closest(".fab-wrap")) closeMessage();
});

// ---------- toolbar: project menu and search (S-7) ----------

let menuOpen = false;
let menuSections = false;
let searchOpen = false;
let searchQ = "";
let searchFilter: "needs" | "building" | "questions" | "drafts" | null = null;
let searchSel = 0;
let searchShown = false;
const searchCaret = { start: -1, end: -1 };

const FILTERS: { key: NonNullable<typeof searchFilter>; label: string; test: (c: Card) => boolean }[] = [
  { key: "needs", label: "Needs you", test: needsYou },
  { key: "building", label: "Building", test: (c) => c.kind === "spec" && c.status === "active" },
  { key: "questions", label: "Open questions", test: (c) => c.kind === "question" && c.status === "open" },
  { key: "drafts", label: "Drafts", test: (c) => c.kind === "spec" && c.status === "draft" },
];

function openSearch(filter: typeof searchFilter = null, q = "") {
  searchOpen = true;
  menuOpen = false;
  searchFilter = filter;
  searchQ = q;
  searchSel = 0;
  searchCaret.start = searchCaret.end = -1;
  render();
}
function closeSearch() {
  searchOpen = false;
  render();
}
function searchResults(): Card[] {
  const q = searchQ.trim().toLowerCase();
  const f = FILTERS.find((x) => x.key === searchFilter);
  const rank = (c: Card) => ({ spec: 0, question: 1, decision: 2, section: 3 })[c.kind];
  return data.cards
    .filter((c) => c.kind !== "section" && (!f || f.test(c)) && (!q || c.id.toLowerCase().includes(q) || c.title.toLowerCase().includes(q)))
    .sort((a, b) => rank(a) - rank(b) || Number(b.id.toLowerCase() === q) - Number(a.id.toLowerCase() === q) || num(b.id) - num(a.id));
}
function chooseResult(c: Card) {
  searchOpen = false;
  searchQ = "";
  render();
  requestAnimationFrame(() => panTo(c.id));
}
function resultLabel(c: Card): HTMLElement | null {
  const tag = (t: string, color = "var(--muted)") => h("span", { class: "rl", style: `color:${color}` }, t);
  if (c.kind === "decision") return null;
  if (c.kind === "question") return c.status === "open" ? tag(options(c).length ? (c.select === "multi" ? "Pick any" : "Pick one") : "Needs you", "var(--amber-text)") : tag(c.status === "answered" ? "Answered" : "Dropped");
  if (needsYou(c)) return tag("Needs you", "var(--amber-text)");
  if (c.status === "active") return tag("Building", "var(--text)");
  if (c.status === "approved") return tag("Press Build", "var(--green-text)");
  if (c.status === "queued") return tag("Queued", "var(--green-text)");
  const q = waitsOn(c).filter((x) => x.kind === "question").length;
  if (q) return tag(`${q} question${q === 1 ? "" : "s"}`);
  return tag(SPEC_STATUS_LABEL[c.status] ?? c.status);
}
function mark(text: string): (string | HTMLElement)[] {
  const q = searchQ.trim();
  const i = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  return i < 0 ? [text] : [text.slice(0, i), h("b", {}, text.slice(i, i + q.length)), text.slice(i + q.length)];
}
function cardIcon(c: Card): string {
  if (c.kind === "question") return c.status === "open" ? ICON.question : ICON.questionDone;
  if (c.kind === "decision") return ICON.questionDone;
  return ICON[c.status as keyof typeof ICON] ?? ICON.draft;
}
function searchDrop(): HTMLElement {
  const results = searchResults();
  searchSel = Math.max(0, Math.min(searchSel, results.length - 1));
  const input = h("input", { class: "s-input", placeholder: "Search specs, questions, decisions" }) as HTMLInputElement;
  input.value = searchQ;
  input.oninput = () => {
    searchQ = input.value;
    searchSel = 0;
    searchCaret.start = input.selectionStart ?? -1;
    searchCaret.end = input.selectionEnd ?? -1;
    render();
  };
  input.onkeydown = (e) => {
    if (e.key === "Escape") return closeSearch();
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      searchSel = Math.max(0, Math.min(results.length - 1, searchSel + (e.key === "ArrowDown" ? 1 : -1)));
      return render();
    }
    if (e.key === "Enter" && results[searchSel]) chooseResult(results[searchSel]);
  };
  setTimeout(() => {
    input.focus();
    const end = input.value.length;
    input.setSelectionRange(searchCaret.start >= 0 ? searchCaret.start : end, searchCaret.end >= 0 ? searchCaret.end : end);
  }, 0);
  const groups: [string, Card[]][] = [
    ["Specs", results.filter((c) => c.kind === "spec")],
    ["Questions", results.filter((c) => c.kind === "question")],
    ["Decisions", results.filter((c) => c.kind === "decision")],
  ];
  let i = -1;
  // The open animation plays once; renders while it stays open (typing, arrows, live updates) skip it.
  const stay = searchShown;
  searchShown = true;
  return h(
    "div",
    { class: `search-drop${stay ? " stay" : ""}` },
    h("div", { class: "s-head" }, svg(SEARCH_ICON), input, h("span", { class: "kbd" }, "Esc")),
    h(
      "div",
      { class: "s-filters" },
      FILTERS.map((f) => {
        const n = data.cards.filter(f.test).length;
        return h(
          "button",
          { class: `s-filter${searchFilter === f.key ? " on" : ""}${f.key === "needs" ? " needs" : ""}`, onclick: () => ((searchFilter = searchFilter === f.key ? null : f.key), (searchSel = 0), render()) },
          f.label,
          h("span", {}, String(n)),
        );
      }),
    ),
    h(
      "div",
      { class: "s-results" },
      results.length ? null : h("div", { class: "s-empty" }, "No matches"),
      groups
        .filter(([, cs]) => cs.length)
        .flatMap(([title, cs]) => [
          h("div", { class: "s-group" }, title),
          ...cs.map((c) => {
            const idx = ++i;
            return h(
              "div",
              {
                class: `s-row${idx === searchSel ? " sel" : ""}`,
                // Hover moves the highlight in place: a full render here rebuilt the list under the
                // pointer, replaying the open animation and dropping clicks.
                onmousemove: (e: MouseEvent) => {
                  if (idx === searchSel) return;
                  searchSel = idx;
                  const row = e.currentTarget as HTMLElement;
                  row.parentElement?.querySelectorAll(".s-row.sel").forEach((r) => r.classList.remove("sel"));
                  row.classList.add("sel");
                },
                // On press, so a live re-render between press and release cannot swallow the choice.
                onmousedown: (e: MouseEvent) => (e.preventDefault(), chooseResult(c)),
              },
              svg(cardIcon(c).replace(/width="16" height="16"/, 'width="14" height="14"')),
              h("span", { class: "id" }, c.id),
              h("span", { class: "t" }, ...mark(c.title)),
              resultLabel(c),
            );
          }),
        ]),
    ),
    h("div", { class: "s-foot" }, h("span", {}, "Enter to focus on canvas"), h("span", {}, "Up and down to move")),
  );
}
function projectMenu(): HTMLElement {
  const secs = data.cards.filter((c) => c.kind === "section");
  const decisions = data.cards.filter((c) => c.kind === "decision").length;
  const item = (label: string, opts: { right?: string; onclick?: () => void; soon?: boolean; chev?: boolean } = {}) =>
    h(
      "button",
      { class: `pm-item${opts.soon ? " soon" : ""}`, disabled: opts.soon ? "" : undefined, title: opts.soon ? "Not available yet" : undefined, onclick: opts.onclick },
      h("span", {}, label),
      h("span", { class: "sp" }),
      opts.soon ? h("span", { class: "r" }, "Soon") : opts.right ? h("span", { class: "r" }, opts.right) : null,
    );
  return h(
    "div",
    { class: "project-menu" },
    h("div", { class: "pm-head" }, h("b", {}, data.project || "Spill"), data.root ? h("span", {}, data.root.replace(/^\/Users\/[^/]+/, "~")) : null),
    item("Switch project", { soon: true }),
    item("Sections", { right: String(secs.length), onclick: () => ((menuSections = !menuSections), render()) }),
    menuSections
      ? h(
          "div",
          { class: "pm-sub" },
          secs.map((sec) =>
            h(
              "button",
              {
                class: "pm-item",
                onclick: () => {
                  menuOpen = false;
                  render();
                  requestAnimationFrame(() => document.querySelector(`[data-sec="${sec.id}"]`)?.scrollIntoView({ behavior: "smooth", block: "start" }));
                },
              },
              h("span", {}, sec.title),
            ),
          ),
        )
      : null,
    item("Decisions log", { right: String(decisions), onclick: () => openSearch(null, "D-") }),
    // S-73 req 2: copy the board's connect line.
    item("Connect an agent...", {
      right: connected() ? (agentState(connected()!.name).login ? "Login required" : `${named(connected()!.name)}, ${agentState(connected()!.name).word}`) : "None",
      onclick: async () => {
        menuOpen = false;
        render();
        toast((await copyConnect()) ? "Connect line copied. Paste it into any agent." : "Could not copy the connect line");
      },
    }),
    item("Open .spill folder", { onclick: () => (post("/api/open-folder", {}), (menuOpen = false), render()) }),
    h("div", { class: "pm-sep" }),
    item("Settings...", { right: "Cmd ,", onclick: () => openSettings() }),
  );
}

// ---------- settings (S-39) ----------
type Theme = "system" | "light" | "dark";
let settingsOpen = false;
let settingsTab: "general" | "agents" | "appearance" = "general";
// Starts from what index.html applied before first paint, so the shared setting can undo it.
let theme: Theme = (document.documentElement.dataset.theme as Theme | undefined) ?? "system";
let spillVersion = "";
// S-72: where the spill command is linked on the PATH, if anywhere.
let spillCli: string | null = null;
let cliNote = "";
function applyTheme(t: Theme) {
  theme = t;
  if (t === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  try {
    localStorage.setItem("spill.theme", t);
  } catch {}
}
// S-72: ask the app to link the bundled spill into the PATH.
async function linkCli() {
  cliNote = (await post("/api/cli-link", {})) ?? "";
  await syncSettings();
  render();
}

// Every window reads the shared choice from ~/.spill/settings.json, so a change in one reaches the rest.
async function syncSettings() {
  try {
    const s = await (await fetch("/api/settings")).json();
    spillVersion = s.version ?? "";
    if ((s.cli ?? null) !== spillCli) {
      spillCli = s.cli ?? null;
      if (settingsOpen) render();
    }
    if (s.theme !== theme) {
      applyTheme(s.theme);
      if (settingsOpen) render();
    }
  } catch {}
}
syncSettings();
setInterval(syncSettings, 3000);
// The panel fades in only when it opens, not on every redraw (no blink when switching sections).
let settingsEnter = false;
function openSettings(tab: typeof settingsTab = "general") {
  settingsEnter = !settingsOpen;
  settingsOpen = true;
  settingsTab = tab;
  if (tab !== "appearance") void loadAgents();
  menuOpen = false;
  render();
}
function closeSettings() {
  settingsOpen = false;
  render();
}
(window as any).spillSettings = () => openSettings();
function pickTheme(t: Theme) {
  applyTheme(t);
  post("/api/settings", { theme: t });
  render();
}
// S-39 v2: Settings is a sidebar of sections and a content pane that scrolls on its own. Every setting
// is one row: a label, an optional help line, and its control on the right.
type AgentRow = { name: string; command: string[]; state?: string; error?: string };
type JoinedRow = { name: string; board: string; at: string; seen: string };
let agentsInfo: { agents: AgentRow[]; default: string | null; projectDefault: string | null; parallel: number; joined?: JoinedRow[]; connectLine?: string } | null = null;
let agentsError = "";
async function loadAgents() {
  const before = JSON.stringify([agentsInfo?.joined, agentsInfo?.connectLine]);
  try {
    agentsInfo = await (await fetch("/api/agents")).json();
  } catch {}
  // S-73: the blank board's Connect box, the top bar and the menu show who is connected.
  if (settingsOpen || JSON.stringify([agentsInfo?.joined, agentsInfo?.connectLine]) !== before) {
    fabKey = "";
    render();
  }
}

// ---------- connect an agent (S-73) ----------
// The board's connect line (D-88): pasted into any agent, it runs `spill agent connect` and joins.
let connectCopied = false;
// Who drafts a blank board: the primary agent, else the one that joined last.
const drafter = () => data.primary ?? connected()?.name;
const connected = (): JoinedRow | null => agentsInfo?.joined?.[0] ?? null;
const recentlySeen = (j: JoinedRow) => Date.now() - Date.parse(j.seen) < 10 * 60_000;
// Settings says only this much about an agent: whether it would get your work now. One Spill starts was
// available when last checked; one that joined answered Spill's test, or was seen in the last 10 minutes.
function agentAvailable(name: string): boolean {
  const run = agentsInfo?.agents.find((a) => named(a.name) === name);
  if (run) return run.state === "available";
  const l = data.names?.[name]?.link?.state;
  const j = agentsInfo?.joined?.find((x) => named(x.name) === name);
  return l === "connected" || (l !== "unreachable" && l !== "login" && !!j && recentlySeen(j));
}
async function copyConnect(): Promise<boolean> {
  const line = agentsInfo?.connectLine;
  if (!line) return false;
  let ok = false;
  try {
    await navigator.clipboard.writeText(line);
    ok = true;
  } catch {
    const t = document.body.appendChild(h("textarea", { style: "position:fixed;opacity:0" }) as HTMLTextAreaElement);
    t.value = line;
    t.select();
    ok = document.execCommand("copy");
    t.remove();
  }
  if (ok) {
    connectCopied = true;
    fabKey = "";
    render();
  }
  return ok;
}
let toastTimer = 0;
function toast(text: string) {
  document.querySelector(".toast")?.remove();
  const el = document.body.appendChild(h("div", { class: "toast", role: "status" }, text));
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.remove(), 2600);
}
// S-75 req 12: where an agent on this board stands, in the words every place shows.
const HOW: Record<string, string> = { session: "Wakes through its Claude session.", command: "Wakes with its own command.", start: "Spill starts it.", listener: "Wakes through its listener." };
// S-75 v3 req 23: a missing Claude login, said plainly and the same way everywhere.
const loginLine = (name: string) => `Spill needs you to sign in to Claude before it can wake ${named(name)}. Run \`claude auth login\` in a terminal and sign in. Spill connects by itself after that.`;
const loginText = (name: string) => loginLine(name).split("`").map((t, i) => (i % 2 ? h("code", { class: "cb-code" }, t) : t));
function agentState(name: string): { word: string; line: string; sent?: string; retry?: true; ok?: true; login?: true } {
  const n = data.names?.[named(name)];
  const l = n?.link;
  if (n?.ask) return { word: "waiting for you", line: "Waiting for you to allow its command." };
  if (n?.how === "none") return { word: "joined", line: "Spill can't wake it. It sees the board when it looks." };
  if (!n?.how) return { word: "joined, not checked yet", line: `Waiting for ${named(name)} to choose how Spill wakes it.` };
  if (l?.state === "connected") return { word: "connected", ok: true, line: `${HOW[n.how]}${l.sent && l.answered && !l.missed ? ` Answered in ${Math.max(1, Math.round((Date.parse(l.answered) - Date.parse(l.sent)) / 1000))} s.` : ""}` };
  if (l?.state === "login") return { word: "login required", retry: true, login: true, line: loginLine(name).replaceAll("`", "") };
  if (l?.state === "unreachable") return { word: "can't be reached", retry: true, line: `${sentence(l.error ?? "It did not answer")} Your messages are kept on the board.` };
  return { word: "being checked", line: `Waiting for ${named(name)} to ${l?.step === "Taken" ? "answer" : "take it"}.`, sent: l?.sent };
}
const sentence = (s: string) => `${s[0].toUpperCase()}${s.slice(1)}${/[.!?]$/.test(s) ? "" : "."}`;
const sentAgo = (iso: string) => `Test message sent ${Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000))} s ago. `;
setInterval(() => document.querySelectorAll<HTMLElement>("[data-sent]").forEach((e) => (e.textContent = sentAgo(e.dataset.sent!))), 1000);
const agentsHere = () => (agentsInfo?.joined ?? []).map((j) => named(j.name)).filter((n) => data.names?.[n]?.here);
async function wakeAnswer(name: string, action: "allow" | "refuse" | "retry", command?: string) {
  if (!(await agentAction({ action, name, command }))) toast(agentsError);
  await load();
}
// Req 9: the command an agent gave, allowed with one click.
function allowBox(name: string): HTMLElement {
  const n = data.names![name];
  return h(
    "div",
    { class: "connect-box" },
    h("div", { class: "cb-head" }, agentDot(name), h("b", { class: "cb-ask" }, n.how === "start" ? `Let Spill run this command to start ${name}?` : `Let Spill run this command to wake ${name}?`)),
    h("span", { class: "cb-hint" }, `${name} chose it while connecting. Spill runs it on this Mac each time you build, answer or message, and asks again if it changes.`),
    h("div", { class: "cb-line mono" }, n.ask!),
    h("div", { class: "cb-acts" }, h("button", { class: "btn", onclick: () => void wakeAnswer(name, "refuse", n.ask) }, "Don't allow"), h("button", { class: "btn primary", onclick: () => void wakeAnswer(name, "allow", n.ask) }, "Allow")),
  );
}
// Req 14: an agent that did not get the user's actions.
function missedBox(name: string): HTMLElement {
  const l = data.names![name].link!;
  if (l.state === "login")
    return h(
      "div",
      { class: "connect-box" },
      h("div", { class: "cb-head" }, agentDot(name), h("b", { class: "cb-ask" }, "Claude login required"), h("span", { class: "sp" }), h("button", { class: "btn", onclick: () => void wakeAnswer(name, "retry") }, "Try again")),
      h("span", { class: "cb-hint" }, ...loginText(name), l.missed ? ` ${l.missed === 1 ? "1 message is" : `${l.missed} messages are`} waiting for it.` : null),
    );
  const over = (l.tries ?? 1) > 1 ? `Spill tried ${l.tries} times` : "Spill tried once";
  return h(
    "div",
    { class: "connect-box" },
    h(
      "div",
      { class: "cb-head" },
      agentDot(name),
      h("span", { class: "cb-who" }, h("b", {}, name), l.missed === 1 ? " didn't get your last message" : ` didn't get your last ${l.missed} messages`),
      h("span", { class: "sp" }),
      h("button", { class: "btn", onclick: () => openSettings("agents") }, "Open Settings"),
      h("button", { class: "btn primary", onclick: () => void wakeAnswer(name, "retry") }, "Try again"),
    ),
    h("span", { class: "cb-hint" }, `${over}: ${(l.error ?? "it did not answer").replace(/[.]$/, "")}. ${l.missed === 1 ? "It is" : "They are"} kept, and ${name} gets ${l.missed === 1 ? "it" : "them"} once Spill can reach it.`),
  );
}
const askBoxes = () => agentsHere().filter((n) => data.names![n].ask).map(allowBox);
function connectBox(): HTMLElement {
  const j = connected();
  const line = agentsInfo?.connectLine ?? "";
  const copy = (label: string, cls = "") => h("button", { class: `btn${cls}`, disabled: !line, onclick: () => void copyConnect() }, connectCopied && !j ? "Copied" : label);
  if (j) {
    const name = named(j.name);
    const s = agentState(name);
    return h(
      "div",
      { class: "connect-box" },
      h(
        "div",
        { class: "cb-head" },
        agentDot(name),
        s.login ? h("b", { class: "cb-ask" }, "Claude login required") : h("span", { class: "cb-who" }, h("b", {}, name), /^joined/.test(s.word) ? ` ${s.word}` : ` ${s.word === "can't be reached" ? "" : "is "}${s.word}`),
        h("span", { class: "sp" }),
        s.retry ? h("button", { class: "btn", onclick: () => void wakeAnswer(name, "retry") }, "Try again") : s.ok || s.word === "joined" ? copy("Copy connect line") : null,
      ),
      h("span", { class: "cb-hint" }, s.sent ? h("span", { "data-sent": s.sent }, sentAgo(s.sent)) : null, ...(s.login ? loginText(name) : [s.line])),
    );
  }
  return h(
    "div",
    { class: "connect-box" },
    h("div", { class: "cb-head" }, h("i", { class: "adot" }), h("span", { class: "cb-who" }, connectCopied ? "Waiting for an agent to connect" : "No agent connected"), h("span", { class: "sp" }), copy("Copy connect line", connectCopied ? " copied" : " primary")),
    h("div", { class: "cb-line mono" }, line || "Loading"),
    h("span", { class: "cb-hint" }, "Paste it into any agent that runs commands (Claude Code, Codex, OpenCode, a local agent). It learns Spill, reads your first message and drafts the board."),
  );
}
// On a board with cards, what needs the user about an agent sits at the bottom, one at a time.
const noticeRoot = document.body.appendChild(h("div", { class: "agent-notice" }));
let noticeKey = "";
function updateNotice() {
  const here = data.blank || DESIGN_WIN || settingsOpen ? [] : agentsHere();
  const ask = here.find((n) => data.names![n].ask);
  const missed = here.find((n) => data.names![n].link?.state === "login") ?? here.find((n) => data.names![n].link?.state === "unreachable" && data.names![n].link!.missed);
  const key = JSON.stringify([ask, ask && data.names![ask].ask, missed, missed && data.names![missed].link]);
  if (key === noticeKey) return;
  noticeKey = key;
  noticeRoot.replaceChildren(...(ask ? [allowBox(ask)] : missed ? [missedBox(missed)] : []));
}
async function agentAction(body: Record<string, unknown>) {
  const r = await fetch("/api/agents", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  const j = r ? await r.json().catch(() => ({})) : { error: "Spill did not answer" };
  agentsError = j.error ?? "";
  await loadAgents();
  return !j.error;
}
function stRow(label: string, help: string | null, ...control: (Node | string | null)[]): HTMLElement {
  return h("div", { class: "st-row" }, h("div", { class: "st-lbl" }, h("span", { class: "k" }, label), help ? h("span", { class: "help" }, help) : null), h("div", { class: "v" }, ...control));
}
function stGroup(title: string, help: string | null, ...rows: (HTMLElement | null)[]): HTMLElement {
  return h("section", { class: "st-sec" }, h("div", { class: "st-sec-head" }, h("b", {}, title), help ? h("span", {}, help) : null), h("div", { class: "st-group" }, ...rows));
}
function stSegment<T extends string | number>(options: [T, string][], value: T, pick: (v: T) => void): HTMLElement {
  return h("div", { class: "st-seg", role: "radiogroup" }, options.map(([v, label]) => h("button", { class: v === value ? "on" : "", role: "radio", "aria-checked": String(v === value), onclick: () => pick(v) }, label)));
}
const ST_ICONS: Record<string, string> = {
  general: "M3 4h10M3 8h10M3 12h6",
  agents: "M5 6.5a1.8 1.8 0 1 0 0-.01M11 6.5a1.8 1.8 0 1 0 0-.01M2 13c.5-2 1.8-3 3-3s2.5 1 3 3M8 13c.5-2 1.8-3 3-3s2.5 1 3 3",
  appearance: "M8 2.5a5.5 5.5 0 1 0 0 11zM8 2.5a5.5 5.5 0 1 1 0 11",
};
function settingsPanel(): HTMLElement {
  const enter = settingsEnter;
  const n = (kind: string) => data.cards.filter((c) => c.kind === kind).length;
  const plural = (k: number, word: string) => `${k} ${word}${k === 1 ? "" : "s"}`;
  const mono = (t: string) => h("span", { class: "mono" }, t);
  const home = (p: string) => p.replace(/^\/Users\/[^/]+/, "~");
  const general = [
    stGroup(
      "Project",
      null,
      stRow("Name", null, data.project || "Spill"),
      stRow("Folder", null, data.root ? mono(home(data.root)) : null, h("button", { class: "btn", onclick: () => post("/api/open-folder", { what: "project" }) }, "Show in Finder")),
      stRow("Board", "Kept in .spill/ in the project folder", `${plural(n("spec"), "spec")}, ${plural(n("question"), "question")}, ${plural(n("decision"), "decision")}`),
      stRow("Specs building at once", null, stSegment([1, 2, 3].map((v) => [v, String(v)] as [number, string]), agentsInfo?.parallel ?? 3, (v) => void agentAction({ action: "parallel", parallel: v }))),
    ),
    stGroup(
      "Spill",
      null,
      stRow("Version", null, mono(spillVersion || "-")),
      stRow(
        "Command",
        "Agents and your terminal reach the board through it",
        spillCli ? mono(home(spillCli)) : "Not on your PATH",
        spillCli ? null : h("button", { class: "btn", onclick: () => void linkCli() }, "Add to PATH"),
        cliNote ? h("span", { class: "st-faint" }, cliNote) : null,
      ),
    ),
  ];
  const info = agentsInfo;
  // S-39 v3 (D-98): the project's agents, the primary one first, and the line that adds one. Nothing here edits an agent.
  const names = [...new Set([...(info?.agents ?? []).map((a) => named(a.name)), ...agentsHere()])].sort((a, b) => Number(b === data.primary) - Number(a === data.primary));
  const agents = [
    h(
      "div",
      { class: "st-group" },
      ...names.map((name) => {
        const ok = agentAvailable(name);
        return h(
          "div",
          { class: "st-row st-agent" },
          agentDot(name),
          h("div", { class: "st-lbl" }, h("span", { class: "k" }, name, name === data.primary ? h("span", { class: "st-tag" }, "Primary") : null)),
          h("div", { class: "v" }, h("span", { class: `st-tag${ok ? " ok" : " off"}` }, ok ? "Available" : data.names?.[name]?.link?.state === "login" ? "Login required" : "Not available")),
        );
      }),
      stRow("Add an agent", "Paste the connect line into its session.", h("button", { class: "btn primary", disabled: !info?.connectLine, onclick: async () => toast((await copyConnect()) ? "Connect line copied" : "Could not copy the connect line") }, "Copy connect line")),
    ),
  ];
  const appearance = [
    stGroup(
      "Theme",
      "Applies to every project window.",
      stRow("Theme", null, stSegment<Theme>([["system", "System"], ["light", "Light"], ["dark", "Dark"]], theme, pickTheme)),
    ),
  ];
  const sections: [typeof settingsTab, string, HTMLElement[]][] = [["general", "General", general], ["agents", "Agents", agents], ["appearance", "Appearance", appearance]];
  const current = sections.find(([k]) => k === settingsTab) ?? sections[0];
  const prevScroll = document.querySelector(".st-content")?.getAttribute("data-for") === settingsTab ? document.querySelector(".st-content")!.scrollTop : 0;
  const content = h("div", { class: "st-content", "data-for": settingsTab }, ...current[2]);
  settingsEnter = false;
  requestAnimationFrame(() => (content.scrollTop = prevScroll));
  return h(
    "div",
    { class: `st-scrim${enter ? " enter" : ""}`, onmousedown: (e: MouseEvent) => e.target === e.currentTarget && closeSettings() },
    h(
      "div",
      { class: "settings", role: "dialog", "aria-label": "Settings" },
      h(
        "nav",
        { class: "st-side" },
        h("div", { class: "st-proj" }, h("img", { src: "/logo.svg", alt: "" }), h("b", {}, data.project || "Spill")),
        sections.map(([k, label]) =>
          h("button", { class: `st-nav${k === settingsTab ? " on" : ""}`, "aria-current": k === settingsTab ? "page" : undefined, onclick: () => openSettings(k) }, svg(`<svg width="16" height="16" viewBox="0 0 16 16"><path d="${ST_ICONS[k]}" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>`), label),
        ),
      ),
      h("div", { class: "st-main" }, h("div", { class: "st-bar" }, h("b", {}, current[1]), h("button", { class: "st-esc", onclick: closeSettings, title: "Close" }, "Esc")), content),
    ),
  );
}
const SEARCH_ICON = `<svg width="14" height="14" viewBox="0 0 14 14"><circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M9.2 9.2l3 3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;
function toolbar(needs: number): HTMLElement {
  return h(
    "div",
    { class: "topbar s7", "data-tauri-drag-region": "" },
    h(
      "button",
      { class: `pm-btn${menuOpen ? " on" : ""}`, onclick: () => ((menuOpen = !menuOpen), (searchOpen = false), (menuSections = false), render()) },
      h("img", { class: "logo", src: "/logo.svg", alt: "Spill" }),
      h("span", { class: "project" }, data.project || "Spill"),
      svg(`<svg width="12" height="12" viewBox="0 0 12 12"><path d="${menuOpen ? "M3 7.5l3-3 3 3" : "M3 4.5l3 3 3-3"}" fill="none" stroke="var(--muted)" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`),
    ),
    h("i", { class: "tb-sep" }),
    h(
      "div",
      { class: "s-field", onclick: () => openSearch() },
      svg(SEARCH_ICON),
      h("span", { class: "ph" }, "Search"),
      live ? null : h("span", { class: "offline" }, "Reconnecting"),
      ...(agentsInfo?.joined ?? []).slice(0, 3).map((j) => {
        const s = agentState(j.name);
        return h("span", { class: `tb-agent${s.ok || recentlySeen(j) ? "" : " idle"}`, title: `${named(j.name)}: ${s.word}. ${s.line}` }, agentDot(j.name), named(j.name), s.retry ? h("span", { class: "tb-bad" }, s.login ? "login required" : "can't reach") : null);
      }),
      needs ? h("button", { class: "needs", title: "Needs you", onclick: (e: Event) => (e.stopPropagation(), openSearch("needs")) }, h("i", {}), String(needs)) : null,
      h("span", { class: "kbd" }, "Cmd K"),
    ),
  );
}
window.addEventListener("keydown", (e) => {
  if (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    searchOpen ? closeSearch() : openSearch();
  }
});
window.addEventListener("mousedown", (e) => {
  if ((menuOpen || searchOpen) && !(e.target as HTMLElement).closest(".bar-wrap")) {
    menuOpen = searchOpen = false;
    render();
  }
});

// ---------- corner message button (S-8) ----------

function addFiles(key: string, list: FileList | File[]) {
  for (const f of Array.from(list)) {
    const reader = new FileReader();
    reader.onload = () => {
      const data = String(reader.result).split(",")[1] ?? "";
      draft(key).files.push({ name: f.name || "pasted.png", type: f.type, size: f.size, data, url: f.type.startsWith("image/") ? URL.createObjectURL(f) : undefined });
      render();
    };
    reader.readAsDataURL(f);
  }
}
async function sendMessage(key: string) {
  const d = draft(key);
  if (msgSending || (!d.text.trim() && !d.files.length)) return;
  msgSending = msgPending = true;
  render();
  const err = await post("/api/message", { text: d.text, files: d.files.map((f) => ({ name: f.name, data: f.data })), ...(key ? { thread: key } : {}) });
  msgSending = false;
  if (err) {
    msgError = err;
    msgPending = false;
    return render();
  }
  d.files.forEach((f) => f.url && URL.revokeObjectURL(f.url));
  drafts.delete(key);
  msgEditors.get(key)?.setMarkdown("");
  if (key) replyTo = null;
  msgError = "";
  await load();
  msgPending = false;
  render();
}
function size(n: number): string {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}
const caret = { start: -1, end: -1 };
// S-30: key "" is the new message box card; a thread id is the reply box inside that thread's card.
// S-68 req 18: each message box is a RichText.md editor kept by its key across redraws, so a redraw
// moves it with its text, caret and undo history.
const msgEditors = new Map<string, RichTextEditor>();
const msgSendButtons = new Map<string, HTMLButtonElement>();
function msgEditor(key: string): RichTextEditor {
  let ed = msgEditors.get(key);
  if (ed) return ed;
  const d = draft(key);
  ed = createEditor({
    className: "fab-input",
    label: key ? "Reply" : "Message",
    value: d.text,
    onChange: (md) => {
      draft(key).text = md;
      const b = msgSendButtons.get(key);
      if (b) b.disabled = !md.trim() && !draft(key).files.length;
    },
    onFiles: (files) => addFiles(key, files),
  });
  const el = ed.element;
  sendOnEnter(ed, () => sendMessage(key));
  el.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && el.getAttribute("aria-expanded") !== "true") closeMessage();
  });
  el.addEventListener("focusin", () => {
    if ((replyTo ?? "") !== key) replyTo = key || null;
  });
  msgEditors.set(key, ed);
  return ed;
}
function messageBox(key: string, placeholder?: string): HTMLElement {
  const d = draft(key);
  const ed = msgEditor(key);
  const input = ed.element;
  input.dataset.placeholder = placeholder ?? (key ? "Reply" : "New message");
  const picker = h("input", { type: "file", multiple: "", style: "display:none" }) as HTMLInputElement;
  picker.onchange = () => picker.files && addFiles(key, picker.files);
  const send = h(
    "button",
    { class: "send", title: "Send", disabled: !d.text.trim() && !d.files.length ? "" : undefined, onclick: () => sendMessage(key) },
    svg(`<svg width="14" height="14" viewBox="0 0 14 14"><path d="M7 11V3M3.5 6.5L7 3l3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`),
  ) as HTMLButtonElement;
  msgSendButtons.set(key, send);
  const box: HTMLElement = h(
    "div",
    {
      class: `fab-box${key ? " reply" : ""}`,
      ondragover: (e: DragEvent) => (e.preventDefault(), box.classList.add("drop")),
      ondragleave: () => box.classList.remove("drop"),
      ondrop: (e: DragEvent) => {
        e.preventDefault();
        box.classList.remove("drop");
        if (!(e.target as HTMLElement).closest(".rt-editor") && e.dataTransfer?.files.length) addFiles(key, e.dataTransfer.files);
      },
    },
    d.files.length
      ? h(
          "div",
          { class: "fab-files" },
          d.files.map((f, i) =>
            h(
              "div",
              { class: f.url ? "thumb" : "chip", title: `${f.name}, ${size(f.size)}` },
              f.url ? h("img", { src: f.url, alt: f.name }) : h("span", {}, f.name),
              h("button", { class: "x", title: "Remove", onclick: () => (d.files.splice(i, 1), render()) }, "x"),
            ),
          ),
        )
      : null,
    input,
    msgError && (replyTo ?? "") === key ? h("div", { class: "err" }, msgError) : null,
    h(
      "div",
      { class: "fab-row" },
      h("button", { class: "attach", title: "Attach files", onclick: () => picker.click() }, svg(`<svg width="16" height="16" viewBox="0 0 16 16"><path d="M10.5 4.5l-5 5a1.5 1.5 0 0 0 2.1 2.1l5.3-5.3a3 3 0 0 0-4.2-4.2L3.4 7.4a4.5 4.5 0 0 0 6.4 6.4l3.7-3.7" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>`)),
      picker,
      h("span", { class: "sp" }),
      h("span", { class: "hint" }, "Enter to send"),
      send,
    ),
  );
  // Only the box being typed in takes focus on a redraw.
  if ((replyTo ?? "") === key) setTimeout(() => input.isConnected && document.activeElement !== input && !input.contains(document.activeElement) && ed.focus(), 0);
  return box;
}

// S-30: a message's own text and the files attached to it ("text [attached: p1, p2]").
function splitAttached(detail: string): { text: string; files: string[] } {
  const m = /\s*\[attached: (.+)\]$/.exec(detail);
  return m ? { text: detail.slice(0, m.index).trim(), files: m[1].split(", ") } : { text: detail.trim(), files: [] };
}
function attachmentEl(path: string): HTMLElement {
  const name = path.split("/").pop() ?? path;
  const shown = name.replace(/^[\dTZ-]+-(\d+-)?/, "");
  return /\.(png|jpe?g|gif|webp)$/i.test(name)
    ? h("div", { class: "thumb", title: shown }, h("img", { src: `/api/attachments/${encodeURIComponent(name)}`, alt: shown }))
    : h("div", { class: "chip", title: shown }, h("span", {}, shown));
}
// S-30: one thread as an isolated card. Your messages are faint captions; Claude's replies are the
// content, each one row in its own box until clicked.
function threadCard(t: Thread, latestUser: string | undefined): HTMLElement {
  const rows: HTMLElement[] = [];
  t.items.forEach((e, i) => {
    if (e.action === "message") {
      const m = splitAttached(e.detail ?? "");
      // The prompt unwraps while one of its replies is expanded.
      const next = t.items.findIndex((x, j) => j > i && x.action === "message");
      const open = t.items.slice(i + 1, next < 0 ? undefined : next).some((x) => expanded.has(x.at));
      rows.push(
        h(
          "div",
          { class: `th-cap${open ? " open" : ""}` },
          m.text ? richView(m.text, "t") : h("span", { class: "t" }, m.files.length ? `${m.files.length} file${m.files.length === 1 ? "" : "s"}` : ""),
          i === 0 ? h("span", { class: "a" }, ago(t.items.at(-1)!.at).replace(" ago", "")) : null,
          i === 0 ? h("button", { class: "th-reply", onclick: () => ((replyTo = t.id), (caret.start = caret.end = -1), render()) }, "Reply") : null,
        ),
      );
      if (m.files.length) rows.push(h("div", { class: "fab-files th-files" }, m.files.map(attachmentEl)));
    } else {
      const open = expanded.has(e.at);
      rows.push(
        h(
          "div",
          { class: `th-resp${open ? " open" : ""}${e.at > seenAtOpen ? " new" : ""}` },
          h("div", { class: "x" }, richView(e.detail ?? "")),
        ),
      );
    }
  });
  // Only the thread holding your latest message can still be in progress.
  if (t.open && latestUser && t.items.at(-1)!.at === latestUser && (data.messageState || msgPending)) rows.push(h("div", { class: "th-resp working" }, svg(SPINNER), "Working"));
  if (replyTo === t.id) rows.push(messageBox(t.id));
  // Clicking anywhere on the card (not its buttons or reply box) expands or collapses the whole thread.
  const replies = t.items.filter((e) => e.action === "reply").map((e) => e.at);
  const toggle = (ev: Event) => {
    if ((ev.target as HTMLElement).closest("button, a, .fab-box") || !replies.length) return;
    const anyOpen = replies.some((at) => expanded.has(at));
    for (const at of replies) anyOpen ? expanded.delete(at) : expanded.add(at);
    render();
  };
  return h("div", { class: `th-card${replyTo === t.id ? " replying" : ""}`, "data-thread": t.id, onclick: toggle }, rows);
}
// The corner cards live outside #app and are rebuilt only when what they show changes, so board
// updates do not re-create (and re-animate, refocus or re-scroll) them.
const fabRoot = document.body.appendChild(document.createElement("div"));
let fabKey = "";
let wasBlank = false;
let firstThread = false;
function updateFab() {
  updateNotice();
  // S-67 req 1: a blank board shows the new message box centered, in place of the corner button.
  if (data.blank && !DESIGN_WIN) {
    wasBlank = true;
    const key = JSON.stringify(["first", draft("").files.length, msgSending, msgError, connectCopied, agentsInfo?.connectLine, connected()?.name, data.names]);
    if (key === fabKey && fabRoot.firstChild) return;
    fabKey = key;
    // S-73: under the box, the line that connects an agent, and who is connected.
    fabRoot.replaceChildren(h("div", { class: "first-chat" }, h("h1", { class: "fc-title" }, "What are we building?"), messageBox("", "Describe the project, paste a README or drop in files"), ...(askBoxes().length ? askBoxes() : [connectBox()])));
    return;
  }
  // S-67 req 3: once sent, the first message shows as the first thread by the corner button until a card appears.
  if (wasBlank) ((wasBlank = false), (firstThread = true));
  if (firstThread && data.cards.length) firstThread = false;
  const msgs = messages();
  const key = JSON.stringify([
    msgOpen, replyTo, olderShown, [...expanded], msgs.length, msgs.at(-1)?.at, data.messageState, msgPending, msgSending, msgError, seenAtOpen,
    [...drafts].map(([k, d]) => [k, d.files.length]), missedReplies().length, Date.now() < replyUntil, firstThread, data.names, data.primary,
  ]);
  if (key === fabKey && fabRoot.firstChild) return;
  fabKey = key;
  fabRoot.replaceChildren(fab());
}
function fab(): HTMLElement {
  const missed = missedReplies().length;
  const r = latestReply();
  const state = data.messageState ?? (msgPending ? "received" : null);
  const button = h(
    "button",
    { class: `fab${state ? ` ${state}` : ""}`, title: state === "working" ? `${worker()} is working on your message` : state === "received" ? "Message received" : `Message ${worker()} (/)`, onclick: () => (msgOpen ? closeMessage() : openMessage()) },
    svg(MSG_ICON.replace('width="16" height="16"', 'width="20" height="20"')),
    missed ? h("span", { class: "badge" }, String(missed)) : null,
  );
  const first = firstThread ? threads(data.messages ?? data.events).at(-1) : undefined;
  if (!msgOpen && first) return h("div", { class: "fab-wrap" }, h("div", { class: "fab-stack first" }, threadCard(first, first.items.findLast((e) => e.action === "message")?.at)), button);
  if (!msgOpen)
    return h("div", { class: "fab-wrap" }, r && Date.now() < replyUntil ? h("div", { class: "fab-pop", onclick: openMessage }, agentDot(r.agent), h("b", {}, `${named(r.agent)} `), r.detail ?? "") : null, button);
  const enter = animateIn;
  animateIn = false;
  const all = threads(data.messages ?? data.events);
  // Unread replies are tinted while the cards are open, then marked read after a few seconds.
  const newest = latestReply()?.at ?? "";
  if (newest > seenAtOpen && !unreadTimer)
    unreadTimer = setTimeout(() => {
      unreadTimer = null;
      seenAtOpen = newest;
      markRepliesSeen();
      if (msgOpen) render();
    }, 3000);
  const shown = all.slice(-olderShown);
  const older = all.length - shown.length;
  const latestUser = (data.messages ?? data.events).findLast((e) => e.card === "-" && e.action === "message")?.at;
  // The button hides while the cards are open; the box takes its place. Stacked bottom up, so the newest thread sits on the new message box and overflow scrolls from the bottom.
  return h(
    "div",
    { class: "fab-wrap open" },
    h(
      "div",
      { class: `fab-stack${enter ? " enter" : ""}` },
      messageBox(""),
      [...shown].reverse().map((t) => threadCard(t, latestUser)),
      older > 0 ? h("button", { class: "th-older", onclick: () => ((olderShown += 3), render()) }, `Show older (${older})`) : null,
    ),
  );
}

// ---------- new spec notices (S-1) ----------

let knownSpecs: Set<string> | null = null;
let notice: { ids: string[]; at: number; until: number } | null = null;
const entered = new Map<string, number>();

function trackNewSpecs() {
  const specs = data.cards.filter((c) => c.kind === "spec").map((c) => c.id);
  if (!knownSpecs) {
    knownSpecs = new Set(specs); // req 7: what exists at open does not notify
    return;
  }
  const fresh = specs.filter((id) => !knownSpecs!.has(id));
  if (!fresh.length) return;
  for (const id of fresh) {
    knownSpecs.add(id);
    entered.set(id, Date.now());
    toReveal.add(id);
  }
  const now = Date.now();
  // req 5: specs within 3 seconds of the first share one notice.
  if (notice && now - notice.at < 3000 && now < notice.until) notice = { ids: [...notice.ids, ...fresh], at: notice.at, until: now + 8000 };
  else notice = { ids: fresh, at: now, until: now + 8000 };
  setTimeout(render, 8050);
  // req 6: the OS hears about it only when Spill is in the background.
  if (document.hidden || !document.hasFocus()) {
    const first = byId.get(fresh[0]);
    const n = notice.ids.length;
    post("/api/notify", { id: notice.ids[0], title: n > 1 ? `${n} specs added` : `${first?.id} added`, body: n > 1 ? notice.ids.join(", ") : `${first?.title ?? ""} (by ${firstEvent(fresh[0])?.actor === "user" ? "you" : named(firstEvent(fresh[0])?.agent)})` });
  }
}

// The app calls this when its notification is clicked: false until the board has loaded.
(window as any).spillShow = (id: string) => {
  if (!byId.has(id)) return false;
  if (notice?.ids.includes(id)) notice = null;
  openSheet(id, true);
  return true;
};

function noticeDrop(): HTMLElement | null {
  if (!notice || Date.now() > notice.until) return null;
  const n = notice.ids.length;
  const first = byId.get(notice.ids[0]);
  const who = firstEvent(notice.ids[0])?.actor === "user" ? "you" : named(firstEvent(notice.ids[0])?.agent);
  const show = () => {
    const id = notice!.ids[0];
    notice = null;
    openSheet(id, true);
  };
  return h(
    "div",
    { class: "msg-drop notice" },
    h("span", { class: "who" }, n > 1 ? `${n} specs added` : `${first?.id} added`),
    h("span", { class: "t" }, n > 1 ? notice.ids.join(", ") : `${first?.title ?? ""}, by ${who}`),
    h("button", { class: "show", onclick: show }, "Show"),
  );
}

function messageDrop(): HTMLElement | null {
  return notice && Date.now() < notice.until ? noticeDrop() : null;
}

// ---------- page ----------

let live = false;

function render() {
  renderGen++;
  // S-36: with a window per project, the title names the project.
  document.title = data.project ? `Spill: ${data.project}` : "Spill";
  const app = document.getElementById("app")!;
  const prev = document.getElementById("canvas");
  const scroll = prev ? { left: prev.scrollLeft, top: prev.scrollTop } : null;

  byId.clear();
  for (const c of data.cards) byId.set(c.id, c);
  // S-45: a design window shows only its spec's viewer, filling the window.
  if (DESIGN_WIN) {
    document.title = `${DESIGN_WIN} designs${data.project ? `, ${data.project}` : ""}`;
    document.body.classList.add("design-win");
    if (IN_APP) document.body.classList.add("in-app");
    if (!viewer && designsOf(DESIGN_WIN).length) openViewer(DESIGN_WIN, params.get("view") === "one" ? "one" : "board", params.get("id") ?? undefined, false, params.get("snap") ?? undefined);
    const panel = viewer ? viewerPanel() : null;
    app.replaceChildren(panel ?? h("div", { class: "empty" }, data.cards.length ? `${DESIGN_WIN} has no designs.` : "Loading..."));
    if (viewer && viewer.zoom === null) requestAnimationFrame(fitViewer);
    return;
  }
  trackDone();
  trackApproved();
  trackReply();
  trackNewSpecs();
  const tree = buildTree();

  const sections = data.cards.filter((c) => c.kind === "section");
  const groups: { key: string; title: string; color: string; roots: Node[] }[] = sections.map((s, i) => ({
    key: s.id,
    title: s.title,
    color: SECTION_COLORS[i % SECTION_COLORS.length],
    roots: tree.filter((n) => (n.card.section ?? "") === s.id),
  }));
  const loose = tree.filter((n) => !n.card.section || !byId.has(n.card.section));
  if (loose.length) groups.push({ key: "none", title: "No section", color: "var(--faint)", roots: loose });
  sectionOf.clear();
  for (const g of groups) for (const c of g.roots.flatMap(subtree)) sectionOf.set(c.id, g.key);
  openSections();

  // Column 1 sits one indent (48px) right of the section headers.
  const content = h(
    "div",
    { id: "content" },
    // Only the spec column is titled; the group titles name what each branch holds.
    h("div", { class: "coltitle", style: "left:296px" }, h("b", {}, "Specs"), h("span", {}, String(tree.filter((n) => n.card.kind === "spec").length))),
    groups.filter((g) => g.roots.length).map((g) => sectionEl(g.key, g.title, g.color, g.roots)),
  );

  const spot = spotlightPanel();
  const rejected = rejectionsPanel();
  const canvas = h("div", { id: "canvas", class: data.focus || data.cards.some((c) => stalledOn(c).length) ? "spotlit" : "" }, content);
  enablePan(canvas);
  canvas.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    if (t.closest("button, input, textarea, a, .waits, .pill, .checks.run, .checks.pass, .checks.fail")) return;
    const card = t.closest<HTMLElement>(".card[data-id]");
    const spec = card ? byId.get(card.dataset.id!) : undefined;
    const w = spec?.kind === "spec" ? specWaits(spec) : null;
    const first = w ? [...w.questions, ...w.designs].sort((a, b) => num(a.id) - num(b.id))[0] : undefined;
    if (spec && first) openDiscussion(spec.id, first.id);
    else if (card) openSheet(card.dataset.id!);
    // S-22 req 9: a click on empty canvas closes the sheet; the end of a drag-pan does not.
    else if (openId && !panMoved && !t.closest(".sechead, .coltitle")) closeSheet();
  });
  if (openId && !byId.has(openId)) openId = null;
  document.body.classList.toggle("sheet-open", !!openId);
  if (openId) content.querySelector(`[data-id="${openId}"]`)?.classList.add("selected");
  const prevBody = document.querySelector(".sheet-body");
  const sameSheet = !!prevBody && prevBody.closest(".sheet")?.getAttribute("data-for") === `${openId}:${sheetTab}`;
  let sheetScroll = sameSheet ? prevBody!.scrollTop : 0;
  // Activity sticks to its newest entry unless the user has scrolled up to read.
  if (sheetTab === "activity" && (!sameSheet || prevBody!.scrollHeight - prevBody!.scrollTop - prevBody!.clientHeight < 40)) sheetScroll = Infinity;
  const side = sheet();
  side?.setAttribute("data-for", `${openId}:${sheetTab}`);
  // The slide-in plays when a sheet opens, not on every live update while it stays open.
  if (side && prevBody?.closest(".sheet")?.getAttribute("data-for")?.startsWith(`${openId}:`)) side.classList.add("stay");

  const open = data.cards.filter(needsYou).length;
  const topbar = toolbar(open);

  // S-31 req 1: every group with something in it, in a fixed order, under the counts row.
  const panelGroups = [rejected, spot, pendingGroup(), upNextGroup(), lastBuiltGroup()].filter(Boolean);
  const strip = panelGroups.length ? h("div", { class: `strip${panelCollapsed ? " collapsed" : ""}` }, countsRow(), ...(panelCollapsed ? [] : panelGroups)) : null;

  if (!searchOpen) searchShown = false;
  const chrome = h("div", { class: "chrome", "data-tauri-drag-region": "" }, h("div", { class: "bar-wrap" }, searchOpen ? searchDrop() : topbar, menuOpen ? projectMenu() : searchOpen ? null : messageDrop()));
  updateFab();
  updateDiscussion();
  app.replaceChildren(canvas, chrome, ...(strip ? [strip] : []), ...(side ? [side] : []), ...(settingsOpen ? [settingsPanel()] : []), ...(viewer ? [viewerPanel()].filter((x): x is HTMLElement => !!x) : []), ...(data.cards.length || data.blank ? [] : [h("div", { class: "empty reading" }, svg(SPINNER.replace('width="12" height="12"', 'width="16" height="16"')), agentDot(drafter()), `${drafter() ? named(drafter()) : "Your agent"} is drafting the board from your message`)]));
  if (scroll) {
    canvas.scrollLeft = scroll.left;
    canvas.scrollTop = scroll.top;
  }
  requestAnimationFrame(() => drawLines(content));
  if (side) side.querySelector(".sheet-body")!.scrollTop = sheetScroll === Infinity ? 1e9 : sheetScroll;
  if (side && sheetScrollTo === "designs") {
    sheetScrollTo = null;
    side.querySelector(".designs")?.scrollIntoView({ block: "start" });
  }
  if (viewer && viewer.zoom === null) requestAnimationFrame(fitViewer);
  if (side && sheetScrollTo === "checks") {
    sheetScrollTo = null;
    const target = [...side.querySelectorAll(".md h4")].find((x) => /acceptance checks/i.test(x.textContent ?? "")) ?? side.querySelector(".checkbox");
    target?.scrollIntoView({ block: "start" });
  }

  // When the spotlight moves (Claude sets a new focus, a card leaves it as done or answered, or a
  // question starts holding the active spec), show it again and pan to its first card, once.
  const f = data.focus;
  const held = data.cards.flatMap((c) => stalledOn(c))[0]?.id;
  const first = held ?? f?.discussing[0] ?? f?.next[0];
  if (first && `${f?.at ?? ""} ${first}` !== spotSeen) {
    spotSeen = `${f?.at ?? ""} ${first}`;
    // Instant, so a render right after (the live connection opening) keeps the position.
    requestAnimationFrame(() => panTo(first, false));
  }
}

// Drag empty canvas to pan. Window listeners are added once and follow the current canvas.
let pan: { el: HTMLElement; x: number; y: number; l: number; t: number } | null = null;
let panMoved = false;
function enablePan(canvas: HTMLElement) {
  canvas.addEventListener("mousedown", (e) => {
    if ((e.target as HTMLElement).closest(".card, .sechead, button, input, textarea")) return;
    pan = { el: canvas, x: e.clientX, y: e.clientY, l: canvas.scrollLeft, t: canvas.scrollTop };
    panMoved = false;
    canvas.classList.add("panning");
  });
}
window.addEventListener("mousemove", (e) => {
  if (!pan) return;
  if (Math.abs(e.clientX - pan.x) + Math.abs(e.clientY - pan.y) > 4) panMoved = true;
  pan.el.scrollLeft = pan.l - (e.clientX - pan.x);
  pan.el.scrollTop = pan.t - (e.clientY - pan.y);
});
window.addEventListener("mouseup", () => {
  pan?.el.classList.remove("panning");
  pan = null;
});

// A redraw replaces every card, so one landing between mousedown and mouseup would swallow the click.
// Live updates wait until the button is released.
let mouseDown = false;
let renderPending = false;
window.addEventListener("mousedown", () => (mouseDown = true), true);
window.addEventListener("mouseup", () => {
  mouseDown = false;
  if (renderPending) {
    renderPending = false;
    setTimeout(render, 0);
  }
});

// The spotlight Claude set can go stale: an answered question or a finished spec leaves it on its
// own, and with nothing left the spotlight goes away.
function pruneFocus() {
  const f = data.focus;
  if (!f) return;
  const live = (id: string) => {
    const c = data.cards.find((x) => x.id === id);
    if (!c) return false;
    if (c.kind === "question") return c.status === "open";
    if (c.kind === "spec") return !["done", "rejected", "replaced"].includes(c.status);
    return true;
  };
  const discussing = f.discussing.filter(live);
  // A card being built or discussed has moved past "next"; the one after it is next.
  const next = f.next.filter((id) => live(id) && !discussing.includes(id) && data.cards.find((x) => x.id === id)?.status !== "active");
  // The note describes the spotlight as Claude set it, so it goes once any card has left.
  const pruned = discussing.length < f.discussing.length || f.next.some((id) => !live(id));
  data.focus = discussing.length || next.length ? { ...f, discussing, next, note: pruned ? "" : f.note } : null;
}

async function load() {
  const r = await fetch("/api/board").catch(() => null);
  // S-71: while the board restarts it answers 503; keep showing what we have until it says "up".
  if (!r?.ok) return;
  const first = !data.cards.length;
  data = await r.json();
  // S-75: an agent that just joined shows at once, not at the next look at the agents list.
  if (Object.entries(data.names ?? {}).some(([n, a]) => a.here && !agentsInfo?.joined?.some((j) => named(j.name) === n))) void loadAgents();
  pruneFocus();
  // A sheet opened from the URL picks its tab once the board is known.
  if (first && openId) sheetTab = defaultTab(openId);
  if (mouseDown) renderPending = true;
  else render();
  // S-68 req 14: a reply lands on the open discussion as soon as the board changes.
  if (discussId) void fetchDiscussion(discussId);
  void loadAgents();
}
setInterval(() => void loadAgents(), 30_000);


// ---------- updates (S-69) ----------

// On launch Spill asks GitHub Releases for a newer version and offers it; Later hides it until next launch.
type UpdateInfo = { current: string; available: { version: string; page: string; notes: string } | null; installed?: boolean; error?: string };
let update: UpdateInfo | null = null;
let updateState: "" | "installing" | "dismissed" = "";
let updateError = "";
const updateRoot = document.body.appendChild(document.createElement("div"));
async function checkForUpdate() {
  if (DESIGN_WIN) return;
  const r = await fetch("/api/update").catch(() => null);
  if (r?.ok) update = await r.json();
  drawUpdate();
}
async function installUpdate() {
  updateState = "installing";
  updateError = "";
  drawUpdate();
  const e = await post("/api/update", {});
  if (e) {
    updateState = "";
    updateError = e;
    drawUpdate();
  }
}
function drawUpdate() {
  const a = update?.available;
  if (!a || updateState === "dismissed") return updateRoot.replaceChildren();
  updateRoot.replaceChildren(
    h(
      "div",
      { class: "update-bar", role: "status" },
      h("b", {}, `Spill ${a.version} is available`),
      h("span", { class: "sub" }, updateError || (updateState === "installing" ? "Downloading. Spill restarts on the new version." : `You have ${update!.current}.`)),
      h("span", { class: "sp" }),
      a.page ? h("a", { href: a.page, target: "_blank" }, "What's new") : null,
      h("button", { class: "btn", disabled: updateState === "installing" ? "" : undefined, onclick: () => ((updateState = "dismissed"), drawUpdate()) }, "Later"),
      update!.installed ? h("button", { class: "btn primary", disabled: updateState === "installing" ? "" : undefined, onclick: () => void installUpdate() }, updateState === "installing" ? "Installing" : "Install and restart") : null,
    ),
  );
}
void checkForUpdate();

// ---------- spec discussion window (S-68) ----------

type DItem =
  | { type: "comment"; at: string; actor: string; agent?: string; text: string; update?: true }
  | { type: "change"; at: string; actor: string; agent?: string; detail: string }
  | { type: "question"; at: string; id: string }
  | { type: "designs"; at: string };
// The window lives outside #app and is rebuilt only when what it shows changes, so live board
// updates keep the composer's focus and the timeline's scroll.
const discussRoot = document.body.appendChild(document.createElement("div"));
let discussId: string | null = null;
let discussAt: string | null = null; // the item to scroll to: a question id, or "designs"
let discussAtUntil = 0; // redraws in the first moments after opening keep it in view
let discussPart: string | null = null;
let discussCompare = false;
let discussKey = "";
let discussText = "";
let discussError = "";
const discussItems = new Map<string, DItem[]>();
const discussScroll = new Map<string, number>();
// S-68 req 15: files waiting in the composer, and the attached image shown full size.
let discussFiles: Draft["files"] = [];
let discussImage: string | null = null;
// S-68 req 14: replies that arrived while the window was open type in; the value is when they
// started, so a redraw carries on where the typing was.
const discussTyping = new Map<string, number>();
const typedKey = (it: DItem) => `${it.at}|${it.type === "comment" ? it.text : ""}`;
const PARTS: [string, string][] = [["Purpose", "Purpose"], ["Requirements", "Requirements"], ["Acceptance", "Acceptance checks"], ["Checks", ""], ["Out of scope", "Out of scope"]];

async function fetchDiscussion(id: string) {
  const r = await fetch(`/api/cards/${id}/discussion`).catch(() => null);
  if (r?.ok) {
    const before = discussItems.get(id);
    const items: DItem[] = await r.json();
    // Only a reply new since the window last read the timeline types in; opening it types nothing.
    if (before && discussShown === id) {
      const seen = new Set(before.map(typedKey));
      for (const it of items) if (it.type === "comment" && it.actor !== "user" && it.actor !== "auto" && !seen.has(typedKey(it))) discussTyping.set(typedKey(it), Date.now());
    }
    discussItems.set(id, items);
  }
  updateDiscussion();
}
let discussShown: string | null = null;
let discussPartShown: string | null = null;
let discussThinking: string | null = null;
function openDiscussion(id: string, at: string | null = null) {
  if (at) discussScroll.delete(id);
  if (discussId !== id) {
    discussFiles = [];
    discussText = "";
    discussEditor?.setMarkdown("");
  }
  discussImage = null;
  discussId = id;
  discussAt = at;
  discussAtUntil = 0;
  discussPart = null;
  discussError = "";
  discussKey = "";
  void fetchDiscussion(id);
}
function closeDiscussion() {
  const tl = discussRoot.querySelector(".dw-tl");
  if (discussId && tl) discussScroll.set(discussId, tl.scrollTop);
  discussId = null;
  discussKey = "";
  discussShown = null;
  discussRoot.replaceChildren();
}
// What a spec waits on from the user, for its badges and where a click on it opens the window.
function specWaits(c: Card): { questions: Card[]; designs: Card[] } {
  const open = data.cards.filter((q) => q.kind === "question" && q.status === "open" && timelineSpec(q) === c.id);
  return { questions: open.filter((q) => !q.design), designs: open.filter((q) => q.design) };
}
// A question lives on its spec's timeline, not the canvas: the spec it blocks, deletes or replaces,
// or else the spec that depends on its decision.
function timelineSpec(q: Card | undefined): string | undefined {
  if (q?.kind !== "question") return undefined;
  const spec = (id: string) => byId.get(id)?.kind === "spec";
  const direct = ["blocks", "deletes", "replaces"].flatMap((t) => linksOf(q, t)).find(spec);
  if (direct) return direct;
  const ds = linksOf(q, "answered_by");
  return data.cards.find((c) => c.kind === "spec" && linksOf(c, "depends_on").some((d) => ds.includes(d)))?.id;
}

function partText(body: string, title: string): string | null {
  const m = new RegExp(`^## ${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m").exec(body);
  if (!m) return null;
  const rest = body.slice(m.index + m[0].length);
  const end = rest.search(/^## /m);
  return (end < 0 ? rest : rest.slice(0, end)).trim();
}
function partChanged(c: Card, title: string): boolean {
  const prev = versionsOf(c).at(-2);
  return !!title && !!prev && partText(prev.body, title) !== partText(c.body, title);
}

const CLOSE_ICON = `<svg width="12" height="12" viewBox="0 0 12 12"><path d="M3 3l6 6M9 3l-6 6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;
function partPanel(c: Card): HTMLElement | null {
  const part = PARTS.find(([k]) => k === discussPart);
  if (!part) return null;
  const [label, title] = part;
  const prev = versionsOf(c).at(-2);
  const changed = partChanged(c, title);
  const now = title ? partText(c.body, title) : null;
  const body = !title ? (checksBox(c) ?? h("div", { class: "empty-tab" }, "No checks recorded yet.")) : changed && discussCompare && prev ? diffBlocks(partText(prev.body, title) ?? "", now ?? "") : now ? markdown(now) : h("div", { class: "empty-tab" }, `No ${title} section.`);
  return h(
    "aside",
    { class: "dw-part" },
    h(
      "div",
      { class: "dw-part-head" },
      h("b", {}, title || label),
      changed ? h("span", { class: "chg" }, "Changed") : null,
      h("span", { class: "sp" }),
      changed && prev ? h("button", { class: "link", onclick: () => ((discussCompare = !discussCompare), updateDiscussion(true)) }, discussCompare ? "Show current" : "See what changed") : null,
      h("button", { class: "kb", title: "Close", "aria-label": "Close", onclick: () => ((discussPart = null), updateDiscussion(true)) }, svg(CLOSE_ICON)),
    ),
    h("div", { class: "dw-part-body" }, body),
  );
}

function artRow(spec: string): HTMLElement | null {
  const boards = designsOf(spec);
  if (!boards.length) return null;
  return h(
    "div",
    { class: "dw-arts" },
    boards.map((a) =>
      h(
        "div",
        { class: "dw-art", title: `${a.title}, open full size to pin notes`, onclick: () => openDesigns(spec, "one", a.id) },
        h("div", { class: "frame" }, designView(spec, a, fitScale(a, 400, 250))),
        h("span", {}, a.title),
      ),
    ),
  );
}

function timelineQuestion(spec: string, q: Card): HTMLElement {
  const opts = options(q);
  const open = q.status === "open";
  const d = linksOf(q, "answered_by")[0];
  const answer = d ? byId.get(d)?.title : undefined;
  const body = opts.length ? withoutOptions(markdown(q.body)) : markdown(q.body);
  return h(
    "div",
    { class: `dw-q${open ? " open" : ""}`, "data-item": q.id },
    h(
      "div",
      { class: "top" },
      h("span", { class: `kind ${q.design ? "design" : "question"}` }, q.design ? "Design" : "Question"),
      h("span", { class: "id" }, q.id),
      h("b", {}, q.title),
      h("span", { class: "sp" }),
      h("span", { class: "meta" }, open ? `Blocks ${spec}` : q.status === "answered" ? `Answered${d ? ` in ${d}` : ""}` : "Dropped"),
    ),
    body,
    q.design ? artRow(spec) : null,
    open ? (redirectNote(q) !== null ? redirectBox(redirectNote(q)!) : answerForm(q, opts)) : answer ? answeredView(q, opts, answer) : null,
  );
}

function timelineItem(c: Card, it: DItem, last: boolean): HTMLElement | null {
  if (it.type === "question") {
    const q = byId.get(it.id);
    return q ? timelineQuestion(c.id, q) : null;
  }
  if (it.type === "designs") return h("div", { class: "dw-q", "data-item": "designs" }, h("div", { class: "top" }, h("span", { class: "kind design" }, "Design"), h("b", {}, `${designsOf(c.id).length} frame${designsOf(c.id).length === 1 ? "" : "s"}`)), artRow(c.id));
  const who = actorName(it);
  if (it.type === "change") {
    const part = PARTS.find(([, t]) => partChanged(c, t));
    return h(
      "div",
      { class: "dw-note" },
      h("i", {}),
      h("span", {}, `${who} changed the spec${it.detail ? ` (${it.detail})` : ""}, ${ago(it.at)}`),
      last && part ? h("button", { class: "link", onclick: () => ((discussPart = part[0]), (discussCompare = true), updateDiscussion(true)) }, "Show") : null,
    );
  }
  const m = splitAttached(it.text);
  const files = m.files.length ? h("div", { class: "fab-files dw-files" }, m.files.map(discussAttachment)) : null;
  if (it.actor === "user") return h("div", { class: "dw-me" }, m.text || it.update ? h("div", { class: "bubble" }, it.update ? h("span", { class: "tag" }, "Update request") : null, m.text ? richView(m.text) : null) : null, files);
  const text = h("div", { class: "text" }, richView(m.text));
  const started = discussTyping.get(typedKey(it));
  if (started !== undefined) typeIn(text, m.text, started, typedKey(it));
  return h("div", { class: `dw-them${it.actor === "auto" ? " auto" : ""}${started !== undefined && Date.now() - started < 400 ? " new" : ""}` }, it.actor === "auto" ? h("span", { class: "av" }) : agentDot(it.agent, "av"), h("div", {}, h("span", { class: "who" }, who, h("span", { class: "when" }, ago(it.at))), text, files));
}
// S-68 req 14: a reply types in over at most 2.5 s, carrying on across redraws from when it started.
function typeIn(el: HTMLElement, text: string, started: number, key: string) {
  const total = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : Math.min(2500, Math.max(400, text.length * 12));
  const step = () => {
    const f = total ? Math.min(1, (Date.now() - started) / total) : 1;
    const tl = el.closest<HTMLElement>(".dw-tl");
    const atEnd = !!tl && tl.scrollHeight - tl.scrollTop - tl.clientHeight < 40;
    el.replaceChildren(richView(text.slice(0, Math.ceil(text.length * f))));
    if (tl && atEnd) tl.scrollTop = tl.scrollHeight;
    el.classList.toggle("typing", f < 1);
    if (f >= 1) discussTyping.delete(key);
    else if (el.isConnected || Date.now() - started < 50) requestAnimationFrame(step);
  };
  step();
}
// S-68 req 15: an attachment on the timeline; an image opens full size in the window.
function discussAttachment(path: string): HTMLElement {
  const el = attachmentEl(path);
  const img = el.querySelector("img");
  if (img) {
    el.classList.add("open");
    el.onclick = () => ((discussImage = img.src), updateDiscussion(true));
  }
  return el;
}
function addDiscussFiles(list: FileList | File[]) {
  for (const f of Array.from(list)) {
    const reader = new FileReader();
    reader.onload = () => {
      const data = String(reader.result).split(",")[1] ?? "";
      discussFiles.push({ name: f.name || "pasted.png", type: f.type, size: f.size, data, url: f.type.startsWith("image/") ? URL.createObjectURL(f) : undefined });
      updateDiscussion(true);
    };
    reader.readAsDataURL(f);
  }
}
// S-68 req 14: you wrote last, a short while ago, so the agent is working on its reply.
const THINK_MS = 15 * 60000;
function waitingReply(items: DItem[] | undefined): boolean {
  const last = items?.at(-1);
  return !!last && last.type === "comment" && last.actor === "user" && Date.now() - Date.parse(last.at) < THINK_MS;
}

// S-68 req 18: the composer is one RichText.md editor that lives across redraws (a redraw moves its
// element into the new window, keeping its text, caret and undo history). Enter sends, Shift+Enter
// breaks the line, and Enter picks an emoji while its suggestions are open.
let discussEditor: RichTextEditor | null = null;
let discussFor: Card | null = null;
function discussComposer(c: Card): RichTextEditor {
  discussFor = c;
  if (discussEditor) return discussEditor;
  const ed = createEditor({ className: "dw-input", label: "Message", value: discussText, onChange: (md) => (discussText = md), onFiles: (files) => addDiscussFiles(files) });
  sendOnEnter(ed, () => discussFor && void sendDiscussion(discussFor));
  return (discussEditor = ed);
}
function sendOnEnter(ed: RichTextEditor, send: () => void) {
  ed.element.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Enter" || e.shiftKey || e.altKey || e.metaKey || e.ctrlKey || e.isComposing || e.keyCode === 229) return;
      if (ed.element.getAttribute("aria-expanded") === "true") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      send();
    },
    true,
  );
}

async function sendDiscussion(c: Card) {
  const ed = discussEditor;
  const text = (ed?.getMarkdown() ?? discussText).trim();
  const files = discussFiles;
  if (!text && !files.length) return;
  discussText = "";
  ed?.setMarkdown("");
  discussFiles = [];
  // S-68 req 19: the discussion is chat on any spec, done included; an update is asked for in the sheet (S-33).
  const e = await post(`/api/cards/${c.id}/comment`, { text, files: files.map((f) => ({ name: f.name, data: f.data })) });
  if (e) {
    discussText = text;
    discussEditor?.setMarkdown(text);
    discussFiles = files;
    discussError = e;
    updateDiscussion(true);
  } else {
    files.forEach((f) => f.url && URL.revokeObjectURL(f.url));
    discussError = "";
    // Your message is the newest item: the timeline follows it to the bottom.
    discussScroll.set(c.id, 1e9);
    await load();
    await fetchDiscussion(c.id);
    const tl = discussRoot.querySelector(".dw-tl");
    if (tl) tl.scrollTop = tl.scrollHeight;
    discussScroll.set(c.id, 1e9);
  }
}

function updateDiscussion(force = false) {
  if (!discussId) return;
  const c = byId.get(discussId);
  if (!c) return closeDiscussion();
  const items = discussItems.get(c.id);
  const qs = data.cards.filter((q) => q.kind === "question" && timelineSpec(q) === c.id);
  const key = JSON.stringify([c, items, qs, versionsOf(c).length, designsOf(c.id).map((a) => [a.id, a.v, designHtml.has(`${c.id}/${a.id}@${a.v}`)]), data.checks?.[c.id], discussPart, discussCompare, discussError, [...answerDrafts], discussFiles.length, discussImage, waitingReply(items), data.names, data.primary]);
  if (key === discussKey && !force) return;
  discussKey = key;
  if (discussAtUntil && Date.now() > discussAtUntil) discussAt = null;
  const prevTl = discussRoot.querySelector(".dw-tl");
  const ed = discussComposer(c);
  const input = ed.element;
  const hadFocus = !!document.activeElement && input.contains(document.activeElement);
  input.dataset.placeholder = `Discuss ${c.id} with ${worker(c)}`;
  const picker = h("input", { type: "file", multiple: "", style: "display:none" }) as HTMLInputElement;
  picker.onchange = () => picker.files && addDiscussFiles(picker.files);
  const chips = discussFiles.length
    ? h(
        "div",
        { class: "fab-files dw-chips" },
        discussFiles.map((f, i) =>
          h(
            "div",
            { class: f.url ? "thumb" : "chip", title: `${f.name}, ${size(f.size)}` },
            f.url ? h("img", { src: f.url, alt: f.name }) : h("span", {}, f.name),
            h("button", { class: "x", title: "Remove", onclick: () => (discussFiles.splice(i, 1), updateDiscussion(true)) }, "x"),
          ),
        ),
      )
    : null;
  const lastChange = (items ?? []).findLastIndex((i) => i.type === "change");
  const rows = (items ?? []).map((it, i) => timelineItem(c, it, i === lastChange)).filter((x): x is HTMLElement => !!x);
  // S-68 req 14: where the reply will appear; it fades in once, the dots keep going.
  const thinking = waitingReply(items);
  if (thinking) rows.push(h("div", { class: `dw-them dw-thinking${discussThinking === c.id ? "" : " new"}`, "aria-label": `${worker(c)} is thinking` }, agentDot(workerOf(c), "av"), h("span", { class: "tk" }, `${worker(c)} is thinking`), h("div", { class: "dots" }, h("i", {}), h("i", {}), h("i", {}))));
  discussThinking = thinking ? c.id : null;
  // A timeline whose scroll is not restored yet (two redraws in one frame) has nothing to save.
  // One read at the bottom stays at the bottom, so a new reply is followed.
  if (prevTl instanceof HTMLElement && prevTl.dataset.ready && !discussAt) discussScroll.set(c.id, prevTl.scrollHeight - prevTl.scrollTop - prevTl.clientHeight < 40 ? 1e9 : prevTl.scrollTop);
  const tl = h("div", { class: "dw-tl" }, h("div", { class: "dw-col" }, items ? (rows.length ? rows : h("div", { class: "dw-empty" }, `Nothing discussed yet. Write to ${worker(c)} below.`)) : h("div", { class: "dw-empty" }, "Loading")));
  // S-68 v2: Build and Reject stay on the card and sheet, not in this header. The open animations
  // play once: a redraw (a click, a draft, a board change) marks the window and a shown part still.
  const still = discussShown === c.id;
  const partStill = still && discussPartShown === discussPart;
  discussShown = c.id;
  discussPartShown = discussPart;
  const panel = partPanel(c);
  if (panel && partStill) panel.classList.add("still");
  const win = h(
    "div",
    { class: `dw-scrim${still ? " still" : ""}`, onmousedown: (e: Event) => e.target === e.currentTarget && closeDiscussion() },
    h(
      "div",
      { class: "dw", role: "dialog", "aria-label": `Discuss ${c.id}` },
      h(
        "div",
        { class: "dw-head" },
        h("span", { class: "id" }, c.id),
        h("b", { class: "t" }, c.title),
        verTag(c),
        statusPill(c),
        h("span", { class: "sp" }),
        h("div", { class: "dw-parts" }, PARTS.map(([label, title]) => h("button", { class: discussPart === label ? "on" : "", onclick: () => ((discussPart = discussPart === label ? null : label), (discussCompare = false), updateDiscussion(true)) }, label, partChanged(c, title) ? h("i", { title: "Changed in the latest version" }) : null))),
        h("button", { class: "kb", title: "Close (Esc)", onclick: closeDiscussion }, "Esc"),
      ),
      h(
        "div",
        { class: "dw-main" },
        tl,
        h(
          "div",
          { class: "dw-compose" },
          chips,
          h(
            "div",
            {
              class: "box",
              ondragover: (e: DragEvent) => (e.preventDefault(), (e.currentTarget as HTMLElement).classList.add("drop")),
              ondragleave: (e: DragEvent) => (e.currentTarget as HTMLElement).classList.remove("drop"),
              ondrop: (e: DragEvent) => {
                e.preventDefault();
                (e.currentTarget as HTMLElement).classList.remove("drop");
                // A drop on the editor itself comes in through its onFiles.
                if (!(e.target as HTMLElement).closest(".rt-editor") && e.dataTransfer?.files.length) addDiscussFiles(e.dataTransfer.files);
              },
            },
            h("button", { class: "attach", title: "Attach files", onclick: () => picker.click() }, svg(`<svg width="16" height="16" viewBox="0 0 16 16"><path d="M10.5 4.5l-5 5a1.5 1.5 0 0 0 2.1 2.1l5.3-5.3a3 3 0 0 0-4.2-4.2L3.4 7.4a4.5 4.5 0 0 0 6.4 6.4l3.7-3.7" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>`)),
            picker,
            input,
            h("button", { class: "send", title: "Send", onclick: () => void sendDiscussion(c) }, svg(`<svg width="14" height="14" viewBox="0 0 14 14"><path d="M7 11V3M3.5 6.5L7 3l3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`)),
          ),
          discussError ? h("div", { class: "err" }, discussError) : null,
        ),
        panel,
      ),
      discussImage ? h("div", { class: "dw-image", onclick: () => ((discussImage = null), updateDiscussion(true)) }, h("img", { src: discussImage, alt: "Attachment" })) : null,
    ),
  );
  discussRoot.replaceChildren(win);
  requestAnimationFrame(() => {
    const t = discussRoot.querySelector<HTMLElement>(".dw-tl");
    if (!t) return;
    const target = discussAt && items ? discussRoot.querySelector<HTMLElement>(`[data-item="${discussAt}"]`) : null;
    if (target) {
      // Set directly: scrollIntoView misses while the window is still animating in.
      const r = target.getBoundingClientRect();
      const tr = t.getBoundingClientRect();
      t.scrollTop += r.top - tr.top - Math.max(16, (tr.height - r.height) / 2);
      target.classList.add("flash");
      if (!discussAtUntil) discussAtUntil = Date.now() + 1500;
      else if (Date.now() > discussAtUntil) discussAt = null;
      discussScroll.set(c.id, t.scrollTop);
    } else if (!discussAt) t.scrollTop = discussScroll.get(c.id) ?? t.scrollHeight;
    t.dataset.ready = "1";
    if (hadFocus || (!prevTl && !discussAt)) ed.focus();
  });
}
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && discussId && !viewer && discussEditor?.element.getAttribute("aria-expanded") !== "true") {
    if (discussImage) (discussImage = null), updateDiscussion(true);
    else closeDiscussion();
  }
});
// S-71: no event stream. The app tells the page about its board: "change" when the board files
// change, "down" when the board process stopped (it is being started again), "up" when it is back.
function connect() {
  (window as any).spillBoard = (what: string) => {
    if (what === "change") load();
    else if (what === "down") {
      live = false;
      render();
    } else if (what === "up") {
      live = true;
      load();
    }
  };
  live = true;
  render();
}

window.addEventListener("resize", () => {
  const content = document.getElementById("content");
  if (content) drawLines(content);
});

load().then(() => {
  // A reload with #ID reopens that card (S-22); bring it into view, after the spotlight's own pan.
  // S-68 req 16: a spec in discussion reopens in its discussion window instead.
  if (openId && byId.get(openId)?.kind === "spec" && byId.get(openId)?.status === "discussing") openSheet(openId);
  if (openId) requestAnimationFrame(() => requestAnimationFrame(() => openId && panTo(openId, false)));
  connect();
});

import { dirname } from "node:path";
import { Agents, defaultReader, parallelLimit } from "./agents";
import { type Task, currentAgent } from "./store";
import { Designs } from "./designs";
import { type DiffLine, lineDiff } from "./diff";
import { type Actor, type Card, type CheckRun, type FileEntry, type Focus, type TodoList, type Kind, Store, type Version, kindOf } from "./store";
import { replyTarget, threads } from "./threads";
import { pendingUpdate } from "./updates";

const INVERSE: Record<string, string> = { blocks: "blocked_by", answers: "answered_by", follows: "followed_by" };
const LINK_TYPES = ["blocks", "answers", "depends_on", "follows"];
export const REPLACE_OPTIONS = (old: string, by: string) => `- A. Replace: remove ${old}'s code\n- B. Keep ${old}; branch ${by} from it instead`;

// Requirements Claude has checked off in comments: "Req 2 done", "Reqs 1, 3 and 4 done", "Reqs 1-3 done".
// Same parsing as the app's progress bar.
export function reqProgress(c: Card): { done: number; total: number } {
  const m = /##\s*Requirements\s*\n([\s\S]*?)(\n##(?!#)|$)/.exec(c.body);
  const total = m ? (m[1].match(/^\d+\./gm) ?? []).length : 0;
  const done = new Set<number>();
  for (const line of c.comments.split("\n")) {
    if (!line.startsWith("- ") || line.startsWith("- User")) continue;
    for (const r of line.matchAll(/\bReq(?:uirement)?s?\s+((?:\d+(?:\s*-\s*\d+)?(?:\s*,\s*|\s+and\s+)?)+)\s+done/gi))
      for (const part of r[1].match(/\d+(?:\s*-\s*\d+)?/g) ?? []) {
        const [a, b = a] = part.split("-").map((x) => +x.trim());
        for (let n = a; n <= b; n++) if (n >= 1 && n <= total) done.add(n);
      }
  }
  return { done: done.size, total };
}

export const DELETE_OPTIONS = "- A. Delete it\n- B. Keep it";
// S-53: cards with no code behind them, which a delete may be proposed for.
const DELETABLE: Record<string, string[]> = { spec: ["draft", "discussing", "approved", "rejected"], question: ["open", "dropped"] };

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

// All board operations. Agents reach these through `spill code`, the user through the app and the CLI.
export class Board {
  constructor(
    readonly store: Store,
    readonly actor: Actor,
  ) {}

  private who(): string {
    // S-76: an agent Spill runs signs with its own name.
    return this.actor === "user" ? "User" : (currentAgent() ?? "Agent");
  }

  private addComment(card: Card, text: string, who = this.who()): void {
    let c = card.comments;
    if (c && !c.endsWith("\n")) c += "\n";
    card.comments = `${c}- ${who} (${today()}): ${text.trim()}\n`;
  }

  private addLink(card: Card, type: string, target: string): void {
    if (!card.links.some((l) => l.type === type && l.target === target)) card.links.push({ type, target });
  }

  private checkSection(section: string | null | undefined): string | null {
    if (!section) return null;
    if (kindOf(section) !== "section" || !this.store.has(section)) throw new Error(`No section ${section}`);
    return section;
  }

  private create(kind: Kind, title: string, body: string, status: string, section?: string | null): Card {
    if (!title?.trim()) throw new Error("A title is required");
    const card: Card = {
      id: this.store.nextId(kind),
      kind,
      title: title.trim(),
      status,
      section: this.checkSection(section),
      links: [],
      body: body ? `${body.trim()}\n\n` : "",
      comments: "",
    };
    return card;
  }

  validStatuses(kind: Kind): string[] {
    const cfg = this.store.config();
    if (kind === "spec") return cfg.statuses.spec;
    if (kind === "question") return cfg.statuses.question;
    return [];
  }

  board(): Card[] {
    return this.store.all();
  }

  get(id: string): Card {
    return this.store.get(id);
  }

  ask(args: { title: string; body?: string; section?: string; blocks?: string[]; multi?: boolean; design?: boolean }): Card {
    let body = args.body ?? "";
    // S-29 / S-46: the one design sign-off for a spec. It blocks that spec, and its options come from
    // the spec's designs: one per variant, or "Approve this design", then "Needs changes".
    if (args.design) {
      if (args.blocks?.length !== 1) throw new Error("A design question must block exactly the one spec it signs off");
      if (args.multi) throw new Error("A design question takes one answer");
      body = this.signOffBody(args.blocks[0], body);
    }
    // S-70 req 12: everything it names is checked first, so a failed call takes no number.
    for (const s of args.blocks ?? []) this.store.get(s);
    this.checkSection(args.section);
    const q = this.create("question", args.title, body, "open", args.section);
    if (args.multi) q.select = "multi";
    if (args.design) q.design = true;
    for (const s of args.blocks ?? []) {
      const spec = this.store.get(s);
      this.addLink(q, "blocks", s);
      this.addLink(spec, "blocked_by", q.id);
      this.store.save(spec);
    }
    this.store.save(q);
    this.store.log({ actor: this.actor, action: "ask", card: q.id, detail: q.title });
    return q;
  }

  // S-62 req 7: a group on the canvas, with one line on what belongs in it.
  section(args: { title: string; body?: string }): Card {
    const s = this.create("section", args.title, args.body ?? "", "open");
    this.store.save(s);
    this.store.log({ actor: this.actor, action: "section", card: s.id, detail: s.title });
    return s;
  }

  draftSpec(args: { title: string; body?: string; section?: string; depends_on?: string[]; follows?: string }): Card {
    // S-35: a branched spec follows a done spec and sits next to it, in its section.
    const followed = args.follows ? this.store.get(args.follows) : undefined;
    if (followed && (followed.kind !== "spec" || followed.status !== "done")) throw new Error(`${followed.id} is ${followed.status}; a spec can follow only a done spec`);
    for (const d of args.depends_on ?? []) this.store.get(d);
    this.checkSection(args.section);
    const s = this.create("spec", args.title, args.body ?? "", "draft", args.section ?? followed?.section);
    for (const d of args.depends_on ?? []) {
      this.store.get(d);
      this.addLink(s, "depends_on", d);
    }
    if (followed) {
      this.addLink(s, "follows", followed.id);
      this.addLink(followed, "followed_by", s.id);
      this.store.save(followed);
    }
    this.store.save(s);
    this.store.log({ actor: this.actor, action: "draft_spec", card: s.id, detail: s.title });
    return s;
  }

  // S-46 req 6: a design question's options always come from its spec's designs, whatever the body says.
  private signOffBody(spec: string, body: string): string {
    const opts = new Designs(this.store).signOffOptions(spec);
    const lines = [...opts.map((o) => o.text), "Needs changes"].map((t, i) => `- ${String.fromCharCode(65 + i)}. ${t}`);
    return `${body.replace(/^\s*-\s*[A-Z]\.\s+.*$/gm, "").trim()}\n\n${lines.join("\n")}`.trim();
  }
  private signedOffSpec(q: Card): string | undefined {
    return q.kind === "question" && q.design ? q.links.find((l) => l.type === "blocks")?.target : undefined;
  }

  update(args: { id: string; title?: string; body?: string; section?: string | null }): Card {
    const card = this.store.get(args.id);
    const changed: string[] = [];
    if (args.title !== undefined) {
      card.title = args.title.trim();
      changed.push("title");
    }
    if (args.body !== undefined) {
      const before = card.body;
      // A rewritten design question keeps its options (rebuilt, so new variants show).
      const spec = this.signedOffSpec(card);
      const text = spec ? this.signOffBody(spec, args.body) : args.body;
      card.body = text.trim() ? `${text.trim()}\n\n` : "";
      changed.push("body");
      // S-34: a spec keeps every version of its text. The first edit also saves the original.
      if (card.kind === "spec" && card.body.trim() !== before.trim()) {
        if (!this.store.versions(card.id).length) {
          const born = this.store.events().find((e) => e.card === card.id);
          this.store.addVersion(card.id, { at: born?.at ?? new Date(0).toISOString(), actor: born?.actor ?? this.actor, ...(born?.agent ? { agent: born.agent } : {}), body: before, seq: born ? this.store.events().indexOf(born) + 1 : 0 });
        }
        this.store.addVersion(card.id, { at: new Date().toISOString(), actor: this.actor, ...(this.actor === "claude" && currentAgent() ? { agent: currentAgent() } : {}), body: card.body, seq: this.store.events().length });
      }
    }
    if (args.section !== undefined) {
      card.section = this.checkSection(args.section);
      changed.push("section");
    }
    if (!changed.length) throw new Error("Nothing to update");
    this.store.save(card);
    this.store.log({ actor: this.actor, action: "update", card: card.id, detail: changed.join(", ") });
    return card;
  }

  setStatus(args: { id: string; status: string; note?: string }): Card {
    const card = this.store.get(args.id);
    const cfg = this.store.config();
    const valid = this.validStatuses(card.kind);
    if (!valid.length) throw new Error(`${card.kind} cards have no status to set`);
    if (!valid.includes(args.status)) throw new Error(`${args.status} is not a ${card.kind} status (${valid.join(", ")})`);
    if (this.actor === "claude" && (cfg.userOnlyStatuses.includes(args.status) || args.status === "queued"))
      throw new Error(`Only the user can set ${args.status}. Ask them to press ${args.status === "rejected" ? "Reject" : "Build"} on ${card.id}`);
    // S-29 v2 (D-45): approving and queueing are one press, Build.
    if (card.kind === "spec" && (args.status === "approved" || args.status === "queued")) return this.build({ id: card.id, note: args.note });
    if (args.status === "active" && card.kind === "spec") {
      // S-76: one active spec per agent. A spec given to another agent is that agent's to start.
      const me = this.actor === "claude" ? currentAgent() : undefined;
      if (me && card.agent && card.agent !== me) throw new Error(`${card.id} is assigned to ${card.agent}; only ${card.agent} starts it`);
      const active = this.store.all().filter((c) => c.kind === "spec" && c.status === "active" && c.id !== card.id && (c.agent ?? undefined) === (me ?? card.agent ?? undefined));
      if (active.length >= cfg.maxActiveSpecs)
        throw new Error(`Already ${active.length} active (${active.map((c) => c.id).join(", ")}); maxActiveSpecs is ${cfg.maxActiveSpecs}`);
      // S-76 v2 req 5: up to the board's limit (1 to 3, set in Settings) build at once across all agents.
      const building = this.store.all().filter((c) => c.kind === "spec" && c.status === "active" && c.id !== card.id);
      const limit = parallelLimit(this.store);
      if (building.length >= limit)
        throw new Error(`${building.length} specs are already being built (${building.map((c) => `${c.id}${c.agent ? ` by ${c.agent}` : ""}`).join(", ")}); this board builds up to ${limit} at once. Start ${card.id} when one is done`);
    }
    // S-33: an open update request on a done spec lets Claude build it again without a new approval.
    if (args.status === "active" && this.actor === "claude" && card.status !== "queued" && !(card.status === "done" && (this.pendingUpdate(card) || this.fixRequested(card))))
      throw new Error(`${card.id} is ${card.status}; start only specs the user queued with Build, or a done spec with an open update request or Fix request`);
    // S-35: only a done spec whose replacement the user confirmed (answer A) becomes replaced.
    let replacedBy: string | undefined;
    if (args.status === "replaced") {
      if (card.status !== "done") throw new Error(`${card.id} is ${card.status}; only a done spec can be replaced`);
      replacedBy = this.confirmedReplacement(card);
      if (!replacedBy) throw new Error(`${card.id} has no confirmed replacement. Propose it with spill.proposeReplace and wait for the user to pick A`);
    }
    // S-21: a spec with open questions cannot be approved.
    if (args.status === "approved" && card.kind === "spec") {
      const open = this.openQuestions(card);
      if (open.length) throw new Error(`${card.id} has open questions: ${open.join(", ")}. Answer them first.`);
      // S-46 req 8: an open design question blocks approval like any open question (above). Once it is
      // answered, even in the user's own words with no variant chosen, the user can approve by hand.
    }
    const from = card.status;
    card.status = args.status;
    // S-76: the agent that starts a spec builds it.
    if (args.status === "active" && card.kind === "spec" && this.actor === "claude" && currentAgent()) card.agent = currentAgent();
    // S-46 req 7: a design question reopened after rework offers the designs as they are now.
    const signs = args.status === "open" ? this.signedOffSpec(card) : undefined;
    if (signs) {
      try {
        card.body = `${this.signOffBody(signs, card.body)}\n\n`;
      } catch {}
    }
    if (args.note) this.addComment(card, args.note);
    if (replacedBy) {
      this.addLink(card, "replaced_by", replacedBy);
      const by = this.store.get(replacedBy);
      this.addLink(by, "replaces", card.id);
      this.store.save(by);
    }
    this.store.save(card);
    this.store.log({ actor: this.actor, action: "status", card: card.id, detail: `${from} -> ${args.status}${args.note ? `: ${args.note}` : ""}` });
    // S-48 req 2: each build (first or update) starts with an empty todo list.
    if (args.status === "active" && card.kind === "spec") this.store.saveTodos(card.id, null);
    // S-29 v2: the last child spec done finishes the parent overview.
    if (args.status === "done" && card.kind === "spec")
      for (const p of card.links.filter((l) => l.type === "depends_on").map((l) => this.store.all().find((c) => c.id === l.target))) {
        if (p?.kind !== "spec") continue;
        const kids = this.store.all().filter((c) => c.kind === "spec" && c.links.some((l) => l.type === "depends_on" && l.target === p.id));
        if (kids.every((k) => k.status === "done")) this.autoDone(p);
      }
    return card;
  }

  // S-29 v2 (D-45): Build approves and queues a spec in one press. Claude builds queued specs in this order.
  build(args: { id: string; note?: string }): Card {
    if (this.actor !== "user") throw new Error("Only the user can press Build");
    const card = this.store.get(args.id);
    if (card.kind !== "spec") throw new Error(`${card.id} is a ${card.kind}; only specs are built`);
    if (!["draft", "discussing", "approved"].includes(card.status)) throw new Error(`${card.id} is ${card.status}; Build works on a draft or discussing spec`);
    // S-21: an open question (design questions included) blocks Build.
    const open = this.openQuestions(card);
    if (open.length) throw new Error(`${card.id} has open questions: ${open.join(", ")}. Answer them first.`);
    const from = card.status;
    card.status = "queued";
    if (args.note) this.addComment(card, args.note);
    this.store.save(card);
    this.store.log({ actor: this.actor, action: "status", card: card.id, detail: `${from} -> queued${args.note ? `: ${args.note}` : ""}` });
    // S-47 (D-35): the Build press keeps the spec's designs as they were built from.
    new Designs(this.store).snapshot(card.id, this.store.events().length - 1);
    return card;
  }

  // S-29 v2: something settled a spec (its last question answered, a design picked). Nothing is approved;
  // the card notes it is ready and Build is enabled. Logged as actor "auto", action "ready".
  private markReady(card: Card, reason: string): boolean {
    const fresh = this.store.get(card.id);
    if (fresh.kind !== "spec" || !["draft", "discussing"].includes(fresh.status) || this.openQuestions(fresh).length) return false;
    this.addComment(fresh, `Ready: ${reason}`, "Auto");
    this.store.save(fresh);
    this.store.log({ actor: "auto", action: "ready", card: fresh.id, detail: `Ready to build: ${reason}` });
    return true;
  }

  // S-29 v2: an overview spec whose child specs are all done has nothing of its own to build.
  private autoDone(card: Card): boolean {
    const fresh = this.store.get(card.id);
    if (fresh.kind !== "spec" || !["draft", "discussing", "approved"].includes(fresh.status) || this.openQuestions(fresh).length) return false;
    const from = fresh.status;
    fresh.status = "done";
    this.addComment(fresh, "Done, all child specs done", "Auto");
    this.store.save(fresh);
    this.store.log({ actor: "auto", action: "status", card: fresh.id, detail: `${from} -> done (auto: all child specs done)` });
    return true;
  }

  // S-5: the user takes an approved, active or done spec back to discussing, with an optional reason.
  revert(args: { id: string; reason?: string }): Card {
    if (this.actor !== "user") throw new Error("Only the user can revert a spec; comment on it instead");
    const card = this.store.get(args.id);
    if (card.kind !== "spec" || !["approved", "queued", "active", "done"].includes(card.status))
      throw new Error(`${card.id} is ${card.status}; only approved, queued, active or done specs can be reverted`);
    const from = card.status;
    const reason = args.reason?.trim();
    card.status = "discussing";
    this.addComment(card, `Reverted${reason ? `: ${reason}` : ""}`);
    this.store.save(card);
    this.store.log({ actor: this.actor, action: "status", card: card.id, detail: `${from} -> discussing (reverted)${reason ? `: ${reason}` : ""}` });
    return card;
  }

  // S-33: the user asks for an update to a done spec. Claude handles it on the same spec when it can.
  requestUpdate(args: { id: string; text: string }): Card {
    if (this.actor !== "user") throw new Error("Only the user can ask for an update");
    const text = args.text?.trim();
    if (!text) throw new Error("Say what should be updated");
    const card = this.store.get(args.id);
    if (card.kind !== "spec" || card.status !== "done") throw new Error(`${card.id} is ${card.status}; only a done spec takes an update request`);
    this.addComment(card, `Update: ${text}`);
    this.store.save(card);
    this.store.log({ actor: this.actor, action: "update_request", card: card.id, detail: text });
    return card;
  }

  // S-25: the user pressed Fix on a failing check ("Fix failing check: <name>") since the spec was last moved.
  fixRequested(card: Card): boolean {
    const evs = this.store.events().filter((e) => e.card === card.id);
    const last = evs.findLastIndex((e) => e.action === "status");
    return evs.slice(last + 1).some((e) => e.actor === "user" && e.action === "comment" && /^Fix failing check:/.test(e.detail ?? ""));
  }

  pendingUpdate(card: Card): { texts: string[]; at: string } | null {
    return pendingUpdate(card, this.store.all(), this.store.events());
  }

  // S-34: a spec's versions, oldest first; the one it had when last approved is marked.
  versions(card: Card): (Version & { approved: boolean; v: number; edit: number })[] {
    const vs = this.store.versions(card.id);
    const events = this.store.events();
    const approval = events.findLastIndex((e) => e.card === card.id && e.action === "status" && /-> (approved|queued)/.test(e.detail ?? ""));
    const approvedAt = approval >= 0 ? events[approval].at : undefined;
    const ai = approvedAt ? vs.findLastIndex((v) => (v.seq !== undefined ? v.seq <= approval : v.at <= approvedAt)) : -1;
    const rounds = this.rounds(card.id, vs);
    return vs.map((v, i) => ({ ...v, approved: i === ai, ...rounds[i] }));
  }

  // S-49: a spec's version counts approval rounds, not text edits. Each saved text gets a version
  // number and its edit number within that version: a text written after an approval of the one
  // before it starts the next version.
  private rounds(id: string, vs: Version[]): { v: number; edit: number }[] {
    const approvals = this.approvalSeqs(id);
    const events = this.store.events();
    const seqOf = (x: Version) => x.seq ?? 0;
    // An edit made while the spec is being built (a decision recorded mid-build) stays in the
    // version being built; only an edit outside a build starts the next version.
    const building = (seq: number) => {
      const e = events.slice(0, seq).findLast((x) => x.card === id && x.action === "status");
      return /-> active\b/.test(e?.detail ?? "");
    };
    const out: { v: number; edit: number }[] = [];
    let start = 0; // seq where the current version's text began
    vs.forEach((x, i) => {
      if (!i) return (start = seqOf(x)), out.push({ v: 1, edit: 1 });
      const prev = out[i - 1];
      // The current version was approved since it began, and this edit is not part of its build.
      const next = !building(seqOf(x)) && approvals.some((a) => a >= start && a < seqOf(x));
      if (next) start = seqOf(x);
      out.push(next ? { v: prev.v + 1, edit: 1 } : { v: prev.v, edit: prev.edit + 1 });
    });
    return out;
  }

  private approvalSeqs(id: string): number[] {
    return this.store
      .events()
      .map((e, i) => (e.card === id && e.action === "status" && /-> (approved|queued)/.test(e.detail ?? "") ? i : -1))
      .filter((i) => i >= 0);
  }

  // S-49: the spec's current version, and whether it is a newer version waiting for approval
  // (its text changed since the last approval, which is not yet approved again).
  version(card: Card): { v: number; isNew: boolean; prevApprovedAt?: string } {
    const vs = this.store.versions(card.id);
    const approvals = this.approvalSeqs(card.id);
    if (!vs.length) return { v: 1, isNew: false };
    const rounds = this.rounds(card.id, vs);
    const last = rounds[rounds.length - 1];
    const start = vs[rounds.findIndex((r) => r.v === last.v)];
    const approved = approvals.some((a) => a >= (start.seq ?? 0));
    const before = approvals.filter((a) => a < (start.seq ?? 0)).pop();
    // "new" only while that version waits for approval.
    const waiting = ["draft", "discussing"].includes(card.status);
    return { v: last.v, isNew: last.v > 1 && !approved && waiting, prevApprovedAt: before !== undefined ? this.store.events()[before].at : undefined };
  }

  versionLabel(card: Card): string {
    const x = this.version(card);
    return `v${x.v}${x.isNew ? " new" : ""}`;
  }

  // S-34: what changed since the approved version, when the text differs from it.
  changesSinceApproved(card: Card): { at: string; lines: DiffLine[] } | null {
    const v = this.versions(card).find((x) => x.approved);
    if (!v || v.body.trim() === card.body.trim()) return null;
    return { at: v.at, lines: lineDiff(v.body, card.body).filter((l) => l.op !== "same") };
  }

  // S-35 / D-20: the files Claude touched building a spec. Recording a path again updates its change.
  recordFiles(args: { id: string; files: FileEntry[] }): FileEntry[] {
    if (this.actor !== "claude") throw new Error("Only agents record files");
    const card = this.store.get(args.id);
    if (card.kind !== "spec") throw new Error(`${card.id} is not a spec`);
    if (!args.files?.length) throw new Error("List at least one file");
    const list = [...(this.store.files()[card.id] ?? [])];
    for (const f of args.files) {
      if (!f.path?.trim()) throw new Error("Each file needs a path");
      if (!["new", "changed", "removed"].includes(f.change)) throw new Error(`${f.path}: change must be new, changed or removed`);
      const i = list.findIndex((x) => x.path === f.path.trim());
      const entry = { path: f.path.trim(), change: f.change };
      if (i >= 0) list[i] = entry;
      else list.push(entry);
    }
    this.store.saveFiles(card.id, list);
    this.store.log({ actor: this.actor, action: "files", card: card.id, detail: args.files.map((f) => `${f.change} ${f.path}`).join(", ") });
    return list;
  }

  files(id: string): FileEntry[] {
    return this.store.files()[id] ?? [];
  }

  // S-35: propose replacing a done spec. A question names both specs and the files to remove; it
  // blocks the replacement, and nothing is removed until the user picks A.
  proposeReplace(args: { id: string; by: string; reason?: string }): Card {
    const old = this.store.get(args.id);
    const by = this.store.get(args.by);
    if (old.kind !== "spec" || old.status !== "done") throw new Error(`${old.id} is ${old.status}; only a done spec can be replaced`);
    if (by.kind !== "spec" || by.id === old.id) throw new Error(`${by.id} must be another spec`);
    const files = this.files(old.id).filter((f) => f.change !== "removed");
    const list = files.length ? files.map((f) => `- \`${f.path}\``).join("\n") : `(${old.id} has no Files list; the agent finds its code before removing it)`;
    const body = [
      `${args.reason?.trim() ? `${args.reason.trim()} ` : ""}${by.id} "${by.title}" replaces ${old.id} "${old.title}". These files from ${old.id} would be removed or reverted:`,
      list,
      REPLACE_OPTIONS(old.id, by.id),
    ].join("\n\n");
    const q = this.ask({ title: `Replace ${old.id} with ${by.id}?`, body, blocks: [by.id], section: old.section ?? undefined });
    this.addLink(q, "replaces", old.id);
    this.store.save(q);
    return q;
  }

  // S-53: propose deleting a card that should not exist. Nothing is deleted until the user picks A.
  proposeDelete(args: { id: string; reason: string }): Card {
    const card = this.store.get(args.id);
    const reason = args.reason?.trim();
    if (!reason) throw new Error("Say why the card should be deleted");
    this.checkDeletable(card);
    const pending = this.store.all().find((q) => q.kind === "question" && q.status === "open" && q.links.some((l) => l.type === "deletes" && l.target === card.id));
    if (pending) throw new Error(`${pending.id} already asks to delete ${card.id}`);
    const body = `${reason}\n\nDeleting ${card.id} "${card.title}" removes its card and every link to it, and its open questions that block nothing else. This cannot be undone.\n\n${DELETE_OPTIONS}`;
    const q = this.ask({ title: `Delete ${card.id}?`, body, section: card.section ?? undefined });
    this.addLink(q, "deletes", card.id);
    this.store.save(q);
    return q;
  }

  // S-53 v3 req 12: a draft is Claude's to delete, whatever its version and decisions; no question.
  deleteDraft(args: { id: string; reason: string }): string {
    const card = this.store.get(args.id);
    const reason = args.reason?.trim();
    if (!reason) throw new Error("Say why the card should be deleted");
    const free = card.kind === "spec" ? ["draft", "discussing"].includes(card.status) : card.kind === "question" && ["open", "dropped"].includes(card.status);
    if (!free) {
      if (card.kind === "spec" && ["approved", "rejected"].includes(card.status)) throw new Error(`${card.id} is ${card.status}; the user decides: propose it with spill.proposeDelete`);
      this.checkDeletable(card);
      throw new Error(`${card.id} is a ${card.kind}; only draft or discussing specs and open or dropped questions can be deleted`);
    }
    return this.removeCard(card, reason);
  }

  private checkDeletable(card: Card, queuedOk = false): void {
    if (card.kind === "spec" && card.status === "done") throw new Error(`${card.id} is done; propose replacing it with spill.proposeReplace instead`);
    // S-53 v2 req 10: picking A is the user's own say, so a spec queued since the question still goes.
    if (queuedOk && card.kind === "spec" && card.status === "queued") return;
    if (!DELETABLE[card.kind]?.includes(card.status))
      throw new Error(`${card.id} is ${card.status}; only ${Object.entries(DELETABLE).map(([k, v]) => `${k}s that are ${v.join(", ")}`).join(", or ")} can be deleted`);
  }

  // S-53: the user picked A on a delete question. Removes the card, the links to it, and its open
  // questions that block nothing else. The question stays, answered, as the record.
  private deleteCard(q: Card, id: string, d: Card): void {
    if (!this.store.has(id)) return;
    const card = this.store.get(id);
    try {
      this.checkDeletable(card, true);
    } catch (e) {
      // S-53 v2 req 10: a delete that cannot happen reopens the question and says why.
      const why = (e as Error).message;
      q.status = "open";
      q.links = q.links.filter((l) => !(l.type === "answered_by" && l.target === d.id));
      this.addComment(q, `Not deleted: ${why}`);
      this.store.save(q);
      this.store.log({ actor: "auto", action: "comment", card: q.id, detail: `Not deleted, question reopened: ${why}` });
      return;
    }
    this.removeCard(card, q.body.split("\n\n")[0].trim(), q);
  }

  // Removes a card, the links to it, its open questions that block nothing else, and (S-53 v2 req 8)
  // a spec's designs and versions. `q` is the delete question, kept as the record.
  private removeCard(card: Card, reason: string, q?: Card): string {
    const id = card.id;
    const gone = new Set([id]);
    for (const l of card.links.filter((l) => l.type === "blocked_by")) {
      const b = this.store.has(l.target) ? this.store.get(l.target) : undefined;
      if (b?.kind === "question" && b.status === "open" && b.links.filter((x) => x.type === "blocks").every((x) => x.target === id)) gone.add(b.id);
    }
    for (const c of this.store.all()) {
      if (gone.has(c.id)) continue;
      const keep = c.links.filter((l) => !gone.has(l.target) || (c.id === q?.id && l.type === "deletes"));
      if (keep.length !== c.links.length) {
        c.links = keep;
        this.store.save(c);
      }
    }
    for (const g of gone) this.store.remove(g);
    const designs = card.kind === "spec" && this.store.removeSpecFiles(id);
    const f = this.store.focus();
    if (f && [...f.discussing, ...f.next].some((x) => gone.has(x)))
      this.store.saveFocus({ ...f, discussing: f.discussing.filter((x) => !gone.has(x)), next: f.next.filter((x) => !gone.has(x)) });
    const also = [...gone].filter((g) => g !== id);
    const extra = [also.length ? `with ${also.join(", ")}` : "", designs ? "designs removed" : ""].filter(Boolean).join("; ");
    const detail = `deleted ${id}: ${reason}${extra ? ` (${extra})` : ""}`;
    this.store.log({ actor: this.actor, action: "delete", card: id, detail });
    return detail;
  }

  // The replacement spec of a confirmed proposal for `card`, if the user picked A.
  confirmedReplacement(card: Card): string | undefined {
    for (const q of this.store.all()) {
      if (q.kind !== "question" || q.status !== "answered" || !q.links.some((l) => l.type === "replaces" && l.target === card.id)) continue;
      const d = q.links.filter((l) => l.type === "answered_by").map((l) => this.store.all().find((c) => c.id === l.target)).find(Boolean);
      if (d && /^A\./.test(d.title)) return q.links.find((l) => l.type === "blocks")?.target;
    }
    return undefined;
  }

  openQuestions(card: Card): string[] {
    return card.links
      .filter((l) => l.type === "blocked_by")
      .map((l) => this.store.all().find((c) => c.id === l.target))
      .filter((c): c is Card => !!c && c.kind === "question" && c.status === "open")
      .map((c) => c.id);
  }

  comment(args: { id: string; text: string }): Card {
    if (!args.text?.trim()) throw new Error("Comment text is required");
    const card = this.store.get(args.id);
    this.addComment(card, args.text);
    this.store.save(card);
    this.store.log({ actor: this.actor, action: "comment", card: card.id, detail: args.text.trim() });
    // S-29 v2: "Reqs 1-n done" only fills the progress bar; it changes no status.
    return this.store.get(card.id);
  }

  link(args: { from: string; type: string; to: string }): Card {
    if (!LINK_TYPES.includes(args.type)) throw new Error(`Link type must be one of ${LINK_TYPES.join(", ")}`);
    const a = this.store.get(args.from);
    const b = this.store.get(args.to);
    this.addLink(a, args.type, b.id);
    this.store.save(a);
    const inverse = INVERSE[args.type];
    if (inverse) {
      this.addLink(b, inverse, a.id);
      this.store.save(b);
    }
    this.store.log({ actor: this.actor, action: "link", card: a.id, detail: `${args.type} ${b.id}` });
    return a;
  }

  // Remove a link and its inverse, e.g. to move a question from a spec to the part it belongs to
  // when the spec is split.
  unlink(args: { from: string; type: string; to: string }): Card {
    if (!LINK_TYPES.includes(args.type)) throw new Error(`Link type must be one of ${LINK_TYPES.join(", ")}`);
    const a = this.store.get(args.from);
    const b = this.store.get(args.to);
    const drop = (c: Card, type: string, target: string) => {
      const before = c.links.length;
      c.links = c.links.filter((l) => !(l.type === type && l.target === target));
      return c.links.length < before;
    };
    if (!drop(a, args.type, b.id)) throw new Error(`${a.id} has no ${args.type} link to ${b.id}`);
    this.store.save(a);
    const inverse = INVERSE[args.type];
    if (inverse && drop(b, inverse, a.id)) this.store.save(b);
    this.store.log({ actor: this.actor, action: "unlink", card: a.id, detail: `${args.type} ${b.id}` });
    return a;
  }

  // Record a decision and close the question it answers.
  record(args: { title: string; body?: string; question?: string; section?: string }): Card {
    const q = args.question ? this.store.get(args.question) : undefined;
    if (q && q.kind !== "question") throw new Error(`${q.id} is not a question`);
    const d = this.create("decision", args.title, args.body ?? "", "recorded", args.section ?? q?.section);
    if (q) {
      this.addLink(d, "answers", q.id);
      this.addLink(q, "answered_by", d.id);
      q.status = "answered";
      this.store.save(q);
    }
    this.store.save(d);
    this.store.log({ actor: this.actor, action: "record", card: d.id, detail: q ? `answers ${q.id}: ${d.title}` : d.title });
    // S-53: A on a delete question deletes the card; B keeps it.
    const del = q?.links.find((l) => l.type === "deletes");
    if (q && del) {
      if (/^A\./.test(d.title)) this.deleteCard(q, del.target, d);
      return d;
    }
    // S-46: a design question answered with a variant (or "Approve this design") records the choice
    // and enables Build (S-29 v2); "Needs changes" (or a free answer) leaves it waiting.
    if (q?.design) {
      const spec = q.links.find((l) => l.type === "blocks")?.target;
      const m = /^[A-Z]\.\s+(?:Variant ([A-Z])\b|(Approve this design))/.exec(d.title);
      if (spec && this.store.has(spec) && m && !/; Other:/.test(d.title)) {
        try {
          new Designs(this.store, "user").choose(spec, m[1] ?? "");
        } catch (e) {
          this.addComment(q, `Not signed off: ${(e as Error).message}`);
          this.store.save(q);
          return d;
        }
        this.markReady(this.store.get(spec), m[1] ? `design chosen (variant ${m[1]})` : "design approved");
      }
      return d;
    }
    // S-29 v2: the last blocking question answered enables Build; it approves nothing.
    // S-35: a replacement answer settles the old spec only; the replacement still needs its own Build.
    if (q && !q.links.some((l) => l.type === "replaces"))
      for (const id of q.links.filter((l) => l.type === "blocks").map((l) => l.target))
        if (this.store.has(id)) this.markReady(this.store.get(id), "all questions answered");
    return d;
  }

  // S-20/S-24: the user's answer to an open question, from the app or the CLI. Picks are option
  // letters ("- A. text" lines in the body); text is a free answer, alone or added to the picks.
  // S-26: free text alone on a question with options is a redirect. No decision is recorded; the
  // question stays open for Claude to record, drop or rewrite, and the question card itself is returned.
  answer(args: { id: string; picks?: string[]; text?: string }): Card {
    const q = this.store.get(args.id);
    if (q.kind !== "question" || q.status !== "open") throw new Error(`${q.id} is not an open question`);
    const opts = new Map([...q.body.matchAll(/^\s*-\s*([A-Z])\.\s+(.+)$/gm)].map((m) => [m[1], m[2].trim()]));
    const picks = [...new Set(args.picks ?? [])];
    const text = args.text?.trim() ?? "";
    for (const p of picks) if (!opts.has(p)) throw new Error(`${q.id} has no option ${p}`);
    if (picks.length > 1 && q.select !== "multi") throw new Error(`${q.id} takes one answer`);
    if (!picks.length && !text) throw new Error("An answer is required");
    if (!picks.length && opts.size) {
      this.addComment(q, `Redirect: ${text}`);
      this.store.save(q);
      this.store.log({ actor: this.actor, action: "redirect", card: q.id, detail: text });
      return q;
    }
    const chosen = picks.length ? `${picks.join(", ")}. ${picks.map((p) => opts.get(p)).join("; ")}` : "";
    const title = chosen && text ? `${chosen}; Other: ${text}` : chosen || text;
    return this.record({ question: q.id, title, body: `Answer to ${q.id} "${q.title}", by the user.` });
  }

  inbox() {
    const me = currentAgent();
    return this.store.takeInbox(me, me ? defaultReader(this.store, me) : undefined);
  }

  // S-76 req 3: a lead agent gives a spec to another connected agent, which gets it as its work.
  assign(args: { id: string; agent: string }, agents = connectedAgents(this.store)): Card {
    const card = this.store.get(args.id);
    if (card.kind !== "spec") throw new Error(`${card.id} is a ${card.kind}; only specs are assigned`);
    if (["done", "replaced", "rejected"].includes(card.status)) throw new Error(`${card.id} is ${card.status}; assign a spec that is still to be built`);
    if (card.status === "active") throw new Error(`${card.id} is being built${card.agent ? ` by ${card.agent}` : ""}; move it off active before giving it to another agent`);
    if (!agents.includes(args.agent)) throw new Error(`No agent named ${args.agent} is connected (connected: ${agents.join(", ") || "none"})`);
    // S-76 v2 req 5: specs being built plus those handed out but not started stay within the board's limit.
    const taken = this.store.all().filter((c) => c.kind === "spec" && c.id !== card.id && (c.status === "active" || (c.status === "queued" && c.agent)));
    const limit = parallelLimit(this.store);
    if (taken.length >= limit)
      throw new Error(`This board builds up to ${limit} specs at once, and ${taken.map((c) => `${c.id} (${c.agent ?? "unassigned"}, ${c.status})`).join(", ")} already take them. ${card.id} stays queued; assign it when one is done`);
    const by = currentAgent() ?? this.actor;
    card.agent = args.agent;
    this.addComment(card, `Assigned to ${args.agent} by ${by}`);
    this.store.save(card);
    this.store.log({ actor: this.actor, action: "assign", card: card.id, detail: `to ${args.agent}`, to: args.agent });
    return card;
  }

  // S-76 req 4: a smaller task for another agent (fix or investigate one requirement, run a check),
  // shown under the spec it came from. Spill starts that agent with the task as its work.
  task(args: { spec: string; agent: string; text: string }, agents = connectedAgents(this.store)): Task {
    const spec = this.store.get(args.spec);
    if (spec.kind !== "spec") throw new Error(`${spec.id} is a ${spec.kind}; tasks go under a spec`);
    if (!agents.includes(args.agent)) throw new Error(`No agent named ${args.agent} is connected (connected: ${agents.join(", ") || "none"})`);
    if (!args.text?.trim()) throw new Error("Say what the task is");
    const all = this.store.tasks();
    const t: Task = { id: `T-${all.length + 1}`, spec: spec.id, agent: args.agent, from: currentAgent() ?? this.actor, text: args.text.trim(), state: "queued", at: new Date().toISOString() };
    this.store.saveTasks([...all, t]);
    this.store.log({ actor: this.actor, action: "task", card: spec.id, detail: `${t.id} for ${t.agent}: ${t.text}`, to: t.agent });
    return t;
  }

  // The agent that did a task reports its result; it reaches the agent that asked for it.
  taskDone(args: { id: string; result: string; failed?: boolean }): Task {
    const all = this.store.tasks();
    const t = all.find((x) => x.id === args.id);
    if (!t) throw new Error(`No task ${args.id}`);
    const me = currentAgent();
    if (me && me !== t.agent) throw new Error(`${t.id} is ${t.agent}'s task`);
    if (!args.result?.trim()) throw new Error("Give the result: what you found or did");
    t.state = args.failed ? "failed" : "finished";
    t.result = args.result.trim();
    this.store.saveTasks(all);
    const spec = this.store.get(t.spec);
    this.addComment(spec, `${t.id} (${t.agent}) ${t.state}: ${t.result}`);
    this.store.save(spec);
    this.store.log({ actor: this.actor, action: "task_done", card: t.spec, detail: `${t.id} ${t.state}: ${t.result}`, to: t.from });
    return t;
  }

  // Rejection queue (S-19): rejected cards whose latest rejection Claude has not resolved.
  // Derived from the event log, so re-rejecting a card puts it back with the new reason.
  rejections(): { card: Card; reason: string; at: string }[] {
    const latest = new Map<string, { reason: string; at: string }>();
    for (const e of this.store.events()) {
      if (e.action === "status" && e.actor === "user" && /-> rejected/.test(e.detail ?? "")) {
        latest.set(e.card, { reason: (e.detail ?? "").replace(/^.*?-> rejected:?\s*/, ""), at: e.at });
      } else if (e.action === "resolve") latest.delete(e.card);
    }
    const out: { card: Card; reason: string; at: string }[] = [];
    for (const [id, r] of latest) {
      if (!this.store.has(id)) continue;
      const card = this.store.get(id);
      if (card.status === "rejected") out.push({ card, ...r });
    }
    return out.sort((a, b) => a.at.localeCompare(b.at));
  }

  // Leave a rejected card rejected for good and take it off the queue; the note becomes a comment.
  resolveRejection(args: { id: string; note: string }): Card {
    const card = this.get(args.id);
    if (!this.rejections().some((r) => r.card.id === card.id)) throw new Error(`${card.id} is not waiting in the rejection queue`);
    if (!args.note?.trim()) throw new Error("A note is required to resolve a rejection");
    this.addComment(card, args.note);
    this.store.save(card);
    this.store.log({ actor: this.actor, action: "resolve", card: card.id, detail: args.note.trim() });
    return card;
  }

  focus(): Focus | null {
    return this.store.focus();
  }

  // Set the spotlight (S-18). Every ID must exist; clear removes it.
  // S-13 / D-4: Claude records the result of running a spec's acceptance checks.
  // S-48: Claude's progress steps for the active build. The full list (steps, or items under the
  // old spill.progress name) replaces the steps; done: [n] marks steps finished by number (1-based)
  // without resending them. S-56 req 7: logged for the Activity tab ("steps_planned",
  // "steps_updated", "steps_done"; detail "d of N", then one "n. text" line per finished step).
  // Claude's own events, so they stay out of spill.inbox.
  progress(args: { id: string; steps?: { text: string; done?: boolean }[]; items?: { text: string; done?: boolean }[]; done?: number[] }): TodoList {
    const card = this.store.get(args.id);
    if (card.kind !== "spec") throw new Error(`${card.id} is not a spec`);
    if (card.status !== "active") throw new Error(`${card.id} is ${card.status}; progress steps are for a spec you are building (active)`);
    const given = args.steps ?? args.items;
    const prev = this.store.todos()[card.id];
    let items: TodoList["items"];
    if (given !== undefined) {
      if (!Array.isArray(given) || !given.length) throw new Error("Pass the steps (each with text and done), or done: [step numbers] to report finished steps");
      items = given.map((x) => ({ text: String(x?.text ?? "").trim(), done: x?.done === true }));
      if (items.some((x) => !x.text)) throw new Error("Each step needs text");
    } else {
      if (!prev?.items.length) throw new Error(`${card.id} has no progress steps yet; record them first with steps: [{text, done}]`);
      items = prev.items.map((x) => ({ ...x }));
    }
    for (const n of args.done ?? []) {
      if (!Number.isInteger(n) || n < 1 || n > items.length) throw new Error(`No step ${n}; steps are numbered 1 to ${items.length}`);
    }
    if (given === undefined && !args.done?.length) throw new Error("Pass done: [step numbers] to report finished steps, or steps to replace the list");
    const count = () => `${items.filter((x) => x.done).length} of ${items.length}`;
    // A resent list can check off steps too: those done now that were not done under the same text.
    const finished = new Set<number>();
    if (given !== undefined) {
      if (prev?.items.length) items.forEach((x, i) => x.done && !(prev.items[i]?.done && prev.items[i].text === x.text) && finished.add(i + 1));
      this.store.log({ actor: this.actor, action: prev?.items.length ? "steps_updated" : "steps_planned", card: card.id, detail: count() });
    }
    for (const n of args.done ?? []) {
      if (!items[n - 1].done) finished.add(n);
      items[n - 1].done = true;
    }
    if (finished.size) {
      const lines = [...finished].sort((a, b) => a - b).map((n) => `${n}. ${items[n - 1].text}`);
      this.store.log({ actor: this.actor, action: "steps_done", card: card.id, detail: [count(), ...lines].join("\n") });
    }
    const list: TodoList = { at: new Date().toISOString(), items };
    this.store.saveTodos(card.id, list);
    return list;
  }

  // S-48 v2 req 8: called on Claude's comment on its active spec. True when no step was reported
  // since its previous comment (or none recorded at all), so the reply can remind it.
  progressStale(id: string): boolean {
    const card = this.store.get(id);
    if (card.kind !== "spec" || card.status !== "active") return false;
    const list = this.store.todos()[id];
    if (!list) return true;
    if (!list.quiet) this.store.saveTodos(id, { ...list, quiet: true });
    return list.quiet === true;
  }

  checks(args: { id: string; running?: boolean; results?: CheckRun["results"] }): CheckRun {
    const card = this.store.get(args.id);
    if (card.kind !== "spec") throw new Error(`${card.id} is not a spec`);
    const results = args.results ?? [];
    if (!args.running && !results.length) throw new Error("Pass running: true before a run, or results after it");
    for (const r of results) if (!r.name?.trim() || typeof r.pass !== "boolean") throw new Error("Each result needs a name and pass: true or false");
    const run: CheckRun = { at: new Date().toISOString(), running: !results.length, results };
    this.store.saveChecks(card.id, run);
    const failed = results.filter((r) => !r.pass);
    const detail = run.running ? "running" : `${results.length - failed.length} of ${results.length} passed${failed.length ? `; ${failed[0].name} failed` : ""}`;
    this.store.log({ actor: this.actor, action: "checks", card: card.id, detail });
    return run;
  }

  // S-23: board-level messages, not tied to a card. The user sends a message, Claude replies.
  // S-8: attachments are saved file paths, listed after the text so Claude can read them.
  // S-30: a user message with no thread starts one; Claude's reply goes to the given thread, else
  // the latest open one.
  message(text: string, attachments: string[] = [], thread?: string): void {
    if (!text?.trim() && !attachments.length) throw new Error("Message text is required");
    const all = threads(this.store.events());
    let t: string | undefined;
    if (this.actor === "user") {
      if (thread?.trim() && !all.some((x) => x.id === thread)) throw new Error(`No thread ${thread}`);
      t = thread?.trim() || undefined;
    } else {
      t = replyTarget(all, thread)?.id;
      if (thread?.trim() && !t) throw new Error(`No thread ${thread}`);
    }
    const files = attachments.length ? ` [attached: ${attachments.join(", ")}]` : "";
    this.store.log({ actor: this.actor, action: this.actor === "user" ? "message" : "reply", card: "-", detail: `${(text ?? "").trim()}${files}`.trim(), ...(t ? { thread: t } : {}) });
  }

  // S-67: a board is blank until it has a card or the user's first message.
  blank(): boolean {
    return this.store.all().length === 0 && !this.store.events().some((e) => e.card === "-" && e.action === "message");
  }

  setFocus(args:{ discussing?: string[]; next?: string[]; note?: string; clear?: boolean }): Focus | null {
    if (args.clear) {
      this.store.saveFocus(null);
      this.store.log({ actor: this.actor, action: "focus", card: "-", detail: "cleared" });
      return null;
    }
    const discussing = (args.discussing ?? []).map((id) => this.get(id).id);
    const next = (args.next ?? []).map((id) => this.get(id).id);
    if (!discussing.length && !next.length) throw new Error("Give discussing or next card IDs, or clear: true");
    const f: Focus = { discussing, next, note: args.note?.trim() || undefined, at: new Date().toISOString() };
    this.store.saveFocus(f);
    const parts = [discussing.length ? `discussing ${discussing.join(", ")}` : "", next.length ? `next ${next.join(", ")}` : ""].filter(Boolean);
    this.store.log({ actor: this.actor, action: "focus", card: discussing[0] ?? next[0], detail: parts.join("; ") + (f.note ? `: ${f.note}` : "") });
    return f;
  }
}

// S-76: the names of the connected agents: the ones Spill runs, and those that joined this board.
export function connectedAgents(store: Store): string[] {
  const a = new Agents();
  return [...new Set([...a.list(), ...a.joinedTo(dirname(store.dir))].map((x) => x.name))];
}

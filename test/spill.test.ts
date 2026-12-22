import { beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Board } from "../src/board";
import { Designs } from "../src/designs";
import { LOG_MAX, logFile, readLog, writeLog } from "../src/log";
import { parseFlags, findTool, runTool, toolHelp, toolList } from "../src/call";
import { boardHandler } from "../src/server";
import { answer } from "../src/pipe";
import { COMPILED, selfCommand } from "../src/self";
import { Agents, agentFor, parallelLimit, projectDefault, setParallelLimit, setProjectDefault, splitCommand } from "../src/agents";
import { Runner, agentsLine, readStatus, workPrompt } from "../src/run";
import { lineDiff } from "../src/diff";
import { TOOLS } from "../src/tools";
import { Store, formatCard, parseCard } from "../src/store";
import { callTool, connectLine, connectText, setupFiles, setupNext, setupRoot } from "../src/setup";
import { inboxLine } from "../src/wake";

const REPO_SPILL = join(import.meta.dir, "..", ".spill");

// One agent call (S-70), shaped { result: { content, isError } } as the tests read it.
const run = (s: Store, name: string, args: object = {}) => {
  const r = runTool(s, name, args as Record<string, unknown>);
  return { result: { content: r.content, ...(r.ok ? {} : { isError: true }) } };
};
// S-54: tests never write to the real ~/.spill/logs.
process.env.SPILL_LOG_DIR = mkdtempSync(join(tmpdir(), "spill-logs-"));
// S-60: tests run as a plain process, never as the Claude session that may have started them.
for (const k of ["CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_HOST_SESSION_ID"]) delete process.env[k];

let dir: string;
let store: Store;
let claude: Board;
let user: Board;

beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), "spill-")), ".spill");
  cpSync(join(REPO_SPILL, "config.json"), join(dir, "config.json"), { recursive: true });
  store = new Store(dir);
  writeFileSync(
    join(store.cardsDir, "SEC-1.md"),
    "---\nid: SEC-1\nkind: section\ntitle: Core\nstatus: open\nsection: null\nlinks: []\n---\nCore.\n\n## Comments\n",
  );
  claude = new Board(store, "claude");
  user = new Board(store, "user");
});

describe("card files", () => {
  test("every card in this repo survives a parse and format round trip", () => {
    const files = readdirSync(join(REPO_SPILL, "cards")).filter((f) => f.endsWith(".md"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const text = readFileSync(join(REPO_SPILL, "cards", f), "utf8");
      expect(formatCard(parseCard(text))).toBe(text);
    }
  });

  test("titles with a colon are quoted and read back", () => {
    const s = claude.draftSpec({ title: "Inbox: what changed", body: "x" });
    expect(readFileSync(join(store.cardsDir, `${s.id}.md`), "utf8")).toContain('title: "Inbox: what changed"');
    expect(store.get(s.id).title).toBe("Inbox: what changed");
  });
});

describe("ids", () => {
  test("next free number per kind, never reused after removal", () => {
    expect(claude.draftSpec({ title: "a" }).id).toBe("S-1");
    expect(claude.draftSpec({ title: "b" }).id).toBe("S-2");
    rmSync(join(store.cardsDir, "S-2.md"));
    expect(claude.draftSpec({ title: "c" }).id).toBe("S-3");
    expect(claude.ask({ title: "q" }).id).toBe("Q-1");
  });
});

describe("status rules", () => {
  test("Claude cannot approve or reject", () => {
    const s = claude.draftSpec({ title: "a" });
    expect(() => claude.setStatus({ id: s.id, status: "approved" })).toThrow(/Only the user/);
    expect(() => claude.setStatus({ id: s.id, status: "rejected" })).toThrow(/Only the user/);
  });

  test("the user can approve, with a note as a comment; approving is Build (S-29 v2)", () => {
    const s = claude.draftSpec({ title: "a" });
    user.setStatus({ id: s.id, status: "approved", note: "ship it" });
    const c = store.get(s.id);
    expect(c.status).toBe("queued");
    expect(c.comments).toMatch(/- User \(\d{4}-\d{2}-\d{2}\): ship it/);
  });

  test("a spec with an open question cannot be approved until it is answered (S-21)", () => {
    const s = claude.draftSpec({ title: "a" });
    const q = claude.ask({ title: "which?", blocks: [s.id] });
    expect(() => user.setStatus({ id: s.id, status: "approved" })).toThrow(`${s.id} has open questions: ${q.id}. Answer them first.`);
    expect(store.get(s.id).status).toBe("draft");
    user.record({ question: q.id, title: "this one" });
    user.build({ id: s.id });
    expect(store.get(s.id).status).toBe("queued");
    user.setStatus({ id: s.id, status: "rejected", note: "no" });
    expect(store.get(s.id).status).toBe("rejected");
  });

  test("dropped questions do not block approval (S-21)", () => {
    const s = claude.draftSpec({ title: "a" });
    const q = claude.ask({ title: "which?", blocks: [s.id] });
    claude.setStatus({ id: q.id, status: "dropped" });
    user.build({ id: s.id });
    expect(store.get(s.id).status).toBe("queued");
  });

  test("statuses must fit the card kind", () => {
    const q = claude.ask({ title: "q" });
    expect(() => claude.setStatus({ id: q.id, status: "active" })).toThrow(/not a question status/);
  });

  test("spec versions count approval rounds, not edits (S-49)", () => {
    const c = claude.draftSpec({ title: "a", body: "one" });
    expect(claude.versionLabel(c)).toBe("v1");
    claude.update({ id: c.id, body: "one, edited" });
    expect(claude.versionLabel(store.get(c.id))).toBe("v1");
    user.setStatus({ id: c.id, status: "approved" });
    expect(claude.versionLabel(store.get(c.id))).toBe("v1");
    claude.update({ id: c.id, body: "two" });
    // A built spec showing new text is not "new" until it goes back for approval.
    expect(claude.versionLabel(store.get(c.id))).toBe("v2");
    claude.setStatus({ id: c.id, status: "draft" });
    claude.update({ id: c.id, body: "two, edited" });
    const v = claude.version(store.get(c.id));
    expect(v).toMatchObject({ v: 2, isNew: true });
    expect(v.prevApprovedAt).toBeTruthy();
    expect(claude.versions(store.get(c.id)).map((x) => `${x.v}.${x.edit}`)).toEqual(["1.1", "1.2", "2.1", "2.2"]);
    user.setStatus({ id: c.id, status: "approved" });
    expect(claude.versionLabel(store.get(c.id))).toBe("v2");
    claude.setStatus({ id: c.id, status: "draft" });
    claude.update({ id: c.id, body: "three" });
    expect(claude.versionLabel(store.get(c.id))).toBe("v3 new");
  });

  test("maxActiveSpecs is enforced", () => {
    const a = claude.draftSpec({ title: "a" });
    const b = claude.draftSpec({ title: "b" });
    for (const c of [a, b]) user.build({ id: c.id });
    claude.setStatus({ id: a.id, status: "active" });
    expect(() => claude.setStatus({ id: b.id, status: "active" })).toThrow(/maxActiveSpecs/);
  });

  test("unknown sections are refused", () => {
    expect(() => claude.draftSpec({ title: "a", section: "SEC-9" })).toThrow(/No section/);
    expect(claude.draftSpec({ title: "a", section: "SEC-1" }).section).toBe("SEC-1");
  });
});

describe("links and decisions", () => {
  test("ask with blocks links both cards", () => {
    const s = claude.draftSpec({ title: "a" });
    const q = claude.ask({ title: "q", blocks: [s.id] });
    expect(store.get(q.id).links).toEqual([{ type: "blocks", target: s.id }]);
    expect(store.get(s.id).links).toEqual([{ type: "blocked_by", target: q.id }]);
  });

  test("record closes the question", () => {
    const q = claude.ask({ title: "q" });
    const d = user.record({ question: q.id, title: "Use files" });
    expect(store.get(q.id).status).toBe("answered");
    expect(store.get(q.id).links).toContainEqual({ type: "answered_by", target: d.id });
    expect(store.get(d.id).links).toContainEqual({ type: "answers", target: q.id });
  });

  test("unlink moves a question from a split spec to its part", () => {
    const big = claude.draftSpec({ title: "big" });
    const part = claude.draftSpec({ title: "part", depends_on: [big.id] });
    const q = claude.ask({ title: "q", blocks: [big.id] });
    claude.unlink({ from: q.id, type: "blocks", to: big.id });
    claude.link({ from: q.id, type: "blocks", to: part.id });
    expect(store.get(q.id).links).toEqual([{ type: "blocks", target: part.id }]);
    expect(store.get(big.id).links).toEqual([]);
    expect(store.get(part.id).links).toContainEqual({ type: "blocked_by", target: q.id });
    expect(() => claude.unlink({ from: q.id, type: "blocks", to: big.id })).toThrow("no blocks link");
  });
});

describe("agent instructions (S-70)", () => {
  test("SPILL.md carries the full rules", () => {
    const text = readFileSync(join(REPO_SPILL, "SPILL.md"), "utf8");
    for (const rule of ["fetch and update spec state", "A split is a reorganization", "Specs before code", "Only the user builds", "Read what the user wrote and act on what it means", "spill_checks", "(reverted)", "Fix failing check", "spill_reply", "update_request", "spill help", "Bash(spill:*)"])
      expect(text).toContain(rule);
  });
});

describe("revert (S-5)", () => {
  test("the user reverts an active spec to discussing with a reason; the inbox reports it", () => {
    claude.draftSpec({ title: "a" });
    user.build({ id: "S-1" });
    claude.setStatus({ id: "S-1", status: "active" });
    claude.inbox();
    user.revert({ id: "S-1", reason: "wrong direction" });
    expect(store.get("S-1").status).toBe("discussing");
    expect(store.get("S-1").comments).toContain("Reverted: wrong direction");
    expect(claude.inbox().map((e) => e.detail)).toEqual(["active -> discussing (reverted): wrong direction"]);
  });

  test("Claude cannot revert, and only approved, active or done specs can be", () => {
    claude.draftSpec({ title: "a" });
    expect(() => user.revert({ id: "S-1" })).toThrow("only approved, queued, active or done");
    user.setStatus({ id: "S-1", status: "approved" });
    expect(() => claude.revert({ id: "S-1" })).toThrow("Only the user");
  });
});

describe("update requests (S-33)", () => {
  const shipped = () => {
    claude.draftSpec({ title: "a" });
    user.build({ id: "S-1" });
    claude.setStatus({ id: "S-1", status: "active" });
    claude.setStatus({ id: "S-1", status: "done" });
    claude.inbox();
  };

  test("the user asks for an update on a done spec; the inbox reports it and Claude may reopen it", () => {
    shipped();
    expect(() => claude.setStatus({ id: "S-1", status: "active" })).toThrow("open update request");
    user.requestUpdate({ id: "S-1", text: "keep the panel responsive" });
    expect(claude.inbox().map((e) => `${e.action} ${e.detail}`)).toEqual(["update_request keep the panel responsive"]);
    expect(claude.pendingUpdate(store.get("S-1"))?.texts).toEqual(["keep the panel responsive"]);
    claude.setStatus({ id: "S-1", status: "active" });
    expect(store.get("S-1").status).toBe("active");
    expect(claude.pendingUpdate(store.get("S-1"))).toBeNull();
  });

  test("more text adds to the open request; a blocking question from Claude clears it", () => {
    shipped();
    user.requestUpdate({ id: "S-1", text: "one" });
    user.requestUpdate({ id: "S-1", text: "two" });
    expect(claude.pendingUpdate(store.get("S-1"))?.texts).toEqual(["one", "two"]);
    claude.ask({ title: "Which?", body: "x\n\n- A. a\n- B. b", blocks: ["S-1"] });
    expect(claude.pendingUpdate(store.get("S-1"))).toBeNull();
  });

  test("only the user asks, only on a done spec, and only with text", () => {
    shipped();
    claude.draftSpec({ title: "b" });
    expect(() => user.requestUpdate({ id: "S-2", text: "x" })).toThrow("only a done spec");
    expect(() => claude.requestUpdate({ id: "S-1", text: "x" })).toThrow("Only the user");
    expect(() => user.requestUpdate({ id: "S-1", text: "  " })).toThrow("Say what should be updated");
  });
});

describe("branch and replace (S-35)", () => {
  const shipped = (title: string) => {
    const s = claude.draftSpec({ title });
    user.build({ id: s.id });
    claude.setStatus({ id: s.id, status: "active" });
    claude.recordFiles({ id: s.id, files: [{ path: "src/a.ts", change: "new" }, { path: "src/b.ts", change: "changed" }] });
    claude.setStatus({ id: s.id, status: "done" });
    return s.id;
  };

  test("a branched spec follows a done spec, in its section, linked both ways", () => {
    const old = shipped("old");
    store.save({ ...store.get(old), section: "SEC-1" });
    const b = claude.draftSpec({ title: "branch", follows: old });
    expect(b.section).toBe("SEC-1");
    expect(b.links).toContainEqual({ type: "follows", target: old });
    expect(store.get(old).links).toContainEqual({ type: "followed_by", target: b.id });
    const draft = claude.draftSpec({ title: "x" });
    expect(() => claude.draftSpec({ title: "y", follows: draft.id })).toThrow("only a done spec");
  });

  test("files Claude records make the spec's Files list; recording a path again updates it", () => {
    const id = shipped("a");
    claude.recordFiles({ id, files: [{ path: "src/a.ts", change: "removed" }] });
    expect(claude.files(id)).toEqual([{ path: "src/a.ts", change: "removed" }, { path: "src/b.ts", change: "changed" }]);
    expect(() => user.recordFiles({ id, files: [{ path: "x", change: "new" }] })).toThrow("Only Claude");
  });

  test("a replacement is a question naming the files; replaced only after the user picks A", () => {
    const old = shipped("old");
    const by = claude.draftSpec({ title: "new" });
    const q = claude.proposeReplace({ id: old, by: by.id, reason: "Too big." });
    expect(q.title).toBe(`Replace ${old} with ${by.id}?`);
    expect(q.body).toContain("`src/a.ts`");
    expect(q.body).toContain(`- A. Replace: remove ${old}'s code`);
    expect(store.get(by.id).links).toContainEqual({ type: "blocked_by", target: q.id });
    expect(() => claude.setStatus({ id: old, status: "replaced" })).toThrow("no confirmed replacement");
    user.answer({ id: q.id, picks: ["A"] });
    expect(store.get(by.id).status).toBe("draft");
    claude.setStatus({ id: old, status: "replaced", note: "Removed src/a.ts" });
    expect(store.get(old).status).toBe("replaced");
    expect(store.get(old).links).toContainEqual({ type: "replaced_by", target: by.id });
    expect(store.get(by.id).links).toContainEqual({ type: "replaces", target: old });
  });

  test("answer B keeps the spec", () => {
    const old = shipped("old");
    const by = claude.draftSpec({ title: "new" });
    const q = claude.proposeReplace({ id: old, by: by.id });
    user.answer({ id: q.id, picks: ["B"] });
    expect(() => claude.setStatus({ id: old, status: "replaced" })).toThrow("no confirmed replacement");
    expect(() => claude.proposeReplace({ id: by.id, by: old })).toThrow("only a done spec");
  });
});

describe("inline diff (S-34)", () => {
  const ops = (d: ReturnType<typeof lineDiff>) => d.map((l) => l.op).join(" ");
  test("inserting an item marks only it; renumbered items are unchanged", () => {
    const d = lineDiff("## R\n1. one thing\n2. two thing\n3. three thing", "## R\n1. one thing\n2. new item here\n3. two thing\n4. three thing");
    expect(ops(d)).toBe("same same add same same");
    expect(d[3].text).toBe("3. two thing");
  });
  test("one word changed shows the line once with word marks", () => {
    const d = lineDiff("1. The section shows a preview of each artboard", "2. The section shows a row of each artboard");
    expect(ops(d)).toBe("mod");
    expect(d[0].segs).toEqual([
      { op: "same", text: "2. The section shows a " },
      { op: "del", text: "preview" },
      { op: "add", text: "row" },
      { op: "same", text: " of each artboard" },
    ]);
  });
  test("a line rewritten completely is a del and an add", () => {
    expect(ops(lineDiff("alpha beta gamma delta", "something else entirely here"))).toBe("del add");
  });
});

describe("deleting a card (S-53)", () => {
  test("a delete is a question; A removes the card, its links and its blocking-only questions", () => {
    const keep = claude.draftSpec({ title: "keep" });
    const s = claude.draftSpec({ title: "dup", follows: undefined });
    claude.link({ from: s.id, type: "depends_on", to: keep.id });
    const only = claude.ask({ title: "only blocks dup", blocks: [s.id] });
    const shared = claude.ask({ title: "blocks both", blocks: [s.id, keep.id] });
    claude.setFocus({ discussing: [s.id, keep.id] });
    expect(() => claude.proposeDelete({ id: s.id, reason: " " })).toThrow("Say why");
    const q = claude.proposeDelete({ id: s.id, reason: "Duplicate of S-1." });
    expect(q.title).toBe(`Delete ${s.id}?`);
    expect(q.body).toContain("Duplicate of S-1.");
    expect(q.body).toContain("- A. Delete it");
    expect(q.links).toContainEqual({ type: "deletes", target: s.id });
    expect(() => claude.proposeDelete({ id: s.id, reason: "again" })).toThrow(`${q.id} already asks`);
    expect(store.has(s.id)).toBe(true);
    user.answer({ id: q.id, picks: ["A"] });
    expect(store.has(s.id)).toBe(false);
    expect(store.has(only.id)).toBe(false);
    expect(store.has(shared.id)).toBe(true);
    expect(store.get(shared.id).links).toEqual([{ type: "blocks", target: keep.id }]);
    expect(store.get(keep.id).links.some((l) => l.target === s.id)).toBe(false);
    expect(store.get(q.id).status).toBe("answered");
    expect(store.get(q.id).links).toContainEqual({ type: "deletes", target: s.id });
    expect(store.focus()?.discussing).toEqual([keep.id]);
    const ev = claude.inbox().find((e) => e.action === "delete");
    expect(ev?.detail).toBe(`deleted ${s.id}: Duplicate of S-1. (with ${only.id})`);
    expect(claude.draftSpec({ title: "next" }).id).toBe("S-3");
  });

  test("B keeps the card; done, active and queued specs cannot be proposed", () => {
    const s = claude.draftSpec({ title: "a" });
    const q = claude.proposeDelete({ id: s.id, reason: "Not needed." });
    user.answer({ id: q.id, picks: ["B"] });
    expect(store.get(s.id).status).toBe("draft");
    user.build({ id: s.id });
    expect(() => claude.proposeDelete({ id: s.id, reason: "x" })).toThrow("is queued");
    claude.setStatus({ id: s.id, status: "active" });
    expect(() => claude.proposeDelete({ id: s.id, reason: "x" })).toThrow("is active");
    claude.setStatus({ id: s.id, status: "done" });
    expect(() => claude.proposeDelete({ id: s.id, reason: "x" })).toThrow("spill_propose_replace");
  });

  test("a spec queued after the question is deleted on A; one being built reopens the question (v2 req 10)", () => {
    const s = claude.draftSpec({ title: "a" });
    const q = claude.proposeDelete({ id: s.id, reason: "Not needed." });
    user.build({ id: s.id });
    user.answer({ id: q.id, picks: ["A"] });
    expect(store.has(s.id)).toBe(false);
    expect(store.get(q.id).status).toBe("answered");

    const t = claude.draftSpec({ title: "b" });
    const q2 = claude.proposeDelete({ id: t.id, reason: "Also not needed." });
    user.build({ id: t.id });
    claude.setStatus({ id: t.id, status: "active" });
    user.answer({ id: q2.id, picks: ["A"] });
    expect(store.has(t.id)).toBe(true);
    const back = store.get(q2.id);
    expect(back.status).toBe("open");
    expect(back.links.some((l) => l.type === "answered_by")).toBe(false);
    expect(back.comments).toContain("Not deleted");
    expect(store.events().at(-1)).toMatchObject({ card: q2.id, action: "comment", detail: expect.stringContaining("is active") });
  });

  test("deleting a spec removes its designs and versions, and the board still loads (v2 req 8)", async () => {
    const s = claude.draftSpec({ title: "Docks", body: "## Purpose\nx" });
    claude.update({ id: s.id, body: "## Purpose\ny" });
    new Designs(store).createArtboard({ spec: s.id, title: "One", styles: { width: "400px", height: "300px" } });
    expect(existsSync(join(store.dir, "designs", s.id))).toBe(true);
    const detail = claude.deleteDraft({ id: s.id, reason: "Drafted twice." });
    expect(detail).toContain("designs removed");
    for (const p of [join(store.dir, "designs", s.id), join(store.dir, "versions", `${s.id}.jsonl`), join(store.dir, "versions", "designs", `${s.id}.jsonl`)]) expect(existsSync(p)).toBe(false);
    const r = await boardHandler(store, () => {}).handle(new Request("http://x/api/board"));
    expect(r.status).toBe(200);
  });

  test("a design folder with no card does not fail the board (v2 req 9)", async () => {
    const s = claude.draftSpec({ title: "Kept" });
    new Designs(store).createArtboard({ spec: s.id, title: "One", styles: { width: "400px", height: "300px" } });
    mkdirSync(join(store.dir, "designs", "S-999"), { recursive: true });
    writeFileSync(join(store.dir, "designs", "S-999", "index.json"), JSON.stringify({ next: 2, artboards: [{ id: "ab-1", title: "x", variant: "", width: "10px", height: "10px", created: "" }] }));
    const r = await boardHandler(store, () => {}).handle(new Request("http://x/api/board"));
    expect(r.status).toBe(200);
    expect(new Designs(store).list().map((x) => x.spec)).toEqual([s.id]);
  });

  test("spill_delete removes drafts at once and refuses anything with the user's say behind it (v3 req 12)", () => {
    const s = claude.draftSpec({ title: "Draft with history", body: "## Purpose\nx" });
    claude.update({ id: s.id, body: "## Purpose\ny" });
    const q = claude.ask({ title: "Which?", body: "- A. One\n- B. Two", blocks: [s.id] });
    const d = user.answer({ id: q.id, picks: ["A"] });
    claude.link({ from: s.id, type: "depends_on", to: (d as any)?.id ?? store.get(q.id).links.find((l) => l.type === "answered_by")!.target });
    claude.setStatus({ id: s.id, status: "discussing" });
    const open = claude.ask({ title: "Stray question" });
    expect(claude.deleteDraft({ id: s.id, reason: "Belongs on another spec." })).toContain(`deleted ${s.id}`);
    expect(store.has(s.id)).toBe(false);
    claude.deleteDraft({ id: open.id, reason: "Not needed." });
    expect(store.has(open.id)).toBe(false);
    // Decisions stay, without links to the deleted spec.
    const dec = store.all().find((c) => c.kind === "decision")!;
    expect(dec.links.some((l) => l.target === s.id)).toBe(false);

    const a = claude.draftSpec({ title: "Approved" });
    a.status = "approved";
    store.save(a);
    expect(() => claude.deleteDraft({ id: a.id, reason: "x" })).toThrow("spill_propose_delete");
    user.build({ id: a.id });
    expect(() => claude.deleteDraft({ id: a.id, reason: "x" })).toThrow("is queued");
    claude.setStatus({ id: a.id, status: "active" });
    expect(() => claude.deleteDraft({ id: a.id, reason: "x" })).toThrow("is active");
    claude.setStatus({ id: a.id, status: "done" });
    expect(() => claude.deleteDraft({ id: a.id, reason: "x" })).toThrow("spill_propose_replace");
    expect(() => claude.deleteDraft({ id: dec.id, reason: "x" })).toThrow();
  });
});

describe("spec versions (S-34)", () => {
  const call = (name: string, args: object = {}) =>
    run(store, name, args) as any;
  test("each text change keeps a version; the approved one is marked; spill_get lists the changes", () => {
    claude.draftSpec({ title: "a", body: "## Requirements\n1. one\n2. two" });
    user.setStatus({ id: "S-1", status: "approved" });
    claude.update({ id: "S-1", body: "## Requirements\n1. one\n2. two, faster\n3. three" });
    claude.update({ id: "S-1", title: "a2" });
    claude.update({ id: "S-1", body: "## Requirements\n1. one\n2. two, faster\n3. three\n4. four" });
    const vs = claude.versions(store.get("S-1"));
    expect(vs).toHaveLength(3);
    expect(vs.map((v) => v.approved)).toEqual([true, false, false]);
    expect(vs.map((v) => v.actor)).toEqual(["claude", "claude", "claude"]);
    const text = call("spill_get", { id: "S-1" }).result.content[0].text;
    expect(text).toContain("## Changes since the approved version");
    expect(text).toContain("+2 -0 ~1 lines");
    expect(text).toContain("~ 2. two, faster");
    expect(text).toContain("+ 3. three");
    expect(text).toContain("+ 4. four");
  });

  test("a spec never edited has no versions and no changes", () => {
    claude.draftSpec({ title: "a", body: "x" });
    expect(claude.versions(store.get("S-1"))).toEqual([]);
    expect(call("spill_get", { id: "S-1" }).result.content[0].text).not.toContain("Changes since");
  });
});

describe("redirects (S-26)", () => {
  test("free text on a question with options redirects: no decision, still open, inbox line", () => {
    const q = claude.ask({ title: "Color", body: "x\n\n- A. red\n- B. blue" });
    claude.inbox();
    const r = user.answer({ id: q.id, text: "neither, try warmer" });
    expect(r.id).toBe(q.id);
    expect(store.get(q.id).status).toBe("open");
    expect(store.all().filter((c) => c.kind === "decision")).toHaveLength(0);
    expect(store.get(q.id).comments).toContain("Redirect: neither, try warmer");
    expect(claude.inbox().map((e) => `${e.action} ${e.detail}`)).toEqual(["redirect neither, try warmer"]);
  });

  test("a free answer on a question without options still records a decision", () => {
    const q = claude.ask({ title: "Name?" });
    expect(user.answer({ id: q.id, text: "Spill" }).kind).toBe("decision");
    expect(store.get(q.id).status).toBe("answered");
  });
});

describe("answers (S-24)", () => {
  const body = "Pick.\n\n- A. red\n- B. green\n- C. blue";

  test("multi select records every pick in one decision, with Other", () => {
    const q = claude.ask({ title: "Colors", body, multi: true });
    expect(store.get(q.id).select).toBe("multi");
    const d = user.answer({ id: q.id, picks: ["A", "C"], text: "teal" });
    expect(d.title).toBe("A, C. red; blue; Other: teal");
    expect(store.get(q.id).status).toBe("answered");
  });

  test("single select takes one pick; unknown letters and empty answers are refused", () => {
    const q = claude.ask({ title: "Color", body });
    expect(store.get(q.id).select).toBeUndefined();
    expect(() => user.answer({ id: q.id, picks: ["A", "B"] })).toThrow("takes one answer");
    expect(() => user.answer({ id: q.id, picks: ["Z"] })).toThrow("no option Z");
    expect(() => user.answer({ id: q.id })).toThrow("An answer is required");
    expect(user.answer({ id: q.id, picks: ["B"] }).title).toBe("B. green");
  });
});

describe("inbox", () => {
  test("returns only user events since the last call", () => {
    const s = claude.draftSpec({ title: "a" });
    user.setStatus({ id: s.id, status: "approved" });
    user.comment({ id: s.id, text: "nice" });
    const first = claude.inbox();
    expect(first.map((e) => e.action)).toEqual(["status", "comment"]);
    expect(first[0].detail).toBe("draft -> queued");
    expect(claude.inbox()).toEqual([]);
    claude.comment({ id: s.id, text: "thanks" });
    expect(claude.inbox()).toEqual([]);
  });
});

describe("agent tools", () => {
  const call = (name: string, args: object = {}) =>
    run(store, name, args) as any;

  test("spill help lists the 37 tools in order", () => {
    expect(toolList().split("\n").map((l) => l.split(" ")[0])).toEqual([
      "spill_board", "spill_get", "spill_ask", "spill_section",
      "spill_draft_spec", "spill_update",
      "spill_set_status", "spill_comment", "spill_link", "spill_unlink", "spill_record", "spill_files", "spill_propose_replace", "spill_propose_delete", "spill_delete", "spill_rejections", "spill_agents", "spill_assign", "spill_task", "spill_task_done", "spill_focus", "spill_checks", "spill_progress", "spill_reply", "spill_inbox",
      "spill_design_list", "spill_design_create_artboard", "spill_design_write_html", "spill_design_read", "spill_design_update_styles", "spill_design_duplicate", "spill_design_delete", "spill_design_screenshot", "spill_design_feedback", "spill_design_reply",
      "spill_batch", "spill_logs",
    ]);
  });

  test("progress steps: only while active, done by number, cleared on each new build (S-48)", () => {
    const c = claude.draftSpec({ title: "a", body: "## Requirements\n1. one\n2. two" });
    const text = (r: any) => r.result.content[0].text as string;
    expect(call("spill_progress", { id: c.id, steps: [{ text: "x" }] }).result.isError).toBe(true);
    user.build({ id: c.id });
    expect(text(call("spill_set_status", { id: c.id, status: "active" }))).toContain("Next: record this build's progress steps with spill_progress");
    expect(call("spill_progress", { id: c.id, done: [1] }).result.isError).toBe(true);
    const before = store.events().length;
    const steps = Array.from({ length: 40 }, (_, i) => ({ text: `Step ${i + 1}`, done: i < 10 }));
    expect(text(call("spill_progress", { id: c.id, steps }))).toBe(`${c.id}: 10 of 40 steps (25%). Next: step 11, Step 11. Report it with done: [11] as soon as it is finished.`);
    expect(text(call("spill_progress", { id: c.id, done: [11] }))).toStartWith(`${c.id}: 11 of 40 steps (28%). Next: step 12`);
    // S-56: logged for Activity: the planned list, then the step finished.
    expect(store.events().slice(before).map((e) => [e.action, e.detail])).toEqual([["steps_planned", "10 of 40"], ["steps_done", "11 of 40\n11. Step 11"]]);
    expect(store.todos()[c.id].items.filter((x) => x.done).length).toBe(11);
    expect(call("spill_progress", { id: c.id, done: [41] }).result.isError).toBe(true);
    expect(call("spill_progress", { id: c.id, steps: [{ text: "" }] }).result.isError).toBe(true);
    // A short list is asked to be broken down; the old name still works and fills the same bar.
    expect(text(call("spill_todos", { id: c.id, items: [{ text: "Store", done: true }, { text: "Tool" }, { text: "UI" }, { text: "Tests" }] }))).toContain("Only 4 steps: break the build into smaller steps");
    expect(store.todos()[c.id].items.length).toBe(4);
    claude.comment({ id: c.id, text: "Req 1 done" });
    claude.setStatus({ id: c.id, status: "done" });
    // An update build starts the steps again; met requirements are in the comments and stay.
    store.saveTodos(c.id, { at: "x", items: [{ text: "old", done: true }] });
    user.setStatus({ id: c.id, status: "discussing" });
    user.build({ id: c.id });
    claude.setStatus({ id: c.id, status: "active" });
    expect(store.todos()[c.id]).toBeUndefined();
    expect(store.get(c.id).comments).toContain("Req 1 done");
  });

  test("a comment with no step reported since the last one reminds Claude to report progress (S-48 v2)", () => {
    const c = claude.draftSpec({ title: "a" });
    user.build({ id: c.id });
    claude.setStatus({ id: c.id, status: "active" });
    const say = (t: string) => call("spill_comment", { id: c.id, text: t }).result.content[0].text as string;
    expect(say("Started")).toContain("you have reported no step on");
    call("spill_progress", { id: c.id, steps: Array.from({ length: 30 }, (_, i) => ({ text: `s${i}` })) });
    expect(say("Found the cause")).not.toContain("reported no step");
    expect(say("Req 1 done")).toContain("reported no step");
    call("spill_progress", { id: c.id, done: [1, 2] });
    expect(say("More")).not.toContain("reported no step");
    // Not on cards that are not being built.
    claude.draftSpec({ title: "b" });
    expect(call("spill_comment", { id: "S-2", text: "x" }).result.content[0].text).not.toContain("reported no step");
    expect(toolList()).not.toContain("spill_todos");
  });

  test("spill_batch runs every call in order, as one by one would (S-56)", () => {
    const text = (r: any) => r.result.content[0].text as string;
    const a = claude.draftSpec({ title: "a", body: "## Requirements\n1. one" });
    const b = claude.draftSpec({ title: "b", body: "## Requirements\n1. one" });
    user.build({ id: a.id });
    user.build({ id: b.id });
    const steps = Array.from({ length: 30 }, (_, i) => ({ text: `s${i + 1}` }));
    // One by one on b, as a batch on a: the same board state either way.
    call("spill_set_status", { id: b.id, status: "active" });
    call("spill_progress", { id: b.id, steps });
    const solo = text(call("spill_focus", { discussing: [b.id] }));
    claude.setStatus({ id: b.id, status: "discussing" });
    const r = call("spill_batch", { calls: [{ tool: "spill_get", args: { id: a.id } }, { tool: "spill_set_status", args: { id: a.id, status: "active" } }, { tool: "spill_progress", args: { id: a.id, steps } }, { tool: "spill_focus", args: { discussing: [a.id] } }] });
    expect(r.result.isError).toBeUndefined();
    const out = text(r).split("\n");
    expect(out[0]).toStartWith(`1. spill_get: ${a.id} v1 (spec, queued) a`);
    expect(text(r)).toContain(`2. spill_set_status: Moved ${a.id}`);
    // The hints each tool gives still reach Claude.
    expect(text(r)).toContain("Next: record this build's progress steps");
    expect(text(r)).toContain(`3. spill_progress: ${a.id}: 0 of 30 steps (0%).`);
    expect(text(r)).toContain(`4. spill_focus: ${solo.replace(b.id, a.id)}`);
    expect(store.get(a.id).status).toBe("active");
    expect(store.todos()[a.id].items.length).toBe(30);
    expect(store.focus()!.discussing).toEqual([a.id]);
    // Logged as the calls would be on their own.
    expect(store.events().filter((e) => e.card === a.id).map((e) => e.action).slice(-3)).toEqual(["status", "steps_planned", "focus"]);
  });

  test("spill_batch checks every call first and runs nothing if one is wrong (S-56)", () => {
    const c = claude.draftSpec({ title: "a" });
    const before = store.events().length;
    const r = call("spill_batch", { calls: [{ tool: "spill_comment", args: { id: c.id, text: "hi" } }, { tool: "spill_comentt", args: {} }, { tool: "spill_link", args: { from: c.id } }, { tool: "spill_batch", args: { calls: [] } }, { tool: "spill_design_screenshot", args: { spec: c.id, node: "ab-1" } }] });
    expect(r.result.isError).toBe(true);
    const t = r.result.content[0].text as string;
    expect(t).toStartWith("Nothing ran");
    expect(t).toContain("2. spill_comentt: no such tool");
    expect(t).toContain("3. spill_link: missing type, to");
    expect(t).toContain("4. spill_batch: cannot run in a batch");
    expect(t).toContain("5. spill_design_screenshot: cannot run in a batch");
    expect(store.events().length).toBe(before);
    expect(store.get(c.id).comments).toBe("");
    expect(call("spill_batch", { calls: [] }).result.isError).toBe(true);
    expect(call("spill_batch", { calls: Array.from({ length: 51 }, () => ({ tool: "spill_board" })) }).result.isError).toBe(true);
  });

  test("spill_batch stops at the first failing call, keeps what ran, and logs the failure (S-56)", () => {
    const c = claude.draftSpec({ title: "a" });
    const r = call("spill_batch", { calls: [{ tool: "spill_comment", args: { id: c.id, text: "one" } }, { tool: "spill_comment", args: { id: c.id, text: "two" } }, { tool: "spill_set_status", args: { id: c.id, status: "active" } }, { tool: "spill_comment", args: { id: c.id, text: "four" } }, { tool: "spill_board" }] });
    expect(r.result.isError).toBe(true);
    const t = r.result.content[0].text as string;
    expect(t).toContain(`1. spill_comment: Commented on ${c.id}`);
    expect(t).toContain(`2. spill_comment: Commented on ${c.id}`);
    expect(t).toMatch(/3\. spill_set_status failed: .*queued/);
    expect(t).toContain("Not run: 4. spill_comment, 5. spill_board");
    expect(store.get(c.id).comments).toContain("one");
    expect(store.get(c.id).comments).toContain("two");
    expect(store.get(c.id).comments).not.toContain("four");
    const [e] = readLog(store);
    expect(e).toMatchObject({ source: "agent", what: "spill_set_status", card: c.id });
    expect(e.message).toContain("in spill_batch, call 3");
  });

  test("progress steps are logged for Activity and stay out of the inbox (S-56)", () => {
    const c = claude.draftSpec({ title: "a" });
    user.build({ id: c.id });
    claude.inbox();
    claude.setStatus({ id: c.id, status: "active" });
    const before = store.events().length;
    call("spill_progress", { id: c.id, steps: Array.from({ length: 30 }, (_, i) => ({ text: `s${i + 1}` })) });
    call("spill_progress", { id: c.id, done: [3, 1, 2] });
    call("spill_progress", { id: c.id, done: [2] });
    const steps = Array.from({ length: 31 }, (_, i) => ({ text: `s${i + 1}`, done: i < 4 }));
    call("spill_progress", { id: c.id, steps });
    const evs = store.events().slice(before);
    expect(evs.map((e) => [e.action, e.detail])).toEqual([
      ["steps_planned", "0 of 30"],
      ["steps_done", "3 of 30\n1. s1\n2. s2\n3. s3"],
      ["steps_updated", "4 of 31"],
      ["steps_done", "4 of 31\n4. s4"],
    ]);
    expect(evs.every((e) => e.actor === "claude")).toBe(true);
    expect(claude.inbox()).toEqual([]);
  });

  test("check results are stored per spec and logged (S-13)", () => {
    call("spill_draft_spec", { title: "a", checked: "none related" });
    expect(call("spill_checks", { id: "S-1", running: true }).result.content[0].text).toBe("Checks running on S-1");
    expect(store.checks()["S-1"].running).toBe(true);
    const r = call("spill_checks", { id: "S-1", results: [{ name: "focus is stored", pass: true }, { name: "weights_sum.py", pass: false, detail: "sum 0.98" }] });
    expect(r.result.content[0].text).toBe("S-1: 1 of 2 checks pass; failing: weights_sum.py");
    expect(store.checks()["S-1"]).toMatchObject({ running: false, results: [{ pass: true }, { name: "weights_sum.py", pass: false }] });
    expect(store.events().at(-1)!.detail).toBe("1 of 2 passed; weights_sum.py failed");
    expect(call("spill_checks", { id: "S-1" }).result.isError).toBe(true);
    expect(call("spill_checks", { id: "SEC-1", running: true }).result.isError).toBe(true);
  });

  test("board-level messages reach the inbox and Claude replies (S-23)", () => {
    user.message("What is left before v1?");
    expect(call("spill_inbox").result.content[0].text).toMatch(/user\s+message\s+-\s+What is left before v1\?/);
    expect(call("spill_reply", { text: "Q-5, then S-13." }).result.content[0].text).toBe("Replied");
    const last = store.events().at(-1)!;
    expect([last.actor, last.action, last.card, last.detail]).toEqual(["claude", "reply", "-", "Q-5, then S-13."]);
    expect(() => user.message("  ")).toThrow(/required/);
  });

  test("messages carry attachments and a received/working state (S-8)", () => {
    expect(store.messageState()).toBeNull();
    const path = store.saveAttachment("../shot one.png", new Uint8Array([1, 2, 3]));
    expect(path.startsWith(join(dir, "attachments"))).toBe(true);
    expect(path.endsWith("-shot_one.png")).toBe(true);
    expect([...readFileSync(path)]).toEqual([1, 2, 3]);
    const again = store.saveAttachment("shot one.png", new Uint8Array([4]));
    expect(again).not.toBe(path);
    expect([...readFileSync(path)]).toEqual([1, 2, 3]);
    user.message("Search feels slow", [path]);
    expect(store.messageState()).toBe("received");
    expect(call("spill_inbox").result.content[0].text).toContain(`Search feels slow [attached: ${path}]`);
    expect(store.messageState()).toBe("working");
    call("spill_focus", { discussing: ["SEC-1"] });
    expect(store.messageState()).toBe("working");
    call("spill_reply", { text: "Looking." });
    expect(store.messageState()).toBeNull();
    user.message("", [path]);
    expect(store.messageState()).toBe("received");
    call("spill_inbox");
    claude.ask({ title: "Which page?" });
    expect(store.messageState()).toBeNull();
  });

  test("tool errors come back as isError results", () => {
    call("spill_draft_spec", { title: "a", checked: "none related" });
    const r = call("spill_set_status", { id: "S-1", status: "approved" });
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toMatch(/press Build on S-1/);
  });

  test("tools act as Claude", () => {
    call("spill_draft_spec", { title: "a", checked: "none related" });
    call("spill_link", { from: "S-1", type: "depends_on", to: "SEC-1" });
    expect(store.get("S-1").links).toEqual([{ type: "depends_on", target: "SEC-1" }]);
    expect(store.events().every((e) => e.actor === "claude")).toBe(true);
  });
});

describe("spotlight", () => {
  const call = (name: string, args: object = {}) =>
    run(store, name, args) as any;

  test("focus is stored, logged, and shown on the board", () => {
    claude.draftSpec({ title: "a" });
    claude.draftSpec({ title: "b" });
    const r = call("spill_focus", { discussing: ["S-1"], next: ["S-2", "SEC-1"], note: "header lines" });
    expect(r.result.content[0].text).toBe("Spotlight: discussing S-1; next S-2, SEC-1 (header lines)");
    expect(store.focus()).toMatchObject({ discussing: ["S-1"], next: ["S-2", "SEC-1"], note: "header lines" });
    expect(store.events().at(-1)).toMatchObject({ actor: "claude", action: "focus", card: "S-1" });
    expect(call("spill_board").result.content[0].text.split("\n")[0]).toBe("Spotlight: discussing S-1; next S-2, SEC-1 (header lines)");
  });

  test("unknown IDs are refused and change nothing", () => {
    claude.draftSpec({ title: "a" });
    claude.setFocus({ discussing: ["S-1"] });
    const r = call("spill_focus", { discussing: ["S-9"] });
    expect(r.result.isError).toBe(true);
    expect(store.focus()!.discussing).toEqual(["S-1"]);
  });

  test("clear removes the spotlight", () => {
    claude.draftSpec({ title: "a" });
    claude.setFocus({ next: ["S-1"] });
    expect(call("spill_focus", { clear: true }).result.content[0].text).toBe("Spotlight cleared");
    expect(store.focus()).toBeNull();
    expect(call("spill_board").result.content[0].text.split("\n")[0]).toBe("Spotlight: none");
  });
});

describe("rejection queue", () => {
  const call = (name: string, args: object = {}) =>
    run(store, name, args) as any;
  const text = (name: string, args: object = {}) => call(name, args).result.content[0].text as string;

  test("a rejection waits with its reason and heads the board and inbox", () => {
    claude.draftSpec({ title: "a" });
    user.setStatus({ id: "S-1", status: "rejected", note: "too broad" });
    expect(text("spill_rejections")).toMatch(/^S-1 a\n  rejected .*: too broad$/);
    expect(text("spill_board").split("\n")[0]).toBe("Rejections waiting: S-1 (see spill_rejections)");
    expect(text("spill_inbox").split("\n\n")[1]).toBe("Rejections waiting: S-1 (see spill_rejections)");
  });

  test("moving the card to discussing empties the queue; re-rejecting brings it back", () => {
    claude.draftSpec({ title: "a" });
    user.setStatus({ id: "S-1", status: "rejected", note: "first" });
    claude.setStatus({ id: "S-1", status: "discussing" });
    expect(text("spill_rejections")).toBe("No rejections waiting.");
    user.setStatus({ id: "S-1", status: "rejected", note: "second" });
    expect(text("spill_rejections")).toMatch(/: second$/);
  });

  test("resolve keeps the card rejected, comments, and empties the queue", () => {
    claude.draftSpec({ title: "a" });
    user.setStatus({ id: "S-1", status: "rejected", note: "no" });
    expect(text("spill_rejections", { resolve: "S-1", note: "dropping it" })).toBe("Resolved S-1; it stays rejected");
    expect(store.get("S-1").status).toBe("rejected");
    expect(store.get("S-1").comments).toContain("dropping it");
    expect(text("spill_rejections")).toBe("No rejections waiting.");
    expect(call("spill_rejections", { resolve: "S-1", note: "again" }).result.isError).toBe(true);
  });
});

describe("one Build button (S-29 v2)", () => {
  const reqs = "## Requirements\n1. one\n2. two\n";
  const status = (id: string) => store.get(id).status;
  const autoLine = () => store.events().filter((e) => e.actor === "auto").map((e) => `${e.card} ${e.detail}`);

  test("Build queues a draft spec in one press; only queued specs can be started; reject still works", () => {
    claude.draftSpec({ title: "a" });
    expect(() => claude.setStatus({ id: "S-1", status: "active" })).toThrow(/queued with Build/);
    expect(() => claude.build({ id: "S-1" })).toThrow(/Only the user/);
    expect(() => claude.setStatus({ id: "S-1", status: "queued" })).toThrow(/Only the user/);
    claude.inbox();
    user.build({ id: "S-1" });
    expect(claude.inbox().map((e) => e.detail)).toEqual(["draft -> queued"]);
    expect(() => user.build({ id: "S-1" })).toThrow(/Build works on a draft or discussing spec/);
    claude.setStatus({ id: "S-1", status: "active" });
    claude.draftSpec({ title: "b" });
    user.build({ id: "S-2" });
    user.setStatus({ id: "S-2", status: "rejected", note: "not now" });
    expect(status("S-2")).toBe("rejected");
    // A card left approved by v1 is still built with one press.
    claude.draftSpec({ title: "c" });
    const c = store.get("S-3");
    c.status = "approved";
    store.save(c);
    user.build({ id: "S-3" });
    expect(status("S-3")).toBe("queued");
  });

  test("the last blocking question answered marks the spec ready; it approves nothing", () => {
    claude.draftSpec({ title: "a" });
    claude.ask({ title: "q1", body: "x\n\n- A. yes\n- B. no", blocks: ["S-1"] });
    claude.ask({ title: "q2", body: "x\n\n- A. yes\n- B. no", blocks: ["S-1"] });
    user.answer({ id: "Q-1", picks: ["A"] });
    expect(status("S-1")).toBe("draft");
    claude.inbox();
    user.answer({ id: "Q-2", picks: ["B"] });
    expect(status("S-1")).toBe("draft");
    expect(autoLine()).toEqual(["S-1 Ready to build: all questions answered"]);
    expect(store.get("S-1").comments).toMatch(/- Auto \(\d{4}-\d{2}-\d{2}\): Ready: all questions answered/);
    expect(claude.inbox().some((e) => e.actor === "auto")).toBe(true);
  });

  test("every child spec done finishes the parent overview", () => {
    claude.draftSpec({ title: "parent" });
    for (const t of ["c1", "c2"]) {
      claude.draftSpec({ title: t, depends_on: ["S-1"] });
    }
    for (const id of ["S-2", "S-3"]) user.build({ id });
    claude.setStatus({ id: "S-2", status: "active" });
    claude.setStatus({ id: "S-2", status: "done" });
    expect(status("S-1")).toBe("draft");
    claude.setStatus({ id: "S-3", status: "active" });
    claude.setStatus({ id: "S-3", status: "done" });
    expect(status("S-1")).toBe("done");
    expect(autoLine()).toEqual(["S-1 draft -> done (auto: all child specs done)"]);
  });

  test("Reqs 1-n done covering every requirement changes no status", () => {
    claude.draftSpec({ title: "a", body: reqs });
    claude.comment({ id: "S-1", text: "Reqs 1-2 done" });
    expect(status("S-1")).toBe("draft");
    expect(autoLine()).toEqual([]);
  });

  test("a design question offers the design or its variants; a pick marks it chosen and enables Build (S-46)", () => {
    const call = (name: string, args: object) => run(store, name, args) as any;
    claude.draftSpec({ title: "a" });
    expect(() => claude.ask({ title: "d", design: true })).toThrow(/must block/);
    expect(() => claude.ask({ title: "d", blocks: ["S-1"], design: true })).toThrow(/no designs yet/);
    call("spill_design_create_artboard", { spec: "S-1", title: "Home", styles: { width: 400, height: 300 } });
    const q = claude.ask({ title: "Design for S-1", body: "Look it over.\n- A. Yes\n- B. No", blocks: ["S-1"], design: true });
    expect(q.design).toBe(true);
    expect(q.body.trim()).toBe("Look it over.\n\n- A. Approve this design\n- B. Needs changes");
    expect(parseCard(formatCard(q)).design).toBe(true);
    user.answer({ id: q.id, text: "make it blue" });
    expect(status(q.id)).toBe("open");
    expect(() => user.build({ id: "S-1" })).toThrow(/open questions/);
    user.answer({ id: q.id, picks: ["A"] });
    expect(status("S-1")).toBe("draft");
    expect(autoLine()).toEqual(["S-1 Ready to build: design approved"]);
    expect(new Designs(store).list("S-1")[0].artboards[0].status).toBe("chosen");

    claude.draftSpec({ title: "b" });
    call("spill_design_create_artboard", { spec: "S-2", title: "Calm", variant: "A", styles: { width: 400, height: 300 } });
    call("spill_design_create_artboard", { spec: "S-2", title: "Bold", variant: "B", styles: { width: 400, height: 300 } });
    const q2 = claude.ask({ title: "Design for S-2", blocks: ["S-2"], design: true });
    expect(q2.body.trim()).toBe("- A. Variant A: Calm\n- B. Variant B: Bold\n- C. Needs changes");
    user.answer({ id: q2.id, picks: ["C"] });
    expect(status("S-2")).toBe("draft");
    const q3 = claude.ask({ title: "Design for S-2, again", blocks: ["S-2"], design: true });
    user.answer({ id: q3.id, picks: ["B"] });
    expect(status("S-2")).toBe("draft");
    expect(new Designs(store).list("S-2")[0].artboards.map((x) => [x.variant, x.status])).toEqual([["A", "waiting"], ["B", "chosen"]]);
    expect(call("spill_design_feedback", { spec: "S-2" }).result.content[0].text).toContain("Variant B: chosen");
  });

  test("a rewritten or reopened design question keeps its options, rebuilt from the designs (S-46 req 6)", () => {
    const call = (name: string, args: object) => run(store, name, args) as any;
    claude.draftSpec({ title: "a" });
    call("spill_design_create_artboard", { spec: "S-1", title: "Calm", variant: "A", styles: { width: 400, height: 300 } });
    call("spill_design_create_artboard", { spec: "S-1", title: "Bold", variant: "B", styles: { width: 400, height: 300 } });
    const q = claude.ask({ title: "Design for S-1", blocks: ["S-1"], design: true });
    claude.update({ id: q.id, body: "Redrawn to match the notes." });
    expect(store.get(q.id).body.trim()).toBe("Redrawn to match the notes.\n\n- A. Variant A: Calm\n- B. Variant B: Bold\n- C. Needs changes");
    user.answer({ id: q.id, picks: ["C"] });
    call("spill_design_create_artboard", { spec: "S-1", title: "Warm", variant: "C", styles: { width: 400, height: 300 } });
    claude.setStatus({ id: q.id, status: "open" });
    expect(store.get(q.id).body).toContain("- C. Variant C: Warm\n- D. Needs changes");
    user.answer({ id: q.id, picks: ["C"] });
    expect(new Designs(store).list("S-1")[0].artboards.find((x) => x.variant === "C")?.status).toBe("chosen");
  });

  test("a design question answered in the user's own words leaves Build to the user (S-46 req 8)", () => {
    const call = (name: string, args: object) => run(store, name, args) as any;
    claude.draftSpec({ title: "a" });
    call("spill_design_create_artboard", { spec: "S-1", title: "Calm", variant: "A", styles: { width: 400, height: 300 } });
    call("spill_design_create_artboard", { spec: "S-1", title: "Bold", variant: "B", styles: { width: 400, height: 300 } });
    const q = claude.ask({ title: "Design for S-1", blocks: ["S-1"], design: true });
    user.answer({ id: q.id, text: "Ok, B with a darker sky" });
    const out = call("spill_record", { title: "B with a darker sky", question: q.id }).result.content[0].text;
    expect(out).toContain("S-1's Build button is enabled for the user");
    expect(status(q.id)).toBe("answered");
    expect(status("S-1")).toBe("draft");
    user.build({ id: "S-1" });
    expect(status("S-1")).toBe("queued");
  });
});

test("changing an approved spec's text says it needs approval again", () => {
  const call = (name: string, args: object) => (run(store, name, args) as any).result.content[0].text as string;
  claude.draftSpec({ title: "a", body: "## Requirements\n1. One" });
  expect(call("spill_update", { id: "S-1", body: "## Requirements\n1. One\n2. Two" })).not.toContain("approve it again");
  user.setStatus({ id: "S-1", status: "approved" });
  expect(call("spill_update", { id: "S-1", title: "b" })).not.toContain("approve it again");
  expect(call("spill_update", { id: "S-1", body: "## Requirements\n1. One\n2. Two\n3. Three" })).toContain("set it to draft now (spill_set_status S-1 draft)");
});

describe("message threads (S-30)", () => {
  const call = (name: string, args: object = {}) =>
    (run(store, name, args) as any).result.content[0].text as string;
  const msgs = () => store.events().filter((e) => e.card === "-");

  test("replies go to the latest open thread or a named one; inbox lines name the thread", () => {
    user.message("first");
    const t1 = msgs()[0].at;
    claude.message("answer one");
    Bun.sleepSync(2);
    user.message("second");
    const t2 = msgs()[2].at;
    expect(store.messageState()).toBe("received");
    Bun.sleepSync(2);
    user.message("follow up", [], t1);
    const lines = call("spill_inbox").split("\n").slice(2);
    expect(lines[0]).toMatch(/first  \(new thread\)$/);
    expect(lines[2]).toContain(`follow up  (in thread of ${t1.slice(0, 16).replace("T", " ")})`);
    // Default: the latest open thread, which is t1 now (its follow up is newest).
    claude.message("answer follow up");
    expect(msgs().at(-1)!.thread).toBe(t1);
    // t2 is still waiting; its message is not the latest, so the button settles on t1's reply.
    expect(store.messageState()).toBeNull();
    expect(call("spill_reply", { text: "answer two", thread: t2.slice(0, 16).replace("T", " ") })).toBe("Replied");
    expect(msgs().at(-1)!.thread).toBe(t2);
    expect(() => user.message("x", [], "2001-01-01T00:00:00.000Z")).toThrow(/No thread/);
  });

  test("a reply in another thread does not settle the latest message", () => {
    user.message("a");
    const t1 = msgs()[0].at;
    Bun.sleepSync(2); // threads are named by time; keep the two apart
    user.message("b");
    claude.message("for a", [], t1);
    expect(store.messageState()).toBe("received");
    claude.inbox();
    claude.message("for a again", [], t1);
    expect(store.messageState()).toBe("working");
  });
});

// S-44: designs per spec, through the agent tools.
describe("designs", () => {
  const call = (name: string, args: object = {}) => {
    const r: any = run(store, name, args);
    if (r.result.isError) throw new Error(r.result.content[0].text);
    return r.result.content[0].text as string;
  };
  const designDir = () => join(dir, "designs", "S-1");
  const index = () => JSON.parse(readFileSync(join(designDir(), "index.json"), "utf8"));
  const newId = (text: string) => /ab-\d+|n-\d+/.exec(text)![0];

  beforeEach(() => {
    claude.draftSpec({ title: "Designed", body: "x" });
  });

  test("create: two variants with one artboard each, files and index on disk", () => {
    const a = newId(call("spill_design_create_artboard", { spec: "S-1", title: "Home", variant: "A", styles: { width: "390px", height: 844, background: "#fff" } }));
    const b = newId(call("spill_design_create_artboard", { spec: "S-1", title: "Home", variant: "b", styles: { width: "390px", height: "844px" } }));
    expect(readdirSync(designDir()).sort()).toEqual([`${a}.html`, `${b}.html`, "index.json"].sort());
    const ix = index();
    expect(ix.artboards.map((x: any) => [x.id, x.variant, x.width, x.height, x.status])).toEqual([
      [a, "A", "390px", "844px", "waiting"],
      [b, "B", "390px", "844px", "waiting"],
    ]);
    expect(readFileSync(join(designDir(), `${a}.html`), "utf8")).toContain('style="width: 390px; height: 844px; background: #fff"');
    expect(store.events().filter((e) => e.action === "design" && e.card === "S-1" && e.actor === "claude")).toHaveLength(2);
    expect(() => call("spill_design_create_artboard", { spec: "S-9", title: "x", styles: { width: 1, height: 1 } })).toThrow(/No card S-9/);
    expect(() => call("spill_design_create_artboard", { spec: "S-1", title: "x", styles: { width: 1 } })).toThrow(/width and height/);
  });

  test("write and read: the HTML comes back the same, with node ids", () => {
    const ab = newId(call("spill_design_create_artboard", { spec: "S-1", title: "Card", styles: { width: 400, height: 300 } }));
    const html = '<div style="display: flex; gap: 8px"><p style="color: red">Hi &amp; bye</p><img src="a.png"><svg viewBox="0 0 10 10"><path d="M0 0L10 10"/></svg></div>';
    const out = call("spill_design_write_html", { spec: "S-1", html, target: ab, mode: "insert-children" });
    const id = newId(out.replace(ab, ""));
    const back = call("spill_design_read", { spec: "S-1", node: id });
    expect(back.replace(/ data-node="n-\d+"/g, "")).toBe(html.replace("<path d=\"M0 0L10 10\"/>", '<path d="M0 0L10 10"></path>'));
    // Ids are stable: read the whole artboard, then replace one child by id.
    const pId = /<p data-node="(n-\d+)"/.exec(call("spill_design_read", { spec: "S-1", node: ab }))![1];
    call("spill_design_write_html", { spec: "S-1", html: '<p data-node="n-1">New</p>', target: pId, mode: "replace" });
    const after = call("spill_design_read", { spec: "S-1", node: id });
    expect(after).toContain(">New</p>");
    expect(after).not.toContain("Hi &amp; bye");
    expect(after).toContain('<img data-node=');
    expect(() => call("spill_design_write_html", { spec: "S-1", html: "<p>x</p>", target: ab, mode: "replace" })).toThrow(/is an artboard/);
  });

  test("update_styles changes only that node", () => {
    const ab = newId(call("spill_design_create_artboard", { spec: "S-1", title: "S", styles: { width: 200, height: 100 } }));
    call("spill_design_write_html", { spec: "S-1", html: '<div style="padding: 4px"><span style="color: blue; font-size: 12px">a</span></div>', target: ab, mode: "insert-children" });
    const before = call("spill_design_read", { spec: "S-1", node: ab });
    const span = /<span data-node="(n-\d+)"/.exec(before)![1];
    call("spill_design_update_styles", { spec: "S-1", updates: [{ nodeIds: [span], styles: { color: "green", fontSize: null, fontWeight: 600 } }] });
    const after = call("spill_design_read", { spec: "S-1", node: ab });
    expect(after).toContain('style="color: green; font-weight: 600"');
    expect(after.replace(/<span[^>]*>/, "")).toBe(before.replace(/<span[^>]*>/, ""));
    call("spill_design_update_styles", { spec: "S-1", updates: [{ nodeIds: [ab], styles: { width: "320px" } }] });
    expect(index().artboards[0].width).toBe("320px");
  });

  test("duplicate nodes and artboards with fresh ids", () => {
    const ab = newId(call("spill_design_create_artboard", { spec: "S-1", title: "Dup", styles: { width: 200, height: 100 } }));
    const row = newId(call("spill_design_write_html", { spec: "S-1", html: "<div><b>x</b></div>", target: ab, mode: "insert-children" }).replace(ab, ""));
    const copy = newId(call("spill_design_duplicate", { spec: "S-1", nodes: [{ id: row }] }));
    expect(copy).not.toBe(row);
    const html = call("spill_design_read", { spec: "S-1", node: ab });
    expect(html.match(/<b data-node="(n-\d+)"/g)).toHaveLength(2);
    expect(new Set(html.match(/data-node="[^"]+"/g)).size).toBe(html.match(/data-node="[^"]+"/g)!.length);
    expect(html.indexOf(`data-node="${row}"`)).toBeLessThan(html.indexOf(`data-node="${copy}"`));
    const ab2 = newId(call("spill_design_duplicate", { spec: "S-1", nodes: [{ id: ab, variant: "B", title: "Dup B" }] }));
    expect(ab2).toMatch(/^ab-/);
    expect(index().artboards.map((x: any) => [x.id, x.variant, x.title])).toEqual([
      [ab, "", "Dup"],
      [ab2, "B", "Dup B"],
    ]);
    expect(call("spill_design_read", { spec: "S-1", node: ab2 }).match(/<b /g)).toHaveLength(2);
  });

  test("artboards without variants list plainly", () => {
    call("spill_design_create_artboard", { spec: "S-1", title: "Only", styles: { width: 100, height: 100 } });
    expect(index().artboards[0].variant).toBe("");
    const list = call("spill_design_list", { spec: "S-1" });
    expect(list).not.toContain("Variant");
    expect(list).toMatch(/ab-\d+\s+100px x 100px\s+waiting\s+Only/);
  });

  test("delete nodes and artboards, and list them by variant", () => {
    const a = newId(call("spill_design_create_artboard", { spec: "S-1", title: "One", variant: "A", styles: { width: 100, height: 100 } }));
    const b = newId(call("spill_design_create_artboard", { spec: "S-1", title: "Two", variant: "B", styles: { width: 100, height: 100 } }));
    const n = newId(call("spill_design_write_html", { spec: "S-1", html: "<p>gone</p>", target: a, mode: "insert-children" }).replace(a, ""));
    const list = call("spill_design_list", { spec: "S-1" });
    expect(list).toContain("S-1: 2 artboards");
    expect(list.indexOf("Variant A")).toBeLessThan(list.indexOf("Variant B"));
    expect(call("spill_design_list")).toContain("S-1: 2 artboards");
    call("spill_design_delete", { spec: "S-1", nodeIds: [n] });
    expect(call("spill_design_read", { spec: "S-1", node: a })).not.toContain("gone");
    call("spill_design_delete", { spec: "S-1", nodeIds: [b] });
    expect(readdirSync(designDir())).not.toContain(`${b}.html`);
    expect(call("spill_design_list", { spec: "S-1" })).not.toContain("Two");
    expect(() => call("spill_design_read", { spec: "S-1", node: b })).toThrow(/No node/);
  });

  // S-46
  test("review: pins and comments reach the inbox, feedback gives positions, Claude replies and resolves", () => {
    const a = newId(call("spill_design_create_artboard", { spec: "S-1", title: "Home", variant: "A", styles: { width: 400, height: 300 } }));
    newId(call("spill_design_create_artboard", { spec: "S-1", title: "Home", variant: "B", styles: { width: 400, height: 300 } }));
    store.takeInbox();
    const u = new Designs(store, "user");
    const pin = u.pin({ spec: "S-1", artboard: a, x: 120.4, y: 80, text: "Bigger title" });
    expect(pin.n).toBe(1);
    u.note({ spec: "S-1", variant: "b", text: "Too dark overall" });
    expect(() => u.note({ spec: "S-1", text: "no variant named" })).toThrow(/variants A, B/);
    // S-46 v5: nothing reaches Claude until the review is sent, then as one line.
    expect(store.takeInbox()).toEqual([]);
    expect(call("spill_design_feedback", { spec: "S-1" })).not.toContain("Bigger title");
    expect(u.unsentCount("S-1")).toBe(2);
    expect(u.sendReview("S-1")).toBe(2);
    const inbox = store.takeInbox();
    expect(inbox.map((e) => [e.actor, e.action, e.detail])).toEqual([
      ["user", "design_review", `review with 2 notes:\n- variant A, pin 1 on ${a} "Home" at (120, 80): Bigger title\n- variant B, comment c-1: Too dark overall`],
    ]);
    expect(() => u.sendReview("S-1")).toThrow(/Nothing to send/);
    const fb = call("spill_design_feedback", { spec: "S-1" });
    expect(fb).toContain(`Variant A: waiting\n  Pin 1 on ${a} "Home" at (120, 80): Bigger title`);
    expect(fb).toContain("Variant B: waiting\n  Comment c-1: Too dark overall");
    expect(call("spill_design_reply", { spec: "S-1", pin: 1, text: "Made it 32px", resolve: true })).toBe("Replied to and resolved pin 1");
    expect(call("spill_design_reply", { spec: "S-1", comment: "c-1", text: "Lightened it" })).toBe("Replied to comment c-1");
    const after = call("spill_design_feedback", { spec: "S-1" });
    expect(after).not.toContain("Pin 1");
    expect(after).toContain("    You: Lightened it");
    expect(after).toContain("1 open note, 1 resolved.");
  });

  test("review session: unsent notes can be edited or removed, replies wait too, Claude sees only sent ones (S-46 v5)", () => {
    const a = newId(call("spill_design_create_artboard", { spec: "S-1", title: "Home", styles: { width: 400, height: 300 } }));
    store.takeInbox();
    const u = new Designs(store, "user");
    u.pin({ spec: "S-1", artboard: a, x: 1, y: 2, text: "Typo" });
    u.pin({ spec: "S-1", artboard: a, x: 3, y: 4, text: "Drop this" });
    u.editUnsent({ spec: "S-1", pin: 1, text: "Fix the typo" });
    u.editUnsent({ spec: "S-1", pin: 2, remove: true });
    expect(u.feedback("S-1").pins.map((p) => [p.n, p.text, p.unsent])).toEqual([[1, "Fix the typo", true]]);
    u.sendReview("S-1");
    expect(() => u.editUnsent({ spec: "S-1", pin: 1, text: "late" })).toThrow(/Only an unsent note/);
    call("spill_design_reply", { spec: "S-1", pin: 1, text: "Fixed" });
    expect(u.reply({ spec: "S-1", pin: 1, text: "Thanks, also the size" })).toBe("Reply on pin 1 added to the review");
    expect(call("spill_design_feedback", { spec: "S-1" })).not.toContain("also the size");
    store.takeInbox();
    u.sendReview("S-1");
    expect(store.takeInbox()[0].detail).toBe("review with 1 note:\n- reply on pin 1: Thanks, also the size");
    expect(call("spill_design_feedback", { spec: "S-1" })).toContain("also the size");
  });

  test("review: Claude resolves comments too; resolved notes leave the feedback list; only Claude resolves", () => {
    const a = newId(call("spill_design_create_artboard", { spec: "S-1", title: "Home", styles: { width: 400, height: 300 } }));
    const u = new Designs(store, "user");
    u.pin({ spec: "S-1", artboard: a, x: 10, y: 10, text: "Move this" });
    u.note({ spec: "S-1", text: "Warmer colors" });
    expect(run(store, "spill_design_reply", { spec: "S-1", comment: "c-1", text: "x" }) as any).toMatchObject({ result: { isError: true } });
    u.sendReview("S-1");
    expect(() => u.reply({ spec: "S-1", comment: "c-1", resolve: true })).toThrow(/Only Claude resolves/);
    expect(call("spill_design_reply", { spec: "S-1", comment: "c-1", text: "Warmed the palette", resolve: true })).toBe("Replied to and resolved comment c-1");
    let fb = call("spill_design_feedback", { spec: "S-1" });
    expect(fb).not.toContain("Warmer colors");
    expect(fb).toContain("Pin 1 on");
    expect(fb).toContain("1 open note, 1 resolved.");
    expect(call("spill_design_reply", { spec: "S-1", pin: 1, resolve: true })).toBe("Resolved pin 1");
    fb = call("spill_design_feedback", { spec: "S-1" });
    expect(fb).toContain("0 open notes, 2 resolved.");
    // Kept in the file (for approved snapshots), just marked resolved.
    const kept = new Designs(store).feedback("S-1");
    expect(kept.notes[0].resolved).toBeTruthy();
    expect(kept.pins[0].resolved).toBeTruthy();
    // A new pin can go on the same spot.
    expect(u.pin({ spec: "S-1", artboard: a, x: 10, y: 10, text: "Again" }).n).toBe(2);
  });

  test("review: no accept or reject in the viewer; old review records are not shown", () => {
    call("spill_design_create_artboard", { spec: "S-1", title: "Home", variant: "A", styles: { width: 400, height: 300 } });
    call("spill_design_create_artboard", { spec: "S-1", title: "Home", variant: "B", styles: { width: 400, height: 300 } });
    const f = join(designDir(), "feedback.json");
    writeFileSync(f, JSON.stringify({ next: 1, nextNote: 1, pins: [], notes: [], reviews: { A: { status: "accepted", at: "x" } } }));
    expect((new Designs(store, "user") as any).review).toBeUndefined();
    expect(new Designs(store).list("S-1")[0].artboards.map((x) => x.status)).toEqual(["waiting", "waiting"]);
    expect(JSON.parse(readFileSync(f, "utf8")).reviews.A.status).toBe("accepted");
  });

  // S-47
  test("Build snapshots the designs; later edits leave the snapshot as approved", () => {
    const ab = newId(call("spill_design_create_artboard", { spec: "S-1", title: "Home", styles: { width: 400, height: 300 } }));
    call("spill_design_write_html", { spec: "S-1", target: ab, mode: "insert-children", html: "<p>Before</p>" });
    const u = new Designs(store, "user");
    u.pin({ spec: "S-1", artboard: ab, x: 10, y: 20, text: "Bigger" });
    u.sendReview("S-1");
    expect(new Designs(store).snapshots("S-1")).toHaveLength(0);
    const q = claude.ask({ title: "Design", blocks: ["S-1"], design: true });
    user.answer({ id: q.id, picks: ["A"] });
    expect(store.get("S-1").status).toBe("draft");
    expect(new Designs(store).snapshots("S-1")).toHaveLength(0);
    // S-29 v2: the snapshot is taken at the Build press.
    user.build({ id: "S-1" });
    const [ref] = new Designs(store).snapshots("S-1");
    expect(ref.seq).toBe(store.events().length - 1);
    expect(store.events()[ref.seq].detail).toMatch(/-> queued/);
    call("spill_design_write_html", { spec: "S-1", target: ab, mode: "insert-children", html: "<p>After</p>" });
    call("spill_design_reply", { spec: "S-1", pin: 1, resolve: true });
    const snap = new Designs(store).readSnapshot(ref.hash)!;
    expect(snap.artboards[0].html).toContain("Before");
    expect(snap.artboards[0].html).not.toContain("After");
    expect(snap.artboards[0].status).toBe("chosen");
    expect(snap.feedback.chosen?.variant).toBe("");
    expect(snap.feedback.pins[0].resolved).toBeUndefined();
    expect(new Designs(store).htmlHashes("S-1")[ab]).not.toBe(snap.artboards[0].h);
    expect(readdirSync(join(dir, "versions", "designs", "blobs"))).toEqual([`${ref.hash}.json`]);
  });

  test("a spec without designs takes no snapshot; a text edit takes none either", () => {
    user.setStatus({ id: "S-1", status: "approved" });
    expect(new Designs(store).snapshots("S-1")).toHaveLength(0);
    call("spill_design_create_artboard", { spec: "S-1", title: "Home", styles: { width: 400, height: 300 } });
    claude.update({ id: "S-1", body: "y" });
    expect(new Designs(store).snapshots("S-1")).toHaveLength(0);
  });
});

describe("diagnostic log (S-54)", () => {
  const call = (name: string, args: object = {}) =>
    run(store, name, args) as any;

  test("lives under the log dir, named by project and folder hash, never in .spill", () => {
    const f = logFile(store);
    expect(f.startsWith(process.env.SPILL_LOG_DIR!)).toBe(true);
    expect(f).toMatch(/\/Spill-[0-9a-f]{8}\.log$/);
    expect(f.includes(".spill/")).toBe(false);
  });

  test("a failed agent call is logged with the tool, cut arguments and error; spill_logs reads it", () => {
    claude.draftSpec({ title: "a" });
    expect(call("spill_set_status", { id: "S-1", status: "active", note: "x".repeat(500) }).result.isError).toBe(true);
    const [e] = readLog(store);
    expect(e.source).toBe("agent");
    expect(e.what).toBe("spill_set_status");
    expect(e.card).toBe("S-1");
    expect(e.message).toContain("queued");
    expect(e.message).not.toContain("x".repeat(300));
    expect(call("spill_logs", { level: "error" }).result.content[0].text).toContain("spill_set_status S-1");
    expect(call("spill_logs", { level: "info" }).result.content[0].text).toBe("The log is empty.");
  });

  test("keeps the newest entries under 2 MB", () => {
    const big = "y".repeat(150);
    for (let i = 0; i < 9000; i++) writeLog(store, { source: "server", level: "info", what: `n${i}`, message: big });
    expect(readFileSync(logFile(store)).length).toBeLessThanOrEqual(LOG_MAX);
    expect(readLog(store, { limit: 1 })[0].what).toBe("n8999");
  });

  test("the board server logs refused requests and accepts page entries", async () => {
    claude.draftSpec({ title: "a" });
    claude.ask({ title: "q", blocks: ["S-1"] });
    const server = boardHandler(store);
    const base = "spill://localhost";
    const fetch = (url: string, init?: RequestInit) => server.handle(new Request(url, init));
    const r = await fetch(`${base}/api/cards/S-1/approve`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(400);
    await fetch(`${base}/api/log`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ level: "info", what: 'disabled button "Approve"', message: "disabled: Answer the open questions first", card: "S-1" }) });
    server.close();
    const log = readLog(store);
    expect(log[0]).toMatchObject({ source: "server", level: "error", what: "POST /api/cards/S-1/approve", card: "S-1" });
    expect(log[0].message).toContain("open questions");
    expect(log[1]).toMatchObject({ source: "ui", level: "info", card: "S-1", message: "disabled: Answer the open questions first" });
  });
});

describe("a new project starts with the chat (S-67)", () => {
  const call = (name: string, args: object = {}) =>
    (run(store, name, args) as any).result.content[0].text as string;
  beforeEach(() => rmSync(join(store.cardsDir, "SEC-1.md")));

  test("a board with no cards and no message is blank, and spill_board says so", () => {
    expect(user.blank()).toBe(true);
    expect(call("spill_board")).toContain("Blank board: waiting for the user's first message");
    expect(call("spill_board")).not.toMatch(/brief/i);
  });

  test("the first message is an ordinary message; the board stops being blank and asks Claude to build from it", () => {
    const f = store.saveAttachment("berth-map.pdf", new Uint8Array([1]));
    user.message("A tide and berth planner for small marinas.", [f]);
    expect(user.blank()).toBe(false);
    const [e] = claude.inbox();
    expect(e).toMatchObject({ actor: "user", action: "message", card: "-" });
    expect(e.detail).toBe(`A tide and berth planner for small marinas. [attached: ${f}]`);
    expect(call("spill_board")).toContain("No cards yet: build the board from the user's first message");
    claude.draftSpec({ title: "Berth calendar" });
    expect(call("spill_board")).not.toContain("No cards yet");
  });

  test("no brief API or tool text remains", async () => {
    const h = boardHandler(store, () => {});
    expect((await h.handle(new Request("http://x/api/brief", { method: "POST", body: "{}" }))).status).toBe(404);
    const board = await (await h.handle(new Request("http://x/api/board"))).json();
    expect(Object.keys(board).filter((k) => /brief/i.test(k))).toEqual([]);
    expect(JSON.stringify(TOOLS.map((t) => [t.description, t.inputSchema]))).not.toMatch(/brief/i);
  });
});

test("a Fix request lets Claude reopen a done spec, once (S-25)", () => {
  claude.draftSpec({ title: "a" });
  user.build({ id: "S-1" });
  claude.setStatus({ id: "S-1", status: "active" });
  claude.setStatus({ id: "S-1", status: "done" });
  expect(() => claude.setStatus({ id: "S-1", status: "active" })).toThrow(/Fix request/);
  user.comment({ id: "S-1", text: "Fix failing check: login works" });
  claude.setStatus({ id: "S-1", status: "active" });
  claude.setStatus({ id: "S-1", status: "done" });
  expect(() => claude.setStatus({ id: "S-1", status: "active" })).toThrow(/Fix request/);
});

describe("check before drafting (S-61)", () => {
  const raw = (name: string, args: object) => run(store, name, args) as any;
  const text = (name: string, args: object) => raw(name, args).result.content[0].text as string;
  const voice = "## Purpose\nRecord voice memos from the toolbar and transcribe them with Whisper into searchable notes.\n\n## Requirements\n1. Toolbar microphone records a memo.\n2. Whisper transcribes the recording.\n3. Transcripts are searchable notes.";

  test("a draft without checked is refused, naming the rule", () => {
    const r = raw("spill_draft_spec", { title: "X", section: "SEC-1" });
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toContain("S-61");
    expect(store.ids().filter((i) => i.startsWith("S-"))).toEqual([]);
  });

  test("checked becomes the card's first comment", () => {
    const out = text("spill_draft_spec", { title: "Y", section: "SEC-1", checked: "S-3 covers sorting, not filters" });
    const id = out.match(/S-\d+/)![0];
    expect(store.get(id).comments.trim().split("\n")[0]).toContain("Checked before drafting: S-3 covers sorting, not filters");
  });

  test("a draft that mostly matches an existing spec lists it", () => {
    const old = claude.draftSpec({ title: "Voice memos with Whisper transcripts", section: "SEC-1", body: voice });
    const out = text("spill_draft_spec", { title: "Transcribe toolbar voice memos", section: "SEC-1", checked: "none related", body: "## Purpose\nRecord memos from the toolbar microphone; Whisper transcribes them into searchable notes." });
    expect(out).toContain("Similar specs:");
    expect(out).toContain(old.id);
    expect(out).toContain("update it instead and propose deleting this draft");
  });

  test("an unrelated draft lists nothing", () => {
    claude.draftSpec({ title: "Voice memos with Whisper transcripts", section: "SEC-1", body: voice });
    const out = text("spill_draft_spec", { title: "Dark mode color tokens", section: "SEC-1", checked: "none related", body: "## Purpose\nPalette tokens for the dark theme: background, surface, border and text colors." });
    expect(out).not.toContain("Similar specs");
  });

  test("a batch with a draft missing checked runs nothing", () => {
    const r = raw("spill_batch", { calls: [{ tool: "spill_focus", args: { clear: true } }, { tool: "spill_draft_spec", args: { title: "Z" } }] });
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toContain("missing checked");
  });
});

describe("one-message setup (S-62)", () => {
  const CLI = join(import.meta.dir, "..", "src", "cli.ts");
  const root = () => mkdtempSync(join(tmpdir(), "spill-setup-"));
  const files = (r: string) => [".spill/config.json", ".spill/SPILL.md", "CLAUDE.md"].map((f) => readFileSync(join(r, f), "utf8"));

  test("an empty folder gets every file, and a second run changes nothing", () => {
    const r = root();
    expect(setupFiles(r).length).toBe(3);
    expect(existsSync(join(r, ".mcp.json"))).toBe(false);
    const s = new Store(join(r, ".spill"));
    expect(s.config().project).toBe(r.split("/").pop()!);
    expect(new Board(s, "claude").blank()).toBe(true);
    const before = files(r);
    expect(before[2]).toContain("spill help");
    expect(setupFiles(r)).toEqual([]);
    expect(files(r)).toEqual(before);
    mkdirSync(join(r, "src"));
    expect(setupRoot(join(r, "src"))).toBe(r);
  });

  test("existing files keep their content; an old spill server entry goes and the others stay (S-70)", () => {
    const r = root();
    writeFileSync(join(r, ".mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" }, spill: { command: "spill", args: ["mcp"] } }, keep: 1 }));
    writeFileSync(join(r, "AGENTS.md"), "# Mine\nRules.");
    expect(setupFiles(r).join()).toContain("Removed the old spill entry from .mcp.json");
    const m = JSON.parse(readFileSync(join(r, ".mcp.json"), "utf8"));
    expect(m.keep).toBe(1);
    expect(m.mcpServers.other).toEqual({ command: "x" });
    expect(m.mcpServers.spill).toBeUndefined();
    expect(setupFiles(r).join()).not.toContain(".mcp.json");
    expect(readFileSync(join(r, "AGENTS.md"), "utf8")).toStartWith("# Mine\nRules.\n\n## Specs live in Spill");
    expect(existsSync(join(r, "CLAUDE.md"))).toBe(false);
    // A file that is not valid JSON is left alone.
    const bad = root();
    writeFileSync(join(bad, ".mcp.json"), "{ // mine\n}");
    expect(setupFiles(bad).join()).not.toContain(".mcp.json");
    expect(readFileSync(join(bad, ".mcp.json"), "utf8")).toBe("{ // mine\n}");
  });

  test("spill setup says what to do next: the inbox, and how to have Spill run an agent", () => {
    const r = root();
    const p = Bun.spawnSync([process.execPath, CLI, "setup", "--no-open"], { cwd: r, env: process.env });
    const out = p.stdout.toString();
    expect(p.exitCode).toBe(0);
    expect(out).toContain("Spill does not run this session");
    expect(out).toContain("spill agent add");
    expect(out).not.toContain("spill wait");
    expect(out).toContain("Never ask the user to start a new session");
    expect(setupNext(true, { SPILL_AGENT: "claude" })).toContain("Spill runs you (agent claude)");
  });

  test("spill call runs a tool as the agent, refuses what the server refuses, and reads stdin", async () => {
    const id = claude.draftSpec({ title: "Call", section: "SEC-1" }).id;
    expect((await callTool(store, "spill_comment", [JSON.stringify({ id, text: "From the shell" })])).ok).toBe(true);
    expect(store.events().at(-1)).toMatchObject({ actor: "claude", action: "comment", card: id });
    const no = await callTool(store, "spill_set_status", [JSON.stringify({ id, status: "queued" })]);
    expect(no.ok).toBe(false);
    expect(store.get(id).status).toBe("draft");
    expect((await callTool(store, "spill_nope", ["{}"])).text).toContain("No tool spill_nope");
    expect((await callTool(store, "spill_get", ["{oops"])).text).toContain("not valid JSON");
    expect((await callTool(store, undefined)).text).toContain("spill_section");
    const sh = (args: string[], stdin: string) => Bun.spawnSync([process.execPath, CLI, "call", ...args], { cwd: join(dir, ".."), env: process.env, stdin: Buffer.from(stdin) });
    const quoted = JSON.stringify({ id, text: "It's \"quoted\"" });
    expect(sh(["spill_comment", "-"], quoted).exitCode).toBe(0);
    expect(sh(["spill_comment"], quoted).exitCode).toBe(0);
    expect(store.get(id).comments.match(/It's "quoted"/g)?.length).toBe(2);
    expect(sh(["spill_set_status", "-"], JSON.stringify({ id, status: "queued" })).exitCode).toBe(1);
  });

  test("spill_section creates the next section and logs it", async () => {
    const r = await callTool(store, "spill_section", [JSON.stringify({ title: "Booking", body: "Lessons and slots." })]);
    expect(r.text).toContain("Created SEC-2");
    expect(store.get("SEC-2")).toMatchObject({ kind: "section", title: "Booking", status: "open" });
    expect(store.events().at(-1)).toMatchObject({ actor: "claude", action: "section", card: "SEC-2", detail: "Booking" });
    expect(claude.draftSpec({ title: "Slots", section: "SEC-2" }).section).toBe("SEC-2");
  });
});

describe("the spill CLI is how agents reach Spill (S-70)", () => {
  const CLI = join(import.meta.dir, "..", "src", "cli.ts");
  const sh = (args: string[], stdin = "") => {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith("CLAUDE_CODE_") || k === "CLAUDE_PID") delete env[k];
    const r = Bun.spawnSync([process.execPath, CLI, ...args], { cwd: join(dir, ".."), env, stdin: Buffer.from(stdin) });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };

  test("flags are typed by the tool's schema", () => {
    const t = (n: string) => findTool(n)!;
    expect(parseFlags(t("spill_set_status"), ["--id", "S-3", "--status=active"])).toEqual({ id: "S-3", status: "active" });
    expect(parseFlags(t("spill_progress"), ["--id", "S-3", "--done", "3,4", "--done", "5"])).toEqual({ id: "S-3", done: [3, 4, 5] });
    expect(parseFlags(t("spill_focus"), ["--discussing", "S-1,Q-2", "--clear"])).toEqual({ discussing: ["S-1", "Q-2"], clear: true });
    expect(parseFlags(t("spill_checks"), ["--id", "S-1", "--results", '[{"name":"a","pass":true}]'])).toEqual({ id: "S-1", results: [{ name: "a", pass: true }] });
    expect(parseFlags(t("spill_design_delete"), ["--spec", "S-1", "--node-ids", "n-1,n-2"])).toEqual({ spec: "S-1", nodeIds: ["n-1", "n-2"] });
    expect(() => parseFlags(t("spill_comment"), ["--nope", "x"])).toThrow("spill_comment has no --nope. It takes: --id, --text");
    expect(() => parseFlags(t("spill_comment"), ["--id"])).toThrow("--id needs a value");
    expect(() => parseFlags(t("spill_progress"), ["--done", "x"])).toThrow("takes a number");
  });

  test("help lists the tools and says what one takes", () => {
    expect(toolList()).toContain("spill_checks");
    const h = toolHelp("checks");
    expect(h).toStartWith("spill call spill_checks");
    expect(h).toContain("--id <string>  (required)");
    expect(h).toContain("--results <object list>");
    expect(() => toolHelp("spill_nope")).toThrow("No tool spill_nope");
    expect(sh(["help", "spill_get"]).out).toContain("--id <string>  (required)");
    expect(sh(["call", "spill_get", "--help"]).out).toContain("--id <string>  (required)");
    expect(sh(["help", "tools"]).out).toContain("spill_batch");
  });

  test("a missing required argument fails with its flag, on stderr, with a non-zero exit", () => {
    const id = claude.draftSpec({ title: "a" }).id;
    expect(runTool(store, "spill_set_status", { id })).toMatchObject({ ok: false });
    expect(runTool(store, "spill_set_status", { id }).text).toStartWith("spill_set_status needs --status (see `spill help spill_set_status`)");
    const r = sh(["call", "spill_set_status", "--id", id]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("needs --status");
    expect(r.out).toBe("");
    const ok = sh(["call", "spill_comment", "--id", id, "--text", "It's fine"]);
    expect(ok.code).toBe(0);
    expect(store.get(id).comments).toContain("It's fine");
    expect(sh(["call", "spill_batch", "-"], JSON.stringify({ calls: [{ tool: "spill_comment", args: { id, text: "batched" } }] })).code).toBe(0);
    expect(store.get(id).comments).toContain("batched");
  });

  test("a design is drawn and screenshotted through spill, the image saved as a PNG", () => {
    const id = claude.draftSpec({ title: "a" }).id;
    const ab = sh(["call", "spill_design_create_artboard", "--spec", id, "--title", "Home", "--styles", '{"width":200,"height":100,"background":"#fff"}']);
    expect(ab.code).toBe(0);
    const node = ab.out.match(/ab-\d+/)![0];
    expect(sh(["call", "spill_design_write_html", "--spec", id, "--target", node, "--mode", "insert-children", "--html", "<div style=\"width:50px;height:50px;background:#000\"></div>"]).code).toBe(0);
    const shot = sh(["call", "spill_design_screenshot", "--spec", id, "--node", node]);
    expect(shot.code).toBe(0);
    const png = shot.out.match(/Image saved to (\S+\.png)/)![1];
    expect(readFileSync(png).subarray(1, 4).toString()).toBe("PNG");
  });
});

test("spill call TOOL @file reads the arguments from a JSON file (S-70)", async () => {
  const id = claude.draftSpec({ title: "a" }).id;
  const f = join(dir, "..", "args.json");
  writeFileSync(f, JSON.stringify({ calls: [{ tool: "spill_comment", args: { id, text: "from a file" } }] }));
  expect((await callTool(store, "spill_batch", [`@${f}`])).ok).toBe(true);
  expect(store.get(id).comments).toContain("from a file");
  expect((await callTool(store, "spill_batch", ["@/nope.json"])).text).toBe("No such file: /nope.json");
});

describe("no board server: the board over a pipe (S-71)", () => {
  test("the router answers the board, card actions, params and unknown paths", async () => {
    const b = boardHandler(store);
    const get = (p: string, init?: RequestInit) => b.handle(new Request(`spill://localhost${p}`, init));
    const id = claude.draftSpec({ title: "Pipe" }).id;
    const board = await (await get("/api/board")).json();
    expect(board.cards.some((c: any) => c.id === id)).toBe(true);
    expect((await get(`/api/cards/${id}/build`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(200);
    expect(store.get(id).status).toBe("queued");
    expect((await get(`/api/cards/${id}/build`)).status).toBe(405);
    expect((await get("/api/nope")).status).toBe(404);
    expect((await get("/api/designs/S-99/feedback")).status).toBe(400);
    expect((await get(`/api/designs/${id}/feedback`)).status).toBe(200);
    expect((await get("/app.css")).status).toBe(200);
    b.close();
  });

  test("a pipe line gets its answer by id, bodies in base64", async () => {
    const b = boardHandler(store);
    const id = claude.draftSpec({ title: "Pipe" }).id;
    const body = Buffer.from(JSON.stringify({ text: "via the pipe" })).toString("base64");
    const [rid, status, type, out] = (await answer(b.handle, ["7", "POST", `spill://localhost/api/cards/${id}/comment`, "application/json", body].join("\t"))).split("\t");
    expect([rid, status, type]).toEqual(["7", "200", "application/json;charset=utf-8"]);
    expect(JSON.parse(Buffer.from(out, "base64").toString())).toEqual({ ok: true });
    expect(store.get(id).comments).toContain("via the pipe");
    expect((await answer(b.handle, "not a request")).split("\t")[1]).toBe("400");
    b.close();
  });

  test("spill board-pipe reports ready, answers on stdout and says when the board changes", async () => {
    const CLI = join(import.meta.dir, "..", "src", "cli.ts");
    const p = Bun.spawn([process.execPath, CLI, "board-pipe"], { cwd: join(dir, ".."), stdin: "pipe", stdout: "pipe" });
    const reader = p.stdout.getReader();
    let buf = "";
    const next = async (): Promise<string[]> => {
      while (!buf.includes("\n")) buf += new TextDecoder().decode((await reader.read()).value);
      const i = buf.indexOf("\n");
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      return line.split("\t");
    };
    expect(await next()).toEqual(["event", "ready"]);
    p.stdin.write("1\tGET\tspill://localhost/api/board\t\t\n");
    p.stdin.flush();
    expect((await next()).slice(0, 2)).toEqual(["1", "200"]);
    claude.draftSpec({ title: "Changed outside" });
    let ev = await next();
    while (ev[0] !== "event") ev = await next();
    expect(ev).toEqual(["event", "change"]);
    p.stdin.end();
    expect(await p.exited).toBe(0);
  });
});

describe("installing without the repo (S-72)", () => {
  test("setup writes the bundled rules and config, nothing that points at the install", () => {
    const root = join(dir, "..", "fresh");
    mkdirSync(root);
    setupFiles(root);
    expect(readFileSync(join(root, ".spill", "SPILL.md"), "utf8")).toBe(readFileSync(join(import.meta.dir, "..", ".spill", "SPILL.md"), "utf8"));
    expect(JSON.parse(readFileSync(join(root, ".spill", "config.json"), "utf8")).project).toBe("fresh");
    const all = ["CLAUDE.md", ".spill/SPILL.md", ".spill/config.json"].map((f) => readFileSync(join(root, f), "utf8")).join("\n");
    expect(all).not.toContain(join(import.meta.dir, ".."));
  });

  test("spill runs itself from source with bun and cli.ts", () => {
    expect(COMPILED).toBe(false);
    expect(selfCommand("waker")).toEqual([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "waker"]);
  });
});

describe("connected agents (S-74)", () => {
  const list = () => new Agents(join(dir, "home", ".spill", "agents.json"));

  test("add, list, remove and the default: the first agent connected is the default", () => {
    const a = list();
    a.add("claude", ["claude", "-p"]);
    a.add("local", ["opencode", "run"], "stdin");
    expect(a.list().map((x) => x.name)).toEqual(["claude", "local"]);
    expect(a.appDefault()).toBe("claude");
    a.setDefault("local");
    expect(a.appDefault()).toBe("local");
    expect(() => a.setDefault("nope")).toThrow("No agent named nope");
    a.remove("local");
    expect(a.appDefault()).toBe("claude");
    expect(() => a.add("bad name", ["x"])).toThrow();
    expect(() => a.add("empty", [])).toThrow("Give the command");
  });

  test("the spec's agent wins, then the project's default, then the app's", () => {
    const a = list();
    a.add("claude", ["claude", "-p"]);
    a.add("codex", ["codex", "exec"]);
    expect(agentFor(store, undefined, a)?.name).toBe("claude");
    setProjectDefault(store, "codex", a);
    expect(projectDefault(store)).toBe("codex");
    expect(agentFor(store, undefined, a)?.name).toBe("codex");
    expect(agentFor(store, { agent: "claude" }, a)?.name).toBe("claude");
    expect(agentFor(store, { agent: "gone" }, a)?.name).toBe("codex");
    setProjectDefault(store, null, a);
    expect(agentFor(store, undefined, a)?.name).toBe("claude");
    expect(() => setProjectDefault(store, "nope", a)).toThrow("connect it first");
  });

  test("S-39 v2: Settings splits a typed command and keeps the build limit at 1 to 3", () => {
    expect(splitCommand(`opencode run -m "ollama/qwen 3" 'a b'`)).toEqual(["opencode", "run", "-m", "ollama/qwen 3", "a b"]);
    expect(splitCommand("  ")).toEqual([]);
    expect(parallelLimit(store)).toBe(3);
    setParallelLimit(store, 2);
    expect(parallelLimit(store)).toBe(2);
    expect(() => setParallelLimit(store, 4)).toThrow("1, 2 or 3");
    expect(() => setParallelLimit(store, 0)).toThrow("1, 2 or 3");
    expect(parallelLimit(store)).toBe(2);
  });

  test("a spec card keeps the agent it names", () => {
    const id = claude.draftSpec({ title: "x" }).id;
    const c = store.get(id);
    store.save({ ...c, agent: "codex" });
    expect(store.get(id).agent).toBe("codex");
  });

  test("test reports available when the agent answers, and the error when it does not", async () => {
    const a = list();
    a.add("echoer", ["/bin/echo"]);
    a.add("reader", ["/bin/cat"], "stdin");
    a.add("failing", ["/bin/sh", "-c", "echo broken >&2; exit 3", "sh"]);
    a.add("missing", ["/no/such/agent"]);
    expect((await a.test("echoer")).state).toBe("available");
    expect((await a.test("reader")).state).toBe("available");
    const f = await a.test("failing");
    expect(f).toMatchObject({ state: "not available", error: "broken" });
    const m = await a.test("missing");
    expect(m.state).toBe("not available");
    expect(m.error).toBeTruthy();
    expect(a.get("failing")?.state).toBe("not available");
  });
});

describe("connect any agent by pasting the board's line (S-73)", () => {
  const list = () => new Agents(join(dir, "home", ".spill", "agents.json"));
  const root = () => dirname(dir);

  test("a session joins a board, is seen on later calls, and can be removed; runnable agents are untouched", () => {
    const a = list();
    a.add("runner", ["x"]);
    const j = a.join("claude-code", root());
    expect(a.joinedTo(root()).map((x) => x.name)).toEqual(["claude-code"]);
    expect(a.joinedTo("/elsewhere")).toEqual([]);
    a.touch(root(), new Date(Date.parse(j.seen) + 30_000));
    expect(a.joinedTo(root())[0].seen).toBe(j.seen);
    const later = new Date(Date.parse(j.seen) + 120_000);
    a.touch(root(), later);
    expect(a.joinedTo(root())[0].seen).toBe(later.toISOString());
    a.add("second", ["y"]);
    expect(a.joinedTo(root()).length).toBe(1);
    expect(a.list().map((x) => x.name)).toEqual(["runner", "second"]);
    a.leave("claude-code", root());
    expect(a.joinedTo(root())).toEqual([]);
    expect(() => a.join("bad name", root())).toThrow();
  });

  test("the connect line names spill agent connect and the board's folder", () => {
    expect(connectLine(root())).toBe(`Connect to my Spill board: run \`spill agent connect ${root()}\` and follow what it prints.`);
    expect(connectLine(join(homedir(), "Developer", "Harbor light"))).toContain("agent connect '~/Developer/Harbor light'");
  });

  test("connecting gives the instructions, the board and the first message in one reply", async () => {
    writeFileSync(join(dir, "SPILL.md"), "# Using Spill in this project\nRULES-MARKER\n");
    new Board(store, "user").message("A tide clock for surfers");
    const t = await connectText(store, "codex");
    expect(t).toContain("Connected as codex");
    expect(t).toContain("RULES-MARKER");
    expect(t).toContain("===== The board (spill_board) =====");
    expect(t).toContain("A tide clock for surfers");
    // The message comes before the long instructions, and the inbox is left for the agent's own call.
    expect(t.indexOf("A tide clock for surfers")).toBeLessThan(t.indexOf("RULES-MARKER"));
    expect((await callTool(store, "spill_inbox")).text).toContain("A tide clock for surfers");
  });
});

describe("Spill runs the agent (S-75)", () => {
  const fake = join(import.meta.dir, "fixtures", "fake-agent.sh");
  const session = join(import.meta.dir, "fixtures", "fake-session.ts");
  const list = () => new Agents(join(dir, "home", ".spill", "agents.json"));
  const log = () => join(dir, "prompts.txt");
  const prompts = () => (existsSync(log()) ? readFileSync(log(), "utf8") : "");
  const until = async (ok: () => boolean, ms = 8000) => {
    const end = Date.now() + ms;
    while (!ok() && Date.now() < end) await Bun.sleep(25);
    return ok();
  };
  const env = (extra: Record<string, string>) => {
    const old: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(extra)) (old[k] = process.env[k]), (process.env[k] = v);
    return () => {
      for (const [k, v] of Object.entries(old)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    };
  };

  test("the work prompt names what the user did and says never to wait", () => {
    const s = claude.draftSpec({ title: "Greeting" });
    user.build({ id: s.id });
    const p = workPrompt(store, store.unread());
    expect(p).toContain(`${s.id} queued "Greeting"`);
    expect(p).toContain("spill_inbox");
    expect(p).toContain("Never wait or poll");
  });

  test("no agent connected: nothing runs", async () => {
    const r = new Runner(store, { agents: list(), gatherMs: 0 });
    user.build({ id: claude.draftSpec({ title: "x" }).id });
    await r.poke();
    expect(readStatus(store)).toBeNull();
  });

  test("one run per piece of work: a Build starts the agent, which goes idle after", async () => {
    const restore = env({ FAKE_LOG: log(), FAKE_READ: "1", SPILL_CLI: join(import.meta.dir, "..", "src", "cli.ts") });
    try {
      const a = list();
      a.add("fake", [fake]);
      const r = new Runner(store, { agents: a, gatherMs: 0 });
      const s = claude.draftSpec({ title: "Greeting" });
      user.build({ id: s.id });
      await r.poke();
      expect(await until(() => readStatus(store)?.state === "idle")).toBe(true);
      expect(prompts()).toContain(`${s.id} queued`);
      expect(store.unread("fake")).toEqual([]);
      // Nothing new: no second run.
      await r.poke();
      expect(prompts().match(/work for you on the board/g)?.length).toBe(1);
    } finally {
      restore();
    }
  });

  test("an agent that does not read its inbox is not started again for the same work", async () => {
    const restore = env({ FAKE_LOG: log() });
    try {
      const a = list();
      a.add("fake", [fake]);
      const r = new Runner(store, { agents: a, gatherMs: 0 });
      user.build({ id: claude.draftSpec({ title: "x" }).id });
      await r.poke();
      await until(() => readStatus(store)?.state === "idle");
      await r.poke();
      await Bun.sleep(100);
      expect(prompts().match(/work for you on the board/g)?.length).toBe(1);
      // A new action starts it again, with everything unread.
      user.message("hello");
      await r.poke();
      await until(() => prompts().match(/work for you on the board/g)?.length === 2);
      expect(prompts().match(/work for you on the board/g)?.length).toBe(2);
    } finally {
      restore();
    }
  });

  test("clicks are gathered into one piece of work", async () => {
    const restore = env({ FAKE_LOG: log() });
    try {
      let t = 0;
      const a = list();
      a.add("fake", [fake]);
      const r = new Runner(store, { agents: a, gatherMs: 3000, now: () => t });
      user.build({ id: claude.draftSpec({ title: "a" }).id });
      await r.poke();
      t = 1000;
      user.build({ id: claude.draftSpec({ title: "b" }).id });
      await r.poke();
      expect(prompts()).toBe("");
      t = 3500;
      await r.poke();
      await until(() => readStatus(store)?.state === "idle");
      expect(prompts().match(/work for you on the board/g)?.length).toBe(1);
      expect(prompts()).toContain('"a"');
      expect(prompts()).toContain('"b"');
    } finally {
      restore();
    }
  });

  test("a failing agent shows failed with its error; waiting when a question holds the active spec", async () => {
    const restore = env({ FAKE_LOG: log(), FAKE_FAIL: "1" });
    try {
      const a = list();
      a.add("fake", [fake]);
      const r = new Runner(store, { agents: a, gatherMs: 0 });
      user.message("go");
      await r.poke();
      expect(await until(() => readStatus(store)?.state === "failed")).toBe(true);
      expect(readStatus(store)?.error).toBe("not logged in");
    } finally {
      restore();
    }
    const restore2 = env({ FAKE_LOG: log() });
    try {
      const a = list();
      const s = claude.draftSpec({ title: "x" });
      user.build({ id: s.id });
      claude.setStatus({ id: s.id, status: "active" });
      const q = claude.ask({ title: "Which?", blocks: [s.id] });
      const r = new Runner(store, { agents: a, gatherMs: 0 });
      await r.poke();
      expect(await until(() => readStatus(store)?.state === "waiting")).toBe(true);
      expect(readStatus(store)).toMatchObject({ spec: s.id, question: q.id });
    } finally {
      restore2();
    }
  });

  test("Stop ends the current work and shows it stopped", async () => {
    const restore = env({ FAKE_LOG: log(), FAKE_SLEEP: "20" });
    try {
      const a = list();
      a.add("fake", [fake]);
      const r = new Runner(store, { agents: a, gatherMs: 0 });
      expect(r.stop()).toBe(false);
      user.message("go");
      void r.poke();
      expect(await until(() => readStatus(store)?.state === "working")).toBe(true);
      await until(() => prompts().length > 0);
      expect(r.stop()).toBe(true);
      expect(await until(() => readStatus(store)?.state === "idle", 3000)).toBe(true);
      expect(readStatus(store)?.stopped).toBe(true);
    } finally {
      restore();
    }
  });

  test("a session agent stays open and takes each piece of work as its next message", async () => {
    const restore = env({ FAKE_LOG: log() });
    try {
      const a = list();
      a.add("sess", ["bun", session], "arg", true);
      const r = new Runner(store, { agents: a, gatherMs: 0 });
      user.message("one");
      await r.poke();
      expect(readStatus(store)?.state).toBe("idle");
      user.message("two");
      await r.poke();
      expect(readStatus(store)?.state).toBe("idle");
      const lines = prompts().trim().split("\n");
      // One process (same pid) got both messages.
      expect(lines.length).toBe(2);
      expect(new Set(lines.map((l) => l.split(" ")[0])).size).toBe(1);
      r.close();
    } finally {
      restore();
    }
  });

  test("spill agent test talks stream-json to a session agent", async () => {
    const restore = env({ FAKE_LOG: log() });
    try {
      const a = list();
      a.add("sess", ["bun", session], "arg", true);
      expect((await a.test("sess")).state).toBe("available");
    } finally {
      restore();
    }
  });

  test("only one runner hands out work for a board", async () => {
    const restore = env({ FAKE_LOG: log() });
    try {
      const a = list();
      a.add("fake", [fake]);
      // Another live process holds the board.
      const other = Bun.spawn(["sleep", "30"]);
      writeFileSync(join(dir, "agent.lock"), String(other.pid));
      const r = new Runner(store, { agents: a, gatherMs: 0 });
      user.message("go");
      await r.poke();
      expect(readStatus(store)).toBeNull();
      // Once it is gone, this runner takes the board over.
      other.kill();
      await other.exited;
      await r.poke();
      expect(await until(() => readStatus(store)?.state === "idle")).toBe(true);
      r.close();
      expect(existsSync(join(dir, "agent.lock"))).toBe(false);
    } finally {
      restore();
    }
  });

  test("the inbox's first line says whether Spill runs this agent", () => {
    expect(inboxLine({ SPILL_AGENT: "claude" })).toContain("Spill runs you (agent claude)");
    expect(inboxLine({})).toContain("call spill_inbox before each step");
  });
});

describe("several agents, a lead and sub-agents (S-76)", () => {
  const worker = join(import.meta.dir, "fixtures", "fake-worker.sh");
  const cli = join(import.meta.dir, "..", "src", "cli.ts");
  const list = () => new Agents(join(dir, "home", ".spill", "agents.json"));
  const log = () => join(dir, "prompts.txt");
  const prompts = () => (existsSync(log()) ? readFileSync(log(), "utf8") : "");
  const until = async (ok: () => boolean, ms = 15000) => {
    const end = Date.now() + ms;
    while (!ok() && Date.now() < end) await Bun.sleep(25);
    return ok();
  };
  const as = <T>(agent: string | undefined, f: () => T): T => {
    const old = process.env.SPILL_AGENT;
    if (agent) process.env.SPILL_AGENT = agent;
    else delete process.env.SPILL_AGENT;
    try {
      return f();
    } finally {
      if (old === undefined) delete process.env.SPILL_AGENT;
      else process.env.SPILL_AGENT = old;
    }
  };

  test("v2: up to the board's limit build at once across agents, and assigning past it is refused", () => {
    const specs = [1, 2, 3, 4].map((n) => claude.draftSpec({ title: `p${n}` }));
    for (const c of specs) user.build({ id: c.id });
    const agents = ["lead", "a1", "a2", "a3"];
    as("lead", () => claude.assign({ id: specs[1].id, agent: "a1" }, agents));
    as("lead", () => claude.assign({ id: specs[2].id, agent: "a2" }, agents));
    as("lead", () => claude.setStatus({ id: specs[0].id, status: "active" }));
    as("a1", () => claude.setStatus({ id: specs[1].id, status: "active" }));
    as("a2", () => claude.setStatus({ id: specs[2].id, status: "active" }));
    expect(store.all().filter((c) => c.status === "active").length).toBe(3);
    expect(() => as("lead", () => claude.assign({ id: specs[3].id, agent: "a3" }, agents))).toThrow("up to 3 specs at once");
    expect(() => as("a3", () => claude.setStatus({ id: specs[3].id, status: "active" }))).toThrow("up to 3 at once");
    expect(store.get(specs[3].id).status).toBe("queued");
    as("a1", () => claude.setStatus({ id: specs[1].id, status: "done" }));
    as("lead", () => claude.assign({ id: specs[3].id, agent: "a3" }, agents));
    as("a3", () => claude.setStatus({ id: specs[3].id, status: "active" }));
    const ag = list();
    ag.add("lead", ["x"]);
    expect(agentsLine(store, ag, "lead")).toContain("Building 3 of up to 3 at once");
    as("a3", () => claude.setStatus({ id: specs[3].id, status: "done" }));
    const late = claude.draftSpec({ title: "late" });
    const early = claude.draftSpec({ title: "early" });
    const parent = claude.draftSpec({ title: "overview" });
    claude.link({ from: early.id, type: "depends_on", to: parent.id });
    user.build({ id: early.id });
    user.build({ id: late.id });
    user.build({ id: parent.id });
    expect(agentsLine(store, ag, "lead")).toContain(`in Build order: ${early.id}, ${late.id};`);
    setParallelLimit(store, 1);
    expect(() => as("lead", () => claude.assign({ id: specs[1].id, agent: "a1" }, agents))).toThrow();
  });

  test("events say which agent acted, and comments are signed with its name", () => {
    const s = as("codex", () => claude.draftSpec({ title: "x" }));
    expect(store.events().find((e) => e.card === s.id)?.agent).toBe("codex");
    as("codex", () => claude.comment({ id: s.id, text: "hi" }));
    expect(store.get(s.id).comments).toContain("- codex (");
  });

  test("each agent reads its own inbox, and skips specs given to another agent", () => {
    const old = process.env.SPILL_AGENTS_FILE;
    process.env.SPILL_AGENTS_FILE = join(dir, "home", "agents.json");
    const ag = new Agents();
    ag.add("lead", ["x"]);
    ag.add("codex", ["x"]);
    try {
      inboxCase();
    } finally {
      old === undefined ? delete process.env.SPILL_AGENTS_FILE : (process.env.SPILL_AGENTS_FILE = old);
    }
  });
  const inboxCase = () => {
    const a = claude.draftSpec({ title: "a" });
    const b = claude.draftSpec({ title: "b" });
    as("lead", () => claude.assign({ id: b.id, agent: "codex" }, ["lead", "codex"]));
    user.build({ id: a.id });
    user.build({ id: b.id });
    const lead = as("lead", () => claude.inbox()).map((e) => `${e.card} ${e.action}`);
    const codex = as("codex", () => claude.inbox()).map((e) => `${e.card} ${e.action}`);
    expect(lead).toContain(`${a.id} status`);
    expect(lead).not.toContain(`${b.id} status`);
    expect(codex).toEqual([`${b.id} assign`, `${b.id} status`]);
    // The session Spill does not run still reads everything from its own cursor.
    expect(as(undefined, () => claude.inbox()).length).toBeGreaterThanOrEqual(2);
  };

  test("one active spec per agent, and only the agent a spec was given to starts it", () => {
    const a = claude.draftSpec({ title: "a" });
    const b = claude.draftSpec({ title: "b" });
    const c = claude.draftSpec({ title: "c" });
    for (const s of [a, b, c]) user.build({ id: s.id });
    as("lead", () => claude.assign({ id: b.id, agent: "codex" }, ["lead", "codex"]));
    as("lead", () => claude.setStatus({ id: a.id, status: "active" }));
    expect(store.get(a.id).agent).toBe("lead");
    expect(() => as("lead", () => claude.setStatus({ id: b.id, status: "active" }))).toThrow("assigned to codex");
    as("codex", () => claude.setStatus({ id: b.id, status: "active" }));
    expect(() => as("lead", () => claude.setStatus({ id: c.id, status: "active" }))).toThrow("Already 1 active");
    expect(() => as("lead", () => claude.assign({ id: c.id, agent: "nobody" }, ["lead", "codex"]))).toThrow("No agent named nobody");
  });

  test("a task goes to its agent, and its result reaches the lead and shows on the spec", () => {
    const s = claude.draftSpec({ title: "a" });
    const t = as("lead", () => claude.task({ spec: s.id, agent: "local", text: "Investigate req 1" }, ["lead", "local"]));
    expect(t).toMatchObject({ id: "T-1", from: "lead", agent: "local", state: "queued" });
    expect(as("local", () => claude.inbox()).map((e) => e.action)).toEqual(["task"]);
    expect(() => as("other", () => claude.taskDone({ id: "T-1", result: "x" }))).toThrow("local's task");
    as("local", () => claude.taskDone({ id: "T-1", result: "req 1 is fine" }));
    expect(store.tasks()[0]).toMatchObject({ state: "finished", result: "req 1 is fine" });
    expect(store.get(s.id).comments).toContain("T-1 (local) finished: req 1 is fine");
    expect(as("lead", () => claude.inbox()).map((e) => e.action)).toEqual(["task_done"]);
  });

  test("the runner hands a lead's assignment to the other agent, which builds it", async () => {
    const old = { FAKE_LOG: process.env.FAKE_LOG, SPILL_CLI: process.env.SPILL_CLI };
    process.env.FAKE_LOG = log();
    process.env.SPILL_CLI = cli;
    try {
      const a = list();
      a.add("lead", [worker]);
      a.add("codex", [worker]);
      const r = new Runner(store, { agents: a, gatherMs: 0 });
      const s = claude.draftSpec({ title: "Export" });
      user.build({ id: s.id });
      as("lead", () => claude.assign({ id: s.id, agent: "codex" }, ["lead", "codex"]));
      await r.poke();
      expect(await until(() => store.get(s.id).status === "done")).toBe(true);
      expect(prompts()).toContain("codex Spill");
      expect(prompts()).not.toContain("lead Spill");
      expect(readStatus(store, "codex")?.state).toBe("idle");
      r.close();
    } finally {
      Object.assign(process.env, old);
    }
  });

  test("two agents build two specs at the same time, and a task runs on a third", async () => {
    const old = { FAKE_LOG: process.env.FAKE_LOG, SPILL_CLI: process.env.SPILL_CLI, FAKE_SLEEP: process.env.FAKE_SLEEP, SPILL_AGENTS_FILE: process.env.SPILL_AGENTS_FILE };
    Object.assign(process.env, { FAKE_LOG: log(), SPILL_CLI: cli, FAKE_SLEEP: "1", SPILL_AGENTS_FILE: join(dir, "home", ".spill", "agents.json") });
    try {
      const a = list();
      a.add("lead", [worker]);
      a.add("codex", [worker]);
      a.add("local", [worker]);
      const r = new Runner(store, { agents: a, gatherMs: 0 });
      const s1 = claude.draftSpec({ title: "one" });
      const s2 = claude.draftSpec({ title: "two" });
      user.build({ id: s1.id });
      user.build({ id: s2.id });
      as("lead", () => claude.assign({ id: s2.id, agent: "codex" }, ["lead", "codex", "local"]));
      as("lead", () => claude.task({ spec: s1.id, agent: "local", text: "Run the checks" }, ["lead", "codex", "local"]));
      const run = r.poke();
      expect(await until(() => store.all().filter((c) => c.status === "active").length === 2, 10000)).toBe(true);
      await run;
      expect(await until(() => store.get(s1.id).status === "done" && store.get(s2.id).status === "done")).toBe(true);
      expect(store.tasks()[0]).toMatchObject({ state: "finished", result: "checked by local" });
      expect(agentsLine(store, a, "lead")).toContain("- lead (you)");
      r.close();
    } finally {
      for (const [k, v] of Object.entries(old)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
  }, 30000);
});

describe("a spec's discussion (S-68)", () => {
  test("the timeline holds comments, questions, the agent's changes and designs, in order", async () => {
    const s = claude.draftSpec({ title: "Berths", body: "## Purpose\nx\n\n## Requirements\n1. a" });
    user.comment({ id: s.id, text: "Make it simpler" });
    const q = claude.ask({ title: "Which tide source?", body: "- A. NOAA\n- B. Manual", blocks: [s.id] });
    claude.update({ id: s.id, body: "## Purpose\nx\n\n## Requirements\n1. a\n2. b" });
    claude.comment({ id: s.id, text: "Added req 2" });
    const status = store.get(s.id).status;
    const h = boardHandler(store, () => {});
    const items = await (await h.handle(new Request(`http://x/api/cards/${s.id}/discussion`))).json();
    expect(items.map((i: any) => i.type)).toEqual(["comment", "question", "change", "comment"]);
    expect(items[0]).toMatchObject({ actor: "user", text: "Make it simpler" });
    expect(items[1]).toMatchObject({ id: q.id });
    expect(items[3]).toMatchObject({ actor: "claude", text: "Added req 2" });
    // A discussion never moves the spec.
    expect(store.get(s.id).status).toBe(status);
    expect((await h.handle(new Request("http://x/api/cards/S-99/discussion"))).status).toBe(404);
  });

  test("designs show where they were first drawn, unless a sign-off question carries them", async () => {
    const s = claude.draftSpec({ title: "Window" });
    new Designs(store).createArtboard({ spec: s.id, title: "One", styles: { width: "400px", height: "300px" } });
    const h = boardHandler(store, () => {});
    const get = async () => (await (await h.handle(new Request(`http://x/api/cards/${s.id}/discussion`))).json()).map((i: any) => i.type);
    expect(await get()).toContain("designs");
    claude.ask({ title: "Sign off the window", body: "- A. Approve\n- B. Needs changes", blocks: [s.id], design: true });
    expect(await get()).not.toContain("designs");
  });

  test("a discussion message carries attached files to the agent (S-68 req 15)", async () => {
    const s = claude.draftSpec({ title: "Docks" });
    const h = boardHandler(store, () => {});
    const send = (body: any) => h.handle(new Request(`http://x/api/cards/${s.id}/comment`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
    expect((await send({ text: "Like this", files: [{ name: "shot.png", data: Buffer.from("png").toString("base64") }] })).ok).toBe(true);
    // A file alone is a message too.
    expect((await send({ text: "", files: [{ name: "notes.txt", data: Buffer.from("hi").toString("base64") }] })).ok).toBe(true);
    const items = await (await h.handle(new Request(`http://x/api/cards/${s.id}/discussion`))).json();
    const [a, b] = items.filter((i: any) => i.type === "comment").map((i: any) => i.text);
    const path = /\[attached: (.+)\]$/.exec(a)![1];
    expect(a.startsWith("Like this [attached: ")).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("png");
    expect(b).toMatch(/^\[attached: .+notes\.txt\]$/);
    // The agent's inbox line is the comment event's detail.
    expect(store.events().some((e) => e.card === s.id && e.action === "comment" && e.detail === a)).toBe(true);
  });
});

describe("versions and updates (S-69)", () => {
  const CLI = join(import.meta.dir, "..", "src", "cli.ts");
  test("spill --version prints the package version", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"));
    const r = Bun.spawnSync(["bun", CLI, "--version"]);
    expect(r.stdout.toString().trim()).toBe(pkg.version);
  });

  test("versions compare part by part", async () => {
    const { newer } = await import("../src/update");
    expect(newer("0.0.2", "0.0.1")).toBe(true);
    expect(newer("0.0.10", "0.0.9")).toBe(true);
    expect(newer("v1.0.0", "0.9.9")).toBe(true);
    expect(newer("0.0.1", "0.0.1")).toBe(false);
    expect(newer("0.0.1", "0.0.2")).toBe(false);
  });

  test("the update check offers a newer GitHub release, and nothing when there is none", async () => {
    let tag = "v0.0.2";
    const srv = Bun.serve({ port: 0, fetch: () => (tag ? Response.json({ tag_name: tag, html_url: "https://example.test/r", body: "notes", assets: [{ name: `Spill-${tag.slice(1)}.zip`, browser_download_url: "https://example.test/z" }] }) : new Response("", { status: 404 })) });
    const env = { ...process.env, SPILL_RELEASES_URL: `http://localhost:${srv.port}/latest` };
    // Async: the stand-in server runs in this process and must keep answering.
    const check = async () => {
      const p = Bun.spawn(["bun", "-e", `import { checkUpdate } from "${join(import.meta.dir, "..", "src", "update.ts")}"; console.log(JSON.stringify(await checkUpdate("0.0.1")))`], { env, stdout: "pipe" });
      return (await new Response(p.stdout).text()).trim();
    };
    try {
      expect(JSON.parse(await check())).toEqual({ version: "0.0.2", url: "https://example.test/z", page: "https://example.test/r", notes: "notes" });
      tag = "v0.0.1";
      expect(await check()).toBe("null");
      tag = "";
      expect(await check()).toBe("null");
    } finally {
      srv.stop(true);
    }
  });
});

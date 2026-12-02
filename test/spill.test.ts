import { beforeEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board";
import { Designs } from "../src/designs";
import { LOG_MAX, logFile, readLog, writeLog } from "../src/log";
import { handle } from "../src/mcp";
import { startServer } from "../src/server";
import { lineDiff } from "../src/diff";
import { Store, formatCard, parseCard } from "../src/store";

const REPO_SPILL = join(import.meta.dir, "..", ".spill");
// S-54: tests never write to the real ~/.spill/logs.
process.env.SPILL_LOG_DIR = mkdtempSync(join(tmpdir(), "spill-logs-"));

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

describe("MCP instructions", () => {
  test("initialize sends the full rules to the client", () => {
    const r = handle(store, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) as any;
    const text: string = r.result.instructions;
    for (const rule of ["fetch and update spec state", "A split is a reorganization", "Specs before code", "Only the user builds", "Read what the user wrote and act on what it means", "spill_checks", "(reverted)", "Fix failing check", "spill_reply", "update_request"])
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

  test("a card that moved on before the answer is not deleted", () => {
    const s = claude.draftSpec({ title: "a" });
    const q = claude.proposeDelete({ id: s.id, reason: "Not needed." });
    user.build({ id: s.id });
    user.answer({ id: q.id, picks: ["A"] });
    expect(store.has(s.id)).toBe(true);
    expect(store.get(q.id).comments).toContain("Not deleted");
  });
});

describe("spec versions (S-34)", () => {
  const call = (name: string, args: object = {}) =>
    handle(store, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as any;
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

describe("mcp", () => {
  const call = (name: string, args: object = {}) =>
    handle(store, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as any;

  test("initialize and list the 31 tools", () => {
    const init = handle(store, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) as any;
    expect(init.result.serverInfo.name).toBe("spill");
    const list = handle(store, { jsonrpc: "2.0", id: 2, method: "tools/list" }) as any;
    expect(list.result.tools.map((t: any) => t.name)).toEqual([
      "spill_board", "spill_get", "spill_ask", "spill_draft_spec", "spill_update",
      "spill_set_status", "spill_comment", "spill_link", "spill_unlink", "spill_record", "spill_files", "spill_propose_replace", "spill_propose_delete", "spill_rejections", "spill_focus", "spill_checks", "spill_progress", "spill_reply", "spill_inbox",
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
    expect((handle(store, { jsonrpc: "2.0", id: 2, method: "tools/list" }) as any).result.tools.some((t: any) => t.name === "spill_todos")).toBe(false);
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
    expect(e).toMatchObject({ source: "mcp", what: "spill_set_status", card: c.id });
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
    call("spill_draft_spec", { title: "a" });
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

  test("notifications get no reply", () => {
    expect(handle(store, { jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined();
  });

  test("tool errors come back as isError results", () => {
    call("spill_draft_spec", { title: "a" });
    const r = call("spill_set_status", { id: "S-1", status: "approved" });
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toMatch(/press Build on S-1/);
  });

  test("tools act as Claude", () => {
    call("spill_draft_spec", { title: "a" });
    call("spill_link", { from: "S-1", type: "depends_on", to: "SEC-1" });
    expect(store.get("S-1").links).toEqual([{ type: "depends_on", target: "SEC-1" }]);
    expect(store.events().every((e) => e.actor === "claude")).toBe(true);
  });
});

describe("spotlight", () => {
  const call = (name: string, args: object = {}) =>
    handle(store, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as any;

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
    handle(store, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as any;
  const text = (name: string, args: object = {}) => call(name, args).result.content[0].text as string;

  test("a rejection waits with its reason and heads the board and inbox", () => {
    claude.draftSpec({ title: "a" });
    user.setStatus({ id: "S-1", status: "rejected", note: "too broad" });
    expect(text("spill_rejections")).toMatch(/^S-1 a\n  rejected .*: too broad$/);
    expect(text("spill_board").split("\n")[0]).toBe("Rejections waiting: S-1 (see spill_rejections)");
    expect(text("spill_inbox").split("\n")[0]).toBe("Rejections waiting: S-1 (see spill_rejections)");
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
    const call = (name: string, args: object) => handle(store, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as any;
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
    const call = (name: string, args: object) => handle(store, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as any;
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
    const call = (name: string, args: object) => handle(store, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as any;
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
  const call = (name: string, args: object) => (handle(store, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as any).result.content[0].text as string;
  claude.draftSpec({ title: "a", body: "## Requirements\n1. One" });
  expect(call("spill_update", { id: "S-1", body: "## Requirements\n1. One\n2. Two" })).not.toContain("approve it again");
  user.setStatus({ id: "S-1", status: "approved" });
  expect(call("spill_update", { id: "S-1", title: "b" })).not.toContain("approve it again");
  expect(call("spill_update", { id: "S-1", body: "## Requirements\n1. One\n2. Two\n3. Three" })).toContain("set it to draft now (spill_set_status S-1 draft)");
});

describe("message threads (S-30)", () => {
  const call = (name: string, args: object = {}) =>
    (handle(store, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as any).result.content[0].text as string;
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
    const lines = call("spill_inbox").split("\n");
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

// S-44: designs per spec, through the MCP tools.
describe("designs", () => {
  const call = (name: string, args: object = {}) => {
    const r: any = handle(store, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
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
    expect(handle(store, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "spill_design_reply", arguments: { spec: "S-1", comment: "c-1", text: "x" } } }) as any).toMatchObject({ result: { isError: true } });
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
    handle(store, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as any;

  test("lives under the log dir, named by project and folder hash, never in .spill", () => {
    const f = logFile(store);
    expect(f.startsWith(process.env.SPILL_LOG_DIR!)).toBe(true);
    expect(f).toMatch(/\/Spill-[0-9a-f]{8}\.log$/);
    expect(f.includes(".spill/")).toBe(false);
  });

  test("a failed MCP call is logged with the tool, cut arguments and error; spill_logs reads it", () => {
    claude.draftSpec({ title: "a" });
    expect(call("spill_set_status", { id: "S-1", status: "active", note: "x".repeat(500) }).result.isError).toBe(true);
    const [e] = readLog(store);
    expect(e.source).toBe("mcp");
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
    const server = await startServer(store, 0);
    const base = `http://localhost:${server.port}`;
    const r = await fetch(`${base}/api/cards/S-1/approve`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(400);
    await fetch(`${base}/api/log`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ level: "info", what: 'disabled button "Approve"', message: "disabled: Answer the open questions first", card: "S-1" }) });
    server.stop(true);
    const log = readLog(store);
    expect(log[0]).toMatchObject({ source: "server", level: "error", what: "POST /api/cards/S-1/approve", card: "S-1" });
    expect(log[0].message).toContain("open questions");
    expect(log[1]).toMatchObject({ source: "ui", level: "info", card: "S-1", message: "disabled: Answer the open questions first" });
  });
});

describe("project brief (S-55)", () => {
  const call = (name: string, args: object = {}) =>
    (handle(store, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as any).result.content[0].text as string;

  test("a board with no cards and no brief is blank, and spill_board says so", () => {
    rmSync(join(store.cardsDir, "SEC-1.md"));
    expect(user.blank()).toBe(true);
    expect(call("spill_board")).toContain("Blank board: waiting for the project brief");
    user.sendBrief({ text: "# Tide\nA booking tool." });
    expect(user.blank()).toBe(false);
    expect(call("spill_board")).toContain("The board is empty.");
  });

  test("the first brief is saved with its files, clears the draft, and reaches the inbox", () => {
    const f = store.saveAttachment("notes.pdf", new Uint8Array([1, 2, 3]));
    store.saveBriefDraft({ text: "# Tide", files: [f] });
    expect(store.briefDraft()).toEqual({ text: "# Tide", files: [f] });
    expect(() => claude.sendBrief({ text: "x" })).toThrow("Only the user");
    expect(() => user.sendBrief({ text: "  " })).toThrow("needs some text");
    user.sendBrief({ text: "# Tide\nA booking tool.", files: [f] });
    expect(readFileSync(store.briefPath, "utf8")).toContain(`- ${f}`);
    expect(store.brief()).toEqual({ text: "# Tide\nA booking tool.", files: [f] });
    expect(store.briefDraft()).toBeNull();
    const inbox = call("spill_inbox");
    expect(inbox).toContain(`brief      -  Project brief: ${store.briefPath} [attached: ${f}]`);
  });

  test("a changed brief keeps the old one and reaches the inbox with the diff", () => {
    const f = store.saveAttachment("clip.mov", new Uint8Array([1]));
    user.sendBrief({ text: "# Tide\nA booking tool.\n- Payments" });
    expect(() => user.sendBrief({ text: "# Tide\nA booking tool.\n- Payments" })).toThrow("has not changed");
    call("spill_inbox");
    user.sendBrief({ text: "# Tide\nA booking tool for schools.\n- Payments\n- Weather holds", files: [f] });
    expect(readdirSync(join(dir, "briefs")).length).toBe(1);
    const inbox = call("spill_inbox");
    expect(inbox).toContain(`Project brief changed: ${store.briefPath}`);
    expect(inbox).toContain("- A booking tool.\n+ A booking tool for schools.");
    expect(inbox).toContain("+ - Weather holds");
    expect(inbox).toContain(`Files added: ${f}`);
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

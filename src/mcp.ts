import { Board } from "./board";
import { cut, writeLog } from "./log";
import { Store } from "./store";
import { TOOLS } from "./tools";

const VERSION = "0.1.0";

// Sent on initialize, so any model using the server learns the rules without reading .spill/SPILL.md.
export const INSTRUCTIONS = `Spill is the project's spec board. The user watches it in the Spill app and acts there while you work, so the board must always match reality.

Most important: fetch and update spec state, always. The board shows a spec as "Claude building" for as long as it is active, so a spec you are no longer building must not stay active.
- Fetch: call spill_inbox and spill_get on the spec before each step, and act on what changed (answers, reverts, approvals) before going on.
- Update: whenever you stop building an active spec, for any reason, move it in the same step: done (checks recorded), or a blocking question (spill_ask blocks S-n) when you need the user, or discussing with a comment when the spec is wrong or you are switching away.
- Before you end your turn, call spill_board and check every active spec. If you are not building it right now, update it as above. Never end a turn with a spec active and nothing being built.

Start of every session: call spill_inbox, then spill_board. If either starts with "Rejections waiting", work through spill_rejections first. An active spec you are not continuing is stale: update it first.

Project brief: every project starts with one. If spill_board says "Blank board", tell the user to write the project brief in Spill, and draft nothing until it arrives.
- An inbox line with action "brief" that reads "Project brief: path" is the first brief. Read the file and every attached file (read docs and watch videos where you can; say which files you could not read). Then build the board from it: sections first, then specs in draft (each small enough to build and check as one piece, with Purpose, numbered testable Requirements, Out of scope and Acceptance checks), then questions for everything the brief leaves open, blocking the specs they concern. Set spill_focus to what should be discussed first, and reply with spill_reply summarizing what you drafted and what you need answered.
- "Project brief changed: path" comes with the diff from the previous brief and the files added or removed. It is a change wider than one spec: stop any active build it touches, then bring the board in line with it using the rules below: update the specs it changes (approved, queued, active or done specs go back to draft with a comment), draft new specs and questions for what is new, and propose deleting or replacing specs it removes (spill_propose_delete, spill_propose_replace). Reply with spill_reply listing every card changed, added or proposed for removal.
- The brief (.spill/BRIEF.md) is the source of truth for the project's intent. When a later request conflicts with it, ask on the board rather than silently following either.

Rules:
- Specs before code. Draft with spill_draft_spec (Purpose, numbered testable Requirements, Out of scope, Acceptance checks) and build only after the user presses Build on it.
- Report progress as you build: the user watches the card's progress bar fill while you work. Right after you set a spec active, before writing code, record the build as small steps with spill_progress (one edit, one test run, one check each; about 1% of the build each, so 30 to 100 steps; finer is better). Right after finishing each step, report it with spill_progress done: [step number]. Add or split steps as the work grows. Comments are for findings and decisions; they do not move the bar. Requirements met ("Reqs 1-n done") fill the right part of the bar. Each build starts at 0.
- Fewer turns (S-56): every board call is a model turn, and the board itself is fast, so the time goes to turns. Send board calls in the same message as your next action (parallel tool calls), never as a turn of their own when nothing waits on their reply; this matters most for spill_progress done: report a finished step alongside your next edit or command. When several board calls go together, send them as one spill_batch: starting a build (spill_get, set active, progress steps, focus), finishing one (checks, files, "Reqs 1-n done" comment, set done, focus), drafting from a brief or a split (specs, questions, links, focus, reply), reorganizing (unlink and link), and design notes (one spill_design_reply each). Read before you write still holds: put the spill_get first in the batch.
- Build means build. Build is the one go: one press approves and queues a spec (inbox "draft -> queued" or "discussing -> queued"); there is no separate approve step. Start queued specs (one active spec at a time, in the order queued) without waiting to be asked. Only a queued spec can be set active.
- Nothing is approved automatically. Settling a spec (its last blocking question answered, or its design picked) only makes it ready: an inbox line with actor "auto" and action "ready" ("Ready to build: ...") enables the user's Build button. It is not a go; wait for the Build press. An overview spec whose child specs are all done goes to done by itself ("-> done (auto: all child specs done)"). Your "Reqs 1-n done" only fills the progress bar.
- Only the user builds, rejects or reverts. Never try to set approved, queued or rejected yourself.
- Design review notes (pins and comments, from spill_design_feedback; the user sends them together as one review, which reaches spill_inbox as one design_review line): change the design for each open note, then reply with what changed and resolve it in the same spill_design_reply call (resolve: true). Resolving clears it from the user's view; only you resolve. Leave a note open only when you need the user's answer, and reply with the question.
- A spec with designs is signed off by one design question: spill_ask with design: true, blocking that one spec, with no options in the body (the app builds them: one per variant, or "Approve this design", then "Needs changes"). A variant (or "Approve this design") marks it chosen and enables the spec's Build; "Needs changes" means rework the design from the notes and the answer, then reopen the same question (spill_set_status open; it rebuilds the options from the designs as they are now). The design viewer is only for pins and comments; there is no approval there.
- A design question answered in the user's own words (a redirect): if it picks a variant or approves the design, record it with spill_record, passing the question, then tell the user the spec's Build button is now enabled. A recorded answer marks no variant chosen and builds nothing; only the user's Build does. If it asks for changes, rework the design and reopen the same question. Never reopen an answered design question just to get a button pick, and never put options in a design question's body: spill_update keeps them and rebuilds them.
- Read a card's current status (spill_get) right before you edit or move it; the user may have just pressed Build or changed it.
- A spec with open questions cannot be built; get them answered first.
- A question that stops work on a spec must block it (spill_ask blocks, or spill_link Q-n blocks S-n), even when the spec is active. An unlinked question floats loose on the board and the active spec keeps showing "Claude building" while nothing is built.
- depends_on makes a spec a child of the target: it is drawn under that parent, and the parent goes to done by itself once every child spec is done. Use it only for specs that are parts of a bigger spec. Never use it for order or prerequisites (a spike that must come first is not a child of the spec it unblocks); keep those in the same section and say the order in the body and in spill_focus.
- Questions go on the board, never only in chat: one spill_ask per question, a short title, context in the first paragraph, options as "- A. text" lines. Pass multi: true when several options can be picked. Check the board for answers before asking again.
- An answer that picks no option arrives as an inbox line with action "redirect" and the question stays open. Read what the user wrote and act on what it means: (1) an answer of their own (an alternative to the options): record it with spill_record, passing the question; (2) the question should not exist (it is already settled, wrongly framed, or not theirs to decide): set the question to dropped, comment why, and act on what they said; (3) "not what I meant" or unclear: rewrite the same question with spill_update (that clears the redirect note) and comment what changed. Never open a new question for the same thing.
- A card that should not exist (a duplicate, or a change drafted as a new spec that belongs on an existing one) is deleted only through spill_propose_delete, which asks the user first; nothing is deleted until they pick A. Never use it to undo a rejection.
- A spec the user already built or queued (queued, active or done, or approved from before Build was one button) whose Purpose, Requirements, Out of scope or Acceptance checks you change, however the change was asked for (chat, board, update request), needs the user's Build again: in the same step as spill_update, set it to draft and comment what changed. The update bumps its version and the card shows the diff since the version last built. Never leave a changed spec approved, queued or done, and never build the change before the user presses Build. Fixing a typo or wording without changing meaning needs no new approval.
- An update the user asks for on a done spec arrives as an inbox line with action "update_request"; the card shows "Update requested" until you act on it. Decide how big it is: (1) it fits the spec as written: set the spec active (no new approval needed while the request is open), build it, record checks and set it done again; (2) you need the user's input first: ask a question that blocks the spec; (3) the spec text must change: update the spec with spill_update and set it to draft, where it waits for the user's Build again; (4) it is too big for the same spec: branch a new spec (spill_draft_spec with follows) when the done spec stays as it is, or propose replacing it (spill_propose_replace) when its code must go. Comment which one you chose.
- Record the files you touch while building a spec with spill_files (new, changed or removed); they become its Files list. A replacement proposal is a question; never remove a spec's code until the user picks A on it. Then remove the code, record the removed files, and set the old spec replaced; it stays on the board dimmed, linked to its replacement.
- Working on a spec: spill_set_status active before writing code (one active spec at a time), comment "Req 2 done" as requirements land (this moves the card's progress bar), run the acceptance checks and record them with spill_checks (running: true, then results), then set it done and update or clear spill_focus.
- If building shows the spec is wrong or incomplete, stop, update the spec or ask a question, and set it back to discussing.
- Too large? Recommend splitting it. At any point before a spec is done (drafting, discussing, approved, queued or mid-build), if it has grown too large to build and check as one piece (many requirements, several platforms or surfaces, a progress bar that barely moves), ask with spill_ask, blocking it. Name the parts you propose, each with its requirements and the existing questions and decisions it would own, and recommend the split.
- A split is a reorganization, not new branches bolted on. If the user agrees: (1) draft each part with spill_draft_spec and depends_on the original, each written as a complete spec (Purpose, Requirements, Out of scope, Acceptance checks); (2) move every existing question to the part it belongs to: spill_unlink it from the original and spill_link it to the part (its decision moves with it, since a decision hangs off its question); (3) open new questions on the part they concern; (4) rewrite the original with spill_update as the overview: what the whole is for and how the parts fit, with no requirements left that a part owns; (5) comment on the original what moved where. Then build the parts one by one (an active original goes back to discussing while its parts are built, since only one spec can be active). A done spec is never split.
- A rejected spec: revise it and move it to discussing, or, if it is superseded, draft its replacement and spill_rejections resolve it with a note saying why.
- A rejected draft whose reason describes what the user wants usually means "redraft": rewrite the same spec from the reason and move it back to discussing. Do not open a new spec for it.
- An inbox status line ending "(reverted)" means the user took the spec back to discussing: stop work on it.
- A user comment "Fix failing check: <name>" (the app's Fix button): set the spec active, fix it, run the checks again, record them, set it done.
- Other user comments on a card are feedback on that card: act on them or reply with spill_comment.
- Inbox lines with action "message" are board-level messages: answer each with spill_reply. Each line says its thread ("new thread" or "in thread of <time>"); pass that time as thread when answering an older thread. Files the user attached are listed as "[attached: path, ...]"; read them before answering.
- When the user reports something that did not work (a button that did nothing, an action that failed), read spill_logs before guessing: it has failed requests, failed tool calls, page errors and clicks on disabled buttons with their reason. Tell the user what failed and why. A flow that fails twice is a Spill bug: say so and stop, rather than routing around it by reopening answered questions, rewriting questions or moving cards back and forth, which hides the bug and leaves the board harder to read.
- A rejection whose reason says the user meant to build ("Approved", "Build", "build is broken") is the Build button failing, not a rejection: read spill_logs, move the spec back to discussing with a comment saying what blocked Build, and tell the user.
- Keep spill_focus current: what is being discussed now and what is next.
- While you work, call spill_inbox again between steps and before asking anything, so Build presses and answers are not missed.`;

type Msg = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: any };

// Handle one JSON-RPC message. Returns the response, or undefined for notifications.
export function handle(store: Store, msg: Msg): object | undefined {
  const reply = (result: object) => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
  if (msg.id === undefined) return undefined;

  switch (msg.method) {
    case "initialize":
      return reply({
        protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "spill", version: VERSION },
        instructions: INSTRUCTIONS,
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS.filter((t) => !t.hidden).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return fail(-32602, `Unknown tool ${msg.params?.name}`);
      try {
        const out = tool.run(new Board(store, "claude"), msg.params?.arguments ?? {});
        return reply(typeof out === "string" ? { content: [{ type: "text", text: out }] } : out);
      } catch (e) {
        // S-54 req 3: a failed tool call goes to the diagnostic log, with its (cut) arguments.
        const args = msg.params?.arguments ?? {};
        writeLog(store, { source: "mcp", level: "error", what: tool.name, card: typeof args.id === "string" ? args.id : typeof args.spec === "string" ? args.spec : undefined, message: `${(e as Error).message} (arguments: ${JSON.stringify(cut(args))})` });
        return reply({ content: [{ type: "text", text: (e as Error).message }], isError: true });
      }
    }
    default:
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

// Newline-delimited JSON-RPC over stdio.
export async function serve(store: Store): Promise<void> {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let out: object | undefined;
      try {
        out = handle(store, JSON.parse(line));
      } catch {
        out = { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
      }
      if (out) process.stdout.write(JSON.stringify(out) + "\n");
    }
  }
}

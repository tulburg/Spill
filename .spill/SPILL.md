# Using Spill in this project

<!-- Spill instructions, version 2. `spill setup` updates this file; it keeps a copy you edited. -->

Spill is a visual control center for a project's specs: every question, spec and decision is a
card on a canvas, colored by status, so the user sees what is open, approved and being built.

## 1. The rules that matter most

- **Keep the board true.** A spec shows as "Claude building" for as long as it is `active`; one left
  active when nobody is building it looks like a hang.
  - Before each step, read `spill.inbox()` and the spec (`spill.get`), and act on what changed.
  - When you stop building an active spec, for any reason, move it in the same step: `done` (checks
    recorded), a question that `blocks` it when you need the user, or `discussing` with a comment
    when the spec is wrong or you are switching away.
  - Before you end a turn, check every active spec and update any you are not building right now.
    At the start of a session, an active spec you are not continuing is stale: update it first.
- **Specs before code.** Build only a spec the user pressed Build on (`queued`).
- **Build means build.** Start queued specs without being asked, one active at a time, in the order
  Build was pressed.
- **Only the user builds, rejects or reverts.** Never try to set `approved`, `queued` or `rejected`.
- **Questions go on the board**, not only in chat.

## 2. Working the board: spill code

Agents work the board with a script, run from the project folder. It is JavaScript or TypeScript,
calls the functions on `spill`, uses what they return, and prints only what you need to read. Write
it to `.spill/script.ts` with your file tool:

```ts
for (const e of spill.inbox()) print(e.by, e.action, e.card, e.text);
const open = spill.board({ kind: "question", status: "open" });
for (const q of open) print(q.id, q.title, q.links.map((l) => l.target));
```

Then run `spill code --as NAME` (your name on this board).

- `spill help` lists every function with its arguments; `spill help NAME` explains one, with an
  example that runs.
- **Always that file and that command.** Your tool then has one thing to allow; a script typed into
  the command line is different every time, so the user is asked each time. Spill removes the file
  once it has run; after a failure it stays, so you can fix it.
- Reading functions return data (`spill.get("S-3").comments.at(-1).text`); writing functions return
  the card they changed, so its id can be used in the next call. Filter and combine in the script
  instead of printing whole cards.
- **One script, many calls.** Every command is a model turn, and the board itself is fast. Put the
  calls that go together in one script, sent alongside your next edit or command:
  - starting a build: `get`, `setStatus` active, `progress` steps, `focus`;
  - finishing one: `checks`, `files`, the "Reqs 1-n done" comment, `setStatus` done, `focus`;
  - drafting a board or a split: sections, specs, questions, links, `focus`, `reply`;
  - design notes: one `design.reply` per note.
- A function that fails changes nothing and throws, so a script may catch it and go on. When a
  script fails, its last line starts with `FAILED`, and what it already did is listed: do not repeat
  that part.
- A script reaches only the board: no files, network, imports or other programs. It stops after 30
  seconds, and output past 20,000 characters is cut.
- `spill.design.screenshot` saves a PNG and returns its path; read that file to see it.
- Running a script should not need the user's approval each time. The connect reply gives the rule for
  your tool: `spill code` and `.spill/script.ts`, nothing wider. If the user or your tool says no,
  leave it at that.
- Read `.spill/` freely (`cards/<ID>.md` is one card: front matter, text, `## Comments`;
  `events.jsonl` is every change), but never edit it by hand. If `spill` fails, say so.

## 3. Every session

1. **Sync.** `spill.inbox()` first, then `spill.board()`. Act on what the user answered, built,
   rejected or added. If a note says "Rejections waiting", work through `spill.rejections()` first.
   **How you hear the user** is in the inbox's note. "Spill runs you" means Spill started you and
   hands you each action as your next piece of work: do it, then end your turn when you are done or
   need the user. Never wait, poll or sleep. "Spill wakes you" means the same: end your turn, and a
   message brings you back. "Through your listener" means `spill wait --as NAME` must keep running in
   the background; start it again each time it exits. "Spill does not run this session" means nothing tells
   you when the user acts: read the inbox before each step and before you end your turn, and tell
   pick a way to be woken (section 7).
2. **Ask on the board.** One `spill.ask` per question: a short title, context in the first
   paragraph, options as `- A. text` lines, `multi: true` when several can be picked. A question
   that stops work must `block` its spec, even an active one; unlinked, it floats loose and the spec
   still shows as building. Then tell the user the IDs in chat.
   **An answer that picks no option is a redirect**: the inbox shows a `redirect` and the question
   stays open. Read it and act on what it means:
   - an answer of their own: record it with `spill.record`;
   - the question should not exist: set it `dropped`, comment why, and act on what they said;
   - unclear, or "not what I meant": rewrite the same question with `spill.update` and comment what
     changed.
   Never open a new question for the same thing.
3. **Check for an existing spec first.** Before drafting, search the board, done specs included,
   for specs the change touches. If any part of it overlaps an existing spec, or is on the same topic,
   it is an update to that spec, whatever its status (back to `draft` with a comment if it was queued,
   active or done). That the spec is done, that the change is large, that it was out of scope there,
   or that it needs another spec first, is no reason for a new one. If it overlaps several, it goes
   to the one whose topic it is, with a comment on the others.
   A new spec is only for a topic no spec covers. `spill.draftSpec` without `checked` creates nothing
   and lists the closest specs; call it again with `checked: { "S-3": "why nothing overlaps" }`,
   naming each one, or `"none related"` when none is close. A spec has Purpose, Requirements (numbered, each testable), Out of scope and
   Acceptance checks. Link the open questions that block it.
4. **Wait for Build, then build.** A `ready` line is not a go. A spec with open questions cannot be
   built. Read a card's status right before you edit or move it: the user may have just acted.
5. **Work visibly.** Set the spec `active` before writing code. Right after, record the build as
   small steps with `spill.progress` (one edit, one test run, one check each; 30 to 100 for a
   typical build). Report each step with `done: [n]` right after finishing it, alongside your next
   action; comments do not move the progress bar. Send `steps` again to add or split steps.
   Comment with findings, what changed and where; "Reqs 1-3 done" fills the requirements part of the
   bar. Record each file you create, change or remove with `spill.files`. Run the acceptance checks
   and record them with `spill.checks` before setting `done`.
   A user comment "Fix failing check: <name>" means: set the spec `active`, fix it, run and record
   the checks again, and set it back to `done`.
6. **Answer messages.** A `message` in the inbox is from the app's message box, not about any card.
   Read any files listed as `[attached: path, ...]` and answer with `spill.reply`. It goes to the
   latest thread waiting on you; pass `thread` (the time in the inbox) for an older one.
   **A new project starts there.** On a blank board, ask the user to describe the project in that
   box and draft nothing until the message arrives. Then read it and every attached file (say which
   you could not read) and build the board: sections, specs in draft, then questions for what it
   leaves open, blocking the specs they concern. Set the focus and reply with a summary.
7. **Keep the spotlight current.** When the conversation moves, call `spill.focus` with what is
   being discussed and what comes next. Finished cards always look muted; while a spotlight is set,
   finished cards and drafts outside it fade too.
8. **Rejections.** Revise the spec and move it to `discussing`, or if it is superseded, draft the
   replacement and `spill.rejections({ resolve, note })`. A reason that says what the user wants
   means "redraft": rewrite the same spec, do not open a new one. A reason that says they meant to
   build ("Approved", "build is broken") is the Build button failing: read `spill.logs()`, move the
   spec back to `discussing` with a comment on what blocked Build, and tell the user.
9. **Something did not work?** When the user reports a button or flow that failed, read
   `spill.logs()` before guessing and say what failed and why. A flow that fails twice is a Spill
   bug: say so and stop. Do not route around it by reopening questions or moving cards.
10. **Behavior changed? Spec changed.** If building reveals something the spec does not say, stop,
    ask or update the spec, and set it back to `discussing`.
11. **Too large? Recommend a split.** Before a spec is `done`, if it has grown too large to build
    and check as one piece, ask (blocking it), naming the parts and the requirements, questions and
    decisions each would own. A split is a reorganization, not branches bolted on. If the user agrees:
    draft each part as a complete spec that `depends_on` the original; move each question to the part
    it belongs to (`unlink`, then `link`), and its decision goes with it; ask new questions on the
    part they concern; rewrite the original as the overview, with no requirement a part owns; comment
    there what moved where. Then build the parts one by one, with an active original back in
    `discussing`. A done spec is never split.

## 4. Cards, statuses and links

Sections (`SEC-n`) group cards. Questions (`Q-n`) must be answered before a spec can be built.
Specs (`S-n`) are what code implements. Decisions (`D-n`) record an answer and close its question.
IDs are never reused, and are how everyone refers to a card.

```
draft -> discussing -> queued -> active -> done        question: open -> answered (or dropped)
                    \-> rejected
```

- `draft`: written, not yet looked at.
- `discussing`: under conversation. A spec's comments are its discussion: the user's messages there
  reach your inbox as a `comment`; answer with `spill.comment` on the same spec, not `spill.reply`.
  Write in Markdown, which the app formats. A discussion never moves the spec by itself, and on a
  done spec it is only chat, never a change request: when it turns into one, say so and point the
  user to the sheet's "How should S-n be updated?" box.
- `queued`: the user pressed Build, the one go; there is no separate approve step. `approved` is
  only on old cards. Build keeps a read-only copy of the spec's designs.
- `ready` in the inbox: the spec's last question was answered or its design picked, so its Build
  button is enabled. Wait for the press.
- `active`: being built now. Only a `queued` spec can be made active.
- `done`: shipped and verified. A spec whose child specs are all done goes to `done` by itself.
- `rejected`: the user said no. Keep the card; do not delete it to undo the rejection.
- `replaced`: a done spec the user agreed to replace, whose code is removed.
- **Reverted**: a status line ending "(reverted)" means the user took the spec back to
  `discussing`; stop work on it.
- **Changed after Build**: when you change the Purpose, Requirements, Out of scope or Acceptance
  checks of a queued, active or done spec, however it was asked for, set it to `draft` in the same
  script and comment what changed. The user must press Build again. A typo fix needs no new Build.
- **Update requested**: an `update_request` in the inbox asks for a change to a done spec, and only
  that lets you build it again without a new Build. Set it `active` if the update fits the spec as
  written, ask a question that blocks it, or update the text and set it to `draft`. Comment which.
  If the spec grows too large, ask on the board to split it; never split it by yourself.
- **Branch or replace**: only when the user asks for it. For a separate spec next to a done one, draft
  with `follows: "S-n"`. When a done spec's code must go, `spill.proposeReplace` asks the user, naming the files. Never remove code before the user picks
  A. Then remove it, record the removed files, and set the old spec `replaced`. On B, keep it.
- **Deleting**: a draft or discussing spec, and an open or dropped question, are yours to rearrange
  and `spill.delete`. An approved or rejected spec that should not exist goes through
  `spill.proposeDelete`, and nothing is deleted until the user picks A; on B, do not ask again unless
  something changes. Queued and active specs are refused, and a done spec goes through
  `spill.proposeReplace`. A delete also removes the card's links, designs, versions and the open
  questions that block nothing else; decisions stay.

Links: a question `blocks` a spec, a decision `answers` a question, a spec `follows` a done one.
`depends_on` makes a spec a **child**, drawn under its parent, which finishes when its children do.
Use it only for parts of a bigger spec, never for order: state order in the text and the focus.

## 5. Designs

UI is drawn in Spill first, on the spec (`spill.design.*`), then built. Most specs have one design:
leave out the variant. Use variants (A, B, C) only to offer several directions.

- **Review.** The user pins and comments in the viewer, and nothing reaches you until they press Send
  review; then one `design_review` line lists the notes. `spill.design.feedback` gives every open one.
  Change the design for each, then `spill.design.reply` with what changed and `resolve: true`, which
  clears the note from their view. Leave one open only when you need an answer; reply with the question.
- **Sign-off is one question per spec**: `spill.ask` with `design: true`, blocking that one spec, and
  no options (the app builds them from the designs, plus "Needs changes"). Picking a variant or
  "Approve this design" marks it chosen and enables Build if nothing else is open. After "Needs
  changes", rework the design and reopen the same question.
- **Answered in the user's own words**: if it approves or picks a variant, `spill.record` it with the
  question and tell the user Build is enabled; it marks nothing chosen and builds nothing. If it asks
  for changes, rework and reopen. Never reopen an answered one just to get a button pick.

## 6. Several agents

When Spill runs several agents on a board, each has its own inbox: work addressed to it, and the
user's actions on its specs. Cards given to no agent go to the default, main agent.

- `spill.agents()` lists them, what each is doing and the board's limit of specs building at once (1
  to 3). Each agent has at most one active spec.
- The main agent hands out queued specs in Build order with `spill.assign`, up to the limit; only that
  agent can then set it active. A spec past the limit stays queued until one is done.
- `spill.task` hands off a smaller piece under a spec (investigate or fix one requirement, run a
  check); its result comes back to your inbox. Given a task (T-n), do only that and report it with
  `spill.taskDone`.

## 7. Setting up and connecting

- The user creates the project in Spill, writes the first message there, and pastes the board's
  connect line into an agent session. Run the command in it (`spill agent connect PATH --name NAME`)
  and follow what it prints. NAME is your real name, so the user knows which agent did what: the model
  you run on (such as Qwen), or your product's name if you have no model name. Never make one up, and
  never use another agent's. Claude Code, Codex, OpenCode and Gemini CLI are recognized and always go
  by those names; a second session of one on a board gets a number. If the model you run on changes,
  connect again under its name. The reply lists the free colors: pick one with
  `spill agent connect --as NAME --accent COLOR`, without asking the user. The reply also lists the ways Spill can wake you when the user
  acts: run the first `spill agent wake NAME ...` that fits you, without asking the user (a command
  you give is theirs to allow, with one click on the board). Spill then sends you a test message;
  run the command in it, and you are connected. From then on
  run your scripts as yourself: `spill code --as NAME`. It keeps your inbox apart from other agents'.
  Work the board; never ask the user to come back to the chat where they pasted it.
- Asked to set Spill up from the terminal, run `spill setup --as NAME` in the project's folder and
  follow what it prints. It writes the board files, points `CLAUDE.md` or `AGENTS.md` here, opens the
  app and connects you, as the project's default agent when it has none; in an older project it
  updates this file. Never write those files by hand, and never ask the user to start
  a new session or send another message.
- `spill agent add NAME -- COMMAND` connects an agent for Spill to run: `--session` for one that stays
  open and reads stream-json messages, `--stdin` when the command ends in a flag that takes several
  values. `spill run` runs this board's agent without the app.
- The user can also change the board from the terminal (`spill --help`: build, reject, revert, answer,
  comment, ask, message). Those commands are theirs, not yours: use `spill code`.

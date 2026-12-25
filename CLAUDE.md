# Spill

Spill is a visual control center for a project's specs. It shows every question, spec, and decision as a card on a canvas, colored by status, so the user can see what is open, approved, being discussed, and being worked on. Claude reads and writes the board with the `spill` command (`spill code`), which this repo also builds. Spill dogfoods its own protocol: section 4 applies here too.

---

## 1. Communication & output style

Prose (chat replies, commit messages, PR text, markdown, comments):
- **No em dashes.** Rewrite the sentence with a comma, semicolon, colon, period, or parentheses instead of an `—`. This targets em dashes and their look-alikes (`--`, spaced `-`, stray en dashes), not real hyphens: leave compound adjectives (`well-known`), ranges (`10-20`, `2019-2024`), and anything in code, paths, or URLs alone.
- Prefer plain ASCII punctuation and straight quotes over smart quotes and other Unicode decoration.
- No emojis unless the user asks for them.
- Skip filler openers ("Sure!", "Great question") and hollow closings ("Hope this helps!", "Let me know if..."). Answer directly and do not restate the request back.
- Be concise: short, direct statements over verbose explanation. Say "I don't know" rather than guess; do not invent APIs, files, or flags.

## 2. Code & scope

- Stay within the requested scope. No unsolicited refactors, renames, or "while I'm here" changes to code outside the task.
- Do not add or upgrade dependencies without listing them and asking first.
- Do not delete existing comments or code unrelated to the change.
- Prefer the simplest working solution; do not over-engineer or add abstraction that wasn't asked for.
- Treat user corrections as authoritative for the rest of the session.

## 3. Repo etiquette

- Work directly on `main`: no feature branches, worktrees, or pull requests. Commit only when asked.
- Match the style of the code you're editing.
- Verify a change by running it (tests, the app, the browser), not by reading it.
- UI design changes are drawn first, then built. Spec designs are drawn and reviewed in Spill itself, owned by the spec (D-31, S-42); Paper and OpenDraw are no longer used for them. Draw them with the `spill.design` functions on the spec.
- Test Build and Reject on a copy of the board (`.spill/` copied to a scratch folder, opened in a
  separate test app with its own HOME), never on the real board.

## 4. Specs live in Spill

Every question, spec, and decision for this project is tracked in **Spill**, the visual spec board.
The user watches the board to see what is being asked, approved, and worked on, so the board must
always reflect reality. Full instructions: [`.spill/SPILL.md`](.spill/SPILL.md). Read it at the
start of every session that touches product behavior.

The short version:
- **Most important: fetch and update spec state.** Check the board before each step, and never
  leave a spec `active` when you are not building it. When you stop for any reason (done, waiting
  on the user, blocked, switching away), move it in the same step: `done`, a question that blocks
  it, or back to `discussing`. Check every active spec before ending a turn.
- **Specs before code.** No feature code without a spec the user pressed Build on (`queued`). Draft it on the board first.
- **Overlap means update.** If any part of a change overlaps an existing spec, or is on the same topic, it is an update
  to that spec, whatever its status. That the spec is done, that the change is large, or that it was out of scope there
  is no reason for a new spec. Confirm it is not an update before drafting one.
- **Build means build.** Build is the one go (no separate approve step). When the user presses Build (the spec is `queued`),
  start building it without waiting to be asked (one active spec at a time, in the order queued).
- **Too large? Recommend a split.** At any point before a spec is done, if it has grown too large
  to build and check as one piece, ask on the board to break it into smaller specs, naming them.
  A split is a reorganization: each part is a complete spec that owns its questions and decisions
  (moved from the original), and the original is rewritten as the overview.
- **Questions go on the board, not only in chat.** Every question you need answered becomes a
  `Q-n` card. Check the board for answers (and for questions the user added) before asking again.
- **Move cards as you work.** Set a spec `active` when you start it and `done` when it ships.
  Only one spec is `active` per session unless the user says otherwise.
- **An answer that picks none of the options is a redirect.** Read it and act on what it means:
  an answer of the user's own is recorded as the decision; "this shouldn't be a question" drops the
  question (comment why); only an unclear question is rewritten and reopened. Never open a new
  question for the same thing.
- **Never build or reject your own cards.** Only the user moves a card to `queued` or `rejected`
  (the board marks a settled spec ready and finishes overviews whose children are done; that is not you).
- Reach the board with `spill code` from the project folder: a script that calls Spill's functions
  (`spill help` lists them, `spill help NAME` explains one); see section 2 of `SPILL.md`.
- When `.spill/SPILL.md` changes, add the committed version's hash to `SHIPPED` in `src/rules.ts`
  first, so `spill setup` can update projects that have it (a test checks).

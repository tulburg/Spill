# Spill

Spill is an interface for managing agentic work. You hand a project to an AI agent, local or in the cloud; the agent drafts the specs and asks its questions on a shared board; you use Spill to watch the work, answer questions, approve what gets built and check what was built.

Every question, spec and decision is a card on a canvas, colored by status, so you can see at a glance what is open, what is waiting on you, what is approved and what the agent is building right now.

Spill is not tied to one agent. Claude Code, Codex CLI, Gemini CLI or any other agent that can run a shell command works on a Spill board through the `spill` command, which this repo builds.

![The Spill board in light mode](docs/screenshots/board-light.jpg)

## How it works

1. **You describe the project.** A new board opens on a chat box: one message, as long as you like (paste a README), with any files the agent should read (docs, screenshots, videos).
2. **The agent drafts the board.** It reads your message and adds sections, specs in draft, and a question for everything it leaves open.
3. **You answer and approve.** Questions show their options on the card. Each answer is recorded as a decision and unblocks the spec it was holding. When a spec is right, you press **Build**.
4. **The agent builds and reports.** It builds queued specs one at a time, in order, filling the card's progress bar step by step, then records its acceptance checks and the files it touched, and marks the spec done.
5. **You follow up.** Ask for a change on a done spec, reject one with a reason, or send a message to change the project wider than one spec. The agent picks every change up from its inbox.

The rules that keep this honest:

- **Specs before code.** The agent drafts a spec (purpose, numbered requirements, out of scope, acceptance checks) and builds nothing until you press Build.
- **Questions live on the board, not in a chat log.** Anything the agent needs to know becomes a `Q-n` card, so nothing gets lost in scrollback.
- **The board always matches reality.** A spec shows as building only while the agent is working on it. When the agent stops, the spec moves to done, to a blocking question, or back to discussing.
- **Only you approve, build, reject or revert.** The agent can propose; it cannot settle its own work.
- **Everything is files.** The board is a `.spill/` folder in your project: one Markdown file per card plus an append-only event log. It diffs cleanly in git, travels with the repo, and works without the app.

### Cards

| Kind     | ID      | What it is                                                         |
|----------|---------|--------------------------------------------------------------------|
| Section  | `SEC-n` | A group on the canvas (a feature or area).                         |
| Question | `Q-n`   | Something that must be answered before a spec is written or built. |
| Spec     | `S-n`   | A testable requirement or feature. Code implements specs.          |
| Decision | `D-n`   | A recorded answer or trade-off, linked to the question it closes.  |

### Spec lifecycle

```
draft -> discussing -> queued -> active -> done
                    \-> rejected
```

You move a spec to `queued` by pressing **Build**, and to `rejected` with a reason. The agent moves it to `active` when it starts and to `done` when it ships. Spill marks a spec ready to build by itself when its last blocking question is answered, every child spec is done, or the agent reports every requirement met; nothing is built until you press Build. You can revert a queued, active or done spec to discussing, or ask for an update on a done one.

## Features

### Canvas

- Cards grouped by section, with links drawn between specs, the questions that block them and the decisions that answered them.
- A summary panel: what is building now, what is being discussed and what is up next (the spotlight the agent sets), questions waiting on you, specs ready to build, recently built specs and recent decisions.
- Search across every card (Cmd K), keyboard navigation, collapsible sections, and cards that fade once they are settled.
- Light and dark themes, plus a Settings panel.

![The board in dark mode](docs/screenshots/board-dark.jpg)

### Spec sheet

Opening a card shows it in full: overview, activity (the agent's build steps as it reports them), links, the files the agent recorded for it, and the raw file. Specs keep a version history, so you can compare the current text with any earlier version and see what changed, word by word.

**Discuss.** A spec's conversation happens in its own window: "Discuss this spec" at the bottom of the sheet, or a click on a spec's Question or Design badge, opens it. The timeline holds your messages and the agent's, its changes to the spec, every question with its answer controls and every design to sign off; the spec's parts (Requirements, Acceptance checks, Checks) slide in from the right, and Build and Reject sit in the header.

![A spec open in the side sheet](docs/screenshots/spec-sheet.jpg)

### Questions

Questions show their options right on the card. Pick one (or several for multi-choice questions), or type your own answer. An answer of your own is a redirect: the agent reads it and records it, drops the question, or rewrites it.

![A question with its options](docs/screenshots/question.jpg)

### Designs

UI specs own their designs. The agent draws artboards with the `spill_design_*` tools, and they render in the spec's Overview and in a larger canvas with zoom, pan and keyboard stepping. Designs render in a shadow root with scripts stripped, so they cannot affect Spill or run code.

- **Review in place.** Shift+click an artboard (or press C for the comment tool) to pin a note to a spot, or comment on the whole design. The agent reads the feedback, replies on each note and resolves it once it has acted.
- **Design sign-off.** The agent asks one design question per spec, blocking it. Its options are the variants (or "Approve this design") plus "Needs changes"; picking one settles the spec and marks the variant chosen.

![Reviewing a design with pinned notes](docs/screenshots/design-review.jpg)

- **Designs per version.** Approving a spec keeps a read-only copy of its designs, with their statuses and pins. Comparing with an approved version shows those designs and lists what changed since: variants added or removed, artboards edited, statuses changed.

![Comparing a spec with its approved version](docs/screenshots/design-versions.jpg)

### Desktop app

`spill app` opens the board in a native window (Tauri). One app process holds every project window; File > Open Recent and Open Project open other boards, and the Window menu lists the open ones. On macOS, a notification tells you when the agent adds specs while Spill is in the background.

## Connecting an agent

Agents reach the board through one command, `spill call`, run from the project's folder. There is nothing to configure and no server to run: any agent with a shell can use it.

```
spill help tools                               the tools, one line each
spill help spill_checks                        what one tool takes
spill call spill_inbox
spill call spill_set_status --id S-3 --status active
spill call spill_batch @calls.json             long or nested arguments as one JSON object in a file
```

Arguments are flags named after the tool's arguments; lists take commas, objects take JSON. A failed call prints the reason on stderr and exits non-zero. Design screenshots are saved as PNG files and the path is printed.

So the agent does not ask before every call, allow the command once: in Claude Code add `Bash(spill:*)` to `permissions.allow` in the project's `.claude/settings.json`; in Codex CLI and Gemini CLI allow `spill` in their shell approval settings.

A cloud agent working in its own copy of the repo can run `spill call` there; its changes reach your board when you pull them.

### Telling the agent how to work

Copy [`.spill/SPILL.md`](.spill/SPILL.md) into the project's `.spill/` folder and point your agent at it from its instructions file (`CLAUDE.md`, `AGENTS.md`, or whatever your agent reads). It covers the workflow: check the inbox before each step, specs before code, questions on the board, report progress while building, and never leave a spec marked as building when nothing is being built.

## Requirements

- macOS. The installed app needs nothing else; building it from source needs [Bun](https://bun.sh) 1.3 or later and Rust with Cargo (Tauri 2).
- The board opens only in the app; nothing listens on a port (S-71).
- For design screenshots (`spill_design_screenshot`): macOS with `swiftc` (Xcode command line tools). The renderer is compiled on first use into `~/.spill/bin`.

## Setup

Install the app: download `Spill-<version>.zip` from the [latest release](https://github.com/tulburg/Spill/releases/latest), unzip it and move `Spill.app` to Applications, then open it. Until releases are signed with a Developer ID, macOS asks once: right-click Spill, choose Open, then Open. On launch Spill checks for a newer release and offers to install it and restart; from the terminal, `spill update` does the same and `spill --version` prints the version. On first launch it offers to put the `spill` command on your PATH (a link in `/usr/local/bin`, or `~/.local/bin` when that is not writable); Settings shows where it is and can add it later. The `spill` command is inside the app (`Spill.app/Contents/Resources/bin/spill`), so no clone of this repo and no bun are needed.

To build `Spill.app` and `Spill.zip` yourself (into `dist/`):

```bash
./scripts/build-app.sh
```

Or run from a clone, with bun: `git clone https://github.com/tulburg/Spill.git`, then `cd Spill && bun link`.

### Getting started

1. In Spill, choose **File > New Project...** (Cmd+Shift+N) and pick or create the project's folder. Spill gives it a board and opens it blank, on the chat box.
2. Describe the project in the chat box: a few lines, a README, or files.
3. Under the chat box, press **Copy connect line** and paste the line into any agent session that runs commands (Claude Code, Codex, OpenCode, a local agent). It reads:

   ```
   Connect to my Spill board: run `spill agent connect ~/Developer/Harborlight` and follow what it prints.
   ```

   The agent runs it, joins the board, gets the instructions, the board and your first message in one reply, and drafts the board. You don't go back to the agent: everything after that happens on the board. When `spill` is not on your PATH, the line names the app's own copy, so nothing has to be installed first.

The board shows the connected agent and when it was last seen (the top bar, and Settings > Agents). **Connect an agent...** in the project menu copies the line again. A session that joined this way sees the board when it calls `spill_inbox`; to have Spill start an agent on each action instead, add it in Settings > Agents or with `spill agent add`.

### Setting up from the terminal

`spill setup`, run in the project folder, does what New Project does:

```bash
spill setup
```

It creates the `.spill/` folder (`config.json` and `SPILL.md`), points `CLAUDE.md` (or `AGENTS.md`) at the rules (removing an old `spill` entry from `.mcp.json` if an earlier setup wrote one), and opens the board in the app. It never overwrites what is already there, so it is safe to run again.

- **Agents: run `spill setup`; do not write these files by hand.** Then work through `spill call` (`spill help tools` lists the tools).
- To have Spill hand the agent your actions as they happen, connect it with `spill agent add` (S-74, S-75); the app's board process, or `spill run`, then starts it on each Build, answer or message. A session Spill did not start sees the board only when it calls `spill_inbox`.

## Usage

Open the board:

```bash
spill app
```

The app runs each open project's board as a child process (`spill board-pipe`) and talks to it over
its stdin and stdout; windows load `spill://localhost/`. No port is opened, and a board process
that stops is started again while its window shows "Reconnecting".

Every board action also works from the terminal:

```
spill setup                     give this project a board and open it
spill call TOOL [--flag value]  run a Spill tool as the agent (@file or - for JSON arguments)
spill help [TOOL]               the commands; with TOOL, that tool's flags (spill help tools lists them)
spill board                     list every card
spill show ID                   one card in full
spill build S-n                 approve a spec and queue it for the agent to build
spill approve S-n [note]        same as build
spill reject S-n reason         reject a spec
spill revert S-n [reason]       take a queued, active or done spec back to discussing
spill answer Q-n text|A|A,C     answer a question (records a D-n)
spill comment ID text           comment on a card
spill ask "title" [body]        add a question for the agent
spill log [n]                   last n events (default 20)
spill logs [--errors] [n]       the diagnostic log: what failed and why (default last 50)
spill focus                     what the agent is discussing now and next
spill message text [--file p]   message the agent, not about any card, optionally with files
spill app                       open the board in a Spill window (adds a window if Spill is open)
spill run                       run this board's agent without the app: it gets each action you take
spill agent [list]              the connected agents, their state and the default
spill agent add NAME [--stdin | --session] -- COMMAND...   connect an agent: the prompt goes last, on stdin,
                                or (--session) it stays open and takes stream-json messages
                                (use --stdin when the command ends in a flag that takes several values,
                                such as claude's --allowedTools, or the prompt is read as one of them)
spill agent test NAME           run it once and report whether it is available
spill agent remove NAME         disconnect it (its cards stay)
spill agent default NAME [--project]   the default agent, app-wide or for this project
```

## Agent tools

Run with `spill call TOOL`; `spill help TOOL` gives each one's flags.


| Tool | What it does |
|------|--------------|
| `spill_inbox` | What you changed since the agent last looked: Build presses, rejections, reverts, answers, comments, messages, design feedback. |
| `spill_board`, `spill_get` | Read the whole board, or one card in full. |
| `spill_section` | Create a section. |
| `spill_draft_spec`, `spill_update` | Draft a spec; edit a card's title, body or section. |
| `spill_ask`, `spill_record` | Ask a question (optionally blocking specs); record a decision. |
| `spill_set_status` | Move a card (never to approved, queued or rejected). |
| `spill_progress` | Report build steps; the card's progress bar fills as they are done. |
| `spill_comment`, `spill_reply` | Comment on a card; answer a board-level message. |
| `spill_link`, `spill_unlink` | Link cards: blocks, answers, depends_on, follows. |
| `spill_focus` | Set the spotlight: what is discussed now and what is next. |
| `spill_checks`, `spill_files` | Record acceptance check results and the files a spec touched. |
| `spill_rejections`, `spill_propose_replace`, `spill_propose_delete` | Work the rejection queue; propose replacing or deleting a card. |
| `spill_logs` | Read the diagnostic log when a flow breaks. |
| `spill_batch` | Run several Spill calls in one turn. |
| `spill_design_list`, `spill_design_create_artboard`, `spill_design_write_html`, `spill_design_read`, `spill_design_update_styles`, `spill_design_duplicate`, `spill_design_delete` | Draw and edit a spec's designs. |
| `spill_design_screenshot` | Render an artboard or node to PNG with WebKit. |
| `spill_design_feedback`, `spill_design_reply` | Read the review of a spec's designs; reply to pins and comments. |

## Board files

```
.spill/
  config.json        project name, statuses, limits
  SPILL.md           instructions for the agent
  cards/<ID>.md      one card per file: front matter (id, kind, title, status, section, links), body, comments
  events.jsonl       every change, from either side, appended
  state.json         ID counters and the inbox cursor
  checks.json        acceptance check results
  files.json         files recorded per spec
  versions/          spec text versions and approved design snapshots
  designs/S-n/       a spec's artboards and review feedback
  attachments/       files attached to messages and comments
```

## Current limits

- The app still labels the agent's work as "Claude" (for example "Claude building") and writes the agent's events as `claude`, whichever agent is connected.
- There is no hosted board, so a cloud agent shares the board through the repo.

## Development

```
src/        CLI and agent tools, board model, store, board request handler and pipe, designs, renderer
scripts/    build-app.sh: the installable app (compiled spill binary inside Spill.app); release.sh VERSION: stamp, build, tag and publish a GitHub Release
ui/         the board UI (TypeScript, served to the app's windows by the board process)
src-tauri/  the desktop app shell
test/       bun tests
```

```bash
bun test
```

Spill builds itself with Spill: this repo's own specs, questions and decisions are in [`.spill/`](.spill/). See [`CLAUDE.md`](CLAUDE.md) for how the agent works in this repo.

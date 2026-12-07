# Spill

Spill is an interface for managing agentic work. You hand a project to an AI agent, local or in the cloud; the agent drafts the specs and asks its questions on a shared board; you use Spill to watch the work, answer questions, approve what gets built and check what was built.

Every question, spec and decision is a card on a canvas, colored by status, so you can see at a glance what is open, what is waiting on you, what is approved and what the agent is building right now.

Spill is not tied to one agent. Claude Code, Dots, Grok, Muse or any other agent can work on a Spill board: agents that speak MCP connect to the Spill MCP server, which this repo also builds, and any agent that can edit files in the project can work on the board's files directly.

![The Spill board in light mode](docs/screenshots/board-light.jpg)

## How it works

1. **You write a project brief.** A new board opens on the brief: one message, written like a README, with any files the agent should read (docs, screenshots, videos).
2. **The agent drafts the board.** It reads the brief and adds sections, specs in draft, and a question for everything the brief leaves open.
3. **You answer and approve.** Questions show their options on the card. Each answer is recorded as a decision and unblocks the spec it was holding. When a spec is right, you press **Build**.
4. **The agent builds and reports.** It builds queued specs one at a time, in order, filling the card's progress bar step by step, then records its acceptance checks and the files it touched, and marks the spec done.
5. **You follow up.** Ask for a change on a done spec, reject one with a reason, or edit the brief to change the project wider than one spec. The agent picks every change up from its inbox.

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

Opening a card shows it in full: overview, activity (the agent's build steps as it reports them), links, the files the agent recorded for it, and the raw file. Specs keep a version history, so you can compare the current text with any earlier version and see what changed, word by word. Build, Reject, Revert and Update requests all happen here.

![A spec open in the side sheet](docs/screenshots/spec-sheet.jpg)

### Questions

Questions show their options right on the card. Pick one (or several for multi-choice questions), or type your own answer. An answer of your own is a redirect: the agent reads it and records it, drops the question, or rewrites it.

![A question with its options](docs/screenshots/question.jpg)

### Project brief

The brief is the project's source of truth for intent. It opens from the project menu at any time, edits like a README (Markdown shortcuts render as you type) and takes files. Sending a changed brief gives the agent the diff, and the agent brings the board in line with it: it updates the specs the change touches, drafts new ones and proposes removing the ones it drops.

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

There are two ways in. Use MCP where the agent supports it; it is faster and keeps the agent to the board's rules.

### Through MCP

`spill mcp` runs the Spill MCP server on stdio, against the nearest `.spill/` folder. Add it to your agent's MCP configuration. Most MCP clients use this shape (see [`.spill/mcp.example.json`](.spill/mcp.example.json)):

```json
{
  "mcpServers": {
    "spill": { "command": "spill", "args": ["mcp"] }
  }
}
```

For Claude Code, that goes in the project's `.mcp.json`. Other agents have their own settings file or screen for MCP servers; the command is the same. Once the agent is restarted, `spill_board` should return the board. The server also sends the agent its working rules when it connects.

The stdio server runs where the board's folder is. A cloud agent that works in its own copy of the repo can run `spill mcp` there too, or use the files below; either way its changes reach your board when you pull them.

### Through the board files

An agent without MCP can work on the board by editing `.spill/` directly, following the rules in [`.spill/SPILL.md`](.spill/SPILL.md) (card format, statuses, links, the event log). The app picks file changes up as they land.

### Telling the agent how to work

Copy [`.spill/SPILL.md`](.spill/SPILL.md) into the project's `.spill/` folder and point your agent at it from its instructions file (`CLAUDE.md`, `AGENTS.md`, or whatever your agent reads). It covers the workflow: check the inbox before each step, specs before code, questions on the board, report progress while building, and never leave a spec marked as building when nothing is being built.

## Requirements

- [Bun](https://bun.sh) 1.3 or later.
- For the desktop app: Rust and Cargo (Tauri 2). Without them, use `spill serve` and a browser.
- For design screenshots (`spill_design_screenshot`): macOS with `swiftc` (Xcode command line tools). The renderer is compiled on first use into `~/.spill/bin`.

## Setup

Install the `spill` command from a clone of this repo:

```bash
git clone https://github.com/tulburg/Spill.git
```

```bash
cd Spill && bun link
```

Give a project a board by creating a `.spill/` folder at its root with a `config.json` (copy [`.spill/config.json`](.spill/config.json) and change `project`) and a copy of [`.spill/SPILL.md`](.spill/SPILL.md). Spill finds the nearest `.spill/` folder from the current directory. Then connect your agent as described above.

## Usage

Open the board:

```bash
spill app
```

Or serve it for a browser (default port 4747):

```bash
spill serve
```

Every board action also works from the terminal:

```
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
spill app [port]                open the board in a Spill window (adds a window if Spill is open)
spill serve [port]              serve the board for a browser
spill mcp                       run the MCP server on stdio (for the agent)
```

## MCP tools

| Tool | What it does |
|------|--------------|
| `spill_inbox` | What you changed since the agent last looked: Build presses, rejections, reverts, answers, comments, messages, brief changes, design feedback. |
| `spill_board`, `spill_get` | Read the whole board, or one card in full. |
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
  BRIEF.md           the project brief (older ones under briefs/)
  cards/<ID>.md      one card per file: front matter (id, kind, title, status, section, links), body, comments
  events.jsonl       every change, from either side, appended
  state.json         ID counters and the inbox cursor
  checks.json        acceptance check results
  files.json         files recorded per spec
  versions/          spec text versions and approved design snapshots
  designs/S-n/       a spec's artboards and review feedback
  attachments/       files attached to the brief, messages and comments
```

## Current limits

- The app still labels the agent's work as "Claude" (for example "Claude building") and writes the agent's events as `claude`, whichever agent is connected.
- The MCP server runs over stdio only. There is no hosted board or remote MCP endpoint yet, so a cloud agent shares the board through the repo.

## Development

```
src/        CLI, board model, store, HTTP server, MCP server and tools, designs, renderer
ui/         the board UI (TypeScript, served by the board server)
src-tauri/  the desktop app shell
test/       bun tests
```

```bash
bun test
```

Spill builds itself with Spill: this repo's own specs, questions and decisions are in [`.spill/`](.spill/). See [`CLAUDE.md`](CLAUDE.md) for how the agent works in this repo.

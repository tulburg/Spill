import { type Link, wakeAllowed } from "./wake";
import { existsSync, mkdirSync, readFileSync, statSync, watch, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Board } from "./board";
import { ACCENTS, Agents, agentFor, applyRenames, takeWaitingJoins, parallelLimit, projectDefault, setParallelLimit } from "./agents";
import { connectLine, shq } from "./setup";
import { type Runner, readStatuses } from "./run";
import { Designs } from "./designs";
import { writeLog } from "./log";
import type { Card, Store } from "./store";

// S-72: the page's files and the version are bundled, so the installed binary serves them too.
import INDEX_HTML from "../ui/index.html" with { type: "text" };
import APP_CSS from "../ui/app.css" with { type: "text" };
// S-68 req 18: RichText.md's own styles, themed by app.css.
import RICH_CSS from "richtext.md/richtext.css" with { type: "text" };
import LOGO_SVG from "../ui/logo.svg" with { type: "text" };
import { VERSION, checkUpdate, installedApp, installUpdate } from "./update";
import { COMPILED } from "./self";

const UI_DIR = join(import.meta.dir, "..", "ui");

// S-74: every agent's color, by name, and the names it had before; and this project's primary agent.
function agentNames(store: Store): { names: Record<string, { color: string; was?: string[]; here?: true; how?: string; ask?: string; link?: Link }>; primary: string | null } {
  const agents = new Agents();
  const here = agents.joinedTo(dirname(store.dir)).map((j) => j.name);
  const names = Object.fromEntries(Object.entries(agents.names(dirname(store.dir))).map(([n, x]) => [n, { color: ACCENTS[x.accent] ?? "", ...(x.was ? { was: x.was } : {}),
    // S-75: for the agents on this board, how each is woken, the command it wants allowed, and how that went.
    ...(here.includes(n) ? { here: true as const, how: x.wake?.kind, ask: x.wake && !wakeAllowed(x.wake) && "command" in x.wake ? x.wake.command.map(shq).join(" ") : undefined, link: x.link } : {}) }]));
  return { names, primary: projectDefault(store) ?? agents.appDefault() ?? null };
}

// The board page gets the latest 200 events. S-56: progress steps (one event per report, 30 to 100
// a build) have their own allowance of 300, so a build does not push other cards' activity out.
// S-68: a spec's discussion, oldest first: its comments and notes, the questions blocking it, the
// agent's changes to it, and when its designs were first drawn. Read from the whole log.
export type DiscussionItem =
  | { type: "comment"; at: string; actor: string; agent?: string; text: string; update?: true }
  | { type: "change"; at: string; actor: string; agent?: string; detail: string }
  | { type: "question"; at: string; id: string }
  | { type: "designs"; at: string };
export function discussion(store: Store, id: string): DiscussionItem[] {
  // The same rule as the canvas: questions that block, delete or replace this spec, or whose
  // decision it depends on (and that have no other spec).
  const all = store.all();
  const isSpec = (t: string) => all.some((c) => c.id === t && c.kind === "spec");
  const specOf = (q: Card) => {
    const direct = q.links.find((l) => ["blocks", "deletes", "replaces"].includes(l.type) && isSpec(l.target))?.target;
    if (direct) return direct;
    const ds = q.links.filter((l) => l.type === "answered_by").map((l) => l.target);
    return all.find((c) => c.kind === "spec" && c.links.some((l) => l.type === "depends_on" && ds.includes(l.target)))?.id;
  };
  const qs = new Set(all.filter((c) => c.kind === "question" && specOf(c) === id).map((c) => c.id));
  const items: DiscussionItem[] = [];
  let designs: string | null = null;
  for (const e of store.events()) {
    if (e.card === id && (e.action === "comment" || e.action === "ready")) items.push({ type: "comment", at: e.at, actor: e.actor, ...(e.agent ? { agent: e.agent } : {}), text: e.detail ?? "" });
    else if (e.card === id && e.action === "update_request") items.push({ type: "comment", at: e.at, actor: e.actor, text: e.detail ?? "", update: true });
    else if (e.card === id && e.action === "update" && e.actor !== "user") items.push({ type: "change", at: e.at, actor: e.actor, ...(e.agent ? { agent: e.agent } : {}), detail: e.detail ?? "" });
    else if (e.action === "ask" && qs.has(e.card)) items.push({ type: "question", at: e.at, id: e.card });
    else if (e.card === id && e.action === "design" && !designs && (e.detail ?? "").startsWith("created artboard")) designs = e.at;
  }
  // A design with a sign-off question shows with that question; otherwise where it was first drawn.
  const signoff = [...qs].some((q) => store.get(q).design);
  if (designs && !signoff) items.splice(items.findIndex((i) => i.at > designs!) >>> 0, 0, { type: "designs", at: designs });
  return items;
}

function recentEvents(store: Store) {
  const all = store.events();
  const keep = new Set([...all.filter((e) => e.action.startsWith("steps_")).slice(-300), ...all.filter((e) => !e.action.startsWith("steps_")).slice(-200)]);
  return all.filter((e) => keep.has(e));
}

// S-39: app-wide settings shared by every project window, in ~/.spill/settings.json.
const THEMES = ["system", "light", "dark"];
function settingsFile() {
  return join(homedir(), ".spill", "settings.json");
}
function readSettings(): { theme: string } {
  try {
    const s = JSON.parse(readFileSync(settingsFile(), "utf8"));
    return { theme: THEMES.includes(s.theme) ? s.theme : "system" };
  } catch {
    return { theme: "system" };
  }
}

// S-72: the spill command on the PATH: the first of the usual places that has it.
function cliOnPath(): string | null {
  return ["/usr/local/bin/spill", join(homedir(), ".local", "bin", "spill"), "/opt/homebrew/bin/spill", join(homedir(), ".bun", "bin", "spill")].find((p) => existsSync(p)) ?? null;
}

// S-45: ask the Spill app for a native design window over its socket (~/.spill/app.sock). Resolves
// false when no app is listening.
function tellApp(line: string): Promise<boolean> {
  return askApp(line).then((r) => r.startsWith("ok"));
}
function askApp(line: string): Promise<string> {
  return new Promise((resolve) => {
    const sock = connect(join(homedir(), ".spill", "app.sock"));
    let got = "";
    const done = (r: string) => (sock.destroy(), resolve(r));
    sock.setTimeout(1500, () => done(""));
    sock.on("error", () => done(""));
    // An app that does not know the request closes without a word.
    sock.on("close", () => done(""));
    sock.on("connect", () => sock.write(`${line}\n`));
    sock.on("data", (d) => {
      got += d.toString();
      if (got.includes("\n")) done(got.split("\n")[0]);
    });
  });
}
const clean = (v: unknown) => String(v ?? "").replace(/[\t\n]/g, "");

// From source the page's files are read on each load, so edits show on reload.
const asset = (name: string, bundled: string, type: string) =>
  new Response(COMPILED ? bundled : Bun.file(join(UI_DIR, name)), { headers: { "content-type": type } });

// The installed binary carries app.js built ahead (src/compiled.ts); from source it is built on load.
async function bundle(): Promise<string> {
  const built = (globalThis as { SPILL_APP_JS?: string }).SPILL_APP_JS;
  if (COMPILED || built) return built ?? "";
  const out = await Bun.build({ entrypoints: [join(UI_DIR, "main.ts")], target: "browser" });
  if (!out.success) throw new Error(out.logs.map(String).join("\n"));
  return out.outputs[0].text();
}

// S-71: the canvas UI and the board API for one project, as a function from Request to Response.
// Nothing listens on a port: the desktop app passes each window's requests in over a pipe (src/pipe.ts).
// onChange runs (debounced) whenever the board files change, so the app can tell its windows.
export type BoardHandler = { handle: (req: Request) => Promise<Response>; close: () => void };
export function boardHandler(store: Store, onChange: () => void = () => {}, runner?: Runner): BoardHandler {
  // S-45: every spec's artboards, each with v (its file's mtime) so the UI refetches only what changed.
  const designSummary = () =>
    Object.fromEntries(
      new Designs(store).list().map((s) => {
        // S-47: h is the HTML's hash, to tell which artboards changed since an approved snapshot.
        const hashes = new Designs(store).htmlHashes(s.spec);
        return [
          s.spec,
          s.artboards.map((a) => {
            const f = join(store.dir, "designs", s.spec, `${a.id}.html`);
            return { ...a, v: existsSync(f) ? statSync(f).mtimeMs : 0, h: hashes[a.id] ?? "" };
          }),
        ];
      }),
    );
  // S-47: each spec's approved design snapshots, with the index of the version that was approved.
  const approvedSummary = () =>
    Object.fromEntries(
      store
        .all()
        .filter((c) => c.kind === "spec")
        .map((c) => {
          const vs = new Board(store, "user").versions(c);
          // S-49: label a snapshot with the approval-round version of the text it was taken with.
          const snaps = new Designs(store).snapshots(c.id).map((r) => {
            const i = vs.findLastIndex((v) => (v.seq !== undefined ? v.seq <= r.seq : v.at <= r.at));
            return { ...r, version: i, v: i >= 0 ? vs[i].v : 1 };
          });
          return [c.id, snaps];
        })
        .filter(([, snaps]) => (snaps as unknown[]).length),
    );
  // S-46: each spec's review feedback (pins, comments, reviews), for the viewer.
  const feedbackSummary = () => Object.fromEntries(new Designs(store).list().map((s) => [s.spec, new Designs(store, "user").feedback(s.spec)]));
  let timer: ReturnType<typeof setTimeout> | undefined;
  // S-70: a join an agent's sandbox kept out of ~/.spill waits in the project until the app reads it.
  takeWaitingJoins(store);
  applyRenames(store);
  const watcher = watch(store.dir, { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => (takeWaitingJoins(store), onChange()), 80);
  });

  const json = (data: unknown, status = 200) => Response.json(data, { status });
  const user = () => new Board(store, "user");
  const act = async (req: Request, fn: (body: any) => unknown) => {
    try {
      const body = req.headers.get("content-type")?.includes("json") ? await req.json() : {};
      fn(body);
      return json({ ok: true });
    } catch (e) {
      return json({ error: (e as Error).message }, 400);
    }
  };

  // S-54 req 2: every API request that fails (4xx or 5xx) and every error a route throws goes to the
  // project's diagnostic log, with its route, card and error text.
  type Handler = (req: any) => Response | Promise<Response>;
  const wrap = (path: string, h: Handler): Handler => async (req) => {
    try {
      const res = await h(req);
      if (res.status >= 400 && path.startsWith("/api/") && path !== "/api/log") {
        const text = await res.clone().text();
        let message = text;
        try {
          message = JSON.parse(text).error ?? text;
        } catch {}
        writeLog(store, { source: "server", level: "error", what: `${req.method} ${new URL(req.url).pathname}`, card: req.params?.id ?? req.params?.spec, message: `${res.status} ${message}` });
      }
      return res;
    } catch (e) {
      writeLog(store, { source: "server", level: "error", what: `${req.method} ${new URL(req.url).pathname}`, card: req.params?.id ?? req.params?.spec, message: (e as Error).stack ?? String(e) });
      return json({ error: (e as Error).message }, 500);
    }
  };
  const logged = (routes: Record<string, any>) =>
    Object.fromEntries(
      Object.entries(routes).map(([path, r]) => [
        path,
        typeof r === "function" ? wrap(path, r) : r && typeof r === "object" && !(r instanceof Response) ? Object.fromEntries(Object.entries(r).map(([m, h]) => [m, wrap(path, h as Handler)])) : r,
      ]),
    );
  for (const ev of ["uncaughtException", "unhandledRejection"] as const)
    process.on(ev, (e: unknown) => writeLog(store, { source: "server", level: "error", what: ev, message: (e as Error)?.stack ?? String(e) }));

  // S-68 req 15: files sent with a discussion message are saved like message attachments (S-8)
  // and listed after the text, so the agent reads their paths with the message.
  const withFiles = (b: any): string => {
    const files: { name: string; data: string }[] = Array.isArray(b.files) ? b.files : [];
    const paths = files.map((f) => store.saveAttachment(String(f.name ?? "file"), Buffer.from(String(f.data ?? ""), "base64")));
    return `${String(b.text ?? "").trim()}${paths.length ? ` [attached: ${paths.join(", ")}]` : ""}`.trim();
  };
  const routes = logged({
      "/": () => asset("index.html", INDEX_HTML, "text/html;charset=utf-8"),
      "/app.css": () => asset("app.css", APP_CSS, "text/css;charset=utf-8"),
      "/richtext.css": () => new Response(RICH_CSS, { headers: { "content-type": "text/css;charset=utf-8" } }),
      "/logo.svg": () => asset("logo.svg", LOGO_SVG, "image/svg+xml"),
      "/app.js": async () => new Response(await bundle(), { headers: { "content-type": "text/javascript" } }),
      "/api/board": () => json({ project: store.config().project, ...agentNames(store), agents: Object.values(readStatuses(store)), tasks: store.tasks(), cards: store.all(), focus: store.focus(), checks: store.checks(), todos: store.todos(), files: store.files(), rejections: new Board(store, "user").rejections().map((r) => ({ id: r.card.id, reason: r.reason, at: r.at })), events: recentEvents(store), versions: Object.fromEntries(store.all().filter((c) => c.kind === "spec" && store.versions(c.id).length).map((c) => [c.id, new Board(store, "user").versions(c)])), messages: store.events().filter((e) => e.card === "-" && (e.action === "message" || e.action === "reply")), messageState: store.messageState(), root: dirname(store.dir), designs: designSummary(), feedback: feedbackSummary(), approvedDesigns: approvedSummary(), specVersions: Object.fromEntries(store.all().filter((c) => c.kind === "spec").map((c) => [c.id, new Board(store, "user").version(c)])), blank: new Board(store, "user").blank() }),
      // S-45: one artboard's HTML, for the spec viewer's previews and larger canvas.
      "/api/designs/:spec/:id": (req) => {
        const { spec, id } = req.params;
        if (!/^S-\d+$/.test(spec) || !/^ab-\d+$/.test(id)) return new Response("Not found", { status: 404 });
        const f = join(store.dir, "designs", spec, `${id}.html`);
        return existsSync(f) ? new Response(Bun.file(f), { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } }) : new Response("Not found", { status: 404 });
      },
      // S-46: review a spec's designs: feedback, pins, comments and replies.
      "/api/designs/:spec/feedback": (req) => {
        try {
          return json(new Designs(store, "user").feedback(req.params.spec));
        } catch (e) {
          return json({ error: (e as Error).message }, 400);
        }
      },
      // S-47: one approved snapshot of a spec's designs (read only).
      "/api/designs/:spec/approved/:hash": (req) => {
        const snap = new Designs(store).readSnapshot(req.params.hash);
        return snap ? json(snap) : json({ error: "Not found" }, 404);
      },
      "/api/designs/:spec/pin": { POST: (req) => act(req, (b) => new Designs(store, "user").pin({ spec: req.params.spec, artboard: b.artboard, x: b.x, y: b.y, text: b.text })) },
      "/api/designs/:spec/comment": { POST: (req) => act(req, (b) => new Designs(store, "user").note({ spec: req.params.spec, variant: b.variant, text: b.text })) },
      "/api/designs/:spec/reply": { POST: (req) => act(req, (b) => new Designs(store, "user").reply({ spec: req.params.spec, pin: b.pin, comment: b.comment, text: b.text })) },
      // S-46 req 15: change or drop an unsent note, and send the whole review at once.
      "/api/designs/:spec/unsent": { POST: (req) => act(req, (b) => new Designs(store, "user").editUnsent({ spec: req.params.spec, pin: b.pin, comment: b.comment, reply: b.reply, text: b.text, remove: !!b.remove })) },
      "/api/designs/:spec/send": { POST: (req) => act(req, () => new Designs(store, "user").sendReview(req.params.spec)) },
      // S-45: open (or bring forward) this spec's design window in the desktop app, or close it.
      "/api/designs-window": {
        POST: async (req) => {
          const b = await req.json().catch(() => ({}));
          if (!/^S-\d+$/.test(b.spec ?? "")) return json({ error: "Bad spec" }, 400);
          const view = b.view === "one" ? "one" : "board";
          const ok = await tellApp(["designs", dirname(store.dir), b.spec, view, clean(b.id), clean(b.snap)].join("\t"));
          return ok ? json({ ok: true }) : json({ error: "No Spill app" }, 404);
        },
      },
      "/api/designs-window/close": {
        POST: async (req) => {
          const b = await req.json().catch(() => ({}));
          if (!/^S-\d+$/.test(b.spec ?? "")) return json({ error: "Bad spec" }, 400);
          return (await tellApp(["close-designs", dirname(store.dir), b.spec].join("\t"))) ? json({ ok: true }) : json({ error: "No Spill app" }, 404);
        },
      },
      "/api/cards/:id/approve": {
        // S-29 v2: an alias of Build.
        POST: (req) => act(req, (b) => user().build({ id: req.params.id, note: b.note || undefined })),
      },
      // S-29: same as `spill build S-n`.
      "/api/cards/:id/build": {
        POST: (req) => act(req, () => user().build({ id: req.params.id })),
      },
      "/api/cards/:id/reject": {
        POST: (req) =>
          act(req, (b) => {
            if (!b.reason?.trim()) throw new Error("A reason is required to reject");
            user().setStatus({ id: req.params.id, status: "rejected", note: b.reason });
          }),
      },
      // S-5: same as `spill revert S-n [reason]`.
      "/api/cards/:id/revert": {
        POST: (req) => act(req, (b) => user().revert({ id: req.params.id, reason: b.reason })),
      },
      // S-1: a new spec while the window is in the background: the Spill app sends the notification
      // itself (src-tauri/src/mac.rs). A board open without the app sends none.
      "/api/notify": {
        POST: async (req: Request) => {
          const b = (await req.json().catch(() => ({}))) as { id?: string; title?: string; body?: string };
          if (!/^S-\d+$/.test(b.id ?? "")) return json({ error: "No spec to notify about" }, 400);
          const sent = await tellApp(["notify", dirname(store.dir), b.id, clean(b.title).slice(0, 120), clean(b.body).slice(0, 240)].join("\t"));
          return json({ ok: true, sent });
        },
      },
      // S-7: the project menu's "Open .spill folder".
      "/api/open-folder": {
        POST: (req) =>
          act(req, (body) => {
            // S-39: Settings > General reveals the project folder instead.
            const target = body?.what === "project" ? dirname(store.dir) : store.dir;
            if (process.platform === "darwin") Bun.spawn(["open", target]);
          }),
      },
      // S-69: on launch the app asks whether a newer version is out, and installs it on request.
      "/api/update": {
        GET: async () => {
          try {
            const r = await checkUpdate();
            return json({ current: VERSION, available: r ? { version: r.version, page: r.page, notes: r.notes } : null, installed: !!installedApp() });
          } catch (e) {
            return json({ current: VERSION, available: null, error: (e as Error).message });
          }
        },
        POST: async () => {
          try {
            const r = await checkUpdate();
            if (!r) return json({ error: `Spill ${VERSION} is the latest version` }, 400);
            // The board process's parent is the app: the swap waits for it to quit.
            return json({ ok: true, message: await installUpdate(r, process.ppid) });
          } catch (e) {
            return json({ error: (e as Error).message }, 400);
          }
        },
      },
      "/api/settings": {
        GET: () => json({ ...readSettings(), version: VERSION, cli: cliOnPath() }),
        POST: (req) =>
          act(req, (body) => {
            if (!THEMES.includes(body?.theme)) throw new Error("Theme must be system, light or dark");
            const dir = join(homedir(), ".spill");
            if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
            writeFileSync(settingsFile(), JSON.stringify({ ...readSettings(), theme: body.theme }, null, 2) + "\n");
          }),
      },
      // S-74: the connected agents and which one this project uses by default.
      // S-39 v2 req 9: the Settings Agents section adds, removes, tests and picks the project's default,
      // and sets how many specs may build at once (1 to 3, S-76 req 5).
      "/api/agents": {
        GET: () => {
          const agents = new Agents();
          // S-73: the sessions that joined this board, and the line that connects one.
          const root = dirname(store.dir);
          return json({ agents: agents.list(), names: agents.names(root), accents: ACCENTS, default: projectDefault(store) ?? agents.appDefault() ?? null, projectDefault: projectDefault(store) ?? null, parallel: parallelLimit(store), joined: agents.joinedTo(root), connectLine: connectLine(root) });
        },
        POST: async (req: Request) => {
          const b = (await req.json().catch(() => ({}))) as { action?: string; name?: string; command?: string; parallel?: number };
          const agents = new Agents();
          const root = dirname(store.dir);
          try {
            const name = String(b.name ?? "").trim();
            // S-39 v3: agents are added, tested and removed with `spill agent`, never from the page.
            // S-75 reqs 9, 13: the user's answer on a command an agent gave, and Try again.
            if (b.action === "allow" || b.action === "refuse") {
              const w = agents.names(root)[name]?.wake;
              if (!w || !("command" in w) || w.command.map(shq).join(" ") !== b.command) throw new Error("The command changed; look at it again");
              agents.allowWake(name, w.command, b.action === "allow", root);
            } else if (b.action === "retry") {
              const link = agents.names(root)[name]?.link;
              if (link) {
                const { error, why, missed, tries, taken, ...rest } = link;
                agents.setLink(name, { ...rest, state: "checking", step: "Sent", sent: new Date().toISOString(), again: true }, root);
              }
            }
            else if (b.action === "parallel") setParallelLimit(store, Number(b.parallel));
            else throw new Error("Unknown action");
            onChange();
            return json({ ok: true });
          } catch (e) {
            return json({ error: (e as Error).message }, 400);
          }
        },
      },
      // S-75: the user's Stop on the agent's current work.
      "/api/agent/stop": {
        POST: async (req: Request) => {
          const { agent } = (await req.json().catch(() => ({}))) as { agent?: string };
          return runner?.stop(agent) ? json({ ok: true }) : json({ error: `${agent ?? "The agent"} is not working` }, 400);
        },
      },
      // S-72: link the app's bundled spill into the PATH (only the installed app can).
      "/api/cli-link": {
        POST: async () => {
          const r = await askApp("link-cli");
          if (r.startsWith("ok")) return json({ ok: true });
          return json({ error: r.split("\t")[1] || "The Spill app did not answer" }, 400);
        },
      },
      // S-23: a board-level message to Claude.
      // S-8: files come as base64 and are saved under .spill/attachments/ first.
      "/api/message": {
        POST: (req) =>
          act(req, (b) => {
            const files: { name: string; data: string }[] = Array.isArray(b.files) ? b.files : [];
            const paths = files.map((f) => store.saveAttachment(String(f.name ?? "file"), Buffer.from(String(f.data ?? ""), "base64")));
            user().message(String(b.text ?? ""), paths, b.thread ? String(b.thread) : undefined);
          }),
      },
      // S-30: a saved message attachment, for thumbnails in thread cards.
      "/api/attachments/:name": (req) => {
        const name = req.params.name;
        if (!/^[\w.-]+$/.test(name) || name.startsWith(".")) return json({ error: "Bad name" }, 400);
        const f = Bun.file(join(store.dir, "attachments", name));
        return f.size ? new Response(f) : json({ error: "Not found" }, 404);
      },
      // S-22: the raw card file for the side sheet's File tab.
      "/api/cards/:id/file": (req) => {
        const id = req.params.id;
        if (!/^[A-Z]+-\d+$/.test(id)) return json({ error: "Bad id" }, 400);
        const f = Bun.file(join(store.cardsDir, `${id}.md`));
        return new Response(f, { headers: { "content-type": "text/plain; charset=utf-8" } });
      },
      // S-20: same as `spill answer Q-n text`.
      "/api/cards/:id/answer": {
        POST: (req) =>
          act(req, (b) => user().answer({ id: req.params.id, picks: Array.isArray(b.picks) ? b.picks.map(String) : undefined, text: b.text })),
      },
      // S-33: ask for an update to a done spec.
      "/api/cards/:id/update": {
        POST: (req) => act(req, (b) => user().requestUpdate({ id: req.params.id, text: withFiles(b) })),
      },
      "/api/cards/:id/discussion": (req) => {
        const id = req.params.id;
        if (!/^S-\d+$/.test(id) || !store.ids().includes(id)) return json({ error: "No such spec" }, 404);
        return json(discussion(store, id));
      },
      "/api/cards/:id/comment": {
        POST: (req) => act(req, (b) => user().comment({ id: req.params.id, text: withFiles(b) })),
      },
      // S-54 req 4-5: the board page's errors, failed fetches, shown errors and disabled clicks.
      "/api/log": {
        POST: (req) =>
          act(req, (b) => {
            const level = ["error", "warn", "info"].includes(b.level) ? b.level : "error";
            writeLog(store, { source: "ui", level, what: String(b.what ?? "page").slice(0, 120), card: typeof b.card === "string" && /^[A-Z]+-\d+$/.test(b.card) ? b.card : undefined, message: String(b.message ?? "") });
          }),
      },
  });

  // Exact segments win over :params (so /api/designs/S-1/feedback is not read as an artboard id).
  const table = Object.entries(routes)
    .map(([path, r]) => {
      const names: string[] = [];
      const re = new RegExp(`^${path.replace(/:(\w+)/g, (_, n) => (names.push(n), "([^/]+)"))}$`);
      return { re, names, r };
    })
    .sort((a, b) => a.names.length - b.names.length);
  return {
    async handle(req: Request): Promise<Response> {
      const path = new URL(req.url).pathname;
      for (const { re, names, r } of table) {
        const m = path.match(re);
        if (!m) continue;
        const h = typeof r === "function" ? r : r[req.method];
        if (!h) return new Response("Method not allowed", { status: 405 });
        (req as any).params = Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(m[i + 1])]));
        return h(req);
      }
      return new Response("Not found", { status: 404 });
    },
    close: () => (clearTimeout(timer), watcher.close()),
  };
}

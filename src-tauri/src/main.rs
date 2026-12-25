// The Spill app (S-36, D-22): one process holds a window per project. Each window shows its
// project's board, run by `spill board-pipe` (bun), which the app starts when the window opens and
// stops when it closes. S-71: nothing listens on a port; windows load spill://localhost/ and the
// app passes their requests to the board over its stdin and stdout (board.rs). `spill app` hands its folder to a running app over a Unix socket, or
// starts the app with the folder in SPILL_OPEN. Recent projects live in ~/.spill/recent, the
// windows to resume on the next launch in ~/.spill/session.
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

mod board;
mod mac;
use board::{Board, Event};
use mac::alert;

const RECENT_SHOWN: usize = 10;

struct Project {
    label: String,
    root: PathBuf,
    name: String,
    board: Arc<Board>,
}

// S-45: a spec's design viewer in a window of its own, tied to its project's window.
struct DesignWin {
    label: String,
    project: String,
    spec: String,
}

#[derive(Default)]
struct Windows {
    open: Vec<Project>,
    designs: Vec<DesignWin>,
    focused: Option<String>,
    next: u32,
}

#[derive(Default)]
struct AppState(Mutex<Windows>);

fn spill_home() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into())).join(".spill")
}

fn socket_path() -> PathBuf {
    spill_home().join("app.sock")
}

// A board has a config.json. ~/.spill, where the app keeps its own files, is not one.
fn has_board(dir: &Path) -> bool {
    dir.join(".spill").join("config.json").is_file()
}

// The folder holding a .spill board: `dir` itself or the nearest folder above it.
fn find_root(dir: &Path) -> Option<PathBuf> {
    let mut d = fs::canonicalize(dir).ok()?;
    loop {
        if has_board(&d) {
            return Some(d);
        }
        if !d.pop() {
            return None;
        }
    }
}

// The "project" field of .spill/config.json, or the folder name.
fn project_name(root: &Path) -> String {
    let fallback = || root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "Spill".into());
    let Ok(text) = fs::read_to_string(root.join(".spill").join("config.json")) else { return fallback() };
    let Some(at) = text.find("\"project\"") else { return fallback() };
    let rest = &text[at + 9..];
    let Some(open) = rest.find('"') else { return fallback() };
    let value = &rest[open + 1..];
    match value.find('"') {
        Some(end) if end > 0 => value[..end].to_string(),
        _ => fallback(),
    }
}

// ~/.spill/recent: one "seconds<TAB>name<TAB>path" line per project, most recent first.
fn read_recent() -> Vec<(String, PathBuf)> {
    let text = fs::read_to_string(spill_home().join("recent")).unwrap_or_default();
    text.lines()
        .filter_map(|l| {
            let mut parts = l.splitn(3, '\t');
            let (_, name, path) = (parts.next()?, parts.next()?, parts.next()?);
            Some((name.to_string(), PathBuf::from(path)))
        })
        .collect()
}

fn write_recent(lines: &[String]) {
    let _ = fs::create_dir_all(spill_home());
    let _ = fs::write(spill_home().join("recent"), lines.iter().map(|l| format!("{l}\n")).collect::<String>());
}

fn touch_recent(root: &Path, name: &str) {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let text = fs::read_to_string(spill_home().join("recent")).unwrap_or_default();
    let path = root.to_string_lossy();
    let mut lines = vec![format!("{now}\t{name}\t{path}")];
    lines.extend(text.lines().filter(|l| l.splitn(3, '\t').nth(2) != Some(&*path)).take(49).map(String::from));
    write_recent(&lines);
}

// ~/.spill/session: the project windows open now, in the order they opened, one
// "front<TAB>path" line each (front is 1 for the window in front). Written whenever a project
// window opens, is closed by hand, or comes to the front; never on quit, so Quit keeps the list
// and closing the last window by hand leaves it empty (S-36 reqs 8-9).
fn write_session(app: &AppHandle, closing: Option<&str>) {
    // Asked for before taking the lock, so the two are never held together.
    let shown = app.webview_windows();
    let state = app.state::<AppState>();
    let w = state.0.lock().unwrap();
    // A design window in front counts as its project's window.
    let front = w.focused.as_ref().map(|f| w.designs.iter().find(|d| &d.label == f).map(|d| d.project.clone()).unwrap_or_else(|| f.clone()));
    let text: String = w
        .open
        .iter()
        .filter(|p| Some(p.label.as_str()) != closing && shown.contains_key(&p.label))
        .map(|p| format!("{}\t{}\n", u8::from(front.as_deref() == Some(p.label.as_str())), p.root.display()))
        .collect();
    drop(w);
    let _ = fs::create_dir_all(spill_home());
    let _ = fs::write(spill_home().join("session"), text);
}

// The saved windows whose board still exists, in order, and which one was in front.
fn read_session() -> (Vec<PathBuf>, Option<PathBuf>) {
    let text = fs::read_to_string(spill_home().join("session")).unwrap_or_default();
    let mut roots = Vec::new();
    let mut front = None;
    for l in text.lines() {
        let Some((f, path)) = l.split_once('\t') else { continue };
        let root = PathBuf::from(path);
        if !has_board(&root) || roots.contains(&root) {
            continue;
        }
        if f == "1" {
            front = Some(root.clone());
        }
        roots.push(root);
    }
    (roots, front)
}

// Launch (S-36 reqs 9-11): open the project asked for, if any, and the saved windows, then bring
// the right one forward. With neither, open the most recent project, or ask for a folder.
fn restore(app: &AppHandle, asked: Option<PathBuf>) {
    let (saved, saved_front) = read_session();
    let asked_root = asked.as_ref().and_then(|d| find_root(d));
    if asked.is_none() && saved.is_empty() {
        match read_recent().into_iter().map(|(_, p)| p).find(|p| has_board(p)) {
            Some(p) => open_project(app, &p),
            None => on_menu(app, "open"),
        }
        return;
    }
    if let Some(dir) = &asked {
        open_project(app, dir);
    }
    for root in &saved {
        if Some(root) != asked_root.as_ref() {
            open_project(app, root);
        }
    }
    // Windows open as their boards start; wait for them, then focus the front one last.
    let Some(front) = asked_root.or(saved_front) else { return };
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(20) {
        let shown = app.webview_windows();
        let pending = {
            let state = app.state::<AppState>();
            let w = state.0.lock().unwrap();
            w.open.iter().any(|p| !shown.contains_key(&p.label))
        };
        if !pending {
            break;
        }
        thread::sleep(Duration::from_millis(100));
    }
    // A window just built can still take the focus as it is ordered in, so keep the front one
    // focused for a couple of seconds.
    let Some(label) = app.state::<AppState>().0.lock().unwrap().open.iter().find(|p| p.root == front).map(|p| p.label.clone()) else { return };
    for _ in 0..4 {
        thread::sleep(Duration::from_millis(500));
        if app.state::<AppState>().0.lock().unwrap().focused.as_deref() != Some(label.as_str()) {
            focus_window(app, &label);
        }
    }
}

// S-54: the project's diagnostic log, the same file the board writes (src/log.ts):
// $SPILL_LOG_DIR or ~/.spill/logs, named <project>-<FNV-1a hash of the project folder>.log.
const LOG_MAX: u64 = 2 * 1024 * 1024;

fn log_file(root: &Path) -> PathBuf {
    let dir = std::env::var("SPILL_LOG_DIR").map(PathBuf::from).unwrap_or_else(|_| spill_home().join("logs"));
    let mut name = String::new();
    for c in project_name(root).chars() {
        if c.is_ascii_alphanumeric() || "._-".contains(c) {
            name.push(c);
        } else if !name.ends_with('-') {
            name.push('-');
        }
    }
    let mut h: u32 = 0x811c9dc5;
    for b in root.to_string_lossy().as_bytes() {
        h = (h ^ u32::from(*b)).wrapping_mul(0x01000193);
    }
    dir.join(format!("{name}-{h:08x}.log"))
}

fn json_str(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

// The current time as ISO 8601 UTC, like JavaScript's toISOString.
fn now_iso() -> String {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let (secs, ms) = (d.as_secs() as i64, d.subsec_millis());
    let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{ms:03}Z", rem / 3600, rem / 60 % 60, rem % 60)
}

fn write_log(root: &Path, level: &str, what: &str, message: &str) {
    let f = log_file(root);
    if let Some(dir) = f.parent() {
        let _ = fs::create_dir_all(dir);
    }
    let message: String = if message.chars().count() > 2000 { message.chars().take(2000).collect::<String>() + "..." } else { message.to_string() };
    let line = format!("{{\"at\":{},\"source\":\"app\",\"level\":{},\"what\":{},\"message\":{}}}\n", json_str(&now_iso()), json_str(level), json_str(what), json_str(&message));
    if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(&f) {
        let _ = file.write_all(line.as_bytes());
    }
    // Past the cap, drop the oldest half.
    if fs::metadata(&f).map(|m| m.len() > LOG_MAX).unwrap_or(false) {
        if let Ok(text) = fs::read_to_string(&f) {
            let lines: Vec<&str> = text.lines().collect();
            let _ = fs::write(&f, lines[lines.len() / 2..].join("\n") + "\n");
        }
    }
}

// The bun that runs boards. `spill app` passes its own (SPILL_BUN); an app opened from the
// Dock or Finder gets a minimal PATH without bun, so look where bun is usually installed.
fn bun_path() -> String {
    if let Ok(b) = std::env::var("SPILL_BUN") {
        return b;
    }
    let home = std::env::var("HOME").unwrap_or_default();
    [format!("{home}/.bun/bin/bun"), "/opt/homebrew/bin/bun".into(), "/usr/local/bin/bun".into()]
        .into_iter()
        .find(|p| std::path::Path::new(p).exists())
        .unwrap_or_else(|| "bun".into())
}

// S-72: the installed app carries the spill binary in Contents/Resources/bin/spill; from a source
// checkout it runs src/cli.ts with bun.
fn bundled_spill() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let spill = exe.parent()?.parent()?.join("Resources").join("bin").join("spill");
    spill.is_file().then_some(spill)
}

// S-73 req 1: a spill command line with these arguments (the bundled binary, else bun and the source).
fn spill_command(args: &[&str]) -> Vec<String> {
    let mut cmd = match (std::env::var("SPILL_CLI").is_err()).then(bundled_spill).flatten() {
        Some(spill) => vec![spill.to_string_lossy().into()],
        None => vec![bun_path(), std::env::var("SPILL_CLI").unwrap_or_else(|_| concat!(env!("CARGO_MANIFEST_DIR"), "/../src/cli.ts").into())],
    };
    cmd.extend(args.iter().map(|a| a.to_string()));
    cmd
}

// S-73 req 1: New Project picks or creates a folder, gives it a board (what `spill setup` does) and
// opens it blank, on the chat box. A folder that already has a board just opens.
fn new_project(app: &AppHandle) {
    let Some(dir) = mac::choose_folder("Choose or create a folder for the new project") else { return };
    if !has_board(&dir) {
        let cmd = spill_command(&["setup", "--no-open", "--by-user"]);
        match Command::new(&cmd[0]).args(&cmd[1..]).current_dir(&dir).output() {
            Ok(out) if out.status.success() => {}
            Ok(out) => return alert("Could not set up the project", String::from_utf8_lossy(&out.stderr).trim()),
            Err(e) => return alert("Could not set up the project", &e.to_string()),
        }
    }
    open_project(app, &dir);
}

fn board_command() -> Vec<String> {
    if std::env::var("SPILL_CLI").is_err() {
        if let Some(spill) = bundled_spill() {
            return vec![spill.to_string_lossy().into(), "board-pipe".into()];
        }
    }
    let cli = std::env::var("SPILL_CLI").unwrap_or_else(|_| concat!(env!("CARGO_MANIFEST_DIR"), "/../src/cli.ts").into());
    vec![bun_path(), cli, "board-pipe".into()]
}

// S-72 req 3: put `spill` on the PATH as a link to the bundled binary: /usr/local/bin when it is
// writable, else ~/.local/bin.
fn link_cli() -> Result<PathBuf, String> {
    let spill = bundled_spill().ok_or("Only the installed Spill app can add spill to the PATH")?;
    let home = PathBuf::from(std::env::var("HOME").unwrap_or_default());
    let system = PathBuf::from("/usr/local/bin");
    let dir = if fs::metadata(&system).map(|m| !m.permissions().readonly()).unwrap_or(false) && fs::File::create(system.join(".spill-check")).map(|_| fs::remove_file(system.join(".spill-check"))).is_ok() {
        system
    } else {
        home.join(".local").join("bin")
    };
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let link = dir.join("spill");
    // Replace an earlier link, never a spill someone installed there as a file.
    match fs::symlink_metadata(&link) {
        Ok(m) if m.file_type().is_symlink() => fs::remove_file(&link).map_err(|e| format!("{}: {e}", link.display()))?,
        Ok(_) => return Err(format!("{} is already there and is not a link; remove it first", link.display())),
        Err(_) => {}
    }
    std::os::unix::fs::symlink(&spill, &link).map_err(|e| format!("{}: {e}", link.display()))?;
    Ok(link)
}

// On the installed app's first launch, offer to add spill to the PATH (once; Settings can do it later).
fn offer_cli_link(app: &AppHandle) {
    let marker = spill_home().join("cli-offered");
    if bundled_spill().is_none() || marker.exists() {
        return;
    }
    let _ = fs::create_dir_all(spill_home());
    let _ = fs::write(&marker, "");
    // On the first window once it is open, so the board opens while it waits for an answer.
    for _ in 0..200 {
        if !app.webview_windows().is_empty() {
            break;
        }
        thread::sleep(Duration::from_millis(100));
    }
    if mac::ask("Add the spill command to your PATH?", "Agents and your terminal use it to reach your boards.", &["Add", "Not now"]) == 0 {
        match link_cli() {
            Ok(link) => alert("spill is on your PATH", &format!("Linked {}. If your shell does not find it, add {} to your PATH.", link.display(), link.parent().map(|p| p.display().to_string()).unwrap_or_default())),
            Err(e) => alert("Could not add spill to the PATH", &e),
        }
    }
}

fn focus_window(app: &AppHandle, label: &str) {
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

// The windows that belong to a project: its own (p1) and its design windows (p1-S-3).
fn project_windows(app: &AppHandle, label: &str) -> Vec<tauri::WebviewWindow> {
    let prefix = format!("{label}-");
    app.webview_windows().into_iter().filter(|(l, _)| l == label || l.starts_with(&prefix)).map(|(_, w)| w).collect()
}

// Tell a project's windows about their board: "change", "down" or "up" (ui/main.ts spillBoard).
fn tell_windows(app: &AppHandle, label: &str, what: &str) {
    for w in project_windows(app, label) {
        let _ = w.eval(format!("window.spillBoard && window.spillBoard({what:?})"));
    }
}

// Open the board for `dir` in a new window, or bring its window forward if it is already open.
fn open_project(app: &AppHandle, dir: &Path) {
    let Some(root) = find_root(dir) else {
        alert("No Spill board here", &format!("{} has no Spill board, in it or above it.", dir.display()));
        return;
    };
    let name = project_name(&root);
    let state = app.state::<AppState>();
    let open = state.0.lock().unwrap().open.iter().find(|p| p.root == root).map(|p| p.label.clone());
    if let Some(label) = open {
        touch_recent(&root, &name);
        focus_window(app, &label);
        refresh_menu(app);
        return;
    }

    let main = app.clone();
    let board = Board::new(
        root.clone(),
        Arc::new(move |job| {
            let _ = main.run_on_main_thread(job);
        }),
    );
    let label = {
        let mut w = state.0.lock().unwrap();
        w.next += 1;
        let label = format!("p{}", w.next);
        w.open.push(Project { label: label.clone(), root: root.clone(), name: name.clone(), board: board.clone() });
        label
    };
    touch_recent(&root, &name);

    // The window opens when the board first says it is ready; a board that starts again later
    // tells the open window it is back.
    let (ready_tx, ready_rx) = std::sync::mpsc::channel::<()>();
    let ready_tx = Mutex::new(Some(ready_tx));
    let (app2, label2, root2) = (app.clone(), label.clone(), root.clone());
    let on = Arc::new(move |e: Event| match e {
        Event::Ready => match ready_tx.lock().unwrap().take() {
            Some(tx) => {
                let _ = tx.send(());
            }
            None => tell_windows(&app2, &label2, "up"),
        },
        Event::Change => tell_windows(&app2, &label2, "change"),
        Event::Down(why) => {
            write_log(&root2, "error", "board", &why);
            tell_windows(&app2, &label2, "down");
        }
        Event::Log(line) => {
            if !line.trim().is_empty() {
                write_log(&root2, "error", "board", &line);
            }
        }
    });
    if let Err(e) = board.start(board_command(), on) {
        close_project(app, &label);
        alert("Could not start the board", &format!("{}: {e}", root.display()));
        return;
    }

    let app = app.clone();
    thread::spawn(move || {
        if ready_rx.recv_timeout(Duration::from_secs(15)).is_err() {
            close_project(&app, &label);
            alert("Could not start the board", &format!("The board for {name} did not start."));
            if app.webview_windows().is_empty() {
                app.exit(1);
            }
            return;
        }
        // ?app tells the page it runs in the app, so design windows open natively (S-45).
        let url = "spill://localhost/?app=1".parse().expect("board url");
        let window = WebviewWindowBuilder::new(&app, &label, WebviewUrl::CustomProtocol(url))
            .title(format!("Spill: {name}"))
            .inner_size(1440.0, 960.0)
            .min_inner_size(900.0, 600.0);
        // The page's header doubles as the title bar; the traffic lights float over its left edge.
        #[cfg(target_os = "macos")]
        let window = window
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(tauri::LogicalPosition::new(18.0, 20.0));
        if let Err(e) = window.build() {
            close_project(&app, &label);
            alert("Could not open the window", &e.to_string());
            return;
        }
        write_session(&app, None);
        refresh_menu(&app);
    });
}

// Stop a window's board and forget the window. Its design windows close with it (S-45).
fn close_project(app: &AppHandle, label: &str) {
    let state = app.state::<AppState>();
    let mut w = state.0.lock().unwrap();
    let mut designs = Vec::new();
    let mut board = None;
    if let Some(i) = w.open.iter().position(|p| p.label == label) {
        let p = w.open.remove(i);
        board = Some(p.board);
        designs = w.designs.iter().filter(|d| d.project == label).map(|d| d.label.clone()).collect();
    }
    w.designs.retain(|d| d.label != label && d.project != label);
    if w.focused.as_deref() == Some(label) {
        w.focused = None;
    }
    drop(w);
    if let Some(b) = board {
        b.stop();
    }
    for d in designs {
        if let Some(win) = app.get_webview_window(&d) {
            let _ = win.close();
        }
    }
}

// S-45: open a spec's design window for the project at `root`, or bring it forward on the view asked for.
fn open_designs(app: &AppHandle, root: &Path, spec: &str, view: &str, id: &str, snap: &str) {
    let root = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let state = app.state::<AppState>();
    let Some((project, name)) = state.0.lock().unwrap().open.iter().find(|p| p.root == root).map(|p| (p.label.clone(), p.name.clone())) else {
        return;
    };
    let label = format!("{project}-{spec}");
    if let Some(win) = app.get_webview_window(&label) {
        let js = format!("window.spillDesigns && window.spillDesigns({view:?}, {id:?}, {snap:?})");
        let _ = win.eval(&js);
        focus_window(app, &label);
        return;
    }
    let mut url = format!("spill://localhost/?app=1&designs={spec}&view={view}");
    if !id.is_empty() {
        url += &format!("&id={id}");
    }
    if !snap.is_empty() {
        url += &format!("&snap={snap}");
    }
    let Ok(url) = url.parse() else { return };
    let built = WebviewWindowBuilder::new(app, &label, WebviewUrl::CustomProtocol(url))
        .title(format!("{spec} designs, {name}"))
        .inner_size(1280.0, 860.0)
        .min_inner_size(640.0, 420.0);
    // S-45 req 14: the viewer's bar is the title bar, one row; the traffic lights sit at its left.
    #[cfg(target_os = "macos")]
    let built = built
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(16.0, 26.0));
    let built = built.build();
    match built {
        Ok(_) => {
            state.0.lock().unwrap().designs.push(DesignWin { label, project, spec: spec.to_string() });
            refresh_menu(app);
        }
        Err(e) => alert("Could not open the designs", &e.to_string()),
    }
}

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let sep = || PredefinedMenuItem::separator(app);
    let app_menu = Submenu::with_items(
        app,
        "Spill",
        true,
        &[
            &PredefinedMenuItem::about(app, None, None)?,
            &sep()?,
            &MenuItem::with_id(app, "settings", "Settings...", true, Some("CmdOrCtrl+,"))?,
            &sep()?,
            &PredefinedMenuItem::services(app, None)?,
            &sep()?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &sep()?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;

    let recent = read_recent();
    let mut recent_items: Vec<Box<dyn IsMenuItem<tauri::Wry>>> = Vec::new();
    for (i, (name, path)) in recent.iter().take(RECENT_SHOWN).enumerate() {
        // Two projects with one name are told apart by their folder.
        let dup = recent.iter().take(RECENT_SHOWN).filter(|(n, _)| n == name).count() > 1;
        let text = if dup { format!("{name} ({})", path.display()) } else { name.clone() };
        recent_items.push(Box::new(MenuItem::with_id(app, format!("recent:{i}"), text, true, None::<&str>)?));
    }
    recent_items.push(Box::new(sep()?));
    recent_items.push(Box::new(MenuItem::with_id(app, "clear-recent", "Clear Menu", !recent.is_empty(), None::<&str>)?));
    let recent_refs: Vec<&dyn IsMenuItem<tauri::Wry>> = recent_items.iter().map(|b| b.as_ref()).collect();
    let file_menu = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &MenuItem::with_id(app, "new", "New Project...", true, Some("CmdOrCtrl+Shift+N"))?,
            &MenuItem::with_id(app, "open", "Open Project...", true, Some("CmdOrCtrl+O"))?,
            &Submenu::with_items(app, "Open Recent", true, &recent_refs)?,
            &sep()?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;

    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &sep()?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;

    let view_menu = Submenu::with_items(
        app,
        "View",
        true,
        &[&MenuItem::with_id(app, "reload", "Reload", true, Some("CmdOrCtrl+R"))?, &sep()?, &PredefinedMenuItem::fullscreen(app, None)?],
    )?;

    let state = app.state::<AppState>();
    let (windows, focused) = {
        let w = state.0.lock().unwrap();
        (w.open.iter().map(|p| (p.label.clone(), p.name.clone())).collect::<Vec<_>>(), w.focused.clone())
    };
    let mut window_items: Vec<Box<dyn IsMenuItem<tauri::Wry>>> =
        vec![Box::new(PredefinedMenuItem::minimize(app, None)?), Box::new(PredefinedMenuItem::maximize(app, None)?)];
    if !windows.is_empty() {
        window_items.push(Box::new(sep()?));
    }
    let designs: Vec<(String, String, String)> = state.0.lock().unwrap().designs.iter().map(|d| (d.label.clone(), d.project.clone(), d.spec.clone())).collect();
    for (label, name) in &windows {
        let on = focused.as_deref() == Some(label.as_str());
        window_items.push(Box::new(CheckMenuItem::with_id(app, format!("win:{label}"), name, true, on, None::<&str>)?));
        // S-45: a project's design windows sit under it.
        for (dl, _, spec) in designs.iter().filter(|(_, p, _)| p == label) {
            let on = focused.as_deref() == Some(dl.as_str());
            window_items.push(Box::new(CheckMenuItem::with_id(app, format!("win:{dl}"), format!("    {spec} designs"), true, on, None::<&str>)?));
        }
    }
    let window_refs: Vec<&dyn IsMenuItem<tauri::Wry>> = window_items.iter().map(|b| b.as_ref()).collect();
    let window_menu = Submenu::with_items(app, "Window", true, &window_refs)?;

    Menu::with_items(app, &[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu])
}

fn refresh_menu(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Ok(menu) = build_menu(&handle) {
            let _ = handle.set_menu(menu);
        }
    });
}

fn on_menu(app: &AppHandle, id: &str) {
    match id {
        "new" => {
            let app = app.clone();
            thread::spawn(move || new_project(&app));
        }
        "open" => {
            let app = app.clone();
            thread::spawn(move || {
                if let Some(dir) = mac::choose_folder("Open a Spill project") {
                    open_project(&app, &dir);
                }
            });
        }
        "clear-recent" => {
            write_recent(&[]);
            refresh_menu(app);
        }
        "reload" => {
            let focused = app.state::<AppState>().0.lock().unwrap().focused.clone();
            if let Some(w) = focused.and_then(|l| app.get_webview_window(&l)) {
                let _ = w.eval("location.reload()");
            }
        }
        // S-39: the board UI owns the Settings panel; the menu just opens it in the focused window.
        "settings" => {
            let focused = app.state::<AppState>().0.lock().unwrap().focused.clone();
            if let Some(w) = focused.and_then(|l| app.get_webview_window(&l)) {
                let _ = w.eval("window.spillSettings && window.spillSettings()");
            }
        }
        _ => {
            if let Some(i) = id.strip_prefix("recent:").and_then(|i| i.parse::<usize>().ok()) {
                if let Some((_, path)) = read_recent().get(i).cloned() {
                    let app = app.clone();
                    thread::spawn(move || open_project(&app, &path));
                }
            } else if let Some(label) = id.strip_prefix("win:") {
                focus_window(app, label);
                // A click toggles the check; redraw it to match the window that is in front.
                refresh_menu(app);
            }
        }
    }
}

// S-1 req 6: a notification was clicked: its project's window comes forward (opening if it was closed)
// and shows the spec, as Show in the board's own notice does.
fn open_spec(app: &AppHandle, root: PathBuf, spec: String) {
    open_project(app, &root);
    let root = fs::canonicalize(&root).unwrap_or(root);
    for _ in 0..200 {
        let label = app.state::<AppState>().0.lock().unwrap().open.iter().find(|p| p.root == root).map(|p| p.label.clone());
        let Some(label) = label else { return };
        if let Some(w) = app.get_webview_window(&label) {
            // A window that just opened is still loading its page.
            let _ = w.eval(format!("(function f(n) {{ if (window.spillShow && window.spillShow({spec:?})) return; if (n) setTimeout(f, 200, n - 1); }})(100)"));
            return;
        }
        thread::sleep(Duration::from_millis(100));
    }
}

// `spill app` in another folder sends "open<TAB>dir" here.
fn listen(app: AppHandle) {
    let path = socket_path();
    let _ = fs::create_dir_all(spill_home());
    let _ = fs::remove_file(&path);
    let listener = match UnixListener::bind(&path) {
        Ok(l) => l,
        // Without the socket, `spill app` elsewhere starts its own app instead of adding a window.
        Err(e) => return eprintln!("spill: cannot listen on {}: {e}", path.display()),
    };
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let mut line = String::new();
            // A caller that says nothing must not hold up the ones after it.
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            if BufReader::new(&stream).read_line(&mut line).is_err() {
                continue;
            }
            let parts: Vec<String> = line.trim_end_matches(['\r', '\n']).split('\t').map(String::from).collect();
            let arg = |i: usize| parts.get(i).cloned().unwrap_or_default();
            match parts.first().map(String::as_str) {
                // Another launch asks whether this app is alive: only the main thread can say so.
                Some("ping") => {
                    let (app, stream) = (app.clone(), stream);
                    thread::spawn(move || {
                        let handle = app.clone();
                        let _ = app.run_on_main_thread(move || {
                            let _ = (&stream).write_all(b"ok\n");
                            let front = handle.state::<AppState>().0.lock().unwrap().focused.clone();
                            if let Some(l) = front {
                                focus_window(&handle, &l);
                            }
                        });
                    });
                }
                Some("open") => {
                    let dir = PathBuf::from(if arg(1).is_empty() { ".".into() } else { arg(1) });
                    let _ = (&stream).write_all(b"ok\n");
                    let app = app.clone();
                    thread::spawn(move || open_project(&app, &dir));
                }
                // S-45: a board page asks for its spec's design window: designs<TAB>root<TAB>spec<TAB>view<TAB>id<TAB>snap.
                Some("designs") => {
                    let root = PathBuf::from(arg(1));
                    let known = fs::canonicalize(&root).ok().is_some_and(|r| app.state::<AppState>().0.lock().unwrap().open.iter().any(|p| p.root == r));
                    let _ = (&stream).write_all(if known { b"ok\n" } else { b"no\n" });
                    if known {
                        let app = app.clone();
                        let (spec, view, id, snap) = (arg(2), arg(3), arg(4), arg(5));
                        thread::spawn(move || open_designs(&app, &root, &spec, &view, &id, &snap));
                    }
                }
                // S-1: a board page has a new spec to tell about: notify<TAB>root<TAB>spec<TAB>title<TAB>body.
                Some("notify") => {
                    let root = fs::canonicalize(arg(1)).unwrap_or_default();
                    let known = app.state::<AppState>().0.lock().unwrap().open.iter().any(|p| p.root == root);
                    let _ = (&stream).write_all(if known { b"ok\n" } else { b"no\n" });
                    if known {
                        let log = root.clone();
                        mac::notify(&root, &arg(2), &arg(3), &arg(4), move |e| write_log(&log, "warn", "notification", &e));
                    }
                }
                // S-72: Settings asks for spill on the PATH.
                Some("link-cli") => {
                    let reply = match link_cli() {
                        Ok(link) => format!("ok\t{}\n", link.display()),
                        Err(e) => format!("no\t{e}\n"),
                    };
                    let _ = (&stream).write_all(reply.as_bytes());
                }
                Some("close-designs") => {
                    let root = fs::canonicalize(arg(1)).unwrap_or_default();
                    let label = app.state::<AppState>().0.lock().unwrap().open.iter().find(|p| p.root == root).map(|p| format!("{}-{}", p.label, arg(2)));
                    let _ = (&stream).write_all(if label.is_some() { b"ok\n" } else { b"no\n" });
                    if let Some(win) = label.and_then(|l| app.get_webview_window(&l)) {
                        let _ = win.close();
                    }
                }
                _ => {}
            }
        }
    });
}

fn main() {
    // `spill app` names its folder in SPILL_OPEN; a launch from the Dock, Finder or Spotlight names
    // none and resumes the saved windows (S-36). A second launch hands its folder to the running
    // app and quits.
    let asked = std::env::var("SPILL_OPEN").ok().map(PathBuf::from);
    if let Ok(mut s) = UnixStream::connect(socket_path()) {
        let Some(dir) = &asked else {
            // Nothing to hand over: bring the running app forward, or say why nothing opens.
            let _ = s.set_read_timeout(Some(Duration::from_secs(4)));
            let mut answer = String::new();
            let alive = s.write_all(b"ping\n").is_ok() && BufReader::new(&s).read_line(&mut answer).is_ok() && answer.starts_with("ok");
            if !alive {
                alert("Another copy of Spill is open and isn't answering", "Force quit it (Cmd+Option+Esc), then open Spill again. Your boards are saved.");
            }
            return;
        };
        if s.write_all(format!("open\t{}\t\n", dir.display()).as_bytes()).is_ok() {
            return;
        }
    }

    tauri::Builder::default()
        .manage(AppState::default())
        // S-71: every window request goes to its project's board process, over its pipe.
        .register_asynchronous_uri_scheme_protocol("spill", |ctx, req, responder| {
            let project = ctx.webview_label().split('-').next().unwrap_or("").to_string();
            let board = ctx.app_handle().state::<AppState>().0.lock().unwrap().open.iter().find(|p| p.label == project).map(|p| p.board.clone());
            match board {
                Some(b) => b.request(req, responder),
                None => responder.respond(tauri::http::Response::builder().status(404).body(b"No board for this window".to_vec()).unwrap()),
            }
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            app.set_menu(build_menu(&handle)?)?;
            app.on_menu_event(|app, event| on_menu(app, event.id().as_ref()));
            mac::start(&handle, open_spec);
            listen(handle.clone());
            let offer = handle.clone();
            thread::spawn(move || offer_cli_link(&offer));
            thread::spawn(move || restore(&handle, asked));
            Ok(())
        })
        .on_window_event(|window, event| {
            let app = window.app_handle();
            match event {
                WindowEvent::Focused(true) => {
                    app.state::<AppState>().0.lock().unwrap().focused = Some(window.label().to_string());
                    write_session(app, None);
                    refresh_menu(app);
                }
                // Closed by hand (not by Quit): drop it from the saved windows.
                WindowEvent::CloseRequested { .. } => write_session(app, Some(window.label())),
                WindowEvent::Destroyed => {
                    close_project(app, window.label());
                    refresh_menu(app);
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Spill")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                let state = app.state::<AppState>();
                let w = state.0.lock().unwrap();
                for p in w.open.iter() {
                    p.board.stop();
                }
                let _ = fs::remove_file(socket_path());
            }
        });
}

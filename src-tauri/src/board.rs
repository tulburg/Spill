// S-71: one board process per open project (`spill board-pipe`, bun), reached over its stdin and
// stdout instead of a port. Windows load spill://localhost/ and every request they make goes down
// the pipe as one line (see src/pipe.ts for the format); the answers come back by id. When the
// board files change the process says so and the app tells that project's windows. If the process
// exits while its window is open, the app starts it again.
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use tauri::http::{Request, Response};
use tauri::UriSchemeResponder;

// Runs a job on the app's main thread without waiting for it.
pub type OnMain = Arc<dyn Fn(Box<dyn FnOnce() + Send>) + Send + Sync>;

// A board that says nothing for this long, though asked, is stuck and gets restarted. (Instant does not
// run while the Mac sleeps.)
const SILENT: Duration = Duration::from_secs(30);

pub struct Board {
    on_main: OnMain,
    pub root: PathBuf,
    child: Mutex<Option<Child>>,
    // Lines for the board's stdin; a thread of their own writes them, so a full pipe never holds up
    // the main thread.
    stdin: Mutex<Option<Sender<String>>>,
    pending: Mutex<HashMap<u64, UriSchemeResponder>>,
    next: AtomicU64,
    pub closed: AtomicBool,
}

// What the board process tells the app, besides answers.
pub enum Event {
    Ready,
    Change,
    Down(String),
    // A line the process wrote to stderr.
    Log(String),
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn b64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            out.push(if i <= c.len() { B64[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

pub fn b64_decode(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    let (mut acc, mut bits) = (0u32, 0);
    for b in s.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => continue,
        };
        acc = acc << 6 | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    out
}

// Every request gets an answer, or its page would wait forever: a status or type that can't be sent
// becomes a plain 500.
fn response(status: u16, kind: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder().status(status).header("content-type", kind).header("cache-control", "no-store").body(body).unwrap_or_else(|_| {
        let mut r = Response::new(b"The board sent an answer that can't be shown".to_vec());
        *r.status_mut() = tauri::http::StatusCode::INTERNAL_SERVER_ERROR;
        r
    })
}

impl Board {
    pub fn new(root: PathBuf, on_main: OnMain) -> Arc<Board> {
        Arc::new(Board { on_main, root, child: Mutex::new(None), stdin: Mutex::new(None), pending: Mutex::new(HashMap::new()), next: AtomicU64::new(1), closed: AtomicBool::new(false) })
    }

    // Start the process and a thread that reads its answers and events. `on` gets every event;
    // after Down, the board starts again on its own unless it was closed.
    pub fn start(self: &Arc<Board>, cmd: Vec<String>, on: Arc<dyn Fn(Event) + Send + Sync>) -> Result<(), String> {
        // S-36 v3 (D-60): its own process group, so stopping the group of whatever started the app
        // (a terminal or a Claude session closing) does not stop the board too.
        let mut child = Command::new(&cmd[0])
            .args(&cmd[1..])
            .current_dir(&self.root)
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;
        let out = child.stdout.take().ok_or("no stdout")?;
        let err = child.stderr.take();
        let mut stdin = child.stdin.take().ok_or("no stdin")?;
        let (tx, rx) = channel::<String>();
        thread::spawn(move || {
            for line in rx {
                if stdin.write_all(line.as_bytes()).and_then(|_| stdin.flush()).is_err() {
                    break;
                }
            }
        });
        *self.stdin.lock().unwrap() = Some(tx);
        let pid = child.id();
        *self.child.lock().unwrap() = Some(child);
        // When the process last said anything; None once it is gone.
        let heard = Arc::new(Mutex::new(Some(Instant::now())));
        self.watch(pid, heard.clone(), on.clone());
        let board = self.clone();
        let on2 = on.clone();
        if let Some(err) = err {
            thread::spawn(move || {
                for line in BufReader::new(err).lines().map_while(Result::ok) {
                    on2(Event::Log(line));
                }
            });
        }
        thread::spawn(move || {
            let mut lines = BufReader::new(out);
            let mut line = String::new();
            loop {
                line.clear();
                match lines.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => *heard.lock().unwrap() = Some(Instant::now()),
                }
                let mut parts = line.trim_end_matches(['\r', '\n']).splitn(4, '\t');
                let head = parts.next().unwrap_or("");
                if head == "event" {
                    match parts.next() {
                        Some("ready") => on(Event::Ready),
                        Some("change") => on(Event::Change),
                        _ => {}
                    }
                    continue;
                }
                let Ok(id) = head.parse::<u64>() else { continue };
                let status = parts.next().and_then(|s| s.parse::<u16>().ok()).unwrap_or(500);
                let kind = parts.next().unwrap_or("").to_string();
                let body = b64_decode(parts.next().unwrap_or(""));
                if let Some(r) = board.take(id) {
                    board.reply(r, status, &kind, body);
                }
            }
            *heard.lock().unwrap() = None;
            // The process is gone: fail what it never answered, then start it again.
            // Taken out first: the lock must not be held while waiting for the process to end.
            let child = board.child.lock().unwrap().take();
            let status = child.map(|mut c| c.wait().map(|s| s.to_string()).unwrap_or_default()).unwrap_or_default();
            *board.stdin.lock().unwrap() = None;
            let left: Vec<_> = board.pending.lock().unwrap().drain().map(|(_, r)| r).collect();
            for r in left {
                board.reply(r, 503, "text/plain", b"The board is restarting".to_vec());
            }
            if board.closed.load(Ordering::SeqCst) {
                return;
            }
            on(Event::Down(format!("board process exited unexpectedly ({status}); starting it again")));
            thread::sleep(Duration::from_millis(500));
            while !board.closed.load(Ordering::SeqCst) {
                match board.start(cmd.clone(), on.clone()) {
                    Ok(()) => {
                        // Closed while it was starting: don't leave the new process behind.
                        if board.closed.load(Ordering::SeqCst) {
                            board.stop();
                        }
                        return;
                    }
                    Err(e) => on(Event::Down(format!("could not start the board again: {e}"))),
                }
                thread::sleep(Duration::from_secs(2));
            }
        });
        Ok(())
    }

    // A stuck board would leave its windows waiting forever. Ask it for a sign of life (any line gets
    // an answer, with id 0) and end it when it stays silent; the reader thread then starts it again.
    fn watch(self: &Arc<Board>, pid: u32, heard: Arc<Mutex<Option<Instant>>>, on: Arc<dyn Fn(Event) + Send + Sync>) {
        let board = Arc::downgrade(self);
        thread::spawn(move || loop {
            thread::sleep(SILENT / 3);
            let Some(last) = *heard.lock().unwrap() else { return };
            let Some(board) = board.upgrade() else { return };
            if last.elapsed() > SILENT {
                on(Event::Log(format!("the board said nothing for {} seconds; restarting it", last.elapsed().as_secs())));
                if let Some(c) = board.child.lock().unwrap().as_mut().filter(|c| c.id() == pid) {
                    let _ = c.kill();
                }
                return;
            }
            if let Some(s) = board.stdin.lock().unwrap().as_ref() {
                let _ = s.send("ping\n".into());
            };
        });
    }

    // Answer a request on the main thread. WebKit makes any other thread wait for the main one here,
    // and a thread that waits for the main thread while the main thread waits for it freezes the app.
    fn reply(&self, r: UriSchemeResponder, status: u16, kind: &str, body: Vec<u8>) {
        let res = response(status, kind, body);
        (self.on_main)(Box::new(move || r.respond(res)));
    }

    // Take a waiting request off the list, releasing the lock before the caller replies.
    fn take(&self, id: u64) -> Option<UriSchemeResponder> {
        self.pending.lock().unwrap().remove(&id)
    }

    // Send a window's request down the pipe; the reader thread answers it.
    pub fn request(&self, req: Request<Vec<u8>>, r: UriSchemeResponder) {
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let kind = req.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").replace(['\t', '\n'], " ");
        let line = format!("{id}\t{}\t{}\t{kind}\t{}\n", req.method(), req.uri(), b64_encode(req.body()));
        self.pending.lock().unwrap().insert(id, r);
        let sent = self.stdin.lock().unwrap().as_ref().is_some_and(|s| s.send(line).is_ok());
        if !sent {
            if let Some(r) = self.take(id) {
                self.reply(r, 503, "text/plain", b"The board is restarting".to_vec());
            }
        }
    }

    pub fn stop(&self) {
        self.closed.store(true, Ordering::SeqCst);
        *self.stdin.lock().unwrap() = None;
        // Windows close on the main thread, so a slow exit is waited for on another one.
        let child = self.child.lock().unwrap().take();
        if let Some(mut c) = child {
            let _ = c.kill();
            thread::spawn(move || c.wait());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_bad_answer_is_still_an_answer() {
        assert_eq!(response(200, "text/html", vec![]).status(), 200);
        assert_eq!(response(200, "bad\u{1}type", vec![]).status(), 500);
        assert_eq!(response(0, "text/html", vec![]).status(), 500);
    }
    #[test]
    fn base64_round_trips() {
        for s in ["", "a", "ab", "abc", "abcd", "hello world\n\t{\"x\":1}"] {
            assert_eq!(b64_decode(&b64_encode(s.as_bytes())), s.as_bytes());
        }
        assert_eq!(b64_encode(b"abcd"), "YWJjZA==");
    }
}

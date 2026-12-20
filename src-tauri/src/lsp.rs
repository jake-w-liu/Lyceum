// Generic LSP server bridge (M9): JSON-RPC 2.0 over stdio.
//
// Each session spawns a language server with piped stdin/stdout. A reader
// thread frames stdout bytes ("Content-Length: N\r\n\r\n<body>") via an
// `LspDecoder` and emits each body as a Tauri event (`lsp:message:<id>`); an
// exit event (`lsp:exit:<id>`) fires on EOF. Sends and stops are plain
// commands. Sessions live in Tauri-managed state.

use std::collections::HashMap;
use std::env;
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::path_access::{self, PathAccessManager};

/// Monotonic generation stamp for sessions. The reader thread only removes its
/// own session from the map when the stored generation still matches, so a new
/// server that reused the same id is never torn down by a stale reader.
static SESSION_GEN: AtomicU64 = AtomicU64::new(0);

/// Upper bound on a single LSP message body. A larger declared `Content-Length`
/// is treated as a desync/protocol error rather than buffered unboundedly.
const MAX_CONTENT_LENGTH: usize = 16 * 1024 * 1024;

/// At most this many framed messages may queue for a session's writer thread.
/// Kept small because Lyceum syncs whole documents (`contentChanges: [{ text }]`),
/// so one entry can be the size of the edited file.
const INPUT_QUEUE_CAPACITY: usize = 64;
/// At most this many complete server messages may wait in Tauri/WebView. A
/// single message is capped separately by `MAX_CONTENT_LENGTH`.
const MAX_IN_FLIGHT_OUTPUT_MESSAGES: usize = 4;

// A stalled pipe must not hold 64 entire documents. Allow a single
// larger body on an empty pipe (JSON escaping can expand a 50 MiB file).
const INPUT_BYTE_BUDGET: usize = 64 * 1024 * 1024;

#[derive(Clone)]
struct LspInput {
    tx: std::sync::mpsc::SyncSender<QueuedBody>,
    bytes: Arc<AtomicUsize>,
}

struct QueuedBody {
    body: String,
    bytes: Arc<AtomicUsize>,
}

impl Drop for QueuedBody {
    fn drop(&mut self) {
        // Also releases the reservation on a failed send or broken pipe.
        self.bytes
            .fetch_sub(self.body.capacity(), Ordering::Relaxed);
    }
}

fn lsp_input_channel() -> (LspInput, std::sync::mpsc::Receiver<QueuedBody>) {
    let (tx, rx) = std::sync::mpsc::sync_channel(INPUT_QUEUE_CAPACITY);
    (
        LspInput {
            tx,
            bytes: Arc::default(),
        },
        rx,
    )
}

fn enqueue_lsp_input(input: &LspInput, body: String) -> Result<(), String> {
    const FULL: &str = "lsp server input queue full";
    let size = body.capacity();
    input
        .bytes
        .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |used| {
            if used == 0 || size <= INPUT_BYTE_BUDGET.saturating_sub(used) {
                used.checked_add(size)
            } else {
                None
            }
        })
        .map_err(|_| FULL.to_string())?;
    input
        .tx
        .try_send(QueuedBody {
            body,
            bytes: input.bytes.clone(),
        })
        .map_err(|error| match error {
            std::sync::mpsc::TrySendError::Full(_) => FULL.to_string(),
            std::sync::mpsc::TrySendError::Disconnected(_) => "lsp server input closed".to_string(),
        })
}

// A persistent small buffer coalesces header writes. Large bodies pass through
// directly, without creating a second, framed copy of the JSON string.
fn write_message(writer: &mut impl Write, body: &str) -> std::io::Result<()> {
    write!(writer, "Content-Length: {}\r\n\r\n", body.len())?;
    writer.write_all(body.as_bytes())?;
    writer.flush()
}

/// Own the server's stdin on a dedicated thread and drain the queue in order.
/// Order is part of the protocol — a didChange must never overtake its didOpen —
/// so there is exactly one consumer. Exits when the session (and with it the
/// sender) is dropped, or when the pipe write fails because the server is gone.
fn spawn_lsp_writer(
    stdin: Box<dyn Write + Send>,
    rx: std::sync::mpsc::Receiver<QueuedBody>,
) -> std::io::Result<()> {
    std::thread::Builder::new()
        .name("lyceum-lsp-write".to_string())
        .spawn(move || {
            let mut stdin = std::io::BufWriter::new(stdin);
            while let Ok(message) = rx.recv() {
                if write_message(&mut stdin, &message.body).is_err() {
                    break;
                }
            }
        })
        .map(|_| ())
}

/// Frame a JSON-RPC body with an LSP `Content-Length` header.
#[cfg(test)]
fn encode_message(body: &str) -> Vec<u8> {
    let mut bytes = Vec::new();
    write_message(&mut bytes, body).unwrap();
    bytes
}

/// Incremental decoder for LSP `Content-Length`-framed messages over a stream.
#[derive(Default)]
pub struct LspDecoder {
    buf: Vec<u8>,
}

impl LspDecoder {
    /// Append freshly read bytes to the internal buffer.
    pub fn push(&mut self, data: &[u8]) {
        self.buf.extend_from_slice(data);
    }

    /// Pop the next complete frame's body, or `None` if one is not yet buffered.
    pub fn next_message(&mut self) -> Option<String> {
        const MAX_HEADER: usize = 64 * 1024;
        const SEP: &[u8] = b"\r\n\r\n";
        let mut cursor = 0;
        // Skip invalid blocks iteratively and compact once, even if the peer
        // sent thousands of empty headers together.
        loop {
            let data = &self.buf[cursor..];
            let Some(end) = data.windows(SEP.len()).position(|w| w == SEP) else {
                if data.len() > MAX_HEADER {
                    self.buf = Vec::new();
                } else {
                    self.buf.drain(..cursor);
                }
                return None;
            };
            if end > MAX_HEADER {
                self.buf = Vec::new();
                return None;
            }
            let start = cursor + end + SEP.len();
            let length = String::from_utf8_lossy(&data[..end])
                .lines()
                .find_map(|line| {
                    let (key, value) = line.split_once(':')?;
                    if key.trim().eq_ignore_ascii_case("Content-Length") {
                        value.trim().parse::<usize>().ok()
                    } else {
                        None
                    }
                });
            let Some(length) = length else {
                cursor = start;
                continue;
            };
            if length > MAX_CONTENT_LENGTH {
                self.buf = Vec::new();
                return None;
            }
            let body_end = start + length;
            if self.buf.len() < body_end {
                self.buf.drain(..cursor);
                return None;
            }
            // The reader delivers 4 KiB chunks. For a large complete frame
            // transfer its allocation to the event and keep just the small
            // suffix. Avoid allocating another multi-MiB copy of the body.
            if length > MAX_HEADER && self.buf.len() - body_end < MAX_HEADER {
                let tail = self.buf.split_off(body_end);
                let mut bytes = std::mem::replace(&mut self.buf, tail);
                bytes.drain(..start);
                return Some(
                    String::from_utf8(bytes)
                        .unwrap_or_else(|err| String::from_utf8_lossy(err.as_bytes()).into_owned()),
                );
            }
            let body = String::from_utf8_lossy(&self.buf[start..body_end]).into_owned();
            self.buf.drain(..body_end);
            if self.buf.capacity() > MAX_HEADER && self.buf.len() < MAX_HEADER {
                self.buf.shrink_to_fit();
            }
            return Some(body);
        }
    }
}

struct LspSession {
    // Messages are handed to a per-session writer thread rather than written
    // inline. Tauri runs non-async commands on the thread that received the IPC
    // message — the UI thread on macOS — and Lyceum syncs whole documents, so a
    // single didChange on a large file can exceed the 64 KiB pipe buffer: any
    // server that paused reading would freeze the window mid-keystroke.
    input: LspInput,
    output_flow: Arc<crate::output_flow::OutputFlow>,
    child: crate::julia::OwnedRun,
    gen: u64,
}

/// Servers are app-global but ids are generated per window, so the map is
/// keyed by `"<window label>:<id>"` to keep windows from colliding.
fn session_key(window: &tauri::Window, id: &str) -> String {
    format!("{}:{}", window.label(), id)
}

#[derive(Default)]
pub struct LspManager {
    servers: Mutex<HashMap<String, LspSession>>,
    teardowns: crate::julia::TeardownTracker,
}

impl LspManager {
    /// Kill and reap every running language server. Called on app exit so no
    /// server subprocess is orphaned when Lyceum quits.
    pub fn shutdown_all(&self) {
        let removed: Vec<LspSession> = {
            let mut servers = self
                .servers
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            servers.drain().map(|(_, session)| session).collect()
        };
        for session in removed {
            session.output_flow.cancel();
            crate::julia::terminate_owned_child(&session.child);
            let _ = crate::julia::wait_owned_child(&session.child);
        }
        self.teardowns.shutdown_and_join();
    }

    /// Kill and reap every server belonging to one window (called when it is
    /// destroyed), mirroring `lsp_stop` for each entry. Entries are removed under
    /// the lock; the blocking kill+wait is then handed to a detached thread.
    pub fn stop_servers_for_window(&self, label: &str) {
        let prefix = format!("{label}:");
        let removed: Vec<LspSession> = {
            let mut servers = self
                .servers
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let keys: Vec<String> = servers
                .keys()
                .filter(|key| key.starts_with(&prefix))
                .cloned()
                .collect();
            keys.iter().filter_map(|key| servers.remove(key)).collect()
        };
        if removed.is_empty() {
            return;
        }
        // Reap OFF the caller's thread. This runs in the window `Destroyed`
        // handler, which Tauri dispatches synchronously on the main event-loop
        // (UI) thread; owned termination + reap blocks until the server exits —
        // up to the ~2s SIGKILL-escalation delay for a server that ignores
        // SIGTERM — and doing that inline would freeze every window for that span.
        // The entries are already removed from the map, so no other window's LSP
        // command can observe or race them.
        self.teardowns.spawn(move || {
            for session in removed {
                session.output_flow.cancel();
                crate::julia::terminate_owned_child(&session.child);
                // Reap so the exited server does not linger as a zombie process.
                let _ = crate::julia::wait_owned_child(&session.child);
            }
        });
    }
}

/// Spawn a language server, streaming its framed stdout messages to the frontend.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspStartRequest {
    id: String,
    server_id: String,
    cwd: Option<String>,
    julia_path: Option<String>,
}

#[tauri::command]
pub fn lsp_start(
    app: AppHandle,
    window: tauri::Window,
    state: State<LspManager>,
    access: State<'_, PathAccessManager>,
    request: LspStartRequest,
) -> Result<(), String> {
    let LspStartRequest {
        id,
        server_id,
        cwd,
        julia_path,
    } = request;
    let key = session_key(&window, &id);
    let (command, args) = lsp_command(&server_id, julia_path)?;
    let resolved_command = crate::julia::resolve_program(&command, &[]);
    let path = crate::julia::augmented_path(
        env::var_os("PATH").as_deref(),
        env::var_os("HOME").as_deref(),
    );
    let mut cmd = Command::new(&resolved_command);
    cmd.args(&args)
        .env("PATH", path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    if let Some(dir) = cwd {
        if !dir.is_empty() {
            let cwd =
                path_access::ensure_existing_dir_allowed(&app, &window, &access, Path::new(&dir))?;
            cmd.current_dir(cwd);
        }
    }
    crate::julia::configure_process_group(&mut cmd);

    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let stdin = child.stdin.take().ok_or("failed to capture stdin")?;
    let mut stdout = child.stdout.take().ok_or("failed to capture stdout")?;
    // The writer thread must exist before the session does; without it every
    // message would be queued to a receiver nobody reads. Failing here leaves
    // the just-spawned server to the `?` path's caller-visible error, and the
    // child is killed below rather than orphaned.
    let (input_tx, input_rx) = lsp_input_channel();
    if let Err(e) = spawn_lsp_writer(Box::new(stdin), input_rx) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!("failed to start lsp writer: {e}"));
    }

    let child = crate::julia::own_child_in_new_process_group(child);
    let gen = SESSION_GEN.fetch_add(1, Ordering::Relaxed);
    let label = window.label().to_string();
    let app_for_thread = app.clone();
    let key_for_thread = key.clone();
    let message_event = format!("lsp:message:{id}");
    let exit_event = format!("lsp:exit:{id}");
    let output_flow = Arc::new(crate::output_flow::OutputFlow::new(
        MAX_IN_FLIGHT_OUTPUT_MESSAGES,
    ));

    // Insert the session before starting the reader thread. A server can exit
    // immediately after spawn; if the reader observed EOF before the map entry
    // existed, it could not reap/remove the child and the dead session would
    // remain cached until an explicit stop.
    // Bind the displaced session to a local FIRST so the map's MutexGuard (an
    // unnamed temporary in an `if let` scrutinee lives to the end of the block
    // under edition 2021) is dropped before the blocking kill+wait below —
    // otherwise the global servers lock would be held across child.wait(), which
    // can block ~2s for a server slow to exit on SIGTERM, stalling all LSP IPC.
    let displaced = state
        .servers
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(
            key,
            LspSession {
                input: input_tx,
                output_flow: output_flow.clone(),
                child,
                gen,
            },
        );
    if let Some(old) = displaced {
        old.output_flow.cancel();
        state.teardowns.spawn(move || {
            crate::julia::terminate_owned_child(&old.child);
            let _ = crate::julia::wait_owned_child(&old.child);
        });
    }

    // Reader thread: frame stdout, emit each message, then emit exit on EOF.
    std::thread::spawn(move || {
        let mut decoder = LspDecoder::default();
        let mut buf = [0u8; 4096];
        'read: loop {
            match stdout.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    decoder.push(&buf[..n]);
                    while let Some(body) = decoder.next_message() {
                        if !output_flow.reserve() {
                            break 'read;
                        }
                        if app_for_thread
                            .emit_to(label.as_str(), &message_event, body)
                            .is_err()
                        {
                            output_flow.acknowledge(1);
                            break 'read;
                        }
                    }
                }
                Err(_) => break,
            }
        }
        // EOF: the server is gone (or wedged its stdout). Remove the session
        // and reap the child so no zombie process or dead map entry lingers.
        // Only remove our own generation — a new server may have reused the id.
        if let Some(manager) = app_for_thread.try_state::<LspManager>() {
            let removed = {
                let mut servers = manager
                    .servers
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if servers
                    .get(&key_for_thread)
                    .is_some_and(|session| session.gen == gen)
                {
                    servers.remove(&key_for_thread)
                } else {
                    None
                }
            };
            if let Some(session) = removed {
                session.output_flow.cancel();
                manager.teardowns.spawn(move || {
                    crate::julia::terminate_owned_child(&session.child);
                    let _ = crate::julia::wait_owned_child(&session.child);
                });
            }
        }
        let _ = app_for_thread.emit_to(label.as_str(), &exit_event, ());
    });
    Ok(())
}

fn lsp_command(
    server_id: &str,
    julia_path: Option<String>,
) -> Result<(String, Vec<String>), String> {
    match server_id {
        "julia" => {
            let program = crate::julia::resolve_julia(julia_path);
            crate::julia::validate_run_profile_programs("julia", &program, &[])?;
            Ok((
                program,
                vec![
                    "--startup-file=no".to_string(),
                    "--history-file=no".to_string(),
                    "-e".to_string(),
                    "using LanguageServer; runserver()".to_string(),
                ],
            ))
        }
        "pyright" => Ok((
            "pyright-langserver".to_string(),
            vec!["--stdio".to_string()],
        )),
        "typescript" => Ok((
            "typescript-language-server".to_string(),
            vec!["--stdio".to_string()],
        )),
        "rust-analyzer" => Ok(("rust-analyzer".to_string(), Vec::new())),
        "clangd" => Ok(("clangd".to_string(), Vec::new())),
        "gopls" => Ok(("gopls".to_string(), Vec::new())),
        "csharp" => Ok(("csharp-ls".to_string(), Vec::new())),
        "r" => Ok((
            "R".to_string(),
            vec![
                "--slave".to_string(),
                "-e".to_string(),
                "languageserver::run()".to_string(),
            ],
        )),
        other => Err(format!("unsupported language server: {other}")),
    }
}

/// Frame and write a JSON-RPC message to a server's stdin.
#[tauri::command]
pub fn lsp_send(
    window: tauri::Window,
    state: State<LspManager>,
    id: String,
    message: String,
) -> Result<(), String> {
    // Clone out the session's input sender under the map lock, release the lock,
    // then hand the framed message to that session's writer thread. The session
    // lookup still fails synchronously ("no such lsp server"), which is what the
    // frontend's fire-and-forget send relies on to detect a dead server.
    let input = {
        let servers = state
            .servers
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let session = servers
            .get(&session_key(&window, &id))
            .ok_or("no such lsp server")?;
        session.input.clone()
    };
    // Never wait for capacity on the macOS UI thread. The frontend receives a
    // rejection and can recover the session instead of the whole window hanging
    // behind a language server that stopped reading.
    enqueue_lsp_input(&input, message)
}

/// Acknowledge one server-to-client message after the JSON-RPC callback accepts
/// it. Late acknowledgements after stop/exit are harmless.
#[tauri::command]
pub fn lsp_ack_output(
    window: tauri::Window,
    state: State<LspManager>,
    id: String,
    count: usize,
) -> Result<(), String> {
    if count == 0 {
        return Ok(());
    }
    let flow = state
        .servers
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&session_key(&window, &id))
        .map(|session| session.output_flow.clone());
    if let Some(flow) = flow {
        flow.acknowledge(count);
    }
    Ok(())
}

/// Kill and remove a server (idempotent).
#[tauri::command]
pub fn lsp_stop(window: tauri::Window, state: State<LspManager>, id: String) -> Result<(), String> {
    // Bind the removed session to a local FIRST so the map's MutexGuard is
    // dropped before the blocking kill+wait — otherwise the global servers lock
    // is held across child.wait() (up to ~2s for a server slow to exit on
    // SIGTERM), stalling every other LSP command across all windows.
    let removed = state
        .servers
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .remove(&session_key(&window, &id));
    if let Some(session) = removed {
        session.output_flow.cancel();
        // Termination can wait through the SIGTERM grace period. Keep it off the
        // synchronous command/UI thread, as the other LSP teardown paths do.
        state.teardowns.spawn(move || {
            crate::julia::terminate_owned_child(&session.child);
            // Reap so the exited server does not linger as a zombie process.
            let _ = crate::julia::wait_owned_child(&session.child);
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_message_frames_body() {
        assert_eq!(encode_message("hello"), b"Content-Length: 5\r\n\r\nhello");
    }

    #[test]
    fn lsp_input_queue_is_strictly_bounded() {
        let (sender, receiver) = lsp_input_channel();
        for _ in 0..INPUT_QUEUE_CAPACITY {
            enqueue_lsp_input(&sender, "x".into()).unwrap();
        }
        assert_eq!(
            enqueue_lsp_input(&sender, "x".into()).unwrap_err(),
            "lsp server input queue full"
        );
        drop(receiver);
        assert_eq!(
            enqueue_lsp_input(&sender, "x".into()).unwrap_err(),
            "lsp server input closed"
        );
        assert_eq!(sender.bytes.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn lsp_queue_accounts_for_large_bodies_until_the_writer_finishes() {
        let (sender, receiver) = lsp_input_channel();
        let mut message = String::with_capacity(INPUT_BYTE_BUDGET + 1);
        message.push('α');
        let ptr = message.as_ptr();
        enqueue_lsp_input(&sender, message).unwrap();
        let received = receiver.recv().unwrap();
        assert_eq!(ptr, received.body.as_ptr());
        assert_eq!(
            enqueue_lsp_input(&sender, "x".into()).unwrap_err(),
            "lsp server input queue full"
        );
        drop(received);
        enqueue_lsp_input(&sender, "x".into()).unwrap();
    }

    #[test]
    fn decoder_skips_many_bad_headers_and_releases_large_buffers() {
        let mut decoder = LspDecoder::default();
        decoder.push(&b"\r\n\r\n".repeat(32_768));
        let body = "α".repeat(65_536);
        decoder.push(&encode_message(&body));
        decoder.push(&encode_message("next"));
        let allocation = decoder.buf.as_ptr();
        let decoded = decoder.next_message().unwrap();
        assert_eq!(decoded, body);
        assert_eq!(decoded.as_ptr(), allocation);
        assert!(decoder.buf.capacity() < 65536);
        assert_eq!(decoder.next_message().as_deref(), Some("next"));
    }

    #[test]
    fn lsp_writer_thread_preserves_message_order_and_stops_with_the_session() {
        // Order is protocol-critical: a didChange must never overtake its
        // didOpen, so the queue has exactly one consumer.
        #[derive(Clone, Default)]
        struct RecordingWriter(std::sync::Arc<Mutex<Vec<u8>>>);
        impl Write for RecordingWriter {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.0
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }

        let sink = RecordingWriter::default();
        let recorded = sink.0.clone();
        let (sender, receiver) = lsp_input_channel();
        spawn_lsp_writer(Box::new(sink), receiver).expect("writer thread");

        for body in ["one", "two", "three"] {
            enqueue_lsp_input(&sender, body.to_string()).expect("queued");
        }
        drop(sender);

        let expected: Vec<u8> = ["one", "two", "three"]
            .iter()
            .flat_map(|body| encode_message(body))
            .collect();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let written = recorded
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone();
            if written == expected {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "writer thread did not drain in order: {written:?}"
            );
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }

    #[test]
    fn lsp_send_never_blocks_on_a_server_that_stopped_reading() {
        // Keep the receiver alive without draining it, modelling a server writer
        // blocked on a full stdin pipe.
        let (sender, _receiver) = lsp_input_channel();
        for _ in 0..INPUT_QUEUE_CAPACITY {
            enqueue_lsp_input(&sender, "didChange".into()).expect("queue capacity");
        }
        let started = std::time::Instant::now();
        let error =
            enqueue_lsp_input(&sender, "didChange".into()).expect_err("full queue must reject");
        let elapsed = started.elapsed();

        assert!(
            elapsed < std::time::Duration::from_millis(100),
            "rejecting input behind a stalled server took {elapsed:?}"
        );
        assert_eq!(error, "lsp server input queue full");
    }

    #[test]
    fn lsp_stop_reap_is_manager_tracked() {
        let source = include_str!("lsp.rs");
        let stop = source
            .split_once("pub fn lsp_stop(")
            .expect("lsp_stop source")
            .1
            .split_once("#[cfg(test)]")
            .expect("lsp_stop end")
            .0;
        assert!(stop.contains("state.teardowns.spawn(move ||"));
        assert!(stop.contains("wait_owned_child(&session.child)"));
    }

    #[test]
    fn lsp_reader_reap_is_manager_tracked() {
        let source = include_str!("lsp.rs");
        let reader = source
            .split_once("// Reader thread: frame stdout")
            .expect("reader source")
            .1
            .split_once("fn lsp_command(")
            .expect("reader end")
            .0;
        assert!(reader.contains("manager.teardowns.spawn(move ||"));
        assert!(reader.contains("wait_owned_child(&session.child)"));
    }

    #[test]
    fn lsp_command_allows_only_known_servers() {
        let (cmd, args) = lsp_command("pyright", None).expect("pyright");
        assert_eq!(cmd, "pyright-langserver");
        assert_eq!(args, vec!["--stdio"]);

        let (cmd, args) = lsp_command("typescript", None).expect("typescript");
        assert_eq!(cmd, "typescript-language-server");
        assert_eq!(args, vec!["--stdio"]);

        let (cmd, args) = lsp_command("rust-analyzer", None).expect("rust");
        assert_eq!(cmd, "rust-analyzer");
        assert!(args.is_empty());

        let (cmd, args) = lsp_command("clangd", None).expect("clangd");
        assert_eq!(cmd, "clangd");
        assert!(args.is_empty());

        let (cmd, args) = lsp_command("gopls", None).expect("gopls");
        assert_eq!(cmd, "gopls");
        assert!(args.is_empty());

        let (cmd, args) = lsp_command("r", None).expect("r");
        assert_eq!(cmd, "R");
        assert_eq!(args, vec!["--slave", "-e", "languageserver::run()"]);

        let (cmd, args) =
            lsp_command("julia", Some("/opt/julia/bin/julia".to_string())).expect("julia");
        assert_eq!(cmd, "/opt/julia/bin/julia");
        assert!(args
            .iter()
            .any(|arg| arg == "using LanguageServer; runserver()"));
        assert!(lsp_command("julia", Some("/bin/sh".to_string())).is_err());

        assert!(lsp_command("sh", None).is_err());
    }

    #[test]
    fn decoder_returns_full_message_pushed_at_once() {
        let mut decoder = LspDecoder::default();
        decoder.push(&encode_message("hello"));
        assert_eq!(decoder.next_message(), Some("hello".to_string()));
        assert_eq!(decoder.next_message(), None);
    }

    #[test]
    fn decoder_assembles_message_split_mid_header() {
        let mut decoder = LspDecoder::default();
        let frame = encode_message("hello");
        decoder.push(&frame[..6]); // "Conten"
        assert_eq!(decoder.next_message(), None);
        decoder.push(&frame[6..]);
        assert_eq!(decoder.next_message(), Some("hello".to_string()));
    }

    #[test]
    fn decoder_assembles_message_split_mid_body() {
        let mut decoder = LspDecoder::default();
        let frame = encode_message("hello");
        let split = frame.len() - 2; // mid-body: "hel"
        decoder.push(&frame[..split]);
        assert_eq!(decoder.next_message(), None);
        decoder.push(&frame[split..]);
        assert_eq!(decoder.next_message(), Some("hello".to_string()));
    }

    #[test]
    fn decoder_returns_two_messages_pushed_together() {
        let mut decoder = LspDecoder::default();
        let mut both = encode_message("one");
        both.extend_from_slice(&encode_message("two"));
        decoder.push(&both);
        assert_eq!(decoder.next_message(), Some("one".to_string()));
        assert_eq!(decoder.next_message(), Some("two".to_string()));
        assert_eq!(decoder.next_message(), None);
    }

    #[test]
    fn decoder_returns_none_when_incomplete() {
        let mut decoder = LspDecoder::default();
        decoder.push(b"Content-Length: 5\r\n\r\nhel");
        assert_eq!(decoder.next_message(), None);
    }

    #[test]
    fn decoder_drops_oversized_frame_instead_of_buffering() {
        let mut decoder = LspDecoder::default();
        decoder.push(b"Content-Length: 999999999\r\n\r\nx");
        assert_eq!(decoder.next_message(), None);
        // The giant pending frame must not be retained (no unbounded growth).
        assert!(decoder.buf.is_empty());
    }

    #[test]
    fn decoder_caps_headerless_buffer_growth() {
        let mut decoder = LspDecoder::default();
        // A flood of bytes that never contains the "\r\n\r\n" header terminator
        // must not be buffered without bound.
        decoder.push(&vec![b'x'; 100 * 1024]);
        assert_eq!(decoder.next_message(), None);
        assert!(decoder.buf.is_empty(), "headerless buffer must be capped");
    }

    #[test]
    fn decoder_resyncs_past_header_block_with_no_content_length() {
        let mut decoder = LspDecoder::default();
        // A complete header block lacking Content-Length must not wedge the
        // buffer; a valid frame pushed afterward must still decode.
        decoder.push(b"X-Bad-Header: value\r\n\r\n");
        assert_eq!(decoder.next_message(), None);
        decoder.push(&encode_message("hello"));
        assert_eq!(decoder.next_message(), Some("hello".to_string()));
        assert_eq!(decoder.next_message(), None);
        assert!(decoder.buf.is_empty());
    }
}

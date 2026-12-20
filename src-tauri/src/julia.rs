// Process run support. Built-in run profiles use `run_process` and stream
// stdout/stderr to the frontend as `run:output:<id>` events, with a
// `run:exit:<id>` carrying the exit code. The legacy `run_julia` command is kept
// for compatibility with older frontends, but still goes through the same backend
// executable/cwd authorization discipline as the generic run command.
//
// Running children are tracked in `RunManager` (id -> owned Child handle) so a
// long-running or hung run can be cancelled from the UI via `run_cancel` without
// a bare-PID reuse race; entries are removed on natural exit. This mirrors the
// terminal/LSP managers, which also retain owned process handles.

use std::collections::HashMap;
use std::env;
use std::ffi::{OsStr, OsString};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

use crate::path_access::{self, PathAccessManager};

// Child status must be observed without reaping the process group leader.
// Keep the poll interval short relative to shutdown and pipe drain deadlines.
const CHILD_POLL_INTERVAL: Duration = Duration::from_millis(10);
// Allow cooperative shutdown, then a separate window to collect exit status.
const TERMINATION_GRACE: Duration = Duration::from_secs(2);
const REAP_GRACE: Duration = Duration::from_secs(1);
// Bound the wait on inherited pipes and acknowledgements from a sleeping UI.
const OUTPUT_DRAIN_GRACE: Duration = Duration::from_secs(2);
// A cancel may arrive before startup registers its run. Expire a missed
// request after one complete shutdown and drain cycle.
const PENDING_CANCEL_LIFETIME: Duration = TERMINATION_GRACE
    .saturating_add(REAP_GRACE)
    .saturating_add(OUTPUT_DRAIN_GRACE);

struct OwnedChildState {
    child: Child,
    /// Once set, every later waiter returns this status without touching the OS
    /// process id again. Recording the reap under the same lock as `Child` keeps
    /// termination from ever signaling a pid that has already become reusable.
    reaped: Option<ExitStatus>,
}

#[derive(Default)]
struct TerminationResult {
    done: bool,
    status: Option<ExitStatus>,
}

#[derive(Default)]
struct TerminationCompletion {
    result: Mutex<TerminationResult>,
    ready: Condvar,
}

impl TerminationCompletion {
    fn finish(&self, status: Option<ExitStatus>) {
        let mut result = self
            .result
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        result.status = status;
        result.done = true;
        self.ready.notify_all();
    }

    fn wait_until(&self, deadline: Option<Instant>) -> Option<ExitStatus> {
        let mut result = self
            .result
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        while !result.done {
            result = match deadline {
                Some(deadline) => {
                    let now = Instant::now();
                    if now >= deadline {
                        return None;
                    }
                    let (next, timeout) = self
                        .ready
                        .wait_timeout(result, deadline.saturating_duration_since(now))
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if timeout.timed_out() && !next.done {
                        return None;
                    }
                    next
                }
                None => self
                    .ready
                    .wait(result)
                    .unwrap_or_else(std::sync::PoisonError::into_inner),
            };
        }
        result.status
    }
}

/// Shared ownership of a spawned child plus its one-shot termination state.
/// Waiters consult `termination` before calling `try_wait`, so once cancellation
/// starts the leader remains unreaped (and its pid/process-group id cannot be
/// reused) until the grace/escalation worker has signaled the owned group.
pub(crate) struct OwnedChild {
    state: Mutex<OwnedChildState>,
    termination: Mutex<Option<Arc<TerminationCompletion>>>,
    /// Set only by `own_child_in_new_process_group`, after the caller applied
    /// `configure_process_group`. Plain owned children retain `None` and never
    /// receive a negative-pid signal.
    process_group: Option<u32>,
}

pub(crate) type OwnedRun = Arc<OwnedChild>;

pub(crate) fn own_child(child: Child) -> OwnedRun {
    Arc::new(OwnedChild {
        state: Mutex::new(OwnedChildState {
            child,
            reaped: None,
        }),
        termination: Mutex::new(None),
        process_group: None,
    })
}

/// Own a child that was spawned from a command configured by
/// `configure_process_group`. The group id is the leader pid by construction;
/// recording `Child::id()` does not query an already-exited process.
pub(crate) fn own_child_in_new_process_group(child: Child) -> OwnedRun {
    let process_group = child.id();
    let mut owned = own_child(child);
    Arc::get_mut(&mut owned)
        .expect("a newly-created OwnedChild has one strong reference")
        .process_group = Some(process_group);
    owned
}

/// id -> owned child handle, so runs can be cancelled and cleaned up without a
/// bare-PID ownership race.
pub(crate) type RunMap = Arc<Mutex<HashMap<String, OwnedRun>>>;

#[derive(Default)]
struct TeardownTrackerState {
    jobs: Vec<TrackedTeardown>,
    shutting_down: bool,
}

struct TrackedTeardown {
    handle: std::thread::JoinHandle<()>,
    done: Arc<AtomicBool>,
}

type TeardownJob = Box<dyn FnOnce() + Send + 'static>;

/// Manager-owned detached cleanup jobs. Window destruction must return quickly,
/// but app exit must still be able to join every kill/reap job after the active
/// maps have already been drained by the window listener.
#[derive(Clone, Default)]
pub(crate) struct TeardownTracker {
    state: Arc<Mutex<TeardownTrackerState>>,
}

impl TeardownTracker {
    pub(crate) fn spawn(&self, job: impl FnOnce() + Send + 'static) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.shutting_down {
            drop(state);
            job();
            return;
        }

        let mut finished = Vec::new();
        let mut index = 0;
        while index < state.jobs.len() {
            if state.jobs[index].done.load(Ordering::Acquire) {
                finished.push(state.jobs.swap_remove(index).handle);
            } else {
                index += 1;
            }
        }

        // Hold the tracker lock across spawn + registration. shutdown_and_join
        // cannot observe a gap where the worker exists but its JoinHandle does
        // not, even if the new thread starts immediately.
        let done = Arc::new(AtomicBool::new(false));
        let done_for_worker = done.clone();
        let job_slot = Arc::new(Mutex::new(Some(Box::new(job) as TeardownJob)));
        let slot_for_worker = job_slot.clone();
        let spawn_result = std::thread::Builder::new()
            .name("lyceum-teardown".to_string())
            .spawn(move || {
                let job = slot_for_worker
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .take();
                if let Some(job) = job {
                    job();
                }
                done_for_worker.store(true, Ordering::Release);
            });
        if let Ok(handle) = spawn_result {
            state.jobs.push(TrackedTeardown { handle, done });
            drop(state);
        } else {
            // Builder::spawn reports OS thread-creation failure without
            // panicking. The shared slot keeps ownership of the closure so the
            // cleanup can still run synchronously instead of being dropped.
            let job = job_slot
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take();
            drop(state);
            if let Some(job) = job {
                job();
            }
        }

        for handle in finished {
            let _ = handle.join();
        }
    }

    pub(crate) fn shutdown_and_join(&self) {
        let jobs = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.shutting_down = true;
            std::mem::take(&mut state.jobs)
        };
        for job in jobs {
            let _ = job.handle.join();
        }
    }

    #[cfg(test)]
    fn pending_count(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .jobs
            .len()
    }
}

/// Tauri-managed registry of in-flight code/build runs.
#[derive(Default)]
pub struct RunManager {
    pub(crate) runs: RunMap,
    /// Per-run stdout/stderr flow controls. An event remains in flight until
    /// the owning WebView callback accepts it and calls `run_ack_output`.
    pub(crate) output_flows: Arc<Mutex<HashMap<String, Arc<crate::output_flow::OutputFlow>>>>,
    /// Run keys whose cancel arrived before the child was registered (cancel
    /// raced the spawn). `stream_child` consults this right after it inserts and
    /// kills immediately, so a Stop click during the spawn window is honored
    /// instead of being silently lost.
    pub(crate) pending_cancel: Arc<Mutex<HashMap<String, u64>>>,
    pub(crate) pending_cancel_seq: Arc<AtomicU64>,
    pub(crate) teardowns: TeardownTracker,
}

impl RunManager {
    /// Kill every in-flight run (whole process group each). Called on app exit
    /// so a long-running child process is not orphaned when Lyceum quits.
    /// Entries are drained under the lock, but the (blocking) kills happen
    /// after the guard is dropped so reaper threads are never blocked on it.
    pub fn shutdown_all(&self) {
        let flows: Vec<_> = self
            .output_flows
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .drain()
            .map(|(_, flow)| flow)
            .collect();
        for flow in flows {
            flow.cancel();
        }
        let children: Vec<OwnedRun> = {
            let mut runs = self
                .runs
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            runs.drain().map(|(_id, child)| child).collect()
        };
        for child in &children {
            terminate_owned_child(child);
        }
        // App exit is the one lifecycle path that must wait: returning from the
        // exit event can terminate this process immediately, so detached reapers
        // would not get a chance to prevent orphaned grandchildren.
        for child in children {
            if wait_owned_child_until(&child, TERMINATION_GRACE + REAP_GRACE).is_none() {
                force_kill_owned_child(&child);
                let _ = wait_owned_child_until(&child, REAP_GRACE);
            }
        }
        self.teardowns.shutdown_and_join();
    }

    /// Cancel every in-flight run belonging to one window (called when it is
    /// destroyed), reusing the `run_cancel` discipline: entries are removed
    /// while the lock is held — so removal stays serialized against the reaper
    /// threads and `run_cancel` — and the (blocking) kills happen after the
    /// guard is dropped.
    pub fn cancel_runs_for_window(&self, label: &str) {
        let prefix = format!("{label}:");
        let flows: Vec<_> = {
            let mut output_flows = self
                .output_flows
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let keys: Vec<_> = output_flows
                .keys()
                .filter(|key| key.starts_with(&prefix))
                .cloned()
                .collect();
            keys.iter()
                .filter_map(|key| output_flows.remove(key))
                .collect()
        };
        for flow in flows {
            flow.cancel();
        }
        let mut children = Vec::new();
        self.runs
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .retain(|key, child| {
                if key.starts_with(&prefix) {
                    children.push(child.clone());
                    false
                } else {
                    true
                }
            });
        // Drop any pending-cancel tombstones for this window so they don't linger
        // after the window is gone (e.g. a cancel that raced a spawn which then
        // errored before registering).
        self.pending_cancel
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .retain(|key, _token| !key.starts_with(&prefix));
        if !children.is_empty() {
            self.teardowns.spawn(move || {
                for child in children {
                    terminate_owned_child(&child);
                    let _ = wait_owned_child(&child);
                }
            });
        }
    }
}

/// Runs are app-global but ids are generated per window, so the registry is
/// keyed by `"<window label>:<id>"` to keep windows from colliding.
pub(crate) fn run_key(window: &tauri::Window, id: &str) -> String {
    format!("{}:{}", window.label(), id)
}

/// Resolve the Julia executable: an explicit setting, else common GUI-app PATH
/// locations plus PATH (juliaup provides it). Pure-ish wrapper for production.
pub fn resolve_julia(explicit: Option<String>) -> String {
    resolve_julia_with_env(
        explicit,
        env::var_os("PATH").as_deref(),
        env::var_os("HOME").as_deref(),
    )
}

pub fn resolve_program(program: &str, fallback_programs: &[String]) -> String {
    resolve_program_with_env(
        program,
        fallback_programs,
        env::var_os("PATH").as_deref(),
        env::var_os("HOME").as_deref(),
    )
}

fn resolve_program_with_env(
    program: &str,
    fallback_programs: &[String],
    path: Option<&OsStr>,
    home: Option<&OsStr>,
) -> String {
    let search_path = augmented_path(path, home);
    for candidate in std::iter::once(program).chain(fallback_programs.iter().map(String::as_str)) {
        let candidate = candidate.trim();
        if candidate.is_empty() {
            continue;
        }
        if let Some(resolved) = find_program_in_path(candidate, &search_path) {
            return resolved.to_string_lossy().into_owned();
        }
        if Path::new(candidate).components().count() > 1 {
            return candidate.to_string();
        }
    }
    program.trim().to_string()
}

fn resolve_julia_with_env(
    explicit: Option<String>,
    path: Option<&OsStr>,
    home: Option<&OsStr>,
) -> String {
    match explicit {
        Some(s) if !s.is_empty() => return s,
        _ => {}
    }
    let search_path = augmented_path(path, home);
    find_program_in_path("julia", &search_path)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "julia".to_string())
}

pub(crate) fn augmented_path(path: Option<&OsStr>, home: Option<&OsStr>) -> OsString {
    let mut dirs: Vec<PathBuf> = path.map(env::split_paths).into_iter().flatten().collect();
    if let Some(home) = home {
        let home = PathBuf::from(home);
        dirs.push(home.join(".juliaup").join("bin"));
        dirs.push(home.join(".cargo").join("bin"));
    }
    #[cfg(target_os = "macos")]
    {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
        dirs.push(PathBuf::from("/Library/TeX/texbin"));
    }
    #[cfg(not(windows))]
    {
        dirs.push(PathBuf::from("/usr/bin"));
        dirs.push(PathBuf::from("/bin"));
        dirs.push(PathBuf::from("/usr/sbin"));
        dirs.push(PathBuf::from("/sbin"));
    }
    // env::join_paths fails if ANY element contains the path list-separator (a
    // ':' in $HOME taints the .juliaup/.cargo entries). Drop ONLY the tainted
    // entries and join the rest, rather than collapsing PATH to empty. On Unix an
    // empty PATH breaks the child AND makes bare program names resolve relative to
    // CWD (a confused-deputy vector); the hardcoded fallback dirs (/usr/bin, …)
    // keep PATH non-empty even when the inbound PATH is unset. (On Windows there
    // are no hardcoded dirs here, but std::process resolves the program itself via
    // the app dir / System32 — never the CWD — so an empty PATH is not a vector.)
    let dirs: Vec<PathBuf> = dirs
        .into_iter()
        .filter(|dir| env::join_paths(std::iter::once(dir)).is_ok())
        .collect();
    env::join_paths(dedup_paths(dirs)).unwrap_or_default()
}

fn dedup_paths(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for path in paths {
        if !path.as_os_str().is_empty() && !out.contains(&path) {
            out.push(path);
        }
    }
    out
}

pub(crate) fn find_program_in_path(program: &str, path: &OsStr) -> Option<PathBuf> {
    find_program_in_path_for_platform(program, path, cfg!(windows), is_executable_file, false)
}

pub(crate) fn find_program_in_path_with_extensionless_fallback(
    program: &str,
    path: &OsStr,
) -> Option<PathBuf> {
    find_program_in_path_for_platform(program, path, cfg!(windows), is_executable_file, true)
}

fn find_program_in_path_for_platform(
    program: &str,
    path: &OsStr,
    windows: bool,
    is_executable: impl Fn(&Path) -> bool,
    include_extensionless_fallback: bool,
) -> Option<PathBuf> {
    let program_path = Path::new(program);
    if program_path.components().count() > 1 {
        return program_path_candidates(program, windows, true)
            .into_iter()
            .map(PathBuf::from)
            .find(|candidate| is_executable(candidate));
    }
    let dirs: Vec<PathBuf> = env::split_paths(path)
        .filter(|dir| !dir.as_os_str().is_empty())
        .collect();
    for dir in &dirs {
        // Skip empty PATH entries: `dir.join(program)` for an empty dir is the
        // bare relative program name, which would resolve against the CWD (a
        // confused-deputy risk if a planted executable shares the name).
        // Preserve PATH directory priority, but on Windows prefer runnable
        // executable/batch forms within each directory. npm installs both an
        // extensionless POSIX shell shim and a `.cmd` shim; choosing the former
        // first makes the language server unlaunchable through CreateProcess.
        for name in program_path_candidates(program, windows, false) {
            let candidate = dir.join(name);
            if is_executable(&candidate) {
                return Some(candidate);
            }
        }
    }

    if include_extensionless_fallback && windows {
        let has_known_windows_extension = Path::new(program)
            .extension()
            .and_then(OsStr::to_str)
            .is_some_and(|extension| {
                matches!(
                    extension.to_ascii_lowercase().as_str(),
                    "exe" | "com" | "cmd" | "bat"
                )
            });
        if !has_known_windows_extension {
            for dir in &dirs {
                let candidate = dir.join(program);
                if is_executable(&candidate) {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

fn program_path_candidates(
    program: &str,
    windows: bool,
    include_extensionless: bool,
) -> Vec<OsString> {
    if !windows {
        return vec![OsString::from(program)];
    }

    let known_extension = Path::new(program)
        .extension()
        .and_then(OsStr::to_str)
        .is_some_and(|extension| {
            matches!(
                extension.to_ascii_lowercase().as_str(),
                "exe" | "com" | "cmd" | "bat"
            )
        });
    if known_extension {
        return vec![OsString::from(program)];
    }

    let mut candidates = Vec::with_capacity(if include_extensionless { 5 } else { 4 });
    for extension in [".exe", ".com", ".cmd", ".bat"] {
        let mut candidate = OsString::from(program);
        candidate.push(extension);
        candidates.push(candidate);
    }
    if include_extensionless {
        candidates.push(OsString::from(program));
    }
    candidates
}

#[cfg(unix)]
pub(crate) fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;

    path.metadata()
        .map(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

#[cfg(not(unix))]
pub(crate) fn is_executable_file(path: &Path) -> bool {
    path.is_file()
}

/// Build Julia CLI args: run inline `code` (`-e code`) if given, else a file
/// path, else nothing. Pure for testing.
pub fn julia_args(file: Option<&str>, code: Option<&str>) -> Vec<String> {
    if let Some(c) = code {
        return vec!["-e".to_string(), c.to_string()];
    }
    if let Some(f) = file {
        return vec![f.to_string()];
    }
    Vec::new()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunProcessRequest {
    id: String,
    profile_id: String,
    program: String,
    #[serde(default)]
    fallback_programs: Vec<String>,
    #[serde(default)]
    args: Vec<String>,
    cwd: Option<String>,
}

fn is_allowed_python_runtime(name: &str) -> bool {
    if name == "python" || name == "py" || name == "python3" {
        return true;
    }
    let Some(version) = name.strip_prefix("python3.") else {
        return false;
    };
    version
        .split('.')
        .all(|segment| !segment.is_empty() && segment.chars().all(|c| c.is_ascii_digit()))
}

fn is_allowed_run_profile_program(profile_id: &str, name: &str) -> Option<bool> {
    match profile_id {
        "julia" => Some(name == "julia"),
        "python" => Some(is_allowed_python_runtime(name)),
        "node" => Some(name == "node"),
        "shell" => Some(matches!(name, "sh" | "bash" | "zsh")),
        "r" => Some(name == "rscript"),
        _ => None,
    }
}

fn normalized_program_name(program: &str) -> Option<String> {
    let trimmed = program.trim();
    if trimmed.is_empty() {
        return None;
    }
    let file_name = Path::new(trimmed)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(trimmed);
    // Lowercase BEFORE stripping the Windows .exe suffix so the strip is
    // case-insensitive (Windows filenames are): a configured `PYTHON.EXE` must
    // normalize to `python`, not `python.exe`, or the run-profile allowlist would
    // reject a legitimate runtime.
    let lower = file_name.to_ascii_lowercase();
    #[cfg(windows)]
    let lower = lower.strip_suffix(".exe").unwrap_or(&lower).to_string();
    Some(lower)
}

pub(crate) fn validate_run_profile_programs(
    profile_id: &str,
    program: &str,
    fallback_programs: &[String],
) -> Result<(), String> {
    for candidate in std::iter::once(program).chain(fallback_programs.iter().map(String::as_str)) {
        let Some(name) = normalized_program_name(candidate) else {
            continue;
        };
        let allowed = is_allowed_run_profile_program(profile_id, &name)
            .ok_or_else(|| format!("unsupported run profile: {profile_id}"))?;
        if !allowed {
            return Err(format!(
                "run profile {profile_id} cannot start executable {candidate}"
            ));
        }
    }
    Ok(())
}

/// One event's worth of child output.
///
/// Every emitted Tauri event becomes a `webview.eval()` posted to the UI thread
/// through an unbounded queue, so a payload per LINE let a chatty run (a build
/// log, a noisy script) enqueue tens of thousands of script evaluations and wedge
/// the whole window. Lines are grouped per read instead — the frontend already
/// coalesces them into one store update per frame.
#[derive(Clone, Serialize)]
pub(crate) struct OutputChunk {
    pub(crate) stream: String,
    pub(crate) lines: Vec<String>,
}

/// Maximum run/build events emitted but not yet accepted by JavaScript. With a
/// normal 32 KiB read this bounds queued payloads to roughly 256 KiB per run;
/// a forced 1 MiB newline-less line remains bounded to eight such payloads.
const MAX_IN_FLIGHT_RUN_OUTPUT_EVENTS: usize = crate::output_flow::STREAM_BATCH_SLOTS;
const RUN_OUTPUT_READ_SIZE: usize = crate::output_flow::STREAM_BATCH_BYTES;

/// Incremental splitter that turns a child's raw output bytes into log lines.
///
/// Unlike `BufRead::lines()` (which only yields on `\n`/EOF and withholds
/// carriage-return progress redraws and newline-less trailing output until the
/// stream closes), this breaks on `\n`, `\r`, and `\r\n`, so incremental and
/// progress output surfaces promptly. `\r\n` is collapsed to a single line and
/// blank lines from `\n\n` are preserved. State persists across reads.
#[derive(Default)]
struct LineSplitter {
    line: Vec<u8>,
    pending_cr: bool,
}

impl LineSplitter {
    /// A buffered line longer than this is force-flushed as-is, so a child that
    /// prints a huge chunk with no newline cannot grow the buffer unboundedly.
    const MAX_LINE: usize = 1024 * 1024;

    /// Feed freshly read bytes; returns each completed line (terminator stripped).
    fn feed(&mut self, data: &[u8]) -> Vec<String> {
        let mut out = Vec::new();
        for &b in data {
            if b == b'\n' {
                if self.pending_cr {
                    // `\r\n`: the `\r` already emitted this line; swallow the `\n`.
                    self.pending_cr = false;
                } else {
                    out.push(String::from_utf8_lossy(&self.line).into_owned());
                    self.line.clear();
                }
            } else if b == b'\r' {
                out.push(String::from_utf8_lossy(&self.line).into_owned());
                self.line.clear();
                self.pending_cr = true;
            } else {
                self.pending_cr = false;
                self.line.push(b);
                if self.line.len() >= Self::MAX_LINE {
                    out.push(self.force_flush());
                }
            }
        }
        out
    }

    /// Force-flush the buffer at `MAX_LINE`, stopping at the last complete UTF-8
    /// char boundary so a multi-byte code point straddling the cap is not split
    /// into U+FFFD replacement chars. Any trailing incomplete bytes are retained
    /// to be completed by the next read. An all-invalid buffer (no valid prefix)
    /// is flushed whole to guarantee forward progress.
    fn force_flush(&mut self) -> String {
        let valid_up_to = match std::str::from_utf8(&self.line) {
            Ok(_) => self.line.len(),
            Err(e) => e.valid_up_to(),
        };
        let cut = if valid_up_to == 0 {
            self.line.len()
        } else {
            valid_up_to
        };
        let flushed = String::from_utf8_lossy(&self.line[..cut]).into_owned();
        self.line.drain(..cut);
        flushed
    }

    /// Emit any buffered partial line (output that never ended in a newline).
    fn finish(&mut self) -> Option<String> {
        if self.line.is_empty() {
            None
        } else {
            let s = String::from_utf8_lossy(&self.line).into_owned();
            self.line.clear();
            Some(s)
        }
    }
}

/// Emit one batch of output lines to the owning window. Empty batches (a read
/// that completed no line) emit nothing.
pub(crate) fn emit_output_chunk(
    app: &AppHandle,
    label: &str,
    event: &str,
    stream_name: &str,
    lines: Vec<String>,
) {
    if lines.is_empty() {
        return;
    }
    let _ = app.emit_to(
        label,
        event,
        OutputChunk {
            stream: stream_name.into(),
            lines,
        },
    );
}

/// Read a child stream to EOF, emitting each read's completed lines as one
/// `OutputChunk` event to the owning window only. Batching per read (rather than
/// per line) keeps a chatty child from flooding the UI thread with events, at no
/// latency cost — the batch is emitted as soon as the read returns.
fn pump<R: Read>(
    mut reader: R,
    app: &AppHandle,
    label: &str,
    event: &str,
    stream_name: &str,
    output_flow: &crate::output_flow::OutputFlow,
) {
    let mut splitter = LineSplitter::default();
    let mut buf = [0u8; RUN_OUTPUT_READ_SIZE];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                let lines = splitter.feed(&buf[..n]);
                if lines.is_empty() {
                    continue;
                }
                if !output_flow.reserve() {
                    return;
                }
                if app
                    .emit_to(
                        label,
                        event,
                        OutputChunk {
                            stream: stream_name.into(),
                            lines,
                        },
                    )
                    .is_err()
                {
                    output_flow.acknowledge(1);
                    return;
                }
            }
            Err(_) => break,
        }
    }
    if let Some(line) = splitter.finish() {
        if output_flow.reserve()
            && app
                .emit_to(
                    label,
                    event,
                    OutputChunk {
                        stream: stream_name.into(),
                        lines: vec![line],
                    },
                )
                .is_err()
        {
            output_flow.acknowledge(1);
        }
    }
}

/// Place a spawned child in its own process group (Unix) so the whole group —
/// the child plus anything it forks (e.g. `latexmk` -> `pdflatex`/`biber`) — can
/// be terminated together on cancel. No-op elsewhere (Windows uses `taskkill /T`,
/// which already walks the process tree).
pub(crate) fn configure_process_group(command: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // 0 = put the child in a new process group whose id equals its pid.
        command.process_group(0);
    }
    #[cfg(not(unix))]
    {
        let _ = command;
    }
}

#[cfg(not(windows))]
fn to_pid_t(pid: u32) -> Option<libc::pid_t> {
    let raw_pid = libc::pid_t::try_from(pid).ok()?;
    (raw_pid > 0).then_some(raw_pid)
}

#[cfg(all(not(windows), test))]
fn process_group_id(pid: libc::pid_t) -> Option<libc::pid_t> {
    // SAFETY: getpgid is called with a positive pid obtained from a live child
    // or a caller-validated pid. It returns -1 on error; no memory is touched.
    let pgid = unsafe { libc::getpgid(pid) };
    (pgid > 0).then_some(pgid)
}

#[cfg(not(windows))]
fn send_signal(pid: libc::pid_t, signal: libc::c_int) {
    // SAFETY: libc::kill only asks the OS to signal a pid/process group. Errors
    // are intentionally ignored because cancellation is best-effort.
    unsafe {
        libc::kill(pid, signal);
    }
}

/// Observe leader exit without reaping it. Retaining the process handle/zombie
/// keeps its pid/process-group identity unavailable for reuse while output
/// pipes are given a bounded chance to drain.
#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "linux",
    target_os = "android"
))]
fn child_has_exited_without_reaping(child: &Child) -> io::Result<bool> {
    let pid = to_pid_t(child.id())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid child pid"))?;
    loop {
        let mut information = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
        // SAFETY: information points to writable siginfo_t storage. WNOWAIT
        // explicitly leaves the child waitable, and no pointer is retained.
        let result = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                information.as_mut_ptr(),
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        if result == 0 {
            // SAFETY: successful waitid initializes the siginfo_t. POSIX sets
            // si_pid to zero when WNOHANG finds no pending child state.
            return Ok(unsafe { information.assume_init().si_pid() } != 0);
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

#[cfg(windows)]
fn child_has_exited_without_reaping(child: &Child) -> io::Result<bool> {
    use std::os::windows::io::AsRawHandle;

    #[link(name = "kernel32")]
    extern "system" {
        fn WaitForSingleObject(handle: *mut std::ffi::c_void, milliseconds: u32) -> u32;
    }
    const WAIT_OBJECT_0: u32 = 0;
    const WAIT_TIMEOUT: u32 = 258;
    const WAIT_FAILED: u32 = u32::MAX;
    // SAFETY: Child owns a live process handle; a zero timeout only observes
    // its signaled state and the API retains no handle or pointer.
    match unsafe { WaitForSingleObject(child.as_raw_handle(), 0) } {
        WAIT_OBJECT_0 => Ok(true),
        WAIT_TIMEOUT => Ok(false),
        WAIT_FAILED => Err(io::Error::last_os_error()),
        value => Err(io::Error::other(format!(
            "unexpected WaitForSingleObject result: {value}"
        ))),
    }
}

#[cfg(not(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "linux",
    target_os = "android",
    windows
)))]
fn child_has_exited_without_reaping(_child: &Child) -> io::Result<bool> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "non-reaping child-exit observation is unavailable",
    ))
}

enum OwnedChildPoll {
    Running,
    ExitedUnreaped,
    Reaped(ExitStatus),
    Terminating(Arc<TerminationCompletion>),
}

fn poll_owned_child_without_reaping(child: &OwnedRun) -> io::Result<OwnedChildPoll> {
    // Match every waiter/terminator's lock ordering: termination -> state.
    let termination = child
        .termination
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(completion) = termination.as_ref() {
        return Ok(OwnedChildPoll::Terminating(completion.clone()));
    }
    let owned = child
        .state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(status) = owned.reaped {
        return Ok(OwnedChildPoll::Reaped(status));
    }
    if child_has_exited_without_reaping(&owned.child)? {
        Ok(OwnedChildPoll::ExitedUnreaped)
    } else {
        Ok(OwnedChildPoll::Running)
    }
}

/// Start one asynchronous termination job for this owned child. Once the job is
/// published, every waiter observes it instead of calling `try_wait`; this keeps
/// the leader unreaped through the Unix TERM grace window, so its pid/pgid cannot
/// be reused before the job escalates the owned process group.
pub(crate) fn terminate_owned_child(child: &OwnedRun) {
    let (completion, start) = {
        let mut termination = child
            .termination
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(completion) = termination.as_ref() {
            (completion.clone(), false)
        } else {
            let completion = Arc::new(TerminationCompletion::default());
            *termination = Some(completion.clone());
            (completion, true)
        }
    };
    if !start {
        return;
    }

    let job = Arc::new(Mutex::new(Some((child.clone(), completion))));
    let job_for_worker = job.clone();
    let spawned = std::thread::Builder::new()
        .name("lyceum-child-termination".to_string())
        .spawn(move || {
            if let Some((child, completion)) = job_for_worker
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take()
            {
                let status = terminate_and_reap_owned_child(&child);
                completion.finish(status);
            }
        });
    if spawned.is_err() {
        // Never leave a published completion permanently unfinished if the OS
        // cannot create the worker. The shared slot retains the cleanup job so
        // this caller can perform the same owned termination synchronously.
        if let Some((child, completion)) = job
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
        {
            let status = terminate_and_reap_owned_child(&child);
            completion.finish(status);
        }
    }
}

fn terminate_and_reap_owned_child(child: &OwnedRun) -> Option<ExitStatus> {
    #[cfg(windows)]
    {
        let mut owned = child
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(status) = owned.reaped {
            return Some(status);
        }
        let pid = owned.child.id();
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        // taskkill may be unavailable or fail. The retained Child handle makes
        // this direct fallback ownership-safe and prevents waiters hanging.
        let _ = owned.child.kill();
        let status = owned.child.wait().ok();
        owned.reaped = status;
        status
    }
    #[cfg(not(windows))]
    {
        let (pid, signalled_group) = {
            let mut owned = child
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(status) = owned.reaped {
                return Some(status);
            }
            let Some(pid) = to_pid_t(owned.child.id()) else {
                let status = owned.child.wait().ok();
                owned.reaped = status;
                return status;
            };
            let process_group = child.process_group.and_then(to_pid_t);
            if let Some(group) = process_group {
                send_signal(-group, libc::SIGTERM);
            } else {
                send_signal(pid, libc::SIGTERM);
            }
            (pid, process_group)
        };

        // Do not call try_wait during the grace period: it would reap a leader
        // that exits on TERM and make its numeric process-group id reusable while
        // a TERM-ignoring grandchild is still alive.
        std::thread::sleep(TERMINATION_GRACE);
        let mut owned = child
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(status) = owned.reaped {
            return Some(status);
        }
        if let Some(group) = signalled_group {
            send_signal(-group, libc::SIGKILL);
        } else {
            send_signal(pid, libc::SIGKILL);
        }
        // Always finish with the handle-owned direct kill, then reap only after
        // all numeric signaling is complete. No post-reap pid/pgid lookup occurs.
        let _ = owned.child.kill();
        let status = owned.child.wait().ok();
        owned.reaped = status;
        status
    }
}

pub(crate) fn wait_owned_child(child: &OwnedRun) -> Option<ExitStatus> {
    loop {
        let completion = {
            // Lock ordering is always termination -> child state. Holding the
            // termination guard across try_wait closes the race where a waiter
            // could reap between job publication and the worker's first signal.
            let termination = child
                .termination
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(completion) = termination.as_ref() {
                Some(completion.clone())
            } else {
                let mut owned = child
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if let Some(status) = owned.reaped {
                    return Some(status);
                }
                match owned.child.try_wait() {
                    Ok(Some(status)) => {
                        owned.reaped = Some(status);
                        return Some(status);
                    }
                    Ok(None) => None,
                    Err(_) => return None,
                }
            }
        };
        if let Some(completion) = completion {
            return completion.wait_until(None);
        }
        std::thread::sleep(CHILD_POLL_INTERVAL);
    }
}

fn wait_owned_child_until(child: &OwnedRun, timeout: Duration) -> Option<ExitStatus> {
    let deadline = Instant::now() + timeout;
    loop {
        let completion = {
            let termination = child
                .termination
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(completion) = termination.as_ref() {
                Some(completion.clone())
            } else {
                let mut owned = child
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if let Some(status) = owned.reaped {
                    return Some(status);
                }
                match owned.child.try_wait() {
                    Ok(Some(status)) => {
                        owned.reaped = Some(status);
                        return Some(status);
                    }
                    Ok(None) => None,
                    Err(_) => return None,
                }
            }
        };
        if let Some(completion) = completion {
            return completion.wait_until(Some(deadline));
        }
        if Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(CHILD_POLL_INTERVAL);
    }
}

fn wait_for_owned_child_and_output_drain(
    child: &OwnedRun,
    drained: &std::sync::mpsc::Receiver<()>,
    drain_timeout: Duration,
) -> (Option<ExitStatus>, bool) {
    let mut output_drained = false;
    loop {
        if !output_drained {
            output_drained = match drained.try_recv() {
                Ok(()) | Err(std::sync::mpsc::TryRecvError::Disconnected) => true,
                Err(std::sync::mpsc::TryRecvError::Empty) => false,
            };
        }

        match poll_owned_child_without_reaping(child) {
            Ok(OwnedChildPoll::Running) => {
                std::thread::sleep(CHILD_POLL_INTERVAL);
            }
            Ok(OwnedChildPoll::Terminating(completion)) => {
                let status = completion.wait_until(None);
                if !output_drained {
                    output_drained = !matches!(
                        drained.recv_timeout(drain_timeout),
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                    );
                }
                return (status, output_drained);
            }
            Ok(OwnedChildPoll::Reaped(status)) => {
                // Another owned waiter already reaped it. Never signal a numeric
                // pid now; only give the pumps their bounded drain window.
                if !output_drained {
                    output_drained = !matches!(
                        drained.recv_timeout(drain_timeout),
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                    );
                }
                return (Some(status), output_drained);
            }
            Ok(OwnedChildPoll::ExitedUnreaped) => {
                if !output_drained {
                    output_drained = !matches!(
                        drained.recv_timeout(drain_timeout),
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                    );
                }
                let status = if output_drained {
                    // All inherited pipes closed naturally. It is now safe to
                    // reap the leader without any later numeric group signal.
                    wait_owned_child(child)
                } else {
                    // A same-group descendant retained a pipe. Publish owned
                    // termination before reaping so TERM/KILL targets the still-
                    // reserved pgid, then let the worker perform the sole reap.
                    terminate_owned_child(child);
                    wait_owned_child(child)
                };
                if !output_drained {
                    output_drained = !matches!(
                        drained.recv_timeout(drain_timeout),
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                    );
                }
                return (status, output_drained);
            }
            Err(error) if error.kind() == io::ErrorKind::Unsupported => {
                // Unsupported targets retain the historical safe fallback: reap
                // via the owned handle and never signal a numeric pid afterward.
                let status = wait_owned_child(child);
                if !output_drained {
                    output_drained = !matches!(
                        drained.recv_timeout(drain_timeout),
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                    );
                }
                return (status, output_drained);
            }
            Err(_) => {
                // On supported targets, losing the ability to observe a child
                // without reaping also loses the natural-exit invariant. Fail
                // closed by terminating through the still-owned handle/group.
                terminate_owned_child(child);
                let status = wait_owned_child(child);
                if !output_drained {
                    output_drained = !matches!(
                        drained.recv_timeout(drain_timeout),
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                    );
                }
                return (status, output_drained);
            }
        }
    }
}

fn force_kill_owned_child(child: &OwnedRun) {
    // Keep the termination guard through the child-state lookup so a natural
    // waiter cannot race this final owned signal and reap first.
    let _termination = child
        .termination
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut owned = child
        .state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if owned.reaped.is_some() {
        return;
    }
    #[cfg(not(windows))]
    if let Some(group) = child.process_group.and_then(to_pid_t) {
        send_signal(-group, libc::SIGKILL);
    }
    // The handle-owned direct kill is a final fallback (and the Windows
    // implementation). It cannot target a reused pid while the child is unreaped.
    let _ = owned.child.kill();
}

/// Run a configured process profile, streaming output to the frontend.
#[tauri::command]
pub fn run_process(
    app: AppHandle,
    window: tauri::Window,
    state: State<RunManager>,
    access: State<'_, PathAccessManager>,
    request: RunProcessRequest,
) -> Result<(), String> {
    let RunProcessRequest {
        id,
        profile_id,
        program,
        fallback_programs,
        args,
        cwd,
    } = request;
    if program.trim().is_empty() {
        return Err("run profile command is empty".to_string());
    }
    validate_run_profile_programs(&profile_id, &program, &fallback_programs)?;
    let resolved_program = resolve_program(&program, &fallback_programs);
    let path = augmented_path(
        env::var_os("PATH").as_deref(),
        env::var_os("HOME").as_deref(),
    );

    let mut command = Command::new(&resolved_program);
    command
        .args(&args)
        .env("PATH", path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = cwd {
        if !dir.is_empty() {
            let cwd =
                path_access::ensure_existing_dir_allowed(&app, &window, &access, Path::new(&dir))?;
            command.current_dir(cwd);
        }
    }
    configure_process_group(&mut command);

    let child = command
        .spawn()
        .map_err(|e| format!("failed to start {resolved_program}: {e}"))?;
    stream_child(
        app,
        window.label().to_string(),
        child,
        run_key(&window, &id),
        state.runs.clone(),
        state.pending_cancel.clone(),
        state.output_flows.clone(),
        state.teardowns.clone(),
        format!("run:output:{id}"),
        format!("run:exit:{id}"),
    );
    Ok(())
}

/// Run a Julia file or inline code, streaming output to the frontend.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // Tauri command signature mirrors the IPC payload.
pub fn run_julia(
    app: AppHandle,
    window: tauri::Window,
    state: State<RunManager>,
    access: State<'_, PathAccessManager>,
    id: String,
    julia_path: Option<String>,
    file: Option<String>,
    code: Option<String>,
    cwd: Option<String>,
) -> Result<(), String> {
    let program = resolve_julia(julia_path);
    validate_run_profile_programs("julia", &program, &[])?;
    if code.is_none() {
        if let Some(path) = file.as_deref().filter(|path| !path.is_empty()) {
            path_access::ensure_existing_file_allowed(&app, &window, &access, Path::new(path))?;
        }
    }
    let args = julia_args(file.as_deref(), code.as_deref());
    let path = augmented_path(
        env::var_os("PATH").as_deref(),
        env::var_os("HOME").as_deref(),
    );

    let mut command = Command::new(&program);
    command
        .args(&args)
        .env("PATH", path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = cwd {
        if !dir.is_empty() {
            let cwd =
                path_access::ensure_existing_dir_allowed(&app, &window, &access, Path::new(&dir))?;
            command.current_dir(cwd);
        }
    }
    configure_process_group(&mut command);

    let child = command
        .spawn()
        .map_err(|e| format!("failed to start {program}: {e}"))?;
    stream_child(
        app,
        window.label().to_string(),
        child,
        run_key(&window, &id),
        state.runs.clone(),
        state.pending_cancel.clone(),
        state.output_flows.clone(),
        state.teardowns.clone(),
        format!("julia:output:{id}"),
        format!("julia:exit:{id}"),
    );
    Ok(())
}

/// Stream a spawned child's stdout/stderr as `<out_event>` (OutputLine payloads)
/// and its exit code as `<exit_event>`, emitted to the window labelled `label`.
/// Registers the child in `runs` (keyed by `key`, see `run_key`) so it can be
/// cancelled, and removes it on exit.
#[allow(clippy::too_many_arguments)] // Explicitly carries all process-stream ownership handles.
pub(crate) fn stream_child(
    app: AppHandle,
    label: String,
    mut child: Child,
    key: String,
    runs: RunMap,
    pending_cancel: Arc<Mutex<HashMap<String, u64>>>,
    output_flows: Arc<Mutex<HashMap<String, Arc<crate::output_flow::OutputFlow>>>>,
    teardowns: TeardownTracker,
    out_event: String,
    exit_event: String,
) {
    let output_flow = Arc::new(crate::output_flow::OutputFlow::new(
        MAX_IN_FLIGHT_RUN_OUTPUT_EVENTS,
    ));
    if let Some(replaced_flow) = output_flows
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(key.clone(), output_flow.clone())
    {
        replaced_flow.cancel();
    }
    let out_handle = child.stdout.take().map(|stdout| {
        let app = app.clone();
        let label = label.clone();
        let event = out_event.clone();
        let output_flow = output_flow.clone();
        std::thread::spawn(move || pump(stdout, &app, &label, &event, "stdout", &output_flow))
    });
    let err_handle = child.stderr.take().map(|stderr| {
        let app = app.clone();
        let label = label.clone();
        let event = out_event.clone();
        let output_flow = output_flow.clone();
        std::thread::spawn(move || pump(stderr, &app, &label, &event, "stderr", &output_flow))
    });
    let child = own_child_in_new_process_group(child);
    // Register the child, but honor a cancel that arrived during the spawn window
    // (before this insert). Both this check and `run_cancel`'s tombstone insert
    // happen while holding the `runs` lock, so they cannot interleave into a gap
    // where neither side acts: either we observe the tombstone here, or
    // `run_cancel` observes our registration there.
    let (cancelled_during_spawn, replaced_child) = {
        let mut runs = runs
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if pending_cancel
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&key)
            .is_some()
        {
            (true, None)
        } else {
            (false, runs.insert(key.clone(), child.clone()))
        }
    };
    if let Some(old_child) = replaced_child {
        terminate_owned_child(&old_child);
    }
    if cancelled_during_spawn {
        // Don't register; kill now. The pumps/reaper below still run so the child
        // is reaped (no zombie) and the exit event still fires for the UI.
        terminate_owned_child(&child);
    }
    teardowns.spawn(move || {
        // Join both output pumps concurrently with leader observation. The
        // child stays registered and unreaped while a natural-exit leader gives
        // inherited pipes a bounded drain window.
        let (drained_tx, drained_rx) = std::sync::mpsc::channel::<()>();
        std::thread::spawn(move || {
            if let Some(handle) = out_handle {
                let _ = handle.join();
            }
            if let Some(handle) = err_handle {
                let _ = handle.join();
            }
            let _ = drained_tx.send(());
        });
        let (status, output_drained) =
            wait_for_owned_child_and_output_drain(&child, &drained_rx, OUTPUT_DRAIN_GRACE);
        // A hidden/unresponsive WebView can leave both pumps waiting for an
        // acknowledgement after the child already exited. The drain window
        // preserves normal tail output; after it expires, cancel the flow so
        // the pump joiner cannot leak forever.
        if !output_drained {
            output_flow.cancel();
            let _ = drained_rx.recv_timeout(REAP_GRACE);
        }
        let code = status.and_then(|status| status.code()).unwrap_or(-1);
        // Remove only after coordinated drain/termination has completed. A late
        // run_cancel that sees an already-reaped OwnedChild is harmless: the
        // state guard returns its stored status and never signals the old pid.
        // Only remove the entry if it still maps to OUR child handle — a new run
        // that reused the key must not lose its live registration.
        {
            let mut runs = runs
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if runs
                .get(&key)
                .is_some_and(|registered| Arc::ptr_eq(registered, &child))
            {
                runs.remove(&key);
            }
        }
        {
            let mut flows = output_flows
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if flows
                .get(&key)
                .is_some_and(|registered| Arc::ptr_eq(registered, &output_flow))
            {
                flows.remove(&key);
            }
        }
        let _ = app.emit_to(label.as_str(), &exit_event, code);
        // Do not clear `pending_cancel[key]` here. Once this reaper removed its
        // own child above, a same-key successor may enter its spawn window and
        // install a newer cancellation token while these pumps drain. This old
        // generation owns no such token; the registering successor or the
        // token-checked expiry worker is responsible for removing it.
        release_pending_cancel_if_owned(&pending_cancel, &key, None);
    });
}

/// Cancel an in-flight Julia run by id, killing its whole process group.
/// Idempotent. The registry entry owns a shared `Child` handle, and both the
/// reaper and cancellation check it under one mutex. A child that was already
/// reaped is never signaled; a live child cannot have had its pid reused. The
/// potentially slow termination happens after the registry guard is dropped so
/// it never stalls other run commands.
#[tauri::command]
pub fn run_cancel(
    window: tauri::Window,
    state: State<RunManager>,
    id: String,
) -> Result<(), String> {
    let key = run_key(&window, &id);
    if let Some(flow) = state
        .output_flows
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .remove(&key)
    {
        flow.cancel();
    }
    // Take the `runs` lock as the outer lock for both the remove and the
    // tombstone insert, matching `stream_child`'s ordering, so a cancel that
    // races the spawn cannot slip through a gap: if the child isn't registered
    // yet, we leave a tombstone that `stream_child` will honor on registration.
    let mut pending_expiry: Option<u64> = None;
    let child = {
        let mut runs = state
            .runs
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match runs.remove(&key) {
            Some(child) => Some(child),
            None => {
                let token = state.pending_cancel_seq.fetch_add(1, Ordering::Relaxed);
                state
                    .pending_cancel
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .insert(key.clone(), token);
                pending_expiry = Some(token);
                None
            }
        }
    };
    if let Some(child) = child {
        state.teardowns.spawn(move || {
            terminate_owned_child(&child);
            let _ = wait_owned_child(&child);
        });
    } else if let Some(token) = pending_expiry {
        expire_pending_cancel(state.pending_cancel.clone(), key, token);
    }
    Ok(())
}

/// Acknowledge streamed run/build output after the owning WebView callback has
/// accepted it. Late acknowledgements after exit/cancel are harmless.
#[tauri::command]
pub fn run_ack_output(
    window: tauri::Window,
    state: State<RunManager>,
    id: String,
    count: usize,
) -> Result<(), String> {
    if count == 0 {
        return Ok(());
    }
    if let Some(flow) = state
        .output_flows
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&run_key(&window, &id))
        .cloned()
    {
        flow.acknowledge(count);
    }
    Ok(())
}

fn expire_pending_cancel(
    pending_cancel: Arc<Mutex<HashMap<String, u64>>>,
    key: String,
    token: u64,
) {
    std::thread::spawn(move || {
        std::thread::sleep(PENDING_CANCEL_LIFETIME);
        release_pending_cancel_if_owned(&pending_cancel, &key, Some(token));
    });
}

fn release_pending_cancel_if_owned(
    pending_cancel: &Arc<Mutex<HashMap<String, u64>>>,
    key: &str,
    owned_token: Option<u64>,
) {
    let Some(owned_token) = owned_token else {
        return;
    };
    let mut pending = pending_cancel
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if pending.get(key).copied() == Some(owned_token) {
        pending.remove(key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_julia_uses_explicit_then_default() {
        assert_eq!(
            resolve_julia_with_env(Some("/opt/julia".into()), None, None),
            "/opt/julia"
        );

        let default = resolve_julia_with_env(None, None, None);
        assert_eq!(
            resolve_julia_with_env(Some(String::new()), None, None),
            default
        );

        let search_path = augmented_path(None, None);
        let expected_default = find_program_in_path("julia", &search_path)
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_else(|| "julia".to_string());
        assert_eq!(default, expected_default);
    }

    #[cfg(unix)]
    #[test]
    fn augmented_path_never_collapses_to_empty_when_home_contains_colon() {
        // A ':' in $HOME taints the .juliaup/.cargo entries, which would make
        // env::join_paths fail. Those entries are dropped (not the whole PATH), so
        // PATH stays non-empty (the hardcoded /usr/bin etc. always survive) — for
        // BOTH an inherited PATH and an UNSET one (the case an earlier fix missed,
        // which collapses to empty -> confused-deputy CWD resolution).
        let original = env::join_paths(["/usr/bin", "/bin"]).unwrap();
        let with_path = augmented_path(Some(original.as_os_str()), Some(OsStr::new("/home/a:b")));
        assert!(!with_path.is_empty());
        assert!(env::split_paths(&with_path).any(|d| d == Path::new("/usr/bin")));

        let no_path = augmented_path(None, Some(OsStr::new("/home/a:b")));
        assert!(!no_path.is_empty());
        assert!(env::split_paths(&no_path).any(|d| d == Path::new("/usr/bin")));
    }

    #[cfg(windows)]
    #[test]
    fn windows_uppercase_exe_extension_is_accepted_by_run_profile() {
        // Windows filenames are case-insensitive: an uppercase .EXE must normalize
        // to the base name so a legitimate runtime is not rejected.
        assert_eq!(
            normalized_program_name(r"C:\Python\PYTHON.EXE").as_deref(),
            Some("python")
        );
        assert_eq!(
            normalized_program_name("python3.EXE").as_deref(),
            Some("python3")
        );
        assert!(validate_run_profile_programs("python", r"C:\Python\PYTHON.EXE", &[]).is_ok());
    }

    #[test]
    fn resolve_julia_finds_juliaup_home_bin() {
        let root = std::env::temp_dir().join(format!("lyceum-julia-test-{}", std::process::id()));
        let bin = root.join(".juliaup").join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let executable = bin.join(if cfg!(windows) { "julia.exe" } else { "julia" });
        std::fs::write(&executable, b"").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut permissions = std::fs::metadata(&executable).unwrap().permissions();
            permissions.set_mode(0o755);
            std::fs::set_permissions(&executable, permissions).unwrap();
        }

        let resolved = resolve_julia_with_env(None, None, Some(root.as_os_str()));

        assert_eq!(resolved, executable.to_string_lossy());
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn resolve_julia_ignores_non_executable_path_entries() {
        let root =
            std::env::temp_dir().join(format!("lyceum-julia-non-exec-test-{}", std::process::id()));
        let first = root.join("first");
        let second = root.join("second");
        std::fs::create_dir_all(&first).unwrap();
        std::fs::create_dir_all(&second).unwrap();
        std::fs::write(first.join("julia"), b"").unwrap();
        let executable = second.join("julia");
        std::fs::write(&executable, b"").unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            let mut permissions = std::fs::metadata(&executable).unwrap().permissions();
            permissions.set_mode(0o755);
            std::fs::set_permissions(&executable, permissions).unwrap();
        }
        let path = env::join_paths([first.as_path(), second.as_path()]).unwrap();

        let resolved = resolve_julia_with_env(None, Some(path.as_os_str()), None);

        assert_eq!(resolved, executable.to_string_lossy());
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn resolve_program_uses_first_available_fallback() {
        let root =
            std::env::temp_dir().join(format!("lyceum-run-profile-test-{}", std::process::id()));
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let executable = bin.join("python");
        std::fs::write(&executable, b"").unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            let mut permissions = std::fs::metadata(&executable).unwrap().permissions();
            permissions.set_mode(0o755);
            std::fs::set_permissions(&executable, permissions).unwrap();
        }
        let path = env::join_paths([bin.as_path()]).unwrap();

        let resolved = resolve_program_with_env(
            "definitely-not-a-lyceum-test-command",
            &["python".to_string(), "py".to_string()],
            Some(path.as_os_str()),
            None,
        );

        assert_eq!(resolved, executable.to_string_lossy());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn resolve_program_keeps_explicit_paths() {
        assert_eq!(
            resolve_program_with_env("/opt/tools/runtime", &[], None, None),
            "/opt/tools/runtime"
        );
    }

    #[test]
    fn windows_path_resolution_prefers_npm_cmd_shim_over_extensionless_shell_shim() {
        let root = tempfile::tempdir().expect("create resolver fixture");
        let bin = root.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        std::fs::write(bin.join("typescript-language-server"), b"#!/bin/sh").unwrap();
        std::fs::write(bin.join("typescript-language-server.cmd"), b"@node cli.js").unwrap();
        let path = env::join_paths([bin.as_path()]).unwrap();

        let resolved = find_program_in_path_for_platform(
            "typescript-language-server",
            &path,
            true,
            Path::is_file,
            false,
        );

        assert_eq!(
            resolved.as_deref(),
            Some(bin.join("typescript-language-server.cmd").as_path())
        );
    }

    #[test]
    fn windows_path_resolution_preserves_path_directory_priority() {
        let root = tempfile::tempdir().expect("create resolver fixture");
        let first = root.path().join("first");
        let second = root.path().join("second");
        std::fs::create_dir(&first).unwrap();
        std::fs::create_dir(&second).unwrap();
        std::fs::write(first.join("server.cmd"), b"@node first.js").unwrap();
        std::fs::write(second.join("server.exe"), b"MZ").unwrap();
        let path = env::join_paths([first.as_path(), second.as_path()]).unwrap();

        let resolved =
            find_program_in_path_for_platform("server", &path, true, Path::is_file, false);

        assert_eq!(
            resolved.as_deref(),
            Some(first.join("server.cmd").as_path())
        );
    }

    #[test]
    fn windows_path_resolution_skips_earlier_extensionless_shell_shim() {
        let root = tempfile::tempdir().expect("create resolver fixture");
        let first = root.path().join("first");
        let second = root.path().join("second");
        std::fs::create_dir(&first).unwrap();
        std::fs::create_dir(&second).unwrap();
        std::fs::write(first.join("server"), b"#!/bin/sh").unwrap();
        std::fs::write(second.join("server.cmd"), b"@node second.js").unwrap();
        let path = env::join_paths([first.as_path(), second.as_path()]).unwrap();

        let resolved =
            find_program_in_path_for_platform("server", &path, true, Path::is_file, false);

        assert_eq!(
            resolved.as_deref(),
            Some(second.join("server.cmd").as_path())
        );
    }

    #[test]
    fn windows_explicit_path_can_omit_exe_but_known_extensions_are_not_duplicated() {
        let root = tempfile::tempdir().expect("create resolver fixture");
        let runtime = root.path().join("runtime");
        let executable = runtime.with_extension("exe");
        std::fs::write(&executable, b"MZ").unwrap();
        let empty_path = OsStr::new("");

        let resolved = find_program_in_path_for_platform(
            runtime.to_string_lossy().as_ref(),
            empty_path,
            true,
            Path::is_file,
            false,
        );
        assert_eq!(resolved.as_deref(), Some(executable.as_path()));
        assert_eq!(
            program_path_candidates("SERVER.CMD", true, false),
            vec![OsString::from("SERVER.CMD")]
        );
    }

    #[test]
    fn run_profile_validation_accepts_matching_runtime_names() {
        assert!(validate_run_profile_programs("python", "/opt/python/bin/python3", &[]).is_ok());
        assert!(validate_run_profile_programs("python", "/opt/python/bin/python3.12", &[]).is_ok());
        assert!(validate_run_profile_programs(
            "python",
            "python3",
            &["python".to_string(), "py".to_string()]
        )
        .is_ok());
    }

    #[test]
    fn run_profile_validation_rejects_unknown_or_mismatched_programs() {
        assert!(validate_run_profile_programs("python", "/bin/sh", &[]).is_err());
        assert!(validate_run_profile_programs("unknown", "python3", &[]).is_err());
    }

    #[test]
    fn julia_args_prefers_inline_code_then_file() {
        assert_eq!(
            julia_args(Some("/w/a.jl"), Some("println(1)")),
            vec!["-e".to_string(), "println(1)".to_string()]
        );
        assert_eq!(
            julia_args(Some("/w/a.jl"), None),
            vec!["/w/a.jl".to_string()]
        );
        assert!(julia_args(None, None).is_empty());
    }

    #[test]
    fn line_splitter_splits_on_lf_crlf_and_cr() {
        let mut s = LineSplitter::default();
        let lines = s.feed(b"a\nb\r\nc\rd");
        assert_eq!(lines, vec!["a", "b", "c"]);
        assert_eq!(s.finish(), Some("d".to_string()));
    }

    #[test]
    fn line_splitter_preserves_blank_lines_and_emits_no_trailing_when_empty() {
        let mut s = LineSplitter::default();
        assert_eq!(s.feed(b"\n\n"), vec!["", ""]);
        assert_eq!(s.finish(), None);
    }

    #[test]
    fn line_splitter_pending_cr_carries_across_feeds() {
        let mut s = LineSplitter::default();
        assert_eq!(s.feed(b"abc\r"), vec!["abc"]);
        // The `\n` arriving in the next read must not emit a spurious blank line.
        assert_eq!(s.feed(b"\ndef"), Vec::<String>::new());
        assert_eq!(s.finish(), Some("def".to_string()));
    }

    #[test]
    fn teardown_tracker_joins_work_after_the_active_map_is_drained() {
        let tracker = TeardownTracker::default();
        let mut active = HashMap::from([("main:child".to_string(), ())]);
        let removed: Vec<()> = active.drain().map(|(_, child)| child).collect();
        assert!(active.is_empty());

        let barrier = Arc::new(std::sync::Barrier::new(2));
        let barrier_for_job = barrier.clone();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let cleaned = Arc::new(AtomicBool::new(false));
        let cleaned_for_job = cleaned.clone();
        tracker.spawn(move || {
            drop(removed);
            let _ = started_tx.send(());
            barrier_for_job.wait();
            cleaned_for_job.store(true, Ordering::Release);
        });
        started_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("teardown job started");
        assert_eq!(tracker.pending_count(), 1);

        let tracker_for_shutdown = tracker.clone();
        let (shutdown_tx, shutdown_rx) = std::sync::mpsc::channel();
        let shutdown = std::thread::spawn(move || {
            tracker_for_shutdown.shutdown_and_join();
            let _ = shutdown_tx.send(());
        });
        assert!(matches!(
            shutdown_rx.recv_timeout(Duration::from_millis(100)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ));

        barrier.wait();
        shutdown_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("shutdown joined teardown");
        shutdown.join().unwrap();
        assert!(cleaned.load(Ordering::Acquire));
        assert_eq!(tracker.pending_count(), 0);
    }

    #[test]
    fn teardown_tracker_recovers_poison_and_keeps_registered_jobs_joinable() {
        let tracker = TeardownTracker::default();
        let completed = Arc::new(AtomicBool::new(false));
        let completed_for_job = completed.clone();
        tracker.spawn(move || completed_for_job.store(true, Ordering::Release));
        while !completed.load(Ordering::Acquire) {
            std::thread::yield_now();
        }
        assert_eq!(tracker.pending_count(), 1);

        let state = tracker.state.clone();
        let _ = std::thread::spawn(move || {
            let _guard = state.lock().unwrap();
            panic!("poison teardown tracker for recovery test");
        })
        .join();

        tracker.shutdown_and_join();
        assert_eq!(tracker.pending_count(), 0);
        let ran_synchronously = Arc::new(AtomicBool::new(false));
        let ran_for_job = ran_synchronously.clone();
        tracker.spawn(move || ran_for_job.store(true, Ordering::Release));
        assert!(ran_synchronously.load(Ordering::Acquire));
    }

    #[test]
    fn force_flush_at_max_line_does_not_split_multibyte_utf8() {
        let mut s = LineSplitter::default();
        // Fill to one byte short of the cap, then push the first byte of a 2-byte
        // 'é' (0xC3 0xA9). That push reaches MAX_LINE and force-flushes.
        let mut data = vec![b'a'; LineSplitter::MAX_LINE - 1];
        data.push(0xC3);
        let lines = s.feed(&data);

        assert_eq!(lines.len(), 1, "expected exactly one forced flush");
        assert!(
            !lines[0].contains('\u{FFFD}'),
            "forced flush split a multi-byte char into U+FFFD"
        );
        assert_eq!(lines[0].len(), LineSplitter::MAX_LINE - 1);
        // The orphaned 0xC3 was retained; its continuation byte completes 'é'.
        assert!(s.feed(&[0xA9]).is_empty());
        assert_eq!(s.finish(), Some("é".to_string()));
    }

    #[cfg(unix)]
    #[test]
    fn owned_run_termination_uses_the_live_child_handle_and_reaps() {
        let mut command = Command::new("sh");
        command.args(["-c", "trap '' TERM; while :; do sleep 1; done"]);
        configure_process_group(&mut command);
        let child = own_child_in_new_process_group(command.spawn().expect("spawn owned run"));
        std::thread::sleep(Duration::from_millis(100));

        terminate_owned_child(&child);
        let status = wait_owned_child_until(&child, Duration::from_secs(4))
            .expect("owned child should terminate and reap");

        assert!(!status.success());
    }

    #[cfg(unix)]
    #[test]
    fn owned_termination_recovers_poisoned_lifecycle_mutexes() {
        let mut command = Command::new("sh");
        command.args(["-c", "trap '' TERM; while :; do sleep 1; done"]);
        configure_process_group(&mut command);
        let child = own_child_in_new_process_group(command.spawn().expect("spawn owned run"));

        let termination_for_poison = child.clone();
        assert!(std::thread::spawn(move || {
            let _guard = termination_for_poison.termination.lock().unwrap();
            panic!("poison termination publication mutex");
        })
        .join()
        .is_err());
        let state_for_poison = child.clone();
        assert!(std::thread::spawn(move || {
            let _guard = state_for_poison.state.lock().unwrap();
            panic!("poison owned child state mutex");
        })
        .join()
        .is_err());

        terminate_owned_child(&child);
        let status = wait_owned_child_until(&child, Duration::from_secs(4))
            .expect("poison recovery must still terminate and reap the owned child");
        assert!(!status.success());
    }

    #[test]
    fn stream_child_reap_coordinator_is_manager_tracked() {
        let source = include_str!("julia.rs");
        let body = source
            .split_once("pub(crate) fn stream_child(")
            .expect("stream_child source")
            .1
            .split_once("/// Cancel an in-flight Julia run")
            .expect("stream_child end")
            .0;
        assert!(body.contains("teardowns: TeardownTracker"));
        assert!(body.contains("teardowns.spawn(move ||"));
    }

    #[cfg(unix)]
    #[test]
    fn plain_owned_child_does_not_infer_process_group_ownership() {
        let child = Command::new("sh")
            .args(["-c", "exit 0"])
            .spawn()
            .expect("spawn ungrouped child");
        let child = own_child(child);
        assert_eq!(child.process_group, None);
        assert!(wait_owned_child(&child).is_some_and(|status| status.success()));
    }

    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "linux",
        target_os = "android"
    ))]
    #[test]
    fn instant_exit_retains_configured_group_id_by_construction() {
        let mut command = Command::new("sh");
        command.args(["-c", "exit 0"]);
        configure_process_group(&mut command);
        let child = command.spawn().expect("spawn instant-exit group leader");
        let leader_pid = child.id();
        let deadline = Instant::now() + Duration::from_secs(2);
        while !child_has_exited_without_reaping(&child).expect("observe child without reaping") {
            assert!(Instant::now() < deadline, "instant child did not exit");
            std::thread::sleep(Duration::from_millis(5));
        }

        // Deliberately establish OwnedChild only after the leader has exited.
        // This remains race-free because the configured pgid is the known pid;
        // own_child_in_new_process_group never asks getpgid about the zombie.
        let child = own_child_in_new_process_group(child);
        assert_eq!(child.process_group, Some(leader_pid));
        assert!(wait_owned_child(&child).is_some_and(|status| status.success()));
    }

    #[cfg(unix)]
    #[test]
    fn owned_termination_escalates_before_reaping_the_group_leader() {
        // A leader spawned in its own process group that forks a background
        // grandchild which ignores TERM (mirrors a compiler that traps the soft
        // cancellation). The leader itself exits on TERM. Reaping that leader
        // before the grace-period SIGKILL would make its pgid reusable and leave
        // the grandchild alive; termination must retain ownership through KILL.
        let mut command = Command::new("sh");
        command
            .args([
                "-c",
                "sh -c 'trap \"\" TERM; while :; do sleep 1; done' & echo $!; wait",
            ])
            .stdout(Stdio::piped());
        configure_process_group(&mut command);
        let mut child = command.spawn().expect("spawn group leader");

        // Read the backgrounded grandchild's pid (printed by `echo $!`).
        let mut stdout = child.stdout.take().expect("capture stdout");
        let mut line = Vec::new();
        let mut byte = [0u8; 1];
        loop {
            match stdout.read(&mut byte) {
                Ok(0) => break,
                Ok(_) => {
                    if byte[0] == b'\n' {
                        break;
                    }
                    line.push(byte[0]);
                }
                Err(_) => break,
            }
        }
        let grandchild_pid: i32 = String::from_utf8_lossy(&line)
            .trim()
            .parse()
            .expect("parse grandchild pid");

        let child = own_child_in_new_process_group(child);
        terminate_owned_child(&child);
        let _ = wait_owned_child(&child);

        // The grandchild must be gone (a signal-0 probe fails) within a moment.
        let mut alive = true;
        for _ in 0..50 {
            let reaped = Command::new("kill")
                .args(["-0", &grandchild_pid.to_string()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| !s.success())
                .unwrap_or(true);
            if reaped {
                alive = false;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(40));
        }
        assert!(
            !alive,
            "backgrounded grandchild {grandchild_pid} survived the group kill"
        );
    }

    #[cfg(unix)]
    #[test]
    fn natural_leader_exit_does_not_leave_a_pipe_inheriting_group_member() {
        let mut command = Command::new("sh");
        command
            .args([
                "-c",
                "sh -c 'trap \"\" HUP TERM; while :; do sleep 1; done' & echo $!; exit 0",
            ])
            .stdout(Stdio::piped());
        configure_process_group(&mut command);
        let mut child = command.spawn().expect("spawn natural-exit leader");
        let leader_pid = to_pid_t(child.id()).expect("leader pid");

        let mut stdout = child.stdout.take().expect("capture stdout");
        let mut line = Vec::new();
        let mut byte = [0u8; 1];
        loop {
            stdout.read_exact(&mut byte).expect("read grandchild pid");
            if byte[0] == b'\n' {
                break;
            }
            line.push(byte[0]);
        }
        let grandchild_pid: libc::pid_t = String::from_utf8(line)
            .expect("pid is utf-8")
            .trim()
            .parse()
            .expect("parse grandchild pid");

        let (drained_tx, drained_rx) = std::sync::mpsc::channel();
        let pump_finished = Arc::new(AtomicBool::new(false));
        let pump_finished_for_thread = pump_finished.clone();
        let pump = std::thread::spawn(move || {
            let mut sink = Vec::new();
            let _ = stdout.read_to_end(&mut sink);
            pump_finished_for_thread.store(true, Ordering::Release);
            let _ = drained_tx.send(());
        });
        let child = own_child_in_new_process_group(child);

        let (status, output_drained) =
            wait_for_owned_child_and_output_drain(&child, &drained_rx, Duration::from_millis(100));

        // Fail-safe cleanup for an assertion failure. The test owns the exact
        // captured grandchild, and signals the group only while that child still
        // proves it has the original leader's pgid.
        if !output_drained {
            if process_group_id(grandchild_pid) == Some(leader_pid) {
                send_signal(-leader_pid, libc::SIGKILL);
            } else if process_group_id(grandchild_pid).is_some() {
                send_signal(grandchild_pid, libc::SIGKILL);
            }
            let _ = drained_rx.recv_timeout(Duration::from_secs(2));
        }
        let _ = pump.join();

        assert!(status.is_some_and(|status| status.success()));
        assert!(
            output_drained && pump_finished.load(Ordering::Acquire),
            "natural leader exit left a same-group grandchild holding the output pipe"
        );
    }

    #[test]
    fn old_reaper_cannot_remove_a_newer_pending_cancel_token() {
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let key = "main:run-1";
        pending.lock().unwrap().insert(key.to_string(), 42);

        // A completed run owns no token. This is the exact ownership passed by
        // its post-output-drain cleanup, after a successor may have installed 42.
        release_pending_cancel_if_owned(&pending, key, None);
        assert_eq!(pending.lock().unwrap().get(key), Some(&42));

        // Even an older generation cannot clear the successor; only its exact
        // token-owning expiry/registration path may remove it.
        release_pending_cancel_if_owned(&pending, key, Some(41));
        assert_eq!(pending.lock().unwrap().get(key), Some(&42));
        release_pending_cancel_if_owned(&pending, key, Some(42));
        assert!(!pending.lock().unwrap().contains_key(key));
    }
}

// File content read/write operations exposed to the frontend for the editor (M3).
//
// Reads load a file into the editor; saves write it back atomically (temp file +
// fsync + rename) so a crash, power loss, or full disk during Cmd+S can never
// leave the user's document truncated or half-written. Errors are mapped to
// strings that include the offending path so the frontend can surface a message.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use tauri::{AppHandle, State};

use crate::path_access::{self, PathAccessManager};

/// Monotonic counter making temp-file names unique within this process.
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Serializes atomic replacements of the same resolved file within this
/// process. Tauri may run async commands concurrently, including commands from
/// separate windows, and two simultaneous rename-based saves must not race.
///
/// Gates are removed once the final active/waiting writer releases them, so
/// editing many files does not leave an unbounded per-path cache behind.
#[derive(Default)]
pub struct FileWriteManager {
    path_gates: Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>,
}

impl FileWriteManager {
    fn gate_for(&self, path: &Path) -> Result<Arc<Mutex<()>>, String> {
        let mut gates = self
            .path_gates
            .lock()
            .map_err(|_| "file-write gate registry is poisoned".to_string())?;
        Ok(Arc::clone(
            gates
                .entry(path.to_path_buf())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        ))
    }

    fn release_gate(&self, path: &Path, gate: Arc<Mutex<()>>) {
        // Cleanup is intentionally best-effort. The write has already finished,
        // so a poisoned registry must not report a false save failure and tempt
        // the caller to repeat a successfully committed write.
        let Ok(mut gates) = self.path_gates.lock() else {
            return;
        };
        let is_current_gate = gates
            .get(path)
            .is_some_and(|current| Arc::ptr_eq(current, &gate));
        // At two references, only this function and the registry own the gate:
        // there are no queued writers that could still depend on the entry.
        if is_current_gate && Arc::strong_count(&gate) == 2 {
            gates.remove(path);
        }
        // Relinquish our reference under the registry lock. Otherwise two
        // finishing writers can both count the other and leave an idle gate.
        drop(gate);
    }

    fn with_path_gate<T>(
        &self,
        path: &Path,
        operation: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let gate = self.gate_for(path)?;
        let guard = gate
            .lock()
            .map_err(|_| format!("file-write gate is poisoned: {}", path.display()))?;
        let result = operation();
        drop(guard);
        self.release_gate(path, gate);
        result
    }
}

/// Largest file the text editor will open. Beyond this a read is refused with a
/// clear error instead of slurping gigabytes into the webview.
const MAX_TEXT_FILE_SIZE: u64 = 50 * 1024 * 1024;

/// Largest file `read_file_bytes` will load (PDFs can be large, but a stray
/// multi-GB artifact must not be materialized in memory twice over IPC).
const MAX_BINARY_FILE_SIZE: u64 = 512 * 1024 * 1024;

/// Render a byte count for error messages, e.g. "123.4 MiB".
fn human_size(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KiB", "MiB", "GiB", "TiB"];
    let mut size = bytes as f64;
    let mut unit = 0;
    while size >= 1024.0 && unit < UNITS.len() - 1 {
        size /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} B")
    } else {
        format!("{size:.1} {}", UNITS[unit])
    }
}

/// Read at most `limit + 1` bytes so a regular file that grows after its
/// metadata check cannot turn a bounded editor/search/PDF read into an
/// unbounded allocation. The extra byte distinguishes an exact-limit file from
/// an over-limit one without reading the remainder.
pub(crate) fn read_bytes_capped(path: &Path, limit: u64) -> std::io::Result<Vec<u8>> {
    let mut file = std::fs::File::open(path)?;
    // Reserve the expected file and the growth probe, so a large PDF does
    // not have to be copied through successively larger allocations.
    let expected = file.metadata()?.len().min(limit);
    let mut bytes = Vec::new();
    bytes
        .try_reserve_exact(expected as usize + 1)
        .map_err(std::io::Error::other)?;
    Read::by_ref(&mut file)
        .take(limit.saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(std::io::Error::new(
            std::io::ErrorKind::FileTooLarge,
            format!("file grew beyond the {limit}-byte read limit"),
        ));
    }
    Ok(bytes)
}

/// Read a file to a string. Valid UTF-8 is returned as-is; a file that is not
/// valid UTF-8 (e.g. Latin-1 / legacy encoding) is decoded lossily so it can
/// still be opened and viewed rather than failing the open outright. Files
/// above `MAX_TEXT_FILE_SIZE` are refused (stat'd before reading) so a huge
/// log/dataset cannot wedge the editor.
#[tauri::command(async)]
pub fn read_file(
    app: AppHandle,
    window: tauri::Window,
    access: State<'_, PathAccessManager>,
    path: String,
) -> Result<String, String> {
    let path_ref = Path::new(&path);
    let canonical = path_access::ensure_existing_file_allowed(&app, &window, &access, path_ref)?;
    read_file_impl(&canonical)
}

fn read_file_impl(path: &Path) -> Result<String, String> {
    let display = path.display().to_string();
    let meta = std::fs::metadata(path).map_err(|e| format!("{display}: {e}"))?;
    if meta.len() > MAX_TEXT_FILE_SIZE {
        return Err(format!(
            "{display}: file too large to open ({}, limit {})",
            human_size(meta.len()),
            human_size(MAX_TEXT_FILE_SIZE)
        ));
    }
    if !meta.is_file() {
        return Err(format!("not a regular file: {display}"));
    }
    // Read the bytes once and decode in place: the lossy fallback reuses the
    // already-read buffer instead of reading the file a second time.
    let bytes =
        read_bytes_capped(path, MAX_TEXT_FILE_SIZE).map_err(|e| format!("{display}: {e}"))?;
    match String::from_utf8(bytes) {
        Ok(s) => Ok(s),
        Err(e) => Ok(String::from_utf8_lossy(e.as_bytes()).into_owned()),
    }
}

/// Validate the old file before replacing it without retaining another
/// document-sized buffer. Only an incomplete UTF-8 suffix (up to three bytes)
/// crosses chunk boundaries. Still enforce the size cap if the file grows.
fn existing_file_is_utf8(reader: impl Read, limit: u64) -> std::io::Result<bool> {
    let mut reader = reader.take(limit + 1);
    // Large enough to amortize system calls, small relative to the editor cap.
    let mut buf = [0u8; 64 * 1024];
    let mut carry = 0;
    loop {
        let n = match reader.read(&mut buf[carry..]) {
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            result => result?,
        };
        if reader.limit() == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::FileTooLarge,
                "existing file grew beyond the editor size limit",
            ));
        }
        if n == 0 {
            return Ok(carry == 0);
        }
        let end = carry + n;
        match std::str::from_utf8(&buf[..end]) {
            Ok(_) => carry = 0,
            Err(error) if error.error_len().is_none() => {
                buf.copy_within(error.valid_up_to()..end, 0);
                carry = end - error.valid_up_to();
            }
            Err(_) => return Ok(false),
        }
    }
}

/// Write a string to a file (creating parent dirs as needed). The write is
/// atomic: contents go to a sibling temp file that is flushed and fsynced, then
/// renamed over the target, so the on-disk file is always either the complete
/// old or the complete new version — never a truncated mix.
// The atomic write path reads the old file, flushes and fsyncs the replacement,
// renames it, and syncs its parent directory on Unix. Run that blocking
// filesystem work on Tauri's command thread pool rather than the macOS UI thread.
#[tauri::command(async)]
pub fn write_file(
    app: AppHandle,
    window: tauri::Window,
    access: State<'_, PathAccessManager>,
    writes: State<'_, FileWriteManager>,
    path: String,
    content: String,
) -> Result<(), String> {
    let target =
        path_access::ensure_write_target_allowed(&app, &window, &access, Path::new(&path))?;
    writes
        .with_path_gate(&target, || write_file_impl(&target, &content))
        .map_err(|e| format!("{path}: {e}"))
}

fn write_file_impl(path_ref: &Path, content: &str) -> Result<(), String> {
    // Refuse to clobber a file whose CURRENT on-disk bytes are not valid UTF-8.
    // `read_file` decodes such a file lossily (every invalid byte became U+FFFD)
    // so it can be viewed, but writing the editor's UTF-8 buffer back would
    // silently and irreversibly corrupt the original encoding / binary content.
    // A genuinely absent file and an already-UTF-8 file are unaffected, so normal
    // editing and the first save of a UTF-8 file proceed as before. Other read
    // failures are surfaced: treating "permission denied" as absence would replace
    // an unreadable existing file and destroy bytes the editor never loaded.
    match std::fs::metadata(path_ref) {
        Ok(meta) => {
            if !meta.is_file() {
                return Err(format!("not a regular file: {}", path_ref.display()));
            }
            if meta.len() > MAX_TEXT_FILE_SIZE {
                return Err(format!(
                    "{}: existing file is too large to validate safely ({}, limit {})",
                    path_ref.display(),
                    human_size(meta.len()),
                    human_size(MAX_TEXT_FILE_SIZE)
                ));
            }
            let valid = std::fs::File::open(path_ref)
                .and_then(|file| existing_file_is_utf8(file, MAX_TEXT_FILE_SIZE))
                .map_err(|e| format!("cannot read existing file {}: {e}", path_ref.display()))?;
            if !valid {
                return Err(format!(
                    "{}: refusing to save — the file is not valid UTF-8, and saving would corrupt its contents",
                    path_ref.display()
                ));
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("{}: {error}", path_ref.display())),
    }
    if let Some(parent) = path_ref.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
        }
    }
    write_atomic(path_ref, content.as_bytes()).map_err(|e| e.to_string())
}

/// Atomically replace `path` with `bytes` via a same-directory temp file + fsync
/// + rename. The temp file is removed on any failure so no partial files leak.
fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    write_atomic_with_sequence(path, bytes, &TMP_SEQ)
}

fn write_atomic_with_sequence(
    path: &Path,
    bytes: &[u8],
    sequence: &AtomicU64,
) -> std::io::Result<()> {
    write_atomic_with_sequence_and_parent_sync(path, bytes, sequence, sync_parent_directory)
}

#[cfg(unix)]
fn sync_parent_directory(parent: &Path) -> std::io::Result<()> {
    std::fs::File::open(parent)?.sync_all()
}

// Windows does not support opening a directory with the ordinary File API.
// The replacement file itself is fsynced before the rename on every platform.
#[cfg(not(unix))]
fn sync_parent_directory(_parent: &Path) -> std::io::Result<()> {
    Ok(())
}

fn write_atomic_with_sequence_and_parent_sync(
    path: &Path,
    bytes: &[u8],
    sequence: &AtomicU64,
    sync_parent: impl FnOnce(&Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    // If `path` is a symlink, write through to its real target. `std::fs::rename`
    // does NOT follow a final-component symlink — renaming over the link would
    // replace (destroy) the link entry with a fresh regular file and leave the
    // real target's old content stale. Resolving first means we rename over the
    // resolved file in its own directory, preserving the link. A broken link
    // must fail closed: falling back to its pathname would rename over and
    // destroy the link entry instead of saving through it.
    let resolved = match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            Some(std::fs::canonicalize(path).map_err(|error| {
                std::io::Error::new(
                    error.kind(),
                    format!(
                        "cannot resolve save-target symlink {}: {error}",
                        path.display()
                    ),
                )
            })?)
        }
        _ => None,
    };
    let path = resolved.as_deref().unwrap_or(path);
    let parent = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => PathBuf::from("."),
    };
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("lyceum-file");
    // The temp component is `.{file_name}{suffix}`. Clamp the embedded name so the
    // whole component stays within the 255-byte per-component limit used by
    // APFS/ext4/NTFS — otherwise a legal but near-max-length filename overflows
    // NAME_MAX and the save is refused. The temp name only needs to be unique in
    // `parent` (pid+seq guarantee that), not a faithful copy of the original.
    // ponytail: 255 is the standard component limit; a filesystem with a smaller
    // one would already constrain the original name too.
    const NAME_MAX: usize = 255;
    // `create_new` is the security boundary here. A predictable name may already
    // exist as a symlink inside an untrusted workspace; `File::create` would
    // follow it and truncate its target before the final rename. Claim a fresh
    // directory entry atomically, retrying only ordinary name collisions.
    const MAX_TEMP_ATTEMPTS: usize = 128;
    let mut claimed = None;
    for _ in 0..MAX_TEMP_ATTEMPTS {
        let seq = sequence.fetch_add(1, Ordering::Relaxed);
        let suffix = format!(".lyceum-tmp.{}.{seq}", std::process::id());
        let budget = NAME_MAX.saturating_sub(1 + suffix.len()); // 1 for the leading '.'
        let mut keep = file_name.len().min(budget);
        while keep > 0 && !file_name.is_char_boundary(keep) {
            keep -= 1; // don't split a UTF-8 codepoint
        }
        let tmp = parent.join(format!(".{}{suffix}", &file_name[..keep]));
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
        {
            Ok(file) => {
                claimed = Some((tmp, file));
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    let (tmp, mut file) = claimed.ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "could not claim a unique atomic-save temp file",
        )
    })?;

    // Write fully, flush, and fsync the temp file before swapping it in.
    let write_result = (|| -> std::io::Result<()> {
        let f = &mut file;
        f.write_all(bytes)?;
        f.flush()?;
        f.sync_all()?;
        Ok(())
    })();
    // Close the claimed temp handle before any cleanup or rename. Windows denies
    // removing/renaming an entry while an incompatible handle is still open.
    drop(file);
    if let Err(e) = write_result {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }

    // Preserve the existing file's permissions across the replace.
    if let Ok(meta) = std::fs::metadata(path) {
        if let Err(error) = std::fs::set_permissions(&tmp, meta.permissions()) {
            let _ = std::fs::remove_file(&tmp);
            return Err(error);
        }
    }

    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    // The replacement's contents are durable after the temp-file fsync, but
    // the rename itself is directory metadata. On Unix, sync the containing
    // directory so success also makes that name-to-file update durable.
    sync_parent(&parent)?;
    Ok(())
}

/// Resolve a file path inside the app config dir (settings/keybindings persistence, M10).
#[tauri::command]
pub fn app_config_path(app: tauri::AppHandle, name: String) -> Result<String, String> {
    use tauri::Manager;
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    config_child_path(&dir, &name).map(|path| path.to_string_lossy().to_string())
}

fn config_child_path(dir: &Path, name: &str) -> Result<PathBuf, String> {
    let path = Path::new(name);
    let mut components = path.components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(file_name)), None) if !file_name.is_empty() => {
            Ok(dir.join(file_name))
        }
        _ => Err(format!("invalid config file name: {name}")),
    }
}

/// Read a file's raw bytes (used by the PDF viewer, M6). Files above
/// `MAX_BINARY_FILE_SIZE` are refused (stat'd before reading).
fn read_file_bytes_impl(path: &Path) -> Result<Vec<u8>, String> {
    let display = path.display();
    let meta = std::fs::metadata(path).map_err(|e| format!("{display}: {e}"))?;
    if !meta.is_file() {
        return Err(format!("not a regular file: {display}"));
    }
    if meta.len() > MAX_BINARY_FILE_SIZE {
        return Err(format!(
            "{display}: file too large to open ({}, limit {})",
            human_size(meta.len()),
            human_size(MAX_BINARY_FILE_SIZE)
        ));
    }
    read_bytes_capped(path, MAX_BINARY_FILE_SIZE).map_err(|e| format!("{display}: {e}"))
}

/// Read a file's raw bytes as a binary IPC `Response` (`InvokeResponseBody::Raw`)
/// so the bytes travel as an `ArrayBuffer` — not a JSON `number[]` that would be
/// materialized once as boxed numbers and copied again into a `Uint8Array`.
#[tauri::command(async)]
pub fn read_file_bytes(
    app: AppHandle,
    window: tauri::Window,
    access: State<'_, PathAccessManager>,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    let canonical =
        path_access::ensure_existing_file_allowed(&app, &window, &access, Path::new(&path))?;
    Ok(tauri::ipc::Response::new(read_file_bytes_impl(&canonical)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_write_manager_shares_a_gate_per_path_and_reclaims_it() {
        let manager = FileWriteManager::default();
        let path = Path::new("/workspace/document.txt");
        let first = manager.gate_for(path).expect("first gate");
        let second = manager.gate_for(path).expect("second gate");

        assert!(
            Arc::ptr_eq(&first, &second),
            "the same target must share one serialization gate"
        );
        let guard = first.lock().expect("lock first gate");
        assert!(
            matches!(second.try_lock(), Err(std::sync::TryLockError::WouldBlock)),
            "a concurrent save of the same target must be excluded"
        );
        drop(guard);

        manager.release_gate(path, first);
        assert_eq!(
            manager.path_gates.lock().unwrap().len(),
            1,
            "a gate with another writer reference must remain registered"
        );
        manager.release_gate(path, second);
        assert!(
            manager.path_gates.lock().unwrap().is_empty(),
            "an idle gate must not leak into the registry"
        );
    }

    #[test]
    fn file_write_manager_does_not_serialize_distinct_paths() {
        let manager = FileWriteManager::default();
        let first = manager
            .gate_for(Path::new("/workspace/first.txt"))
            .expect("first gate");
        let second = manager
            .gate_for(Path::new("/workspace/second.txt"))
            .expect("second gate");

        assert!(!Arc::ptr_eq(&first, &second));
        let _first_guard = first.lock().expect("lock first gate");
        let _second_guard = second
            .try_lock()
            .expect("a distinct target must have an independent gate");
    }

    #[test]
    fn file_write_manager_cleans_up_after_an_operation() {
        let manager = FileWriteManager::default();
        let path = Path::new("/workspace/document.txt");

        manager
            .with_path_gate(path, || Ok::<_, String>(()))
            .expect("operation");

        assert!(manager.path_gates.lock().unwrap().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn atomic_write_does_not_follow_a_preexisting_temp_symlink() {
        use std::os::unix::fs::symlink;

        let tmp = tempfile::tempdir().expect("create temp dir");
        let target = tmp.path().join("note.txt");
        let outside = tmp.path().join("outside.txt");
        std::fs::write(&target, b"old").unwrap();
        std::fs::write(&outside, b"outside must survive").unwrap();

        let sequence = AtomicU64::new(0);
        let temp_name = format!(".note.txt.lyceum-tmp.{}.0", std::process::id());
        symlink(&outside, tmp.path().join(temp_name)).unwrap();

        write_atomic_with_sequence(&target, b"new", &sequence).expect("atomic write");

        assert_eq!(std::fs::read(&target).unwrap(), b"new");
        assert_eq!(
            std::fs::read(&outside).unwrap(),
            b"outside must survive",
            "the temp-file create must never follow an existing symlink"
        );
    }

    #[cfg(unix)]
    #[test]
    fn write_file_refuses_to_replace_an_existing_unreadable_file() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempfile::tempdir().expect("create temp dir");
        let target = tmp.path().join("locked.txt");
        std::fs::write(&target, b"secret").unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o000)).unwrap();

        let result = write_file_impl(&target, "replacement");

        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(
            result.is_err(),
            "an unreadable existing file must not be replaced"
        );
        assert_eq!(std::fs::read(&target).unwrap(), b"secret");
    }

    #[test]
    fn save_validation_handles_split_utf8_truncation_and_growth() {
        for split in 1..=3 {
            let bytes = format!("{}😀ß文", "x".repeat(64 * 1024 - split)).into_bytes();
            let size = bytes.len() as u64;
            assert!(existing_file_is_utf8(&bytes[..], size).unwrap());
            assert!(!existing_file_is_utf8(&bytes[..65536], size).unwrap());
            assert_eq!(
                existing_file_is_utf8(&bytes[..], size - 1)
                    .unwrap_err()
                    .kind(),
                std::io::ErrorKind::FileTooLarge
            );
            let mut invalid = bytes;
            invalid[65536] = 0;
            assert!(!existing_file_is_utf8(&invalid[..], size).unwrap());
        }
        assert!(existing_file_is_utf8(&[][..], 0).unwrap());
    }

    #[test]
    fn capped_reader_enforces_the_limit_during_the_read() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let path = tmp.path().join("growing.bin");
        std::fs::write(&path, b"12345").unwrap();

        let error = read_bytes_capped(&path, 4).expect_err("fifth byte must trip the cap");

        assert_eq!(error.kind(), std::io::ErrorKind::FileTooLarge);
    }

    #[test]
    fn write_then_read_round_trips_content() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let path = tmp.path().join("note.txt").to_string_lossy().to_string();
        let content = "hello\nworld\n";

        write_file_impl(Path::new(&path), content).expect("write file");
        let read = read_file_impl(Path::new(&path)).expect("read file");
        assert_eq!(read, content);
    }

    #[test]
    fn read_file_on_nonexistent_path_returns_err() {
        let result = read_file_impl(Path::new("/this/path/should/not/exist/lyceum.txt"));
        assert!(result.is_err());
    }

    #[test]
    fn write_file_creates_missing_parent_dirs() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let path = tmp
            .path()
            .join("nested/sub/dir/config.json")
            .to_string_lossy()
            .to_string();
        write_file_impl(Path::new(&path), "{}").expect("write nested file");
        assert_eq!(
            read_file_impl(Path::new(&path)).expect("read nested file"),
            "{}"
        );
    }

    #[test]
    fn read_file_bytes_round_trips() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let path = tmp.path().join("data.bin");
        let bytes = vec![0u8, 1, 2, 253, 254, 255];
        std::fs::write(&path, &bytes).unwrap();
        // Test the inner helper; the command wraps it in a binary IPC Response.
        assert_eq!(read_file_bytes_impl(&path).expect("read bytes"), bytes);
    }

    #[test]
    fn write_file_atomically_overwrites_existing_content() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let path = tmp.path().join("doc.txt").to_string_lossy().to_string();
        write_file_impl(Path::new(&path), "old contents").expect("initial write");
        write_file_impl(Path::new(&path), "new").expect("overwrite");
        assert_eq!(read_file_impl(Path::new(&path)).expect("read"), "new");
        // No temp files should be left behind in the directory.
        let leftovers: Vec<_> = std::fs::read_dir(tmp.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains("lyceum-tmp"))
            .collect();
        assert!(leftovers.is_empty(), "temp file leaked: {leftovers:?}");
    }

    #[test]
    fn atomic_write_syncs_parent_after_the_replacement_is_visible() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let target = tmp.path().join("doc.txt");
        std::fs::write(&target, b"old").expect("seed target");
        let sequence = AtomicU64::new(0);
        let mut synced_parent = None;

        write_atomic_with_sequence_and_parent_sync(&target, b"new", &sequence, |parent| {
            assert_eq!(
                std::fs::read(&target).expect("replacement must be visible"),
                b"new"
            );
            synced_parent = Some(parent.to_path_buf());
            Ok(())
        })
        .expect("atomic write");

        assert_eq!(synced_parent.as_deref(), Some(tmp.path()));
    }

    // Non-Windows: this exercises the per-component NAME_MAX (255-byte) clamp. On
    // Windows the binding limit is MAX_PATH (260 for the whole path), so a 254-byte
    // name in a temp dir can't be created at all — a different constraint than the
    // clamp targets. The clamp itself still applies on every platform.
    #[cfg(not(windows))]
    #[test]
    fn write_file_atomically_handles_near_max_length_names() {
        // A legal 254-byte filename: the derived temp name must be clamped to stay
        // within NAME_MAX, or File::create fails with ENAMETOOLONG and the save is
        // wrongly refused for a perfectly valid file.
        let tmp = tempfile::tempdir().expect("create temp dir");
        let name = format!("{}.txt", "a".repeat(250)); // 254 bytes
        let path = tmp.path().join(&name);
        write_file_impl(&path, "content").expect("write long-named file");
        assert_eq!(read_file_impl(&path).expect("read back"), "content");
        // And no temp file is left behind.
        let leftovers: Vec<_> = std::fs::read_dir(tmp.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains("lyceum-tmp"))
            .collect();
        assert!(leftovers.is_empty(), "temp file leaked: {leftovers:?}");
    }

    #[test]
    fn read_file_decodes_non_utf8_lossily() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let path = tmp.path().join("latin1.txt").to_string_lossy().to_string();
        // 0xFF is not valid UTF-8; lossy decode should not error.
        std::fs::write(&path, [b'h', b'i', 0xFF]).unwrap();
        let read = read_file_impl(Path::new(&path)).expect("lossy read should succeed");
        assert!(read.starts_with("hi"));
    }

    #[test]
    fn write_file_refuses_to_overwrite_non_utf8_file() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let path = tmp.path().join("latin1.txt").to_string_lossy().to_string();
        // A file that is not valid UTF-8 (Latin-1 'é' = 0xE9). read_file would
        // decode it lossily; saving the editor buffer back must be refused so the
        // original bytes are not destroyed.
        std::fs::write(&path, [b'h', b'i', 0xE9]).unwrap();
        let err = write_file_impl(Path::new(&path), "hi\u{FFFD}").unwrap_err();
        assert!(err.contains("not valid UTF-8"), "got: {err}");
        // The original bytes are untouched.
        assert_eq!(std::fs::read(&path).unwrap(), [b'h', b'i', 0xE9]);
    }

    #[test]
    fn config_child_path_accepts_simple_file_names_only() {
        let root = Path::new("/app/config");

        assert_eq!(
            config_child_path(root, "settings.json").unwrap(),
            root.join("settings.json")
        );
        assert!(config_child_path(root, "../settings.json").is_err());
        assert!(config_child_path(root, "nested/settings.json").is_err());
        assert!(config_child_path(root, "/tmp/settings.json").is_err());
        assert!(config_child_path(root, "").is_err());
    }

    #[test]
    fn write_file_allows_overwriting_utf8_and_creating_new() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        // Overwriting an existing valid-UTF-8 file is allowed.
        let utf8 = tmp.path().join("ok.txt").to_string_lossy().to_string();
        write_file_impl(Path::new(&utf8), "first").expect("create");
        write_file_impl(Path::new(&utf8), "second").expect("overwrite utf8");
        assert_eq!(read_file_impl(Path::new(&utf8)).expect("read"), "second");
    }

    #[cfg(unix)]
    #[test]
    fn write_file_through_symlink_preserves_link_and_updates_target() {
        use std::os::unix::fs::symlink;

        let tmp = tempfile::tempdir().expect("create temp dir");
        let target = tmp.path().join("real.txt");
        let link = tmp.path().join("link.txt");
        std::fs::write(&target, "old").unwrap();
        symlink(&target, &link).unwrap();

        // Saving through the symlink must write the real target's content and
        // leave the symlink intact — not replace the link with a regular file.
        write_file_impl(&link, "new").expect("write via link");

        assert!(
            std::fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink(),
            "symlink was destroyed by the save"
        );
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "new");
        assert_eq!(std::fs::read_to_string(&link).unwrap(), "new");
    }

    #[cfg(unix)]
    #[test]
    fn write_file_preserves_a_broken_final_symlink() {
        use std::os::unix::fs::symlink;

        let tmp = tempfile::tempdir().expect("create temp dir");
        let missing_target = tmp.path().join("missing.txt");
        let link = tmp.path().join("link.txt");
        symlink(&missing_target, &link).unwrap();

        let error = write_file_impl(&link, "new content")
            .expect_err("saving must not replace a broken symlink entry");

        assert!(error.contains("symlink"), "{error}");
        assert!(std::fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink());
        assert!(!missing_target.exists());
    }

    #[test]
    fn write_file_creates_new_file_with_matching_contents() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let path = tmp.path().join("created.txt").to_string_lossy().to_string();
        assert!(read_file_impl(Path::new(&path)).is_err());

        let content = "fresh contents";
        write_file_impl(Path::new(&path), content).expect("write file");
        let read = read_file_impl(Path::new(&path)).expect("read file");
        assert_eq!(read, content);
    }
}

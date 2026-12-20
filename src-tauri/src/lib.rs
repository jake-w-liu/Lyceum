// lyceum backend library entry point.
//
// Tauri commands are the primary IPC mechanism (frontend `invoke(...)` -> Rust).
// Long-lived / streaming concerns (terminal PTY output, LSP messages) will use
// Tauri events in later milestones. For M1 we expose a single `get_app_info`
// command so the status bar can display real platform information end-to-end.

mod app_info;
mod file_ops;
mod fs_ops;
mod git;
mod input_queue;
mod julia;
mod latex;
mod lsp;
#[cfg(target_os = "macos")]
mod macos_service;
mod menu;
mod output_flow;
mod pasteboard;
mod path_access;
mod search;
mod terminal;
mod walk;
mod window_ops;
#[cfg(target_os = "macos")]
mod window_recovery;
mod workspace_paths;
mod workspace_watch;

use std::collections::HashMap;
use std::sync::Mutex;

use app_info::AppInfo;
use tauri::{Emitter, Manager, RunEvent};

/// A WebView can reload independently of its native window (e.g. when WebKit
/// reclaims an inactive renderer). Only a fresh window may consult the global
/// last folder. Current(None) means the user has an empty window.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(tag = "kind", content = "path", rename_all = "camelCase")]
enum WindowWorkspace {
    Fresh,
    Launch(String),
    Current(Option<String>),
}

struct WindowWorkspaces {
    windows: Mutex<HashMap<String, WindowWorkspace>>,
    /// Cold-start folder arguments beyond the first (the first goes to the
    /// initial window). Spilled to their own windows once the event loop is
    /// running and can build them (RunEvent::Ready).
    extra: Mutex<Vec<String>>,
}

impl WindowWorkspaces {
    fn seeded(window_label: &str, dirs: Vec<String>) -> Self {
        let mut extra = dirs.into_iter();
        let first = extra
            .next()
            .map_or(WindowWorkspace::Fresh, WindowWorkspace::Launch);
        Self {
            windows: Mutex::new(HashMap::from([(window_label.to_string(), first)])),
            extra: Mutex::new(extra.collect()),
        }
    }

    /// Take the cold-start extra folders, for the one-shot Ready drain.
    fn take_extra(&self) -> Vec<String> {
        std::mem::take(&mut *self.extra.lock().unwrap_or_else(|e| e.into_inner()))
    }

    fn register(&self, label: &str, dir: Option<String>) -> Result<(), String> {
        let mut windows = self.windows.lock().map_err(|_| "workspace lock poisoned")?;
        windows.insert(
            label.to_string(),
            dir.map_or(WindowWorkspace::Fresh, WindowWorkspace::Launch),
        );
        Ok(())
    }

    fn get(&self, label: &str) -> Result<WindowWorkspace, String> {
        self.windows
            .lock()
            .map_err(|_| "workspace lock poisoned")?
            .get(label)
            .cloned()
            .ok_or_else(|| "unknown workspace window".to_string())
    }

    fn remember(&self, label: &str, root: Option<String>) -> Result<(), String> {
        let mut windows = self.windows.lock().map_err(|_| "workspace lock poisoned")?;
        // A delayed IPC must not recreate state after native window teardown.
        let workspace = windows.get_mut(label).ok_or("unknown workspace window")?;
        *workspace = WindowWorkspace::Current(root);
        Ok(())
    }

    fn remove(&self, label: &str) {
        self.windows
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label);
    }
}

/// Every argv entry that is an existing directory, canonicalized to absolute
/// paths and kept in argument order. Filtering on `is_dir` skips the program
/// name and macOS-injected flags like `-psn_0_12345`, so a plain launch yields
/// an empty list. Relative entries resolve against `launch_cwd` when given —
/// for a forwarded second launch that is the *launching* process's cwd, not
/// the already-running GUI process's cwd.
fn dir_args_from<I: IntoIterator<Item = String>>(
    args: I,
    launch_cwd: Option<&std::path::Path>,
) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    args.into_iter()
        .map(std::path::PathBuf::from)
        .map(|path| match launch_cwd {
            Some(cwd) if path.is_relative() => cwd.join(path),
            _ => path,
        })
        .filter(|path| path.is_dir())
        .filter_map(|path| std::fs::canonicalize(path).ok())
        .map(|path| path.to_string_lossy().into_owned())
        // Duplicate args (`lyceum . .`) would open the same folder twice.
        .filter(|dir| seen.insert(dir.clone()))
        .collect()
}

/// The launch folders for a cold start, resolved from this process's argv.
fn launch_dirs_from_args() -> Vec<String> {
    dir_args_from(std::env::args().skip(1), None)
}

/// Open a window that opens `dir` as its workspace (a plain window for
/// `None`). Shared by the single-instance argv handoff and the cold-start
/// extra-folder drain so both delivery paths behave identically.
fn open_window_for_launch(app: &tauri::AppHandle, dir: Option<String>) {
    let result = window_ops::open_new_window(app, dir);
    if let Err(err) = result {
        eprintln!("failed to open window for launch: {err}");
    }
}

/// Preserve the cross-manager teardown invariant for a destroyed window. The
/// watcher tombstone must exist before its path grants are cleared, otherwise a
/// previously claimed setup can recreate a grant and install in between.
fn teardown_window_workspace_ownership(
    invalidate_watcher: impl FnOnce(),
    clear_path_access: impl FnOnce(),
) {
    invalidate_watcher();
    clear_path_access();
}

/// Tauri may report a destroyed window either just before or just after removing
/// its label from `webview_windows()`. In both cases, the window was the last one
/// exactly when every label still visible to the callback is its own label.
fn destroyed_window_was_last<I, S>(labels: I, destroyed_label: &str) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    labels
        .into_iter()
        .all(|label| label.as_ref() == destroyed_label)
}

/// Returns basic information about the running app and host platform.
/// Used by the status bar (M1) and the command palette / about view later.
#[tauri::command]
fn get_app_info() -> AppInfo {
    app_info::app_info()
}

// Only the calling native window can read or update its recovery state.
#[tauri::command]
fn get_window_workspace(
    window: tauri::Window,
    state: tauri::State<'_, WindowWorkspaces>,
) -> Result<WindowWorkspace, String> {
    state.get(window.label())
}

#[tauri::command]
fn remember_window_workspace(
    window: tauri::Window,
    state: tauri::State<'_, WindowWorkspaces>,
    root: Option<String>,
) -> Result<(), String> {
    state.remember(window.label(), root)
}

#[derive(serde::Serialize)]
struct NativeWindowContentInset {
    x: f64,
    y: f64,
}

/// Return the AppKit chrome inset between Wry's NSWindow-relative drag points
/// and the WKWebView client origin. Native page zoom is handled separately by
/// the frontend and must not be folded into this logical-point value.
#[cfg(target_os = "macos")]
#[tauri::command]
fn native_window_content_inset(window: tauri::Window) -> Result<NativeWindowContentInset, String> {
    let pointer = window.ns_window().map_err(|error| error.to_string())?;
    // SAFETY: Tauri owns this NSWindow for the command's duration and
    // `ns_window` returns its valid AppKit object pointer on the main thread.
    let ns_window = unsafe { &*pointer.cast::<objc2_app_kit::NSWindow>() };
    let frame = ns_window.frame();
    let content = ns_window.contentLayoutRect();
    Ok(NativeWindowContentInset {
        x: ((frame.size.width - content.size.width) / 2.0).max(0.0),
        y: (frame.size.height - content.size.height).max(0.0),
    })
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn native_window_content_inset() -> NativeWindowContentInset {
    NativeWindowContentInset { x: 0.0, y: 0.0 }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // The configured initial window label is `main`. Seed its launch directory
    // before Tauri constructs the WebView, so even an immediate frontend invoke
    // cannot beat setup and observe a false `None`.
    let window_workspaces = WindowWorkspaces::seeded("main", launch_dirs_from_args());
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder
        .manage(window_recovery::StoppedWindows::default())
        .on_web_content_process_terminate(window_recovery::stopped);
    builder
        // Must be the first plugin: a second launch (`lyceum .`, the Finder
        // service, or a direct binary exec) hands its argv to the already-running
        // process and exits, so macOS keeps one dock icon. We open a window per
        // folder it carried, or one plain window when it carried none.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            // Relative argv entries belong to the SECOND process's cwd, not the
            // already-running GUI process's cwd. The plugin forwards that cwd
            // explicitly; ignoring it makes `lyceum .` open the wrong folder (or
            // none) whenever the first instance was launched elsewhere.
            let dirs = if cwd.is_empty() {
                dir_args_from(argv, None)
            } else {
                dir_args_from(argv, Some(std::path::Path::new(&cwd)))
            };
            if dirs.is_empty() {
                open_window_for_launch(app, None);
            } else {
                for dir in dirs {
                    open_window_for_launch(app, Some(dir));
                }
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(window_workspaces)
        .manage(terminal::TerminalManager::default())
        .manage(lsp::LspManager::default())
        .manage(julia::RunManager::default())
        .manage(workspace_watch::WorkspaceWatchManager::default())
        .manage(path_access::PathAccessManager::default())
        .manage(file_ops::FileWriteManager::default())
        .setup(|app| {
            let menu = menu::build_app_menu(app.handle())?;
            app.set_menu(menu)?;
            // Install/refresh the "Open in Lyceum" Finder Quick Action so users
            // can right-click a folder to open it. Best-effort, never fatal.
            #[cfg(target_os = "macos")]
            if let Err(err) = macos_service::ensure_installed() {
                eprintln!("failed to install Finder Quick Action: {err}");
            }
            Ok(())
        })
        // Window labels are never reused (window_ops::WINDOW_SEQUENCE is
        // monotonic), so a destroyed window's backend resources — its workspace
        // watcher, terminal shells, language servers, and Julia runs — would
        // otherwise leak until app exit. Tear them down here. Each manager
        // removes its entries under its own lock and kills/drops after the
        // guard is released; the managers are independent, so no two locks are
        // ever held at once.
        .on_window_event(|window, event| {
            #[cfg(target_os = "macos")]
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                // Tauri defers a user close to the registered JS listener.
                // Only bypass that listener when its renderer has stopped.
                if window
                    .state::<window_recovery::StoppedWindows>()
                    .is_stopped(window.label())
                {
                    api.prevent_close();
                    if let Err(error) = window.destroy() {
                        eprintln!("Failed to close stopped window: {error}");
                    }
                }
            }
            if let tauri::WindowEvent::Destroyed = event {
                let label = window.label();
                #[cfg(target_os = "macos")]
                window
                    .state::<window_recovery::StoppedWindows>()
                    .take(label);
                teardown_window_workspace_ownership(
                    || {
                        window
                            .state::<workspace_watch::WorkspaceWatchManager>()
                            .remove_window(label);
                    },
                    || {
                        // Once tombstoned, a previously claimed setup cannot
                        // install; its stale-setup path revokes any grant it
                        // happens to insert after this clear.
                        window
                            .state::<path_access::PathAccessManager>()
                            .remove_window(window.app_handle(), label);
                    },
                );
                window
                    .state::<terminal::TerminalManager>()
                    .close_sessions_for_window(label);
                window
                    .state::<lsp::LspManager>()
                    .stop_servers_for_window(label);
                window
                    .state::<julia::RunManager>()
                    .cancel_runs_for_window(label);
                // Keep the workspace through renderer reloads, but no longer
                // than the lifetime of the native window.
                if let Some(state) = window.try_state::<WindowWorkspaces>() {
                    state.remove(label);
                }
            }
        })
        // Native menu items carry frontend command ids; window lifecycle
        // commands must run in the backend so they work without a live webview.
        .on_menu_event(|app, event| {
            let id = event.id().0.as_str();
            if id == "app.newWindow" {
                if let Err(err) = window_ops::open_new_window(app, None) {
                    eprintln!("failed to open new window: {err}");
                }
                return;
            }
            #[cfg(target_os = "macos")]
            if id == "window.recover" {
                if let Some(webview) = app
                    .webview_windows()
                    .into_values()
                    .find(|view| view.is_focused().unwrap_or(false))
                {
                    window_recovery::recover(webview.as_ref());
                }
                return;
            }
            if id == "window.close" {
                // Cmd/Ctrl+Shift+W closes only the focused native window and
                // still enters its frontend dirty-document close guard.
                if let Some((_, window)) = app
                    .webview_windows()
                    .into_iter()
                    .find(|(_, win)| win.is_focused().unwrap_or(false))
                {
                    let _ = window.close();
                }
                return;
            }
            if id == "window.next" || id == "window.previous" {
                let direction = if id == "window.next" { 1 } else { -1 };
                if let Err(err) = window_ops::focus_adjacent_window(app, direction) {
                    eprintln!("failed to focus adjacent window: {err}");
                }
                return;
            }
            // The macOS menu bar is app-global, so deliver the command to the
            // focused window ONLY. Broadcasting with app.emit ran it in every
            // window at once — e.g. Open Folder fired in the first window even
            // when clicked from the second. Fall back to a broadcast if no
            // window reports focus (rare; e.g. all minimized).
            let focused_label = app
                .webview_windows()
                .into_iter()
                .find(|(_, win)| win.is_focused().unwrap_or(false))
                .map(|(label, _)| label);
            match focused_label {
                Some(label) => {
                    let _ = app.emit_to(label.as_str(), "menu", id);
                }
                None => {
                    let _ = app.emit("menu", id);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_app_info,
            get_window_workspace,
            remember_window_workspace,
            native_window_content_inset,
            path_access::authorize_workspace_root,
            path_access::revoke_workspace_root,
            fs_ops::read_directory,
            fs_ops::create_file,
            fs_ops::create_directory,
            fs_ops::rename_path,
            fs_ops::move_paths,
            fs_ops::copy_paths,
            fs_ops::move_paths_to_trash,
            fs_ops::restore_trash_batch,
            fs_ops::redo_trash_batch,
            fs_ops::empty_workspace_trash,
            pasteboard::clipboard_file_paths,
            pasteboard::set_clipboard_file_paths,
            search::search_workspace,
            git::git_status,
            file_ops::read_file,
            file_ops::write_file,
            file_ops::read_file_bytes,
            file_ops::app_config_path,
            walk::list_workspace_files,
            terminal::terminal_sessions,
            terminal::terminal_resume,
            terminal::terminal_create,
            terminal::terminal_write,
            terminal::terminal_ack_output,
            terminal::terminal_resize,
            terminal::terminal_close,
            julia::run_process,
            julia::run_julia,
            julia::run_ack_output,
            julia::run_cancel,
            latex::run_latex_build,
            workspace_watch::watch_workspace,
            workspace_watch::workspace_watch_ack,
            workspace_watch::unwatch_workspace,
            window_ops::new_window,
            window_ops::focus_window_relative,
            window_ops::quit_app,
            lsp::lsp_start,
            lsp::lsp_send,
            lsp::lsp_ack_output,
            lsp::lsp_stop
        ])
        .build({
            #[cfg(target_os = "macos")]
            {
                tauri::generate_context!()
            }

            #[cfg(not(target_os = "macos"))]
            {
                tauri::generate_context!(test = true)
            }
        })
        .expect("error while building tauri application")
        .run(|app, event| {
            match event {
                // On quit, tear down every child process we manage so language
                // servers, shells, and Julia runs are never orphaned.
                RunEvent::ExitRequested { .. } => {
                    app.state::<terminal::TerminalManager>().shutdown_all();
                    app.state::<lsp::LspManager>().shutdown_all();
                    app.state::<julia::RunManager>().shutdown_all();
                    // Drop the filesystem watcher too, so its notify worker
                    // threads stop before teardown instead of emitting onto a
                    // closing app handle.
                    app.state::<workspace_watch::WorkspaceWatchManager>()
                        .shutdown_all();
                }
                // Exit once the last window has run its own close guard and been
                // destroyed. Do this for a traffic-light close as well as Cmd+Q:
                // relying on Tauri's original ExitRequested after an async
                // frontend close guard can leave a zero-window, half-shutdown
                // process on macOS. Other windows still keep the app alive.
                RunEvent::WindowEvent {
                    label,
                    event: tauri::WindowEvent::Destroyed,
                    ..
                } if destroyed_window_was_last(app.webview_windows().into_keys(), &label) => {
                    app.exit(0);
                }
                // Cold-start folder args beyond the first (which seeds the
                // initial window). Windows can only be built once the event
                // loop is running, so these spill to their own windows here.
                RunEvent::Ready => {
                    if let Some(state) = app.try_state::<WindowWorkspaces>() {
                        for dir in state.take_extra() {
                            open_window_for_launch(app, Some(dir));
                        }
                    }
                }
                #[cfg(target_os = "macos")]
                RunEvent::Reopen {
                    has_visible_windows: false,
                    ..
                } if app.webview_windows().is_empty() => {
                    // Minimized and hidden windows still belong to the user.
                    // Dock activation must not duplicate their workspace.
                    if let Err(err) = window_ops::open_new_window(app, None).map(|_| ()) {
                        eprintln!("failed to handle app reopen: {err}");
                    }
                }
                _ => {}
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{
        destroyed_window_was_last, dir_args_from, teardown_window_workspace_ownership,
        WindowWorkspace, WindowWorkspaces,
    };
    use std::cell::RefCell;

    #[test]
    fn destroyed_window_is_last_before_or_after_runtime_map_removal() {
        assert!(destroyed_window_was_last(["main"], "main"));
        assert!(destroyed_window_was_last(
            std::iter::empty::<&str>(),
            "main"
        ));
    }

    #[test]
    fn destroyed_window_is_not_last_while_any_other_window_remains() {
        assert!(!destroyed_window_was_last(["main", "main1"], "main"));
        assert!(!destroyed_window_was_last(["main1"], "main"));
    }

    #[test]
    fn relative_second_instance_directory_uses_the_launching_process_cwd() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let workspace = tmp.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();

        let resolved = dir_args_from(
            ["lyceum".to_string(), "workspace".to_string()],
            Some(tmp.path()),
        );

        let expected = workspace.canonicalize().unwrap();
        assert_eq!(resolved, [expected.to_string_lossy().as_ref()]);
    }

    #[test]
    fn second_instance_directories_keep_argument_order() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let a = tmp.path().join("a");
        let b = tmp.path().join("b");
        std::fs::create_dir(&a).unwrap();
        std::fs::create_dir(&b).unwrap();

        let resolved = dir_args_from(
            [
                "lyceum".to_string(),
                a.to_string_lossy().into_owned(),
                "missing".to_string(),
                b.to_string_lossy().into_owned(),
            ],
            Some(tmp.path()),
        );

        let expected: Vec<String> = [a, b]
            .into_iter()
            .map(|p| p.canonicalize().unwrap().to_string_lossy().into_owned())
            .collect();
        assert_eq!(resolved, expected);
    }

    #[test]
    fn cold_start_launch_directory_is_available_before_window_setup() {
        let launch_dirs = WindowWorkspaces::seeded("main", vec!["/workspace".to_string()]);

        assert_eq!(
            launch_dirs.get("main").unwrap(),
            WindowWorkspace::Launch("/workspace".into())
        );
    }

    #[test]
    fn cold_start_extra_directories_wait_for_ready_drain() {
        let launch_dirs = WindowWorkspaces::seeded(
            "main",
            vec![
                "/first".to_string(),
                "/second".to_string(),
                "/third".to_string(),
            ],
        );

        assert_eq!(
            launch_dirs.get("main").unwrap(),
            WindowWorkspace::Launch("/first".into())
        );
        assert_eq!(launch_dirs.take_extra(), ["/second", "/third"]);
        assert!(launch_dirs.take_extra().is_empty());
    }

    #[test]
    fn renderer_reloads_preserve_each_window_until_native_teardown() {
        let state = WindowWorkspaces::seeded("main", vec![]);
        state.register("main7", Some("/book".into())).unwrap();
        state.register("main8", None).unwrap();
        assert_eq!(state.get("main").unwrap(), WindowWorkspace::Fresh);
        assert_eq!(state.get("main8").unwrap(), WindowWorkspace::Fresh);
        for _ in 0..2 {
            assert_eq!(
                state.get("main7").unwrap(),
                WindowWorkspace::Launch("/book".into())
            );
        }

        state.remember("main7", Some("/changed".into())).unwrap();
        state.remember("main", Some("/other".into())).unwrap();
        state.remember("main8", None).unwrap();
        for _ in 0..2 {
            assert_eq!(
                state.get("main7").unwrap(),
                WindowWorkspace::Current(Some("/changed".into()))
            );
            assert_eq!(state.get("main8").unwrap(), WindowWorkspace::Current(None));
        }
        state.remove("main7");
        assert!(state.remember("main7", Some("/stale".into())).is_err());
        assert!(state.get("main7").is_err());
        assert_eq!(
            state.get("main").unwrap(),
            WindowWorkspace::Current(Some("/other".into()))
        );
    }

    #[test]
    fn empty_window_recovery_is_distinct_from_first_launch_on_the_wire() {
        for (workspace, expected) in [
            (WindowWorkspace::Fresh, serde_json::json!({"kind":"fresh"})),
            (
                WindowWorkspace::Launch("/book".into()),
                serde_json::json!({"kind":"launch","path":"/book"}),
            ),
            (
                WindowWorkspace::Current(None),
                serde_json::json!({"kind":"current","path":null}),
            ),
            (
                WindowWorkspace::Current(Some("/book".into())),
                serde_json::json!({"kind":"current","path":"/book"}),
            ),
        ] {
            assert_eq!(serde_json::to_value(workspace).unwrap(), expected);
        }
    }

    #[test]
    fn destroyed_window_tombstones_watcher_before_clearing_path_access() {
        let order = RefCell::new(Vec::new());

        teardown_window_workspace_ownership(
            || order.borrow_mut().push("watcher"),
            || order.borrow_mut().push("access"),
        );

        assert_eq!(order.into_inner(), ["watcher", "access"]);
    }
}

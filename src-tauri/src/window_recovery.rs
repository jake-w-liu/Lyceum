//! WebKit can discard an inactive renderer while the native window, PTYs and
//! other windows remain alive. Override Tauri's automatic reload. Recovery is
//! explicit and only operates on a window whose renderer actually stopped.

use std::{collections::HashMap, sync::Mutex};
use tauri::{Manager, Webview};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

#[derive(Default)]
pub(crate) struct StoppedWindows(Mutex<HashMap<String, String>>);

impl StoppedWindows {
    fn mark(&self, label: &str, original_title: String) -> bool {
        let mut pending = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if pending.contains_key(label) {
            return false;
        }
        pending.insert(label.to_owned(), original_title);
        true
    }

    pub(crate) fn take(&self, label: &str) -> Option<String> {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(label)
    }

    pub(crate) fn is_stopped(&self, label: &str) -> bool {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(label)
    }
}

pub(crate) fn stopped(webview: &Webview) {
    let window = webview.window();
    let label = webview.label();
    let title = window.title().unwrap_or_else(|_| "Lyceum".into());
    if !webview.state::<StoppedWindows>().mark(label, title) {
        return;
    }
    // JSON-RPC state lives in the lost renderer. Its servers can no longer
    // receive a shutdown request or output acknowledgements from that client.
    // Interactive shells survive and pause delivery until listeners return.
    webview
        .state::<crate::terminal::TerminalManager>()
        .detach_window(label);
    webview
        .state::<crate::lsp::LspManager>()
        .stop_servers_for_window(label);
    eprintln!("WebKit stopped the renderer for {label}. Waiting for manual recovery.");
    if let Err(err) =
        window.set_title("Lyceum — Renderer stopped. Choose Window → Recover Stopped Window")
    {
        eprintln!("Failed to show recovery instructions: {err}");
    }
    // A background window must not steal focus, open a new window, or prompt
    // over another task. Its native title and Window menu remain available.
    if !window.is_focused().unwrap_or(false) {
        return;
    }
    let app = webview.app_handle().clone();
    let label = label.to_owned();
    window.dialog()
        .message("WebKit stopped displaying this window. Recover its folder here, or choose Recover Stopped Window from the Window menu later. Unsaved editor changes may be lost.")
        .title("Lyceum")
        .parent(&window)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom("Recover Window".into(), "Later".into()))
        .show(move |accepted| {
            if accepted {
                if let Some(webview) = app.get_webview_window(&label) {
                    recover(webview.as_ref());
                }
            }
        });
}

pub(crate) fn recover(webview: &Webview) {
    let pending = webview.state::<StoppedWindows>();
    let label = webview.label();
    let Some(title) = pending.take(label) else {
        // A healthy window (possibly with unsaved edits) must never reload.
        return;
    };
    match webview.reload() {
        Ok(()) => {
            if let Err(err) = webview.window().set_title(&title) {
                eprintln!("Failed to restore window title: {err}");
            }
        }
        Err(err) => {
            pending.mark(label, title);
            eprintln!("Failed to recover {label}: {err}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::StoppedWindows;

    #[test]
    fn recovery_is_limited_to_stopped_windows_and_consumed_once() {
        let pending = StoppedWindows::default();
        assert_eq!(pending.take("main"), None);
        assert!(pending.mark("main", "Book".into()));
        assert!(pending.is_stopped("main"));
        assert!(!pending.is_stopped("main1"));
        assert!(!pending.mark("main", "Repeated".into()));
        assert_eq!(pending.take("main1"), None);
        assert_eq!(pending.take("main").as_deref(), Some("Book"));
        assert!(!pending.is_stopped("main"));
        assert_eq!(pending.take("main"), None);
    }
}

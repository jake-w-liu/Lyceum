import { useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { type UnlistenFn } from "@tauri-apps/api/event";
import type { Event } from "@tauri-apps/api/event";
import { listenScoped } from "../lib/windowEvents";
import {
  acknowledgeWorkspaceWatch,
  unwatchWorkspace,
  watchWorkspace,
  type WorkspaceFsEvent,
} from "../lib/ipc";
import { reloadOpenEditorPaths } from "../lib/editorReload";
import { useEditorStore } from "../state/editorStore";
import { useGitStore } from "../state/gitStore";
import { useTreeStore } from "../state/treeStore";
import { useWorkspaceStore } from "../state/workspaceStore";

const REFRESH_DEBOUNCE_MS = 150;
const MAX_PENDING_RELOAD_PATHS = 2_000;

function normalizedRoot(path: string | null): string {
  if (!path) return "";
  const normalized = path.replace(/\\/g, "/");
  if (normalized === "/") return normalized;
  return normalized.replace(/\/+$/, "") || normalized;
}

export function useWorkspaceFileWatcher(): void {
  const rootPath = useWorkspaceStore((s) => s.rootPath);

  // Refresh when the window regains focus (catches external edits, terminal
  // git commands, branch switches, etc.). The DOM window "focus" event does not
  // reliably fire on macOS WKWebView OS-window activation, so use Tauri's native
  // window-focus event as the primary signal and keep the DOM listener as a
  // fallback (and for tests / plain-browser dev where getCurrentWindow throws).
  useEffect(() => {
    if (!rootPath) return;
    const refresh = () => {
      if (useWorkspaceStore.getState().rootPath === rootPath) {
        void useGitStore.getState().refresh();
      }
    };
    // Tabs outlive Explorer. Subscribe once per workspace even if the sidebar
    // is hidden or showing search. Mutations and manual refresh bump the nonce.
    const unsubscribe = useTreeStore.subscribe((state, previous) => {
      if (state.refreshNonce !== previous.refreshNonce) refresh();
    });
    window.addEventListener("focus", refresh);
    let disposed = false;
    let unlistenNative: (() => void) | undefined;
    void (async () => {
      try {
        const off = await getCurrentWindow().onFocusChanged(
          ({ payload: focused }) => {
            if (focused) refresh();
          },
        );
        if (disposed) off();
        else unlistenNative = off;
      } catch {
        /* not inside Tauri (tests / browser): the DOM listener is the fallback */
      }
    })();
    return () => {
      disposed = true;
      unsubscribe();
      window.removeEventListener("focus", refresh);
      unlistenNative?.();
    };
  }, [rootPath]);

  useEffect(() => {
    if (!rootPath) {
      void unwatchWorkspace().catch(() => {});
      return;
    }

    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    let refreshTimer = 0;
    const pendingPaths = new Set<string>();
    let pendingTreeRefresh = false;
    let reloadAllOpenDocs = false;

    const clearRefreshTimer = () => {
      if (refreshTimer) {
        window.clearTimeout(refreshTimer);
        refreshTimer = 0;
      }
    };

    const scheduleRefresh = (event: Event<WorkspaceFsEvent>) => {
      if (normalizedRoot(event.payload.root) !== normalizedRoot(rootPath)) return;
      if (!reloadAllOpenDocs) {
        for (const path of event.payload.paths) {
          pendingPaths.add(path);
          if (pendingPaths.size > MAX_PENDING_RELOAD_PATHS) {
            pendingPaths.clear();
            reloadAllOpenDocs = true;
            break;
          }
        }
      }
      const rescan = event.payload.rescan === true;
      reloadAllOpenDocs ||= rescan;
      const gitChanged = Boolean(event.payload.gitChanged);
      pendingTreeRefresh ||= rescan || event.payload.paths.length > 0 || !gitChanged;
      clearRefreshTimer();
      refreshTimer = window.setTimeout(() => {
        refreshTimer = 0;
        const paths = reloadAllOpenDocs
          ? useEditorStore.getState().docs.map((doc) => doc.path)
          : Array.from(pendingPaths);
        const refreshTree = pendingTreeRefresh;
        pendingPaths.clear();
        pendingTreeRefresh = false;
        reloadAllOpenDocs = false;
        if (
          normalizedRoot(useWorkspaceStore.getState().rootPath) !==
          normalizedRoot(rootPath)
        ) {
          return;
        }
        if (refreshTree) {
          useTreeStore.getState().refresh();
          void reloadOpenEditorPaths(paths);
        } else {
          // Git-only notifications have no tree refresh to trigger the query.
          void useGitStore.getState().refresh();
        }
      }, REFRESH_DEBOUNCE_MS);
    };

    void (async () => {
      try {
        const fn = await listenScoped<WorkspaceFsEvent>(
          "workspace:fs-change",
          (event) => {
            try {
              scheduleRefresh(event);
            } finally {
              if (typeof event.payload.watchId === "number") {
                void acknowledgeWorkspaceWatch(event.payload.watchId);
              }
            }
          },
        );
        if (disposed) {
          fn();
          return;
        }
        unlisten = fn;
      } catch {
        if (!disposed) void useGitStore.getState().refresh();
        return;
      }

      try {
        await watchWorkspace(rootPath);
        if (disposed) {
          void unwatchWorkspace(rootPath).catch(() => {});
        }
      } catch {
        /* not running inside Tauri or watcher unavailable */
      }
      // Initial Git discovery also registers any external metadata belonging
      // to linked checkouts. The workspace watch must be ready to receive it.
      if (!disposed) void useGitStore.getState().refresh();
    })();

    return () => {
      disposed = true;
      clearRefreshTimer();
      unlisten?.();
      void unwatchWorkspace(rootPath).catch(() => {});
    };
  }, [rootPath]);
}

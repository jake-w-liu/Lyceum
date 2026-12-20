import { useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

import {
  askDiscard,
  dirtyDocuments,
  hasUnreviewedEdits,
  initialEditorData,
  useEditorStore,
} from "../state/editorStore";
import { useGitStore } from "../state/gitStore";
import {
  initialLspStatusData,
  useLspStatusStore,
} from "../state/lspStatusStore";
import { initialPreviewData, usePreviewStore } from "../state/previewStore";
import { initialSearchData, useSearchStore } from "../state/searchStore";
import { useTreeStore } from "../state/treeStore";
import { useWorkspaceStore } from "../state/workspaceStore";
import { flushSettingsPersistence } from "../lib/settingsPersistence";

export function resetWorkspaceScopedUi(): void {
  useEditorStore.setState(initialEditorData, false);
  usePreviewStore.setState(initialPreviewData, false);
  useTreeStore.getState().reset();
  useSearchStore.setState(initialSearchData, false);
  // clear() also bumps the git refresh sequence so an in-flight status query for
  // the previous workspace root cannot land later and repaint stale decorations.
  useGitStore.getState().clear();
  useLspStatusStore.setState(initialLspStatusData, false);
}

export function useWorkspaceLifecycle(): void {
  // Guard workspace switches behind a discard confirmation for dirty docs.
  useEffect(() => {
    let previousRoot = useWorkspaceStore.getState().rootPath;
    let disposed = false;
    let applying = false;
    const unsubscribe = useWorkspaceStore.subscribe((state) => {
      if (applying) return;
      const nextRoot = state.rootPath;
      if (nextRoot === previousRoot) return;
      const reviewed = dirtyDocuments();
      if (reviewed.size) {
        const requestSeq = state.rootChangeSeq;
        // The native ask dialog is async, so we cannot block the subscriber:
        // revert the root synchronously, then re-apply the switch only if the
        // user confirms discarding.
        applying = true;
        useWorkspaceStore.setState(
          { rootPath: previousRoot, pendingOpenPath: null, pendingOpenPosition: null },
          false,
        );
        applying = false;
        void askDiscard("Discard unsaved changes before switching folders?").then(
          (ok) => {
            if (disposed || !ok) return;
            // An explicit reopen of the original folder also supersedes this request.
            const current = useWorkspaceStore.getState();
            if (current.rootChangeSeq !== requestSeq || current.rootPath !== previousRoot) return;
            if (hasUnreviewedEdits(reviewed)) return;
            previousRoot = nextRoot;
            resetWorkspaceScopedUi();
            applying = true;
            useWorkspaceStore.setState(
              { rootPath: nextRoot, pendingOpenPath: null, pendingOpenPosition: null },
              false,
            );
            applying = false;
          },
        );
        return;
      }
      previousRoot = nextRoot;
      resetWorkspaceScopedUi();
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);

  // Guard the native window close (traffic-light / Alt+F4) behind the same
  // discard confirmation. The original close request is always cancelled
  // synchronously, then we explicitly destroy the window after any async prompt.
  // That keeps the native close path deterministic while preserving the dirty
  // document guard. Degrades to a no-op outside Tauri.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    let closing = false;
    let closeRequestPending = false;
    void (async () => {
      try {
        const currentWindow = getCurrentWindow();
        const off = await currentWindow.onCloseRequested((event) => {
          // Every native close request must be cancelled until the explicit
          // destroy below. A second request can arrive while the discard dialog
          // or persistence flush is still pending; letting that request through
          // would bypass both safeguards.
          event.preventDefault();
          if (closing || closeRequestPending) return;
          closeRequestPending = true;
          void (async () => {
            try {
              const reviewed = dirtyDocuments();
              if (reviewed.size) {
                const ok = await askDiscard(
                  "Discard unsaved changes and close the window?",
                );
                if (!ok) {
                  return;
                }
                if (disposed) return;
              }
              closing = true;
              await flushSettingsPersistence();
              if (disposed || hasUnreviewedEdits(reviewed)) {
                closing = false;
                return;
              }
              await currentWindow.destroy();
            } catch {
              closing = false;
            } finally {
              closeRequestPending = false;
            }
          })();
        });
        // Effect already cleaned up before the listener resolved: detach now.
        if (disposed) off();
        else unlisten = off;
      } catch {
        /* not running inside Tauri */
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
}

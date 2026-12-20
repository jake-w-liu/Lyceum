// A single xterm.js terminal bound to a backend PTY session (M5).
//
// Lifecycle: on mount, create the xterm instance + PTY, stream output in and
// keystrokes out, and keep the PTY sized to the view. On unmount, dispose the
// terminal and close the PTY. Not unit-tested (xterm needs real layout/canvas);
// covered by the terminal store/IPC tests and the `tauri dev` smoke test.

import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import {
  readText as readClipboardText,
  writeText as writeClipboardText,
} from "@tauri-apps/plugin-clipboard-manager";
import "@xterm/xterm/css/xterm.css";
import {
  acknowledgePtyOutput,
  closePty,
  createPty,
  onPtyData,
  onPtyExit,
  resizePty,
  resumePty,
  writePty,
} from "../lib/terminal";
import { DEFAULT_SETTINGS, useSettingsStore } from "../state/settingsStore";
import { useThemeStore } from "../state/themeStore";
import { useWorkspaceStore } from "../state/workspaceStore";
import { getActiveDoc, useEditorStore } from "../state/editorStore";
import { useTerminalStore } from "../state/terminalStore";
import { resolveTerminalCwd } from "../lib/terminalCwd";
import { createOutputBatcher } from "../lib/terminalOutputBatcher";
import { createClipboardPasteQueue } from "../lib/clipboardPasteQueue";
import {
  suppressesNativeTextInsertion,
  terminalKeyOverride,
} from "../lib/terminalKeys";
import { isMac } from "../hooks/useLayoutKeybindings";

// Keep the same line history as the Output panel. xterm stores complete
// cell rows even for short lines, so do not grow it with the session age.
const SCROLLBACK_LINES = 5000;

export interface TerminalViewProps {
  id: string;
  cwd: string | null;
  active: boolean;
  startupCommand?: string;
  resumeId?: string;
}

// xterm colors derived from the active theme's CSS custom properties (read off
// the terminal host so light/high-contrast themes apply), with dark-theme
// fallbacks for environments without the variables (e.g. jsdom).
function xtermThemeFromCss(el: HTMLElement) {
  const styles = getComputedStyle(el);
  const read = (name: string, fallback: string) =>
    styles.getPropertyValue(name).trim() || fallback;
  const foreground = read("--fg", "#d4d4d4");
  return {
    background: read("--bg", "#1c1c1c"),
    foreground,
    cursor: foreground,
    selectionBackground: read("--selection", "#40456a"),
  };
}

// Use a renderer-specific prefix as well: a JavaScript counter restarts on
// recovery and would otherwise collide with a live shell. Use the same
// 128 bits of randomness as a UUID without requiring a secure origin.
const rendererId = crypto.getRandomValues(new Uint32Array(4)).join("_");
// Monotonic per-mount token. Each mount talks to a backend PTY under a unique id
// so a previous mount's cleanup (closePty) can never tear down the PTY belonging
// to a fresh remount that reused the same React-level terminal id.
let terminalMountSeq = 0;

export function TerminalView({
  id,
  cwd,
  active,
  startupCommand,
  resumeId,
}: TerminalViewProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const term = new Terminal({
      fontSize: DEFAULT_SETTINGS.fontSize,
      fontFamily:
        '"SF Mono", "JetBrains Mono", Menlo, Consolas, monospace',
      theme: xtermThemeFromCss(host),
      cursorBlink: true,
      scrollback: SCROLLBACK_LINES,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    try {
      fit.fit();
    } catch {
      // host not laid out yet; ResizeObserver will fit shortly.
    }

    // Unique backend PTY id for this mount (see terminalMountSeq). Uses `_` as
    // the separator because the id is interpolated into Tauri event names
    // (`terminal:data:<ptyId>`), which only allow alphanumerics, `-/:_`.
    const ptyId = resumeId ?? `${id}_${rendererId}_${++terminalMountSeq}`;
    let disposed = false;
    // Coalesce PTY output into one write per animation frame so a backlog (e.g.
    // catching up after the screen unlocks, or a verbose command) doesn't make
    // xterm parse thousands of tiny chunks and stall the UI. See terminalOutputBatcher.
    // The timer is the fallback for when animation frames stop entirely (window
    // minimised/occluded/on another Space): without it the backlog grew for the
    // whole time the window was away and landed as one stalling write on return.
    const outputBatcher = createOutputBatcher({
      write: (bytes, onParsed) => term.write(bytes, onParsed),
      requestFrame: (cb) => requestAnimationFrame(cb),
      cancelFrame: (handle) => cancelAnimationFrame(handle),
      requestTimer: (cb, ms) => window.setTimeout(cb, ms),
      cancelTimer: (handle) => window.clearTimeout(handle),
    });
    // Buffer keystrokes typed before the PTY exists, then flush on ready — so
    // the first characters a user types into a brand-new terminal aren't dropped
    // (and don't reject with "no such terminal").
    let ready = false;
    let exited = false;
    const pending: string[] = [];
    const sendInput = (data: string) => {
      if (disposed || exited) return;
      if (ready) void writePty(ptyId, data);
      else pending.push(data);
    };

    // xterm's hidden helper textarea exists for IME composition, but it also
    // silently accumulates every character the WebView inserts by default —
    // pasted text (xterm's paste handler never calls preventDefault) and
    // Shift-typed capitals (the one printable keydown path xterm returns from
    // without cancelling). xterm's composition helper later re-reads that
    // textarea by offset, so the residue can be sent to the shell a second time.
    // Everything below keeps it empty except while an IME is really composing.
    const textarea = term.textarea;
    let composing = false;
    const onCompositionStart = () => {
      composing = true;
    };
    const onCompositionEnd = () => {
      composing = false;
    };
    // Runs after xterm's own paste listener (same element, so its
    // stopPropagation does not hide the event from us): xterm has already sent
    // the text, we only suppress the native re-insertion.
    const onPaste = (event: Event) => event.preventDefault();
    textarea?.addEventListener("compositionstart", onCompositionStart);
    textarea?.addEventListener("compositionend", onCompositionEnd);
    textarea?.addEventListener("paste", onPaste);

    const pasteQueue = createClipboardPasteQueue({
      readText: readClipboardText,
      // xterm's public paste API normalizes newlines and honors the shell's
      // bracketed-paste mode before emitting through the ordinary onData path.
      paste: (text) => term.paste(text),
      onError: (error) => console.error("terminal clipboard paste failed", error),
    });

    // Clipboard: own Cmd/Ctrl+C and Cmd/Ctrl+V explicitly because WKWebView does
    // not reliably synthesize native clipboard events for terminal textareas.
    // Ctrl+C with no selection still reaches the PTY (interrupt). Backspace is
    // sent explicitly because some WebView/browser key events can be mis-mapped
    // before xterm turns them into terminal bytes.
    term.attachCustomKeyEventHandler((e) => {
      // Not ours to handle — xterm sends the character itself from `keypress`,
      // regardless of defaultPrevented — but the native insertion into the
      // helper textarea must not happen. Never while composing: there the
      // textarea IS the input path and xterm reads the composed text back out.
      if (suppressesNativeTextInsertion(e) && !composing) {
        e.preventDefault();
        return true;
      }
      const override = terminalKeyOverride(e, isMac(), term.hasSelection());
      if (!override) return true;
      switch (override.type) {
        case "send":
          sendInput(override.data);
          break;
        case "copy":
          void writeClipboardText(term.getSelection()).catch((error) =>
            console.error("terminal clipboard copy failed", error),
          );
          break;
        case "paste":
          void pasteQueue.enqueue();
          break;
      }
      // Returning false makes xterm bail out of its keydown handler *before* the
      // point where it would cancel the event, so a key we fully handle has to be
      // cancelled here — otherwise the WebView still runs the native default (a
      // second clipboard write for Cmd+C, an edit of the helper textarea for
      // Backspace) and the chord still reaches window-level keybinding handlers.
      e.preventDefault();
      e.stopPropagation();
      return false;
    });

    const dataDisp = term.onData(sendInput);

    // Keep the xterm colors in sync with the app theme. The `data-theme`
    // attribute is applied by a React effect after the store updates, so read
    // the new CSS variables on the next frame.
    const unsubTheme = useThemeStore.subscribe(() => {
      requestAnimationFrame(() => {
        if (!disposed) term.options.theme = xtermThemeFromCss(host);
      });
    });

    const unlistens: UnlistenLike[] = [];
    const detach = () => unlistens.splice(0).forEach((off) => off());
    const settings = useSettingsStore.getState().settings;
    const resolvedCwd =
      resolveTerminalCwd(
        settings.terminalCwdBehavior,
        useWorkspaceStore.getState().rootPath,
        getActiveDoc(useEditorStore.getState())?.path ?? null,
      ) ?? cwd;

    void (async () => {
      // Held here until handed to `unlistens` so a failure partway through
      // registration (e.g. onPtyExit rejects after onPtyData resolved) can still
      // unlisten what was attached — otherwise that listener would leak, since
      // the cleanup function only tears down what made it into `unlistens`.
      let offData: UnlistenLike | undefined;
      let offExit: UnlistenLike | undefined;
      try {
        // Register listeners BEFORE creating the PTY: the Rust reader thread
        // starts emitting output immediately, so attaching after createPty
        // would drop the initial shell prompt/banner.
        offData = await onPtyData(ptyId, (bytes) =>
          outputBatcher.push(bytes, () => {
            void acknowledgePtyOutput(ptyId);
          }),
        );
        offExit = await onPtyExit(ptyId, () => {
          if (disposed || exited) return;
          exited = true;
          detach();
          pending.length = 0;
          useTerminalStore.getState().clearBackendPtyId(id, ptyId);
          // Drain buffered output first so the exit notice prints after it.
          outputBatcher.flushNow();
          term.write("\r\n\x1b[90m[process exited]\x1b[0m\r\n");
        });
        if (disposed || exited) {
          offData();
          offExit();
          return;
        }
        unlistens.push(offData, offExit);
        // Ownership transferred to `unlistens` (torn down on unmount); the catch
        // must not unlisten them again.
        offData = undefined;
        offExit = undefined;
        if (resumeId) {
          await resumePty(resumeId);
        } else {
          await createPty(ptyId, {
            shell: settings.shellPath || null,
            cwd: resolvedCwd,
            cols: term.cols,
            rows: term.rows,
          });
        }
        // The view may have unmounted while the PTY was being created; close the
        // just-created PTY instead of leaking the shell process.
        if (disposed) {
          void closePty(ptyId);
          return;
        }
        if (exited) return; // a short-lived shell can exit before createPty resolves
        useTerminalStore.getState().setBackendPtyId(id, ptyId);
        // Re-sync the PTY to the CURRENT grid. A resize during the createPty
        // round-trip was sent to a not-yet-existent PTY (and silently dropped),
        // while createPty captured the pre-resize grid and the observer already
        // advanced lastCols/lastRows — so its guard would never re-send. Without
        // this, the PTY stays sized to the old grid and output is misaligned.
        lastCols = term.cols;
        lastRows = term.rows;
        void resizePty(ptyId, term.cols, term.rows);
        // Flush any keystrokes buffered before the PTY existed.
        ready = true;
        for (const chunk of pending) void writePty(ptyId, chunk);
        pending.length = 0;
        if (!resumeId && startupCommand) void writePty(ptyId, startupCommand);
      } catch (e) {
        // Unlisten anything that registered but never reached `unlistens`.
        offData?.();
        offExit?.();
        detach();
        useTerminalStore.getState().clearBackendPtyId(id, ptyId);
        // There is no PTY to flush into, so stop buffering: `pending` would
        // otherwise grow with every keystroke for the life of the dead tab.
        exited = true;
        pending.length = 0;
        if (disposed) return;
        term.write(`\r\nfailed to start terminal: ${String(e)}\r\n`);
      }
    })();

    // Only round-trip a resize to the PTY when the character grid actually
    // changes — a drag-resize fires the observer many times per second but a few
    // px usually keeps the same cols/rows, so the ioctl/IPC would be redundant.
    let lastCols = term.cols;
    let lastRows = term.rows;
    const observer = new ResizeObserver(() => {
      // Skip while hidden (display:none on this host or an ancestor panel/tab →
      // 0 size). Fitting here would collapse the grid to xterm's 2x1 minimum and
      // resize the PTY to match, squeezing all output. The observer fires again
      // with real dimensions when the panel/tab becomes visible.
      if (host.clientWidth === 0 || host.clientHeight === 0) return;
      try {
        fit.fit();
        if (term.cols !== lastCols || term.rows !== lastRows) {
          lastCols = term.cols;
          lastRows = term.rows;
          if (ready && !exited) void resizePty(ptyId, term.cols, term.rows);
        }
      } catch {
        // ignore transient layout errors
      }
    });
    observer.observe(host);

    return () => {
      disposed = true;
      observer.disconnect();
      unsubTheme();
      textarea?.removeEventListener("compositionstart", onCompositionStart);
      textarea?.removeEventListener("compositionend", onCompositionEnd);
      textarea?.removeEventListener("paste", onPaste);
      dataDisp.dispose();
      detach();
      // Cancel any pending batched flush before disposing the terminal so a
      // queued animation frame can't write into a disposed xterm instance.
      outputBatcher.dispose();
      pasteQueue.dispose();
      useTerminalStore.getState().clearBackendPtyId(id, ptyId);
      // StrictMode can clean up the first effect before it owns a session.
      // A successful in-flight create closes itself in the disposed branch.
      if (ready || (resumeId && !useTerminalStore.getState().terminals.some((t) => t.id === id))) {
        void closePty(ptyId);
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, cwd, resumeId]);

  // Re-fit and focus when this terminal becomes the active tab. Guard against a
  // hidden host (0 size) so we never fit to the collapsed 2x1 minimum.
  useEffect(() => {
    if (!active) return;
    const host = hostRef.current;
    if (!host || host.clientWidth === 0 || host.clientHeight === 0) return;
    try {
      fitRef.current?.fit();
    } catch {
      // ignore
    }
    termRef.current?.focus();
  }, [active]);

  return <div className="terminal-view" ref={hostRef} />;
}

type UnlistenLike = () => void;

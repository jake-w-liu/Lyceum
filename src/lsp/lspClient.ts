// LSP client lifecycle (M9): starts a language server per language via the Rust
// bridge, runs the initialize/initialized handshake, and forwards document
// sync + server-pushed diagnostics. Tauri-bound (smoke-tested via `tauri dev`);
// the framing (lsp.rs), JSON-RPC correlation (jsonRpc.ts), and protocol helpers
// (lspProtocol.ts) it builds on are unit-tested.

import type { UnlistenFn } from "@tauri-apps/api/event";
import { createRpcClient, type RpcClient } from "./jsonRpc";
import { lspSend, lspStart, lspStop, onLspExit, onLspMessage } from "./lspBridge";
import { serverForLanguage } from "./servers";
import { buildInitializeParams } from "./lspProtocol";
import { useLspStatusStore } from "../state/lspStatusStore";
import { authorizeWorkspaceRoot } from "../lib/ipc";

export interface LspSession {
  id: string;
  languageId: string;
  rpc: RpcClient;
  ready: Promise<void>;
  initialized: boolean;
  unlistens: UnlistenFn[];
  openDocs: Set<string>;
  /**
   * Server capabilities from the `initialize` result, used to gate Monaco
   * providers so we never issue (e.g.) rename/format requests to a server that
   * does not advertise them. Empty until the handshake resolves.
   */
  capabilities: Record<string, unknown>;
  /** True when this session was spawned by the automatic crash-restart below.
   * A restarted session that dies again is NOT restarted (no crash loop). */
  restarted: boolean;
}

export interface LspContentChange {
  text: string;
  range?: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
  rangeLength?: number;
}

export function supportsIncrementalSync(session: LspSession): boolean {
  const sync = session.capabilities.textDocumentSync;
  if (sync === 2) return true;
  return (
    typeof sync === "object" &&
    sync !== null &&
    (sync as { change?: unknown }).change === 2
  );
}

const sessions = new Map<string, LspSession>();
const restarts = new Map<string, ReturnType<typeof setTimeout>>();

function cancelRestart(languageId: string): void {
  clearTimeout(restarts.get(languageId));
  restarts.delete(languageId);
}

function detach(session: LspSession): void {
  for (const off of session.unlistens.splice(0)) off();
}

async function stopInstance(id: string): Promise<void> {
  try {
    await lspStop(id);
  } catch (error) {
    console.warn("Failed to stop language server", id, error);
  }
}

// Monotonic token making every spawned server's id unique, even across a
// stop/restart of the same language. Without this, a restarted server reuses the
// id `lsp-<lang>` and the previous instance's in-flight `lsp:exit:<id>` event
// would tear down the fresh replacement (and the Rust side would emit a spurious
// exit on the shared channel). A unique id per spawn isolates both event streams.
let lspInstanceSeq = 0;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Diagnostics handler set by the Monaco integration (decouples client<->monaco). */
let diagnosticsSink:
  | ((uri: string, diagnostics: unknown[]) => void)
  | null = null;
export function setDiagnosticsSink(
  fn: (uri: string, diagnostics: unknown[]) => void,
): void {
  diagnosticsSink = fn;
}

/**
 * Provider for the currently-open documents of a language, set by the Monaco
 * integration (decouples client<->monaco). Used when a session (re)starts so
 * already-open models are didOpen-ed: without it their didChanges are dropped
 * (openDocs gate) while hover/completion query a doc the server never saw.
 */
export interface OpenLspDoc {
  uri: string;
  languageId: string;
  text: string;
}
let openDocsProvider: ((languageId: string) => OpenLspDoc[]) | null = null;
export function setOpenDocsProvider(
  fn: (languageId: string) => OpenLspDoc[],
): void {
  openDocsProvider = fn;
}

/** Delay before the single automatic restart after an unexpected server exit. */
const RESTART_DELAY_MS = 1000;
// Keep the shutdown request and the post-exit grace within the native
// two-second termination interval. A hung server cannot block shutdown.
const SHUTDOWN_TIMEOUT_MS = 1500;
const EXIT_GRACE_MS = 150;

export function getSession(languageId: string): LspSession | undefined {
  return sessions.get(languageId);
}

/** Start (or reuse) the language server for a language. Returns null if none configured. */
export async function ensureServer(
  languageId: string,
  rootPath: string | null,
  juliaPath: string | null,
  options?: { isRestart?: boolean },
): Promise<LspSession | null> {
  const existing = sessions.get(languageId);
  if (existing) return existing;
  const config = serverForLanguage(languageId);
  if (!config) return null;

  cancelRestart(languageId);
  const id = `lsp-${languageId}-${(lspInstanceSeq += 1)}`;
  useLspStatusStore.getState().setStatus(languageId, "starting");

  const rpc = createRpcClient({ send: (message) => void lspSend(id, message) });
  rpc.onNotification("textDocument/publishDiagnostics", (params) => {
    const p = params as { uri?: string; diagnostics?: unknown[] };
    if (sessions.get(languageId) === session && p && typeof p.uri === "string") {
      diagnosticsSink?.(p.uri, p.diagnostics ?? []);
    }
  });

  const unlistens: UnlistenFn[] = [];

  const session: LspSession = {
    id,
    languageId,
    rpc,
    // Replaced just below once the handshake promise is constructed.
    ready: Promise.resolve(),
    initialized: false,
    unlistens,
    openDocs: new Set(),
    capabilities: {},
    restarted: options?.isRestart === true,
  };
  sessions.set(languageId, session);

  const ready = (async () => {
    try {
      unlistens.push(await onLspMessage(id, (raw) => rpc.handleMessage(raw)));
      unlistens.push(
        await onLspExit(id, () => {
          rpc.dispose("server exited");
          // Detach this session's webview listeners (lsp:message:<id>/lsp:exit:<id>).
          // The id is never reused, so without this they leak for the window's
          // lifetime on every crash — matching the detach the other teardown
          // paths already do. Safe before the ownership check: a disposed
          // session's listeners are dead regardless of who owns the language now.
          detach(session);
          // Only an UNEXPECTED exit still owns the registry entry: stopServer
          // removes the session before killing, so this branch means a crash.
          if (sessions.get(languageId) !== session) return;
          // Set "off" only when this session STILL owns the language. A stale
          // exit (an old session dying after a newer same-language session became
          // ready) must not clobber the live server's "ready" status back to off.
          useLspStatusStore.getState().setStatus(languageId, "off");
          sessions.delete(languageId);
          // Attempt ONE automatic restart so a crashed server recovers without
          // requiring a new file of that language to be opened. A session that
          // was itself the restart is never restarted again (no crash loop).
          if (session.restarted) return;
          const timer = setTimeout(() => {
            restarts.delete(languageId);
            if (sessions.has(languageId)) return; // already restarted elsewhere
            // Nothing of this language open anymore (e.g. editor unmounted and
            // stopped the servers): a restart would leak a headless server.
            if ((openDocsProvider?.(languageId) ?? []).length === 0) return;
            void ensureServer(languageId, rootPath, juliaPath, {
              isRestart: true,
            }).catch(() => {});
          }, RESTART_DELAY_MS);
          restarts.set(languageId, timer);
        }),
      );
      // A concurrent stopServer (e.g. the editor unmounting during a cold-start
      // handshake) may have removed this session while we were awaiting the
      // listener registrations above. Its `unlistens` was empty when it ran, so
      // nothing got torn down — detect that here and self-clean instead of leaking
      // the listeners AND spawning a server the user already asked to stop.
      if (sessions.get(languageId) !== session) {
        detach(session);
        rpc.dispose("stopped during startup");
        return;
      }
      if (rootPath) await authorizeWorkspaceRoot(rootPath);
      if (sessions.get(languageId) !== session) return;
      await lspStart(id, config.id, rootPath, juliaPath);
      // A stop can beat the start IPC. The backend key includes the unique
      // instance id, so a replacement cannot reap this process for us.
      if (sessions.get(languageId) !== session) {
        detach(session);
        rpc.dispose("stopped during startup");
        await stopInstance(id);
        return;
      }
      const initResult = await rpc.request<{
        capabilities?: Record<string, unknown>;
      }>("initialize", buildInitializeParams(rootPath));
      if (sessions.get(languageId) !== session) return;
      session.capabilities = initResult?.capabilities ?? {};
      rpc.notify("initialized", {});
      session.initialized = true;
      // Snapshot live models only now. Replaying pre-initialize incremental
      // edits against these same snapshots would apply each edit twice.
      for (const doc of openDocsProvider?.(languageId) ?? []) {
        didOpen(session, doc.uri, doc.languageId, doc.text);
      }
      useLspStatusStore.getState().setStatus(languageId, "ready");
    } catch (e) {
      // Start/initialize failed (e.g. server binary missing OR a started server
      // that never answers initialize within the cap): tear everything down and
      // un-cache so a later open retries cleanly instead of reusing a dead session.
      detach(session);
      rpc.dispose("lsp init failed");
      // Only downgrade to "error" / un-cache when this session STILL owns the
      // language — a concurrent stopServer (which already set "off" and disposed
      // the rpc, rejecting this initialize) must not be clobbered back to "error".
      if (sessions.get(languageId) === session) {
        useLspStatusStore.getState().setStatus(languageId, "error");
        sessions.delete(languageId);
      }
      await stopInstance(id);
      throw e instanceof Error ? e : new Error(String(e));
    }
  })();
  session.ready = ready;
  // Defensive: ensure the ready rejection is never an unhandled rejection even
  // if no caller awaits it.
  void ready.catch(() => {});
  return session;
}

// These notifications are synchronous so a provider or a save can flush
// pending edits before issuing a request, even within the same event turn.
export function didOpen(
  session: LspSession,
  uri: string,
  languageId: string,
  text: string,
): void {
  if (!session.initialized || sessions.get(languageId) !== session || session.openDocs.has(uri)) return;
  session.openDocs.add(uri);
  session.rpc.notify("textDocument/didOpen", {
    textDocument: { uri, languageId, version: 1, text },
  });
}

function ownsDocument(session: LspSession, uri: string): boolean {
  return sessions.get(session.languageId) === session && session.openDocs.has(uri);
}

export function didChange(
  session: LspSession,
  uri: string,
  version: number,
  change: string | LspContentChange[],
): void {
  if (!ownsDocument(session, uri)) return;
  session.rpc.notify("textDocument/didChange", {
    textDocument: { uri, version },
    contentChanges: typeof change === "string" ? [{ text: change }] : change,
  });
}

export function didSave(session: LspSession, uri: string, text: string): void {
  if (!ownsDocument(session, uri)) return;
  const sync = session.capabilities.textDocumentSync;
  if (!sync || typeof sync !== "object") return;
  const save = (sync as { save?: boolean | { includeText?: boolean } }).save;
  if (!save) return;
  session.rpc.notify("textDocument/didSave", {
    textDocument: { uri },
    ...(typeof save === "object" && save.includeText === true ? { text } : {}),
  });
}

export function didClose(session: LspSession, uri: string): void {
  if (!ownsDocument(session, uri)) return;
  session.openDocs.delete(uri);
  session.rpc.notify("textDocument/didClose", { textDocument: { uri } });
}

/** Stop and dispose a language server (used for shutdown/restart). Attempts the
 * LSP shutdown/exit handshake so the server can clean up, then force-kills. */
export async function stopServer(languageId: string): Promise<void> {
  cancelRestart(languageId);
  const session = sessions.get(languageId);
  if (!session) return;
  // Drop from the registry first so a late exit event can't act on it and a
  // concurrent ensureServer starts a fresh instance under a new id.
  sessions.delete(languageId);
  useLspStatusStore.getState().setStatus(languageId, "off");

  // Best-effort graceful shutdown per the spec (shutdown request, then exit
  // notification) before the force-kill. The message listener stays attached
  // across the round-trip so the shutdown response can be routed.
  if (session.initialized) {
    try {
      await withTimeout(session.rpc.request("shutdown"), SHUTDOWN_TIMEOUT_MS);
      session.rpc.notify("exit");
      await delay(EXIT_GRACE_MS);
    } catch {
      // Server unresponsive — fall through to the force-kill below.
    }
  }

  detach(session);
  session.rpc.dispose("stopped");
  await stopInstance(session.id);
}

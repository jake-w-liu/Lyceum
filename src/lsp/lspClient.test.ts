import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const lspStartMock = vi.fn();
const lspSendMock = vi.fn();
const lspStopMock = vi.fn();
const onLspMessageMock = vi.fn();
const onLspExitMock = vi.fn();

vi.mock("./lspBridge", () => ({
  lspStart: (...args: unknown[]) => lspStartMock(...args),
  lspSend: (...args: unknown[]) => lspSendMock(...args),
  lspStop: (...args: unknown[]) => lspStopMock(...args),
  onLspMessage: (...args: unknown[]) => onLspMessageMock(...args),
  onLspExit: (...args: unknown[]) => onLspExitMock(...args),
}));

import {
  didChange,
  didClose,
  didOpen,
  didSave,
  ensureServer,
  getSession,
  supportsIncrementalSync,
  setOpenDocsProvider,
  stopServer,
} from "./lspClient";
import type { LspSession } from "./lspClient";
import { initialLspStatusData, useLspStatusStore } from "../state/lspStatusStore";

function sentMethods(calls: unknown[][]): string[] {
  return calls.map(([, raw]) => JSON.parse(raw as string).method as string);
}

describe("ensureServer", () => {
  beforeEach(async () => {
    await stopServer("julia");
    lspStartMock.mockReset().mockResolvedValue(undefined);
    lspStopMock.mockReset().mockResolvedValue(undefined);
    onLspExitMock.mockReset().mockResolvedValue(() => {});
    useLspStatusStore.setState(initialLspStatusData, false);
    let onMessage: ((raw: string) => void) | null = null;
    onLspMessageMock.mockReset().mockImplementation(async (_id, cb) => {
      onMessage = cb as (raw: string) => void;
      return () => {};
    });
    lspSendMock.mockReset().mockImplementation(async (_id, raw) => {
      const message = JSON.parse(raw as string);
      if (message.method === "initialize") {
        queueMicrotask(() =>
          onMessage?.(
            JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: { capabilities: { hoverProvider: true } },
            }),
          ),
        );
      }
    });
  });

  afterEach(async () => {
    await stopServer("julia");
  });

  it("caches a starting session so concurrent opens do not double-start a server", async () => {
    const first = ensureServer("julia", "/w", null);
    const second = ensureServer("julia", "/w", null);

    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    await a?.ready;

    expect(onLspMessageMock).toHaveBeenCalledTimes(1);
    expect(onLspExitMock).toHaveBeenCalledTimes(1);
    expect(lspStartMock).toHaveBeenCalledTimes(1);
    expect(useLspStatusStore.getState().byLanguage.julia).toBe("ready");
  });

  it("orders change before save and sends saved text only if requested", async () => {
    const session = (await ensureServer("julia", "/w", null))!;
    await session.ready;
    const uri = "file:///w/x.jl";
    didOpen(session, uri, "julia", "old");
    lspSendMock.mockClear();
    didSave(session, uri, "ignored");
    session.capabilities.textDocumentSync = { save: false };
    didSave(session, uri, "ignored");
    session.capabilities.textDocumentSync = { save: true };
    didChange(session, uri, 2, "new");
    didSave(session, uri, "new");
    session.capabilities.textDocumentSync = { save: { includeText: true } };
    didSave(session, uri, "exact bytes");
    didClose(session, uri);
    didSave(session, uri, "closed");
    expect(sentMethods(lspSendMock.mock.calls)).toEqual([
      "textDocument/didChange", "textDocument/didSave",
      "textDocument/didSave", "textDocument/didClose",
    ]);
    const params = lspSendMock.mock.calls.map(([, raw]) => JSON.parse(raw).params);
    expect(params[1]).toEqual({ textDocument: { uri } });
    expect(params[2]).toEqual({ textDocument: { uri }, text: "exact bytes" });
  });

  it("reaps a late start by its original id without touching its replacement", async () => {
    let release!: () => void;
    lspStartMock.mockReturnValueOnce(new Promise<void>((resolve) => { release = resolve; }));
    const detach = vi.fn();
    onLspExitMock.mockResolvedValueOnce(detach);
    const old = (await ensureServer("julia", "/w", null))!;
    await vi.waitFor(() => expect(lspStartMock).toHaveBeenCalledTimes(1));
    await stopServer("julia");
    const replacement = (await ensureServer("julia", "/w", null))!;
    await replacement.ready;
    release();
    await old.ready;
    expect(detach).toHaveBeenCalledTimes(1);
    expect(lspStopMock.mock.calls).toEqual([[old.id], [old.id]]);
    expect(getSession("julia")).toBe(replacement);
  });

  it("only sends didChange for docs the server was told are open", async () => {
    const session = await ensureServer("julia", "/w", null);
    expect(session).not.toBeNull();
    await session?.ready;
    const uri = "file:///w/a.jl";

    // Before didOpen: a change must be dropped (no didChange-before-didOpen).
    lspSendMock.mockClear();
    await didChange(session!, uri, 2, "v2");
    expect(sentMethods(lspSendMock.mock.calls)).not.toContain(
      "textDocument/didChange",
    );

    // After didOpen: a change is delivered.
    await didOpen(session!, uri, "julia", "v1");
    lspSendMock.mockClear();
    await didChange(session!, uri, 3, "v3");
    expect(sentMethods(lspSendMock.mock.calls)).toContain(
      "textDocument/didChange",
    );

    // After didClose: a late debounced change must be dropped (no after-close).
    await didClose(session!, uri);
    lspSendMock.mockClear();
    await didChange(session!, uri, 4, "v4");
    expect(sentMethods(lspSendMock.mock.calls)).not.toContain(
      "textDocument/didChange",
    );
  });

  it("sends incremental content changes without a full-document snapshot", async () => {
    const session = await ensureServer("julia", "/w", null);
    await session?.ready;
    const uri = "file:///w/incremental.jl";
    await didOpen(session!, uri, "julia", "abc");
    lspSendMock.mockClear();

    await didChange(session!, uri, 2, [
      {
        range: {
          start: { line: 0, character: 1 },
          end: { line: 0, character: 2 },
        },
        rangeLength: 1,
        text: "Z",
      },
    ]);

    const raw = lspSendMock.mock.calls
      .map((call) => JSON.parse(String(call[1])))
      .find((message) => message.method === "textDocument/didChange");
    expect(raw.params.contentChanges).toEqual([
      {
        range: {
          start: { line: 0, character: 1 },
          end: { line: 0, character: 2 },
        },
        rangeLength: 1,
        text: "Z",
      },
    ]);
  });

  it("recognizes numeric and object incremental-sync capabilities", () => {
    const base = { capabilities: {} } as LspSession;
    expect(supportsIncrementalSync(base)).toBe(false);
    expect(
      supportsIncrementalSync({ ...base, capabilities: { textDocumentSync: 2 } }),
    ).toBe(true);
    expect(
      supportsIncrementalSync({
        ...base,
        capabilities: { textDocumentSync: { change: 2 } },
      }),
    ).toBe(true);
  });

  it("didOpens already-open documents when a session becomes ready", async () => {
    setOpenDocsProvider(() => [
      { uri: "file:///w/existing.jl", languageId: "julia", text: "x = 1" },
    ]);
    try {
      const session = await ensureServer("julia", "/w", null);
      await session?.ready;
      // Let the void didOpen continuations run.
      await Promise.resolve();
      await Promise.resolve();

      const opens = lspSendMock.mock.calls
        .map(([, raw]) => JSON.parse(raw as string))
        .filter((m) => m.method === "textDocument/didOpen");
      expect(opens).toHaveLength(1);
      expect(opens[0].params.textDocument.uri).toBe("file:///w/existing.jl");
      expect(session?.openDocs.has("file:///w/existing.jl")).toBe(true);
    } finally {
      setOpenDocsProvider(() => []);
    }
  });

  it("auto-restarts once after an unexpected exit, but never loops", async () => {
    vi.useFakeTimers();
    const exitCallbacks = new Map<string, () => void>();
    onLspExitMock.mockReset().mockImplementation(async (id, cb) => {
      exitCallbacks.set(id as string, cb as () => void);
      return () => {};
    });
    setOpenDocsProvider(() => [
      { uri: "file:///w/a.jl", languageId: "julia", text: "x" },
    ]);
    try {
      const session = await ensureServer("julia", "/w", null);
      await session?.ready;
      expect(lspStartMock).toHaveBeenCalledTimes(1);

      // Unexpected exit (session still registered) -> one automatic restart
      // after a short delay.
      exitCallbacks.get(session!.id)!();
      expect(getSession("julia")).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1500);
      expect(lspStartMock).toHaveBeenCalledTimes(2);

      const restarted = getSession("julia");
      expect(restarted).toBeDefined();
      expect(restarted?.id).not.toBe(session?.id);
      await restarted?.ready;

      // The restarted session dying again must NOT spawn a third server.
      exitCallbacks.get(restarted!.id)!();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(lspStartMock).toHaveBeenCalledTimes(2);
      expect(getSession("julia")).toBeUndefined();
    } finally {
      vi.useRealTimers();
      setOpenDocsProvider(() => []);
    }
  });

  it("a stop during the startup handshake neither starts the server nor leaks listeners", async () => {
    const offMessage = vi.fn();
    let releaseMessage: () => void = () => {};
    onLspMessageMock.mockReset().mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        releaseMessage = resolve;
      });
      return offMessage;
    });

    const pending = ensureServer("julia", "/w", null);
    // The session is cached and the ready IIFE is parked awaiting onLspMessage —
    // stop it now, while `unlistens` is still empty.
    await stopServer("julia");
    // Allow listener registration to complete; the self-clean path must run.
    releaseMessage();
    const session = await pending;
    await session?.ready;

    expect(lspStartMock).not.toHaveBeenCalled();
    // The listener registered after the stop must have been torn down.
    expect(offMessage).toHaveBeenCalledTimes(1);
  });

  it("detaches both listeners when a server exits unexpectedly (no per-crash leak)", async () => {
    vi.useFakeTimers();
    const offMessage = vi.fn();
    const offExit = vi.fn();
    // Replicate the handshake wiring (capture the message callback so the mock
    // `lspSend` can answer `initialize`), but return spyable unlisten functions.
    let onMessage: ((raw: string) => void) | null = null;
    onLspMessageMock.mockReset().mockImplementation(async (_id, cb) => {
      onMessage = cb as (raw: string) => void;
      return offMessage;
    });
    lspSendMock.mockReset().mockImplementation(async (_id, raw) => {
      const message = JSON.parse(raw as string);
      if (message.method === "initialize") {
        queueMicrotask(() =>
          onMessage?.(
            JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }),
          ),
        );
      }
    });
    const exitCallbacks = new Map<string, () => void>();
    onLspExitMock.mockReset().mockImplementation(async (id, cb) => {
      exitCallbacks.set(id as string, cb as () => void);
      return offExit;
    });
    setOpenDocsProvider(() => []);
    try {
      const session = await ensureServer("julia", "/w", null);
      await session?.ready;
      expect(offMessage).not.toHaveBeenCalled();

      // Crash (the session still owns the registry entry).
      exitCallbacks.get(session!.id)!();

      // The message AND exit listeners must both be detached — the crash path was
      // the only teardown path that previously leaked them for the window's life.
      expect(offMessage).toHaveBeenCalledTimes(1);
      expect(offExit).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      setOpenDocsProvider(() => []);
    }
  });

  it("a stale exit does not clobber a newer same-language session's status", async () => {
    vi.useFakeTimers();
    const exitCallbacks = new Map<string, () => void>();
    onLspExitMock.mockReset().mockImplementation(async (id, cb) => {
      exitCallbacks.set(id as string, cb as () => void);
      return () => {};
    });
    setOpenDocsProvider(() => [
      { uri: "file:///w/a.jl", languageId: "julia", text: "x" },
    ]);
    try {
      const a = await ensureServer("julia", "/w", null);
      await a?.ready;

      // A crashes -> removed, one restart scheduled. After the restart B is ready
      // the shared per-language status is "ready" again.
      exitCallbacks.get(a!.id)!();
      await vi.advanceTimersByTimeAsync(1500);
      const b = getSession("julia");
      await b?.ready;
      expect(b?.id).not.toBe(a?.id);
      expect(useLspStatusStore.getState().byLanguage.julia).toBe("ready");

      // A STALE exit for the old session A now arrives (A no longer owns the
      // language): it must NOT reset the live server's status back to "off".
      exitCallbacks.get(a!.id)!();
      expect(useLspStatusStore.getState().byLanguage.julia).toBe("ready");
    } finally {
      vi.useRealTimers();
      setOpenDocsProvider(() => []);
    }
  });
});

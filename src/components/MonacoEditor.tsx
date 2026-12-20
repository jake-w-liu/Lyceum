// Monaco editor host (M3). Default-exported and loaded via React.lazy from
// EditorArea so the (large) monaco bundle + language workers land in a separate
// chunk that is only fetched once the first document opens (perf goal).
//
// One editor instance is reused; each open document gets its own text model
// (keyed by path) so switching tabs preserves cursor/undo state. Content edits
// flow back to the editor store; closing a tab disposes its model.
//
// Not unit-tested: Monaco requires real layout/canvas/workers unavailable in
// jsdom. The editor *store*, language map, tab bar, and file I/O are unit-tested;
// this wrapper is exercised by the `tauri dev` smoke test.

import { useCallback, useEffect, useMemo, useRef } from "react";
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker.js?worker";
import JsonWorker from "monaco-editor/language/json/json.worker.js?worker";
import CssWorker from "monaco-editor/language/css/css.worker.js?worker";
import HtmlWorker from "monaco-editor/language/html/html.worker.js?worker";
import TsWorker from "monaco-editor/language/typescript/ts.worker.js?worker";
import {
  documentRows,
  isTextDoc,
  setPendingEditsFlusher,
  setDocumentSavedListener,
  useEditorStore,
} from "../state/editorStore";
import { useWorkspaceStore } from "../state/workspaceStore";
import { useStatusStore } from "../state/statusStore";
import { useSettingsStore, type Settings } from "../state/settingsStore";
import { monacoThemeFor, useThemeStore } from "../state/themeStore";
import { registerLanguages } from "../editor/monacoLanguages";
import {
  attachMonacoLsp,
  clearLspUriOverride,
  lspUriForModel,
  setLspUriOverride,
  setLspChangeFlusher,
} from "../lsp/monacoLsp";
import {
  didChange,
  didClose,
  didOpen,
  didSave,
  ensureServer,
  getSession,
  stopServer,
  supportsIncrementalSync,
} from "../lsp/lspClient";
import type { LspContentChange, LspSession } from "../lsp/lspClient";
import { documentPath, workspaceDocumentPath } from "../lsp/lspProtocol";
import { serverForLanguage } from "../lsp/servers";
import { setActiveEditor } from "../lib/editorBridge";
import { commandRegistry } from "../commands/commandRegistry";
import { EDIT_DEBOUNCE_MS } from "../lib/uiTiming";
import { reconcileMapMove } from "../lib/rekeyMapEntry";

// Monotonic LSP document version (incremented on every edit across models).
let lspChangeVersion = 1;
// Flush a sustained burst before it holds more than one batch of edit
// metadata or one MiB of UTF-16 insertions. Large pastes go straight through.
const MAX_PENDING_CHANGES = 512;
const MAX_INSERTED_UNITS = (1024 * 1024) / Uint16Array.BYTES_PER_ELEMENT;

// --- Debounced editor->store content sync ----------------------------------
// The dirty transition (clean -> first edit) writes through immediately so the
// tab's dirty dot appears on the first keystroke; while already dirty, writes
// are debounced. Every reader of doc.content (saves, dirty checks, run/build)
// calls flushPendingEdits() first — registered below via setPendingEditsFlusher
// so callers never import this (lazy-loaded) chunk. Module-level state: there
// is at most one host. Inactive model edits write through immediately.
// Keep only the identity and revision, not a second copy of each tab's text.
const modelDocuments = new WeakMap<
  monaco.editor.ITextModel,
  { instanceId: number; reloadVersion: number }
>();

let pendingStoreWrite: {
  path: string;
  model: monaco.editor.ITextModel;
} | null = null;
let storeWriteTimer: ReturnType<typeof setTimeout> | null = null;
const modelSnapshots = new WeakMap<
  monaco.editor.ITextModel,
  { version: number; text: string }
>();

function modelSnapshot(model: monaco.editor.ITextModel): string {
  const version = model.getVersionId();
  const cached = modelSnapshots.get(model);
  if (cached?.version === version) return cached.text;
  // Monaco strips a leading BOM from the editable text. Preserve it on disk.
  const text = model.getValue(undefined, true);
  modelSnapshots.set(model, { version, text });
  return text;
}

function lspText(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function flushPendingStoreWrite(): void {
  if (storeWriteTimer) {
    clearTimeout(storeWriteTimer);
    storeWriteTimer = null;
  }
  const pending = pendingStoreWrite;
  pendingStoreWrite = null;
  if (!pending || pending.model.isDisposed()) return;
  const state = useEditorStore.getState();
  const id = modelDocuments.get(pending.model)?.instanceId;
  if (state.docs.some((doc) => doc.path === pending.path && doc.instanceId === id)) {
    state.updateContent(pending.path, modelSnapshot(pending.model));
  }
}

setPendingEditsFlusher(flushPendingStoreWrite);

// Wire Monaco's web workers for Vite (offline; no CDN). Configured once.
type MonacoEnv = { getWorker: (workerId: string, label: string) => Worker };
(self as unknown as { MonacoEnvironment?: MonacoEnv }).MonacoEnvironment = {
  getWorker(_workerId, label) {
    switch (label) {
      case "json":
        return new JsonWorker();
      case "css":
      case "scss":
      case "less":
        return new CssWorker();
      case "html":
      case "handlebars":
      case "razor":
        return new HtmlWorker();
      case "typescript":
      case "javascript":
        return new TsWorker();
      default:
        return new EditorWorker();
    }
  },
};

function editorOptionsFromSettings(s: Settings): monaco.editor.IEditorOptions {
  return {
    fontSize: s.fontSize,
    fontFamily: s.fontFamily || undefined,
    lineHeight: s.lineHeight || undefined,
    fontLigatures: s.ligatures,
    minimap: { enabled: s.minimap },
    lineNumbers: s.lineNumbers ? "on" : "off",
    wordWrap: s.wordWrap,
  };
}

export default function MonacoEditor() {
  const hostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const modelsRef = useRef<Map<string, monaco.editor.ITextModel>>(new Map());
  // Per-tab Monaco view state (cursor, scroll, folds, selection). This lives on
  // the per-model viewModel that setModel() destroys/recreates, NOT on the text
  // model, so without explicit save/restore every tab switch resets the next tab
  // to scroll-top / (1,1) / folds-open. Keyed by path; re-keyed on rename.
  const viewStatesRef = useRef<
    Map<string, monaco.editor.ICodeEditorViewState | null>
  >(new Map());
  const currentPathRef = useRef<string | null>(null);

  const activePath = useEditorStore((s) => s.activePath);
  // Rebind only when a text document opens, closes or moves. A batched
  // close/reopen at the same path is a new instance, even with identical text.
  const openPaths = useEditorStore(
    useMemo(
      () =>
        documentRows(
          ({ instanceId, path }) => ({ instanceId, path }),
          (row, doc) =>
            row.instanceId === doc.instanceId && row.path === doc.path,
          isTextDoc,
        ),
      [],
    ),
  );
  const reloadVersions = useEditorStore(
    useMemo(
      () =>
        documentRows(
          (doc) => doc.reloadVersion,
          (version, doc) => version === doc.reloadVersion,
          isTextDoc,
        ),
      [],
    ),
  );
  const pendingReveal = useEditorStore((s) => s.pendingReveal);
  const lastDocMoves = useEditorStore((s) => s.lastDocMoves);
  // Per-document (keyed by LSP URI) debounce + pending model, so a change in
  // one document never cancels another document's pending didChange on a fast
  // tab switch (a single shared timer would drop the outgoing doc's last edit).
  // The model (not its text) is stored; the full text is read once at flush.
  const lspChangeTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map(),
  );
  const pendingLspChanges = useRef<
    Map<
      string,
      {
        session: LspSession;
        model: monaco.editor.ITextModel;
        changes: LspContentChange[];
        insertedUnits: number;
      }
    >
  >(new Map());
  const startedLangsRef = useRef<Set<string>>(new Set());

  // Send (and clear) the pending debounced didChange for an LSP URI immediately.
  // Incremental-capable servers receive the accumulated Monaco edit ranges;
  // other servers receive one cached full-document snapshot.
  const flushLspChange = useCallback((uri: string) => {
    const timer = lspChangeTimers.current.get(uri);
    if (timer) {
      clearTimeout(timer);
      lspChangeTimers.current.delete(uri);
    }
    const pending = pendingLspChanges.current.get(uri);
    if (pending) {
      pendingLspChanges.current.delete(uri);
      // A restarted session opens a fresh snapshot of the model, so edits
      // captured by a previous generation must never be replayed against it.
      const { session, model } = pending;
      if (getSession(session.languageId) === session &&
          session.openDocs.has(uri) && !model.isDisposed()) {
        const change = supportsIncrementalSync(session)
          ? pending.changes
          : lspText(modelSnapshot(model));
        void didChange(
          session,
          uri,
          (lspChangeVersion += 1),
          change,
        );
      }
    }
  }, []);

  // Re-home a model left holding a stale, immutable URI by a prior same-language
  // rename: its modelsRef key is the doc's CURRENT path, but the model's URI
  // still points at the renamed-from path. Replace it with a fresh model at the
  // correct URI so the old URI is freed for reuse (the re-homed doc loses undo
  // history — the same tradeoff already accepted for language-changing renames).
  // Detaches it first if it is the bound model; the caller binds the real active
  // model immediately afterward.
  const rehomeStaleModel = useCallback(function rehome(stale: monaco.editor.ITextModel) {
    const editor = editorRef.current;
    let key: string | null = null;
    for (const [k, m] of modelsRef.current) {
      if (m === stale) {
        key = k;
        break;
      }
    }
    const session = getSession(stale.getLanguageId());
    if (session) void didClose(session, lspUriForModel(stale));
    if (editor?.getModel() === stale) editor.setModel(null);
    clearLspUriOverride(stale);
    const content = modelSnapshot(stale);
    const loaded = modelDocuments.get(stale);
    const language = stale.getLanguageId();
    stale.dispose();
    if (key === null) return; // untracked orphan — released above, nothing to re-home
    const uri = monaco.Uri.file(documentPath(key));
    const collision = monaco.editor.getModel(uri);
    if (collision && !collision.isDisposed()) rehome(collision);
    const fresh = monaco.editor.createModel(content, language, uri);
    if (loaded) modelDocuments.set(fresh, loaded);
    fresh.updateOptions({
      tabSize: useSettingsStore.getState().settings.tabSize,
    });
    modelsRef.current.set(key, fresh);
    if (session) void didOpen(session, lspUriForModel(fresh), language, lspText(content));
  }, []);

  // Create the single editor instance once.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    // Register Julia/LaTeX/TOML grammars (Monaco lacks them) before creating,
    // and wire LSP providers (diagnostics/hover/definition/references/completion).
    registerLanguages(monaco);
    attachMonacoLsp(monaco);
    const editor = monaco.editor.create(host, {
      automaticLayout: true,
      theme: monacoThemeFor(useThemeStore.getState().theme),
      scrollBeyondLastLine: false,
      ...editorOptionsFromSettings(useSettingsStore.getState().settings),
    });
    editorRef.current = editor;
    setActiveEditor(editor); // expose to workbench commands (format/goto/rename)

    // Override Monaco's built-in Alt+Z (which toggles Monaco's own wrap, leaving
    // our persisted setting out of sync) so it drives the settings store — the
    // single source of truth that the subscription below applies live. When the
    // editor isn't focused, the global keymap's alt+z handles it instead.
    editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.KeyZ, () => {
      void commandRegistry.execute("editor.toggleWordWrap");
    });

    // Keep Monaco's theme in sync with the app theme.
    const unsubTheme = useThemeStore.subscribe((s) =>
      monaco.editor.setTheme(monacoThemeFor(s.theme)),
    );

    // Apply editor settings live (font, minimap, wrap, line numbers, tab size).
    const unsubSettings = useSettingsStore.subscribe((st) => {
      editor.updateOptions(editorOptionsFromSettings(st.settings));
      modelsRef.current.forEach((m) =>
        m.updateOptions({ tabSize: st.settings.tabSize }),
      );
    });

    const opener = monaco.editor.registerEditorOpener({
      openCodeEditor(source, resource, position) {
        if (resource.scheme !== "file") return false;
        const workspace = useWorkspaceStore.getState();
        const path = workspaceDocumentPath(resource.fsPath, workspace.rootPath);
        if (!path) return false;
        const current = source.getModel();
        if (current && lspUriForModel(current) === resource.toString() &&
            current.uri.toString() === resource.toString()) return false;
        const target = position && ("startLineNumber" in position
          ? { line: position.startLineNumber, column: position.startColumn }
          : { line: position.lineNumber, column: position.column });
        workspace.requestOpenFile(path, target);
        return true;
      },
    });

    setLspChangeFlusher(flushLspChange);
    setDocumentSavedListener((path, saved) => {
      const model = modelsRef.current.get(path);
      if (!model || model.isDisposed()) return;
      const session = getSession(model.getLanguageId());
      if (!session) return;
      const uri = lspUriForModel(model);
      flushLspChange(uri);
      didSave(session, uri, lspText(saved));
    });

    // Bulk edits (for example Rename Symbol) can also change an inactive
    // model. The editor's content event only covers the currently bound one.
    // Model-owned listeners are released when their model is disposed.
    const modelSub = monaco.editor.onDidCreateModel((model) => {
      model.onDidChangeContent(() => {
        if (editor.getModel() === model) return;
        for (const [path, open] of modelsRef.current) {
          if (open !== model) continue;
          const text = modelSnapshot(model);
          useEditorStore.getState().updateContent(path, text);
          const session = getSession(model.getLanguageId());
          if (session) {
            const uri = lspUriForModel(model);
            flushLspChange(uri);
            didChange(session, uri, ++lspChangeVersion, lspText(text));
          }
          break;
        }
      });
    });

    const changeSub = editor.onDidChangeModelContent((event) => {
      const path = currentPathRef.current;
      const model = editor.getModel();
      if (!path || !model) return;
      // Defensive: a pending write for a DIFFERENT doc (tab switched without a
      // flush — should not happen) must land before tracking this one.
      if (pendingStoreWrite && pendingStoreWrite.path !== path) {
        flushPendingStoreWrite();
      }
      const doc = useEditorStore.getState().docs.find((d) => d.path === path);
      const wasClean = !doc || doc.content === doc.savedContent;
      if (wasClean) {
        // First keystroke after a clean state: write through immediately so the
        // tab's dirty dot updates at once.
        if (storeWriteTimer) {
          clearTimeout(storeWriteTimer);
          storeWriteTimer = null;
        }
        pendingStoreWrite = null;
        useEditorStore.getState().updateContent(path, modelSnapshot(model));
      } else {
        pendingStoreWrite = { path, model };
        if (storeWriteTimer) clearTimeout(storeWriteTimer);
        storeWriteTimer = setTimeout(
          flushPendingStoreWrite,
          EDIT_DEBOUNCE_MS,
        );
      }
      const session = getSession(model.getLanguageId());
      if (session) {
        const uri = lspUriForModel(model);
        if (!session.openDocs.has(uri)) return; // didOpen will snapshot the live model.
        const previous = pendingLspChanges.current.get(uri);
        const batch = previous?.model === model && previous.session === session
          ? previous
          : { session, model, changes: [], insertedUnits: 0 };
        const changes: LspContentChange[] = batch.changes;
        // Full-sync servers need only a model reference. Append incremental
        // edits in Monaco order without copying the entire batch per key.
        if (supportsIncrementalSync(session)) {
          for (const change of event.changes) {
            batch.insertedUnits += change.text.length;
            changes.push({
              range: {
                start: {
                  line: change.range.startLineNumber - 1,
                  character: change.range.startColumn - 1,
                },
                end: {
                  line: change.range.endLineNumber - 1,
                  character: change.range.endColumn - 1,
                },
              },
              rangeLength: change.rangeLength,
              text: change.text,
            });
          }
        }
        pendingLspChanges.current.set(uri, batch);
        const existing = lspChangeTimers.current.get(uri);
        if (existing) clearTimeout(existing);
        // Sustained edits or multi-cursor operations may never leave a
        // debounce gap. Bound the number of retained incremental changes.
        if (changes.length >= MAX_PENDING_CHANGES || batch.insertedUnits >= MAX_INSERTED_UNITS) {
          flushLspChange(uri);
          return;
        }
        lspChangeTimers.current.set(
          uri,
          setTimeout(() => flushLspChange(uri), EDIT_DEBOUNCE_MS),
        );
      }
    });

    const selSub = editor.onDidChangeCursorSelection(() => {
      const model = editor.getModel();
      const selection = editor.getSelection();
      useEditorStore
        .getState()
        .setSelection(
          model && selection ? model.getValueInRange(selection) : "",
        );
    });

    // Live Ln/Col for the status bar (isolated store; see statusStore).
    const cursorSub = editor.onDidChangeCursorPosition((e) => {
      useStatusStore
        .getState()
        .setCursor(e.position.lineNumber, e.position.column);
    });

    const models = modelsRef.current;
    const viewStates = viewStatesRef.current;
    const startedLangs = startedLangsRef.current;
    const timers = lspChangeTimers.current;
    const pendings = pendingLspChanges.current;
    return () => {
      unsubTheme();
      unsubSettings();
      setDocumentSavedListener(null);
      setLspChangeFlusher(null);
      opener.dispose();
      modelSub.dispose();
      changeSub.dispose();
      selSub.dispose();
      cursorSub.dispose();
      // Reset the status bar's Ln/Col: when the last document closes this editor
      // unmounts and the cursor store would otherwise keep showing the closed
      // file's stale position over the empty Welcome screen.
      useStatusStore.getState().setCursor(1, 1);
      setActiveEditor(null);
      // Commit any outstanding debounced content before the models go away.
      flushPendingStoreWrite();
      editor.dispose();
      editorRef.current = null;
      timers.forEach((t) => clearTimeout(t));
      timers.clear();
      pendings.clear();
      models.forEach((m) => {
        clearLspUriOverride(m);
        m.dispose();
      });
      models.clear();
      viewStates.clear();
      // Stop the language servers this editor instance started.
      startedLangs.forEach((lang) => void stopServer(lang));
      startedLangs.clear();
    };
  }, [flushLspChange]);

  // Re-key models when open files are renamed/moved, BEFORE the bind/dispose
  // effects below react to the changed paths (effects run in declaration
  // order). Keeping the same model object preserves undo history + view state;
  // the LSP is told didClose(old)/didOpen(new) and the model's traffic is
  // routed through the new URI from now on (model URIs are immutable). When the
  // source has no preservable model, evict a stale destination model so the bind
  // effect recreates it from the authoritative moved document in the store.
  useEffect(() => {
    if (!lastDocMoves) return;
    for (const move of lastDocMoves.moves) {
      const doc = useEditorStore.getState().docs.find((d) => d.path === move.to);
      const model = reconcileMapMove(
        modelsRef.current,
        move.from,
        move.to,
        (candidate) =>
          !candidate.isDisposed() &&
          doc !== undefined &&
          isTextDoc(doc) &&
          modelDocuments.get(candidate)?.instanceId === doc.instanceId &&
          doc.language === candidate.getLanguageId(),
        (displaced) => {
          const displacedUri = lspUriForModel(displaced);
          flushLspChange(displacedUri);
          const timer = lspChangeTimers.current.get(displacedUri);
          if (timer) {
            clearTimeout(timer);
            lspChangeTimers.current.delete(displacedUri);
          }
          pendingLspChanges.current.delete(displacedUri);
          if (pendingStoreWrite?.path === move.to) pendingStoreWrite = null;
          if (editorRef.current?.getModel() === displaced) {
            editorRef.current.setModel(null);
          }
          const displacedSession = getSession(displaced.getLanguageId());
          if (displacedSession) void didClose(displacedSession, displacedUri);
          clearLspUriOverride(displaced);
          displaced.dispose();
          viewStatesRef.current.delete(move.to);
          if (currentPathRef.current === move.to) currentPathRef.current = null;
        },
      );
      // A rename that changes the language (e.g. notes.txt -> notes.md) keeps
      // the old dispose/recreate path so the model is rebuilt with the right
      // grammar (undo history is lost in that case — known limitation).
      if (!model) continue;
      const oldUri = lspUriForModel(model);
      const newUri = monaco.Uri.file(documentPath(move.to)).toString();
      // Deliver the outgoing URI's pending edit before the server forgets it.
      flushLspChange(oldUri);
      // The model (and thus its view state) survives the rename — re-key it too.
      const movedView = viewStatesRef.current.get(move.from);
      if (movedView !== undefined) {
        viewStatesRef.current.delete(move.from);
        viewStatesRef.current.set(move.to, movedView);
      }
      if (pendingStoreWrite?.path === move.from) {
        pendingStoreWrite = { ...pendingStoreWrite, path: move.to };
      }
      if (currentPathRef.current === move.from) {
        currentPathRef.current = move.to;
      }
      setLspUriOverride(model, newUri);
      const session = getSession(model.getLanguageId());
      if (session) {
        void didClose(session, oldUri);
        void didOpen(session, newUri, model.getLanguageId(), model.getValue());
      }
    }
  }, [lastDocMoves, flushLspChange]);

  // Dispose models for documents that were closed (runs only when the open set
  // changes, not on every keystroke).
  useEffect(() => {
    const open = new Map(openPaths.map((doc) => [doc.path, doc.instanceId]));
    for (const [path, model] of modelsRef.current) {
      if (!open.has(path) || open.get(path) !== modelDocuments.get(model)?.instanceId) {
        const uri = lspUriForModel(model);
        // Drop any pending debounced change for this doc so its timer can't fire
        // after didClose (a no-op now that didChange is gated on openDocs, but we
        // also avoid leaking the timer/payload until the whole editor unmounts).
        const timer = lspChangeTimers.current.get(uri);
        if (timer) {
          clearTimeout(timer);
          lspChangeTimers.current.delete(uri);
        }
        pendingLspChanges.current.delete(uri);
        if (pendingStoreWrite?.path === path) pendingStoreWrite = null;
        const session = getSession(model.getLanguageId());
        if (session) void didClose(session, uri);
        if (editorRef.current?.getModel() === model) {
          editorRef.current.setModel(null);
          currentPathRef.current = null;
        }
        clearLspUriOverride(model);
        model.dispose();
        modelsRef.current.delete(path);
        viewStatesRef.current.delete(path);
      }
    }
  }, [openPaths]);

  // Bind the active document's model to the editor.
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    // Before (potentially) switching models, flush the outgoing document's
    // pending debounced store write + didChange so nothing reads stale state.
    flushPendingStoreWrite();
    const outgoing = editor.getModel();
    if (outgoing) flushLspChange(lspUriForModel(outgoing));
    // Save the outgoing tab's view state before any model swap below, so it can
    // be restored when this tab is next bound (see viewStatesRef).
    if (currentPathRef.current && outgoing) {
      viewStatesRef.current.set(currentPathRef.current, editor.saveViewState());
    }
    if (activePath === null) {
      editor.setModel(null);
      currentPathRef.current = null;
      return;
    }
    // Read live content after flushing any debounced writes.
    const doc = useEditorStore.getState().docs.find((d) => d.path === activePath);
    if (!doc || !isTextDoc(doc)) {
      editor.setModel(null);
      currentPathRef.current = null;
      useEditorStore.getState().setSelection("");
      return;
    }
    let model = modelsRef.current.get(activePath);
    if (!model) {
      const uri = monaco.Uri.file(documentPath(doc.path));
      // A prior same-language rename leaves the renamed doc's model keyed under
      // its NEW path but still holding its OLD (immutable) URI. Opening a brand
      // new file at that freed old path would collide with that orphan and make
      // createModel throw ("model already exists"). Re-home the orphan onto a
      // fresh model at its correct URI first, releasing this URI.
      const colliding = monaco.editor.getModel(uri);
      if (colliding && !colliding.isDisposed()) rehomeStaleModel(colliding);
      const created = monaco.editor.createModel(doc.content, doc.language, uri);
      modelDocuments.set(created, {
        instanceId: doc.instanceId,
        reloadVersion: doc.reloadVersion,
      });
      modelsRef.current.set(activePath, created);
      created.updateOptions({
        tabSize: useSettingsStore.getState().settings.tabSize,
      });
      model = created;
      // Start the language server for this language (if any) and open the doc.
      if (serverForLanguage(doc.language)) {
        startedLangsRef.current.add(doc.language);
        const openedPath = doc.path;
        const rootPath = useWorkspaceStore.getState().rootPath;
        const juliaRuntimePath =
          useSettingsStore.getState().settings.runtimePaths.julia || null;
        void ensureServer(doc.language, rootPath, juliaRuntimePath).then(
          (session) => {
            if (!session?.initialized || created.isDisposed() ||
                session.openDocs.has(lspUriForModel(created))) return;
            const liveDoc = useEditorStore
              .getState()
              .docs.find((candidate) => candidate.path === openedPath);
            if (
              !liveDoc ||
              !isTextDoc(liveDoc) ||
              modelsRef.current.get(openedPath) !== created
            ) {
              return;
            }
            void didOpen(
              session,
              lspUriForModel(created),
              liveDoc.language,
              created.getValue(),
            );
          },
        );
      }
    }
    const switching = editor.getModel() !== model;
    if (switching) editor.setModel(model);
    currentPathRef.current = activePath;
    // Restore this tab's saved view state (cursor/scroll/folds/selection) on a
    // real model swap; a freshly created model has none and stays at top/(1,1).
    if (switching) {
      const savedView = viewStatesRef.current.get(activePath);
      if (savedView) editor.restoreViewState(savedView);
    }
    // Sync the selection store to the newly-bound model so a stale selection
    // from the previous tab doesn't linger (run-selection would otherwise act
    // on text that is no longer visible).
    const selection = editor.getSelection();
    useEditorStore
      .getState()
      .setSelection(selection ? model.getValueInRange(selection) : "");
    // Sync the status-bar cursor to the restored view state of this tab.
    const position = editor.getPosition();
    useStatusStore
      .getState()
      .setCursor(position?.lineNumber ?? 1, position?.column ?? 1);
  }, [activePath, openPaths, flushLspChange, rehomeStaleModel]);

  // Reveal a requested position (e.g. a search result's line/column) once its
  // document is bound. The store field is consumed-and-cleared so a later tab
  // switch back to the same doc never re-reveals.
  useEffect(() => {
    if (!pendingReveal) return;
    const editor = editorRef.current;
    if (!editor || pendingReveal.path !== currentPathRef.current) return;
    const model = editor.getModel();
    if (!model) return;
    const position = model.validatePosition({
      lineNumber: pendingReveal.line,
      column: pendingReveal.column,
    });
    editor.setPosition(position);
    editor.revealPositionInCenter(position);
    editor.focus();
    useEditorStore.getState().clearPendingReveal();
  }, [pendingReveal, activePath, openPaths]);

  // When a clean open text file changes on disk, the watcher updates the store.
  // Existing Monaco models do not subscribe to content, so explicitly sync only
  // on reloadVersion changes to avoid re-running this effect on every keystroke.
  useEffect(() => {
    flushPendingStoreWrite();
    for (const doc of useEditorStore.getState().docs) {
      if (!isTextDoc(doc)) continue;
      const model = modelsRef.current.get(doc.path);
      // Opening a tab must not materialize every other model's text. Only
      // the watcher can advance a text document's reload version.
      if (!model) continue;
      const loaded = modelDocuments.get(model);
      if (!loaded || loaded.reloadVersion === doc.reloadVersion) continue;
      loaded.reloadVersion = doc.reloadVersion;
      if (doc.content !== doc.savedContent || modelSnapshot(model) === doc.content) continue;
      flushLspChange(lspUriForModel(model));
      model.setValue(doc.content);
    }
  }, [openPaths, reloadVersions, flushLspChange]);

  return <div className="monaco-host" ref={hostRef} />;
}

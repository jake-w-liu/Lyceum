// Wire LSP features into Monaco (M9): server-pushed diagnostics become markers,
// and hover / definition / references / completion providers proxy to the active
// language server via the JSON-RPC client. Registered once. Tauri/Monaco-bound
// (smoke-tested); the protocol/RPC layers underneath are unit-tested.

import type * as Monaco from "monaco-editor";
import { getSession, setDiagnosticsSink, setOpenDocsProvider } from "./lspClient";
import { LSP_SERVERS } from "./servers";
import { uriToPath } from "./lspProtocol";

// --- Rename aliasing -------------------------------------------------------
// Monaco model URIs are immutable, but an open file can be renamed/moved (the
// model object is re-keyed to preserve undo history). The LSP server is told
// didClose(oldUri)/didOpen(newUri), so from then on ALL traffic for that model
// must use the new URI, and diagnostics published for the new URI must route
// back to the (old-URI) model.
type AliasableModel = Pick<Monaco.editor.ITextModel, "uri" | "isDisposed">;

/** model URI (immutable) -> current LSP document URI after renames. */
const lspUriByModelUri = new Map<string, string>();
/** current fs path (from the LSP uri) -> the model that represents it. */
const modelByLspPath = new Map<string, Monaco.editor.ITextModel>();

/** The URI to use for LSP traffic about this model (its rename alias, if any). */
export function lspUriForModel(model: AliasableModel): string {
  const uri = model.uri.toString();
  return lspUriByModelUri.get(uri) ?? uri;
}

/** Route a model's LSP traffic through `lspUri` from now on (file renamed). */
export function setLspUriOverride(
  model: Monaco.editor.ITextModel,
  lspUri: string,
): void {
  modelByLspPath.delete(uriToPath(lspUriForModel(model)));
  lspUriByModelUri.set(model.uri.toString(), lspUri);
  modelByLspPath.set(uriToPath(lspUri), model);
}

/** Drop a model's rename alias (model closed/disposed). */
export function clearLspUriOverride(model: AliasableModel): void {
  const uri = model.uri.toString();
  const current = lspUriByModelUri.get(uri);
  if (current === undefined) return;
  modelByLspPath.delete(uriToPath(current));
  lspUriByModelUri.delete(uri);
}

interface LspPosition {
  line: number;
  character: number;
}
interface LspRange {
  start: LspPosition;
  end: LspPosition;
}
interface LspDiagnostic {
  range: LspRange;
  message: string;
  severity?: number;
}
interface LspLocation {
  uri: string;
  range: LspRange;
}
interface LspHover {
  contents: unknown;
}
interface LspCompletionItem {
  label: string;
  detail?: string;
  insertText?: string;
  kind?: number;
  /** 1 = PlainText, 2 = Snippet (insertText carries ${1:...} tab stops). */
  insertTextFormat?: number;
  /** Server-chosen replacement range/text; honored over the computed word range
   *  so trigger chars like '@'/':' are replaced, not duplicated. */
  textEdit?: { range?: LspRange; newText?: string };
}
interface LspTextEdit {
  range: LspRange;
  newText: string;
}
interface LspDocumentSymbol {
  name: string;
  detail?: string;
  kind: number;
  range: LspRange;
  selectionRange?: LspRange;
  children?: LspDocumentSymbol[];
}
interface LspSymbolInformation {
  name: string;
  kind: number;
  location: LspLocation;
}
interface LspWorkspaceEdit {
  changes?: Record<string, LspTextEdit[]>;
  documentChanges?: Array<{ textDocument: { uri: string }; edits: LspTextEdit[] }>;
}

// A completion or definition can fire before the typing debounce expires.
let flushChange: ((uri: string) => void) | null = null;
export function setLspChangeFlusher(flush: typeof flushChange): void {
  flushChange = flush;
}

let attached = false;

export function attachMonacoLsp(monaco: typeof Monaco): void {
  if (attached) return;
  attached = true;

  // Already-open documents per language, for didOpen-on-(re)start (lspClient).
  setOpenDocsProvider((languageId) =>
    monaco.editor
      .getModels()
      .filter((m) => !m.isDisposed() && m.getLanguageId() === languageId)
      .map((m) => ({
        uri: lspUriForModel(m),
        languageId,
        text: m.getValue(),
      })),
  );

  setDiagnosticsSink((uri, diagnostics) => {
    const target = uriToPath(uri);
    // Renamed models are found via their alias; un-renamed ones by their own
    // URI (excluding aliased models so diagnostics for a path's OLD name can't
    // land on the model that moved away from it).
    const aliased = modelByLspPath.get(target);
    const model =
      aliased && !aliased.isDisposed()
        ? aliased
        : monaco.editor
            .getModels()
            .find(
              (m) =>
                !lspUriByModelUri.has(m.uri.toString()) &&
                uriToPath(m.uri.toString()) === target,
            );
    if (!model) return;
    const markers = (diagnostics as LspDiagnostic[]).map((d) => ({
      severity: severityToMonaco(monaco, d.severity),
      message: d.message,
      startLineNumber: d.range.start.line + 1,
      startColumn: d.range.start.character + 1,
      endLineNumber: d.range.end.line + 1,
      endColumn: d.range.end.character + 1,
    }));
    monaco.editor.setModelMarkers(model, "lsp", markers);
  });

  for (const config of LSP_SERVERS) {
    const lang = config.languageId;

    monaco.languages.registerHoverProvider(lang, {
      async provideHover(model, position) {
        const rpc = rpcWithCap(lang, "hoverProvider", model);
        if (!rpc) return null;
        try {
          const res = await rpc.request<LspHover | null>("textDocument/hover", {
            textDocument: { uri: lspUriForModel(model) },
            position: toLspPosition(position),
          });
          const value = res ? hoverToMarkdown(res.contents) : "";
          return value ? { contents: [{ value }] } : null;
        } catch {
          return null;
        }
      },
    });

    monaco.languages.registerDefinitionProvider(lang, {
      async provideDefinition(model, position) {
        const rpc = rpcWithCap(lang, "definitionProvider", model);
        if (!rpc) return null;
        try {
          const res = await rpc.request<LspLocation | LspLocation[] | null>(
            "textDocument/definition",
            {
              textDocument: { uri: lspUriForModel(model) },
              position: toLspPosition(position),
            },
          );
          return toMonacoLocations(monaco, res);
        } catch {
          return null;
        }
      },
    });

    monaco.languages.registerReferenceProvider(lang, {
      async provideReferences(model, position, context) {
        const rpc = rpcWithCap(lang, "referencesProvider", model);
        if (!rpc) return null;
        try {
          const res = await rpc.request<LspLocation[] | null>(
            "textDocument/references",
            {
              textDocument: { uri: lspUriForModel(model) },
              position: toLspPosition(position),
              context: { includeDeclaration: context.includeDeclaration },
            },
          );
          return toMonacoLocations(monaco, res ?? []) ?? [];
        } catch {
          return [];
        }
      },
    });

    monaco.languages.registerCompletionItemProvider(lang, {
      // Providers register once at startup before any session exists, so declare
      // a sensible default trigger set (member access, symbols/modules, macros)
      // — otherwise '.'/':' never auto-open the completion widget.
      triggerCharacters: [".", ":", ">", "@"],
      async provideCompletionItems(model, position) {
        const rpc = rpcWithCap(lang, "completionProvider", model);
        if (!rpc) return { suggestions: [] };
        const word = model.getWordUntilPosition(position);
        const range = {
          startLineNumber: position.lineNumber,
          endLineNumber: position.lineNumber,
          startColumn: word.startColumn,
          endColumn: word.endColumn,
        };
        // The character immediately before the cursor, used to widen the range
        // back over a trigger char ('@'/':') the server's insertText repeats.
        const charBefore =
          position.column > 1
            ? model.getValueInRange({
                startLineNumber: position.lineNumber,
                startColumn: position.column - 1,
                endLineNumber: position.lineNumber,
                endColumn: position.column,
              })
            : "";
        try {
          const res = await rpc.request<
            LspCompletionItem[] | { items: LspCompletionItem[] } | null
          >("textDocument/completion", {
            textDocument: { uri: lspUriForModel(model) },
            position: toLspPosition(position),
          });
          const items = Array.isArray(res) ? res : (res?.items ?? []);
          return {
            suggestions: items.map((item) => {
              const insertText = item.insertText ?? item.label;
              const suggestion: Monaco.languages.CompletionItem = {
                label: item.label,
                detail: item.detail,
                kind: completionKindToMonaco(monaco, item.kind),
                insertText,
                range,
              };
              // Snippet completions carry ${1:...} tab stops; Monaco only expands
              // them when told via insertTextRules, else the literal text inserts.
              if (item.insertTextFormat === 2) {
                suggestion.insertTextRules =
                  monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet;
              }
              const editRange = item.textEdit?.range;
              if (editRange) {
                // Honor the server's replacement range (it knows to replace the
                // trigger char), converting LSP 0-based -> Monaco 1-based.
                suggestion.range = {
                  startLineNumber: editRange.start.line + 1,
                  startColumn: editRange.start.character + 1,
                  endLineNumber: editRange.end.line + 1,
                  endColumn: editRange.end.character + 1,
                };
                if (item.textEdit?.newText !== undefined) {
                  suggestion.insertText = item.textEdit.newText;
                }
              } else if (
                (charBefore === "@" || charBefore === ":") &&
                insertText.startsWith(charBefore)
              ) {
                // No textEdit: the word range sits just AFTER the trigger char,
                // so inserting "@time" would yield "@@time". Widen back by one to
                // replace the already-typed trigger char.
                suggestion.range = { ...range, startColumn: range.startColumn - 1 };
              }
              return suggestion;
            }),
          };
        } catch {
          return { suggestions: [] };
        }
      },
    });

    monaco.languages.registerDocumentSymbolProvider(lang, {
      async provideDocumentSymbols(model) {
        const rpc = rpcWithCap(lang, "documentSymbolProvider", model);
        if (!rpc) return [];
        try {
          const res = await rpc.request<
            LspDocumentSymbol[] | LspSymbolInformation[] | null
          >("textDocument/documentSymbol", {
            textDocument: { uri: lspUriForModel(model) },
          });
          return toMonacoSymbols(res ?? []);
        } catch {
          return [];
        }
      },
    });

    monaco.languages.registerRenameProvider(lang, {
      async provideRenameEdits(model, position, newName) {
        const rpc = rpcWithCap(lang, "renameProvider", model);
        if (!rpc) return { edits: [] };
        try {
          const res = await rpc.request<LspWorkspaceEdit | null>(
            "textDocument/rename",
            {
              textDocument: { uri: lspUriForModel(model) },
              position: toLspPosition(position),
              newName,
            },
          );
          return toMonacoWorkspaceEdit(monaco, res);
        } catch {
          return { edits: [] };
        }
      },
    });

    monaco.languages.registerDocumentFormattingEditProvider(lang, {
      async provideDocumentFormattingEdits(model) {
        const rpc = rpcWithCap(lang, "documentFormattingProvider", model);
        if (!rpc) return [];
        try {
          const res = await rpc.request<LspTextEdit[] | null>(
            "textDocument/formatting",
            {
              textDocument: { uri: lspUriForModel(model) },
              options: { tabSize: model.getOptions().tabSize, insertSpaces: true },
            },
          );
          return (res ?? []).map((edit) => ({
            range: lspRangeToMonaco(edit.range),
            text: edit.newText,
          }));
        } catch {
          return [];
        }
      },
    });
  }
}

// Return the session's RPC client only if the server advertised `cap` in its
// initialize result (capabilities is empty until the handshake resolves, so
// providers correctly stay inert until then) AND the document is open on the
// server (didOpen sent). Requests about a doc the server never saw are an LSP
// protocol violation — e.g. right after a restart, before the re-didOpen lands.
function rpcWithCap(lang: string, cap: string, model: AliasableModel) {
  const session = getSession(lang);
  if (!session || !session.capabilities[cap]) return null;
  const uri = lspUriForModel(model);
  if (!session.openDocs.has(uri)) return null;
  flushChange?.(uri);
  return session.rpc;
}

function toLspPosition(position: {
  lineNumber: number;
  column: number;
}): LspPosition {
  return { line: position.lineNumber - 1, character: position.column - 1 };
}

// Map an LSP `CompletionItemKind` (1-based, spec-fixed numbering) to the Monaco
// enum (same names, DIFFERENT numeric values), so completions render with the
// right icon (function/class/variable/…) and Monaco's kind-aware sorting works.
// Falls back to Text when the server omits a kind.
function completionKindToMonaco(
  monaco: typeof Monaco,
  kind?: number,
): Monaco.languages.CompletionItemKind {
  const K = monaco.languages.CompletionItemKind;
  switch (kind) {
    case 1:
      return K.Text;
    case 2:
      return K.Method;
    case 3:
      return K.Function;
    case 4:
      return K.Constructor;
    case 5:
      return K.Field;
    case 6:
      return K.Variable;
    case 7:
      return K.Class;
    case 8:
      return K.Interface;
    case 9:
      return K.Module;
    case 10:
      return K.Property;
    case 11:
      return K.Unit;
    case 12:
      return K.Value;
    case 13:
      return K.Enum;
    case 14:
      return K.Keyword;
    case 15:
      return K.Snippet;
    case 16:
      return K.Color;
    case 17:
      return K.File;
    case 18:
      return K.Reference;
    case 19:
      return K.Folder;
    case 20:
      return K.EnumMember;
    case 21:
      return K.Constant;
    case 22:
      return K.Struct;
    case 23:
      return K.Event;
    case 24:
      return K.Operator;
    case 25:
      return K.TypeParameter;
    default:
      return K.Text;
  }
}

function severityToMonaco(monaco: typeof Monaco, severity?: number): number {
  // LSP: 1 Error, 2 Warning, 3 Information, 4 Hint
  switch (severity) {
    case 1:
      return monaco.MarkerSeverity.Error;
    case 2:
      return monaco.MarkerSeverity.Warning;
    case 3:
      return monaco.MarkerSeverity.Info;
    case 4:
      return monaco.MarkerSeverity.Hint;
    default:
      return monaco.MarkerSeverity.Error;
  }
}

function hoverToMarkdown(contents: unknown): string {
  if (typeof contents === "string") return contents;
  if (Array.isArray(contents)) {
    return contents.map((c) => hoverToMarkdown(c)).filter(Boolean).join("\n\n");
  }
  if (contents && typeof contents === "object") {
    const value = (contents as { value?: unknown }).value;
    if (typeof value === "string") return value;
  }
  return "";
}

function toMonacoLocations(
  monaco: typeof Monaco,
  res: LspLocation | LspLocation[] | null,
): Monaco.languages.Location[] | null {
  if (!res) return null;
  const list = Array.isArray(res) ? res : [res];
  return list.map((loc) => ({
    uri: monaco.Uri.parse(loc.uri),
    range: lspRangeToMonaco(loc.range),
  }));
}

function lspRangeToMonaco(range: LspRange): Monaco.IRange {
  return {
    startLineNumber: range.start.line + 1,
    startColumn: range.start.character + 1,
    endLineNumber: range.end.line + 1,
    endColumn: range.end.character + 1,
  };
}

function toMonacoSymbols(
  res: LspDocumentSymbol[] | LspSymbolInformation[],
): Monaco.languages.DocumentSymbol[] {
  return (res as Array<LspDocumentSymbol | LspSymbolInformation>).map((s) => {
    // LSP SymbolKind is 1-based; Monaco's is the same order but 0-based.
    const kind = (s.kind - 1) as Monaco.languages.SymbolKind;
    if ("location" in s) {
      const range = lspRangeToMonaco(s.location.range);
      return {
        name: s.name,
        detail: "",
        kind,
        tags: [],
        range,
        selectionRange: range,
        children: [],
      };
    }
    return {
      name: s.name,
      detail: s.detail ?? "",
      kind,
      tags: [],
      range: lspRangeToMonaco(s.range),
      selectionRange: lspRangeToMonaco(s.selectionRange ?? s.range),
      children: s.children ? toMonacoSymbols(s.children) : [],
    };
  });
}

function toMonacoWorkspaceEdit(
  monaco: typeof Monaco,
  res: LspWorkspaceEdit | null,
): Monaco.languages.WorkspaceEdit {
  const edits: Monaco.languages.IWorkspaceTextEdit[] = [];
  const push = (uri: string, list: LspTextEdit[]) => {
    for (const edit of list) {
      edits.push({
        // Monaco applies edits by immutable model URI, even after a rename.
        resource: modelByLspPath.get(uriToPath(uri))?.uri ?? monaco.Uri.parse(uri),
        textEdit: { range: lspRangeToMonaco(edit.range), text: edit.newText },
        versionId: undefined,
      });
    }
  };
  // Per the LSP spec, `changes` and `documentChanges` describe the SAME edit
  // set; a client that supports documentChanges must use it and IGNORE changes.
  // Applying both would double-apply every edit (corrupting the buffer) if a
  // non-conformant server populates both, so prefer documentChanges.
  if (res?.documentChanges) {
    for (const dc of res.documentChanges) push(dc.textDocument.uri, dc.edits);
  } else if (res?.changes) {
    for (const [uri, list] of Object.entries(res.changes)) push(uri, list);
  }
  return { edits };
}

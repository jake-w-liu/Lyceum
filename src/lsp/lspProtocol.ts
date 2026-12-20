// Pure LSP protocol helpers (M9): URI<->path conversion and initialize params.
// Kept separate from the (Tauri-bound) client so they can be unit-tested.

/** Canonical Windows paths can carry a device prefix that isn't a URI host. */
export function documentPath(path: string): string {
  return path.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
}

export function pathToUri(path: string): string {
  let p = documentPath(path).replace(/\\/g, "/");
  const unc = p.startsWith("//");
  if (!p.startsWith("/")) p = "/" + p;
  return (unc ? "file:" : "file://") + p.split("/").map(encodeURIComponent).join("/");
}

/** Keep the workspace's native spelling for editor keys and watcher events. */
export function workspaceDocumentPath(path: string, root: string | null): string | null {
  if (!root) return null;
  const base = documentPath(root).replace(/[\\/]+$/, "");
  const target = documentPath(path);
  const windows = root.includes("\\") || /^[a-z]:/i.test(base);
  const sep = windows ? "\\" : "/";
  const prefix = base + sep;
  const matches = windows
    ? target.toLowerCase().startsWith(prefix.toLowerCase())
    : target.startsWith(prefix);
  if (!matches) return null;
  const relative = target.slice(prefix.length);
  if (!relative || relative.split(sep).some((part) => part === ".." || part === ".")) return null;
  return root.replace(/[\\/]+$/, "") + sep + relative;
}

export function uriToPath(uri: string): string {
  // Preserve a UNC authority as a network path, distinct from a relative
  // filename or a local drive URI.
  const withoutScheme = uri.replace(/^file:\/\/\//, "/").replace(/^file:/, "");
  try {
    return decodeURIComponent(withoutScheme).replace(/^\/[A-Z]:/, (drive) => drive.toLowerCase());
  } catch {
    // Malformed percent-encoding from a server URI: fall back to the raw form
    // rather than throwing out of the diagnostics dispatch.
    return withoutScheme;
  }
}

/** Last path segment, for the workspace-folder display label. Handles both `/`
 *  and `\` separators, trailing separators, and a Windows `\\?\` extended-length
 *  prefix — canonical Windows roots are backslash-delimited, so a plain
 *  `split("/")` would return the whole path as the name. */
export function leafName(rootPath: string): string {
  const normalized = rootPath.replace(/^\\\\\?\\/, "");
  const segments = normalized.split(/[/\\]+/).filter((s) => s.length > 0);
  return segments[segments.length - 1] ?? rootPath;
}

export interface InitializeParams {
  processId: number | null;
  rootUri: string | null;
  capabilities: Record<string, unknown>;
  workspaceFolders: { uri: string; name: string }[] | null;
}

export function buildInitializeParams(rootPath: string | null): InitializeParams {
  return {
    processId: null,
    rootUri: rootPath ? pathToUri(rootPath) : null,
    capabilities: {
      textDocument: {
        synchronization: { didSave: true },
        hover: {},
        completion: {},
        definition: {},
        references: {},
        publishDiagnostics: {},
        documentSymbol: {},
        rename: {},
        formatting: {},
      },
    },
    workspaceFolders: rootPath
      ? [{ uri: pathToUri(rootPath), name: leafName(rootPath) }]
      : null,
  };
}

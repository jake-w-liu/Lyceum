// File explorer tree (M2 + gap pass). Backed by `treeStore` (shared expansion +
// children cache) so it supports refresh / collapse-all / reveal, plus a toolbar
// and per-row actions for create / rename / delete. Directories load lazily.

import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ask, message } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  copyPaths,
  createDirectory,
  createFile,
  emptyWorkspaceTrash,
  movePaths,
  movePathsToTrash,
  nativeWindowContentInset,
  readClipboardFilePaths,
  readDirectory,
  redoTrashBatch,
  renamePath,
  restoreTrashBatch,
  writeClipboardFilePaths,
  type ClipboardFileEntry,
  type ClipboardFileList,
  type DirEntry,
  type MovedPath,
} from "../lib/ipc";
import { useTreeStore } from "../state/treeStore";
import {
  confirmDiscard,
  flushPendingEdits,
  useEditorStore,
} from "../state/editorStore";
import {
  gitScopeForEntry,
  gitStatusForEntry,
  useGitStore,
  type GitScope,
} from "../state/gitStore";
import {
  useContextMenuStore,
  type ContextMenuItem,
} from "../state/contextMenuStore";
import { commandRegistry } from "../commands/commandRegistry";
import { fileIconFor } from "../lib/fileIcons";
import { parentDirectory } from "../lib/pathParent";
import { Icon } from "./Icon";

// Delay before a click on an already-selected file opens its inline rename.
// Long enough that a double-click (which opens the file) cancels it first.
const RENAME_CLICK_DELAY_MS = 400;

// One ⌘V press delivers both a keydown and a DOM paste event (and the native
// Edit→Paste menu item delivers only the event). Pastes arriving within this
// window are repeats of the same press, not a second intentional paste.
const PASTE_EVENT_DEDUP_MS = 400;

// VS Code-style badge for a changed entry: files get a letter, folders a dot.
// Nested-repository entries use lowercase letters and a hollow dot so the
// workspace-vs-nested distinction does not rely on color alone (and stays
// readable for color-blind users and on selected rows).
function gitBadgeChar(status: string, isDir: boolean, scope: GitScope): string {
  const nested = scope === "nested";
  if (isDir) return nested ? "○" : "●";
  const ch = (() => {
    switch (status) {
      case "modified":
        return "M";
      case "added":
        return "A";
      case "untracked":
        return "U";
      case "deleted":
        return "D";
      case "renamed":
        return "R";
      case "conflict":
        return "C";
      default:
        return "";
    }
  })();
  return nested ? ch.toLowerCase() : ch;
}

function gitStatusLabel(status: string, scope: GitScope = "workspace"): string {
  const prefix = scope === "nested" ? "Nested repo " : "";
  switch (status) {
    case "modified":
      return `${prefix}Modified`;
    case "added":
      return `${prefix}Added`;
    case "untracked":
      return `${prefix}Untracked`;
    case "deleted":
      return `${prefix}Deleted`;
    case "renamed":
      return `${prefix}Renamed`;
    case "conflict":
      return `${prefix}Conflict`;
    case "ignored":
      return `${prefix}Ignored`;
    default:
      return "";
  }
}

// Join a parent directory and a child name without ever doubling the separator
// (e.g. a parent of "/" must yield "/name", not "//name").
function joinPath(parent: string, name: string): string {
  const sep = parent.includes("\\") ? "\\" : "/";
  return parent.endsWith(sep) ? `${parent}${name}` : `${parent}${sep}${name}`;
}

function pathSeparator(path: string): string {
  return path.includes("\\") ? "\\" : "/";
}

function isSameOrDescendant(path: string, parent: string): boolean {
  const sep = pathSeparator(parent);
  return path === parent || path.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

function normalizedPathForMatch(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  if (normalized === "/") return normalized;
  return normalized.replace(/\/+$/, "") || normalized;
}

function foldedPathForMatch(path: string): string {
  // Conflict paths carry the existing entry's on-disk spelling, while a
  // successful retry carries the incoming source name. Those can differ only
  // by case on a case-insensitive filesystem, including when the existing
  // entry disappears between preflight and retry.
  return normalizedPathForMatch(path).normalize("NFC").toLowerCase();
}

function isDirectChild(path: string, parent: string): boolean {
  return parentDirectory(path) === parent;
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  );
}

function dragPathsFromDataTransfer(dataTransfer: DataTransfer): string[] {
  try {
    const raw = dataTransfer.getData("application/x-lyceum-paths");
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((path): path is string => typeof path === "string")
      : [];
  } catch {
    return [];
  }
}

type NativeDropGeometry = {
  clientInset: { x: number; y: number };
  scaleFactor: number;
};

function nativeDropClientPoint(
  position: { x: number; y: number },
  geometry: NativeDropGeometry | null,
): { x: number; y: number } | null {
  const isMac = /Mac|iPhone|iPad/.test(
    `${navigator.platform} ${navigator.userAgent}`,
  );
  if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) return null;
  if (!geometry) return null;
  if (isMac) {
    // Wry forwards AppKit logical points in the NSWindow frame. Subtract the
    // AppKit content-layout inset to reach the WKWebView client origin. Native
    // page zoom also magnifies those points, while elementFromPoint expects
    // pre-zoom CSS coordinates; DPR / display scale isolates that page zoom.
    const pageZoom = window.devicePixelRatio / geometry.scaleFactor;
    if (!Number.isFinite(pageZoom) || pageZoom <= 0) return null;
    return {
      x: (position.x - geometry.clientInset.x) / pageZoom,
      y: (position.y - geometry.clientInset.y) / pageZoom,
    };
  }
  // Other Wry backends report physical pixels relative to the webview.
  return {
    x: position.x / geometry.scaleFactor,
    y: position.y / geometry.scaleFactor,
  };
}

/**
 * Native yes/no confirmation via the dialog plugin (same pattern as
 * editorStore's askDiscard): `window.confirm` is unreliable in Tauri WebViews,
 * so use the plugin and fall back to `confirm` only outside Tauri (vite dev,
 * tests), where the plugin rejects.
 */
async function confirmDelete(text: string): Promise<boolean> {
  try {
    return await ask(text, { title: "Delete", kind: "warning" });
  } catch {
    return confirm(text);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// The backend performs a no-mutation planning pass before returning this
// specific error. Only that verified conflict is eligible for an overwrite
// retry; permission, validation, and I/O failures must keep their normal error
// path instead of being mislabeled as replaceable.
function destinationConflictPaths(error: unknown): string[] | null {
  const prefix = "destination conflict: already exists: ";
  const text = errorText(error);
  const index = text.indexOf(prefix);
  if (index < 0) return null;
  try {
    const parsed: unknown = JSON.parse(text.slice(index + prefix.length));
    if (
      !Array.isArray(parsed) ||
      parsed.length === 0 ||
      !parsed.every((path) => typeof path === "string" && path.length > 0)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function confirmEmptyTrash(): Promise<boolean> {
  const text =
    "Permanently delete everything in the Lyceum trash? " +
    "Trashed items cannot be restored.";
  try {
    return await ask(text, {
      title: "Empty Trash",
      kind: "warning",
      okLabel: "Empty Trash",
      cancelLabel: "Cancel",
    });
  } catch {
    return confirm(text);
  }
}

async function confirmReplace(destinationDir: string): Promise<boolean> {
  const text =
    `One or more items already exist in "${destinationDir}". Replace them? ` +
    "Existing files or folders with matching names will be permanently replaced.";
  try {
    return await ask(text, {
      title: "Replace Existing Items",
      kind: "warning",
      okLabel: "Replace",
      cancelLabel: "Cancel",
    });
  } catch {
    return confirm(text);
  }
}

function isSafeEntryName(name: string): boolean {
  return !!name && name !== "." && name !== ".." && !/[\\/]/.test(name);
}

function unsafeEntryNameMessage(name: string): string {
  return `Invalid name "${name}". Enter a single file or folder name, not a path.`;
}

function loadInto(path: string, refreshNonce = useTreeStore.getState().refreshNonce) {
  readDirectory(path)
    .then((entries) => {
      if (useTreeStore.getState().refreshNonce !== refreshNonce) return;
      useTreeStore.getState().setChildren(path, entries);
    })
    .catch(() => {
      if (useTreeStore.getState().refreshNonce !== refreshNonce) return;
      useTreeStore.getState().setChildren(path, []);
    });
}

function isRootDropSurface(
  target: EventTarget | null,
  currentTarget: HTMLElement,
): boolean {
  if (target === currentTarget) return true;
  return (
    target instanceof HTMLElement &&
    Boolean(target.closest(".tree-empty, .tree-root-drop-spacer"))
  );
}

interface VisibleEntry {
  entry: DirEntry;
  depth: number;
}

interface CreatingState {
  kind: "file" | "folder";
  parentPath: string;
}

interface ExplorerClipboard {
  operation: "copy" | "cut";
  entries: DirEntry[];
}

// Adapt a pasteboard file entry into the DirEntry shape the shared
// copy-validity checks (`canCopyEntriesTo`, `topLevelEntries`) operate on.
function clipboardFileToDirEntry(file: ClipboardFileEntry): DirEntry {
  // Directory file URLs may carry a trailing slash, which would leave the
  // basename empty — strip it before splitting.
  const trimmed = file.path.replace(/[\\/]+$/, "");
  return {
    name: trimmed.split(/[\\/]/).pop() || file.path,
    path: file.path,
    isDir: file.isDir,
  };
}

interface ReplacementDocSnapshot {
  content: string;
  savedContent: string;
  reloadVersion: number;
}

interface TransferOutcome {
  items: MovedPath[];
  blockedReplacementPaths: string[];
}

interface ReplacementTarget {
  item: MovedPath;
  path: string;
}

function replacementTargetsForTransfer(
  transferred: MovedPath[],
  approvedConflictPaths: string[],
): ReplacementTarget[] {
  const targets: ReplacementTarget[] = [];
  const exactItems = new Map<string, MovedPath | null>();
  const foldedItems = new Map<string, MovedPath | null>();
  const add = (item: MovedPath, path: string) => {
    if (
      !targets.some(
        (target) => target.item.to === item.to && target.path === path,
      )
    ) {
      targets.push({ item, path });
    }
  };
  const indexPath = (item: MovedPath, path: string | null | undefined) => {
    if (!path) return;
    const exact = normalizedPathForMatch(path);
    const exactExisting = exactItems.get(exact);
    exactItems.set(
      exact,
      exactExisting === undefined || exactExisting === item ? item : null,
    );
    const folded = foldedPathForMatch(path);
    const foldedExisting = foldedItems.get(folded);
    foldedItems.set(
      folded,
      foldedExisting === undefined || foldedExisting === item ? item : null,
    );
  };

  for (const item of transferred) {
    indexPath(item, item.to);
    indexPath(item, item.replacedPath);
    if (item.replaced === true) add(item, item.replacedPath ?? item.to);
  }
  for (const path of approvedConflictPaths) {
    const exact = normalizedPathForMatch(path);
    const item = exactItems.has(exact)
      ? exactItems.get(exact)
      : foldedItems.get(foldedPathForMatch(path));
    if (item) add(item, path);
  }
  return targets;
}

function surfaceTransferCleanupWarnings(items: MovedPath[]) {
  const warnings = [
    ...new Set(
      items
        .map((item) => item.cleanupWarning)
        .filter((warning): warning is string => Boolean(warning)),
    ),
  ];
  if (warnings.length > 0) void message(warnings.join("\n"));
}

function replacementDocSnapshot(doc: {
  content: string;
  savedContent: string;
  reloadVersion: number;
}): ReplacementDocSnapshot {
  return {
    content: doc.content,
    savedContent: doc.savedContent,
    reloadVersion: doc.reloadVersion,
  };
}

function matchesReplacementSnapshot(
  doc: { content: string; savedContent: string; reloadVersion: number },
  snapshot: ReplacementDocSnapshot | undefined,
): boolean {
  return (
    snapshot !== undefined &&
    snapshot.content === doc.content &&
    snapshot.savedContent === doc.savedContent &&
    snapshot.reloadVersion === doc.reloadVersion
  );
}

function flattenVisibleEntries(
  entries: DirEntry[] | undefined,
  children: Record<string, DirEntry[]>,
  expanded: Record<string, boolean>,
  depth = 0,
): VisibleEntry[] {
  if (!entries) return [];
  const out: VisibleEntry[] = [];
  for (const entry of entries) {
    out.push({ entry, depth });
    if (entry.isDir && expanded[entry.path]) {
      out.push(
        ...flattenVisibleEntries(children[entry.path], children, expanded, depth + 1),
      );
    }
  }
  return out;
}

interface NodeProps {
  rootPath: string;
  entry: DirEntry;
  depth: number;
  onOpenFile: (path: string) => void;
  onDeleteEntries: (entries: DirEntry[]) => void;
  onMoveEntries: (entries: DirEntry[], destinationDir: string) => void;
  creating: CreatingState | null;
  createInputRef: RefObject<HTMLInputElement | null>;
  onCommitCreate: (name: string) => void;
  selectedPaths: string[];
  visiblePaths: string[];
  selectedEntries: DirEntry[];
  draggingEntries: DirEntry[];
  setDraggingEntries: (entries: DirEntry[]) => void;
  resolveDraggingEntries: (dataTransfer: DataTransfer) => DirEntry[];
  onDragFinished: (dataTransfer: DataTransfer) => void;
  onCopyEntries: (entries: DirEntry[]) => void;
  onCutEntries: (entries: DirEntry[]) => void;
  onPasteInto: (destinationDir: string) => void;
  canPasteInto: (destinationDir: string) => boolean;
  dropTargetPath: string | null;
  setDropTargetPath: (path: string | null) => void;
  /** Ask the Explorer to focus a row (once it exists after a refresh). */
  onRequestFocus: (path: string) => void;
}

function TreeNode({
  rootPath,
  entry,
  depth,
  onOpenFile,
  onDeleteEntries,
  onMoveEntries,
  creating,
  createInputRef,
  onCommitCreate,
  selectedPaths,
  visiblePaths,
  selectedEntries,
  draggingEntries,
  setDraggingEntries,
  resolveDraggingEntries,
  onDragFinished,
  onCopyEntries,
  onCutEntries,
  onPasteInto,
  canPasteInto,
  dropTargetPath,
  setDropTargetPath,
  onRequestFocus,
}: NodeProps) {
  const expanded = useTreeStore((s) => Boolean(s.expanded[entry.path]));
  const children = useTreeStore((s) => s.children[entry.path]);
  const loadedAtNonce = useTreeStore((s) => s.loadedAtNonce[entry.path]);
  const refreshNonce = useTreeStore((s) => s.refreshNonce);
  const gitStatus = useGitStore((s) =>
    gitStatusForEntry(s, entry.path, entry.isDir),
  );
  const gitScope = useGitStore((s) =>
    gitScopeForEntry(s, entry.path, entry.isDir),
  );
  // A directory that is itself a nested repository root gets a permanent
  // branch marker so the boundary of a nested repo is visible even when the
  // repo is clean (no status to decorate).
  const isNestedRepoRoot = useGitStore(
    (s) =>
      entry.isDir &&
      s.rootRepo !== entry.path &&
      s.repoRoots.includes(entry.path),
  );
  const [renaming, setRenaming] = useState(false);
  const selected = selectedPaths.includes(entry.path);
  const displayScope: GitScope = isNestedRepoRoot ? "nested" : gitScope;
  const gitClass = gitStatus
    ? ` git-${gitStatus} git-scope-${displayScope}`
    : "";
  const rowTitle = [
    entry.name,
    isNestedRepoRoot ? "Nested repository root" : "",
    gitStatus ? gitStatusLabel(gitStatus, displayScope) : "",
  ]
    .filter(Boolean)
    .join(" — ");
  // Pending VS Code-style "slow click" rename: a second click on an
  // already-selected file starts a timer; a double-click (open) cancels it.
  const renameClickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearRenameClickTimer = () => {
    if (renameClickTimer.current) {
      clearTimeout(renameClickTimer.current);
      renameClickTimer.current = null;
    }
  };

  // (Re)load children when an expanded directory has no cached entries, or when
  // a refresh marked the cached listing stale. Keep stale rows visible until
  // the replacement listing arrives to avoid a flash.
  useEffect(() => {
    if (entry.isDir && expanded && loadedAtNonce !== refreshNonce) {
      loadInto(entry.path, refreshNonce);
    }
  }, [entry.isDir, entry.path, expanded, loadedAtNonce, refreshNonce]);

  // Cancel a pending slow-click rename if this row stops being the sole
  // selection (e.g. the user clicked elsewhere before the timer fired), and on
  // unmount so the timer can't fire into a gone component.
  useEffect(() => {
    if (!selected) clearRenameClickTimer();
    return clearRenameClickTimer;
  }, [selected]);

  function onActivate(e: React.MouseEvent) {
    const tree = useTreeStore.getState();
    if (e.shiftKey) {
      clearRenameClickTimer();
      tree.selectRange(visiblePaths, entry.path);
      return;
    }
    if (e.metaKey || e.ctrlKey) {
      clearRenameClickTimer();
      tree.toggleSelected(entry.path);
      return;
    }
    const wasSoleSelection =
      selected && selectedPaths.length === 1 && !entry.isDir;
    tree.selectSingle(entry.path);
    if (entry.isDir) {
      useTreeStore.getState().toggleExpanded(entry.path);
    } else {
      // A single click on a file always opens it (VS Code behavior). When the
      // file was already the sole selection, additionally arm the slow-click
      // rename; a double-click (open) cancels it before it fires.
      onOpenFile(entry.path);
      if (wasSoleSelection) {
        clearRenameClickTimer();
        renameClickTimer.current = setTimeout(() => {
          renameClickTimer.current = null;
          setRenaming(true);
        }, RENAME_CLICK_DELAY_MS);
      }
    }
  }

  function onRowKeyDown(e: React.KeyboardEvent) {
    // F2 renames the focused item (files and folders), matching VS Code.
    if (e.key === "F2") {
      e.preventDefault();
      clearRenameClickTimer();
      setRenaming(true);
    }
  }

  function onContextMenu(e: React.MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    clearRenameClickTimer();
    // Right-clicking a row outside the current selection selects just it, so the
    // menu's actions target what the user clicked (VS Code behavior).
    if (!selected) useTreeStore.getState().selectSingle(entry.path);
    const multi = selected && selectedPaths.length > 1;
    const run = (id: string) => () => void commandRegistry.execute(id);
    const items: ContextMenuItem[] = [
      { label: "New File", run: run("explorer.newFile") },
      { label: "New Folder", run: run("explorer.newFolder") },
      {
        label: multi ? `Copy ${selectedEntries.length} Items` : "Copy",
        run: () => onCopyEntries(entriesForOperation()),
        separatorBefore: true,
      },
      {
        label: multi ? `Cut ${selectedEntries.length} Items` : "Cut",
        run: () => onCutEntries(entriesForOperation()),
      },
      {
        label: "Paste",
        run: () => onPasteInto(pasteDestinationDir()),
        disabled: !canPasteHere(),
      },
      {
        label: "Rename",
        run: () => setRenaming(true),
        disabled: multi,
        separatorBefore: true,
      },
      {
        label: multi ? `Delete ${selectedEntries.length} Items` : "Delete",
        run: () => onDeleteEntries(entriesForOperation()),
      },
      { label: "Copy Path", run: run("file.copyPath"), separatorBefore: true },
      { label: "Copy Relative Path", run: run("file.copyRelativePath") },
    ];
    useContextMenuStore.getState().openMenu(e.clientX, e.clientY, items);
  }

  function entriesForOperation(): DirEntry[] {
    return selected && selectedEntries.length > 1 ? selectedEntries : [entry];
  }

  function entriesForDrag(): DirEntry[] {
    return entriesForOperation();
  }

  function pasteDestinationDir(): string {
    return entry.isDir ? entry.path : parentDirectory(entry.path);
  }

  function canPasteHere(): boolean {
    return canPasteInto(pasteDestinationDir());
  }

  function onDelete(e: React.MouseEvent) {
    e.stopPropagation();
    onDeleteEntries(entriesForOperation());
  }

  async function commitRename(name: string) {
    setRenaming(false);
    const trimmed = name.trim();
    if (!trimmed || trimmed === entry.name) {
      // Cancelled / no-op rename: put focus back on the row so F2 etc. keep
      // working (the rename input had stolen it).
      onRequestFocus(entry.path);
      return;
    }
    if (!isSafeEntryName(trimmed)) {
      onRequestFocus(entry.path);
      void message(unsafeEntryNameMessage(trimmed));
      return;
    }
    try {
      const to = joinPath(parentDirectory(entry.path), trimmed);
      await renamePath(rootPath, entry.path, to);
      const move = [{ from: entry.path, to }];
      useEditorStore.getState().moveDocPaths(move);
      useTreeStore.getState().remapExpanded(move);
      useTreeStore.getState().setSelection([to]);
      useTreeStore.getState().refresh();
      // Refocus the renamed row once the refreshed tree contains it.
      onRequestFocus(to);
    } catch (err) {
      console.error("rename failed", err);
      // Re-sync the tree to disk and tell the user why (e.g. name already taken).
      useTreeStore.getState().refresh();
      onRequestFocus(entry.path);
      void message(`Rename failed: ${String(err)}`);
    }
  }

  function canDropHere(): boolean {
    return entry.isDir && canMoveEntriesTo(draggingEntries, entry.path);
  }

  return (
    <li className="tree-node" role="none">
      <div
        className={
          "tree-row" +
          (selected ? " selected" : "") +
          (dropTargetPath === entry.path ? " drop-target" : "") +
          gitClass
        }
        data-row-path={entry.path}
        data-row-isdir={entry.isDir ? "1" : ""}
        draggable={!renaming}
        style={{ paddingLeft: 8 + depth * 12 }}
        onContextMenu={onContextMenu}
        onDragStart={(e) => {
          const entries = entriesForDrag();
          if (!selected) useTreeStore.getState().selectSingle(entry.path);
          setDraggingEntries(entries);
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData(
            "application/x-lyceum-paths",
            JSON.stringify(entries.map((dragEntry) => dragEntry.path)),
          );
        }}
        onDragEnd={(e) => {
          onDragFinished(e.dataTransfer);
        }}
        onDragOver={(e) => {
          if (!canDropHere()) return;
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = "move";
          setDropTargetPath(entry.path);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          if (dropTargetPath === entry.path) setDropTargetPath(null);
        }}
        onDrop={(e) => {
          const entries = resolveDraggingEntries(e.dataTransfer);
          if (!entry.isDir || !canMoveEntriesTo(entries, entry.path)) return;
          e.preventDefault();
          e.stopPropagation();
          setDropTargetPath(null);
          onMoveEntries(entries, entry.path);
        }}
      >
        <button
          type="button"
          role="treeitem"
          aria-selected={selected}
          className="tree-row-main"
          data-path={entry.path}
          data-isdir={entry.isDir ? "1" : ""}
          aria-expanded={entry.isDir ? expanded : undefined}
          title={rowTitle}
          onClick={onActivate}
          onDoubleClick={() => {
            // A double-click opens the file; cancel any pending slow-click rename.
            clearRenameClickTimer();
            if (!entry.isDir) onOpenFile(entry.path);
          }}
          onKeyDown={onRowKeyDown}
        >
          <span
            className={"tree-twisty" + (entry.isDir && expanded ? " expanded" : "")}
            aria-hidden="true"
          >
            {entry.isDir ? "▸" : ""}
          </span>
          <Icon
            name={
              entry.isDir
                ? expanded
                  ? "folder-open"
                  : "folder"
                : fileIconFor(entry.name)
            }
            size={14}
            className="tree-icon"
          />
          {renaming ? (
            <RenameInput initial={entry.name} onCommit={commitRename} />
          ) : (
            <span
              className={"tree-label" + gitClass}
            >
              {entry.name}
            </span>
          )}
        </button>
        {!renaming &&
          (isNestedRepoRoot || (gitStatus && gitStatus !== "ignored")) && (
            <span
              className={
                `git-badge${gitClass}` +
                (isNestedRepoRoot && !gitStatus ? " git-scope-nested" : "")
              }
              aria-hidden="true"
            >
              {isNestedRepoRoot && (
                <Icon name="git-branch" size={9} className="git-repo-marker" />
              )}
              {gitStatus &&
                gitStatus !== "ignored" &&
                gitBadgeChar(gitStatus, entry.isDir, displayScope)}
            </span>
          )}
        {!renaming && (
          <span className="tree-actions">
            <button
              type="button"
              className="icon-button"
              aria-label={`Rename ${entry.name}`}
              onClick={(e) => {
                e.stopPropagation();
                setRenaming(true);
              }}
            >
              <Icon name="edit" size={12} />
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label={`Delete ${entry.name}`}
              onClick={onDelete}
            >
              <Icon name="close" size={12} />
            </button>
          </span>
        )}
      </div>
      {entry.isDir &&
        expanded &&
        (children || creating?.parentPath === entry.path) && (
        <ul className="tree-children" role="group">
          {creating?.parentPath === entry.path && (
            <CreateInput
              creating={creating}
              depth={depth + 1}
              inputRef={createInputRef}
              onCommit={onCommitCreate}
            />
          )}
          {children?.map((child) => (
            <TreeNode
              key={child.path}
              rootPath={rootPath}
              entry={child}
              depth={depth + 1}
              onOpenFile={onOpenFile}
              onDeleteEntries={onDeleteEntries}
              onMoveEntries={onMoveEntries}
              creating={creating}
              createInputRef={createInputRef}
              onCommitCreate={onCommitCreate}
              selectedPaths={selectedPaths}
              visiblePaths={visiblePaths}
              selectedEntries={selectedEntries}
              draggingEntries={draggingEntries}
              setDraggingEntries={setDraggingEntries}
              resolveDraggingEntries={resolveDraggingEntries}
              onDragFinished={onDragFinished}
              onCopyEntries={onCopyEntries}
              onCutEntries={onCutEntries}
              onPasteInto={onPasteInto}
              canPasteInto={canPasteInto}
              dropTargetPath={dropTargetPath}
              setDropTargetPath={setDropTargetPath}
              onRequestFocus={onRequestFocus}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function canMoveEntriesTo(entries: DirEntry[], destinationDir: string): boolean {
  const movable = entries.filter((entry) => !isDirectChild(entry.path, destinationDir));
  return (
    movable.length > 0 &&
    movable.every(
      (entry) =>
        entry.path !== destinationDir &&
        !(entry.isDir && isSameOrDescendant(destinationDir, entry.path)),
    )
  );
}

function canCopyEntriesTo(entries: DirEntry[], destinationDir: string): boolean {
  return (
    entries.length > 0 &&
    entries.every(
      (entry) =>
        !(entry.isDir && isSameOrDescendant(destinationDir, entry.path)),
    )
  );
}

function topLevelEntries(entries: DirEntry[]): DirEntry[] {
  const sorted = [...entries].sort(
    (a, b) => a.path.split(/[\\/]/).length - b.path.split(/[\\/]/).length,
  );
  const out: DirEntry[] = [];
  for (const entry of sorted) {
    if (!out.some((parent) => isSameOrDescendant(entry.path, parent.path))) {
      out.push(entry);
    }
  }
  return out;
}

function CreateInput({
  creating,
  depth,
  inputRef,
  onCommit,
}: {
  creating: CreatingState;
  depth: number;
  inputRef: RefObject<HTMLInputElement | null>;
  onCommit: (value: string) => void;
}) {
  return (
    <li className="tree-node" role="none">
      <div className="tree-row" style={{ paddingLeft: 20 + depth * 12 }}>
        <input
          ref={inputRef}
          className="tree-rename-input"
          // File names are literal: stop the WebView from auto-capitalizing the
          // first letter or autocorrecting/spell-checking the typed name.
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          aria-label={creating.kind === "folder" ? "New folder name" : "New file name"}
          placeholder={creating.kind === "folder" ? "folder name" : "file name"}
          onBlur={(e) => onCommit(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") onCommit(e.currentTarget.value);
            else if (e.key === "Escape") onCommit("");
          }}
        />
      </div>
    </li>
  );
}

function RenameInput({
  initial,
  onCommit,
}: {
  initial: string;
  onCommit: (value: string) => void;
}) {
  const [value, setValue] = useState(initial);
  const committedRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  function commit(next: string) {
    if (committedRef.current) return;
    committedRef.current = true;
    onCommit(next);
  }
  // Focus and pre-select the base name (everything before the extension), like
  // VS Code — so typing replaces the name but keeps the extension by default.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    const dot = initial.lastIndexOf(".");
    if (dot > 0) el.setSelectionRange(0, dot);
    else el.select();
  }, [initial]);
  return (
    <input
      ref={inputRef}
      className="tree-rename-input"
      aria-label="New name"
      // File names are literal: no auto-capitalization / autocorrect / spellcheck.
      autoCapitalize="off"
      autoCorrect="off"
      autoComplete="off"
      spellCheck={false}
      value={value}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => commit(value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit(value);
        else if (e.key === "Escape") commit(initial);
      }}
    />
  );
}

export interface ExplorerProps {
  rootPath: string;
  onOpenFile: (path: string) => void;
}

export function Explorer({ rootPath, onOpenFile }: ExplorerProps) {
  const rootChildren = useTreeStore((s) => s.children[rootPath]);
  const rootLoadedAtNonce = useTreeStore((s) => s.loadedAtNonce[rootPath]);
  const allChildren = useTreeStore((s) => s.children);
  const expanded = useTreeStore((s) => s.expanded);
  const refreshNonce = useTreeStore((s) => s.refreshNonce);
  const selectedPaths = useTreeStore((s) => s.selectedPaths);
  const deleteUndoStack = useTreeStore((s) => s.deleteUndoStack);
  const deleteRedoStack = useTreeStore((s) => s.deleteRedoStack);
  const createRequest = useTreeStore((s) => s.createRequest);
  const [creating, setCreating] = useState<CreatingState | null>(null);
  const [draggingEntries, setDraggingEntries] = useState<DirEntry[]>([]);
  const [clipboard, setClipboard] = useState<ExplorerClipboard | null>(null);
  // Cached view of the OS pasteboard's file list, so paste enablement can be
  // answered synchronously. Refreshed on mount, on window focus, and after our
  // own writes. `clipboardChangeCountRef` is the generation recorded by OUR
  // latest write: the internal clipboard only applies while a live read still
  // reports that count (otherwise another app overwrote the board). The write
  // tail lets an immediate ⌘V await an in-flight copy/cut write before reading.
  const [osClipboard, setOsClipboard] = useState<ClipboardFileList>({
    entries: [],
    changeCount: -1,
  });
  const clipboardChangeCountRef = useRef(-1);
  const clipboardWriteTail = useRef<Promise<number>>(Promise.resolve(-1));
  const pasteHandledAtRef = useRef(0);
  const [dropTargetPath, setDropTargetPath] = useState<string | null>(null);
  const dragDropCommittedRef = useRef(false);
  const [pendingFocusPath, setPendingFocusPath] = useState<string | null>(null);
  const createInputRef = useRef<HTMLInputElement>(null);
  const createCommittedRef = useRef(false);
  const treeRef = useRef<HTMLUListElement>(null);
  const explorerRef = useRef<HTMLDivElement>(null);
  const visibleEntries = useMemo(
    () => flattenVisibleEntries(rootChildren, allChildren, expanded),
    [rootChildren, allChildren, expanded],
  );
  const visiblePaths = useMemo(
    () => visibleEntries.map(({ entry }) => entry.path),
    [visibleEntries],
  );
  const entryByPath = useMemo(() => {
    const map = new Map<string, DirEntry>();
    for (const { entry } of visibleEntries) map.set(entry.path, entry);
    return map;
  }, [visibleEntries]);
  // Resolve the selection through the FULL loaded tree (not just visible rows) so
  // delete/move/create act on every selected path even when an ancestor folder
  // was collapsed (e.g. Collapse All) AFTER the items were selected. A
  // visible-only projection would silently skip hidden-but-selected items.
  const allEntryByPath = useMemo(() => {
    const map = new Map<string, DirEntry>();
    for (const children of Object.values(allChildren)) {
      for (const entry of children) map.set(entry.path, entry);
    }
    return map;
  }, [allChildren]);
  const resolvedSelectedEntries = useMemo(
    () =>
      selectedPaths
        .map((path) => allEntryByPath.get(path))
        .filter((entry): entry is DirEntry => entry !== undefined),
    [selectedPaths, allEntryByPath],
  );

  const revealPath = useTreeStore((s) => s.revealPath);
  useEffect(() => {
    if (!revealPath) return;
    if (!selectedPaths.includes(revealPath)) {
      useTreeStore.setState({ revealPath: null });
      return;
    }
    if (!entryByPath.has(revealPath)) return;
    if (focusRow(revealPath)) useTreeStore.setState({ revealPath: null });
  }, [entryByPath, revealPath, selectedPaths]);

  // Focus (and reveal) a row by path. Returns false when the row isn't in the
  // DOM yet (e.g. right after a refresh).
  function focusRow(path: string): boolean {
    const el = treeRef.current?.querySelector<HTMLElement>(
      `[data-path="${CSS.escape(path)}"]`,
    );
    if (!el) return false;
    el.focus();
    el.scrollIntoView?.({ block: "nearest" });
    return true;
  }

  // Deferred focus restoration: rename/delete trigger a tree refresh, so the
  // target row may not exist until the refreshed children arrive. Retry on
  // visible-entries changes, but with a bounded life: never steal focus from
  // an inline rename/create input the user opened while the refresh was in
  // flight (focusing the row would blur and commit/cancel it), and give up
  // after the entries change a couple of times without the row appearing.
  const pendingFocusDeadlineRef = useRef(0);
  function requestRowFocus(path: string) {
    // Time budget rather than a per-change count: one tree mutation bumps the
    // refresh nonce for EVERY expanded directory, and each completing reload
    // changes visibleEntries. A miss-count budget was consumed by those
    // unrelated sibling reloads before the target row's own listing arrived,
    // silently dropping keyboard focus to <body>. A deadline keeps retrying
    // until the row appears or the window elapses.
    pendingFocusDeadlineRef.current = Date.now() + 1500;
    setPendingFocusPath(path);
  }
  useEffect(() => {
    if (!pendingFocusPath) return;
    if (isEditableEventTarget(document.activeElement)) {
      setPendingFocusPath(null);
      return;
    }
    if (focusRow(pendingFocusPath)) {
      setPendingFocusPath(null);
      return;
    }
    // Not in the DOM yet — keep the request alive across completing reloads
    // (each changes visibleEntries and re-runs this effect) until the deadline.
    // The deadline also prevents a late, unexpected focus steal.
    if (Date.now() > pendingFocusDeadlineRef.current) setPendingFocusPath(null);
    // focusRow only reads refs/DOM; visibleEntries drives the retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingFocusPath, visibleEntries]);

  useEffect(() => {
    if (rootLoadedAtNonce !== refreshNonce) loadInto(rootPath, refreshNonce);
  }, [rootPath, rootLoadedAtNonce, refreshNonce]);

  // Refresh git decorations on workspace open and after any tree mutation
  // (create/rename/delete/move all bump refreshNonce).
  useEffect(() => {
    void useGitStore.getState().refresh();
  }, [rootPath, refreshNonce]);

  // Refresh when the window regains focus (catches external edits, terminal
  // git commands, branch switches, etc.). The DOM window "focus" event does not
  // reliably fire on macOS WKWebView OS-window activation, so use Tauri's native
  // window-focus event as the primary signal and keep the DOM listener as a
  // fallback (and for tests / plain-browser dev where getCurrentWindow throws).
  useEffect(() => {
    const refresh = () => void useGitStore.getState().refresh();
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
      window.removeEventListener("focus", refresh);
      unlistenNative?.();
    };
  }, []);

  // Cache the OS pasteboard's file list so paste enablement is synchronous.
  // Refresh on mount and window focus (the board may have changed in another
  // app while Lyceum was unfocused); copy/cut/paste paths update it eagerly.
  useEffect(() => {
    const refresh = () => {
      void readClipboardFilePaths().then(setOsClipboard);
    };
    refresh();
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
      window.removeEventListener("focus", refresh);
      unlistenNative?.();
    };
  }, []);

  // Start the inline create flow when a global command (New File / New Folder /
  // Cmd+Ctrl+N) requests it, then clear the request so it fires exactly once.
  useEffect(() => {
    if (!createRequest) return;
    startCreate(createRequest);
    useTreeStore.getState().consumeCreateRequest();
    // startCreate is recreated each render but reads live state; the request is
    // consumed immediately so this can't double-fire.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createRequest]);

  function createParentPath(): string {
    // Resolve through the FULL tree (like delete/move) so New File/New Folder
    // still target the selected directory when an ancestor was collapsed (e.g.
    // Collapse All) after selection — the visible-only selectedEntries would be
    // empty and wrongly create the item at the workspace root.
    if (resolvedSelectedEntries.length !== 1) return rootPath;
    const selected = resolvedSelectedEntries[0];
    return selected.isDir ? selected.path : parentDirectory(selected.path);
  }

  function startCreate(kind: "file" | "folder") {
    const parentPath = createParentPath();
    createCommittedRef.current = false;
    if (parentPath !== rootPath) {
      // Expand the WHOLE ancestor chain from the root down to parentPath, not just
      // parentPath itself. createParentPath resolves through the full tree, so the
      // target can sit under a collapsed ancestor (e.g. after Collapse All); if any
      // intervening ancestor stays collapsed, parentPath's TreeNode — and the inline
      // create input — never renders and New File/New Folder silently no-ops with a
      // stuck `creating` state. Mirror revealActiveFile's ancestor walk.
      const sep = rootPath.includes("\\") ? "\\" : "/";
      const rel = parentPath.slice(rootPath.length).replace(/^[/\\]/, "");
      const ancestors = [rootPath];
      let cur = rootPath;
      for (const segment of rel.split(/[/\\]/)) {
        cur = `${cur}${sep}${segment}`;
        ancestors.push(cur);
      }
      useTreeStore.getState().expandPaths(ancestors);
      const cached = useTreeStore.getState().children;
      for (const ancestor of ancestors) {
        if (cached[ancestor] === undefined) loadInto(ancestor);
      }
    }
    setCreating({ kind, parentPath });
    queueMicrotask(() => createInputRef.current?.focus());
  }

  async function commitCreate(name: string) {
    const pending = creating;
    if (createCommittedRef.current) return;
    createCommittedRef.current = true;
    setCreating(null);
    const trimmed = name.trim();
    if (!pending || !trimmed) return;
    if (!isSafeEntryName(trimmed)) {
      void message(unsafeEntryNameMessage(trimmed));
      return;
    }
    const target = joinPath(pending.parentPath, trimmed);
    try {
      if (pending.kind === "folder") await createDirectory(rootPath, target);
      else await createFile(rootPath, target);
      useTreeStore.getState().refresh();
    } catch (err) {
      console.error("create failed", err);
      // Surface duplicate-name / invalid-name failures instead of silently no-op.
      useTreeStore.getState().refresh();
      void message(`Create failed: ${String(err)}`);
    }
  }

  async function closeDeletedDocs(paths: string[]) {
    const docsToClose = useEditorStore
      .getState()
      .docs.filter((doc) =>
        paths.some((path) => isSameOrDescendant(doc.path, path)),
      )
      .map((doc) => doc.path);
    for (const path of docsToClose) {
      if (await confirmDiscard(path)) {
        useEditorStore.getState().closeDoc(path);
      }
    }
  }

  // The nearest visible row that survives deleting `deleted` (next below the
  // first deleted row, else nearest above), for focus restoration.
  function nearestSurvivor(deleted: string[]): string | null {
    const gone = (path: string) =>
      deleted.some((d) => isSameOrDescendant(path, d));
    const first = visiblePaths.findIndex(gone);
    if (first === -1) return null;
    for (let i = first; i < visiblePaths.length; i += 1) {
      if (!gone(visiblePaths[i])) return visiblePaths[i];
    }
    for (let i = first - 1; i >= 0; i -= 1) {
      if (!gone(visiblePaths[i])) return visiblePaths[i];
    }
    return null;
  }

  async function deleteEntries(entries: DirEntry[]) {
    if (entries.length === 0) return;
    const names =
      entries.length === 1
        ? `"${entries[0].name}"`
        : `${entries.length} selected items`;
    const confirmed = await confirmDelete(
      `Move ${names} to Lyceum Trash? You can undo this with Cmd/Ctrl+Z.`,
    );
    if (!confirmed) return;
    const survivor = nearestSurvivor(entries.map((entry) => entry.path));
    try {
      const batch = await movePathsToTrash(
        rootPath,
        entries.map((entry) => entry.path),
      );
      if (batch.items.length > 0) {
        useTreeStore.getState().recordDeleteBatch(batch);
        useTreeStore
          .getState()
          .dropExpanded(batch.items.map((item) => item.originalPath));
        // Deletion already completed; keep the tree refresh/focus path
        // synchronous and let dirty-tab discard prompts resolve separately.
        void closeDeletedDocs(batch.items.map((item) => item.originalPath));
      }
      // Keep keyboard flows alive after the rows vanish: select + focus the
      // nearest surviving sibling, or fall back to the tree container.
      if (survivor) {
        useTreeStore.getState().setSelection([survivor]);
        requestRowFocus(survivor);
      } else {
        useTreeStore.getState().clearSelection();
        treeRef.current?.focus();
      }
      useTreeStore.getState().refresh();
    } catch (err) {
      console.error("delete failed", err);
      // Re-sync after a possible partial trash move so the tree reflects disk.
      useTreeStore.getState().refresh();
      void message(`Delete failed: ${String(err)}`);
    }
  }

  async function undoDelete() {
    const tree = useTreeStore.getState();
    const batch = tree.popDeleteUndo();
    if (!batch) return;
    try {
      await restoreTrashBatch(rootPath, batch.items);
      tree.pushDeleteRedo(batch);
      tree.setSelection(batch.items.map((item) => item.originalPath));
      tree.refresh();
    } catch (err) {
      tree.pushDeleteUndo(batch);
      console.error("undo delete failed", err);
      void message(`Undo delete failed: ${String(err)}`);
    }
  }

  async function redoDelete() {
    const tree = useTreeStore.getState();
    const batch = tree.popDeleteRedo();
    if (!batch) return;
    try {
      await redoTrashBatch(rootPath, batch.items);
      tree.pushDeleteUndo(batch);
      tree.clearSelection();
      tree.refresh();
      // Redo should refresh the tree immediately even if a dirty tab needs a
      // discard confirmation before it can close.
      void closeDeletedDocs(batch.items.map((item) => item.originalPath));
    } catch (err) {
      tree.pushDeleteRedo(batch);
      console.error("redo delete failed", err);
      void message(`Redo delete failed: ${String(err)}`);
    }
  }

  async function emptyTrash() {
    if (!(await confirmEmptyTrash())) return;
    try {
      await emptyWorkspaceTrash(rootPath);
      // Batches that pointed into the now-deleted trash can no longer be
      // restored, so drop the undo/redo history rather than leaving
      // guaranteed-to-fail entries behind.
      useTreeStore.getState().clearDeleteHistory();
      useTreeStore.getState().refresh();
    } catch (err) {
      console.error("empty trash failed", err);
      useTreeStore.getState().refresh();
      void message(`Empty trash failed: ${String(err)}`);
    }
  }

  async function confirmDiscardForReplacement(
    targetPaths: string[],
  ): Promise<Map<string, ReplacementDocSnapshot> | null> {
    const approved = new Map<string, ReplacementDocSnapshot>();
    // Native prompts are sequential. Re-scan until every currently affected
    // doc still matches the exact state that was approved: a doc can be edited
    // after its early prompt while a later prompt is open, and a newly opened
    // matching doc must not inherit somebody else's approval.
    for (;;) {
      flushPendingEdits();
      const affectedDocs = useEditorStore
        .getState()
        .docs.filter((doc) =>
          targetPaths.some((target) => isSameOrDescendant(doc.path, target)),
        );
      for (const doc of affectedDocs) {
        if (matchesReplacementSnapshot(doc, approved.get(doc.path))) continue;
        if (!(await confirmDiscard(doc.path))) return null;
        flushPendingEdits();
        const current = useEditorStore
          .getState()
          .docs.find((candidate) => candidate.path === doc.path);
        if (
          current &&
          targetPaths.some((target) =>
            isSameOrDescendant(current.path, target),
          )
        ) {
          approved.set(current.path, replacementDocSnapshot(current));
        } else {
          approved.delete(doc.path);
        }
      }

      flushPendingEdits();
      const currentDocs = useEditorStore
        .getState()
        .docs.filter((doc) =>
          targetPaths.some((target) => isSameOrDescendant(doc.path, target)),
        );
      if (
        currentDocs.every((doc) =>
          matchesReplacementSnapshot(doc, approved.get(doc.path)),
        )
      ) {
        return new Map(
          currentDocs.map((doc) => [doc.path, replacementDocSnapshot(doc)]),
        );
      }
    }
  }

  async function closeReplacedDocs(
    transferred: MovedPath[],
    snapshots: Map<string, ReplacementDocSnapshot>,
    approvedConflictPaths: string[],
  ): Promise<string[]> {
    const replacedItems = replacementTargetsForTransfer(
      transferred,
      approvedConflictPaths,
    );
    if (replacedItems.length === 0) return [];

    const blocked = new Set<string>();
    for (;;) {
      flushPendingEdits();
      const docs = useEditorStore.getState().docs;
      const closable = docs
        .map((doc) => ({
          doc,
          replacement: replacedItems.find(({ path }) =>
            isSameOrDescendant(doc.path, path),
          ),
        }))
        .filter(
          (candidate) =>
            candidate.replacement !== undefined &&
            !blocked.has(candidate.replacement.item.to),
        );
      if (closable.length === 0) break;

      for (const { doc, replacement } of closable) {
        if (!replacement) continue;
        if (blocked.has(replacement.item.to)) continue;
        if (
          !matchesReplacementSnapshot(doc, snapshots.get(doc.path)) &&
          !(await confirmDiscard(doc.path))
        ) {
          blocked.add(replacement.item.to);
          continue;
        }
        useEditorStore.getState().closeDoc(doc.path);
      }
    }
    return [...blocked];
  }

  async function transferWithReplaceOption(
    destinationDir: string,
    operation: (
      replaceExisting?: true,
      expectedConflictPaths?: string[],
    ) => Promise<MovedPath[]>,
  ): Promise<TransferOutcome | undefined> {
    let conflictPaths: string[];
    const approvedConflictPaths = new Set<string>();
    try {
      const items = await operation();
      surfaceTransferCleanupWarnings(items);
      return { items, blockedReplacementPaths: [] };
    } catch (err) {
      const parsed = destinationConflictPaths(err);
      if (!parsed) throw err;
      conflictPaths = parsed;
    }

    // A destination can change while native Replace/dirty-buffer prompts are
    // open. The retry echoes the exact approved paths; if the backend reports a
    // newly appeared conflict, loop through a fresh prompt without mutating.
    for (;;) {
      if (!(await confirmReplace(destinationDir))) return undefined;
      const pathsToApprove = [
        ...new Set([...approvedConflictPaths, ...conflictPaths]),
      ];
      const snapshots = await confirmDiscardForReplacement(pathsToApprove);
      if (!snapshots) return undefined;
      for (const path of conflictPaths) approvedConflictPaths.add(path);
      let transferred: MovedPath[];
      try {
        transferred = await operation(true, conflictPaths);
      } catch (err) {
        const changed = destinationConflictPaths(err);
        if (!changed) throw err;
        conflictPaths = changed;
        continue;
      }
      surfaceTransferCleanupWarnings(transferred);
      // Close the old destination models before an internal move remaps source
      // models onto those paths; otherwise the editor can hold duplicate tabs
      // and duplicate Monaco models for one replaced file.
      const blockedReplacementPaths = await closeReplacedDocs(
        transferred,
        snapshots,
        [...approvedConflictPaths],
      );
      if (blockedReplacementPaths.length > 0) {
        void message(
          "Replacement finished on disk, but newly edited destination tabs were kept open.",
        );
      }
      return { items: transferred, blockedReplacementPaths };
    }
  }

  async function moveEntries(
    entries: DirEntry[],
    destinationDir: string,
  ): Promise<boolean> {
    const movable = topLevelEntries(
      entries.filter((entry) => !isDirectChild(entry.path, destinationDir)),
    );
    if (!canMoveEntriesTo(movable, destinationDir)) return false;
    const sourcePaths = movable.map((entry) => entry.path);
    try {
      const outcome = await transferWithReplaceOption(
        destinationDir,
        (replaceExisting, expectedConflictPaths) =>
          replaceExisting
            ? movePaths(
                rootPath,
                sourcePaths,
                destinationDir,
                true,
                expectedConflictPaths,
              )
            : movePaths(rootPath, sourcePaths, destinationDir),
      );
      if (!outcome) {
        useTreeStore.getState().refresh();
        return false;
      }
      const { items: moved, blockedReplacementPaths } = outcome;
      if (moved.length > 0) {
        const treeMoves = moved.map(({ from, to }) => ({ from, to }));
        const editorMoves = moved
          .filter((item) => !blockedReplacementPaths.includes(item.to))
          .map(({ from, to }) => ({ from, to }));
        useEditorStore.getState().moveDocPaths(editorMoves);
        useTreeStore.getState().remapExpanded(treeMoves);
        useTreeStore.getState().setSelection(treeMoves.map((item) => item.to));
      }
      if (destinationDir !== rootPath) {
        useTreeStore.getState().setExpanded(destinationDir, true);
      }
      useTreeStore.getState().refresh();
      return moved.length > 0;
    } catch (err) {
      console.error("move failed", err);
      // A move can fail partway (some entries already renamed on disk). Refresh
      // so the tree re-reads the real filesystem state instead of showing stale
      // paths for items that did move.
      useTreeStore.getState().refresh();
      void message(`Move failed: ${String(err)}`);
      return false;
    }
  }

  // Mirror internal copy/cut onto the OS pasteboard as file URLs so the same
  // entries can paste into Finder, other apps, or another Lyceum window. The
  // returned changeCount tags OUR write; only a read reporting it still holds
  // those entries gets internal copy/cut semantics (in particular, `cut` is a
  // Lyceum-only concept — a foreign overwrite degrades the next paste to the
  // system's copy semantics).
  function writeEntriesToOsClipboard(entries: DirEntry[]) {
    const write = writeClipboardFilePaths(entries.map((entry) => entry.path));
    clipboardWriteTail.current = write;
    void write.then((changeCount) => {
      if (clipboardWriteTail.current !== write) return; // superseded
      clipboardChangeCountRef.current = changeCount;
      setOsClipboard({
        entries: entries.map((entry) => ({
          path: entry.path,
          isDir: entry.isDir,
        })),
        changeCount,
      });
    });
  }

  function copyEntriesToExplorerClipboard(entries: DirEntry[]) {
    const copied = topLevelEntries(entries);
    if (copied.length === 0) return;
    setClipboard({ operation: "copy", entries: copied });
    writeEntriesToOsClipboard(copied);
  }

  function cutEntriesToExplorerClipboard(entries: DirEntry[]) {
    const cut = topLevelEntries(entries);
    if (cut.length === 0) return;
    setClipboard({ operation: "cut", entries: cut });
    writeEntriesToOsClipboard(cut);
  }

  function resolveDraggingEntries(dataTransfer: DataTransfer): DirEntry[] {
    if (draggingEntries.length > 0) return draggingEntries;
    return topLevelEntries(
      dragPathsFromDataTransfer(dataTransfer)
        .map((path) => allEntryByPath.get(path))
        .filter((entry): entry is DirEntry => entry !== undefined),
    );
  }

  function commitDragMove(
    dataTransfer: DataTransfer,
    destinationDir: string | null,
  ) {
    if (!destinationDir || dragDropCommittedRef.current) return;
    const entries = resolveDraggingEntries(dataTransfer);
    if (!canMoveEntriesTo(entries, destinationDir)) return;
    dragDropCommittedRef.current = true;
    setDropTargetPath(null);
    void moveEntries(entries, destinationDir);
  }

  function finishDrag(dataTransfer: DataTransfer) {
    commitDragMove(dataTransfer, dropTargetPath);
    window.setTimeout(() => {
      dragDropCommittedRef.current = false;
      setDraggingEntries([]);
      setDropTargetPath(null);
    }, 0);
  }

  // The internal clipboard applies only while the OS board still reports the
  // generation our last write produced; once another app overwrites it, the
  // cached board contents (external files, if any) are what a paste means.
  function liveClipboard(): ExplorerClipboard | null {
    return clipboardChangeCountRef.current === osClipboard.changeCount
      ? clipboard
      : null;
  }

  function canPasteInto(destinationDir: string): boolean {
    const internal = liveClipboard();
    if (internal) {
      return internal.operation === "copy"
        ? canCopyEntriesTo(internal.entries, destinationDir)
        : canMoveEntriesTo(internal.entries, destinationDir);
    }
    const external = topLevelEntries(
      osClipboard.entries.map(clipboardFileToDirEntry),
    );
    return external.length > 0 && canCopyEntriesTo(external, destinationDir);
  }

  function selectedPasteDestination(): string {
    if (resolvedSelectedEntries.length !== 1) return rootPath;
    const selected = resolvedSelectedEntries[0];
    return selected.isDir ? selected.path : parentDirectory(selected.path);
  }

  async function pasteInto(destinationDir: string) {
    // Let an in-flight copy/cut board write land before reading, so ⌘C ⌘V
    // typed faster than one IPC round-trip still sees our own entries.
    await clipboardWriteTail.current;
    const board = await readClipboardFilePaths();
    setOsClipboard(board);
    const internal =
      clipboard !== null &&
      clipboardChangeCountRef.current === board.changeCount
        ? clipboard
        : null;
    if (!internal) {
      // The board is not ours (foreign overwrite, or we never wrote it):
      // import whatever files it currently holds, like a native drag-drop.
      const external = topLevelEntries(
        board.entries.map(clipboardFileToDirEntry),
      );
      if (
        external.length === 0 ||
        !canCopyEntriesTo(external, destinationDir)
      ) {
        return;
      }
      await importPaths(
        external.map((entry) => entry.path),
        destinationDir,
      );
      return;
    }
    if (internal.operation === "cut") {
      const moved = await moveEntries(internal.entries, destinationDir);
      if (moved) {
        setClipboard(null);
        // The board still lists the moved entries' now-deleted source paths;
        // clear it so a repeat ⌘V no-ops instead of importing a stale path.
        writeEntriesToOsClipboard([]);
      }
      return;
    }
    if (!canCopyEntriesTo(internal.entries, destinationDir)) return;
    const sourcePaths = internal.entries.map((entry) => entry.path);
    try {
      const outcome = await transferWithReplaceOption(
        destinationDir,
        (replaceExisting, expectedConflictPaths) =>
          replaceExisting
            ? copyPaths(
                rootPath,
                sourcePaths,
                destinationDir,
                true,
                expectedConflictPaths,
              )
            : copyPaths(rootPath, sourcePaths, destinationDir),
      );
      if (!outcome) {
        useTreeStore.getState().refresh();
        return;
      }
      const copied = outcome.items;
      if (destinationDir !== rootPath) {
        useTreeStore.getState().setExpanded(destinationDir, true);
      }
      if (copied.length > 0) {
        useTreeStore.getState().setSelection(copied.map((item) => item.to));
      }
      useTreeStore.getState().refresh();
    } catch (err) {
      console.error("paste failed", err);
      useTreeStore.getState().refresh();
      void message(`Paste failed: ${String(err)}`);
    }
  }

  function openRootContextMenu(e: React.MouseEvent) {
    if (!isRootDropSurface(e.target, e.currentTarget as HTMLElement)) return;
    e.preventDefault();
    e.stopPropagation();
    const startRootCreate = (kind: "file" | "folder") => {
      useTreeStore.getState().clearSelection();
      startCreate(kind);
    };
    const items: ContextMenuItem[] = [
      { label: "New File", run: () => startRootCreate("file") },
      { label: "New Folder", run: () => startRootCreate("folder") },
      {
        label: "Paste",
        run: () => void pasteInto(rootPath),
        disabled: !canPasteInto(rootPath),
        separatorBefore: true,
      },
    ];
    useContextMenuStore.getState().openMenu(e.clientX, e.clientY, items);
  }

  // Copy OS files dropped into the explorer (from Finder etc.) into the folder
  // under the cursor — VS Code-style import.
  async function importPaths(sourcePaths: string[], destinationDir: string) {
    if (sourcePaths.length === 0) return;
    try {
      const outcome = await transferWithReplaceOption(
        destinationDir,
        (replaceExisting, expectedConflictPaths) =>
          replaceExisting
            ? copyPaths(
                rootPath,
                sourcePaths,
                destinationDir,
                true,
                expectedConflictPaths,
              )
            : copyPaths(rootPath, sourcePaths, destinationDir),
      );
      if (!outcome) {
        useTreeStore.getState().refresh();
        return;
      }
      const copied = outcome.items;
      if (destinationDir !== rootPath) {
        useTreeStore.getState().setExpanded(destinationDir, true);
      }
      if (copied.length > 0) {
        useTreeStore.getState().setSelection(copied.map((item) => item.to));
      }
      useTreeStore.getState().refresh();
    } catch (err) {
      console.error("import failed", err);
      useTreeStore.getState().refresh();
      void message(`Import failed: ${String(err)}`);
    }
  }

  // Tauri intercepts native file drops, so the destination folder is resolved by
  // hit-testing the DOM under the cursor rather than via web dragover events.
  function importDirForElement(el: Element | null): string | null {
    if (!el || !explorerRef.current?.contains(el)) return null;
    const row = el.closest<HTMLElement>("[data-row-path], [data-path]");
    if (!row) return rootPath; // inside the explorer but not on a row → root
    const path = row.dataset.rowPath ?? row.dataset.path;
    if (!path) return rootPath;
    const isDir = row.dataset.rowIsdir === "1" || row.dataset.isdir === "1";
    return isDir ? path : parentDirectory(path);
  }

  function resolveImportDir(clientPoint: { x: number; y: number }): string | null {
    return importDirForElement(
      document.elementFromPoint(clientPoint.x, clientPoint.y),
    );
  }

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    let webview;
    let appWindow;
    try {
      webview = getCurrentWebview();
      appWindow = getCurrentWindow();
    } catch {
      // Not running inside a Tauri webview (e.g. unit tests) — file-drop import
      // simply isn't wired; the explorer still renders and works normally.
      return;
    }
    void (async () => {
      const loadGeometry = async (): Promise<NativeDropGeometry | null> => {
        try {
          const [scaleFactor, clientInset] = await Promise.all([
            appWindow.scaleFactor(),
            nativeWindowContentInset(),
          ]);
          if (
            !Number.isFinite(scaleFactor) ||
            scaleFactor <= 0 ||
            !Number.isFinite(clientInset.x) ||
            !Number.isFinite(clientInset.y)
          ) {
            return null;
          }
          return {
            scaleFactor,
            clientInset: {
              x: Math.max(0, clientInset.x),
              y: Math.max(0, clientInset.y),
            },
          };
        } catch {
          return null;
        }
      };
      let geometry = await loadGeometry();
      let geometryRefresh: Promise<NativeDropGeometry | null> | null = null;
      let latestOverPosition: { x: number; y: number } | null = null;

      const targetAt = (
        position: { x: number; y: number },
        currentGeometry: NativeDropGeometry | null,
      ) => {
        const point = nativeDropClientPoint(position, currentGeometry);
        setDropTargetPath(point ? resolveImportDir(point) : null);
      };

      const startDragGeometryRefresh = () => {
        const refresh = loadGeometry();
        geometryRefresh = refresh;
        void refresh.then((nextGeometry) => {
          if (disposed || geometryRefresh !== refresh) return;
          // A transient IPC failure must not discard geometry that has already
          // been used successfully. Native drag-over delivery can continue
          // while this refresh is pending, so it must never gate hit-testing.
          if (nextGeometry) geometry = nextGeometry;
          geometryRefresh = null;
          if (latestOverPosition) targetAt(latestOverPosition, geometry);
        });
      };

      const importAt = (
        paths: string[],
        position: { x: number; y: number },
        currentGeometry: NativeDropGeometry | null,
      ) => {
        const point = nativeDropClientPoint(position, currentGeometry);
        const dir = point ? resolveImportDir(point) : null;
        if (dir) {
          void importPaths(paths, dir);
        } else {
          void message(
            "Import failed: could not determine the folder under the pointer.",
          );
        }
      };

      return webview.onDragDropEvent((event) => {
        const payload = event.payload;
        if (payload.type === "drop") {
          setDropTargetPath(null);
          latestOverPosition = null;
          const pendingGeometry = geometryRefresh;
          geometryRefresh = null;
          // Use the last valid geometry immediately. Waiting for window IPC
          // here can stall until AppKit's native drag session has completed.
          if (geometry) {
            importAt(payload.paths, payload.position, geometry);
          } else if (pendingGeometry) {
            void pendingGeometry.then((nextGeometry) => {
              if (disposed) return;
              if (nextGeometry) geometry = nextGeometry;
              importAt(payload.paths, payload.position, geometry);
            });
          } else {
            void loadGeometry().then((nextGeometry) => {
              if (disposed) return;
              if (nextGeometry) geometry = nextGeometry;
              importAt(payload.paths, payload.position, geometry);
            });
          }
        } else if (payload.type === "enter" || payload.type === "over") {
          latestOverPosition = payload.position;
          // Match VS Code's drag-over model: every cursor update immediately
          // resolves and paints the row beneath it. A background geometry
          // refresh may improve subsequent hit tests but must never freeze the
          // current target at the row where the drag first entered.
          targetAt(payload.position, geometry);
          if (payload.type === "enter") {
            startDragGeometryRefresh();
          }
        } else {
          latestOverPosition = null;
          geometryRefresh = null;
          setDropTargetPath(null); // leave
        }
      });
    })()
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
    // resolveImportDir/importPaths close over rootPath; re-subscribe when it changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootPath]);

  function onExplorerKeyDown(e: React.KeyboardEvent) {
    if (isEditableEventTarget(e.target)) return;
    const key = e.key.toLowerCase();
    const mod = e.metaKey || e.ctrlKey;
    if (mod && !e.altKey && key === "z") {
      e.preventDefault();
      if (e.shiftKey) void redoDelete();
      else void undoDelete();
      return;
    }
    if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && key === "y") {
      e.preventDefault();
      void redoDelete();
      return;
    }
    if (mod && !e.altKey && !e.shiftKey && key === "c") {
      if (resolvedSelectedEntries.length > 0) {
        e.preventDefault();
        copyEntriesToExplorerClipboard(resolvedSelectedEntries);
      }
      return;
    }
    if (mod && !e.altKey && !e.shiftKey && key === "x") {
      if (resolvedSelectedEntries.length > 0) {
        e.preventDefault();
        cutEntriesToExplorerClipboard(resolvedSelectedEntries);
      }
      return;
    }
    if (mod && !e.altKey && !e.shiftKey && key === "v") {
      // The OS pasteboard may hold files even when the internal clipboard is
      // empty (e.g. a Finder copy), so always attempt the paste.
      e.preventDefault();
      requestExplorerPaste();
      return;
    }
    if (!mod && !e.altKey && (e.key === "Delete" || e.key === "Backspace")) {
      e.preventDefault();
      void deleteEntries(resolvedSelectedEntries);
    }
  }

  // ⌘V produces a keydown AND a DOM paste event (the native Edit→Paste menu
  // item produces only the event). Collapse any repeat arriving within one
  // press so a single paste can't import twice.
  function requestExplorerPaste() {
    const now = Date.now();
    if (now - pasteHandledAtRef.current < PASTE_EVENT_DEDUP_MS) return;
    pasteHandledAtRef.current = now;
    void pasteInto(selectedPasteDestination());
  }

  function onExplorerPaste(e: React.ClipboardEvent) {
    if (isEditableEventTarget(e.target)) return;
    e.preventDefault();
    requestExplorerPaste();
  }

  function onExplorerCopy(e: React.ClipboardEvent) {
    if (isEditableEventTarget(e.target)) return;
    if (resolvedSelectedEntries.length === 0) return;
    e.preventDefault();
    copyEntriesToExplorerClipboard(resolvedSelectedEntries);
  }

  function onExplorerCut(e: React.ClipboardEvent) {
    if (isEditableEventTarget(e.target)) return;
    if (resolvedSelectedEntries.length === 0) return;
    e.preventDefault();
    cutEntriesToExplorerClipboard(resolvedSelectedEntries);
  }

  // Arrow-key navigation for the tree (role="tree"), VS Code style:
  // Up/Down move through visible rows, Right expands / enters a dir, Left
  // collapses / moves to the parent, Enter opens a file or toggles a dir,
  // Home/End jump. Selection uses the existing single-selection mechanism.
  function onTreeKeyDown(e: React.KeyboardEvent) {
    if (isEditableEventTarget(e.target)) return;
    const navKeys = [
      "ArrowDown",
      "ArrowUp",
      "ArrowRight",
      "ArrowLeft",
      "Enter",
      "Home",
      "End",
    ];
    if (!navKeys.includes(e.key) || visiblePaths.length === 0) return;
    const rowPath =
      e.target instanceof HTMLElement
        ? e.target.closest<HTMLElement>("[data-path]")?.dataset.path ?? null
        : null;
    // Let Enter activate non-row controls inside the tree (the per-row
    // rename/delete buttons); rows and the tree itself are handled below.
    if (e.key === "Enter" && !rowPath && e.target !== e.currentTarget) return;
    e.preventDefault();
    e.stopPropagation();
    const tree = useTreeStore.getState();
    const current =
      rowPath && visiblePaths.includes(rowPath)
        ? rowPath
        : selectedPaths.find((path) => visiblePaths.includes(path)) ?? null;
    const index = current ? visiblePaths.indexOf(current) : -1;
    const moveTo = (path: string | undefined) => {
      if (!path) return;
      tree.selectSingle(path);
      focusRow(path);
    };
    switch (e.key) {
      case "ArrowDown":
        moveTo(visiblePaths[index < 0 ? 0 : Math.min(index + 1, visiblePaths.length - 1)]);
        break;
      case "ArrowUp":
        moveTo(visiblePaths[index < 0 ? 0 : Math.max(index - 1, 0)]);
        break;
      case "Home":
        moveTo(visiblePaths[0]);
        break;
      case "End":
        moveTo(visiblePaths[visiblePaths.length - 1]);
        break;
      case "ArrowRight": {
        if (!current) {
          moveTo(visiblePaths[0]);
          break;
        }
        const entry = entryByPath.get(current);
        if (!entry?.isDir) break;
        if (!expanded[current]) {
          tree.setExpanded(current, true);
        } else {
          const next = visiblePaths[index + 1];
          if (next && isDirectChild(next, current)) moveTo(next);
        }
        break;
      }
      case "ArrowLeft": {
        if (!current) {
          moveTo(visiblePaths[0]);
          break;
        }
        const entry = entryByPath.get(current);
        if (entry?.isDir && expanded[current]) {
          tree.setExpanded(current, false);
        } else {
          const parent = parentDirectory(current);
          if (visiblePaths.includes(parent)) moveTo(parent);
        }
        break;
      }
      case "Enter": {
        if (!current) break;
        const entry = entryByPath.get(current);
        if (!entry) break;
        if (entry.isDir) tree.toggleExpanded(current);
        else onOpenFile(current);
        break;
      }
    }
  }

  function onTreeMouseDown(e: React.MouseEvent<HTMLUListElement>) {
    if (e.button !== 0) return;
    if (!isRootDropSurface(e.target, e.currentTarget)) return;
    useTreeStore.getState().clearSelection();
    treeRef.current?.focus();
  }

  return (
    <div
      className="explorer"
      tabIndex={0}
      ref={explorerRef}
      onKeyDown={onExplorerKeyDown}
      onCopy={onExplorerCopy}
      onCut={onExplorerCut}
      onPaste={onExplorerPaste}
    >
      <div className="explorer-toolbar">
        <button
          type="button"
          className="icon-button"
          aria-label="New File"
          title="New File"
          onClick={() => startCreate("file")}
        >
          +
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="New Folder"
          title="New Folder"
          onClick={() => startCreate("folder")}
        >
          ▸+
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="Refresh Explorer"
          title="Refresh"
          onClick={() => useTreeStore.getState().refresh()}
        >
          ⟳
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="Empty Lyceum Trash"
          title="Empty Lyceum Trash (permanent)"
          onClick={() => void emptyTrash()}
        >
          <Icon name="trash" size={12} />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="Collapse All"
          title="Collapse All"
          onClick={() => useTreeStore.getState().collapseAll()}
        >
          ⌄
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="Delete Selected"
          title="Delete Selected"
          disabled={resolvedSelectedEntries.length === 0}
          onClick={() => void deleteEntries(resolvedSelectedEntries)}
        >
          <Icon name="close" size={12} />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="Undo Delete"
          title="Undo Delete"
          disabled={deleteUndoStack.length === 0}
          onClick={() => void undoDelete()}
        >
          <Icon name="undo" size={12} />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="Redo Delete"
          title="Redo Delete"
          disabled={deleteRedoStack.length === 0}
          onClick={() => void redoDelete()}
        >
          <Icon name="redo" size={12} />
        </button>
      </div>
      <ul
        className={"tree" + (dropTargetPath === rootPath ? " drop-target" : "")}
        role="tree"
        aria-label="Files"
        ref={treeRef}
        tabIndex={-1}
        onKeyDown={onTreeKeyDown}
        onMouseDown={onTreeMouseDown}
        onContextMenu={openRootContextMenu}
        onDragOver={(e) => {
          const entries = resolveDraggingEntries(e.dataTransfer);
          if (entries.length === 0) return;
          if (!isRootDropSurface(e.target, e.currentTarget)) {
            setDropTargetPath(null);
            return;
          }
          if (!canMoveEntriesTo(entries, rootPath)) {
            setDropTargetPath(null);
            return;
          }
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          setDropTargetPath(rootPath);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          if (dropTargetPath === rootPath) setDropTargetPath(null);
        }}
        onDrop={(e) => {
          const entries = resolveDraggingEntries(e.dataTransfer);
          if (!isRootDropSurface(e.target, e.currentTarget)) return;
          if (!canMoveEntriesTo(entries, rootPath)) return;
          e.preventDefault();
          dragDropCommittedRef.current = true;
          setDropTargetPath(null);
          void moveEntries(entries, rootPath);
        }}
      >
        {creating?.parentPath === rootPath && (
          <CreateInput
            creating={creating}
            depth={0}
            inputRef={createInputRef}
            onCommit={commitCreate}
          />
        )}
        {rootChildren === undefined && <li className="tree-loading">Loading…</li>}
        {rootChildren !== undefined && rootChildren.length === 0 && !creating && (
          <li className="tree-empty">This folder is empty.</li>
        )}
        {rootChildren?.map((entry) => (
          <TreeNode
            key={entry.path}
            rootPath={rootPath}
            entry={entry}
            depth={0}
            onOpenFile={onOpenFile}
            onDeleteEntries={deleteEntries}
            onMoveEntries={moveEntries}
            creating={creating}
            createInputRef={createInputRef}
            onCommitCreate={commitCreate}
            selectedPaths={selectedPaths}
            visiblePaths={visiblePaths}
            selectedEntries={resolvedSelectedEntries}
            draggingEntries={draggingEntries}
            setDraggingEntries={setDraggingEntries}
            resolveDraggingEntries={resolveDraggingEntries}
            onDragFinished={finishDrag}
            onCopyEntries={copyEntriesToExplorerClipboard}
            onCutEntries={cutEntriesToExplorerClipboard}
            onPasteInto={(destinationDir) => void pasteInto(destinationDir)}
            canPasteInto={canPasteInto}
            dropTargetPath={dropTargetPath}
            setDropTargetPath={setDropTargetPath}
            onRequestFocus={requestRowFocus}
          />
        ))}
        <li
          className="tree-root-drop-spacer"
          aria-hidden="true"
          onContextMenu={openRootContextMenu}
        />
      </ul>
    </div>
  );
}

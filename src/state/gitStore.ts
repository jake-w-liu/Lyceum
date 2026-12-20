// Git decoration state (Zustand) for Explorer and editor tabs.
//
// Holds the working-tree status of changed files (absolute path -> status) plus
// a derived per-folder rollup so a collapsed directory can show that it contains
// changes (VS Code-style). `refresh()` reads the current workspace root from
// `workspaceStore` and re-queries the backend; it is called on workspace open,
// after any tree mutation (refresh nonce), after a save, and on window focus.

import { create } from "zustand";
import { gitStatus, type GitFileStatus } from "../lib/ipc";
import { parentDirectoryForTraversal } from "../lib/pathParent";
import { useWorkspaceStore } from "./workspaceStore";

/** A folder rollup preserves the strongest visible child decoration:
 * tracked changes beat untracked files. Ignored entries do not roll up because
 * a grey folder means the folder itself is ignored. */
export type FolderGitStatus = "modified" | "untracked";
export type GitScope = "workspace" | "nested";
export type GitDecorationStatus = GitFileStatus | FolderGitStatus;

export interface FolderGitDecoration {
  status: FolderGitStatus;
  scope: GitScope;
}

/** Status values that color a folder as "modified" (tracked changes) rather
 * than "untracked" (only new files). */
const TRACKED_CHANGE: ReadonlySet<GitFileStatus> = new Set<GitFileStatus>([
  "modified",
  "deleted",
  "renamed",
  "conflict",
]);

/** Parent directory of an absolute path, or "" once the filesystem root is
 * passed. Handles both separators and avoids looping at "/". */
export function parentOf(path: string): string {
  return parentDirectoryForTraversal(path);
}

/** Roll file statuses up to every ancestor directory. Modified beats untracked;
 * ignored entries intentionally stay direct-only. */
export function computeFolders(
  files: Record<string, GitFileStatus>,
): Record<string, FolderGitStatus> {
  return computeFolderDecorations(files, {}).statuses;
}

function scopeForRepo(repoRoot: string | undefined, rootRepo: string | null): GitScope {
  if (!repoRoot) return "workspace";
  if (!rootRepo) return "nested";
  return repoRoot === rootRepo ? "workspace" : "nested";
}

function dominantScope(previous: GitScope | undefined, next: GitScope): GitScope {
  return previous === "workspace" || next === "workspace" ? "workspace" : "nested";
}

/** Roll file statuses and repo ownership up to every ancestor directory.
 * Modified beats untracked. Workspace-repo changes beat nested-repo changes
 * only when the same folder contains both. Ignored entries are direct-only:
 * ignored folders/files are grey, but their non-ignored ancestors are not. */
export function computeFolderDecorations(
  files: Record<string, GitFileStatus>,
  fileScopes: Record<string, GitScope>,
): {
  statuses: Record<string, FolderGitStatus>;
  scopes: Record<string, GitScope>;
} {
  const folders: Record<string, FolderGitStatus> = {};
  const folderScopes: Record<string, GitScope> = {};
  for (const [path, status] of Object.entries(files)) {
    if (status === "ignored") continue;
    const tracked = TRACKED_CHANGE.has(status);
    const scope = fileScopes[path] ?? "workspace";
    let p = parentOf(path);
    while (p) {
      if (tracked) {
        folders[p] = "modified";
        folderScopes[p] = dominantScope(folderScopes[p], scope);
      } else if (folders[p] !== "modified") {
        folders[p] = "untracked";
        folderScopes[p] = dominantScope(folderScopes[p], scope);
      } else {
        folderScopes[p] = dominantScope(folderScopes[p], scope);
      }
      const next = parentOf(p);
      if (next === p) break;
      p = next;
    }
  }
  return { statuses: folders, scopes: folderScopes };
}

// Git only reports changed paths. Index worktree boundaries independently so
// clean files and ignored descendants also resolve to the closest owner.
// A refresh replaces the store snapshot, allowing the old index to be collected.
const repoColors = ["sky", "violet", "mint", "rose", "gold"] as const;
type Repository = { root: string; color?: (typeof repoColors)[number] };
const repoIndexes = new WeakMap<GitData, Map<string, Repository>>();

function closestRepo(index: Map<string, Repository>, path: string) {
  for (let dir = path; dir; dir = parentOf(dir)) {
    const owner = index.get(dir);
    if (owner) return owner;
  }
  return null;
}

function repoIndex(data: GitData) {
  const cached = repoIndexes.get(data);
  if (cached) return cached;
  const index = new Map<string, Repository>();
  // Sort parents before children, independent of filesystem enumeration.
  // When the palette wraps, never reuse the immediate parent's color.
  let next = 0;
  for (const root of [...data.repoRoots].sort()) {
    if (root === data.rootRepo) {
      index.set(root, { root });
      continue;
    }
    const parent = closestRepo(index, parentOf(root));
    if (parent?.color === repoColors[next % repoColors.length]) next++;
    index.set(root, { root, color: repoColors[next++ % repoColors.length] });
  }
  repoIndexes.set(data, index);
  return index;
}

export function nestedRepository(data: GitData, path: string) {
  if (!data.repoRoots.length) return null;
  const repo = closestRepo(repoIndex(data), path);
  return repo && repo.root !== data.rootRepo ? repo : null;
}

function ignoredAncestorScope(data: GitData, path: string): GitScope | null {
  const roots = repoIndex(data);
  for (let p = parentOf(path); p && !roots.has(p); p = parentOf(p)) {
    if (data.files[p] === "ignored") return data.fileScopes[p] ?? "workspace";
  }
  return null;
}

export function gitStatusForEntry(
  data: GitData,
  path: string,
  isDir: boolean,
): GitDecorationStatus | null {
  const directStatus = data.files[path] ?? null;
  const folderStatus = isDir ? data.folders[path] ?? null : null;
  if (isDir && folderStatus) return folderStatus;
  if (directStatus) return directStatus;
  return ignoredAncestorScope(data, path) ? "ignored" : null;
}

export function gitScopeForEntry(
  data: GitData,
  path: string,
  isDir: boolean,
): GitScope {
  const directStatus = data.files[path] ?? null;
  const folderStatus = isDir ? data.folders[path] ?? null : null;
  if (isDir && folderStatus) {
    return data.folderScopes[path] ?? "workspace";
  }
  if (nestedRepository(data, path)) return "nested";
  if (directStatus) return data.fileScopes[path] ?? "workspace";
  return ignoredAncestorScope(data, path) ?? "workspace";
}

export interface GitData {
  isRepo: boolean;
  rootRepo: string | null;
  repoRoots: string[];
  files: Record<string, GitFileStatus>;
  fileScopes: Record<string, GitScope>;
  folders: Record<string, FolderGitStatus>;
  folderScopes: Record<string, GitScope>;
}

export interface GitActions {
  /** Re-query git status for the current workspace root. */
  refresh: () => Promise<void>;
  /** Clear all decorations (e.g. when the workspace closes). */
  clear: () => void;
}

export type GitState = GitData & GitActions;

export const initialGitData: GitData = {
  isRepo: false,
  rootRepo: null,
  repoRoots: [],
  files: {},
  fileScopes: {},
  folders: {},
  folderScopes: {},
};

// Monotonic refresh id guards workspace changes while a query is in flight.
let refreshSeq = 0;
// Git status recursively discovers repositories and launches external Git
// commands. Filesystem bursts can request refreshes faster than that work
// completes, so serialize them and collapse every overlapping burst into one
// trailing query. This prevents N Tokio workers from scanning the same tree and
// spawning Git concurrently while still guaranteeing a final up-to-date pass.
let refreshInFlight: Promise<void> | null = null;
let refreshQueued = false;

export const useGitStore = create<GitState>()((set) => {
  const refreshOnce = async (): Promise<void> => {
    const root = useWorkspaceStore.getState().rootPath;
    const seq = (refreshSeq += 1);
    const isCurrent = () =>
      seq === refreshSeq && useWorkspaceStore.getState().rootPath === root;
    if (!root) {
      set(initialGitData);
      return;
    }
    try {
      const res = await gitStatus(root);
      if (!isCurrent()) return;
      const rootRepo = res.rootRepo ?? null;
      const fileScopes: Record<string, GitScope> = {};
      for (const path in res.files) {
        fileScopes[path] = scopeForRepo(res.fileRepos?.[path], rootRepo);
      }
      const folders = computeFolderDecorations(res.files, fileScopes);
      set({
        isRepo: res.isRepo,
        rootRepo,
        repoRoots: res.repoRoots ?? [],
        files: res.files,
        fileScopes,
        folders: folders.statuses,
        folderScopes: folders.scopes,
      });
    } catch {
      if (!isCurrent()) return;
      // No Tauri backend (web/dev) or git error: show no decorations.
      set(initialGitData);
    }
  };

  const runRefreshQueue = async (): Promise<void> => {
    while (refreshQueued) {
      refreshQueued = false;
      await refreshOnce();
    }
  };

  return {
    ...initialGitData,

    refresh: () => {
      refreshQueued = true;
      if (!refreshInFlight) {
        const cycle = runRefreshQueue();
        refreshInFlight = cycle.finally(() => {
          refreshInFlight = null;
          // JavaScript cannot normally interleave between the queue loop's
          // final condition and this callback, but keep the handoff complete if
          // a host callback does enqueue at that boundary.
          if (refreshQueued) void useGitStore.getState().refresh();
        });
      }
      return refreshInFlight;
    },

    clear: () => {
      refreshSeq += 1;
      set(initialGitData);
    },
  };
});

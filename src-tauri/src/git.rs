// Git status decorations for Explorer and the editor tabs.
//
// `git_status` queries each repository once per refresh and returns a map of
// absolute path -> status string (modified / added / untracked / deleted /
// renamed / conflict / ignored), plus the owning repository root for each
// decorated tree entry.
// The frontend colors tree rows from this map and can distinguish the opened
// workspace repository from nested repositories under it.
//
// The pure parsing logic lives in `parse_porcelain_z` / `classify` so it can be
// unit-tested with `cargo test` (no git binary or Tauri runtime needed); the
// `#[tauri::command]` wrapper is thin and best-effort (any failure degrades to
// "not a repo" rather than surfacing an error to the UI).

use std::collections::{HashMap, HashSet};
use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde::Serialize;
use tauri::{AppHandle, State};

use crate::path_access::{self, PathAccessManager};
use crate::workspace_paths::{
    path_resolves_into_workspace_trash, path_resolves_through_workspace_names, INDEX_EXCLUDED_DIRS,
};

/// Result of a workspace git-status query. `files` maps absolute paths to a
/// status string the frontend understands.
#[derive(Debug, Default, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusDto {
    /// True when the workspace lives inside or contains at least one git work tree.
    pub is_repo: bool,
    /// Top-level repository containing the opened workspace root, when any.
    pub root_repo: Option<String>,
    /// Repository roots queried for this workspace.
    pub repo_roots: Vec<String>,
    /// Absolute path -> status ("modified" | "added" | "untracked" |
    /// "deleted" | "renamed" | "conflict" | "ignored").
    pub files: HashMap<String, String>,
    /// Absolute path -> owning repository top-level path.
    pub file_repos: HashMap<String, String>,
}

/// Map a porcelain two-letter status (X = index, Y = work tree) to the small
/// vocabulary the frontend colors by. Conflicts take precedence, then new
/// (added/untracked), then deletion, then modification.
fn classify(x: char, y: char) -> &'static str {
    if x == '?' && y == '?' {
        return "untracked";
    }
    if x == '!' && y == '!' {
        return "ignored";
    }
    // Unmerged / conflict states: any 'U', or the symmetric add/delete pairs.
    if x == 'U' || y == 'U' || (x == 'A' && y == 'A') || (x == 'D' && y == 'D') {
        return "conflict";
    }
    if x == 'R' || y == 'R' {
        return "renamed";
    }
    if x == 'A' || y == 'A' || x == 'C' || y == 'C' {
        return "added";
    }
    if x == 'D' || y == 'D' {
        return "deleted";
    }
    // M (modified), T (type change), and anything else tracked -> modified.
    "modified"
}

/// Parse the output of `git status --porcelain -z` into (relative path, status)
/// pairs. Records are NUL-separated; each is `XY<space><path>`. For rename/copy
/// entries git appends the *source* path as a second NUL field (with `-z` the
/// field order is `to\0from`), which we consume and ignore — the destination
/// path is the one shown in the tree.
fn parse_porcelain_z(out: &str) -> impl Iterator<Item = (&str, &'static str)> {
    // Borrow paths directly from stdout. A large tree should not need a
    // second owned list of paths and statuses before building the IPC maps.
    let mut tokens = out.split('\0');
    std::iter::from_fn(move || loop {
        let tok = tokens.next()?;
        let [x, y, b' ', _, ..] = tok.as_bytes() else {
            continue;
        };
        let (x, y) = (*x as char, *y as char);
        if matches!(x, 'R' | 'C') || matches!(y, 'R' | 'C') {
            let _ = tokens.next();
        }
        return Some((&tok[3..], classify(x, y)));
    })
}

/// Resolve the `git` executable, honoring PATH plus the same GUI-app fallback
/// locations the Julia/LaTeX resolvers use (a bundled macOS app inherits a
/// minimal PATH that often omits /usr/bin).
fn git_program() -> OsString {
    let path = env::var_os("PATH");
    let home = env::var_os("HOME");
    let search = crate::julia::augmented_path(path.as_deref(), home.as_deref());
    crate::julia::find_program_in_path("git", &search)
        .map(|p| p.into_os_string())
        .unwrap_or_else(|| OsString::from("git"))
}

/// Run git with `args` in `cwd`, returning stdout on success (exit 0) or None
/// on any failure (git missing, non-zero exit, spawn error).
fn run_git(program: &OsString, cwd: &Path, args: &[&str]) -> Option<String> {
    let output = Command::new(program)
        .args(args)
        .current_dir(cwd)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    Some(
        String::from_utf8(output.stdout)
            .unwrap_or_else(|err| String::from_utf8_lossy(err.as_bytes()).into_owned()),
    )
}

fn path_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn normalize_status_rel_path(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        path
    } else {
        trimmed
    }
}

fn repo_top_level(program: &OsString, cwd: &Path) -> Option<PathBuf> {
    let top = run_git(program, cwd, &["rev-parse", "--show-toplevel"])?;
    // Strip ONLY the single trailing LF git appends — git emits LF-only on stdout
    // (no CR, no extra whitespace), so a top-level directory name that legitimately
    // ends in a space or carriage return isn't turned into a nonexistent path.
    let trimmed = top.strip_suffix('\n').unwrap_or(&top);
    if trimmed.is_empty() {
        None
    } else {
        // Match the workspace's canonical spelling, including Windows'
        // extended-length prefix and native separators.
        PathBuf::from(trimmed).canonicalize().ok()
    }
}

/// Canonical Git metadata directory for the repository containing `cwd`.
/// This can live outside the opened workspace when the user opens only a
/// repository subdirectory, or when the repository is a linked worktree.
pub(crate) fn repo_git_dir(cwd: &Path) -> Option<PathBuf> {
    let program = git_program();
    let out = run_git(&program, cwd, &["rev-parse", "--absolute-git-dir"])?;
    let trimmed = out.strip_suffix('\n').unwrap_or(&out);
    if trimmed.is_empty() {
        return None;
    }
    PathBuf::from(trimmed).canonicalize().ok()
}

fn has_git_marker(dir: &Path) -> bool {
    dir.join(".git").exists()
}

fn is_skipped_walk_dir(root: &Path, path: &Path) -> bool {
    path_resolves_into_workspace_trash(root, path)
        || path_resolves_through_workspace_names(root, path, &[".git"], &INDEX_EXCLUDED_DIRS)
}

/// Visit parents before descendants. Each repository can prune its own ignored
/// directories before the walk enters them. We never follow directory symlinks.
fn walk_git_markers(
    root: &Path,
    mut ignored: HashSet<PathBuf>,
    mut visit: impl FnMut(&Path, &mut HashSet<PathBuf>),
) {
    if root.ancestors().any(|p| ignored.contains(p)) {
        return;
    }
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if has_git_marker(&dir) {
            visit(&dir, &mut ignored);
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            // Ignore ordinary files before constructing paths or doing any
            // canonicalization. All ancestors have already passed the filter.
            if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                continue;
            }
            let path = entry.path();
            if !ignored.contains(&path) && !is_skipped_walk_dir(root, &path) {
                stack.push(path);
            }
        }
    }
}

/// Return git status for the workspace as absolute-path -> status. Best-effort:
/// when `root` is not inside or containing a git work tree (or git is unavailable) this
/// returns `{ is_repo: false, files: {} }` rather than an error.
// Focus-triggered refreshes must never run recursive repository discovery and
// external `git status` processes on the macOS UI thread.
#[tauri::command(async)]
pub fn git_status(
    app: AppHandle,
    window: tauri::Window,
    access: State<'_, PathAccessManager>,
    watches: State<'_, crate::workspace_watch::WorkspaceWatchManager>,
    root: String,
) -> GitStatusDto {
    let Ok(root_path) =
        path_access::ensure_existing_dir_allowed(&app, &window, &access, Path::new(&root))
    else {
        return GitStatusDto::default();
    };
    let result = git_status_for_root(&root_path);
    let dirs = nested_git_dirs(&root_path, &result);
    watches.watch_nested_git_dirs(window.label(), &root_path, dirs);
    result
}

/// Only follow metadata for worktrees verified during the status walk. A
/// normal nested .git directory is already covered by the recursive watcher.
fn nested_git_dirs(root: &Path, status: &GitStatusDto) -> HashSet<PathBuf> {
    status
        .repo_roots
        .iter()
        .filter(|repo| Some(*repo) != status.root_repo.as_ref())
        .map(Path::new)
        .filter(|path| path.join(".git").is_file())
        .filter_map(repo_git_dir)
        .filter(|dir| !dir.starts_with(root))
        .collect()
}

fn git_status_for_root(root_path: &Path) -> GitStatusDto {
    let program = git_program();
    let root_repo = repo_top_level(&program, root_path);
    let mut result = GitStatusDto {
        root_repo: root_repo.as_deref().map(path_string),
        ..GitStatusDto::default()
    };
    let mut ignored = HashSet::new();
    let mut read_repo = |top: &Path, ignored: &mut HashSet<PathBuf>| {
        let repo = path_string(top);
        result.repo_roots.push(repo.clone());
        let Some(out) = run_git(
            &program,
            top,
            &[
                "status",
                "--porcelain",
                "-z",
                "--untracked-files=all",
                "--ignored=matching",
            ],
        ) else {
            return;
        };
        for (rel, status) in parse_porcelain_z(&out) {
            let normalized = normalize_status_rel_path(rel);
            // Git emits forward slashes even when the tree uses Windows paths.
            // Joining components also works for deleted files that no longer
            // exist and therefore cannot be canonicalized.
            #[cfg(windows)]
            let abs = top.join(normalized.replace('/', "\\"));
            #[cfg(not(windows))]
            let abs = top.join(normalized);
            if status == "ignored" && rel.ends_with('/') {
                ignored.insert(abs.clone());
            }
            if !abs.starts_with(root_path) {
                continue;
            }
            let path = path_string(&abs);
            result.files.insert(path.clone(), status.to_owned());
            result.file_repos.insert(path, repo.clone());
        }
    };

    // A workspace opened below the worktree root has no .git of its own.
    if let Some(top) = &root_repo {
        read_repo(top, &mut ignored);
    }
    walk_git_markers(root_path, ignored, |dir, ignored| {
        if dir != root_path && repo_top_level(&program, dir).as_deref() == Some(dir) {
            read_repo(dir, ignored);
        }
    });
    result.repo_roots.sort();
    // A file may be tracked by a parent before a checkout is created inside
    // it. The inner status can then be clean (no entry to overwrite the
    // parent's status). Only keep the closest owner's report. A gitlink at a
    // boundary still belongs to its parent, so start with the path's parent.
    if result.repo_roots.len() > 1 {
        let roots: HashSet<_> = result.repo_roots.iter().map(Path::new).collect();
        result.file_repos.retain(|path, repo| {
            let closest = Path::new(path)
                .ancestors()
                .skip(1)
                .find(|p| roots.contains(p));
            if closest == Some(Path::new(repo)) {
                return true;
            }
            result.files.remove(path);
            false
        });
    }
    result.is_repo = !result.repo_roots.is_empty();
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_common_states() {
        assert_eq!(classify('?', '?'), "untracked");
        assert_eq!(classify('!', '!'), "ignored");
        assert_eq!(classify(' ', 'M'), "modified");
        assert_eq!(classify('M', ' '), "modified");
        assert_eq!(classify('M', 'M'), "modified");
        assert_eq!(classify('A', ' '), "added");
        assert_eq!(classify(' ', 'D'), "deleted");
        assert_eq!(classify('R', ' '), "renamed");
        assert_eq!(classify('U', 'U'), "conflict");
        assert_eq!(classify('A', 'A'), "conflict");
        assert_eq!(classify('D', 'D'), "conflict");
        assert_eq!(classify('T', ' '), "modified");
    }

    #[test]
    fn parses_ordinary_entries() {
        // " M file.rs\0?? new.txt\0M  staged.rs\0"
        let out = " M file.rs\0?? new.txt\0M  staged.rs\0";
        let got: Vec<_> = parse_porcelain_z(out).collect();
        assert_eq!(
            got,
            vec![
                ("file.rs", "modified"),
                ("new.txt", "untracked"),
                ("staged.rs", "modified"),
            ]
        );
    }

    #[test]
    fn rename_consumes_source_path_and_keeps_destination() {
        // With -z a rename is "R  dest\0src\0"; only the destination is decorated.
        let out = "R  new_name.rs\0old_name.rs\0 M other.rs\0";
        let got: Vec<_> = parse_porcelain_z(out).collect();
        assert_eq!(
            got,
            vec![("new_name.rs", "renamed"), ("other.rs", "modified"),]
        );
    }

    #[test]
    fn keeps_ignored_and_drops_trailing_empty_records() {
        let out = "!! target/\0 M keep.rs\0";
        let got: Vec<_> = parse_porcelain_z(out).collect();
        assert_eq!(got, vec![("target/", "ignored"), ("keep.rs", "modified"),]);
    }

    #[test]
    fn paths_with_spaces_are_preserved() {
        let out = "?? a file with spaces.txt\0";
        let got: Vec<_> = parse_porcelain_z(out).collect();
        assert_eq!(got, vec![("a file with spaces.txt", "untracked")]);
    }

    #[test]
    fn normalizes_ignored_directory_suffixes() {
        assert_eq!(normalize_status_rel_path("target/"), "target");
        assert_eq!(
            normalize_status_rel_path("target/file.log"),
            "target/file.log"
        );
    }

    fn discover_git_markers(root: &Path, ignored: &[PathBuf]) -> Vec<PathBuf> {
        let mut roots = Vec::new();
        walk_git_markers(root, ignored.iter().cloned().collect(), |dir, _| {
            roots.push(dir.to_path_buf());
        });
        roots
    }

    #[test]
    fn queries_each_worktree_and_prunes_its_own_ignored_clones() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let root = base.join("parent");
        let workspace = root.join("project");
        let nested = workspace.join("nested repo");
        let inner = nested.join("inner");
        let clone = nested.join("generated").join("clone");
        let git = git_program();
        fs::create_dir_all(&clone).unwrap();
        run_git(&git, &root, &["init", "-q"]).unwrap();
        let shared = nested.join("shared.txt");
        fs::write(&shared, "tracked by outer repo").unwrap();
        run_git(
            &git,
            &root,
            &["add", "--", "project/nested repo/shared.txt"],
        )
        .unwrap();
        run_git(&git, &nested, &["init", "-q"]).unwrap();
        run_git(&git, &clone, &["init", "-q"]).unwrap();
        fs::write(&shared, "clean in inner repo").unwrap();
        run_git(&git, &nested, &["add", "--", "shared.txt"]).unwrap();
        run_git(
            &git,
            &nested,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@invalid.example",
                "-c",
                "commit.gpgSign=false",
                "-c",
                "core.hooksPath=.git/no-hooks",
                "commit",
                "-qm",
                "nested baseline",
            ],
        )
        .unwrap();
        // A separate gitdir gives this worktree a .git file, like a submodule.
        fs::create_dir(&inner).unwrap();
        run_git(
            &git,
            &inner,
            &["init", "-q", "--separate-git-dir=../../../../metadata"],
        )
        .unwrap();
        assert!(inner.join(".git").is_file());
        fs::write(nested.join(".gitignore"), "generated/\n").unwrap();
        fs::write(clone.join("scratch.txt"), "excluded").unwrap();
        fs::write(workspace.join("main.txt"), "root").unwrap();
        fs::write(nested.join("another file.txt"), "nested").unwrap();
        run_git(&git, &nested, &["add", "--", "another file.txt"]).unwrap();
        let sub = inner.join("src");
        fs::create_dir(&sub).unwrap();
        fs::write(sub.join("file.txt"), "inner").unwrap();

        for opened in [&root, &workspace] {
            let result = git_status_for_root(opened);
            assert!(!result.files.contains_key(&path_string(&shared)));
            assert!(!result.file_repos.contains_key(&path_string(&shared)));
            assert_eq!(
                nested_git_dirs(opened, &result),
                HashSet::from([base.join("metadata")])
            );
            assert_eq!(result.root_repo, Some(path_string(&root)));
            assert_eq!(
                result.repo_roots,
                [
                    path_string(&root),
                    path_string(&nested),
                    path_string(&inner)
                ]
            );
            assert_eq!(
                result.file_repos[&path_string(&workspace.join("main.txt"))],
                path_string(&root)
            );
            let staged = path_string(&nested.join("another file.txt"));
            assert_eq!(result.files[&staged], "added");
            assert_eq!(result.file_repos[&staged], path_string(&nested));
            assert_eq!(
                result.file_repos[&path_string(&sub.join("file.txt"))],
                path_string(&inner)
            );
            assert_eq!(
                result.files[&path_string(&nested.join("generated"))],
                "ignored"
            );
            assert!(!result
                .files
                .contains_key(&path_string(&clone.join("scratch.txt"))));
        }
    }

    #[test]
    fn discovers_nested_git_markers_and_skips_heavy_dirs() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let root = tmp.path();
        fs::create_dir(root.join(".git")).unwrap();
        fs::create_dir(root.join("pkg")).unwrap();
        fs::write(
            root.join("pkg").join(".git"),
            b"gitdir: ../.git/modules/pkg",
        )
        .unwrap();
        fs::create_dir(root.join("node_modules")).unwrap();
        fs::create_dir(root.join("node_modules").join("dep")).unwrap();
        fs::create_dir(root.join("node_modules").join("dep").join(".git")).unwrap();

        let roots = discover_git_markers(root, &[]);

        assert!(roots.iter().any(|p| p == root));
        assert!(roots.iter().any(|p| p == &root.join("pkg")));
        assert!(!roots
            .iter()
            .any(|p| p == &root.join("node_modules").join("dep")));
    }

    #[test]
    fn discovers_a_repo_inside_a_nested_trash_named_directory() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let root = tmp.path();
        let nested_repo = root.join("docs").join(".lyceum-trash");
        fs::create_dir_all(nested_repo.join(".git")).unwrap();

        let roots = discover_git_markers(root, &[]);

        assert_eq!(roots, [nested_repo]);
    }

    #[test]
    fn skips_a_case_aliased_root_trash_entry_when_the_filesystem_aliases_it() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let root = tmp.path();
        let upper = root.join(".LYCEUM-TRASH");
        fs::create_dir_all(upper.join(".git")).unwrap();
        if !root.join(".lyceum-trash").exists() {
            return;
        }

        let roots = discover_git_markers(root, &[]);

        assert!(roots.is_empty());
    }

    #[test]
    fn case_aliased_git_metadata_is_not_descended_on_insensitive_filesystems() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let root = tmp.path();
        let upper_git = root.join(".GIT");
        let fake_nested_repo = upper_git.join("nested");
        fs::create_dir_all(fake_nested_repo.join(".git")).unwrap();
        let aliases = root.join(".git").exists();

        let roots = discover_git_markers(root, &[]);

        if aliases {
            assert_eq!(roots, [root]);
        } else {
            assert_eq!(roots, [fake_nested_repo]);
        }
    }

    #[test]
    fn skips_nested_repos_in_gitignored_dirs() {
        let tmp = tempfile::tempdir().expect("create temp dir");
        let root = tmp.path();
        fs::create_dir(root.join(".git")).unwrap();
        // a vendored build dir the workspace repo ignores, holding a cloned repo
        fs::create_dir(root.join("build")).unwrap();
        fs::create_dir(root.join("build").join("dep")).unwrap();
        fs::create_dir(root.join("build").join("dep").join(".git")).unwrap();

        // without pruning, the nested clone is discovered (the old behaviour)
        let all = discover_git_markers(root, &[]);
        assert!(all.iter().any(|p| p == &root.join("build").join("dep")));

        // with the ignored dir pruned, the nested clone under it is skipped
        let pruned = discover_git_markers(root, &[root.join("build")]);
        assert!(pruned.iter().any(|p| p == root));
        assert!(!pruned.iter().any(|p| p == &root.join("build").join("dep")));
    }
}

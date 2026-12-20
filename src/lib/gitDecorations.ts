import type { GitDecorationStatus, GitScope } from "../state/gitStore";

const letters: Record<GitDecorationStatus, string> = {
  modified: "M",
  added: "A",
  untracked: "U",
  deleted: "D",
  renamed: "R",
  conflict: "C",
  ignored: "",
};

// Lowercase letters and hollow dots distinguish nested entries without color.
export function gitBadgeChar(
  status: GitDecorationStatus,
  isDir: boolean,
  scope: GitScope,
): string {
  if (status === "ignored") return "";
  const nested = scope === "nested";
  if (isDir) return nested ? "○" : "●";
  const letter = letters[status];
  return nested ? letter.toLowerCase() : letter;
}

export function gitStatusLabel(
  status: GitDecorationStatus,
  scope: GitScope,
): string {
  const label = status[0].toUpperCase() + status.slice(1);
  return scope === "nested" ? `Nested repo ${label}` : label;
}

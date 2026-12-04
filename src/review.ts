/**
 * Pure halves of the git plugin's Review seam
 * (CR-2026-08-03-session-review-autocommit): numstat parsing, the
 * vault→repo path mapping, and the commit-message prefill rule. The
 * public methods on the plugin class (`main.ts`) compose these with the
 * hardened runner; nothing here touches Node or Obsidian.
 */
import { normalizeRoot } from "./groups";

export interface NumstatRow {
  path: string;
  additions: number;
  deletions: number;
}

/**
 * Parse `git diff --numstat -z` output. Two record shapes exist:
 *
 * - single-path: `A\tD\tpath NUL` (tracked diffs under --no-renames);
 * - two-path:    `A\tD\t NUL source NUL dest NUL` — emitted by
 *   `--no-index` runs (the untracked variant diffs /dev/null against
 *   the file), where the DEST is the real path.
 *
 * Binary files report `-` for both counts; they parse as 0/0 but still
 * yield a row — a binary change is dirt even without line counts.
 */
export function parseNumstatZ(stdout: string): NumstatRow[] {
  const tokens = stdout.split("\0");
  const rows: NumstatRow[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "") continue;
    const parts = token.split("\t");
    if (parts.length < 3) continue;
    const additions = parseCount(parts[0]);
    const deletions = parseCount(parts[1]);
    const inlinePath = parts.slice(2).join("\t");
    if (inlinePath !== "") {
      rows.push({ path: inlinePath, additions, deletions });
      continue;
    }
    // Two-path form: the next two tokens are source and dest.
    const dest = tokens[i + 2];
    if (dest === undefined) continue;
    rows.push({ path: dest, additions, deletions });
    i += 2;
  }
  return rows;
}

function parseCount(raw: string): number {
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : 0;
}

/** NUL-separated path list (`ls-files -z`). */
export function parseZList(stdout: string): string[] {
  return stdout.split("\0").filter((path) => path !== "");
}

/**
 * Map a vault-relative path into the repo's coordinate space, or null
 * when it lies outside the repo. The inverse of groups.ts's
 * `vaultRelativePath`, covering the same three layouts: repo == vault,
 * repo INSIDE the vault (a path outside the repo subdir is null), and
 * vault inside a larger repo (the vault's prefix is prepended).
 *
 * THE TWO MUST STAY SYMMETRIC — a layout handled here and not there (or
 * the reverse) is a silent mis-classification, not a missing feature;
 * see `vaultRelativePath`'s comment for the bug that cost
 * (CR-2026-09-14-git-ops-outside-vault).
 */
export function repoRelativePath(
  vaultBase: string | null,
  repoRoot: string | null,
  vaultPath: string
): string | null {
  if (vaultBase === null || repoRoot === null) return null;
  // Defense in depth at the seam: the chat-side tracker already refuses
  // traversal and absolute paths, but a path that escapes the vault
  // must never reach a git pathspec from here either.
  if (
    vaultPath === ".." ||
    vaultPath.startsWith("../") ||
    /^\/|^[A-Za-z]:[\\/]/.test(vaultPath)
  ) {
    return null;
  }
  const vault = normalizeRoot(vaultBase);
  const repo = normalizeRoot(repoRoot);
  if (repo === vault) return vaultPath;
  if (repo.startsWith(`${vault}/`)) {
    const prefix = repo.slice(vault.length + 1);
    if (vaultPath === prefix) return null;
    if (vaultPath.startsWith(`${prefix}/`)) {
      return vaultPath.slice(prefix.length + 1);
    }
    return null;
  }
  if (vault.startsWith(`${repo}/`)) {
    return `${vault.slice(repo.length + 1)}/${vaultPath}`;
  }
  return null;
}

/** One vault path with its repo-space twin, for mapping results back. */
export interface MappedPath {
  vaultPath: string;
  repoPath: string;
}

/** Map a vault-relative path set into the repo, dropping paths that lie
 *  outside it (they are simply not this repo's dirt). */
export function mapToRepo(
  vaultBase: string | null,
  repoRoot: string | null,
  vaultPaths: readonly string[]
): MappedPath[] {
  const mapped: MappedPath[] = [];
  for (const vaultPath of vaultPaths) {
    const repoPath = repoRelativePath(vaultBase, repoRoot, vaultPath);
    if (repoPath !== null) mapped.push({ vaultPath, repoPath });
  }
  return mapped;
}

/**
 * Which of a requested path set `mapToRepo` failed to place in the repo
 * (CR-2026-09-14-git-ops-outside-vault). `mapToRepo` returns only its
 * successes, so a caller that just looks at the result cannot tell an
 * empty answer from an empty request, nor a full mapping from a partial
 * one — which is exactly how `stagePaths()` came to return `{ok: true}`
 * after staging nothing.
 *
 * "Simply not this repo's dirt" is the right disposition for the numstat
 * read, which is reporting; it is the wrong one for staging, which is
 * ACTING on a set the caller named. Dropping a path there means the
 * caller's footprint is incomplete while it is told the write succeeded.
 * Pure and separate so the decision is testable without a repo.
 */
export function unmappedPaths(
  requested: readonly string[],
  mapped: readonly MappedPath[]
): string[] {
  const placed = new Set(mapped.map((m) => m.vaultPath));
  return requested.filter((path) => !placed.has(path));
}

/**
 * The commit-message prefill rule (plan §2, amended by
 * CR-2026-08-13-session-commit-walk code review round 4, finding 3): a
 * pending message populates an EMPTY box, or REPLACES the last prefill
 * this pane itself applied while the draft still matches it
 * byte-for-byte — i.e. the user has not touched it. Text the user typed
 * or edited is never clobbered, and in that case the pending message is
 * DISCARDED so a stale prefill can't pop into the box at some unrelated
 * later render.
 *
 * The replace half is what lets a walk REVISION land: the catch-up
 * walk's step 6 has the agent hand over a rewritten message while the
 * first one still fills the box, and the old empty-only rule
 * consumed-then-refused it — the revision was silently dropped while
 * the tool reported success.
 */
export function applyPrefill(
  pending: string | null,
  draft: string,
  lastApplied: string | null
): { draft: string; applied: boolean } {
  if (pending === null) return { draft, applied: false };
  const unedited = lastApplied !== null && draft === lastApplied;
  if (draft.trim() !== "" && !unedited) return { draft, applied: false };
  return { draft: pending, applied: true };
}

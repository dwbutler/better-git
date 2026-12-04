import {
  rmCachedArgs,
  rmCachedPathsArgs,
  stageArgs,
  stagePathsArgs,
  unstageArgs,
  unstagePathsArgs,
  verifyHeadArgs
} from "./commands";
import { GitResult, isUnbornHeadMessage } from "./runner";
import type { FileChange } from "./status";

export type GitWriteLabel = "Stage" | "Unstage";
export type RunGit = (args: string[]) => Promise<GitResult>;

/**
 * The unborn-HEAD fallback protocol, shared by both write entry points
 * (review round 2 finding 2 — one implementation, not two to keep in
 * sync): run the primary invocation; when an UNSTAGE fails with git's
 * precise unborn-branch message, probe HEAD; and only a probe that ran
 * normally and exited 1 admits the destructive-looking `rm --cached`
 * fallback — the error-message match alone must never reroute an
 * unstage, which on a born branch would stage a deletion (review R2).
 * Every operational ambiguity preserves the original restore failure.
 */
async function executeWithUnbornFallback(
  run: RunGit,
  label: GitWriteLabel,
  args: string[],
  fallbackArgs: string[]
): Promise<GitResult> {
  const original = await run(args);
  if (
    original.ok ||
    label !== "Unstage" ||
    !isUnbornHeadMessage(original.message)
  ) {
    return original;
  }

  const probe = await run(verifyHeadArgs());
  if (probe.ok || probe.kind !== "failed" || probe.exitCode !== 1) {
    return original;
  }
  return run(fallbackArgs);
}

/**
 * Execute one stage/unstage request. The destructive-looking fallback is
 * admitted only by git's precise unborn-HEAD exit contract: a probe that
 * ran normally and exited 1 (executeWithUnbornFallback above).
 */
export async function executeGitWrite(
  run: RunGit,
  label: GitWriteLabel,
  change: FileChange
): Promise<GitResult> {
  return executeWithUnbornFallback(
    run,
    label,
    label === "Stage"
      ? stageArgs(change.path)
      : unstageArgs(change.path, change.origPath),
    rmCachedArgs(change.path)
  );
}

/**
 * Execute one folder-header stage/unstage
 * (CR-2026-08-25-git-history-inline-files, DP8): the whole zone-scoped
 * path set in ONE git invocation, under the same unborn-HEAD fallback
 * contract as executeGitWrite — `restore --staged` needs a HEAD to
 * restore from, and a brand-new repo's staged folder must unstage
 * exactly as its individual rows do. Renames already carry both sides in
 * `paths` (subtreePathSets / zoneFolderPaths), which is also why there is
 * no origPath parameter here.
 */
export async function executeGitPathsWrite(
  run: RunGit,
  label: GitWriteLabel,
  paths: string[]
): Promise<GitResult> {
  return executeWithUnbornFallback(
    run,
    label,
    label === "Stage" ? stagePathsArgs(paths) : unstagePathsArgs(paths),
    rmCachedPathsArgs(paths)
  );
}

/**
 * Commit is enabled only with ≥1 staged file AND a non-whitespace message
 * (D2) — the button's enabled state teaches the precondition, and the
 * commit bar itself only renders when something is staged.
 */
export function canCommit(stagedCount: number, message: string): boolean {
  return stagedCount > 0 && message.trim().length > 0;
}

/**
 * How a row resets (CR-2026-07-28-git-row-open-delete-icons): tracked
 * rows restore via `git checkout --` ("git"); an untracked row has no
 * committed state to restore TO, so its reset is a deletion and routes
 * through the TRASH ("trash") — recoverable, unlike a checkout, and the
 * confirm modal says so. This is the one place remove and reset
 * converge, and the case most likely to be got wrong.
 *
 * WHICH trash is not this function's call and is no longer fixed
 * (CR-2026-09-14-git-ops-outside-vault): the view dispatches on whether
 * Obsidian indexes the row — vault trash via `fileManager.trashFile`
 * when it does, system trash via Electron `shell.trashItem` when it
 * does not. Both recoverable, which is the property that matters. Do
 * not re-add "vault" here; this comment said it until 2026-09-15 and
 * was the last stale copy of a claim three review rounds chased.
 */
export function resetKind(change: FileChange): "git" | "trash" {
  return change.kind === "untracked" ? "trash" : "git";
}

export type PushState =
  | { enabled: true; reason: "ready" | "upstream_gone" }
  | { enabled: false; reason: "no_upstream" | "nothing_to_push" };

/**
 * Push enablement (D1/D3). No-upstream stays disabled — setting one is
 * the remote-management surface this CR scopes out. An upstream that is
 * SET but has no ahead/behind report is the "upstream gone" state
 * (remote branch deleted): a bare `git push` succeeds there and
 * recreates the branch, so Push must stay ENABLED — D1's benchmark is
 * "exactly what the user's own `git push` would do" (review R1
 * finding 1).
 */
export function pushState(
  upstream: string | null,
  ab: { ahead: number; behind: number } | null
): PushState {
  if (upstream === null) return { enabled: false, reason: "no_upstream" };
  if (ab === null) return { enabled: true, reason: "upstream_gone" };
  if (ab.ahead <= 0) return { enabled: false, reason: "nothing_to_push" };
  return { enabled: true, reason: "ready" };
}

/** A queued click is valid only for the configuration it captured. */
export async function executeCapturedWrite(
  capturedGeneration: number,
  currentGeneration: () => number,
  execute: () => Promise<void>,
  cancelled: () => void
): Promise<void> {
  if (capturedGeneration !== currentGeneration()) {
    cancelled();
    return;
  }
  await execute();
}

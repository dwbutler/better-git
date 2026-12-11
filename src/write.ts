import {
  fastForwardArgs,
  fetchArgs,
  headRefArgs,
  remoteRefExistsArgs,
  rmCachedArgs,
  rmCachedPathsArgs,
  stageArgs,
  stagePathsArgs,
  statusArgs,
  unstageArgs,
  unstagePathsArgs,
  upstreamTargetArgs,
  verifyHeadArgs
} from "./commands";
import { GitResult, isUnbornHeadMessage } from "./runner";
import type { BetterGitSettings } from "./settings";
import { parseStatus } from "./status";
import type { FileChange, GitStatus } from "./status";

export type GitWriteLabel = "Stage" | "Unstage";
export type RunGit = (args: string[]) => Promise<GitResult>;

/**
 * The unborn-HEAD fallback protocol, shared by both write entry points
 * (one implementation, not two to keep in sync): run the primary
 * invocation; when an UNSTAGE fails with git's precise unborn-branch
 * message, probe HEAD; and only a probe that ran normally and exited 1
 * admits the destructive-looking `rm --cached` fallback — the
 * error-message match alone must never reroute an unstage, which on a
 * born branch would stage a deletion. Every operational ambiguity
 * preserves the original restore failure.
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
 * Execute one folder-header stage/unstage: the whole zone-scoped path
 * set in ONE git invocation, under the same unborn-HEAD fallback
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
 * Commit is enabled only with ≥1 staged file AND a non-whitespace
 * message — the button's enabled state teaches the precondition, and the
 * commit bar itself only renders when something is staged.
 */
export function canCommit(stagedCount: number, message: string): boolean {
  return stagedCount > 0 && message.trim().length > 0;
}

/**
 * How a row resets: tracked rows restore via `git checkout --` ("git");
 * an untracked row has no committed state to restore TO, so its reset is
 * a deletion and routes through the TRASH ("trash") — recoverable, unlike
 * a checkout, and the confirm modal says so. This is the one place remove
 * and reset converge, and the case most likely to be got wrong.
 *
 * WHICH trash is not this function's call and is no longer fixed: the
 * view dispatches on whether Obsidian indexes the row — vault trash via
 * `fileManager.trashFile` when it does, system trash via Electron
 * `shell.trashItem` when it does not. Both recoverable, which is the
 * property that matters. Do not re-add "vault" here; this comment said
 * it until 2026-09-15 and was the last stale copy of a claim that had to
 * be corrected in several places.
 */
export function resetKind(change: FileChange): "git" | "trash" {
  return change.kind === "untracked" ? "trash" : "git";
}

export type PushState =
  | { enabled: true; reason: "ready" | "upstream_gone" }
  | { enabled: false; reason: "no_upstream" | "nothing_to_push" };

/**
 * Push enablement. No-upstream stays disabled — setting one is the
 * remote-management surface the plugin deliberately leaves out. An
 * upstream that is SET but has no ahead/behind report is the "upstream
 * gone" state (remote branch deleted): a bare `git push` succeeds there
 * and recreates the branch, so Push must stay ENABLED — Push's benchmark
 * is "exactly what the user's own `git push` would do".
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

export type PullState =
  | { enabled: true; reason: "ready" }
  | { enabled: false; reason: "no_upstream" | "upstream_gone" };

/**
 * Pull enablement. Unlike Push it does NOT wait for a behind count: the
 * count is only as fresh as the last fetch, and a user who knows the
 * remote just moved must be able to pull now. Disabled only when there
 * is nothing to pull FROM — no upstream, or an upstream whose remote
 * branch is gone.
 */
export function pullState(
  upstream: string | null,
  ab: { ahead: number; behind: number } | null
): PullState {
  if (upstream === null) return { enabled: false, reason: "no_upstream" };
  if (ab === null) return { enabled: false, reason: "upstream_gone" };
  return { enabled: true, reason: "ready" };
}

/**
 * Push by itself after a commit made in the pane? Only to an upstream
 * that exists: with none there is nowhere to push, and with the remote
 * branch gone a push would recreate it — fine when the user clicks Push,
 * too surprising to do unasked.
 *
 * This is the cheap first gate, on what git already knows. It cannot see
 * a branch deleted on the remote but not yet pruned here; `upstreamOnRemote`
 * below asks the remote for that, just before the push.
 */
export function shouldAutoPush(
  settings: BetterGitSettings,
  upstream: string | null,
  ab: { ahead: number; behind: number } | null
): boolean {
  return settings.autoPush && upstream !== null && ab !== null;
}

export type UpstreamPresence =
  /** The remote has the branch. */
  | "exists"
  /** The remote answered and has no such branch. */
  | "gone"
  /** The remote could not be asked (offline, auth). */
  | "unreachable"
  /** No branch, or no upstream git can name — nothing to ask about. */
  | "unknown";

/**
 * Ask the REMOTE whether the current branch's upstream still exists.
 *
 * The local tracking ref is no evidence: the pane's fetch does not
 * prune, so after a branch is deleted on the remote — a merged pull
 * request, typically — status goes on reading `+0 -0` and a push would
 * quietly recreate the branch. `runSlow` carries the one network call.
 */
export async function upstreamOnRemote(
  run: RunGit,
  runSlow: RunGit
): Promise<UpstreamPresence> {
  const head = await run(headRefArgs());
  if (!head.ok) return "unknown";
  const headRef = head.stdout.trim();
  if (headRef.length === 0) return "unknown";
  const target = await run(upstreamTargetArgs(headRef));
  if (!target.ok) return "unknown";
  const [remote, remoteRef] = target.stdout.replace(/\n$/, "").split("\0");
  if (!remote || !remoteRef) return "unknown";
  const res = await runSlow(remoteRefExistsArgs(remote, remoteRef));
  if (res.ok) return "exists";
  return res.kind === "failed" && res.exitCode === 2 ? "gone" : "unreachable";
}

/**
 * What an automatic push does with that answer. Only `exists` and
 * `unreachable` push: an unreachable remote cannot have a branch
 * recreated on it, and letting the push run is what shows the user
 * git's real error. The other two say why nothing was pushed.
 */
export function autoPushRefusal(
  presence: UpstreamPresence,
  upstream: string | null
): string | null {
  const remote = upstream ?? "the upstream";
  switch (presence) {
    case "exists":
    case "unreachable":
      return null;
    case "gone":
      return (
        `Not pushed: ${remote} no longer exists on the remote, and pushing ` +
        "would recreate it. Click Push if that is what you want."
      );
    case "unknown":
      return (
        `Not pushed: could not work out where ${remote} lives on the ` +
        "remote. Click Push to push anyway."
      );
  }
}

/**
 * Pull by itself after a background fetch? Only when the branch is
 * strictly behind — nothing local to reconcile, so the fast-forward
 * cannot be refused for divergence — and never in the middle of a merge.
 * `status` must be read AFTER the fetch.
 */
export function shouldAutoPull(
  settings: BetterGitSettings,
  status: Pick<GitStatus, "upstream" | "ab" | "conflicted">
): boolean {
  return (
    settings.backgroundFetch &&
    settings.autoPull &&
    status.upstream !== null &&
    status.ab !== null &&
    status.ab.behind > 0 &&
    status.ab.ahead === 0 &&
    status.conflicted.length === 0
  );
}

/** How often the open pane fetches by itself. */
export const FETCH_INTERVAL_MS = 5 * 60_000;
/** The shortest gap between fetches when the window regains focus. */
export const FETCH_FOCUS_GAP_MS = 60_000;

/** Has `gapMs` passed since the last background fetch was STARTED? */
export function fetchDue(
  now: number,
  lastAttempt: number | null,
  gapMs: number
): boolean {
  return lastAttempt === null || now - lastAttempt >= gapMs;
}

export type PullOutcome =
  | { kind: "pulled" }
  | { kind: "up_to_date" }
  | { kind: "diverged"; ahead: number; behind: number }
  | { kind: "timeout" }
  | { kind: "failed"; message: string };

/**
 * Fast-forward to the upstream as it stands in the remote-tracking refs —
 * no network. The caller has fetched.
 *
 * Every distinction is read from the repository, never from git's prose:
 * a status taken first says whether there is anything to pull and whether
 * the branch has diverged, so the merge is only attempted when it is
 * strictly behind. git has reworded its cannot-fast-forward message
 * between versions, so matching it would break silently on an upgrade.
 *
 * When status cannot say (no upstream, upstream gone, status failed) the
 * merge runs anyway and git's own refusal is what the user reads.
 */
export async function executeFastForward(run: RunGit): Promise<PullOutcome> {
  const status = await run(statusArgs());
  const parsed = status.ok ? parseStatus(status.stdout) : null;
  const ab = parsed !== null && parsed.ok ? parsed.status.ab : null;
  if (ab !== null) {
    if (ab.behind === 0) return { kind: "up_to_date" };
    if (ab.ahead > 0) {
      return { kind: "diverged", ahead: ab.ahead, behind: ab.behind };
    }
  }
  const res = await run(fastForwardArgs());
  if (res.ok) return { kind: "pulled" };
  if (res.kind === "timeout") return { kind: "timeout" };
  return { kind: "failed", message: res.message };
}

/**
 * The clicked Pull: fetch, then fast-forward. A fetch that fails is
 * reported as that failure and nothing else is attempted — the counts in
 * hand are stale, so calling the branch "diverged" or "up to date" on
 * them would be a guess. `runSlow` carries the fetch, which crosses the
 * network.
 */
export async function executePull(
  run: RunGit,
  runSlow: RunGit
): Promise<PullOutcome> {
  const fetched = await runSlow(fetchArgs());
  if (!fetched.ok) {
    return fetched.kind === "timeout"
      ? { kind: "timeout" }
      : { kind: "failed", message: fetched.message };
  }
  return executeFastForward(run);
}

/** The Notice for a pull's outcome. The one place this text is written. */
export function pullNotice(
  outcome: PullOutcome,
  upstream: string | null
): string {
  const remote = upstream ?? "the upstream";
  switch (outcome.kind) {
    case "pulled":
      return `Pulled from ${remote}`;
    case "up_to_date":
      return `Already up to date with ${remote}`;
    case "diverged":
      return (
        `Pull stopped: this branch and ${remote} have both moved ` +
        `(${outcome.ahead} to push, ${outcome.behind} to pull), so it cannot ` +
        "fast-forward. Nothing was changed. Merge or rebase in a terminal."
      );
    case "timeout":
      return "Pull timed out — it may still have completed; check in a terminal.";
    case "failed":
      return `Pull failed: ${outcome.message}`;
  }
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

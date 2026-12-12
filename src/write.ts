import {
  changedPathsArgs,
  commitTreeArgs,
  headArgs,
  verifySignaturesArgs,
  fastForwardArgs,
  fetchArgs,
  mergeTreeArgs,
  signCommitsArgs,
  headAndUpstreamArgs,
  headRefArgs,
  rmCachedArgs,
  rmCachedPathsArgs,
  stageArgs,
  stagePathsArgs,
  statusArgs,
  unstageArgs,
  unstagePathsArgs,
  verifyHeadArgs
} from "./commands";
import { GitResult, isUnbornHeadMessage } from "./runner";
import type { BetterGitSettings } from "./settings";
import { parseStatus } from "./status";
import type { FileChange, GitStatus } from "./status";

export type GitWriteLabel = "Stage" | "Unstage";
export type RunGit = (args: string[]) => Promise<GitResult>;
/** A RunGit that can be told which exit codes are not failures. */
export type RunGitCodes = (
  args: string[],
  okExitCodes?: number[]
) => Promise<GitResult>;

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
 * Push by itself right after a commit made in the pane? Only to an
 * upstream that exists: with none there is nowhere to push, and with the
 * remote branch gone a push would recreate it — fine when the user clicks
 * Push, too surprising to do unasked. (Commits made anywhere else are
 * pushed on the background clock instead: see `autoSyncAction`.)
 *
 * This is the cheap first gate, on what git already knows. It cannot see
 * a branch deleted on the remote but not yet pruned here; the dry run
 * read by `branchesPushWouldCreate` below asks the remote for that, just
 * before the push.
 */
export function shouldAutoPush(
  settings: BetterGitSettings,
  upstream: string | null,
  ab: { ahead: number; behind: number } | null
): boolean {
  return settings.autoPush && upstream !== null && ab !== null;
}

/**
 * The branches a push would CREATE on the remote, from the output of
 * `pushDryRunArgs()`. Each ref line is `<flag>\t<from>:<to>\t<summary>`
 * and `*` is git's flag for a ref that does not exist there yet.
 *
 * This is how the automatic push avoids bringing back a deleted branch.
 * The local tracking ref is no evidence — the pane's fetch does not
 * prune, so after a branch is deleted on the remote (a merged pull
 * request, typically) status goes on reading `+0 -0`. The dry run asks
 * the remote, about the ref the push would really write.
 *
 * Only `refs/heads/` destinations count: a new tag carried along by
 * `push.followTags` is not a branch coming back.
 */
export function branchesPushWouldCreate(porcelain: string): string[] {
  const created: string[] = [];
  for (const line of porcelain.split("\n")) {
    const [flag, refs] = line.split("\t");
    if (flag !== "*" || refs === undefined) continue;
    const to = refs.slice(refs.lastIndexOf(":") + 1);
    const prefix = "refs/heads/";
    if (to.startsWith(prefix)) created.push(to.slice(prefix.length));
  }
  return created;
}

/** The Notice when the automatic push stops rather than create a branch. */
export function autoPushRefusal(created: string[]): string | null {
  if (created.length === 0) return null;
  const names = created.join(", ");
  return (
    `Not pushed: the remote has no branch ${names}, and pushing would ` +
    "create it. If it was deleted there, that would bring it back. " +
    "Click Push if that is what you want."
  );
}

export type AutoSyncAction = "pull" | "merge" | "push" | "diverged" | "none";

/**
 * What the background clock does after a successful fetch. `status` must
 * be read AFTER the fetch: the counts before it are stale.
 *
 * - strictly behind → `pull` (fast-forward), if auto-pull is on;
 * - strictly ahead → `push`, if auto-push is on. Whoever made the commits
 *   — the pane, a terminal, an agent — they are pushed: an automatic push
 *   that only followed the pane's own commits left a vault that agents
 *   commit to permanently ahead, until someone else pushed and the branch
 *   diverged;
 * - both → `merge`, if auto-pull is on: `executeAutoMerge` merges the
 *   upstream when git says that is conflict-free, and the push follows.
 *   In a vault that agents commit to, both sides moving within one fetch
 *   interval is ordinary, and stopping there stalled the sync for good;
 * - both, with only auto-push on → `diverged`: no fast-forward, and the
 *   remote would reject the push. The caller says so once rather than
 *   going quiet, because silence here reads as "auto-sync is broken";
 * - otherwise, and always with no upstream, a gone upstream (pushing would
 *   recreate it), conflicted files, or background fetch off → `none`.
 */
export function autoSyncAction(
  settings: BetterGitSettings,
  status: Pick<GitStatus, "upstream" | "ab" | "conflicted">
): AutoSyncAction {
  if (!settings.backgroundFetch) return "none";
  if (status.upstream === null || status.ab === null) return "none";
  if (status.conflicted.length > 0) return "none";
  const { ahead, behind } = status.ab;
  if (ahead > 0 && behind > 0) {
    if (settings.autoPull) return "merge";
    return settings.autoPush ? "diverged" : "none";
  }
  if (behind > 0) return settings.autoPull ? "pull" : "none";
  if (ahead > 0) return settings.autoPush ? "push" : "none";
  return "none";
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
  return autoSyncAction(settings, status) === "pull";
}

/**
 * The Notice, once per diverged spell, when auto-push is on but auto-pull
 * is not, so nothing may merge.
 */
export function autoSyncDivergedNotice(
  upstream: string,
  ab: { ahead: number; behind: number }
): string {
  return (
    `Auto-push paused: this branch and ${upstream} have both moved ` +
    `(${ab.ahead} to push, ${ab.behind} to pull), so the remote would refuse ` +
    "the push. Turn on Pull automatically to merge them by itself, or merge " +
    "in a terminal; pushing resumes on its own after that."
  );
}

/**
 * The incoming paths that collide with work not yet committed. `local` is
 * every path status reports (staged, unstaged, untracked, conflicted,
 * both sides of a rename). Compared without regard to case — macOS's
 * file system would make `Notes.md` and `notes.md` one file — and a file
 * where the other side has a directory (`x` against `x/y.md`, either way
 * round) collides too. A false positive only means the merge waits.
 *
 * This is a pre-check, not the guard: it keeps a merge that the final
 * fast-forward would refuse from writing (and signing) a commit first.
 * Ignored files are not in `local`; the fast-forward's
 * `--no-overwrite-ignore` refuses those.
 */
export function pathsInTheWay(incoming: string[], local: string[]): string[] {
  const mine = local.map((p) => p.toLowerCase().replace(/\/$/, ""));
  return incoming.filter((path) => {
    const p = path.toLowerCase();
    return mine.some(
      (m) => m === p || p.startsWith(`${m}/`) || m.startsWith(`${p}/`)
    );
  });
}

/** Every path status reports as not committed, for `pathsInTheWay`. */
export function uncommittedPaths(
  status: Pick<GitStatus, "staged" | "unstaged" | "untracked" | "conflicted">
): string[] {
  const out: string[] = [];
  for (const c of [
    ...status.staged,
    ...status.unstaged,
    ...status.untracked,
    ...status.conflicted
  ]) {
    out.push(c.path);
    if (c.origPath !== undefined) out.push(c.origPath);
  }
  return out;
}

export type AutoMergeOutcome =
  | { kind: "merged" }
  /** `paths` may be empty: some conflicts (a directory rename split) name no file. */
  | { kind: "conflict"; paths: string[] }
  | { kind: "in_the_way"; paths: string[] }
  | { kind: "timeout"; during: "commit" | "update" }
  | { kind: "failed"; message: string };

/**
 * Merge the upstream into a DIVERGED branch, without a conflict and
 * without touching anything the user has not committed. The automatic
 * pull's answer to "both sides moved"; a clicked Pull still only
 * fast-forwards.
 *
 * 0. With `merge.verifySignatures` on it stands aside: a real merge would
 *    check the incoming commits' signatures, and `merge-tree` cannot.
 * 1. `merge-tree --write-tree` merges HEAD and the upstream in memory. A
 *    conflict stops here, having changed nothing. It is read from the EXIT
 *    CODE, 1, not from the list of conflicted paths: some conflicts (a
 *    directory rename split) list no path at all, and reading the list
 *    alone would commit and push them.
 * 2. The paths the merge would change are checked against `local`
 *    (`uncommittedPaths`, `pathsInTheWay`): an uncommitted edit, staged
 *    change or untracked file in the way stops it, naming them, before
 *    any commit is written.
 * 3. `commit-tree` writes the merge commit — HEAD and the upstream as its
 *    parents — signed when `commit.gpgSign` says so (plumbing does not
 *    read that setting by itself; a value git cannot read stops it, as it
 *    would stop `git commit`). No ref moves.
 * 4. HEAD is read again and must still be the commit the merge was built
 *    on. The fast-forward below only needs the merge commit to descend
 *    from HEAD, so if a tool had meanwhile moved HEAD BACK (`git reset
 *    HEAD~1`), it would still succeed — and quietly restore the commit
 *    that tool had just dropped. Step 3 can wait minutes on a signing
 *    prompt, which is why this is read here and not trusted from step 1.
 * 5. The branch FAST-FORWARDS onto that commit through `fastForwardArgs`,
 *    the same guarded command a pull runs. That step is what keeps local
 *    work safe: git refuses, changing nothing, if the merge would
 *    overwrite an uncommitted edit, a staged change or an untracked file,
 *    and it leaves every unrelated staged or unstaged change exactly as it
 *    was. A plain `git merge` would refuse outright while anything at all
 *    is staged, which in a vault that tools write to is most of the time.
 *
 * What is left is the instant between steps 4 and 5. A refused attempt
 * leaves only an unreferenced commit object, which git collects in time;
 * the caller keeps a refused attempt from being repeated (and re-signed)
 * on every fetch.
 *
 * Commit hooks (`pre-commit`, `commit-msg`) do not run for the merge
 * commit: `commit-tree` is below them, as a `git merge` without
 * conflicts is below `pre-commit` too. `post-merge` runs, from step 5.
 */
export async function executeAutoMerge(
  run: RunGitCodes,
  runSlow: RunGit,
  upstream: string,
  local: string[]
): Promise<AutoMergeOutcome> {
  const tips = await run(headAndUpstreamArgs());
  if (!tips.ok) return { kind: "failed", message: tips.message };
  const [head, up] = tips.stdout.trim().split("\n");
  if (!head || !up) {
    return { kind: "failed", message: "could not read HEAD and its upstream." };
  }
  const ref = await run(headRefArgs());
  const headRef = ref.ok ? ref.stdout.trim() : "";
  if (!headRef.startsWith("refs/heads/")) {
    return { kind: "failed", message: "HEAD is not on a branch." };
  }

  const verify = await run(verifySignaturesArgs(), [0, 1]);
  if (!verify.ok) return { kind: "failed", message: verify.message };
  if (verify.stdout.trim() === "true") {
    return {
      kind: "failed",
      message:
        "merge.verifySignatures is on, and an automatic merge cannot check signatures. Merge in a terminal."
    };
  }

  const merged = await run(mergeTreeArgs(head, up));
  if (!merged.ok) {
    if (merged.exitCode !== 1) {
      return { kind: "failed", message: merged.message };
    }
    // Exit 1 is a conflict, whatever is listed. Ask again, accepting the
    // exit code, only to name the files.
    const named = await run(mergeTreeArgs(head, up), [0, 1]);
    const listed = named.ok ? named.stdout.split("\0").slice(1) : [];
    return {
      kind: "conflict",
      paths: [...new Set(listed.filter((p) => p.length > 0))]
    };
  }
  const tree = merged.stdout.split("\0")[0];
  if (!/^[0-9a-f]{40,64}$/.test(tree)) {
    return { kind: "failed", message: "git merge-tree gave no tree." };
  }
  const changed = await run(changedPathsArgs(head, tree));
  if (!changed.ok) return { kind: "failed", message: changed.message };
  const inTheWay = pathsInTheWay(
    changed.stdout.split("\0").filter((p) => p.length > 0),
    local
  );
  if (inTheWay.length > 0) return { kind: "in_the_way", paths: inTheWay };

  const signing = await run(signCommitsArgs(), [0, 1]);
  // Exit 1 is "not set". Anything else — a value git cannot read as a
  // boolean — would make `git commit` fail; signing nothing instead would
  // push the one unsigned commit the user's own setup could not make.
  if (!signing.ok) return { kind: "failed", message: signing.message };
  const sign = signing.stdout.trim() === "true";
  const message =
    `Merge remote-tracking branch '${upstream}'\n\n` +
    "Merged automatically by Better Git: both sides had moved, and the merge had no conflicts.";
  const commit = await runSlow(commitTreeArgs(tree, head, up, message, sign));
  if (!commit.ok) {
    return commit.kind === "timeout"
      ? { kind: "timeout", during: "commit" }
      : { kind: "failed", message: commit.message };
  }
  const mergeCommit = commit.stdout.trim();

  const now = await run(headArgs());
  if (!now.ok || now.stdout.trim() !== head) {
    return {
      kind: "failed",
      message: "the branch moved while the merge was being written. It will try again after the next fetch."
    };
  }
  const ff = await runSlow(fastForwardArgs(headRef, mergeCommit));
  if (!ff.ok) {
    return ff.kind === "timeout"
      ? { kind: "timeout", during: "update" }
      : { kind: "failed", message: ff.message };
  }
  const after = await run(headAndUpstreamArgs());
  const tip = after.ok ? after.stdout.trim().split("\n")[0] : "";
  if (tip !== mergeCommit) {
    return {
      kind: "failed",
      message:
        "git finished, but the branch is not at the merge commit. Check the repository in a terminal."
    };
  }
  return { kind: "merged" };
}

function listPaths(paths: string[]): string {
  const shown = paths.slice(0, 3).join(", ");
  return paths.length > 3 ? `${shown} and ${paths.length - 3} more` : shown;
}

export function autoMergeNotice(
  outcome: AutoMergeOutcome,
  upstream: string
): string {
  switch (outcome.kind) {
    case "merged":
      return `Merged ${upstream} automatically`;
    case "conflict":
      return (
        `Auto-pull paused: merging ${upstream} would conflict` +
        (outcome.paths.length > 0
          ? ` in ${listPaths(outcome.paths)}`
          : " (git names no file: typically a directory renamed on one side and added to on the other)") +
        ". Nothing was changed. Merge in a terminal; syncing resumes on its own after that."
      );
    case "in_the_way":
      return (
        `Auto-pull waiting: merging ${upstream} would change ` +
        `${listPaths(outcome.paths)}, which ${outcome.paths.length === 1 ? "has" : "have"} ` +
        "changes not yet committed. Nothing was changed; it tries again after the next fetch."
      );
    case "timeout":
      return outcome.during === "commit"
        ? "Auto-pull: writing the merge commit timed out (a signing step may be waiting). Nothing was changed."
        : "Auto-pull: merge timed out while updating files — it may have stopped partway; check in a terminal.";
    case "failed":
      return `Auto-pull: merge stopped: ${outcome.message}`;
  }
}

/**
 * How long a scheduled push that did not go through waits before trying
 * the SAME commits against the SAME upstream again. Anything that moves
 * HEAD or the upstream makes it due at once. Without this, a push that
 * fails for a reason that will not fix itself (a rejected hook, a branch
 * the dry run will not recreate, credentials that need a touch) would run
 * — sticky Notice, Push button, network round trips — every five minutes.
 */
export const AUTO_PUSH_RETRY_MS = 30 * 60_000;

/**
 * Is a scheduled push due? `key` is HEAD and the upstream (the output of
 * `headAndUpstreamArgs()`); `last` is the previous scheduled attempt, or
 * null when there was none since the branch last needed no push.
 */
export function scheduledPushDue(
  last: { key: string; at: number } | null,
  key: string,
  now: number
): boolean {
  return last === null || last.key !== key || now - last.at >= AUTO_PUSH_RETRY_MS;
}

/**
 * May the background clock run while the window is hidden (minimized,
 * another Space, covered)? A fetch alone only refreshes counts nobody is
 * looking at, so not then. With auto-pull or auto-push on, the sync IS
 * the point, and an Obsidian left in the background is exactly when
 * other tools commit to the vault.
 */
export function syncWhileHidden(settings: BetterGitSettings): boolean {
  return settings.backgroundFetch && (settings.autoPull || settings.autoPush);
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

/**
 * `during` says which half a failure belongs to. A pull that failed in
 * its `fetch` never reached the remote, so the counts on screen are
 * stale; one that failed in its `merge` did, and they are current.
 */
export type PullOutcome =
  | { kind: "pulled" }
  | { kind: "up_to_date" }
  | { kind: "diverged"; ahead: number; behind: number }
  | { kind: "timeout"; during: "fetch" | "merge" }
  | { kind: "failed"; during: "fetch" | "merge"; message: string };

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
 *
 * `runSlow` carries the merge. It crosses no network, but it writes the
 * working tree and runs hooks and filters, and a git killed in the
 * middle of that leaves files half-updated with HEAD unmoved — a state
 * every later pull refuses. It gets the long budget for that reason.
 *
 * And "pulled" is not taken on git's exit code alone: afterwards HEAD
 * must BE the upstream commit. Anything else that exits 0 — a merge
 * commit, a squash — is reported as a failure, not as a pull.
 */
export async function executeFastForward(
  run: RunGit,
  runSlow: RunGit
): Promise<PullOutcome> {
  const status = await run(statusArgs());
  const parsed = status.ok ? parseStatus(status.stdout) : null;
  const ab = parsed !== null && parsed.ok ? parsed.status.ab : null;
  if (ab !== null) {
    if (ab.behind === 0) return { kind: "up_to_date" };
    if (ab.ahead > 0) {
      return { kind: "diverged", ahead: ab.ahead, behind: ab.behind };
    }
  }
  const head = await run(headRefArgs());
  const headRef = head.ok ? head.stdout.trim() : "";
  const res = await runSlow(
    fastForwardArgs(headRef.length > 0 ? headRef : null)
  );
  if (!res.ok) {
    return res.kind === "timeout"
      ? { kind: "timeout", during: "merge" }
      : { kind: "failed", during: "merge", message: res.message };
  }
  const tips = await run(headAndUpstreamArgs());
  const [tip, upstreamTip] = tips.ok ? tips.stdout.trim().split("\n") : [];
  if (!tip || tip !== upstreamTip) {
    return {
      kind: "failed",
      during: "merge",
      message:
        "git finished, but the branch is not at its upstream. Check the repository in a terminal."
    };
  }
  return { kind: "pulled" };
}

/**
 * The clicked Pull: fetch, then fast-forward. A fetch that fails is
 * reported as that failure and nothing else is attempted — the counts in
 * hand are stale, so calling the branch "diverged" or "up to date" on
 * them would be a guess. `runSlow` carries both the fetch and the merge.
 */
export async function executePull(
  run: RunGit,
  runSlow: RunGit
): Promise<PullOutcome> {
  const fetched = await runSlow(fetchArgs());
  if (!fetched.ok) {
    return fetched.kind === "timeout"
      ? { kind: "timeout", during: "fetch" }
      : { kind: "failed", during: "fetch", message: fetched.message };
  }
  return executeFastForward(run, runSlow);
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
      return outcome.during === "fetch"
        ? "Pull timed out while fetching. Nothing was changed."
        : "Pull timed out while updating files — it may have stopped partway; check in a terminal.";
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

/**
 * Pure argv builders for every git invocation the plugin makes — one choke
 * point, so tests can assert the exact command lines and the view never
 * assembles arguments ad hoc. Paths always follow a `--` separator so a
 * filename that looks like an option (`-rf`, `--cached`) can never be
 * parsed as one, and the runner's `GIT_LITERAL_PATHSPECS=1` keeps `[`/`*`/
 * `?` in filenames from globbing onto other files. Nothing here touches
 * Node; the runner supplies execution.
 */

export function statusArgs(): string[] {
  // -uall expands untracked directories into per-file rows; without it a
  // brand-new folder is one `dir/` entry whose synthesized diff fails and
  // whose stage control operates on the whole directory.
  return [
    "status",
    "--porcelain=v2",
    "--branch",
    "--untracked-files=all",
    "-z"
  ];
}

/**
 * A staged rename must name BOTH sides, like unstageArgs: with the
 * pathspec limited to the destination alone, git cannot pair the rename
 * (the source's deletion is filtered out) and renders the whole file as a
 * new-file add instead of the actual edits (verified live).
 */
export function stagedDiffArgs(path: string, origPath?: string): string[] {
  const args = ["diff", "--cached", "--no-color", "--", path];
  if (origPath !== undefined) args.push(origPath);
  return args;
}

export function unstagedDiffArgs(path: string): string[] {
  return ["diff", "--no-color", "--", path];
}

/**
 * Untracked files have no index entry to diff against, so their "diff" is
 * synthesized by comparing the null device to the file — exit code 1 is
 * git's normal "inputs differ" answer for `--no-index`, not a failure.
 * The null device is a parameter because it is platform-dependent
 * (`/dev/null` vs `NUL`) and this module stays Node-free.
 */
export function untrackedDiffArgs(
  path: string,
  nullDevice = "/dev/null"
): string[] {
  return ["diff", "--no-color", "--no-index", "--", nullDevice, path];
}

export function stageArgs(path: string): string[] {
  return ["add", "--", path];
}

/**
 * Stage a whole set of paths in one invocation (the Review flow's
 * deterministic session-note/attachment sweep). Same discipline as
 * stageArgs: `--` before every pathspec, literal matching via the
 * runner's GIT_LITERAL_PATHSPECS.
 */
export function stagePathsArgs(paths: string[]): string[] {
  return ["add", "--", ...paths];
}

/**
 * Line counts of the working tree against HEAD for a path set (the
 * Review label's `+N −M`). `-z` for parseable paths, `--no-renames` so
 * every record is the single-path `A\tD\tpath` shape (a rename would
 * emit two NUL-separated paths and complicate the parser for no gain —
 * as delete+add the counts are equivalent). Untracked files never
 * appear here; they get the `--no-index` variant below.
 */
export function numstatHeadArgs(paths: string[]): string[] {
  return ["diff", "HEAD", "--numstat", "--no-renames", "-z", "--", ...paths];
}

/**
 * Numstat for one untracked file, synthesized against the null device —
 * same `--no-index` idiom as untrackedDiffArgs (exit 1 = "inputs
 * differ" = the expected answer). The null device is a parameter for
 * the same platform reason.
 */
export function untrackedNumstatArgs(
  path: string,
  nullDevice = "/dev/null"
): string[] {
  return [
    "diff",
    "--numstat",
    "--no-index",
    "-z",
    "--",
    nullDevice,
    path
  ];
}

/**
 * Which of these paths are untracked (`--others`), so the numstat split
 * above knows which variant each path needs. `--exclude-standard`
 * honors .gitignore — an ignored path is not reviewable dirt.
 */
export function untrackedListArgs(paths: string[]): string[] {
  return ["ls-files", "--others", "--exclude-standard", "-z", "--", ...paths];
}

/**
 * Unstaging a staged rename must name BOTH sides: restoring only the new
 * path unstages the add but leaves the old path's staged deletion behind,
 * a confusing half-state.
 */
export function unstageArgs(path: string, origPath?: string): string[] {
  const args = ["restore", "--staged", "--", path];
  if (origPath !== undefined) args.push(origPath);
  return args;
}

/**
 * Unstage a whole path set in one `git restore --staged` — the
 * folder-header unstage. Same rename discipline as unstageArgs: a staged
 * rename must name BOTH sides, so callers build the set with
 * subtreePathSets (the per-render derivation the hierarchical tree paints
 * from; zoneFolderPaths is its per-folder equivalent and the tests'
 * oracle), which emits the origPath alongside the new path.
 */
export function unstagePathsArgs(paths: string[]): string[] {
  return ["restore", "--staged", "--", ...paths];
}

/**
 * Fallback unstage for a repo with no commits yet: `restore --staged`
 * needs HEAD to restore FROM and fails on an unborn branch; removing the
 * index entry is the equivalent there (everything staged is an add).
 * `-r` only permits recursion; it is inert for a plain file.
 */
export function rmCachedArgs(path: string): string[] {
  return ["rm", "--cached", "-r", "--", path];
}

/**
 * Path-set variant of rmCachedArgs for the folder-header unstage's
 * unborn-branch fallback. The same HEAD-less contract applies: everything
 * staged is an add, so removing the index entries is the equivalent
 * restore.
 */
export function rmCachedPathsArgs(paths: string[]): string[] {
  return ["rm", "--cached", "-r", "--", ...paths];
}

/**
 * Discard a tracked row's working-tree change: restore the file from the
 * INDEX (the row's "reset" action). Source is deliberately the index, not
 * HEAD — resetting must never touch what is staged (unstage has its own
 * control), so a file with staged edits restores to those, and a
 * staged-only row's reset is a no-op. Untracked rows never reach this
 * (resetKind routes them to the trash — vault or system, per the view's
 * dispatch), and STAGED DELETIONS never reach it either: their pathspec
 * matches nothing in the index and the command would error, so they take
 * restoreStagedDeletionArgs below instead. This builder did not change
 * when that staged-deletion path was added, and deliberately so:
 * index-never still holds everywhere it is used, which is what keeps a
 * staged-only modification's reset a no-op rather than a surprise
 * unstage.
 *
 * When the file is MISSING from the working tree (an unstaged deletion,
 * or `AD`), this command recreates it and any parent folder with force,
 * unlinking whatever untracked file or folder is in the way. Like
 * restoreStagedDeletionArgs it checks nothing itself; `view.ts` runs the
 * collision guard first in that case (`runReset`).
 */
export function resetArgs(path: string): string[] {
  return ["checkout", "--", path];
}

/**
 * Restore a STAGED DELETION — the one row kind whose reset cannot go
 * through resetArgs. The file is dropped from the index and NORMALLY
 * absent from the working tree too, so there is nothing for `checkout --`
 * to match; only HEAD still holds it. ("Normally" is load-bearing: the
 * path can be occupied again — recreated, or an occupied ancestor — which
 * is the collision `view.ts` guards at execution time and REFUSES. This
 * function builds argv and checks nothing; it must never be called
 * without that guard.)
 * `--source=HEAD --staged --worktree` puts it back in both places in ONE
 * command, leaving `git status` empty (measured against git 2.54.0,
 * 2026-09-16) — the same vanishing row today's Reset already produces on
 * an UNSTAGED deletion.
 *
 * THE USER-FACING MEANING OF RESET DOES NOT CHANGE HERE. Reset has
 * always meant "restore this file to its committed state", and on a
 * deleted row that has always meant "undelete" — an unstaged deletion's
 * Reset already does exactly this. What narrows is only the
 * IMPLEMENTATION rule: reset never touches the index EXCEPT on a staged
 * deletion, where the file cannot be restored any other way. Do not read
 * this as reset acquiring a second vocabulary; it acquired one extra
 * mechanism for one row kind.
 *
 * `--` before the pathspec, like every other builder here, so a filename
 * that looks like an option cannot be parsed as one.
 *
 * On an UNBORN branch this fails with `fatal: could not resolve 'HEAD'`
 * — the exact text isUnbornHeadMessage() matches. Unreachable in
 * practice: a staged deletion needs a commit to have deleted from. Noted
 * so nobody rediscovers it as a bug and wires a fallback it never needs.
 */
export function restoreStagedDeletionArgs(path: string): string[] {
  return ["restore", "--source=HEAD", "--staged", "--worktree", "--", path];
}

/**
 * Probe whether HEAD resolves. Exit 0 = born branch; nonzero = unborn.
 * The unstage fallback runs only when this CONFIRMS unborn-ness — the
 * error-message match alone must never reroute an unstage into `rm
 * --cached`, which on a born branch stages a deletion.
 */
export function verifyHeadArgs(): string[] {
  return ["rev-parse", "--verify", "--quiet", "HEAD"];
}

/**
 * One probe, two answers (in argument order, one per line): the worktree
 * root, and the ABSOLUTE git dir. The latter is what the fs watcher must
 * watch — when `.git` is a pointer file (linked worktrees, submodules),
 * index/HEAD live under the main repo's `.git/worktrees/<name>/` and
 * watching the pointer file would observe nothing.
 */
export function repoInfoArgs(): string[] {
  return ["rev-parse", "--show-toplevel", "--absolute-git-dir"];
}

/**
 * Commit the index with the given message. The message rides as a single
 * argv element after `-m` — execFile passes it verbatim (newlines, quotes,
 * leading dashes are inert data, not options), so no escaping happens here
 * and none is needed. No `-a`, no `--allow-empty`: the view only enables
 * commit with ≥1 staged file and a non-empty message.
 */
export function commitArgs(message: string): string[] {
  return ["commit", "-m", message];
}

/**
 * Bare `git push` — the current branch to its configured upstream, exactly
 * what the user's own `git push` would do. Deliberately no remote, no
 * refspec, no `--set-upstream`, no `--force`: those are the remote-
 * management surface the plugin deliberately leaves out, and the view
 * disables Push when no upstream exists rather than creating one.
 */
export function pushArgs(): string[] {
  return ["push"];
}

/**
 * Bare `git fetch` — the current branch's upstream remote, exactly what
 * the user's own `git fetch` would do. It moves remote-tracking refs and
 * nothing else: no file in the working tree, no local branch. No
 * `--prune`, no `--all`, no remote name, for the same reason Push names
 * none.
 */
export function fetchArgs(): string[] {
  return ["fetch"];
}

/**
 * An environment variable the runner always sets to the empty string, so
 * a command can hand git an empty config value through `--config-env`.
 */
export const EMPTY_VALUE_ENV = "BETTER_GIT_EMPTY";

/** The full ref HEAD points at (`refs/heads/main`); fails when detached. */
export function headRefArgs(): string[] {
  return ["symbolic-ref", "--quiet", "HEAD"];
}

/**
 * What a bare `git push` WOULD do, without doing it, in the porcelain
 * format: one tab-separated line per ref, led by a flag character. The
 * automatic push reads it for the `*` flag — a ref the push would create.
 * Asking the push itself, rather than looking up the upstream, covers
 * every way a push can be pointed somewhere else (`push.default`,
 * `remote.pushDefault`, a `pushurl`) in one round trip.
 */
export function pushDryRunArgs(): string[] {
  return ["push", "--dry-run", "--porcelain"];
}

/** HEAD and the upstream, one sha per line. */
export function headAndUpstreamArgs(): string[] {
  return ["rev-parse", "HEAD", "@{upstream}"];
}

/**
 * The second half of the pane's pull: after a fetch, move the branch to
 * its upstream, FAST-FORWARD ONLY. A fast-forward moves the branch to
 * commits that already contain everything local, so it cannot produce a
 * merge conflict; when the branch has diverged git refuses and changes
 * nothing.
 *
 * It is `fetch` + `merge`, not `git pull`, for one flag `pull` does not
 * accept:
 *
 * - `--no-overwrite-ignore` — by default a fast-forward silently
 *   REPLACES an untracked file that is ignored when an incoming commit
 *   adds one at that path. Nothing holds the old bytes. With the flag git
 *   refuses, as it already does for an untracked file that is not
 *   ignored.
 * - `--no-autostash` — with `merge.autoStash=true` git would stash
 *   uncommitted edits, fast-forward, and re-apply the stash, and that
 *   re-apply CAN conflict. Without it git refuses up front when an
 *   incoming commit touches a file with uncommitted edits.
 *
 * - `--no-squash` — a `--squash` in the branch's merge options would
 *   change the index and the files and leave HEAD where it was.
 *
 * `merge` cannot rebase whatever `pull.rebase` says, which is the other
 * thing using it buys.
 *
 * TWO CONFIG OVERRIDES RIDE IN FRONT, because `--ff-only` alone is not
 * the last word: a merge STRATEGY that cannot fast-forward (`ours`) makes
 * git drop `--ff-only` and write a real merge commit, exit 0. A strategy
 * can arrive from `pull.twohead` or from `branch.<name>.mergeoptions`,
 * and one given on the command line only adds to the list. So both
 * sources are overridden for this one command: the default strategy is
 * named outright, and the branch's merge options are emptied.
 *
 * The branch override is `--config-env`, not `-c`, because a branch name
 * may contain `=`: `-c branch.a=b.mergeoptions=` is split at the FIRST
 * `=` and sets a key that does not exist (measured on git 2.56), while
 * `--config-env` splits at the last. Its value comes from
 * `EMPTY_VALUE_ENV`, which the runner sets to the empty string.
 *
 * `headRef` is HEAD's full ref (`refs/heads/main`), or null when
 * detached — no branch, so no branch options to empty.
 *
 * `target` is what to fast-forward to: the upstream for a pull, or the
 * merge commit `executeAutoMerge` has just written on top of HEAD.
 */
export function fastForwardArgs(
  headRef: string | null,
  target: string = "@{upstream}"
): string[] {
  const config = ["-c", "pull.twohead=ort"];
  const prefix = "refs/heads/";
  if (headRef !== null && headRef.startsWith(prefix)) {
    config.push(
      `--config-env=branch.${headRef.slice(prefix.length)}.mergeoptions=${EMPTY_VALUE_ENV}`
    );
  }
  return [
    ...config,
    "merge",
    "--ff-only",
    "--no-autostash",
    "--no-overwrite-ignore",
    "--no-squash",
    target
  ];
}

/**
 * Merge two commits IN MEMORY: git writes the merged tree to the object
 * store and touches no file, no index entry and no ref. Exit 0 is a clean
 * merge, exit 1 a conflicted one. With `-z --name-only --no-messages` the
 * output is the tree id, then each conflicted path, NUL-terminated.
 */
export function mergeTreeArgs(head: string, upstream: string): string[] {
  return [
    "merge-tree",
    "--write-tree",
    "-z",
    "--name-only",
    "--no-messages",
    head,
    upstream
  ];
}

/** The paths that differ between two trees or commits, NUL-separated. */
export function changedPathsArgs(from: string, to: string): string[] {
  return ["diff", "--name-only", "-z", "--no-renames", from, to];
}

/** HEAD's commit id, nothing else. */
export function headArgs(): string[] {
  return ["rev-parse", "--verify", "HEAD"];
}

/**
 * Whether merges here must check the incoming commits' signatures. A real
 * `git merge` would; the automatic merge cannot (`merge-tree` checks
 * nothing), so with this on it stands aside. Exit 1 means "not set".
 */
export function verifySignaturesArgs(): string[] {
  return ["config", "--type=bool", "--get", "merge.verifySignatures"];
}

/**
 * Whether this repository signs its commits. `commit-tree` is plumbing and
 * does NOT read `commit.gpgSign` the way `git commit` does, so the caller
 * asks and passes `-S` itself. Exit 1 means "not set".
 */
export function signCommitsArgs(): string[] {
  return ["config", "--type=bool", "--get", "commit.gpgSign"];
}

/**
 * Write a two-parent merge commit for `tree`, signed when `sign`. Like
 * any commit-tree, it moves no ref; the caller fast-forwards onto it.
 */
export function commitTreeArgs(
  tree: string,
  head: string,
  upstream: string,
  message: string,
  sign: boolean
): string[] {
  return [
    "commit-tree",
    ...(sign ? ["-S"] : []),
    tree,
    "-p",
    head,
    "-p",
    upstream,
    "-m",
    message
  ];
}

/**
 * Full message (subject + body, %B verbatim) of one commit for the
 * History detail pane. `-s` suppresses the diff; the message loads per
 * selection, never in the list page.
 */
export function showMessageArgs(sha: string): string[] {
  return ["show", "-s", "--format=%B", sha];
}

/**
 * The files one commit changed, as NUL-separated `--name-status` records
 * (status letter, then one path — two for renames/copies). `--format=`
 * (empty) suppresses the commit header so the output is pure records.
 * `--diff-merges=first-parent` (git ≥ 2.31, 2021) makes a merge commit
 * show its diff against the first parent — without it `git show` emits
 * NO files for merges, and a history full of branch merges (this repo's)
 * would click through to empty commits. Inert for non-merges.
 */
export function showNameStatusArgs(sha: string): string[] {
  return [
    "show",
    "--name-status",
    "-z",
    "--format=",
    "--diff-merges=first-parent",
    sha
  ];
}

/**
 * One file's diff within one commit, for the History diff pane. Renames
 * name BOTH sides, same rule as stagedDiffArgs/unstageArgs: with only
 * the destination in the pathspec git cannot pair the rename and renders
 * the file as a whole-file add instead of the actual edits.
 * `--diff-merges=first-parent` matches the file list's view of a merge.
 */
export function showFileDiffArgs(
  sha: string,
  path: string,
  origPath?: string
): string[] {
  const args = [
    "show",
    "--no-color",
    "--format=",
    "--diff-merges=first-parent",
    sha,
    "--",
    path
  ];
  if (origPath !== undefined) args.push(origPath);
  return args;
}

/**
 * The commits on HEAD not yet on the configured upstream — the unpushed
 * set the History list badges. Bounded by the ahead count, so the output
 * stays tiny. Callers only run this when an upstream exists; on a gone
 * upstream git errors and the caller degrades to no badges.
 */
export function unpushedArgs(): string[] {
  return ["rev-list", "HEAD", "^@{upstream}"];
}

/**
 * Does a file exist in the WORKING TREE at a path git does not have in
 * the index? The targeted probe behind the staged-deletion collision
 * guard.
 *
 * **`--exclude-standard` IS DELIBERATELY ABSENT, and that is the whole
 * point of this builder.** Everywhere else in this file — see
 * `untrackedListArgs` above — the flag is right, because there "untracked"
 * means "reviewable dirt" and an ignored file is not dirt. Here it would
 * be a data-loss bug: the question is not *should the pane show this
 * file*, it is *would the restore overwrite something*, and
 * `git restore --source=HEAD --staged --worktree` overwrites an IGNORED
 * file exactly as happily as a listed one. Adding the flag back
 * re-opens the data loss this builder exists to close.
 *
 * WHY A PROBE RATHER THAN A WIDER `git status`. The obvious fix was
 * `--ignored` on `statusArgs()`, reading the `!` rows the parser already
 * skips. It cannot work, measured against git 2.54.0 (2026-09-17):
 * `--ignored=traditional` recurses into ignored directories and emits a
 * row per file (`node_modules/**`, `build/**` — thousands), while
 * `--ignored=matching` COLLAPSES a wholly-ignored directory to a single
 * `! build/` record naming no files at all. So for a staged deletion at
 * `build/tracked.md`, status reports `! build/` whether the recreated
 * file is `build/tracked.md` or an unrelated `build/other.md` — the two
 * cases are INDISTINGUISHABLE, and a prefix rule refuses safe restores
 * while a path rule misses destructive ones. git's ignore reporting is
 * not path-addressable; `ls-files` is.
 *
 * Exit code is 0 whether or not anything matched — absence is an empty
 * stdout, not a failure — so the caller reads the output, never the
 * status. `--` and the runner's `GIT_LITERAL_PATHSPECS=1` apply as
 * everywhere else here.
 *
 * `-z` because the answer is a path and paths may contain newlines.
 *
 * **IT TAKES A PATH LIST, AND THE CALLER PASSES EVERY ANCESTOR.**
 * `git restore --worktree` creates each missing ancestor directory with
 * force and UNLINKS whatever is in the way, so a file or symlink at
 * `notes` is destroyed by a restore of `notes/a.md`. Probing only
 * `notes/a.md` returns empty in that state — the untracked entry is
 * `notes`, and a pathspec of `notes/a.md` cannot match it — so the
 * verdict read `clear` and the restore ran. Callers pass
 * `restoreTouchedPaths(path)` (`menu.ts`): every path the command may
 * write. It lives there rather than here because this module is the
 * dependency-free argv leaf and the invariant belongs beside the
 * predicates that read its answer.
 *
 * It also serves the BATCHED refresh probe, where the list is the
 * DEDUPLICATED union of every staged-deletion row's touched paths —
 * `ls-files` accepts any number of pathspecs, so one spawn per
 * `chunkPathspecs` chunk replaced the per-row loop that made a
 * 300-deletion refresh block for ~6.6 s. One chunk is the realistic case
 * and not a guarantee: a list above the argv budget is split, and each
 * chunk is its own call. The per-path semantics are identical either way:
 * see `collidesWithProbe` and `probeVerdictFromSet`, which key every rule
 * on the row's own path and its own ancestors, so one row's entries
 * cannot be misattributed to another's.
 */
export function worktreeCollisionProbeArgs(paths: readonly string[]): string[] {
  return ["ls-files", "--others", "-z", "--", ...paths];
}


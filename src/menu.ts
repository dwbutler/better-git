import type { CommitFile } from "./log";
import type { FileChange, GitStatus } from "./status";
import { resetKind } from "./write";

/**
 * Pure descriptors for the row context menu. The view turns these into
 * Obsidian `Menu` items; keeping the which-item-for-which-row decision
 * here — with no Obsidian import — is what makes the per-kind table
 * testable without mocking the shell.
 */
export interface RowMenuItem {
  action: "open" | "reset" | "remove";
  title: string;
  icon: string;
}

const OPEN: RowMenuItem = {
  action: "open",
  title: "Open note",
  icon: "file-text"
};
const RESET: RowMenuItem = {
  action: "reset",
  title: "Reset changes",
  icon: "rotate-ccw"
};
const REMOVE: RowMenuItem = {
  action: "remove",
  title: "Remove file",
  icon: "trash-2"
};

/**
 * The items a row offers. Availability no longer consults the vault: a
 * row `git status` reports is actionable, full stop. The old rule dropped
 * open, remove, and reset-when-untracked whenever the path did not map
 * into the vault — a degradation floor for out-of-vault rows — which
 * silently disarmed the pane for `.obsidian/**` the moment
 * `show-hidden-files` was disabled, even though those paths are ordinary
 * repo dirt.
 *
 * `vaultRelativePath()` still decides something, just not this: it is
 * now the MECHANISM switch inside the view (Obsidian APIs when the file
 * is indexed, Electron `shell` when it is not), and the
 * mechanism choice is invisible here because it does not change which
 * items exist. Hence no boolean parameter: there is nothing left for a
 * caller to say. This plugin is `isDesktopOnly`, so Electron is always
 * present and there is no mobile branch that could make an item
 * unavailable.
 *
 * The kind/area rules are UNCHANGED — they were never about the vault:
 * - conflicted: open only. Mid-merge is the worst moment for a one-click
 *   discard; resolving the conflict is the only safe path through.
 * - deleted, unstaged: reset only — nothing to open, nothing left to
 *   remove. `checkout --` restores the file from the index.
 * - deleted, either area: NOTHING when something untracked sits where
 *   the restore must write (`resetCollides`). The same collision takes
 *   Reset off a staged row whose working file was deleted (`AD`).
 * - deleted, staged: reset only, for the same reason and with the same
 *   meaning — nothing to open, nothing left to remove, and Reset
 *   undeletes. This row USED to offer nothing, because
 *   `checkout -- <path>` matches no pathspec once the index has dropped
 *   the file and restoring it requires touching the index. That
 *   reasoning was right about the mechanism and wrong about the menu:
 *   the working path was Unstage → Reset, and nothing in the UI said
 *   so, so an empty menu read as a defect. The view now runs
 *   `restoreStagedDeletionArgs` for this one cell — the narrowed rule is
 *   "reset never touches the index EXCEPT here" and lives on that
 *   builder. Reset's USER-FACING meaning is untouched: it already meant
 *   "restore this file to its committed state" on every row, and on both
 *   deleted rows that already meant undelete.
 */
export function rowMenuItems(
  change: FileChange,
  status: GitStatus | null = null,
  recreatedPaths: ReadonlySet<string> | null = null
): RowMenuItem[] {
  if (change.kind === "conflicted") return [OPEN];
  if (change.kind === "deleted") {
    // A COLLIDED deletion, staged or unstaged, offers nothing. Its only
    // item would be a Reset that overwrites whatever now sits at the path
    // or at a parent folder, unrecoverably — so the item is withheld
    // rather than offered behind a modal that would have to talk the user
    // out of the thing it just offered.
    //
    // `recreatedPaths` is the SECOND source the collision is read from:
    // an ignored recreation emits no `?` row at all, so `status` alone
    // cannot see it. Null means the view has no probe answer for this row
    // yet, which leaves the `status` source in charge — the guard never
    // loosens below what that source alone catches.
    //
    // This is the `showRowMenu` empty-list branch's live caller; the
    // branch was kept as a contract and is load-bearing here.
    if (resetCollides(change, status, recreatedPaths)) return [];
    return [RESET];
  }
  // A staged row whose working file was deleted (`AD`) resets through the
  // same `checkout --` as the deleted row beside it, so it loses Reset on
  // the same collision. Open and Remove are unaffected.
  if (resetCollides(change, status, recreatedPaths)) return [OPEN, REMOVE];
  return [OPEN, RESET, REMOVE];
}

/**
 * The one row kind whose Reset restores through HEAD rather than the
 * index. Named once, here, and consulted by BOTH the confirm copy below
 * and the view's dispatch, so the modal's wording and the command that
 * runs cannot disagree about which case this is — and so neither grows a
 * boolean parameter to carry a fact the `change` already states.
 *
 * It is also the one row kind with no file OF ITS OWN on disk, which is
 * why the view must keep it out of the vault/Electron trash dispatch
 * entirely. Something may still be sitting at that path — that is the
 * collision, and the answer to it is to refuse, not to trash it.
 */
export function isStagedDeletion(change: FileChange): boolean {
  return change.kind === "deleted" && change.area === "staged";
}

/**
 * Is something untracked in the way of a Reset that brings a missing
 * file back — at the path itself, or at a parent folder the restore has
 * to create? (`resetRecreatesFile` says which Resets do that.)
 *
 * The staged deletion is where this was first found, and its restore
 * (`restoreStagedDeletionArgs`) is the worked example below. `git rm
 * a.txt` then writing a new `a.txt` is an ordinary sequence — delete a
 * file, then start it again — and git reports it as TWO rows for one
 * path:
 *
 *     D  a.txt      <- 1 D. ... a.txt   -> status.staged
 *     ?? a.txt      <- ? a.txt          -> status.untracked
 *
 * `git restore --source=HEAD --staged --worktree -- a.txt` then
 * overwrites the untracked file with HEAD's content. The new content was
 * never committed, never staged, and goes to NO trash — vault or system
 * — so it is simply gone (measured against git 2.54.0, 2026-09-17).
 * That breaks the pane's standing rule that a destructive action stays
 * recoverable, and it would do so while the modal said "Nothing is
 * discarded."
 *
 * So the collision is detected and the action REFUSED rather than
 * performed on a copy. Refusing needs no new place to put the file, no
 * backup-naming policy, and no new failure mode; every preserving design
 * invents at least one of those, for a case the user can resolve in one
 * step themselves (move the new file aside, then Reset). The pane never
 * silently destroys; it explains and stops.
 *
 * TWO SOURCES, OR-ed, AND BOTH ARE NECESSARY.
 *
 * 1. **`status.untracked`** — the `?` row, free with the status the pane
 *    already reads. It covers the plain case above and nothing else.
 *
 * 2. **`recreatedPaths`** — the answer to a TARGETED
 *    `worktreeCollisionProbeArgs()` (`git ls-files --others`, no
 *    `--exclude-standard`), supplied by the view.
 *
 * Source 1 alone was the first version of this guard, and it is **blind
 * whenever the recreated path is `.gitignore`d**. git emits the `1 D.`
 * staged-deletion row and **no `?` row at all** for an ignored path, so
 * the guard saw nothing, the menu offered Reset, and the file was
 * overwritten (measured against git 2.54.0, 2026-09-17):
 *
 *     .gitignore:  .obsidian/*        # after the negation is dropped
 *     git rm --cached .obsidian/app.json
 *     echo PRECIOUS > .obsidian/app.json
 *     => 1 D. ... .obsidian/app.json  # and NO `?` row
 *
 * That is reachable on an ordinary vault repository's `.gitignore`
 * shape (`.obsidian/*` plus negated exceptions), which is what makes it
 * a real hazard rather than a curiosity.
 *
 * Source 1 is nevertheless kept rather than replaced. It needs no git
 * call, so the plain case stays correct even when the probe has not run
 * yet or was never wired — the guard degrades toward REFUSING, never
 * toward restoring. (A probe that FAILED is handled at its source:
 * `probeDeletions` puts that path into `recreatedPaths` rather
 * than dropping it, so "we could not tell" arrives here as a
 * collision rather than as silence.)
 *
 * NEITHER SOURCE IS THE GUARD. Both are cached, both are read before the
 * write is enqueued, and a file recreated after the last refresh is
 * invisible to both. The check that AUTHORISES the destructive command
 * runs live inside the queued write — `refuseUnlessClear` in view.ts,
 * called by both `runRestoreStagedDeletion` and `runReset`. This
 * predicate shapes the menu; that one decides.
 *
 * `recreatedPaths` is a plain set of paths and not a `GitStatus`,
 * because what the probe learns is exactly "these paths have a file in
 * the working tree" — the narrowest fact that decides this, and one the
 * status model provably cannot carry (see the builder's comment on why
 * `--ignored` is not path-addressable).
 *
 * BOTH SOURCES APPLY THE ANCESTOR RULE. The comparison here used to be
 * `u.path === change.path`, which returned false for an untracked row at
 * `notes` against a staged deletion at `notes/a.md` — while the pane was
 * DISPLAYING that `? notes` row, and while the restore was about to
 * unlink it. See `restoreTouchedPaths` for why the command writes more
 * than its argument.
 *
 * EVERY RESET THAT RECREATES A MISSING FILE, ONE RULE
 * (`resetRecreatesFile`). The `checkout -- notes/a.md` that resets an
 * unstaged deletion has the IDENTICAL clobber, measured against git
 * 2.54.0 and 2.56.1: `checkout` creates missing ancestors with force
 * exactly as `restore --worktree` does, so an untracked file at `notes`
 * is unlinked, and a folder sitting where `notes/a.md` goes is removed
 * with everything in it — unrecoverably, with no trash either way. It
 * once returned false here and ran unguarded (issue #1). So does the
 * Reset of a STAGED row (`A`, `M`, `R`) whose working file has since
 * been deleted (`AD notes/a.md`): it runs the same `checkout --` and
 * brings the file back the same way. All of these write the same set
 * of paths (`restoreTouchedPaths`), so one predicate and one
 * execution-time check cover them.
 *
 * Every other row is false: its own file is at the path, so its
 * ancestors are folders already, and replacing that file is exactly
 * what its Reset is for (the "Discard changes?" modal says so).
 */
export function resetCollides(
  change: FileChange,
  status: GitStatus | null,
  recreatedPaths: ReadonlySet<string> | null = null
): boolean {
  if (!resetRecreatesFile(change, status)) return false;
  if (recreatedPaths !== null && recreatedPaths.has(change.path)) return true;
  if (status === null) return false;
  // EVERY PATH THE RESTORE WRITES, not only the leaf. An untracked row at
  // a PARENT component is a collision: git creates the missing ancestors
  // with force and unlinks whatever is in the way. An earlier shape of
  // this line compared only `u.path === change.path`, so with `? notes`
  // displayed in the pane and a staged deletion at `notes/a.md` it
  // returned false — the pane offering a Reset for the very row it was
  // about to destroy.
  const touched = restoreTouchedPaths(change.path);
  return status.untracked.some((u) => touched.includes(u.path));
}

/**
 * Does this row's Reset bring back a file that is MISSING from the
 * working tree? That is the case in which the restore writes paths the
 * row does not own — the leaf, and any ancestor folder it has to create
 * — and so the case the collision guard exists for.
 *
 * - A deleted row, staged or unstaged: always.
 * - Any other tracked row whose path ALSO carries an unstaged deletion
 *   (`AD`, `MD`, `RD`): its Reset is `checkout --` from the index, which
 *   recreates the deleted file just as the deleted row's own Reset would.
 * - Untracked and conflicted rows: never. Untracked resets go to the
 *   trash and conflicted rows offer no Reset.
 *
 * With no status the second case cannot be seen and reads false; the
 * deleted row itself is still guarded, which is the one that shows the
 * deletion.
 */
export function resetRecreatesFile(
  change: FileChange,
  status: GitStatus | null
): boolean {
  if (change.kind === "deleted") return true;
  if (change.kind === "untracked" || change.kind === "conflicted") return false;
  if (status === null) return false;
  return status.unstaged.some(
    (u) => u.kind === "deleted" && u.path === change.path
  );
}

/**
 * EVERY PATH `git restore --worktree` MAY WRITE, root-most first: each
 * ancestor directory component, then the leaf.
 *
 * THE INVARIANT THE WHOLE GUARD IS NOW STATED OVER. Earlier versions each
 * patched one *shape* of collision at the leaf path, and a fifth shape
 * turned up on a new axis: the command does not only write the leaf.
 * `checkout_paths()` runs the entry write with `state->force = 1`, and
 * `create_directories()` in git's `entry.c` does `mkdir(ancestor)` → on
 * `EEXIST` → **`unlink()` whatever is there** → retry the mkdir. So an
 * untracked file, or a symlink, sitting at a parent component of the
 * staged-deletion path is destroyed by the restore just as surely as one
 * sitting at the leaf — and destroyed unrecoverably, since it was never
 * committed, never staged, and reaches no trash. Measured against git
 * 2.54.0, 2026-09-18.
 *
 * So the guard's question is no longer "is something at this path" but
 * the invariant:
 *
 *   **the restore is safe only if, for EVERY path it may write, either
 *   nothing exists there, or what exists is what the restore would
 *   legitimately create — a DIRECTORY for an ancestor, and nothing at
 *   all for the leaf.**
 *
 * This function is the "every path it may write" half; the per-path
 * judgement is `occupancyVerdict`/`collidesWithProbe`, which take the
 * role (`ancestor` vs `leaf`) into account.
 *
 * THE ORDINARY CASE MUST NOT REFUSE. `notes/a.md` with `notes/` an
 * existing normal directory is the common shape of this whole feature,
 * and an ancestor directory that already exists is exactly what the
 * restore wants — git's `mkdir` gets `EEXIST` on a directory and simply
 * proceeds into it. Refusing there would break the feature.
 *
 * Root-most first because that is the order git creates them in, and
 * because the FIRST thing in the way is the one the user should be told
 * about: told `notes/deep` when `notes` is a file, they would go looking
 * inside a directory that does not exist.
 *
 * A leading `/`, a trailing `/`, an empty path, or a `//` run cannot
 * arrive here — these paths come from `git status --porcelain=v2`, which
 * emits repo-relative paths with single separators — but the filter is
 * kept so a malformed input yields fewer paths rather than an empty
 * string that would `join()` back to the repo root itself.
 */
export function restoreTouchedPaths(path: string): string[] {
  const parts = path.split("/").filter((p) => p !== "");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) out.push(parts.slice(0, i + 1).join("/"));
  return out;
}

/**
 * The pathspecs the git probe is asked about for one restore: the leaf,
 * and every ancestor that is NOT an ordinary directory on disk.
 *
 * An ancestor that is a real directory can never be a collision, and
 * `collidesWithProbe` ignores everything `ls-files` reports under it
 * except paths beneath the leaf, which the leaf's own pathspec already
 * asks for. So naming it costs output and buys nothing — and the cost is
 * large: without `--exclude-standard`, `ls-files --others -- notes`
 * lists every untracked AND ignored file under `notes`, which for a
 * top-level folder holding a `node_modules` is tens of thousands of
 * paths on every refresh, and past the runner's output cap a probe
 * failure that withholds every Reset. Unstaged deletions are common in a
 * vault, so this would be paid on most refreshes.
 *
 * Anything else stays in: an absent ancestor (git answers instantly), a
 * file or symlink (the obstruction itself), and any ancestor whose
 * `isDirectory` check could not be made — the caller returns false on an
 * error, so "could not look" keeps the pathspec. The filesystem walk
 * (`fsOccupancy`) re-checks every ancestor live after the probe, so a
 * directory replaced by a file in between is still caught.
 */
export function probePathspecs(
  path: string,
  isDirectory: (ancestor: string) => boolean
): string[] {
  return restoreTouchedPaths(path).filter(
    (p) => p === path || !isDirectory(p)
  );
}

/**
 * Pure reader for `worktreeCollisionProbeArgs()` output: the NUL-
 * separated paths `git ls-files --others` reported, as a set.
 *
 * Kept here beside the predicate that consumes it so the whole decidable
 * part of the guard stays pure and testable without a git binary.
 *
 * **A path that came back is not necessarily the path asked about.** A
 * DIRECTORY created where the deleted file was makes `ls-files` report
 * the files INSIDE it (`notes/a.md/inner.txt` for a probe of
 * `notes/a.md`), so the caller must not assume equality — it asks
 * `collidesWithProbe` below, which treats a directory at the path as a
 * collision too. Restoring over it fails or clobbers, and neither is
 * something to offer behind the modal's no-discard clause.
 */
export function parseWorktreeProbe(stdout: string): Set<string> {
  return new Set(stdout.split("\0").filter((p) => p !== ""));
}

/**
 * Does the probe's output mean "something is in the way of restoring
 * `path`"? — and if so, WHICH path is in the way, since the Notice must
 * name the thing the user can actually find.
 *
 * Returns the offending path, or null when the probe reports nothing
 * that blocks the restore.
 *
 * TWO DIRECTIONS, AND THEY ARE DIFFERENT RULES.
 *
 * - **At or beneath the leaf.** The exact path came back (a file was
 *   recreated there), or a path BENEATH it did — a directory was created
 *   where the file goes, and `ls-files` reports the files inside it
 *   rather than the directory (see `parseWorktreeProbe`). This is the
 *   original rule, unchanged.
 * - **At an ANCESTOR.** `ls-files --others` reports an untracked
 *   *file* (or symlink) by its own path, so a probe that includes
 *   `notes` among its pathspecs gets `notes` back when a file sits
 *   there. That is a collision: the restore will unlink it to make the
 *   directory (`restoreTouchedPaths`). An earlier version of this
 *   function could not see it — its prefix rule runs the wrong way,
 *   catching paths *beneath* ours and never *above* — and the probe did
 *   not ask about ancestors at all, so it returned empty and the verdict
 *   was `clear`.
 *
 * An ancestor that is an ordinary DIRECTORY is reported by `ls-files`
 * only through its untracked contents (`notes/other.md`), never as
 * `notes` itself, so the ancestor rule below cannot fire on it — which
 * is what keeps the normal case working. A path *beneath* an ancestor is
 * likewise ignored here: `notes/other.md` coming back says a sibling is
 * untracked, not that `notes` is in the way.
 *
 * Ancestors are tested root-most first (`restoreTouchedPaths`' order) so
 * the first obstruction named is the outermost one — the one the user
 * can actually navigate to.
 */
export function collidesWithProbe(
  path: string,
  probed: ReadonlySet<string>
): string | null {
  const touched = restoreTouchedPaths(path);
  for (const ancestor of touched) {
    if (ancestor === path) break;
    // An untracked FILE or SYMLINK at an ancestor comes back under its
    // own name. A directory never does.
    if (probed.has(ancestor)) return ancestor;
  }
  if (probed.has(path)) return path;
  const prefix = `${path}/`;
  for (const p of probed) if (p.startsWith(prefix)) return path;
  return null;
}

/**
 * Whether a working-tree row carries the inline open-note button. Defined
 * THROUGH the menu table rather than beside it: the button surfaces the
 * menu's own "Open note" item, so it must appear exactly when that item
 * would — never on a deleted row (nothing to open), and on every other
 * row `git status` reports, wherever it lies. There is no vault parameter
 * because the menu has none: membership picks the MECHANISM in the view,
 * not whether the control exists, and a row the menu can open with the
 * icon absent would be the incoherence this function exists to rule out.
 * One rule with two entrances, so the row and its menu cannot drift.
 */
export function rowOpenable(change: FileChange): boolean {
  return rowMenuItems(change).some((item) => item.action === "open");
}

/**
 * Whether a COMMIT-DETAIL row carries the open-note button.
 * Deliberately NOT rowOpenable's rule. That one reads the row's kind
 * because a working-tree row describes the file as it is now, so
 * "deleted" means there is nothing to open. A commit row describes the
 * file as it was IN THAT COMMIT, which says nothing about the present:
 * a file deleted there may be back, one added there may be gone since.
 * So the kind is not an input — the row is taken so the table test can
 * say so for every kind — and the only question is whether a file
 * EXISTS at that path on disk right now. Existence, not vault
 * membership: "Obsidian has not indexed it" is a mechanism question the
 * view answers by opening through the OS, while "it is gone" is a real
 * absence, and a row whose file is gone gets no icon rather than a dead
 * one. What the button then opens is the current file; the mismatch with
 * the row's historical content is accepted by design.
 */
export function commitRowOpenable(
  file: CommitFile,
  existsOnDisk: boolean
): boolean {
  return existsOnDisk;
}

/** Copy for the confirmation modal: title, body, CTA label. */
export interface ConfirmCopy {
  title: string;
  body: string;
  cta: string;
}

/**
 * The two destructive actions confirm with deliberately DIFFERENT copy —
 * a shared "Are you sure?" would re-merge two actions that were
 * deliberately split apart. The untracked-reset case is the one
 * convergence: there is no committed state to restore, so reset IS a
 * trash operation and the modal must say so instead of reusing the
 * restore wording.
 *
 * `indexed` names WHICH trash the file lands in. An Obsidian-indexed row
 * goes to the vault trash via `fileManager.trashFile`; a row Obsidian
 * does not index goes to the SYSTEM trash via Electron `shell.trashItem`.
 * The copy has to track that, because it is the one place the user is
 * told where to look to undo this — the old wording promised "your vault
 * trash" unconditionally, which for an unindexed row was simply false.
 * Recoverability itself is identical either way, and that is what the
 * recoverability rule actually protects; only the can differs.
 *
 * The STAGED-DELETION reset needs its own case and NO new parameter: it
 * is already fully named by the `change` this function takes
 * (isStagedDeletion above). The default reset copy would be false for it
 * twice over — nothing is discarded, and "uncommitted edits cannot be
 * recovered" is exactly backwards when the committed version is what
 * comes back. Like the tracked reset it is indexing-independent, because
 * no trash is involved at all.
 *
 * ITS SAFETY CLAUSE DESCRIBES THE CHECK, NOT AN OUTCOME — and that is the
 * whole point. Two absolutes were tried here and both were false in the
 * same window. "Nothing is discarded." (until 2026-09-18) promised an
 * outcome the guard cannot guarantee; "...this is cancelled rather than
 * written over" (until 2026-09-18, same day) promised the refusal always
 * fires, which is the identical overclaim wearing the guard's own
 * vocabulary. The case both denied: a file appearing at the path (or at
 * an ancestor of it) between the execution-time check and the restore
 * process actually starting is overwritten, not cancelled. That residual
 * is accepted and documented (`docs/architecture.md`, *The check that
 * decides runs at EXECUTION time, and fails closed*).
 *
 * THE RULE THOSE TWO FAILURES ESTABLISHED: any sentence here that
 * GUARANTEES a result is false inside a race the code admits it has.
 * So the copy states only what the code unconditionally does — it looks
 * at the path before restoring, and stops if it finds something — and
 * says nothing about what will be true afterwards. Before changing this
 * string, ask whether there is a state of the world in which it is
 * false; if the answer needs a caveat, the string is wrong.
 *
 * It does not describe the race. A confirm modal is not the place for
 * it, the window needs a concurrent writer inside a millisecond, and
 * copy that alarms the user about it would cost far more in
 * dismissed-unread modals than the residual costs in risk. When the
 * guard DOES refuse, its own Notice (`refusalNotice`) says so.
 */
export function confirmCopy(
  action: "reset" | "remove",
  change: FileChange,
  indexed: boolean
): ConfirmCopy {
  const path = change.path;
  const trash = indexed ? "your vault trash" : "the system trash";
  if (action === "remove") {
    return {
      title: "Move to trash?",
      body:
        change.kind === "untracked"
          ? `${path} will be moved to ${trash}. It is not tracked by git, so the trash is the only copy.`
          : `${path} will be moved to ${trash}. Git still has the last staged or committed version, and the deletion will appear as a change to stage.`,
      cta: "Move to trash"
    };
  }
  if (isStagedDeletion(change)) {
    return {
      title: "Restore deleted file?",
      body: `${path} was deleted and the deletion is staged. Resetting brings the file back with its committed content and clears the staged deletion. It checks that path first, and stops if it finds anything there.`,
      cta: "Restore file"
    };
  }
  if (resetKind(change) === "trash") {
    return {
      title: "Reset — this deletes the file",
      body: `${path} is untracked, so there is no committed version to restore. Resetting moves it to ${trash}.`,
      cta: "Move to trash"
    };
  }
  return {
    title: "Discard changes?",
    body: `Changes to ${path} will be discarded and the file restored to its last staged or committed state. Uncommitted edits cannot be recovered.`,
    cta: "Discard changes"
  };
}

/**
 * The answer to the EXECUTION-TIME collision check.
 *
 * Four outcomes, and only the first permits the destructive command.
 * Everything else refuses — but each refusal says something different,
 * because each names a different remedy:
 *
 * | verdict | what happened | the user's next step |
 * |---|---|---|
 * | `clear` | nothing occupies the path | (the restore runs) |
 * | `collided` | git sees an untracked file/dir there | move it aside |
 * | `occupied` | the FILESYSTEM has something there that git did not report — the case-only collision | move it aside, under the name it really has |
 * | `unknown` | a check itself failed | fix git / permissions, retry |
 *
 * `"unknown"` exists because a FAILED probe is NOT `"clear"`. On an
 * operation that destroys an uncommitted file with no trash anywhere, an
 * undetermined answer must refuse exactly as a positive one does.
 *
 * `"occupied"` exists as its own verdict rather than folding into
 * `"collided"` for one reason that is entirely about the Notice: when the
 * collision is case-only, the path the GUARD knows (`Readme.md`, from the
 * staged deletion) is not the path the user sees on disk (`readme.md`).
 * Telling them "a new file now exists at Readme.md" names a file they
 * never created. So this verdict carries the on-disk name into
 * `refusalNotice` and the message says what is actually there.
 */
export type CollisionVerdict = "clear" | "collided" | "occupied" | "unknown";

/**
 * What a filesystem occupancy check found at the path — the second
 * signal, and the one that is correct in the VOLUME's own case
 * semantics rather than git's.
 *
 * WHY THE FILESYSTEM AND NOT MORE GIT. Every comparison in the git-based
 * guard is exact, and so is git's own pathspec matching under
 * `GIT_LITERAL_PATHSPECS=1`. On a case-insensitive volume — the macOS
 * default, and this repository's own `core.ignorecase=true` — `git rm
 * Readme.md` followed by creating `readme.md` yields a staged deletion
 * at `Readme.md` and an untracked file at `readme.md`, which are THE
 * SAME INODE. The restore overwrites the user's bytes, and every exact
 * comparison says "clear": `status.untracked.some(u =>
 * restoreTouchedPaths(change.path).includes(u.path))` is false — the
 * comparison is exact whether it runs against the leaf or an ancestor —
 * and `ls-files --others -- Readme.md` returns
 * empty. Reproduced end-to-end against git 2.54.0 on 2026-09-17.
 *
 * An `lstat` of `<repoRoot>/<path>` answers the question that actually
 * governs whether the write clobbers — "will opening this path for
 * writing hit an existing entry?" — and it answers it in whatever case
 * semantics the volume has, WITHOUT the plugin having to detect which it
 * is on. On a case-sensitive volume `Readme.md` genuinely does not
 * exist, the lstat says so, and the answer is still right.
 *
 * `lstat`, NOT `stat`: a dangling symlink at the path still occupies it,
 * and `stat` (which follows the link) would report ENOENT for a path the
 * restore would still clobber.
 *
 * IT WALKS EVERY PATH THE RESTORE WRITES, not just the leaf.
 * `restoreTouchedPaths` says which those are; the per-path rule differs
 * by ROLE, and that difference is the whole invariant:
 *
 * - **leaf** — anything present is a collision. The restore writes a
 *   file there and would clobber it.
 * - **ancestor** — an existing DIRECTORY is fine and is the normal case;
 *   git's `mkdir` gets `EEXIST` on it and walks in. Anything else there
 *   — a file, or a symlink of any kind, since `lstat` does not follow —
 *   is a collision, because git unlinks it (`create_directories()` with
 *   force).
 *
 * That role split is why `ENOTDIR` at the leaf must map to `present` and
 * never `absent`. `ENOTDIR` means a parent component is not a directory,
 * i.e. exactly the ancestor hazard — but the walk reaches it as a
 * *present non-directory ancestor* before the leaf is ever `lstat`ed, so
 * in practice the ancestor answer is the one returned, with the ancestor
 * named.
 *
 * Three shapes, mapping to the three things an `lstat` can tell you:
 *
 * - `{ kind: "absent" }` — ENOENT (and ENOTDIR at the leaf only, which
 *   the ancestor walk has already accounted for). Nothing in the way.
 * - `{ kind: "present", onDisk, role }` — something is in the way.
 *   `onDisk` is the OFFENDING path spelled as the DIRECTORY ENTRY spells
 *   it — which is what the Notice must name, and which is the ancestor
 *   rather than the leaf when an ancestor is the obstruction. It equals
 *   the row path only when the leaf itself is occupied under the
 *   spelling asked for.
 * - `{ kind: "error" }` — anything else (EACCES, EIO, ELOOP, a failure
 *   to resolve the repo root at all). Must NOT read as absent.
 */
export type FsOccupancy =
  | { kind: "absent" }
  | { kind: "present"; onDisk: string; role: "leaf" | "ancestor" }
  | { kind: "error" };

/**
 * Read a filesystem occupancy result into a verdict. Pure — `view.ts`
 * performs the `lstat` and hands the outcome here, so the decision stays
 * testable without touching a disk.
 *
 * FAIL CLOSED, the same rule the git probe follows: `"error"` becomes
 * `"unknown"`, never `"clear"`. A permissions error on the parent
 * directory is exactly the case where "we could not look" must not be
 * reported as "nothing is there".
 */
export function occupancyVerdict(occupancy: FsOccupancy): CollisionVerdict {
  if (occupancy.kind === "error") return "unknown";
  return occupancy.kind === "present" ? "occupied" : "clear";
}

/**
 * Combine the git probe's verdict with the filesystem check's, for the
 * one decision that authorises the destructive command.
 *
 * THE TWO ARE COMPLEMENTARY AND BOTH ARE KEPT — but they are not
 * symmetric, and the asymmetry is easy to state wrongly:
 *
 * - The FILESYSTEM CHECK carries the only signal the other genuinely
 *   lacks: a case-only occupant, at the leaf or at an ANCESTOR. git's
 *   exact pathspec match returns nothing at all there, at the ancestors
 *   exactly as at the leaf, so removing this check fails a test
 *   (`tests/runner.test.ts`, *BOTH signals are load-bearing*).
 * - The GIT PROBE is kept for specificity, not for a blind spot in the
 *   other. `collidesWithProbe`'s directory-prefix rule states the
 *   directory-at-the-leaf case explicitly, where a single `lstat` of
 *   `notes/a.md` merely answers "present"; and `"collided"` carries the
 *   more precise Notice, naming a path git reported rather than one the
 *   walk respelled. In practice the two agree on everything else.
 *
 * **The probe is NOT the one that sees an IGNORED recreation** — that
 * framing is wrong, however natural it is from the guard's history. An
 * `lstat` sees an occupied leaf regardless of `.gitignore`; ignore rules
 * govern what git REPORTS, not what exists on disk. The probe mattered
 * for ignored files only because, when it was added, the filesystem check
 * did not exist yet.
 *
 * OR-ed, with UNKNOWN DOMINATING. The ordering is deliberate and is the
 * fail-closed rule stated as precedence:
 *
 *   unknown  >  occupied / collided  >  clear
 *
 * If EITHER signal is inconclusive the answer is `"unknown"` and the
 * restore refuses, because an inconclusive answer on this command means
 * a file may be destroyed with no trash and no commit behind it. Only
 * when BOTH say "nothing here" does the command run.
 *
 * `"collided"` wins over `"occupied"` when both fire, because git's
 * answer is the more specific one and its message is the one users have
 * seen since the guard first shipped; `"occupied"` is reserved for the
 * case git could not see, which is exactly when its distinct wording is
 * needed.
 */
export function combineVerdicts(
  git: CollisionVerdict,
  fs: CollisionVerdict
): CollisionVerdict {
  if (git === "unknown" || fs === "unknown") return "unknown";
  if (git === "collided") return "collided";
  if (fs === "collided") return "collided";
  if (git === "occupied" || fs === "occupied") return "occupied";
  return "clear";
}

/**
 * Read a probe's raw outcome into a verdict. Pure, so the whole decision
 * stays testable without a git binary — `view.ts` supplies only the
 * `GitResult` shape it already has.
 *
 * FAIL CLOSED. `probeDeletions` once did `if (!res.ok) continue;`,
 * which dropped a failed probe out of the set entirely — downstream
 * indistinguishable from "probed fine, no collision". That is an unknown
 * reading as SAFE on the one command in this pane that can destroy a file
 * irrecoverably, so it is now its own verdict and every consumer must
 * refuse on it.
 */
export function probeVerdict(
  path: string,
  res: { ok: true; stdout: string } | { ok: false }
): CollisionVerdict {
  return probeVerdictFor(path, res).verdict;
}

/**
 * `probeVerdict` plus WHICH path is in the way — the ancestor-aware
 * form, and the one every caller that writes a Notice must use.
 *
 * The blocking path is not always the row's path: when a file sits at an
 * ancestor (`notes` in the way of `notes/a.md`), naming `notes/a.md`
 * sends the user hunting for a file that is not there. `blocking` is
 * null exactly when the verdict is `clear` or `unknown` — there is
 * nothing identified in either case.
 *
 * Takes the ALREADY-PARSED set when given one, so the batched refresh
 * probe can ask about many rows against a single `ls-files` result
 * (`probeVerdictFromSet`).
 */
export function probeVerdictFor(
  path: string,
  res: { ok: true; stdout: string } | { ok: false }
): { verdict: CollisionVerdict; blocking: string | null } {
  if (!res.ok) return { verdict: "unknown", blocking: null };
  return probeVerdictFromSet(path, parseWorktreeProbe(res.stdout));
}

/**
 * The same judgement against a probe result set that has already been
 * parsed — the shape the BATCHED refresh probe needs, where one
 * `ls-files` answers for every deleted row at once and each row
 * reads its own answer out of the shared set.
 *
 * Safe to share one set across rows because every rule here is keyed on
 * the row's own path and its own ancestors: an entry belonging to
 * another row's subtree cannot match unless it genuinely also blocks
 * this one, which it then should.
 */
export function probeVerdictFromSet(
  path: string,
  probed: ReadonlySet<string>
): { verdict: CollisionVerdict; blocking: string | null } {
  const blocking = collidesWithProbe(path, probed);
  return blocking === null
    ? { verdict: "clear", blocking: null }
    : { verdict: "collided", blocking };
}

/**
 * The Notice text for a verdict that refuses. Pure and named here beside
 * the verdict so the messages cannot drift apart or collapse into one —
 * the requirement is that the user can tell "a file is in the way" from
 * "we could not find out", since only the first has a remedy the user
 * can perform.
 *
 * THIS IS THE ONLY PLACE THAT WRITES THIS TEXT. `view.ts` called it at
 * one of its three refusal sites and hand-wrote the other two, one of
 * them TRUNCATED so it dropped the "Move it aside first" remedy — the
 * exact drift this helper exists to prevent, arriving in the same commit
 * that added the helper. Every site now calls here.
 *
 * `blocking` NAMES WHAT IS ACTUALLY IN THE WAY, and it is not always
 * `path`. Two ways they diverge, and both would otherwise send the user
 * hunting for a file that is not there:
 *
 * - **case-only** (`"occupied"`): the guard refuses a restore of
 *   `Readme.md` because `readme.md` is in the way. Saying "a new file now
 *   exists at Readme.md" names a path the user never typed.
 * - **ancestor**: the guard refuses a restore of `notes/a.md` because a
 *   file is at `notes`. Naming `notes/a.md` is worse than unhelpful —
 *   there is nothing at `notes/a.md`, and the user would conclude the
 *   pane is broken. `role: "ancestor"` selects wording that states the
 *   relationship, because "notes is in the way" is opaque without saying
 *   *of what*.
 *
 * `blocking` defaults to `path` with `role: "leaf"`, which is correct
 * for every caller that has neither divergence.
 *
 * Returns null for `"clear"`: there is nothing to say when the restore
 * proceeds.
 */
export function refusalNotice(
  path: string,
  verdict: CollisionVerdict,
  blocking: string = path,
  role: "leaf" | "ancestor" = "leaf"
): string | null {
  if (verdict === "clear") return null;
  if (verdict === "unknown") {
    return (
      `Cannot restore ${path}: could not determine whether anything exists ` +
      `at that path or on the way to it, so the restore was refused rather ` +
      `than risk overwriting something. Try again, or check that git is ` +
      `working in this repository.`
    );
  }
  // AN ANCESTOR OBSTRUCTION READS THE SAME WHICHEVER SIGNAL FOUND IT.
  // git's probe and the `lstat` walk disagree about nothing here — both
  // mean "a non-directory sits at a path the restore must turn into a
  // directory" — so the wording is chosen by ROLE first and by verdict
  // only within the leaf case, where `occupied` really does carry the
  // extra case-insensitivity fact.
  if (role === "ancestor") {
    return (
      `Cannot restore ${path}: ${blocking} exists and is not a folder, so ` +
      `it is in the way. Restoring would DELETE ${blocking} to make room ` +
      `for the folder — move it aside first; it is not in git.`
    );
  }
  if (verdict === "collided") {
    return (
      `Cannot restore ${path}: a new file now exists at that path. ` +
      `Move it aside first — restoring would overwrite it and it is not in git.`
    );
  }
  // "occupied": the filesystem saw something git did not report.
  if (blocking !== path) {
    return (
      `Cannot restore ${path}: ${blocking} already exists on disk, and this ` +
      `filesystem treats those as the same file. Move ${blocking} aside ` +
      `first — restoring would overwrite it and it is not in git.`
    );
  }
  return (
    `Cannot restore ${path}: something already exists at that path on ` +
    `disk, though git does not report it. Move it aside first — ` +
    `restoring would overwrite it and it is not in git.`
  );
}

/**
 * The path respelled as the DIRECTORY ENTRY actually spells it, given
 * that directory's listing — or the path unchanged when it already
 * matches, or when no entry folds onto it.
 *
 * PURE, AND HERE RATHER THAN IN `view.ts`.
 * It used to live inside `fsOccupancy`'s `readdirSync` call, which fused
 * a decidable question — "given these entries and this basename, which
 * entry is this?" — to I/O, and made its case-folding branch UNREACHABLE
 * on a case-sensitive volume: a successful `lstat` there means the exact
 * spelling exists, so `entries.includes(base)` is always true and every
 * gated test skipped the fold. As a pure function it is table-testable on
 * any CI box, including the folds where `toLowerCase()` and a real
 * volume disagree.
 *
 * Only the LAST component is respelled. The caller `lstat`s each
 * component in turn, so a differing ancestor case would already have
 * been resolved by the walk, and naming the wrong parent case would be a
 * cosmetic wrong in a message that is already refusing.
 *
 * `toLowerCase()` IS AN APPROXIMATION OF THE VOLUME'S FOLD AND THAT IS
 * ACCEPTABLE. HFS+/APFS fold by their own tables, and Unicode has pairs
 * (`ß`/`SS`, Turkish `İ`) where JS's fold and a volume's differ. A miss
 * here only means the Notice names the requested spelling instead of the
 * on-disk one — the refusal itself already happened, decided by `lstat`,
 * not by this. It must never be the other way round, which is why this
 * returns a NAME and never a verdict.
 */
export function respellFromEntries(
  path: string,
  entries: readonly string[]
): string {
  const slash = path.lastIndexOf("/");
  const base = slash < 0 ? path : path.slice(slash + 1);
  if (entries.includes(base)) return path;
  const folded = base.toLowerCase();
  const actual = entries.find((e) => e.toLowerCase() === folded);
  if (actual === undefined) return path;
  return slash < 0 ? actual : `${path.slice(0, slash + 1)}${actual}`;
}

/**
 * The argv budget for one batched `ls-files` pathspec list, in BYTES of
 * UTF-8 path text.
 *
 * 128 KiB, deliberately far under every platform's real ceiling rather
 * than tuned to one. macOS `ARG_MAX` is 1 MiB and Linux's is typically
 * 2 MiB, but that budget covers the environment block and the argv
 * pointer array as well as the strings, and it is a limit of the
 * `execve` the runner performs rather than a number this module can
 * observe. A conservative constant costs one extra spawn per 128 KiB of
 * paths — nothing beside the ~22 ms per spawn this batching removes —
 * and cannot produce an `E2BIG` the pane would surface as a mysterious
 * refresh failure.
 *
 * For scale: the 300-deletion case that motivated the batching is a few
 * tens of KiB of paths, so it is ONE spawn where it used to be 300.
 */
const PATHSPEC_BUDGET_BYTES = 128 * 1024;

/**
 * Split a pathspec list into chunks that each fit the argv budget.
 *
 * Pure and here rather than in `view.ts`, like every other decidable
 * part of this guard. A single path longer than the budget still gets
 * its own chunk rather than being dropped: passing it and letting git
 * answer is strictly better than silently probing less than we were
 * asked to, on a guard whose failure mode is destroying a file.
 *
 * Byte length, not `String.length`: a path of CJK or emoji characters
 * costs up to 4 bytes per code point in the argv the kernel sees, and
 * counting UTF-16 units would under-count it by 4x.
 */
export function chunkPathspecs(
  paths: readonly string[],
  budget: number = PATHSPEC_BUDGET_BYTES
): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (const p of paths) {
    // +1 for the NUL terminator each argv element carries.
    const cost = byteLength(p) + 1;
    if (current.length > 0 && size + cost > budget) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(p);
    size += cost;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * UTF-8 byte length without a `Buffer` — `menu.ts` is pure and must stay
 * importable where Node globals are not.
 */
function byteLength(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x80) n += 1;
    else if (code < 0x800) n += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      // A surrogate PAIR is one 4-byte code point; count it once and
      // skip the low half.
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

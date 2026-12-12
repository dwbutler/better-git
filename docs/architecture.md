# How Better Git works

For contributors: how the pane behaves and why, as shipped. If this page
and the code disagree, the code wins and the page is a bug. A change that
alters behavior updates this page in the same branch.

Better Git is a live change pane over the git repository that contains
the vault: a hierarchical tree of uncommitted changes, a commit bar,
commit history with inline per-file diffs, and per-row actions.

The pane's view type is `better-git`. It opens from the ribbon icon or the
command **Open Git** (`better-git:open-git`), which reveals the existing
pane or opens one in a new tab.

**Desktop only** (`manifest.json` sets `isDesktopOnly: true`). The plugin
spawns the system `git` binary, so it was never mobile-capable — a fact
worth holding onto, because it is what makes the Electron paths below
unconditional rather than a degradation branch.

## Where the repository comes from

**The vault folder, always.** There is no setting. The pane probes the
vault base with `git rev-parse --show-toplevel` and adopts whatever root
git reports.

That single probe is what makes a **vault nested inside a larger repo**
work: git walks up from the vault and returns the real root, and rows are
repo-relative from there.

An earlier version had a `repoPath` setting that could point the pane at a
repo that was not an ancestor of the vault. It was removed: nobody used it,
and the nested-repo behavior it claimed was actually being done by
`rev-parse`, not by the setting. The settings tab the plugin has today
(see *Pull, fetch and the automatic switches*) holds nothing about where
the repository is, and a `repoPath` left in an old `data.json` is ignored.

`configGeneration` / `reconfigure()` (`view.ts`) survive that removal as
**dormant machinery**. `onOpen()` is the only `reconfigure()` caller, so the
generation only ever goes 0 → 1 and the supersession guards never fire in
practice. They are kept deliberately as the guard any future re-resolve
trigger would need; do not read this as a live view rebinding to another
repo, which no code path produces.

## Rows are git rows, indexed or not

**Every row `git status` reports is actionable.** Vault membership does
not decide whether an action is offered; it decides only which mechanism
the action uses.

The failure that forced this: `.obsidian/**` is inside the vault directory
and often tracked by git, but Obsidian does not index it unless hidden
files are shown. When one boolean — "did Obsidian index this path?" —
gated open, remove, and reset-of-untracked, those rows rendered with no
actions even though they are ordinary repo dirt.

### The mechanism switch

`vaultRelativePath()` (`groups.ts`) still answers "does this path map
into the vault", and `indexedEntryAt()` (`view.ts`) turns that into the
indexed `TAbstractFile` or `null`. Two different situations collapse to
the same `null` deliberately — the path may fall outside the vault, or
sit inside it and simply not be in the file index — because Obsidian can
represent neither.

`vaultRelativePath()` covers **three** layouts — repo == vault, repo
inside the vault, and vault inside a larger repo — and is the exact
inverse of `repoRelativePath()` (`review.ts`). **The two must stay
symmetric.** A layout one handles and the other does not is not a
missing feature but a silent mis-classification: while this function
lacked the third branch, every indexed note in a vault nested inside a
larger repo mapped to `null` and took the unindexed branch of the table
below.

**A symlinked vault path sends every row down the unindexed branch.**
`vaultRelativePath()` compares `git rev-parse --show-toplevel`
(symlink-resolved) against `FileSystemAdapter.getBasePath()` (as-opened)
by exact string (`normalizeRoot()` only normalizes separators and trailing
slashes), so a vault opened through a symlinked or synced path matches
neither root and maps every row to `null`. That means an ordinary indexed
note's Remove goes to the **system** trash rather than the vault trash.
Both are recoverable, but it is the one input that silently changes which
trash can a file lands in. Not yet fixed; the fix would be to resolve both
roots to real paths before comparing.

**Each action narrows only as far as it needs.** Open resolves further,
to a `TFile`, because `workspace.openFile` takes nothing else; Remove
uses the entry as-is, because `fileManager.trashFile` accepts any
`TAbstractFile`. Narrowing once for both would route an indexed
non-`TFile` entry to the *system* trash — bypassing the vault trash
policy for a path Obsidian does index. `git status` emits file paths, so
no such row is reachable today; the dispatch is correct on purpose
rather than by accident.

| Action | Indexed row | Unindexed row |
|---|---|---|
| Stage / unstage | `git add` / `git restore --staged` on the repo path | identical — never consults the vault |
| Reset (tracked) | `git checkout --` | identical |
| Reset (**staged deletion**) | `git restore --source=HEAD --staged --worktree` | identical — never consults the vault |
| Reset (**staged deletion, anything in the way**) | **refused** — no command runs | identical |
| Reset (**untracked**) | `fileManager.trashFile()` | Electron `shell.trashItem()` |
| Commit / pull / push | repo-wide | identical |
| **Open** | `workspace.getLeaf("tab").openFile()` | Electron `shell.openPath()` |
| **Remove** | `fileManager.trashFile()` | Electron `shell.trashItem()` |

Stage, unstage, reset and commit run the git CLI on repo-relative paths
and never need a `TFile`.

### `.obsidian/**` is live plugin state, and the pane will act on it

Many of the rows this unblocks are Obsidian's own configuration, and Reset
and Remove work on them. That is the point — committing `.obsidian/**` is a
common need — but it cuts both ways: **resetting or removing a config file
pulls state out from under a running Obsidian.**

Nothing special-cases it, deliberately. A config file is repo dirt like
any other, and a pane that silently refused to act on some rows is the
behavior this design removed. What protects you is what protects every
other row: the confirm dialog, and the fact that both trash branches are
recoverable.

Practical consequences worth knowing before you click:

- Obsidian holds much of this state in memory and **rewrites it on exit
  or on change**, so a reset config file can be overwritten moments later
  by the running app. The pane is not the last writer.
- `community-plugins.json`, `workspace.json` and `plugins/*/data.json` are
  the ones that bite — removing a plugin's `data.json` loses its
  settings, and Reset on `workspace.json` rearranges your panes under you.
- The row may not refresh the way other rows do: vault events only fire
  for files Obsidian indexes, so `.obsidian/**` changes reach the pane
  through the git-dir watch or the window-focus backstop (see *Refresh
  channels* below).

### Removal stays recoverable in both branches

There is deliberately no `fs` fallback for removal: a silent bypass would
make the same icon reversible in one repo and permanent in another. The
system trash answers that objection rather than overruling it: it keeps
every Remove recoverable. Only the trash can differs — Obsidian's trash
versus the OS's — and **the confirm modal names which one**, so the user
is told where to look to undo it. `confirmCopy()` (`menu.ts`) takes an
`indexed` flag for exactly this; promising "your vault trash"
unconditionally would be false for the Electron path.

Nothing here unlinks a file.

The mechanism is re-resolved **at execute time**, inside the write queue,
not when the menu opened — a file that becomes indexed (or vanishes)
while the confirm dialog is open is handled by whatever works then. The
`indexed` flag passed to the modal only picks its wording.

**So the modal's naming is a statement about the moment you were asked,
not a guarantee about the moment the write runs.** If indexing changes
in between — hidden files toggled for an `.obsidian/**` row, the queue
holding earlier writes — the file can land in the other trash can from
the one the dialog named. Both remain recoverable, which is the property
that actually matters, so this is a wording risk rather than a safety
one. The alternative would be to capture the mechanism at menu time and
execute it later regardless, which trades a rare naming mismatch for
acting on a stale view of the vault; re-resolving is the safer half of
that trade. Do not "fix" this by pinning the mechanism at confirm time.

### Electron access

Both fallbacks reach Electron through an ordinary `import { shell } from
"electron"`, with `electron` an esbuild external (the host supplies it; it
is not a package dependency). `src/electron.d.ts` declares the two-method
shape the pane uses rather than depending on `@types/electron`, and the
tests alias `electron` to a stub (`tests/mocks/electron.ts`). Node's own
modules (`node:fs`, `node:path`, `node:child_process`, `node:process`) are
imported the same way; there is no `require()` in `src/`.

**The two methods fail differently, and this is the easy bug:**

- `shell.openPath()` **resolves with a non-empty error string** on
  failure — the empty string is success. A bare `.catch()` swallows every
  real failure.
- `shell.trashItem()` **rejects**.

Each call site handles its own shape and surfaces a `Notice`; neither
throws into the view. A host with no `shell` also degrades to a Notice,
which is defence in depth rather than a mobile path — the plugin is
desktop-only, so Electron is always present.

## The folder tree's `/` row and the zone sweep

Each zone (staged, unstaged) paints a hierarchical tree. Every folder row
carries a stage/unstage button that acts on **its whole subtree within its
own zone**. Three facts about the `/` row ship together, because two of
them are only safe as a pair.

**`/` is always painted when the zone has any changes at all** —
directly at the root, in subfolders, or both. It used to appear only
when a root-level file happened to be dirty, so its presence tracked an
irrelevant fact about where your changes sat, and the only zone-wide
control went with it. An empty zone still paints nothing; `/` is not an
exception to that.

**`/`'s button sweeps the entire zone, recursively**, which is what every
other folder row already meant. It used to submit root-level files only,
while reading `Stage all files at the repository root` — a control that
stages three of your twenty changes is worse than a missing one, because
the count drops and the sweep looks done. Its label now reads **`Stage
all files in this repository`** (and the unstage mirror). **This is the
one-click sweep**; no separate zone-header control exists, deliberately,
because a second control one row above an identical one only makes users
wonder how they differ.

**The zone boundary is what keeps this safe.** Each zone gets its own
tree, so `/` can never reach another zone's files. Staging never consults
the vault, so rows Obsidian does not index are included like any other.

**`/`'s hover preview tints every row its click will submit.** Before the
recursive button, tinting only `/` and its own files was truthful by
accident. Making the button recursive without fixing the preview would
have made it lie — staging everything while highlighting a fraction —
and that matters more than it sounds, because **no stage or unstage
control confirms**. The preview *is* the confirmation (modals are reserved
for Reset and Remove), so preview and action must describe the same files
or that choice is unfounded. The tests assert the two agree rather than
checking each alone.

### Two things the sweep deliberately did NOT change

**No row's indentation moved.** The obvious fix — painting top-level
folders one level deeper so `/` becomes their true parent — would have
worked and was rejected. A row's `depth` drives three things: the
rendered indent (`--dgit-depth`, 14px a level), `previewTargets`'
descendant resolution, and `navRowsOf`'s keyboard parent links.
Re-depthing shifts every folder right and makes Left on a top-level
folder start moving to `/` instead of being the documented no-op. `/` is
special-cased in `previewTargets` instead, which changes exactly the one
thing that was wrong.

**`/` stays collapsible, and its toggle still governs its own direct
files only.** Collapsing it does not hide the top-level folders, because
they are painted as its siblings rather than its children. One case
follows: a `/` row with no direct files, whose collapse therefore hides
nothing. That is the accepted cost of not re-parenting the tree.
Collapsing a whole zone from `/` is not a feature anyone asked for, and
it would hide the very rows its own sweep button previews.

That sibling relationship has one more consequence, caught by the
generated keyboard property test: **Right on an open `/` with no direct
files is a no-op.** Every other open folder paints at least one child, so
Right could once step to the next painted row unconditionally. It now
checks that the next row is actually a child.

## Menu availability

`rowMenuItems(change, status, recreatedPaths)` (`menu.ts`) is a pure
function of the row's kind and area, plus the two collision sources the
staged-deletion cell alone consults. **It takes no vault parameter** —
there is nothing left for a caller to say, and keeping one would be a
live re-entry point for the vault gating described above. Both extra
arguments default to null, and a null pair reproduces the plain
kind/area table exactly.

The menu items are **Open note**, **Reset changes** and **Remove file**,
offered per kind:

- **conflicted** — open only. Mid-merge is the worst moment for a
  one-click discard.
- **deleted, unstaged** — reset only. Nothing to open, nothing to remove;
  `checkout --` restores it from the index. **Unless something untracked
  is in the way of that restore** — at the path, or at a parent folder it
  has to create — in which case the row offers nothing, exactly as the
  staged deletion below does.
- **deleted, staged** — reset only, and it means the same thing. Nothing
  to open, nothing left to remove; Reset undeletes. **Unless the path has
  been recreated in the working tree — or ANY path the restore would
  write has been occupied — in which case the row offers nothing.** That
  includes when the recreated file is `.gitignore`d and `git status`
  reports no second row for it at all; when it differs only in **case**
  on a case-insensitive volume, where git reports it under a spelling
  that matches no exact comparison; and when the thing in the way is at
  a **parent component** rather than the path itself, which the restore
  destroys just as surely. See *When something is in the way of the
  restore* below.
- everything else — open, reset, remove. **A staged row whose working
  file has been deleted** (`AD`, `MD`, `RD`) resets through the same
  `checkout --` as the deleted row beside it, so when that restore
  collides it loses Reset and keeps Open and Remove.

**No row KIND offers an empty menu** — but one row STATE does: a deleted
row, staged or unstaged, with something in the way of its restore. The
branch in `showRowMenu()` that shows nothing for an empty descriptor list
is therefore live, not merely a contract held in reserve.

An untracked reset **is** a trash operation (there is no committed state
to restore), so it confirms with removal wording and routes through the
trash path.

Reset and Remove both confirm in a modal (`confirm.ts`) that names the
file and the exact consequence, with **Cancel focused**, so Enter destroys
nothing. The copy is built from the row captured when the menu opened, so
a live refresh under the dialog cannot retarget it.

### Reset restores a file to its committed state — on every row

That one sentence is the whole user-facing meaning of Reset. Discarding
edits and undeleting a file look different but are the same operation
under it: on **both** deleted rows, staged and unstaged, Reset means
*undelete*, and both leave `git status` empty so the row disappears
rather than moving zones (measured against git 2.54.0).

What the staged deletion needs is **only a different implementation**,
and the rule narrows precisely:

> **Reset never touches the index — EXCEPT on a staged deletion, where
> the file cannot be restored any other way.**

The `except` is load-bearing in both directions.

- `resetArgs()` — `git checkout -- <path>` — is what every other row
  kind uses. It restores from the INDEX, not HEAD, which is what keeps a
  **staged-only modification's reset a no-op rather than a surprise
  unstage**. Unstage has its own control and the two stay distinct.
- `restoreStagedDeletionArgs()` — `git restore --source=HEAD --staged
  --worktree -- <path>` — serves that one cell. A staged deletion is
  dropped from the index and *normally* absent from the working tree
  too, so `checkout --` matches no pathspec and errors; only HEAD still
  holds the file. (*Normally* is load-bearing: the path can be occupied
  again, and that is the collision the guard above refuses.) One
  atomic command, deliberately, rather than `restore --staged` followed
  by `checkout --`: the two-step can fail between its halves and leave
  the deletion unstaged with the file still gone, and there is no reason
  to buy that state.

**Do not read this as Reset acquiring a second vocabulary.** It acquired
one extra mechanism for one row kind. The previous rule — an empty menu,
because restoring would have to touch the index — was right about the
mechanism and wrong about the menu: the working path was Unstage →
Reset, and nothing in the UI said so, so the empty menu read as a defect.

On an unborn branch the HEAD-sourced restore fails with
`fatal: could not resolve 'HEAD'`. Unreachable in practice — a staged
deletion needs a commit to have been deleted from — and noted only so
nobody wires it a fallback it never needs.

### When something is in the way of the restore

#### The invariant

**`git restore --source=HEAD --staged --worktree -- <path>` writes MORE
THAN `<path>`.** It creates every missing ancestor directory on the way
there, and it does so with `state->force = 1`: `create_directories()` in
git's `entry.c` runs `mkdir(ancestor)` and, on `EEXIST`, **`unlink()`s
whatever is in the way** before retrying. So restoring `notes/a.md`
may write `notes` and `notes/a.md`, and an untracked file or symlink at
`notes` is destroyed by it (measured against git 2.54.0).

**`git checkout -- <path>` does the same** whenever the file is missing
from the working tree: it is how Reset undeletes an **unstaged**
deletion, and how it resets a staged row whose working file has since
been deleted (`AD`, `MD`, `RD`). Both forms destroy an untracked file at
a parent component, and both remove a **folder** sitting at the leaf
with everything in it (measured against git 2.54.0 and 2.56.1). So one
guard covers every Reset that brings a missing file back —
`resetRecreatesFile()` (`menu.ts`) says which those are — and the rest
of this section applies to all of them. A Reset whose own file is still
on disk is not guarded: its ancestors are folders already, and replacing
that file is what the *Discard changes?* modal says it will do.

So the guard is stated as an **invariant over every path the restore
touches**, not as a check on the leaf:

> **The restore is safe only if, for every path it may write — the leaf
> and each ancestor component — either nothing exists there, or what
> exists is what the restore would legitimately create: a DIRECTORY for
> an ancestor, and nothing at all for the leaf.**

That framing is deliberate and it is the fifth attempt. Five successive
reviews each found a different *shape* of the same hazard (an untracked
recreation; an **ignored** recreation; a recreation arriving **after**
the cached checks; a **case-only** recreation; a file at an **ancestor**)
and the first four fixes were per-shape. Five-for-five is the evidence
that per-shape was the wrong structure, so the rule is now written once,
over a path set, and each signal implements it.

`restoreTouchedPaths(path)` (`menu.ts`) is the path set, root-most first.
Every signal consumes it:

| Signal | How it applies the invariant |
|---|---|
| `status.untracked` | an untracked row at the leaf **or at any ancestor** collides |
| `git ls-files --others` | probed with the leaf **and every ancestor that is not an ordinary directory** as pathspecs (`probePathspecs`); an ancestor coming back under its own name is a collision, since `ls-files` names untracked files but never plain directories |
| `lstat` under the repo root | each component walked root-most first; an ancestor that is a **directory** continues, anything else refuses, and anything at the leaf refuses |

**An ancestor that is an ordinary existing directory is NOT a
collision**, and that is load-bearing rather than incidental: `notes/`
being a real directory is the ordinary shape of a staged deletion, git's
`mkdir` gets `EEXIST` on it and simply walks in, and an invariant broad
enough to refuse there would disarm the entire feature. It is asserted
explicitly (`tests/runner.test.ts`, *THE MUST-NOT-BREAK CASE*).

**The refusal names what is actually in the way**, which for an ancestor
obstruction is the ancestor. Telling the user "cannot restore
`notes/a.md`, a file exists there" when the problem is `notes` sends them
looking at a path where nothing exists at all.

#### The plain shape: the deleted path itself recreated

`git rm a.md` followed by writing a new `a.md` is an ordinary sequence —
delete a note, then start it again — and git reports it as **two rows for
one path**:

```
D  notes/a.md      # the staged deletion
?? notes/a.md      # the new, untracked file
```

The restore would overwrite the new file with HEAD's content. That
content was never committed and never staged, so **no trash of either
kind holds a copy and nothing in git does either** — it is simply gone
(measured against git 2.54.0). That is exactly what the pane must never
do: a destructive action that is not recoverable.

**So the pane refuses rather than preserves.** The row's Reset item is
**withheld entirely** — a collided staged deletion offers an empty menu,
and right-clicking it opens nothing at all. Refusing needs no backup
location, no naming policy, and no new failure mode; every preserving
design invents at least one, for a case the user resolves in one step:
move the new file aside, then Reset. The remedy is what the Notice says,
and it is proven to work (`tests/runner.test.ts`).

**The decision is pure and lives in `menu.ts`** —
`resetCollides(change, status, recreatedPaths)`. It takes the
whole `GitStatus` rather than a boolean, because the collision is a fact
about the status model and not about the row: a single `FileChange`
cannot express "a second row exists for this path". It applies the
invariant over `restoreTouchedPaths(change.path)`, so an untracked row at
a parent collides too — a case where **the pane was displaying the row it
was about to destroy**, since `? notes` is an ordinary untracked row.

#### The check that decides runs at EXECUTION time, and fails closed

There are **four** checks, and only the fourth is the guard. The first
three — `rowMenuItems()` at menu-build time, `runRowAction()` at click
time, and the confirm callback when the modal closes — all read the
pane's **cached** `status` and `recreatedPaths`, and all three fire
*before* the write is even enqueued. A file recreated after the last
refresh is invisible to every one of them:

- while the confirmation modal sits open, or
- while the write waits its turn in the serial queue behind other
  writes.

So the write runs the collision check **itself, inside the queued
write, immediately before the destructive command** —
`refuseUnlessClear()` (`view.ts`), called by `runRestoreStagedDeletion()`
before `restoreStagedDeletionArgs` and by `runReset()` before `resetArgs`
whenever that reset brings a missing file back. `runReset()` decides that
from the disk too, not the cached status: a deleted row is always
checked, and any other row unless its own entry is there right now,
under parent folders that are real folders (a submodule's folder counts
as its entry). The
check runs after the queue has drained ahead of it, against the **live**
filesystem, consulting `recreatedPaths` not at all.
The ancestor walk runs there too: it is one check over the whole path
set, not a leaf check with an extra step bolted on.

The residual gap is the **process-level race** any filesystem has — the
probe and the restore are two `execFile` spawns, so a file created
between them is still destroyed. That is the accepted TOCTOU residual and
closing it absolutely would mean abandoning `restore --worktree`
entirely. It is narrow: it needs a concurrent writer hitting a
millisecond window. Every gap those reviews found was **wider than
that and was not it** — each needed no race at all.

That check is **two signals, not one** — a git probe and a filesystem
`lstat` walk, combined fail-closed by `combineVerdicts()`. Why both, and
why neither alone, is *Two signals: git and the filesystem* below.

The earlier three are **kept, as cheap front-ends rather than as the
guard**. They cost an array scan; they give the *menu* its right shape,
so a collided row offers nothing instead of an item that would refuse;
and they stop the modal from describing its check at all on a row we
already know is collided. The execution-time check is what that sentence
rests on — **and it does not make any outcome unconditional**, which is
why the modal promises none. It says *"It checks that path first, and
stops if it finds anything there"*: a description of what the guard
does, not of what will be true afterwards.

**Two absolutes were tried here first, and the residual falsified both.**
The copy once read *"Nothing is discarded."*, and later *"...if anything
has reappeared at that path, this is cancelled rather than written
over"* — the second promises the refusal always fires, which inside the
residual window it does not: nothing refuses after the restore process
starts, and the entrant is overwritten. **Any wording here that
guarantees a result is false inside a race the code admits it has**; the
working rule is to state the check and let the guard's own Notice speak
when it fires. **The confirm callback stays synchronous** — making it
async would move an early check slightly later without closing anything,
because the write still queues behind it.

**And it FAILS CLOSED.** The combined check yields one of four verdicts
(`CollisionVerdict` in `menu.ts`, every producer pure and tested):

| Verdict | Meaning | Restore |
|---|---|---|
| `clear` | **both** signals succeeded and found nothing | **runs** |
| `collided` | the git probe found a file or directory there | refused |
| `occupied` | the **filesystem** found something git did not report — the case-only collision | refused |
| `unknown` | **either check itself failed** | refused |

`unknown` is the point, and it dominates: if *either* signal is
inconclusive the answer is `unknown` and the restore refuses. An
undetermined answer must never read as safe on the one command in this
pane that destroys an uncommitted file with no trash of any kind behind
it. `clear` is reachable **only** when both signals independently say
nothing is there.

The refusals carry **different** Notice text (`refusalNotice()`), because
the user's remedy differs in each — and because the path they must act on
is not always the row's path:

- *"a new file now exists at that path. Move it aside first"* is
  something they can act on.
- *"`readme.md` already exists on disk, and this filesystem treats those
  as the same file. Move `readme.md` aside first"* names the path the
  user can actually **find**. Naming `Readme.md` — the spelling the
  staged deletion carries and the user never typed — would send them
  looking for a file that is not there under that name.
- *"`notes` exists and is not a folder, so it is in the way. Restoring
  would DELETE `notes`"* names the **ancestor**, which is the only path
  the user can find: there is nothing at `notes/a.md` at all, and naming
  it would read as the pane being broken. The wording states the deletion
  explicitly because that is what git does to it. It is the same message
  whichever signal noticed, since both mean the identical thing.
- *"could not determine whether anything exists at that path or on the
  way to it"* is not actionable, and telling them any of the above when
  this happened sends them hunting for a file that may not exist. The
  wording covers the **way to** the path as well as the path, because the
  walk can fail on an ancestor.

`refusalNotice()` is the **only** place this text is written. Three
sites refuse — click time, confirm time, execution time — and two of
them once hand-wrote their own copy, one of them truncated so it dropped
the *"Move it aside first"* remedy. All three now call the helper, which
is what the helper was for.

The same fail-closed rule applies at the *source*: `probeDeletions()`
puts a path whose probe **failed** into `recreatedPaths`, rather than
letting it drop out of the set — where it was indistinguishable from
"probed fine, found nothing". That field only ever shapes a menu, and a
menu has one way to say no, so it carries no third state; the
`collided`/`unknown` distinction lives at the execution-time check,
which is where it changes what the user is told.

All of this is asserted against the **real git binary** in
`tests/runner.test.ts` (`execution-time collision guard (real git)`):
the file is recreated after every cached check has passed and while the
write sits in the queue, and the assertion is that the user's bytes are
still on disk afterwards. The neighbouring case characterises the same
sequence **without** the guard, so the hazard is measured rather than
assumed.

#### Two signals: git and the filesystem

**Every git-side comparison in this guard is exact, and that is not
enough.** `resetCollides` tests `touched.includes(u.path)` over
`restoreTouchedPaths(change.path)` — the leaf and every ancestor, per the
invariant above. Each comparison is string-equal, and git's own pathspec
matching is case-sensitive under `GIT_LITERAL_PATHSPECS=1`. On a
**case-insensitive filesystem** — the macOS default, where git sets
`core.ignorecase=true` — that exactness is a hole:

```
git rm Readme.md          # staged deletion at Readme.md
echo PRECIOUS > readme.md # note the case

git status --porcelain=v2 -uall
  1 D. ... Readme.md      AND      ? readme.md     # same inode

git ls-files --others -z -- Readme.md
  (empty)                                           # probe says "clear"

git restore --source=HEAD --staged --worktree -- Readme.md
  readme.md is gone; Readme.md holds HEAD's content
```

`Readme.md` and `readme.md` are **the same file** on such a volume, so
the restore destroys the user's bytes — while `status.untracked`'s path
fails `===` and the targeted probe returns empty. Without the filesystem
signal the verdict would be `clear`, not `collided` and not `unknown`,
and the destructive command would run (reproduced end-to-end against git
2.54.0).

**This is materially wider than the accepted TOCTOU residual and is not
it.** The residual needs a millisecond race between two process spawns.
This needs no race, no concurrent writer, and no timing at all: the
colliding file could have existed for a week with the pane fully
refreshed.

**So the guard asks the filesystem as well as git.** `fsOccupancy()`
(`view.ts`) does an `lstat` of `<repoRoot>/<path>`, and the volume
resolves the name in **its own case semantics** — the same resolution
the restore's own `open()` will perform. That is correct on a
case-insensitive volume *and* on a case-sensitive one, without the
plugin having to detect which it is on.

**`lstat`, not `stat` or `existsSync`.** Both of the latter follow
symlinks, so a **dangling symlink** at the path would report "nothing
here" while still occupying the path the restore writes through.

**Both signals are kept; neither subsumes the other.**

| Signal | Sees | Blind to |
|---|---|---|
| `git ls-files --others` | an ignored recreation (no `--exclude-standard`); a **directory** at the leaf, via `collidesWithProbe`'s `path/` prefix rule; a file or symlink at an **ancestor**, since the ancestors are passed as pathspecs | anything whose name differs only in **case** — git's pathspec match is exact, at the ancestors exactly as at the leaf |
| `lstat` walk under the repo root | a case-only occupant at the leaf **or at an ancestor**; a dangling symlink; a symlink at an ancestor, which `stat` would have reported as a harmless directory; anything present that git declines to report | an **ignored** recreation is invisible to git but not to `lstat`, so this direction has no blind spot the probe covers — the probe is kept for the rule it states explicitly and for the ignored case's history |

**Both remain load-bearing**, and this is measured rather than argued:
with `git rm Notes/a.md` and a file at `notes` on a case-insensitive
volume, `ls-files --others -z -- Notes Notes/a.md` returns **empty** —
the ancestor pathspec `Notes` cannot match the entry `notes` — while
`lstat("Notes")` succeeds and reports a non-directory. Only the
filesystem walk refuses there. Removing it fails a test
(`tests/runner.test.ts`, *BOTH signals are load-bearing*).

They are OR-ed with **unknown dominating** (`combineVerdicts()`, pure and
table-tested). `collided` outranks `occupied` when both fire, because
git's answer is the more specific one; `occupied` is reserved for the
case git could not see, which is exactly when its distinct wording is
needed.

**Failure behavior, by kind:**

| What failed | Verdict | Restore |
|---|---|---|
| `lstat` returns `ENOENT` for a component | `clear` from this signal | git's verdict decides |
| `lstat` finds an **ancestor** that is a directory | the walk continues to the next component | the normal case |
| `lstat` finds an **ancestor** that is a file or a symlink | `occupied`, naming the ancestor | **refused** |
| `lstat` returns `ENOTDIR` at the leaf | `occupied` — a parent is not a directory, which is the hazard itself | **refused** |
| `lstat` returns anything else — `EACCES`, `EIO`, `ELOOP` | `unknown` | **refused** |
| repo root unresolved | `unknown` | **refused** |
| the git probe exits non-zero | `unknown` | **refused** |

A permissions error is the case this rule exists for: *"we could not
look"* must never be reported as *"nothing is there"*.

**The same combined check shapes the menu.** `probeDeletions()` runs it
for every deletion, staged or unstaged, during the refresh, so a
case-only or ancestor collision withholds the Reset item rather than
offering one whose modal says there is nothing there to discard and
which the execution-time guard then refuses.

**What a test on a case-sensitive volume can and cannot prove.** The
fixture sets `core.ignorecase=true` explicitly rather than inheriting it
— but **the config alone does not reproduce the hazard**, measured on a
case-sensitive APFS volume. There, `Readme.md` and `readme.md` are two
genuinely different files that coexist; the restore recreates one and
leaves the other untouched, so the user's bytes survive *with or without
the guard*. A test asserting only "the bytes survive" would therefore
pass for the wrong reason on a case-sensitive CI box.
`tests/runner.test.ts` (`case-only collision (real git)`) splits
accordingly: it probes the actual volume, asserts the end-to-end
destruction claim only where the filesystem can express it, and asserts
the **guard's decision** — given something present at the path, it
refuses and names the on-disk spelling — unconditionally.

#### The `?` row is not enough: the recreated file may be IGNORED

**The two-row picture above is only the visible half.** `statusArgs()`
runs `--untracked-files=all` and deliberately **not** `--ignored`, so
when the recreated path matches a `.gitignore` rule git emits the staged
deletion **and no `?` row at all**:

```
.gitignore:  .obsidian/*        # after a negated exception is dropped
git rm --cached .obsidian/app.json
echo PRECIOUS > .obsidian/app.json

git status --porcelain=v2 --branch --untracked-files=all
  => 1 D. ... .obsidian/app.json        # and NOTHING else
```

A guard reading `status.untracked` alone sees nothing, the menu offers
Reset, all three re-checks pass, and the file is overwritten — the same
unrecoverable loss as above, reached through a door the status model
cannot see. A vault `.gitignore` of the shape `.obsidian/*` with negated
exceptions is common, which is what makes this a real hazard rather than
a curiosity (measured against git 2.54.0).

So the collision is read from **two sources, OR-ed**:

1. **`status.untracked`** — the `?` row, free with the status the pane
   already reads. Covers the plain case and nothing else.
2. **`recreatedPaths`** — filled by `probeDeletions()` during each
   refresh, which runs the **same combined check** the execution-time
   guard uses: `worktreeCollisionProbeArgs()` plus the `lstat` walk of
   *Two signals* above. Any verdict but `clear` puts the path in the set.
   **One `git ls-files --others` per chunk of the deduplicated pathspec
   set** — one call in every realistic case — and none at all when there
   are no deletions, staged or unstaged. In a vault an unstaged deletion
   is common, so this runs on many refreshes; *The refresh probe is
   batched* below says what keeps it cheap.

Source 1 is kept rather than replaced: it needs no git call, so the plain
case stays guarded even when the probe has not run yet. (A probe that
**failed** does not rely on this: it joins `recreatedPaths` outright —
see the fail-closed rule above.)

**This pair shapes the MENU, and neither is the guard.** Both are cached
— read before the write is enqueued — so a file recreated after the last
refresh is invisible to both. What authorises the destructive command is
the execution-time check above, and **that** is the one whose
degradation matters. `recreatedPaths` carries no third state because a
menu has one way to say no; the `collided`/`occupied`/`unknown`
distinction lives where it changes what the user is told.

##### The refresh probe is batched

`probeDeletions()` once spawned **one `ls-files` per staged
deletion, serially, on every refresh**. That was correct under the
premise it was written with — a staged deletion is a rare, deliberate
`git rm`, so the fan-out is bounded by something the user did by hand —
and the `/` sweep retired that premise: deleting a 300-note folder in
Obsidian and clicking `/` stages 300 deletions in one click. At ~22 ms
per spawn (measured) the loop cost ~6.6 s, re-paid on every refresh.
`RefreshScheduler` coalesces, so refreshes do not pile up, but the pane
paints stale rows for the duration.

`ls-files` accepts any number of pathspecs, so it is now **one spawn per
chunk of a deduplicated pathspec set** — and that set is chunked only by
the argv budget below, so in every realistic case it is a single spawn.
Each row contributes its leaf and every ancestor that is not an ordinary
directory on disk (`probePathspecs`); ancestors are shared between
siblings, so the deduplicated list is far smaller than rows × depth.

**A real directory is never named.** Without `--exclude-standard`,
`ls-files --others -- notes` lists every untracked *and ignored* file
under `notes`. For a top-level folder holding a `node_modules`, that is
tens of thousands of paths on every refresh, and past the runner's
output cap the probe fails and fails closed, withholding every Reset.
Naming the directory buys nothing: it cannot be in the way, and the
only entries under it that matter — those beneath the leaf — the leaf's
own pathspec already asks for. An ancestor that is absent, a file, a
symlink, or could not be checked stays in. The `lstat` walk re-checks
every ancestor live after the probe, so a directory replaced by a file
in between is still caught.

**The count is per chunk, not per refresh** — stating it as a flat "one
call" would be an overstatement. Each row then reads its own
answer out of the single result set (`probeVerdictFromSet`), and every
rule there is keyed on that row's own path and its own ancestors, so one
row's entries cannot be misattributed to another's.

**The argv limit is handled by a conservative fixed budget**, not by
probing the platform: `chunkPathspecs()` splits the list at **128 KiB**
of UTF-8 path bytes. macOS `ARG_MAX` is 1 MiB and Linux's is typically
2 MiB, but that budget also covers the environment block and the pointer
array, and it is a limit of the `execve` the runner performs rather than
anything this module can observe. An extra spawn per 128 KiB costs
~22 ms; an `E2BIG` would surface as a mysterious refresh failure. The
300-deletion case is a few tens of KiB, so it fits in a single chunk —
**one spawn where it used to be 300**. A set large enough to exceed
128 KiB of path bytes gets one spawn per chunk instead, which is the
only case where the count is above one. A single path longer than the
budget gets its own chunk rather than being dropped: probing less than
we were asked to is the one outcome a guard like this cannot afford.

**The execution-time guard is deliberately NOT batched.** It runs for one
action on one row, so it has no fan-out to amortise — it passes that
row's leaf and ancestors and nothing else.

##### Why the probe, and NOT `--ignored` on `statusArgs()`

Widening the status call is the obvious fix and it **cannot work**. Both
spellings were measured against git 2.54.0:

- `--ignored=traditional` recurses into ignored directories and emits a
  row per file — `node_modules/**`, `build/**`, thousands of them.
- `--ignored=matching` **collapses a wholly-ignored directory to a single
  `! build/` record naming no files at all.**

The collapse is fatal, not merely lossy. For a staged deletion at
`build/tracked.md`, status reports `! build/` **whether the recreated
file is `build/tracked.md` or an unrelated `build/other.md`** — the safe
and the destructive case are *indistinguishable*. A prefix rule over that
record refuses safe restores; a path rule misses destructive ones.
**git's ignore reporting is not path-addressable; `ls-files` is.**

`statusArgs()` therefore stays unchanged, and **no ignored entry ever
reaches the pane** — two independent guarantees, both asserted against
real git in `tests/runner.test.ts`: git is never asked for them, and
`parseStatus` drops every `!` record regardless.

##### `--exclude-standard` is deliberately absent from the probe

`untrackedListArgs()` passes it and is right to: there "untracked" means
*reviewable dirt*, and an ignored file is not dirt. The probe asks a
different question — *would the restore overwrite something* — and
`git restore --source=HEAD --staged --worktree` overwrites an ignored
file exactly as happily as a listed one. **Adding the flag back re-opens
the data-loss bug**, which is why `tests/commands.test.ts` pins its
absence. The builder takes a **path list** rather than one path, because
both callers pass several: the execution-time guard passes the leaf and
its ancestors that are not directories, and the refresh probe passes the
union across every deleted row, staged or unstaged.

##### A directory at the path counts too — and the same fact is what makes ancestors safe

`git ls-files --others` names the files *inside* a directory, never the
directory itself — probing `notes/a.md` returns `notes/a.md/inner.txt`.
`collidesWithProbe()` therefore matches the `path/` prefix as well as the
exact path, so a directory created where the deleted file was is a
collision like any other.

**That same fact is what keeps the ancestor rule from firing on an
ordinary folder.** Because `ls-files` never reports a plain directory
under its own name, an ancestor coming back as `notes` can only be a
*file* or a *symlink* — something the restore would unlink. A normal
`notes/` shows up only through its untracked contents (`notes/other.md`),
which the ancestor rule ignores. So the probe's ancestor check needs no
"is it a directory?" test of its own; git's output shape supplies it.
The `lstat` walk does test it explicitly, because `lstat` reports
everything.

##### The probe runs in the refresh, not at the check-sites

`probeDeletions()` fills `recreatedPaths` inside `refresh()`, under
the same `configGeneration` guard as the status read, so **all three
check-sites stay synchronous**. `showRowMenu()` returns a boolean the
keyboard entrance uses to decide whether it consumed the key, and the
confirm callback has nowhere to await; an async probe at those points
would also open a fresh race rather than close one.

### The staged deletion is the one row with no file of its own on disk

Every other row kind names a file the user can see; this one names a file
git is holding for them in HEAD. **A file may nevertheless sit at that
path** — recreated, or an occupied ancestor — but it is not *this row's*
file: it is the collision above, and the answer to it is to refuse, never
to route it anywhere.

So this is also the one row that must **never** reach the vault/Electron
dispatch. Its Reset touches no `TFile`, no trash of either kind, and no
Electron `shell`; `view.ts` short-circuits it in `runRowAction()` before
the `indexedEntryAt()` lookup, not merely inside the callback. That
lookup exists only to pick which trash the modal names, and there is no
trash in this reset at all — nothing is being deleted, so the confirm
copy is indexing-independent as a result. **The short-circuit holds even
in the collision case**, which is exactly why it must be structural: a
recreated file at the path would otherwise make `indexedEntryAt()`
return something, and an answer is not a reason to trash it.

## The open-note icons

**Open note** is reachable three ways: the row context menu, a per-row
icon, and an icon in the diff header. All three open through the ONE
`openNote(path)`, so the mechanism switch — indexed → a tab, otherwise
Electron `shell` — is identical everywhere and cannot drift.

**Availability is three rules, not one, and the difference is
deliberate.** Collapsing them "for consistency" reintroduces the bug the
third one exists to prevent:

| Surface | Gate | Why this one |
|---|---|---|
| Working-tree row | `rowOpenable(change)` — i.e. whatever `rowMenuItems` offers | The icon and the menu must never disagree about the same row |
| Commit-detail row | `commitRowOpenable(file, existsOnDisk(path))` | A commit row names the file **as it was in that commit**; the row's kind describes the past, so only present existence can say whether there is anything to open |
| Diff header | `existsOnDisk(path)` | It paints for working-tree *and* commit diffs and receives only a path — no `FileChange` to ask |

`existsOnDisk` is `fs.existsSync` against the repo root, not a vault
lookup: it must answer for paths outside the vault, must be synchronous
to sit in a paint loop, and does not test `isFile()` because the menu
already offers Open on anything `git status` lists — a directory row is
handed to `shell.openPath` on both sides rather than being stricter on
one.

**None of the three consults the vault.** A path that does not map into
the vault still gets its icon; the mapping only chooses the mechanism.
The row icon is revealed on hover or `:focus-visible` — the filename
column cannot afford a second always-visible control at the rail's floor
— and the diff header's is always visible, because that header spans the
pane.

**On a working-tree row the context menu is a second route to Open; on a
commit-detail row it is not.** Commit rows bind no `contextmenu` handler
(they carry action `"none"` and no other controls), so there the
hover/`:focus-visible` icon is the ONLY way to open the file. That is
worth knowing before anyone hides it further or argues the reveal is
harmless because "the menu is always there" — on that surface it is not.
Keyboard reach is by Tab to the button; commit rows are outside the
arrow walk (`navRows` is empty while a commit's detail shows).

## The keyboard cursor bar

The rail's keyboard cursor paints on **every** row it is on, folder rows
included, and it is **dimmed while the rail is unfocused, full-strength
while focused**. It was once drawn only under `:focus-visible`, which was
survivable for a file cursor — the selected row keeps its own background,
so the position was still legible — and not for a folder cursor, which
has no second indicator: clicking anywhere outside the rail lost the
user's place entirely.

Both states must stay VISIBLE and stay DISTINGUISHABLE from each other:
the failure being fixed is "I cannot find my cursor", and the focused
/unfocused distinction is what tells the user whether typing will reach
the rail. The bar is an inset `box-shadow`, so a selected row's own
background and text styling remain visible underneath it.

## Word-level highlighting in diffs

`git diff` reports which LINES changed, and in a Markdown vault a line is a
whole paragraph. Left alone, a one-word edit shows as the full paragraph
in red, then again in green, with nothing pointing at the word. So the
pane marks the changed words inside a replaced line with a stronger tint
(`.dgit-word--add` / `.dgit-word--del`, 0.35 against the line's 0.12).
It applies to every diff the pane shows — working tree, staged, and
history — because they share `renderDiffBody`.

**It is presentation only.** The `git diff` invocation, the parsed line
model, the +/− stats and the 5,000-line truncation are all unchanged;
`annotateWordDiff` (`src/word-diff.ts`) only adds optional `segments` to
lines it can pair, and a line without them renders exactly as it did
before. Git's own `--word-diff` was rejected because it replaces the line
format the pane, its stats and its truncation are built on.

**Which lines get marked.** Within a hunk, a run of removed lines
immediately followed by a run of added lines is a replacement block; the
i-th removed line pairs with the i-th added line. Surplus lines on either
side, pure additions, pure deletions and context lines are never marked —
the line tint already says everything. A pair is then diffed by token
(words, whitespace runs, emoji sequences, single other characters;
Unicode-aware, so accented and Cyrillic prose splits on words, not
letters), and stays **plain** when any of these hold:

| Condition | Why |
|---|---|
| The two lines are identical (only the no-newline marker differs) | Nothing to mark |
| Similarity — 2 × unchanged characters ÷ (len A + len B) — is below **0.5** | A mostly rewritten line marked everywhere is noisier than the line tint |
| tokens(A) × tokens(B) exceeds **1,000,000** | Bounds time and memory per pair. A ~1,360-character paragraph is ~520 tokens a side (~274k), well inside; a minified blob is not |
| The diff's search work so far (Myers steps plus table cells, summed over every pair) cannot afford this pair within **50,000,000** | Bounds the whole diff, not just one pair: 2,500 reordered-word paragraphs stalled the pane ~5.5 s on the per-pair cap alone. Spent in pair order, so this pair **and every later one** render plain. Realistic prose edits spend ~1.5M for 2,500 pairs and are never cut |

The search is Myers' shortest-edit algorithm, falling back to a plain
LCS table (tokens(A) × tokens(B) cells) when Myers' own work would exceed
that; both find a longest common subsequence, so the fallback changes cost,
never the result. "Search work" in the table above counts both.

A whitespace token between two changed tokens is folded into the change,
so a replaced phrase reads as one highlight rather than a stutter.

**Marking can be one-sided.** A side whose tokens are all in the common
subsequence gets no highlight even when its partner does: a word inserted
into a paragraph marks the inserted word on the green line and leaves the
red line plain; a pure deletion is the mirror. That is the expected
result, not a dropped pair.

**Granularity is the word, deliberately.** On an edit like `Martha` →
`Marta`, character-level marking would highlight a lone `h` on one side
and nothing on the other; marking the whole word is what the eye finds.

**Known limit: unspaced scripts.** Chinese and Japanese text with no
spaces tokenizes as one long word-run, so an edit inside it marks the
whole run or, more often, falls below the similarity floor and stays
plain. Correct, just less useful there.

## Unstaging on an unborn branch

A repo with no commits yet has no `HEAD` to restore from, so the normal
unstage — `git restore --staged` — simply fails there. Both write entry
points (`executeGitWrite` for a row, `executeGitPathsWrite` for a folder
set) therefore run the same fallback protocol, `executeWithUnbornFallback`
in `write.ts`: run the restore; if an **unstage** fails with git's
unborn-HEAD text, probe `git rev-parse --verify HEAD`; and only if that
probe ran normally and **exited 1** fall back to `git rm --cached`.

**The probe is the guard, not the error string.** `rm --cached` on a
*born* branch would stage a deletion rather than unstage a file, so the
message match alone must never reroute a write. Every operational
ambiguity — the probe erroring, timing out, or exiting anything other
than 1 — preserves the original restore failure and reports it. Anything
that changes the fallback's admission rule belongs at the probe.

**The unborn-HEAD message is matched in two spellings, and that is not
redundancy.** git 2.54 quotes the ref (`fatal: could not resolve 'HEAD'`);
earlier versions do not (`fatal: could not resolve HEAD`). Both are in
use, so `isUnbornHeadMessage()` (`runner.ts`) accepts either — do not
"simplify" it to a single literal, which is precisely how the match came
to return false when git was upgraded under it and the fallback silently
stopped firing. The match is otherwise deliberately narrow: `HEAD` must
be the whole of what git could not resolve, so neither a HEAD-prefixed
revision (`could not resolve HEAD~3`, a born-branch failure) nor the
different unknown-revision text `git reset HEAD <path>` prints on an
unborn branch (`fatal: ambiguous argument 'HEAD': …`) is admitted.

The sibling matchers in `log.ts` (`isEmptyHistoryMessage`) and the
`not a git repository` check in `runner.ts` key on phrases that fall
outside git's quoted portion, so the 2.54 quoting change does not reach
them.

## Public runtime API

The plugin instance exposes a small API for other plugins and for scripts
run through `obsidian eval` (for example
`app.plugins.plugins["better-git"].stagePaths([...])`). It is resolved by
presence-check on the instance, never by import. **Names and shapes are a
contract**: change them only with a major version bump. Paths cross it
**vault-relative** in both directions; the repo mapping stays this
plugin's business.

| Member | What it does |
|---|---|
| `setPendingCommitMessage(message)` | Hands the commit box a message (below). Returns nothing. |
| `stagePaths(paths)` | `git add` on those paths through the hardened runner. Never commits, never pushes. Resolves `{ ok, message }`. |
| `reviewNumstat(paths)` | Resolves `{ additions, deletions, dirty }` for those paths, or `null` when there is no repository to ask. |
| command `better-git:open-git` | Reveals the pane, opening it in a new tab if none exists. |
| workspace event `better-git:commit` | Fired after a **successful** commit only, with no payload — listeners re-ask git for the truth. Not fired for a failed or timed-out commit, nor for push, nor for a pull (clicked or automatic) that brings commits in. |

All three methods resolve the repository exactly as the view does: probe
the vault folder and take whatever root `git rev-parse --show-toplevel`
reports.

### `setPendingCommitMessage()`

The message is stored on the plugin and applied by the pane's commit bar
(`applyPrefill()` in `review.ts`, pure and tested). It **fills an EMPTY
box** (whitespace-only counts as empty), or **REPLACES the last message
this pane itself applied** while the box still matches it byte-for-byte —
the user has not touched it. Text the user typed or edited is never
clobbered, and in that case the pending message is **discarded**, not
held, so a stale message cannot pop into the box at some unrelated later
render.

The replace half is what lets a revision land: a caller may hand over a
rewritten message while the first one still fills the box, and an
empty-only rule would consume-then-refuse it — the revision silently
dropped while the caller believed it succeeded.

**Timing.** The commit bar exists only while at least one file is staged.
If a bar is on screen the message applies immediately; otherwise it waits
on the plugin and applies when a bar next renders. A second call before
then replaces the first. After a successful commit the applied message is
spent: the next handoff keys off the box as the user left it.

### `stagePaths()`

**It fails on any dropped path, total or partial.** `mapToRepo()` returns
only its successes, so a caller looking at the result alone cannot
distinguish an empty answer from an empty request, nor a full mapping
from a partial one. That is how the method once came to return
`{ok: true}` after staging nothing. `unmappedPaths()` (`review.ts`, pure
and tested) makes the drop visible, and the method reports `{ok: false}`
with the offending paths and stages nothing. With no repository it
reports `{ok: false, message: "This vault is not inside a git
repository."}`; a failing `git add` reports git's message. An empty path
list is `{ok: true}`.

### `reviewNumstat()`

Line counts are `git diff HEAD --numstat` over the tracked paths and a
`--no-index` numstat against the null device for each untracked one, so an
untracked file counts as all additions. On an unborn branch (no `HEAD`)
the tracked half is skipped. `dirty` lists, vault-relative, the requested
paths that have any change; binary changes count as dirty with 0/0 lines.

`git ls-files --others --exclude-standard` is the one authority on
"untracked and not ignored", and it governs both halves: an **ignored**
path is never reported dirty, so a caller that feeds `dirty` back into
`stagePaths()` never hands `git add` an ignored path (which `git add`
refuses).

The asymmetry with `stagePaths()` is deliberate: dropping a path outside
the repository is the right disposition for a *read* that reports dirt,
and the wrong one for a *write* acting on a set the caller named.

## Refresh channels

Vault events (`vault.on("modify" | "create" | "delete" | "rename")`)
only fire for files **Obsidian indexes**. A change to `.obsidian/**`
therefore reaches the pane through the git-dir `fs.watch` or the
window-focus / visibilitychange backstop, never through `vault.on`. All
of them feed one debounced scheduler (`RefreshScheduler`, `watcher.ts`).

Every write — stage, unstage, reset, remove, commit, pull, push — runs
one at a time through a serial queue, and is never optimistic: after
it finishes the pane re-reads git and re-renders the truth.

## Pull, fetch and the automatic switches

The header's upstream group shows `↑N` / `↓N`, then **Pull** and **Push**.
Push is unchanged: a bare `git push`, enabled when there is something
ahead. Everything below is about the other direction.

### Pull only fast-forwards

**No pull from this pane — clicked or automatic — can start a rebase,
leave a conflict, or touch uncommitted work.** A clicked pull cannot
merge either. The one exception is the automatic pull on a **diverged**
branch, which merges through the guarded path described in *Automatic
merge* below — and even that ends in the fast-forward described here. A
pull is two commands, `fetchArgs()` then `fastForwardArgs()`
(`commands.ts`):

```
git fetch
git -c pull.twohead=ort --config-env=branch.<name>.mergeoptions=BETTER_GIT_EMPTY \
    merge --ff-only --no-autostash --no-overwrite-ignore --no-squash @{upstream}
```

It is deliberately **not `git pull`**, and each part closes one way a
pull could cost the user something:

| Choice | Without it |
|---|---|
| `merge`, not `pull` | `pull.rebase=true` can make a pull a rebase; `merge` cannot rebase. And `pull` does not accept `--no-overwrite-ignore` |
| `--ff-only` | a diverged branch is merged |
| `--no-autostash` | `merge.autoStash=true` stashes uncommitted edits, fast-forwards, and re-applies the stash — and the re-apply can conflict |
| `--no-overwrite-ignore` | an untracked file that is **ignored** is silently replaced when an incoming commit adds one at its path, and nothing holds the old bytes |
| `--no-squash` | a `--squash` in the branch's merge options changes the files and leaves `HEAD` where it was |
| the two config overrides | see below |

**`--ff-only` is not the last word, which is what the config overrides
are for.** A merge *strategy* that cannot fast-forward (`ours`) makes git
drop `--ff-only` and write a real merge commit — one that discards the
upstream's change — and exit 0 (measured on git 2.56). A strategy can
arrive from `pull.twohead` or from `branch.<name>.mergeoptions`, and one
given on the command line only adds to the list. So both sources are
overridden for this one command: the default strategy is named outright,
and the branch's merge options are emptied. The second uses
`--config-env` rather than `-c` because a branch name may contain `=`,
which `-c` splits on; the runner sets `BETTER_GIT_EMPTY` to the empty
string for it to point at.

**And "pulled" is not taken on git's exit code.** After the merge,
`executeFastForward()` checks that `HEAD` is the upstream commit; anything
else that exited 0 is reported as a failure. The overrides are what stop
the known ways of getting there; the check is for the unknown ones.

What that leaves is a fast-forward, which moves the branch to commits
that already contain everything local. Git refuses it, changing nothing,
in the three cases where it would lose something: an uncommitted edit to
a file the incoming commits change, an untracked file where they add one,
and — only because of `--no-overwrite-ignore` — an ignored file where
they add one. That third case is real in a vault: a file ignored on this
machine (in `.git/info/exclude` or a global excludes file) but committed
from another.

`tests/sync.test.ts` runs all of this against the real git binary:

- each of the three refusals, asserting the user's bytes and `HEAD`;
- the merge command **by itself** on a diverged branch, under
  `merge.ff=false`, `pull.twohead=ours` and hostile merge options,
  asserting it fails with a clean tree and no `MERGE_HEAD`. (The
  diverged tests that go through `executePull()` never reach the merge —
  status answers first — so they cannot show the flag matters; these
  can.)
- a strictly-behind branch under each config that defeats `--ff-only`,
  asserting a plain fast-forward to the upstream commit;
- two companions that run the unguarded command and show the damage: a
  plain `git pull --ff-only` destroying the ignored file, and a plain
  `merge --ff-only` under `pull.twohead=ours` producing a merge commit.

**The merge gets the long timeout** (`SLOW_TIMEOUT_MS`), though it
crosses no network. It writes the working tree and runs hooks and
filters, and a git killed partway through leaves files half-updated with
`HEAD` unmoved — a state every later pull refuses. No timeout makes
killing a checkout safe; the long one makes it rare, and the Notice for
it says the pull may have stopped partway.

This differs on purpose from Push, whose benchmark is "exactly what your
own `git push` would do". A plain `git pull` can leave the repository
mid-merge, and the pane has no abort or continue control, so the user
would be stranded in a state only a terminal can finish.

**A diverged branch is reported, not resolved** — and decided from the
repository, never from git's prose. `executePull()` (`write.ts`) fetches;
if the fetch fails, that failure is the whole answer, because the counts
in hand are stale and calling the branch diverged or up to date on them
would be a guess. Otherwise `executeFastForward()` reads status: nothing
behind is *already up to date*, ahead-and-behind is *diverged*, and only
strictly behind attempts the merge. Git has reworded its
cannot-fast-forward message between versions (the same trap as the
unborn-`HEAD` text below), so the message is never matched. The diverged
Notice says both sides moved, that nothing was changed, and to merge or
rebase in a terminal.

**Pull is enabled whenever there is an upstream to pull from**, not only
when `↓N` is showing (`pullState()`). The count is only as fresh as the
last fetch, and someone who knows the remote just moved must be able to
pull now. It is disabled with no upstream, and when the upstream branch
is gone.

### Background fetch

While the pane is open and **Fetch in the background** is on (the
default), `maybeSync()` (`view.ts`) runs a bare `git fetch`:

- once the first status shows the branch has an upstream;
- when the window regains focus, at most once a minute;
- every five minutes otherwise.

It is skipped when the branch has no upstream and while a commit, pull or
push is running. It is also skipped while the window is hidden (minimized,
on another Space, covered) — unless automatic pull or push is on
(`syncWhileHidden()`): a bare fetch only refreshes counts nobody is
looking at, but an automatic sync is the point, and an Obsidian left in
the background is exactly when other tools commit to the vault. The gap is measured from
when the last fetch **started**, so a failing fetch waits like any other
rather than retrying at once.

**The background fetch is the one git command that runs outside the
serial write queue.** It moves remote-tracking refs and nothing a queued
write reads, and it can hang for as long as the network likes — an
unreachable remote, an SSH agent waiting for a touch. Inside the queue,
every Stage and Commit clicked meanwhile would wait behind a fetch nobody
asked for. The cost is that a Pull or Push clicked during one can
occasionally fail on a ref lock; the Notice carries git's message and a
second click works.

**A failed background fetch raises no Notice** — being offline is
ordinary, and a Notice every five minutes is not. Instead the header
shows `fetch failed`, with git's message in its tooltip, until a fetch
succeeds — a background one, or a clicked Pull's own (a `PullOutcome`
says which half failed, so a Pull refused at the merge still clears it); otherwise an unreachable remote would leave the pane reading
"up to date" with nothing to say the count is stale.

Fetch moves remote-tracking refs and nothing else. It is on by default
for that reason. The reason to turn it off is credentials that ask for a
touch or a passphrase on every use — and with automatic pull or push on,
they are asked while Obsidian is in the background too, up to three
times a cycle (fetch, dry run, push): the runner sets
`GIT_TERMINAL_PROMPT=0`, which stops git's own prompt but not an SSH
agent's or a credential helper's.

### Automatic pull

Off by default, and it acts only while background fetch is on — without a
fetch there is nothing new to pull. After a successful background fetch,
a queued operation re-reads status and runs `executeFastForward()` — the
same second half a clicked Pull runs, with no second fetch — only if
`autoSyncAction()` (`write.ts`) says `pull`: an upstream, **behind and
not ahead**, and no conflicted rows. Ahead **and** behind, it says
`merge` instead; see *Automatic merge* below.

The status is re-read there, rather than taken from the pane, because
the pane's cached status predates the fetch.

When an automatic pull or merge is refused, it says so in a Notice
prefixed `Auto-pull` **once** (`lastAutoPullFailure`), then retries
quietly on each later fetch. It speaks again if the reason changes, or if
the same refusal returns after a fetch on which there was nothing to
pull or merge. A successful one says `Pulled from <upstream>`, or
`Merged <upstream> automatically`.

One thing a fast-forward does do is rewrite files under a running
Obsidian. Obsidian reloads a note changed on disk, so this is the same
event as any other external edit — but it is why the switch is opt-in.

### Automatic push

Off by default. It pushes at two moments, both through the ordinary
`runPush()` — same queue, same button state, same Notices:

- **On the background clock.** After each successful background fetch,
  the same queued step that decides on auto-pull re-reads status, and
  `autoSyncAction()` says `push` when the branch is **ahead and not
  behind**, with an upstream git does not report gone and no conflicted
  rows. The push is then requested after that step, in its own queue slot
  (`maybeSync()`); a commit or pull the user started meanwhile holds the
  button state, the push does nothing, and the next fetch asks again.
  Whoever made the commits — the pane, a terminal, an agent — they are
  pushed. It needs background fetch on: the fetch is what makes the
  behind count fresh enough to know the push will not be rejected.
- **Right after a successful commit made in the pane**, `runCommit()`
  pushes if `shouldAutoPush()` allows it: the branch has an upstream and
  git does not already report it gone. This needs no fetch, and does not
  wait for the clock.

An earlier version pushed only after the pane's own commits. In a vault
that agents commit to, that left the branch ahead indefinitely, until
something else pushed to the remote and the branch diverged — at which
point neither switch could act, silently.

With the upstream gone, a clicked Push recreates the remote branch; doing
that unasked would be a surprise, so neither automatic push does.

**So the automatic push does a dry run first.** `shouldAutoPush()` only
knows what git knows, and that is not enough: the pane's fetch does not
prune (deleting refs unasked is its own surprise), so after a branch is
deleted on the remote — a merged pull request, typically — the tracking
ref survives and status still reads in sync. Inside the queued push,
before `git push`, the automatic path runs `git push --dry-run
--porcelain` and `branchesPushWouldCreate()` (`write.ts`) reads it for
git's `*` flag, a ref the push would **create**:

| The dry run says | Automatic push |
|---|---|
| it would create no branch | pushes |
| it would create a branch | **does not push**; a Notice names the branch, says pushing would create it, and to click Push if that is wanted |
| it failed (unreachable, rejected, timed out) | **does not push**; the same failure Notice a push would raise |

It asks the push itself rather than looking up the upstream because the
two can differ: under `push.default=current`, `remote.pushDefault` or a
`pushurl`, the branch a push writes is not the one the branch tracks,
and a check on the upstream says "exists" while the push recreates
something else. A failed dry run stops the push rather than falling
through to it, because "could not ask, pushed anyway" is exactly how a
branch comes back on a flaky connection.

This costs one extra round trip per automatic push, and a `pre-push`
hook runs for the dry run as well as the push. A clicked Push never asks.
The dry run and the push are two commands, so a branch deleted in the
instant between them is still recreated; that is the same accepted
process-level race as the restore guard above.

A push the remote rejects (it has commits you lack, newer than the last
fetch) fails with git's message exactly as a click would. Failures of
either automatic push — rejected, unreachable, timed out, or stopped by
the dry run — are prefixed `Auto-push:`. The push after a commit says its
failure every time, like a click. The scheduled push differs in three
ways, all because nobody is waiting on it:

- **No progress Notice.** It still flips the Push button to "Pushing…".
  Success says `Auto-pushed` (not "to <upstream>": under
  `remote.pushDefault` or `push.default=current` the push may write
  somewhere else).
- **Each failure is said once** (`lastAutoPushFailure`), and said again
  only when the message changes, or once the branch has been seen with
  nothing to push or a push has succeeded — a failure that comes back
  after that is news.
- **The same commits are not retried every five minutes.** The queued
  step records HEAD and the upstream (`headAndUpstreamArgs()`) for each
  scheduled attempt; `scheduledPushDue()` asks for another only when
  either has moved, or after `AUTO_PUSH_RETRY_MS` (30 minutes). A push
  that fails for a reason that will not fix itself — a rejecting hook, a
  branch the dry run will not recreate, credentials that need a touch —
  would otherwise run its round trips on every fetch.

A scheduled push holds the write queue and the button state like any
push: up to two `SLOW_TIMEOUT_MS` budgets (dry run, then push) during
which Commit, Pull and Push are disabled and Stage waits. That is the
price of running it through the one Push path rather than a second,
unqueued one.

### Automatic merge

Ahead **and** behind, with automatic pull on, `autoSyncAction()` says
`merge`, and the queued step runs `executeAutoMerge()` (`write.ts`). It
was added on 2026-12-12 at the owner's request. In a vault that agents
commit to, both sides moving within one fetch interval is ordinary, and
an automatic sync that stopped there stalled for good until someone
opened a terminal.

It merges only what git can merge without a conflict, and it never
touches anything uncommitted:

0. **`merge.verifySignatures` on → it stands aside** (`Auto-pull: merge
   stopped`). A real merge would check the incoming commits' signatures;
   `merge-tree` checks nothing.
1. **`merge-tree --write-tree`** (`mergeTreeArgs()`) merges HEAD and the
   upstream **in memory**: it writes a tree to the object store and
   touches no file, index entry or ref. **A conflict is its exit code,
   1**, not the list of conflicted paths: some conflicts — a directory
   renamed (split) on one side and added to on the other — list no path
   at all, and a list-only reading would commit and push them. Exit 1
   ends it here; the paths, if git names any, go in an `Auto-pull paused`
   Notice. Nothing has changed, and resolving it is the user's.
2. **The paths the merge would change** (`changedPathsArgs()`, HEAD to the
   merged tree) are checked against everything status reports as
   uncommitted — staged, unstaged, untracked, conflicted, both sides of a
   rename (`uncommittedPaths()`, `pathsInTheWay()`), compared without
   regard to case and counting a file against a directory of the same
   name either way round. Any overlap ends it here, with an `Auto-pull
   waiting` Notice naming them. This is a pre-check, not the guard (that
   is step 5); it keeps a merge that will be refused from writing and
   signing a commit first.
3. **`commit-tree`** (`commitTreeArgs()`) writes the merge commit, with
   HEAD and the upstream as parents and the message `Merge
   remote-tracking branch '<upstream>'`, plus a line saying Better Git
   merged it automatically. `commit-tree` is plumbing and does **not**
   read `commit.gpgSign` as `git commit` does, so the setting is read
   (`signCommitsArgs()`, `--type=bool`, includes followed) and `-S` passed
   when it is true. A value git cannot read stops the merge, as it would
   stop `git commit`, rather than produce an unsigned commit. Commit hooks
   (`pre-commit`, `commit-msg`) do not run for it; `post-merge` does,
   from step 5.
4. **HEAD is read again** and must still be the commit the merge was
   built on. The fast-forward only needs the merge commit to descend from
   HEAD, so if a tool moved HEAD **back** meanwhile (`git reset HEAD~1`)
   it would still succeed — and quietly restore, and then push, the
   commit that tool had just dropped. Step 3 can wait minutes on a
   signing prompt, which is why HEAD is not trusted from step 1.
5. **The branch fast-forwards onto the merge commit** through
   `fastForwardArgs(headRef, mergeCommit)` — the same guarded command a
   pull runs, with every flag in the table above. That is the final
   guard: git refuses, changing nothing, if the update would overwrite
   anything uncommitted or an ignored file, and it carries every
   unrelated staged and unstaged change through untouched. A plain
   `git merge` is not used because it refuses outright while **anything**
   is staged — in a vault that tools write to, most of the time.
   Afterwards HEAD must be the merge commit, or it is reported as a
   failure.

What remains is the instant between steps 4 and 5; a HEAD moved
forward in it makes the fast-forward refuse. A refused attempt leaves at
most an unreferenced commit object, which git collects in time.

**A merge that did not go through is not repeated as is.** The view
remembers HEAD and the upstream it saw (`lastRefusedMerge`) and tries
again only when one of them changes, or after `AUTO_PUSH_RETRY_MS`.
When the refusal was uncommitted paths in the way, it also tries again
as soon as those paths change; for any other refusal they are not part
of the key, because in a vault that is always being edited they change
on every fetch. Without that, a merge the pre-check cannot
foresee being refused — an ignored file at an incoming path, a merge in
progress, a held `index.lock` — would write and **sign** a new commit on
every fetch, which with a signing key that asks for a touch is a prompt
every five minutes. The bookkeeping clears once the branch is no longer
diverged.

After a successful merge the branch is only ahead, so with automatic
push on the same cycle pushes it (`claimScheduledPush()`), rather than
waiting five minutes.

A **clicked** Pull on a diverged branch still refuses, as above: a click
means "bring me what is there", not "make a merge commit on my behalf".

### A diverged branch with only auto-push on

With automatic push on and automatic pull off, nothing may merge, so
`autoSyncAction()` says `diverged`: a fast-forward is impossible and the
remote would reject the push. That case raises a Notice — `Auto-push
paused`, naming the upstream and both counts and suggesting Pull
automatically or a merge in a terminal — **once per diverged spell**
(`divergedNoticeFor`), not on every fetch or every new commit. Once the
branch is no longer diverged the bookkeeping clears, so a later
divergence is news again.

### Only while the pane is open

All of this lives on the view. With no Git pane open nothing fetches,
pulls or pushes, and a background fetch still running when the pane
closes does nothing further when it returns. Two Git panes open on one vault each keep their own
clock and queue, so both fetch, both may announce the same pull, both may
raise the diverged Notice, and both may push — one of those pushes can
then fail on a ref lock.

## What the plugin stores

Two things. The three switches above are in the plugin's `data.json`
(`settings.ts`; `main.ts` loads and saves — its `settings` field and
`updateSettings()` are reachable on the plugin instance but are **not**
part of the public API contract above). The file is written the first
time a switch is changed, so an install that never opens the settings tab
has none, and `parseSettings()` honours only real booleans under the
three known keys. The two rail widths and whether the commit list is open
are kept in Obsidian's local storage for the vault
(`App#saveLocalStorage` / `loadLocalStorage`, which scope each key to the
vault, so the keys `dgit-sidebar-width`, `dgit-detail-width` and
`dgit-list-open` carry no vault name). Versions before 1.1.1 kept them in
plain `localStorage` under vault-suffixed keys; those are not migrated
(reading them would mean touching `localStorage` again), so updating
resets the rail widths and the list's open/closed state to their defaults
once. Everything else is read from git on
each refresh.

The settings tab is declarative: Obsidian renders it from
`getSettingDefinitions()` (a table of rows, `SETTING_ROWS` in `main.ts`),
which also puts the three switches in Obsidian's settings search. Its
`getControlValue` / `setControlValue` read `settings` and write through
`updateSettings()`. Auto-pull's row is disabled while background fetch is
off, and changing background fetch re-checks that with
`refreshDomState()`. That API is why the manifest's `minAppVersion` is
1.13.0: the directory's scanner rejects a 1.13 call under a lower
`minAppVersion` even behind `requireApiVersion()`, which is what failed
the review of 1.1.2. There is no `display()`. `versions.json` still
records 1.1.2 and earlier as running on 1.12.7.

## Boundaries

**Four files import from `obsidian`** — `main.ts`, `view.ts`,
`confirm.ts` and `host.ts` — for different reasons:

- `main.ts` is the composition root (`Plugin` lifecycle,
  `FileSystemAdapter`, `WorkspaceLeaf`), the settings tab, and the public
  runtime API.
- `view.ts` is the only file that touches the vault, workspace, or file
  manager **to act on user data** — the constraint that actually matters
  for write safety.
- `confirm.ts` subclasses `Modal` for the destructive-action dialog.
- `host.ts` imports `App` as a **type only**, so it contributes no
  runtime dependency.

`runner.ts` is the only file that runs git. Decidable logic lives as pure
functions in `menu.ts`, `groups.ts`, `review.ts`, `settings.ts`,
`status.ts` and `write.ts`, and is table-tested without mocking the shell. The tests
replace `obsidian` with a stub (`tests/mocks/obsidian.ts`); view behavior
beyond that is covered by manual testing.

Git is spawned via `execFile` with an argv array, never a shell, and
paths ride behind `--` (built in `commands.ts`) — no quoting or injection
surface.

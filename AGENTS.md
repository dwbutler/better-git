# Better Git — agent instructions

Better Git is an Obsidian community plugin: a live git change pane for the
repository that contains the vault. Stage, diff by word, commit, push, and
browse history from a dedicated pane. Desktop only (it spawns the system `git`
binary).

This repo is small on purpose. Its process is deliberately light: this file,
the docs in `docs/`, and one independent review per change.

## Read first

1. `README.md`
2. `docs/architecture.md` — how the pane behaves and why

## Commands

| What | Command |
|---|---|
| Install | `npm ci` |
| Test | `npm test` (Vitest; several suites run the real `git` binary) |
| Type-check | `npm run lint` |
| Build | `npm run build` (type-checks, then writes `main.js` and `styles.css` at the repo root) |
| Deploy to a vault | `npm run deploy -- /absolute/path/to/vault` |
| Deploy a branch, live | `npm run deploy -- --mode=symlink /absolute/path/to/vault` |
| Release | `npm run release -- --dry-run`, then without `--dry-run` |

`styles.css` is committed but generated: the build concatenates
`styles/base.css` and `styles/git.css` into it. Edit the files under
`styles/`, rebuild, and commit the result. Never hand-edit `styles.css`.
`main.js` is gitignored.

Deploy builds the checkout it runs from — the main one or a branch's
worktree — and copies `main.js`, `manifest.json` and `styles.css` into
`<vault>/.obsidian/plugins/better-git/`. With `--mode=symlink` it links those
three files to the checkout's build output instead, so each rebuild there is
what the vault runs: that is how to try a branch in the owner's vault. The
links are per file, never the whole plugin directory (a symlinked plugin
directory is refused: it would put `.git` and `src/` in the vault and strand
`data.json`). A worktree the vault links to must not be removed until the
vault is deployed from somewhere else; the deploy warns when it links to one.
While linked, nothing else may update the plugin in that vault (BRAT,
community updates): it would write through the links into the checkout.
Either mode replaces what the other left. A checkout that IS the vault's
plugin directory is refused: there is nothing to deploy. A running Obsidian keeps the old
bundle until you reload it:

```sh
cd /absolute/path/to/vault && obsidian plugin:reload id=better-git
```

`cd` into the vault first: the `obsidian` CLI targets the vault that contains
your working directory.

Release needs a git remote and the `gh` CLI logged in as the repository
owner; read the header of `scripts/release.sh` before running it for real.
The script checks, builds and tags; pushing the tag runs
`.github/workflows/release.yml`, which builds the tagged commit on GitHub,
attests `main.js`, `manifest.json` and `styles.css`, and creates the release
as a draft. The script watches that run, refuses if the draft's assets
differ from the local build or their attestations do not verify, and only
then publishes it. The same workflow runs install, tests and build
(publishing nothing) on every branch push.

## How a change is made

1. **Work on a branch**, not `main`.
2. **Update the docs in the same branch.** `docs/architecture.md` when
   behavior changes (it describes what is shipped, nothing proposed);
   `README.md` when something a user sees changes.
3. **Green before review:** `npm test`, `npm run lint`, `npm run build`.
4. **One independent review.** A reviewer that did not write the code reads
   the branch diff (`git diff main...HEAD`) and checks scope, correctness,
   tests, and docs. Give it the paths and what was asked, never your account
   of what you did.
5. **The owner accepts.** Merge to `main` only with his OK. The commit that
   lands the change on `main` says what was asked, how it was tested, and the
   review's findings with what was done about each.

Commit at each coherent checkpoint. Never disable commit signing.

## The public API is a contract

External scripts and agents call these through `obsidian eval`, so they
change only with a major version bump. Paths are vault-relative in both
directions.

- `app.plugins.plugins["better-git"].setPendingCommitMessage(message)` —
  fills the commit box if it is empty (whitespace counts as empty) or still
  holds, unedited, the last message this method put there. Text the user
  typed or edited is never replaced; in that case the message is discarded,
  not queued. With no commit box on screen (the box exists only while at
  least one file is staged), the message waits and applies when the box
  next renders.
- `stagePaths(paths)` — `git add` for those paths. Never commits. Returns
  `{ ok, message }`. If any path lies outside the repository, `ok` is false
  and nothing is staged; if `git add` fails, `message` carries git's error.
- `reviewNumstat(paths)` — added/deleted line counts for those paths against
  `HEAD` (an untracked file counts as all additions), plus which of them are
  still dirty. Paths outside the repository are dropped. `null` when the
  vault is not in a git repository.
- the command `better-git:open-git` — reveals the pane.
- the workspace event `better-git:commit` — fired after a **successful**
  commit only, with no payload.

## Rules

- **Desktop only.** `manifest.json` sets `isDesktopOnly: true`. Node and
  Electron APIs are fine here; the plugin cannot run on mobile.
- **Git is the source of truth.** The plugin's only settings are the three
  remote switches (background fetch, auto-pull, auto-push) in `data.json`;
  the repository itself is never a setting. Pane layout (rail widths, list
  open/closed) lives in Obsidian's per-vault local storage
  (`App#saveLocalStorage`). Every refresh re-reads git; nothing is updated
  optimistically.
- **The two destructive row actions confirm first** — Reset changes and
  Remove file — in a modal with Cancel focused. Nothing unlinks a file:
  removal goes to Obsidian's trash (`FileManager.trashFile`) for a file the
  vault indexes, otherwise to the system trash (Electron `shell.trashItem`).
  Stage, unstage, commit, pull and push do not confirm.
- **A pull never leaves a conflict, rebases, or touches uncommitted
  work.** A clicked Pull only fast-forwards: `git fetch` then
  `fastForwardArgs()` (a `merge --ff-only` with the flags and config
  overrides that keep it one), never `git pull`. The automatic pull also
  merges a diverged branch (`executeAutoMerge()`, owner's decision of
  2026-12-12, for vaults that agents commit to), but only when git's
  in-memory `merge-tree` reports no conflict and no incoming path has
  uncommitted changes; the merge commit (signed per `commit.gpgSign`) is
  then reached through that same `fastForwardArgs()`. Neither can start a
  rebase, leave a conflict, or replace an untracked or ignored file. Every
  flag there is load-bearing and has a test; do not loosen it.
- **No private content in tests or fixtures.** Test data is invented. This repo
  is public, and a fixture copied from a real vault publishes that vault.
- **Keep dependencies minimal.** Prefer Obsidian APIs and plain TypeScript.

## History

This code was extracted on 2026-12-04 from a private monorepo and started
with a fresh history: the first commit is the code as it stood then.
Comments sometimes describe how a rule was arrived at ("an earlier version
of this guard…"); that history happened in the private repo and is not
recorded anywhere public. The comment carries the reasoning that matters.

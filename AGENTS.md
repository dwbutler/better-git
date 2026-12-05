# Better Git — agent instructions

Better Git is an Obsidian community plugin: a live git change pane for the
repository that contains the vault. Stage, diff by word, commit, push, and
browse history from a dedicated pane. Desktop only (it spawns the system `git`
binary).

This repo is small on purpose. Its process is deliberately light: this file, a
short `knowledge-base/`, and one independent review per change.

## Read first

1. `README.md`
2. `knowledge-base/README.md`
3. `knowledge-base/system/better-git.md` — how the pane behaves and why

## Commands

| What | Command |
|---|---|
| Install | `npm ci` |
| Test | `npm test` (Vitest; several suites run the real `git` binary) |
| Type-check | `npm run lint` |
| Build | `npm run build` (type-checks, then writes `main.js` and `styles.css` at the repo root) |
| Deploy to a vault | `npm run deploy -- /absolute/path/to/vault` |
| Release | `npm run release -- --dry-run`, then without `--dry-run` |

`styles.css` is committed but generated: the build concatenates
`styles/base.css` and `styles/git.css` into it. Edit the files under
`styles/`, rebuild, and commit the result. Never hand-edit `styles.css`.
`main.js` is gitignored.

Deploy copies `main.js`, `manifest.json` and `styles.css` into
`<vault>/.obsidian/plugins/better-git/`. A running Obsidian keeps the old
bundle until you reload it:

```sh
cd /absolute/path/to/vault && obsidian plugin:reload id=better-git
```

`cd` into the vault first: the `obsidian` CLI targets the vault that contains
your working directory.

Release needs a git remote and the `gh` CLI logged in as the repository
owner; read the header of `scripts/release.sh` before running it for real.

## How a change is made

1. **Write it down first if it's not trivial.** Add a dated note under
   `knowledge-base/changes/` (`YYYY-MM-DD-<slug>.md`): what was asked, the
   plan, decisions the owner made, and how it was tested. One file per change.
2. **Work on a branch**, not `main`.
3. **Green before review:** `npm test`, `npm run lint`, `npm run build`.
4. **One independent review.** A reviewer that did not write the code reads
   the branch diff (`git diff main...HEAD`) and the change note, and checks
   scope, correctness, tests, and docs. Give it paths, never your account of
   what you did. Record its findings and what you did about each in the change
   note.
5. **Update `knowledge-base/system/`** in the same branch when behavior
   changes. It describes what is shipped, nothing proposed.
6. **The owner accepts.** Merge to `main` only with his OK.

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
- **Git is the source of truth.** The plugin has no settings and writes no
  `data.json`. The only thing it persists is pane layout (rail widths, list
  open/closed) in `localStorage`, keyed by vault name. Every refresh re-reads
  git; nothing is updated optimistically.
- **The two destructive row actions confirm first** — Reset changes and
  Remove file — in a modal with Cancel focused. Nothing unlinks a file:
  removal goes to Obsidian's trash (`FileManager.trashFile`) for a file the
  vault indexes, otherwise to the system trash (Electron `shell.trashItem`).
  Stage, unstage, commit and push do not confirm.
- **No private content in tests or fixtures.** Test data is invented. This repo
  is public, and a fixture copied from a real vault publishes that vault.
- **Keep dependencies minimal.** Prefer Obsidian APIs and plain TypeScript.

## History

This code was extracted on 2026-12-04 from a private monorepo and started
with a fresh history
(`knowledge-base/decisions/2026-12-04-extracted-from-monorepo.md`). Comments
that cite `CR-YYYY-MM-DD-…` ids refer to that repo's change records, which
are not public; the comment itself carries the reasoning that matters.

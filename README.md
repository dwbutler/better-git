# Better Git

See your vault's git changes as they happen. Stage, diff by word, commit, pull,
push, and browse history from a dedicated pane.

<img alt="The Better Git pane: staged and unstaged changes as a folder tree, a commit box, and a diff that highlights the changed words inside a paragraph (light theme)" src="https://raw.githubusercontent.com/dwbutler/better-git/main/docs/screenshots/changes-light.png">

<img alt="The Better Git pane: staged and unstaged changes as a folder tree, a commit box, and a diff that highlights the changed words inside a paragraph (dark theme)" src="https://raw.githubusercontent.com/dwbutler/better-git/main/docs/screenshots/changes-dark.png">

An [Obsidian](https://obsidian.md) plugin. Open it from the ribbon's git-branch
icon or the **Open Git** command. It shows the repository that contains your
vault — the vault itself, or a larger repository the vault sits inside:

- uncommitted changes as a folder tree, staged and unstaged, refreshing live
  as files change;
- diffs that mark the changed words inside a paragraph, not just the line;
- a commit box, and Pull and Push buttons for a branch with an upstream.
  Clicking Pull only ever fast-forwards: if your branch and the upstream
  have both moved, it changes nothing and says so;
- optionally, keeping the branch in sync by itself: it fetches in the
  background, pulls, merges when both sides have moved and git finds no
  conflict, and pushes commits made anywhere — in the pane, in a terminal,
  or by another tool (see [Settings](#settings));
- commit history with each commit's files and diffs inline;
- per-file Open, Reset and Remove. Reset and Remove ask first, and Remove
  sends the file to the trash (Obsidian's for files the vault indexes, the
  system's otherwise), never deletes it outright. Reset on a deleted file
  will not restore it over something untracked in its way (a new file at
  that path, or a file where its folder goes); it names what is there and
  asks you to move it aside first.

<img alt="Commit history: each commit's files, and a word-level diff of the selected file (light theme)" src="https://raw.githubusercontent.com/dwbutler/better-git/main/docs/screenshots/history-light.png">

<img alt="Commit history: each commit's files, and a word-level diff of the selected file (dark theme)" src="https://raw.githubusercontent.com/dwbutler/better-git/main/docs/screenshots/history-dark.png">

## Install

**From Obsidian**, once the plugin is listed in the community directory:
Settings → Community plugins → Browse → search for "Better Git" → Install →
Enable.

**With BRAT**, until then: install the
[BRAT](https://github.com/TfTHacker/obsidian42-brat) plugin, choose "Add beta
plugin", and enter `dwbutler/better-git`.

**Manually.** Download `main.js`, `manifest.json`, and `styles.css` from the
[latest release](../../releases/latest), put them in
`<your vault>/.obsidian/plugins/better-git/`, then reload Obsidian and enable
the plugin under Settings → Community plugins.

**Checking a download.** From 1.1.4 on, releases are built by GitHub Actions
from the tagged commit, and each file carries a GitHub build attestation.
With the `gh` CLI, this confirms a file came from that build of this
repository:

```bash
gh attestation verify main.js --repo dwbutler/better-git
```

## Requirements

- **Desktop only.** The plugin runs the `git` program, which mobile Obsidian
  cannot do.
- **Obsidian 1.13 or later** (1.1.2 and earlier also ran on 1.12.7).
- **`git` on your `PATH`**, and a vault inside a git repository. Without
  either, the pane says so.
- Fetch, Pull and Push use the credentials your own `git` would use. The
  plugin never prompts for or stores credentials; if the remote needs you to
  log in, do that once in a terminal.

## Settings

Under Settings → Community plugins → Better Git. The three switches also
turn up in Obsidian's settings search.

- **Fetch in the background** (on by default). While the pane is open it
  runs `git fetch` when it opens, when the window regains focus, and every
  five minutes, so the ↓ count of commits to pull stays current. Fetching
  changes none of your files. Turn it off if your credentials ask for a
  touch or a passphrase on every use, or if you want no network activity
  without a click. On its own it waits while Obsidian is in the
  background; with automatic pull or push on, it keeps running then, so
  credentials that ask for a touch or a sign-in will ask then too.
- **Pull automatically** (off by default). After a background fetch, the
  pane brings in what the upstream has. When your branch is only behind,
  it fast-forwards. When both sides have new commits, it merges them, but
  only if git says the merge has no conflicts and none of the incoming
  changes touch a file you have uncommitted changes to (or an untracked
  file of yours). The merge commit is signed if your git signs commits.
  Your uncommitted work, staged or not, is left exactly as it was. If it
  cannot pull, it pulls nothing and tells you once.
- **Push automatically** (off by default). After each background fetch, the
  pane pushes your branch when it has commits the upstream lacks and is not
  behind it, whoever made those commits: you in the pane, a terminal, or
  another tool committing to the vault. It also pushes right after each
  commit you make in the pane. It first checks what the push would do: if
  it would create a branch on the remote, as it would after the branch was
  deleted there (a merged pull request, say), nothing is pushed and a notice
  says so, rather than quietly bringing the branch back. The scheduled push
  needs background fetch. If it fails, it tells you once and tries the same
  commits again only after 30 minutes, or sooner once something changes.

With both switches on, a branch that has moved on both sides is merged
and then pushed in the same cycle. A merge that would conflict is left to
you: a notice names the files once, nothing is changed, and syncing
resumes by itself once you have merged in a terminal. With only
automatic push on, a branch that has moved on both sides cannot be
pushed; a notice says so once.

All three act only while the Git pane is open.

## Your data

Git is the source of truth, and the pane re-reads it on every refresh. The
plugin stores two things of its own: the three switches above, in its
`data.json` (written only once you change one), and the pane's layout (column
widths, whether the commit list is open), in Obsidian's local storage.

## For scripts

The plugin exposes a small runtime API, usable from other plugins or from
`obsidian eval`. Paths are vault-relative.

```js
const git = app.plugins.plugins["better-git"];
git.setPendingCommitMessage("Update notes"); // fills the commit box unless you have typed in it
await git.stagePaths(["Notes/example.md"]); // → { ok, message }
await git.reviewNumstat(["Notes/example.md"]); // → { additions, deletions, dirty } or null
```

The command `better-git:open-git` opens the pane, and the workspace event
`better-git:commit` fires after each successful commit. These names are
stable; see [How Better Git works](docs/architecture.md#public-runtime-api)
for the exact semantics.

## Development

```sh
npm ci
npm test          # Vitest; some suites run the real git binary
npm run lint      # type-check
npm run build     # writes main.js and styles.css
npm run deploy -- /absolute/path/to/vault   # build, then copy into that vault
```

To try a branch in your own vault, deploy it with symlinks instead:

```sh
npm run deploy -- --mode=symlink /absolute/path/to/vault
```

The vault's `main.js`, `manifest.json` and `styles.css` then link to the
checkout you ran this from (the main checkout or a branch's worktree), so
every later `npm run build` there is live after a plugin reload, with no
redeploy. The deploy prints the branch and commit it came from. Run a plain
deploy to go back to copies; deploy again from another checkout before you
remove a worktree the vault links to. Either way, Obsidian keeps the old code
until you reload the plugin:
`cd /absolute/path/to/vault && obsidian plugin:reload id=better-git`.

While the vault is linked, turn off BRAT or community-plugin updates for
Better Git there: an update would write through the links into your checkout.
And if your vault's repository tracks `.obsidian/plugins/better-git/`, don't
commit the links: they are absolute paths on this machine.

Requires Node 20 or newer. Vitest declares `^20 || ^22 || >=24`, so an
odd-numbered, non-LTS Node (21, 23) will refuse to run the tests even though
the build works on it. Any current LTS release works.

`styles.css` is generated from `styles/` by the build and committed; edit the
files under `styles/`, not `styles.css`. How the pane works and why is in
[`docs/architecture.md`](docs/architecture.md); contributor and agent notes
are in [`AGENTS.md`](AGENTS.md).

## License

MIT © 2026 David Butler. See [LICENSE](LICENSE).

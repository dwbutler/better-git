# Better Git

See your vault's git changes as they happen. Stage, diff by word, commit, push,
and browse history from a dedicated pane.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/dwbutler/better-git/main/docs/screenshots/changes-dark.png">
  <img alt="The Better Git pane: staged and unstaged changes as a folder tree, a commit box, and a diff that highlights the changed words inside a paragraph" src="https://raw.githubusercontent.com/dwbutler/better-git/main/docs/screenshots/changes-light.png">
</picture>

An [Obsidian](https://obsidian.md) plugin. Open it from the ribbon's git-branch
icon or the **Open Git** command. It shows the repository that contains your
vault — the vault itself, or a larger repository the vault sits inside:

- uncommitted changes as a folder tree, staged and unstaged, refreshing live
  as files change;
- diffs that mark the changed words inside a paragraph, not just the line;
- a commit box, and a Push button for a branch with an upstream;
- commit history with each commit's files and diffs inline;
- per-file Open, Reset and Remove. Reset and Remove ask first, and Remove
  sends the file to the trash (Obsidian's for files the vault indexes, the
  system's otherwise), never deletes it outright. Reset on a deleted file
  will not restore it over something untracked in its way (a new file at
  that path, or a file where its folder goes); it names what is there and
  asks you to move it aside first.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/dwbutler/better-git/main/docs/screenshots/history-dark.png">
  <img alt="Commit history: each commit's files, and a word-level diff of the selected file" src="https://raw.githubusercontent.com/dwbutler/better-git/main/docs/screenshots/history-light.png">
</picture>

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

## Requirements

- **Desktop only.** The plugin runs the `git` program, which mobile Obsidian
  cannot do.
- **`git` on your `PATH`**, and a vault inside a git repository. Without
  either, the pane says so.
- Push uses the credentials your own `git push` would use. The plugin never
  prompts for or stores credentials; if a push needs you to log in, do that
  once in a terminal.

## Your data

Better Git has no settings and keeps no data of its own: git is the source of
truth, and the pane re-reads it on every refresh. The only thing it remembers
is the pane's layout (column widths, whether the commit list is open), in
Obsidian's local storage.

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

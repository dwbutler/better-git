# README screenshots

The screenshots in the project README: `changes-{light,dark}.png` (the
uncommitted-changes view with a word-level diff) and
`history-{light,dark}.png` (the commit list, a commit's files, and a
word-level diff).

**Size.** Each is a 960-pixel-wide window captured at 2× (changes
1920×1080, history 1920×1360). GitHub's README column is about 830–880
pixels wide, so a wider capture is scaled down until the diff text is
unreadable.

**How the README shows them.** Both themes, stacked: each light image with
its dark one directly below it, so every reader sees both whatever their
own theme. (A `<picture>` switching on `prefers-color-scheme` showed each
reader only one; side by side, each would be half the README's width and
the diff text unreadable.) They use absolute
`raw.githubusercontent.com/dwbutler/better-git/main/...` URLs, so they also
resolve where the README is rendered outside GitHub, such as Obsidian's
community-plugin browser. A new image therefore shows up only once it is on
`main`.

## Retaking them

**Never screenshot a real vault**: file names, note text and commit messages
are private. The screenshots use an invented demo vault:

1. A throwaway folder outside every repo, `git init`, a local identity
   (`Sam Rivera <sam@example.com>`), and invented notes (a trip plan, a
   recipe, a reading list, a bike project, two daily notes) committed six
   times with back-dated `GIT_AUTHOR_DATE`/`GIT_COMMITTER_DATE`. Then
   uncommitted changes: one staged edit, one unstaged prose edit, one new
   file. `.obsidian/` goes in `.git/info/exclude` so it never shows as a
   change.
2. A local bare repo as `origin`, pushed two commits behind, so the header
   shows `↑2` beside the Pull and Push buttons. Leave the three sync
   switches at their defaults (background fetch on, automatic pull and
   push off), or the pane pushes the demo's two commits by itself.
3. `mkdir -p <demo vault>/.obsidian` (the deploy refuses a folder without
   one), deploy Better Git into it (`npm run deploy -- <demo vault>`), and
   open it as a vault. `obsidian://open?path=` does not open an unknown folder; from
   any open vault, `obsidian eval
   code='require("electron").ipcRenderer.sendSync("vault-open", "<path>", false)'`
   does. Then, from inside the demo vault, turn community plugins on
   (`app.plugins.setEnable(true)`), `app.plugins.loadManifests()`, and
   `app.plugins.enablePluginAndSave("better-git")`.
4. Open the pane in the main area, not a sidebar:
   `app.workspace.getLeaf(false).setViewState({type: "better-git", active: true})`
   (the Open Git command may put it in the collapsed right sidebar).
   Collapse both sidebars, close other tabs, size the window to 960×720
   (`require("electron").remote.getCurrentWindow().setSize(...)`), and inject
   a `<style>` hiding `.workspace-ribbon.mod-primary`, `.status-bar` and
   `body ::-webkit-scrollbar`. Narrow the history columns through the
   pane's own per-vault layout keys, then reopen the pane:
   `localStorage["dgit-sidebar-width:<vault name>"] = "230"` and
   `localStorage["dgit-detail-width:<vault name>"] = "210"`. Select rows by
   clicking `.dgit-row` / `.dgit-hist-row` / `.dgit-uncommitted-row`, toggle
   the list with `[aria-label="Toggle commit list"]`, and prefill the commit
   box with `setPendingCommitMessage` (reopening the pane clears it).
5. Capture at 2× with
   `obsidian dev:cdp method=Page.captureScreenshot params='{"format":"png","clip":{"x":0,"y":0,"width":960,"height":540,"scale":2}}'`
   (height 680 for history) and base64-decode `data`. Use this, not
   `obsidian dev:screenshot`: that one captures at 1×, and when the window is
   behind another one it returns a stale frame.
   Dark/light: `app.changeTheme("obsidian")` / `app.changeTheme("moonstone")`.

`obsidian eval` prints nothing for an expression that awaits more than a
moment, though the code still runs. Click and wait in separate calls, and
read state back with short expressions.

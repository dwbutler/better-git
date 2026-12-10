# README screenshots

**Asked (owner, 2026-12-09):** "It needs some screenshots so people can see
how cool it is," before the repo goes public.

## What changed

- `docs/screenshots/`: `changes-{light,dark}.png` (the uncommitted-changes
  view with a word-level diff) and `history-{light,dark}.png` (the commit
  list, a commit's files, and a word-level diff). They are a 960-pixel-wide
  window captured at 2× (changes 1920×1080, history 1920×1360): GitHub's
  README column is about 830–880 pixels, so a wider capture is scaled down
  until the diff text is unreadable. The first attempt (1500 wide) was.
- `README.md` shows them with `<picture>`, so GitHub serves the dark pair to
  readers in dark mode. The image URLs are absolute
  (`raw.githubusercontent.com/dwbutler/better-git/main/...`), so they also
  resolve where the README is rendered outside GitHub, such as the
  community-plugin browser. They resolve only once the repo is public and
  the images are on `main`.

## How they were made, to retake them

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
   shows `↑2` and an active Push.
3. `mkdir -p <demo vault>/.obsidian` (the deploy refuses a folder without
   one), deploy Better Git into it (`npm run deploy -- <demo vault>`), and
   open it as a vault. `obsidian://open?path=` does not open an unknown folder; from
   any open vault, `obsidian eval
   code='require("electron").ipcRenderer.sendSync("vault-open", "<path>", false)'`
   does. Then, from inside the demo vault, turn community plugins on
   (`app.plugins.setEnable(true)`), `app.plugins.loadManifests()`, and
   `app.plugins.enablePluginAndSave("better-git")`.
4. Collapse both sidebars, close other tabs, size the window to 960×720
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

## Review

Codex (`codex exec review`, `git diff main...HEAD`): markup, URLs, alt text,
images present and showing only demo content, README accuracy: no findings.
One minor: the retake procedure never created `.obsidian/`, which the deploy
requires. Fixed in step 3.

## Testing

Docs and images only; no code changed. `npm test` (627), `npm run lint` and
`npm run build` pass.

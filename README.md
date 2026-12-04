# Better Git

See your vault's git changes as they happen. Stage, diff by word, commit, push,
and browse history from a side pane.

An [Obsidian](https://obsidian.md) plugin. It works on its own: install it,
enable it, and it reads and writes ordinary Markdown notes in your vault. No
account, no server, no other plugin required.

## Install

**From Obsidian.** Settings → Community plugins → Browse → search for
"Better Git" → Install → Enable.

**Manually.** Download `main.js`, `manifest.json`, and `styles.css` from the
[latest release](../../releases/latest), put them in
`<your vault>/.obsidian/plugins/better-git/`, then reload Obsidian and
enable the plugin under Settings → Community plugins.

## Your data

Everything this plugin reads and writes is plain Markdown in your vault.
There is no database and no hidden state beyond the plugin's own settings file
(`data.json`), which holds your preferences. Uninstall the plugin and your
notes are still ordinary notes, readable in any editor.

## Building from source

```sh
npm ci
npm run build     # writes main.js and styles.css
npm test
```

Requires Node 20 or newer. `npm run build` type-checks with `tsc`, then bundles
`src/main.ts` with esbuild. The released `main.js` is produced by exactly this
command.

`npm test` runs Vitest, which declares `^20 || ^22 || >=24` — so an
odd-numbered, non-LTS Node (21, 23) will refuse to run the tests even though
the build itself is happy on it. Any current LTS release works.

## One of a family

Better Git is one of a family of small, independent Obsidian plugins built
around the same idea — that your planning data should stay plain Markdown you
own. It is designed to be useful entirely on its own.

## License

MIT. See [LICENSE](LICENSE).

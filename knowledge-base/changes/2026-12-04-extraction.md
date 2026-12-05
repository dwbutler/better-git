# 2026-12-04: Extraction into a standalone repository

## What was asked

Turn the git pane from a private monorepo into **Better Git**, a
standalone, public Obsidian community plugin (id `better-git`, version
1.0.0) that depends on no other plugin, with its own build, tests, deploy
and release tooling, agent instructions, and knowledge base. Why it was
done this way is `../decisions/2026-12-04-extracted-from-monorepo.md`.

## What changed after the seed commit

The seed commit is the code as generated from the monorepo. Every commit
after it, oldest first:

1. Rename the plugin to Better Git (id better-git, version 1.0.0)
2. Remove the "Catch up on review" button and its chat-plugin seam
3. Add a deploy script that copies the built plugin into a vault
4. Add a release script that builds, tags and publishes from this repo
5. Add a lint script (type-check only)
6. Add AGENTS.md and CLAUDE.md
7. Add the knowledge base: system doc, extraction decision, this note
8. Fix stale build-config comments; rename the build-stamp define
9. Rewrite the README as a standalone entrypoint
10. Neutral heading for the shared stylesheet base
11. Complete the extraction change note's commit list
12. Release: always name the host in gh --repo
13. Deploy: refuse an asset destination that is not a regular file

## How it was tested

After each commit: `npm test`, `npm run lint`, `npm run build`.

- `npm test`: 19 test files, 627 tests, all passing (Vitest, Node 24).
  Several suites run the real `git` binary against temporary repositories;
  the deploy and release scripts are tested against temporary directories
  (`tests/scripts/`).
- `npm run lint`: `tsc -noEmit -skipLibCheck`, clean.
- `npm run build`: type-check plus esbuild, `main.js` ≈ 157 KB; rebuilding
  leaves the committed `styles.css` unchanged.

Manual smoke in a vault is the owner's acceptance step and is not recorded
here.

## Review

Reviewer: codex (`codex exec review`), reading `git diff 50f9d83..HEAD`
(everything after the seed commit) and this note.

- **Scope:** no findings.
- **Correctness:** the two script defects below; no findings in `src/` or
  the directory metadata.
- **Tests:** renamed tests keep their meaning; the release mutations and
  these two edge cases lacked coverage.
- **Docs:** no findings.

| # | Finding | Severity | What was done | Commit |
|---|---|---|---|---|
| 1 | `scripts/release.sh`: a github.com remote left `gh --repo` as `owner/name`, which `gh` resolves against `GH_HOST` when set, so the release could target an Enterprise host while the tag went to github.com | major | Fixed: `--repo` is always `HOST/OWNER/NAME`, with `ssh.github.com` normalized to `github.com`. The test asserting github.com stays unqualified was replaced by one with `GH_HOST` set, plus one for an `ssh.github.com` remote | `bcde430` |
| 2 | `scripts/deploy.sh`: an asset destination that is a directory passed the symlink check, and `cp` "succeeded" by copying into it (`main.js/main.js`) | major | Fixed: any existing asset destination that is not a regular file is refused before anything is copied. Test: a directory at `styles.css` is refused and `main.js` is left untouched | `047f8a3` |

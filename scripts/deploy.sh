#!/usr/bin/env bash

set -euo pipefail

# Build Better Git and copy it into one Obsidian vault.
#
#   npm run deploy -- /absolute/path/to/vault
#
# Runs `npm run build`, then COPIES main.js, manifest.json and styles.css
# into <vault>/.obsidian/plugins/better-git/, creating that directory if it
# is absent. Nothing else in the vault is created, changed or deleted — in
# particular the plugin's own data.json (its settings) is never touched.
#
# It refuses, before copying anything, when:
#   - no vault path is given (or more than one);
#   - the path is not absolute;
#   - <vault>/.obsidian is not a directory (not an Obsidian vault);
#   - <vault>/.obsidian/plugins/better-git exists and is a symlink, or is
#     not a directory;
#   - one of the three files already in that directory is a symlink, or
#     exists and is not a regular file.
# A symlinked plugin directory or asset points somewhere else on disk, and a
# copy "into" it would overwrite whatever it points at. An asset path that is
# a directory would make `cp` succeed by copying INTO it (main.js/main.js),
# leaving a plugin Obsidian cannot load. Remove the link or directory
# yourself, then deploy again.
#
# Obsidian does not reload a running plugin when its files change. After a
# deploy, reload it from inside the vault (the CLI targets the vault that
# contains your working directory):
#
#   cd <vault> && obsidian plugin:reload id=better-git
#
# Environment:
#   BETTER_GIT_SKIP_BUILD=1  skip `npm run build` and copy the files already
#                            in the repo root. For the script's own tests,
#                            which run it against temporary directories.

plugin_id="better-git"
assets=(main.js manifest.json styles.css)

die() {
  echo "deploy: $*" >&2
  exit 1
}

usage() {
  echo "Usage: npm run deploy -- /absolute/path/to/vault" >&2
}

if [[ $# -ne 1 ]]; then
  usage
  if [[ $# -eq 0 ]]; then
    die "need a vault path"
  fi
  die "expected exactly one vault path, got $#"
fi

vault="$1"

[[ "$vault" == /* ]] || die "vault path must be absolute: $vault"

# Strip trailing slashes so the printed paths read cleanly ("/" stays "/").
while [[ "$vault" == */ && "$vault" != "/" ]]; do
  vault="${vault%/}"
done

[[ -d "$vault/.obsidian" ]] ||
  die "not an Obsidian vault (no .obsidian directory): $vault"

target="$vault/.obsidian/plugins/$plugin_id"

if [[ -L "$target" ]]; then
  die "$target is a symlink (to $(readlink "$target")).
Copying into it would write wherever it points. Remove the link, then deploy
again."
fi

if [[ -e "$target" && ! -d "$target" ]]; then
  die "$target exists and is not a directory."
fi

for asset in "${assets[@]}"; do
  if [[ -L "$target/$asset" ]]; then
    die "$target/$asset is a symlink (to $(readlink "$target/$asset")).
Copying over it would write wherever it points. Remove the link, then deploy
again."
  fi
  if [[ -e "$target/$asset" && ! -f "$target/$asset" ]]; then
    die "$target/$asset exists and is not a regular file.
Copying would put the file inside it rather than replace it. Remove it, then
deploy again."
  fi
done

repo_root="$(cd "$(dirname "$0")/.." && pwd)"

if [[ "${BETTER_GIT_SKIP_BUILD:-}" == "1" ]]; then
  echo "deploy: BETTER_GIT_SKIP_BUILD=1 — not building, copying what is in $repo_root"
else
  (cd "$repo_root" && npm run build) || die "npm run build failed; nothing was copied."
fi

for asset in "${assets[@]}"; do
  [[ -s "$repo_root/$asset" ]] ||
    die "missing or empty build output: $repo_root/$asset — nothing was copied."
done

mkdir -p "$target"

for asset in "${assets[@]}"; do
  cp "$repo_root/$asset" "$target/$asset"
  echo "deploy: copied $asset -> $target/$asset"
done

cat <<DONE

deploy: Better Git deployed to $vault
If Obsidian is running with this vault open, reload the plugin:

  cd "$vault" && obsidian plugin:reload id=$plugin_id
DONE

#!/usr/bin/env bash

set -euo pipefail

# Build Better Git and install it into one Obsidian vault.
#
#   npm run deploy -- /absolute/path/to/vault
#   npm run deploy -- --mode=symlink /absolute/path/to/vault
#
# Runs `npm run build` in the checkout this script lives in, then puts
# main.js, manifest.json and styles.css into
# <vault>/.obsidian/plugins/better-git/, creating that directory if it is
# absent. The checkout can be the main one or a linked worktree: whichever
# branch it has checked out is the one that gets deployed, and the script
# says which branch and commit that was.
#
# Modes:
#   copy     (default) real copies of the three files. The vault keeps that
#            build until the next deploy.
#   symlink  per-file symlinks to this checkout's build output, so every
#            later `npm run build` here is what the vault runs after a plugin
#            reload, with no redeploy. To try another branch, check it out
#            in this checkout and rebuild, or deploy with --mode=symlink from
#            that branch's own worktree. The links are absolute paths into
#            this checkout: if it is removed (a worktree, say), the plugin
#            stops loading until you deploy again from somewhere else.
#
# Either mode replaces what the other left: copy removes a symlinked asset
# (the link only, never what it points at) and writes a real file in its
# place; symlink replaces a real file with a link. Nothing else in the vault
# is created, changed or deleted — in particular the plugin's own data.json
# (its settings) is never touched.
#
# It refuses, before writing anything, when:
#   - no vault path is given (or more than one), or --mode is not copy or
#     symlink;
#   - the path is not absolute;
#   - <vault>/.obsidian is not a directory (not an Obsidian vault);
#   - <vault>/.obsidian/plugins/better-git exists and is a symlink, or is
#     not a directory;
#   - one of the three asset paths in that directory exists and is neither a
#     regular file nor a symlink (a directory, say).
# A symlinked plugin directory points somewhere else on disk — a whole
# checkout, typically — and writing "into" it would overwrite whatever it
# points at. An asset path that is a directory would make `cp` succeed by
# copying INTO it (main.js/main.js) and `ln` link inside it, leaving a plugin
# Obsidian cannot load. Remove the link or directory yourself, then deploy
# again.
#
# Obsidian does not reload a running plugin when its files change, in either
# mode. After a deploy or a rebuild, reload it from inside the vault (the CLI
# targets the vault that contains your working directory):
#
#   cd <vault> && obsidian plugin:reload id=better-git
#
# Environment:
#   BETTER_GIT_SKIP_BUILD=1  skip `npm run build` and use the files already
#                            in the repo root. For the script's own tests,
#                            which run it against temporary directories.

plugin_id="better-git"
assets=(main.js manifest.json styles.css)

die() {
  echo "deploy: $*" >&2
  exit 1
}

usage() {
  echo "Usage: npm run deploy -- [--mode=copy|symlink] /absolute/path/to/vault" >&2
}

mode="copy"
paths=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode=*)
      mode="${1#--mode=}"
      shift
      ;;
    --mode)
      [[ $# -ge 2 ]] || { usage; die "--mode needs a value: copy or symlink"; }
      mode="$2"
      shift 2
      ;;
    -*)
      usage
      die "unknown option: $1"
      ;;
    *)
      paths+=("$1")
      shift
      ;;
  esac
done

if [[ "$mode" != "copy" && "$mode" != "symlink" ]]; then
  usage
  die "--mode must be copy or symlink, got: $mode"
fi

if [[ ${#paths[@]} -ne 1 ]]; then
  usage
  if [[ ${#paths[@]} -eq 0 ]]; then
    die "need a vault path"
  fi
  die "expected exactly one vault path, got ${#paths[@]}"
fi

vault="${paths[0]}"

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
Deploying into it would write wherever it points. Remove the link, then deploy
again."
fi

if [[ -e "$target" && ! -d "$target" ]]; then
  die "$target exists and is not a directory."
fi

for asset in "${assets[@]}"; do
  # A symlinked asset is fine in either mode: it is replaced, never written
  # through. Anything else that is not a regular file is refused.
  if [[ ! -L "$target/$asset" && -e "$target/$asset" && ! -f "$target/$asset" ]]; then
    die "$target/$asset exists and is not a regular file.
Deploying would put the file inside it rather than replace it. Remove it, then
deploy again."
  fi
done

repo_root="$(cd "$(dirname "$0")/.." && pwd)"

# A checkout cloned straight into the plugin directory is already deployed:
# symlink mode would replace each file with a link to itself, and copy mode
# would copy each onto itself. Compare physical paths so a symlinked parent
# on either side cannot hide the match.
if [[ -d "$target" && "$(cd "$target" && pwd -P)" == "$(cd "$repo_root" && pwd -P)" ]]; then
  die "this checkout is the vault's plugin directory ($target); there is nothing
to deploy. Build here and reload the plugin instead."
fi

if [[ "${BETTER_GIT_SKIP_BUILD:-}" == "1" ]]; then
  echo "deploy: BETTER_GIT_SKIP_BUILD=1 — not building, using what is in $repo_root"
else
  (cd "$repo_root" && npm run build) || die "npm run build failed; nothing was deployed."
fi

for asset in "${assets[@]}"; do
  [[ -f "$repo_root/$asset" && -s "$repo_root/$asset" ]] ||
    die "missing or empty build output: $repo_root/$asset — nothing was deployed."
done

# What is being deployed, for the summary: branch (or detached commit), short
# commit, and whether the working tree had uncommitted changes when it was
# built. Outside a git checkout (the script's own tests) it says so.
source_desc="$repo_root (not a git checkout)"
in_worktree=0
if git -C "$repo_root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  sha="$(git -C "$repo_root" rev-parse --short --verify --quiet HEAD || echo "no commits")"
  if branch="$(git -C "$repo_root" symbolic-ref --quiet --short HEAD 2>/dev/null)"; then
    source_desc="branch $branch @ $sha"
  else
    source_desc="detached HEAD @ $sha"
  fi
  if [[ -n "$(git -C "$repo_root" status --porcelain --untracked-files=no 2>/dev/null)" ]]; then
    source_desc="$source_desc, with uncommitted changes to tracked files"
  fi
  source_desc="$source_desc ($repo_root)"

  # A linked worktree has its own git dir but shares the main checkout's
  # common dir. Both may print relative to $repo_root (older git), so resolve
  # each from there to a physical path before comparing.
  git_dir="$(cd "$repo_root" && d="$(git rev-parse --git-dir 2>/dev/null)" && cd "$d" && pwd -P || true)"
  common_dir="$(cd "$repo_root" && d="$(git rev-parse --git-common-dir 2>/dev/null)" && cd "$d" && pwd -P || true)"
  if [[ -n "$git_dir" && -n "$common_dir" && "$git_dir" != "$common_dir" ]]; then
    in_worktree=1
  fi
fi

mkdir -p "$target"

for asset in "${assets[@]}"; do
  from="$repo_root/$asset"
  to="$target/$asset"
  if [[ "$mode" == "symlink" ]]; then
    # -f replaces a real file or an old link; -n keeps an old link to a
    # directory from being followed. The asset-path checks above already
    # refused a real directory here.
    ln -sfn "$from" "$to"
    echo "deploy: linked $asset -> $from"
  else
    if [[ -L "$to" ]]; then
      # Remove the link itself (never its target) so `cp` cannot write
      # through it into another checkout's build output.
      previous="$(readlink "$to")"
      rm "$to"
      echo "deploy: removed symlink $to (was -> $previous)"
    fi
    cp "$from" "$to"
    echo "deploy: copied $asset -> $to"
  fi
done

echo
echo "deploy: Better Git deployed to $vault ($mode)"
echo "deploy: from $source_desc"

if [[ "$mode" == "symlink" ]]; then
  cat <<LINKED

The vault now runs whatever this checkout last built. After each rebuild here
(npm run build), reload the plugin to pick it up. Switching branches in this
checkout changes manifest.json and styles.css at once (they are tracked) but
main.js only at the next build, so rebuild after a checkout.

While linked, keep anything else from updating Better Git in this vault (BRAT,
Obsidian's community plugin updates): an update would write through the links
into this checkout. Deploy with --mode=copy before turning updates back on.
LINKED
  if [[ "$in_worktree" == "1" ]]; then
    cat <<WORKTREE

This checkout is a linked worktree. If you remove it, the vault's links dangle
and Obsidian stops loading Better Git: deploy again from another checkout
first (or with --mode=copy).
WORKTREE
  fi
fi

cat <<DONE

If Obsidian is running with this vault open, reload the plugin:

  cd "$vault" && obsidian plugin:reload id=$plugin_id
DONE

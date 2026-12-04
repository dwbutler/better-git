import { describe, expect, it } from "vitest";
import {
  repoInfoArgs,
  rmCachedArgs,
  stageArgs,
  stagedDiffArgs,
  statusArgs,
  unstageArgs,
  unstagedDiffArgs,
  untrackedDiffArgs
} from "../src/commands";

describe("git argv builders", () => {
  it("builds the exact status and repo-info commands", () => {
    expect(statusArgs()).toEqual([
      "status",
      "--porcelain=v2",
      "--branch",
      "--untracked-files=all",
      "-z"
    ]);
    expect(repoInfoArgs()).toEqual([
      "rev-parse",
      "--show-toplevel",
      "--absolute-git-dir"
    ]);
  });

  it("stages and unstages with paths verbatim behind --", () => {
    expect(stageArgs("a file with spaces.md")).toEqual([
      "add",
      "--",
      "a file with spaces.md"
    ]);
    expect(unstageArgs("staged.md")).toEqual([
      "restore",
      "--staged",
      "--",
      "staged.md"
    ]);
  });

  it("unstages BOTH sides of a rename when the origin is known", () => {
    expect(unstageArgs("new dir/new.md", "old dir/old.md")).toEqual([
      "restore",
      "--staged",
      "--",
      "new dir/new.md",
      "old dir/old.md"
    ]);
  });

  it("builds the unborn-HEAD unstage fallback", () => {
    expect(rmCachedArgs("first.md")).toEqual([
      "rm",
      "--cached",
      "-r",
      "--",
      "first.md"
    ]);
  });

  it("unstages a whole path set behind one -- (folder-header unstage)", async () => {
    const { rmCachedPathsArgs, unstagePathsArgs } = await import(
      "../src/commands"
    );
    // Rename discipline rides in the path set itself: zoneFolderPaths
    // already emitted both sides, so the builder stays a plain spread.
    expect(unstagePathsArgs(["src/new.md", "old dir/old.md"])).toEqual([
      "restore",
      "--staged",
      "--",
      "src/new.md",
      "old dir/old.md"
    ]);
    expect(unstagePathsArgs(["--cached"])).toEqual([
      "restore",
      "--staged",
      "--",
      "--cached"
    ]);
    expect(rmCachedPathsArgs(["a.md", "-rf"])).toEqual([
      "rm",
      "--cached",
      "-r",
      "--",
      "a.md",
      "-rf"
    ]);
  });

  it("a filename that looks like an option can never be parsed as one", () => {
    expect(stageArgs("-rf")).toEqual(["add", "--", "-rf"]);
    expect(unstageArgs("--cached")).toEqual([
      "restore",
      "--staged",
      "--",
      "--cached"
    ]);
    expect(unstagedDiffArgs("--exec=evil")).toEqual([
      "diff",
      "--no-color",
      "--",
      "--exec=evil"
    ]);
  });

  it("builds per-area diff commands", () => {
    expect(stagedDiffArgs("x.md")).toEqual([
      "diff",
      "--cached",
      "--no-color",
      "--",
      "x.md"
    ]);
    // Staged rename: both sides, or git shows a new-file add instead of
    // the rename's actual edits.
    expect(stagedDiffArgs("new dir/new.md", "old dir/old.md")).toEqual([
      "diff",
      "--cached",
      "--no-color",
      "--",
      "new dir/new.md",
      "old dir/old.md"
    ]);
    expect(unstagedDiffArgs("x.md")).toEqual([
      "diff",
      "--no-color",
      "--",
      "x.md"
    ]);
    expect(untrackedDiffArgs("x.md")).toEqual([
      "diff",
      "--no-color",
      "--no-index",
      "--",
      "/dev/null",
      "x.md"
    ]);
    expect(untrackedDiffArgs("x.md", "NUL")).toEqual([
      "diff",
      "--no-color",
      "--no-index",
      "--",
      "NUL",
      "x.md"
    ]);
  });
});

describe("review seam builders (CR-2026-08-03-session-review-autocommit)", () => {
  it("numstat over tracked paths: HEAD, no renames, -z, paths behind --", async () => {
    const { numstatHeadArgs } = await import(
      "../src/commands"
    );
    expect(numstatHeadArgs(["a.md", "sub/b file.md"])).toEqual([
      "diff",
      "HEAD",
      "--numstat",
      "--no-renames",
      "-z",
      "--",
      "a.md",
      "sub/b file.md"
    ]);
    // Option-shaped filename stays inert data behind --.
    expect(numstatHeadArgs(["--cached"]).slice(-2)).toEqual(["--", "--cached"]);
  });

  it("untracked numstat: --no-index against the platform null device", async () => {
    const { untrackedNumstatArgs } = await import(
      "../src/commands"
    );
    expect(untrackedNumstatArgs("new.md")).toEqual([
      "diff",
      "--numstat",
      "--no-index",
      "-z",
      "--",
      "/dev/null",
      "new.md"
    ]);
    expect(untrackedNumstatArgs("new.md", "NUL")[5]).toBe("NUL");
  });

  it("untracked split probe: ls-files --others over the path set", async () => {
    const { untrackedListArgs } = await import(
      "../src/commands"
    );
    expect(untrackedListArgs(["a.md", "b.md"])).toEqual([
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      "a.md",
      "b.md"
    ]);
  });

  it("stagePathsArgs stages the whole set behind one --", async () => {
    const { stagePathsArgs } = await import(
      "../src/commands"
    );
    expect(stagePathsArgs(["sessions/note.md", "media/inbound/x.png"])).toEqual(
      ["add", "--", "sessions/note.md", "media/inbound/x.png"]
    );
    expect(stagePathsArgs(["-rf"])).toEqual(["add", "--", "-rf"]);
  });
});

describe("commitArgs (git-commit-push CR)", () => {
  it("passes the message as one argv element after -m", async () => {
    const { commitArgs } = await import("../src/commands");
    expect(commitArgs("docs: bring architecture current")).toEqual([
      "commit",
      "-m",
      "docs: bring architecture current"
    ]);
  });

  it("passes hostile messages verbatim — argv makes them inert data", async () => {
    const { commitArgs } = await import("../src/commands");
    const multiline = "subject line\n\nbody with `backticks` and $(subshell)";
    expect(commitArgs(multiline)).toEqual(["commit", "-m", multiline]);
    const dashy = "-m --amend --no-verify";
    expect(commitArgs(dashy)).toEqual(["commit", "-m", dashy]);
  });
});

describe("pushArgs (git-commit-push CR)", () => {
  it("is the bare push — no remote, refspec, set-upstream, or force", async () => {
    const { pushArgs } = await import("../src/commands");
    expect(pushArgs()).toEqual(["push"]);
  });
});

describe("resetArgs (git-row-open-delete-icons CR)", () => {
  it("restores from the INDEX with the -- separator", async () => {
    const { resetArgs } = await import("../src/commands");
    expect(resetArgs("notes/a.md")).toEqual(["checkout", "--", "notes/a.md"]);
  });

  it("keeps option-looking and spaced paths as single inert elements", async () => {
    const { resetArgs } = await import("../src/commands");
    expect(resetArgs("-rf")).toEqual(["checkout", "--", "-rf"]);
    expect(resetArgs("a b.md")).toEqual(["checkout", "--", "a b.md"]);
  });

  it("is UNCHANGED by the staged-deletion reset — still never touches the index", async () => {
    // The regression guard CR-2026-09-16-git-pane-sweep-and-staged-reset's
    // test plan names. That CR narrowed the IMPLEMENTATION rule to "reset
    // never touches the index EXCEPT on a staged deletion", and the whole
    // force of "except" is that this builder — the one every other row
    // kind's reset uses — did not move. `checkout` restores from the
    // index and names it nowhere in argv; `--staged` appearing here would
    // turn a staged-only modification's reset from a no-op into a
    // surprise unstage (request acceptance item 3).
    const { resetArgs } = await import("../src/commands");
    const argv = resetArgs("notes/a.md");
    expect(argv).toEqual(["checkout", "--", "notes/a.md"]);
    expect(argv).not.toContain("--staged");
    expect(argv).not.toContain("--source=HEAD");
    expect(argv[0]).toBe("checkout");
  });
});

describe("restoreStagedDeletionArgs (CR-2026-09-16, DP1 mechanism A)", () => {
  it("restores index and worktree from HEAD in ONE command, -- before the path", async () => {
    // DP1 chose the atomic form over `restore --staged` then
    // `checkout --`: the two-step can fail between its halves and leave
    // the deletion unstaged with the file still gone. Verified against
    // real git 2.54.0 on 2026-09-16 to leave `git status` empty.
    const { restoreStagedDeletionArgs } = await import(
      "../src/commands"
    );
    expect(restoreStagedDeletionArgs("notes/a.md")).toEqual([
      "restore",
      "--source=HEAD",
      "--staged",
      "--worktree",
      "--",
      "notes/a.md"
    ]);
  });

  it("keeps option-looking and spaced paths as single inert elements", async () => {
    const { restoreStagedDeletionArgs } = await import(
      "../src/commands"
    );
    // `--` is the whole reason a path like this is inert; assert its
    // POSITION, not merely its presence.
    for (const path of ["-rf", "a b.md", "--cached"]) {
      const argv = restoreStagedDeletionArgs(path);
      expect(argv[argv.length - 2]).toBe("--");
      expect(argv[argv.length - 1]).toBe(path);
    }
  });

  it("is the ONLY reset builder that names the index", async () => {
    // The narrowed rule, expressed as an assertion rather than only a
    // comment: exactly one of the two reset builders touches `--staged`.
    const { resetArgs, restoreStagedDeletionArgs } = await import(
      "../src/commands"
    );
    const builders = [resetArgs, restoreStagedDeletionArgs];
    const touching = builders.filter((b) => b("p.md").includes("--staged"));
    expect(touching).toEqual([restoreStagedDeletionArgs]);
  });
});

describe("history detail argv builders (git-commit-history)", () => {
  it("fetches one commit's full message with -s %B", async () => {
    const { showMessageArgs } = await import("../src/commands");
    expect(showMessageArgs("abc123")).toEqual([
      "show",
      "-s",
      "--format=%B",
      "abc123"
    ]);
  });

  it("fetches one commit's file list as pure -z name-status records", async () => {
    const { showNameStatusArgs } = await import(
      "../src/commands"
    );
    expect(showNameStatusArgs("abc123")).toEqual([
      "show",
      "--name-status",
      "-z",
      "--format=",
      "--diff-merges=first-parent",
      "abc123"
    ]);
  });

  it("fetches one file's diff in a commit, naming both sides of a rename", async () => {
    const { showFileDiffArgs } = await import(
      "../src/commands"
    );
    expect(showFileDiffArgs("abc123", "new.md")).toEqual([
      "show",
      "--no-color",
      "--format=",
      "--diff-merges=first-parent",
      "abc123",
      "--",
      "new.md"
    ]);
    expect(showFileDiffArgs("abc123", "new.md", "old.md")).toEqual([
      "show",
      "--no-color",
      "--format=",
      "--diff-merges=first-parent",
      "abc123",
      "--",
      "new.md",
      "old.md"
    ]);
  });

  it("lists unpushed commits as HEAD minus the upstream, nothing else", async () => {
    const { unpushedArgs } = await import("../src/commands");
    expect(unpushedArgs()).toEqual(["rev-list", "HEAD", "^@{upstream}"]);
  });
});

/**
 * The staged-deletion collision probe (review round 2). The shape of
 * this argv IS the fix: get it wrong and a file the user never gave git
 * is destroyed with no copy anywhere.
 */
describe("worktreeCollisionProbeArgs", () => {
  it("builds the probe with the path behind --", async () => {
    const { worktreeCollisionProbeArgs } = await import(
      "../src/commands"
    );
    expect(worktreeCollisionProbeArgs(["notes/a.md"])).toEqual([
      "ls-files",
      "--others",
      "-z",
      "--",
      "notes/a.md"
    ]);
  });

  it("takes a LIST, so callers can pass every ancestor and batch rows", async () => {
    // Round 5. The caller passes `restoreTouchedPaths(path)` at the
    // execution-time guard, and the union of every staged-deletion row's
    // touched paths at refresh time — one spawn instead of one per row.
    const { worktreeCollisionProbeArgs } = await import(
      "../src/commands"
    );
    expect(worktreeCollisionProbeArgs(["a", "a/b", "a/b/c.md"])).toEqual([
      "ls-files",
      "--others",
      "-z",
      "--",
      "a",
      "a/b",
      "a/b/c.md"
    ]);
  });

  it("puts EVERY pathspec behind the --, not just the first", async () => {
    // A path that slipped in front of `--` would be parsed as an option.
    const { worktreeCollisionProbeArgs } = await import(
      "../src/commands"
    );
    const args = worktreeCollisionProbeArgs(["a", "--cached"]);
    expect(args.indexOf("--")).toBe(3);
    expect(args.slice(4)).toEqual(["a", "--cached"]);
  });

  it("does NOT pass --exclude-standard, and that is the whole fix", async () => {
    // `untrackedListArgs` above DOES pass it, correctly: there the
    // question is "is this reviewable dirt" and an ignored file is not.
    // Here the question is "would the restore overwrite something", and
    // `git restore --source=HEAD --staged --worktree` overwrites an
    // IGNORED file exactly as happily as a listed one. Adding the flag
    // re-opens the round-2 blocker — a data-loss bug — and every other
    // assertion in this file would stay green, so it is pinned here.
    const { worktreeCollisionProbeArgs } = await import(
      "../src/commands"
    );
    expect(worktreeCollisionProbeArgs(["x.md"])).not.toContain(
      "--exclude-standard"
    );
  });

  it("keeps a path that looks like an option as a path", async () => {
    const { worktreeCollisionProbeArgs } = await import(
      "../src/commands"
    );
    const args = worktreeCollisionProbeArgs(["--cached"]);
    expect(args[args.indexOf("--") + 1]).toBe("--cached");
  });
});

/**
 * `statusArgs()` deliberately stays WITHOUT `--ignored` (review round 2).
 * The obvious fix for the blocker was to widen it and read the `!` rows;
 * it cannot work, and this pins the decision so nobody re-derives it.
 */
describe("statusArgs and --ignored", () => {
  it("does not ask for ignored entries", () => {
    // `--ignored=traditional` recurses into ignored directories and emits
    // a row per file (`node_modules/**` — thousands). `--ignored=matching`
    // COLLAPSES a wholly-ignored directory to one `! build/` record
    // naming no files, so it cannot answer "is `build/tracked.md`
    // occupied" at all. The per-path probe above answers it instead, and
    // nothing ignored ever reaches the pane. Measured against git 2.54.0;
    // the collapse is asserted live in tests/git/runner.test.ts.
    expect(statusArgs()).not.toContain("--ignored");
    expect(statusArgs().some((a) => a.startsWith("--ignored"))).toBe(false);
  });
});

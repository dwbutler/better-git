/**
 * Pull, background fetch and the auto-push / auto-pull decisions.
 *
 * The pure half is table-tested. The half that matters most — that a
 * pull from this plugin can only fast-forward, whatever the user's git
 * config says — runs the real git binary against a throwaway remote.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  fastForwardArgs,
  fetchArgs,
  pushArgs,
  pushDryRunArgs,
  statusArgs
} from "../src/commands";
import { GitRunner } from "../src/runner";
import type { GitResult as GitResultLike } from "../src/runner";
import { DEFAULT_SETTINGS, parseSettings } from "../src/settings";
import { parseStatus } from "../src/status";
import {
  FETCH_FOCUS_GAP_MS,
  FETCH_INTERVAL_MS,
  autoPushRefusal,
  branchesPushWouldCreate,
  executeFastForward,
  executePull,
  fetchDue,
  pullNotice,
  pullState,
  shouldAutoPull,
  shouldAutoPush,
  autoSyncAction,
  autoSyncDivergedNotice,
  autoMergeNotice,
  executeAutoMerge,
  pathsInTheWay,
  syncWhileHidden,
  uncommittedPaths
} from "../src/write";

describe("parseSettings", () => {
  it("no data.json: fetch on, the two that move commits off", () => {
    expect(parseSettings(null)).toEqual({
      backgroundFetch: true,
      autoPull: false,
      autoPush: false
    });
    expect(parseSettings(undefined)).toEqual(DEFAULT_SETTINGS);
  });

  it("honours real booleans", () => {
    expect(
      parseSettings({ backgroundFetch: false, autoPull: true, autoPush: true })
    ).toEqual({ backgroundFetch: false, autoPull: true, autoPush: true });
  });

  it("a non-boolean never switches anything on", () => {
    expect(
      parseSettings({ autoPull: "true", autoPush: 1, backgroundFetch: null })
    ).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings("nonsense")).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings([true, true, true])).toEqual(DEFAULT_SETTINGS);
  });

  it("ignores the repoPath an old install left behind, and does not keep it", () => {
    const parsed = parseSettings({ repoPath: "/somewhere", autoPush: true });
    expect(parsed).toEqual({ ...DEFAULT_SETTINGS, autoPush: true });
    expect(Object.keys(parsed).sort()).toEqual([
      "autoPull",
      "autoPush",
      "backgroundFetch"
    ]);
  });

  it("returns a fresh object, never the shared default", () => {
    expect(parseSettings(null)).not.toBe(DEFAULT_SETTINGS);
  });
});

describe("fetchArgs / fastForwardArgs", () => {
  it("fetch is bare — no remote, no prune, no all", () => {
    expect(fetchArgs()).toEqual(["fetch"]);
  });

  it("the fast-forward is a merge that cannot merge, stash, or replace an ignored file", () => {
    expect(fastForwardArgs("refs/heads/main")).toEqual([
      "-c",
      "pull.twohead=ort",
      "--config-env=branch.main.mergeoptions=BETTER_GIT_EMPTY",
      "merge",
      "--ff-only",
      "--no-autostash",
      "--no-overwrite-ignore",
      "--no-squash",
      "@{upstream}"
    ]);
  });

  it("detached HEAD has no branch options to empty", () => {
    expect(fastForwardArgs(null).slice(0, 3)).toEqual([
      "-c",
      "pull.twohead=ort",
      "merge"
    ]);
  });

  it("the dry run is the bare push, not performed", () => {
    expect(pushDryRunArgs()).toEqual(["push", "--dry-run", "--porcelain"]);
  });
});

describe("pullState", () => {
  it("disabled with no upstream", () => {
    expect(pullState(null, null)).toEqual({
      enabled: false,
      reason: "no_upstream"
    });
  });

  it("disabled when the upstream branch is gone — nothing to pull from", () => {
    expect(pullState("origin/feature-x", null)).toEqual({
      enabled: false,
      reason: "upstream_gone"
    });
  });

  it("enabled even at +0 -0: the count is only as fresh as the last fetch", () => {
    expect(pullState("origin/main", { ahead: 0, behind: 0 })).toEqual({
      enabled: true,
      reason: "ready"
    });
    expect(pullState("origin/main", { ahead: 2, behind: 3 }).enabled).toBe(
      true
    );
  });
});

describe("shouldAutoPush", () => {
  const on = { ...DEFAULT_SETTINGS, autoPush: true };
  const ab = { ahead: 0, behind: 0 };

  it("off by default", () => {
    expect(shouldAutoPush(DEFAULT_SETTINGS, "origin/main", ab)).toBe(false);
  });

  it("on, with a live upstream", () => {
    expect(shouldAutoPush(on, "origin/main", ab)).toBe(true);
  });

  it("never without an upstream", () => {
    expect(shouldAutoPush(on, null, null)).toBe(false);
  });

  it("never recreates a gone upstream unasked", () => {
    expect(shouldAutoPush(on, "origin/feature-x", null)).toBe(false);
  });
});

describe("shouldAutoPull", () => {
  const on = { ...DEFAULT_SETTINGS, autoPull: true };
  const status = (
    ahead: number,
    behind: number,
    conflicted: number = 0
  ): Parameters<typeof shouldAutoPull>[1] => ({
    upstream: "origin/main",
    ab: { ahead, behind },
    conflicted: Array.from({ length: conflicted }, (_, i) => ({
      path: `c${i}.md`,
      kind: "conflicted" as const,
      area: "conflicted" as const
    }))
  });

  it("off by default, even when strictly behind", () => {
    expect(shouldAutoPull(DEFAULT_SETTINGS, status(0, 3))).toBe(false);
  });

  it("on and strictly behind: pulls", () => {
    expect(shouldAutoPull(on, status(0, 3))).toBe(true);
  });

  it("nothing to pull: does nothing", () => {
    expect(shouldAutoPull(on, status(0, 0))).toBe(false);
    expect(shouldAutoPull(on, status(2, 0))).toBe(false);
  });

  it("DIVERGED never auto-pulls — the case that could need a merge", () => {
    expect(shouldAutoPull(on, status(1, 3))).toBe(false);
  });

  it("never mid-merge", () => {
    expect(shouldAutoPull(on, status(0, 3, 1))).toBe(false);
  });

  it("needs background fetch on", () => {
    expect(
      shouldAutoPull({ ...on, backgroundFetch: false }, status(0, 3))
    ).toBe(false);
  });

  it("never without an upstream, or with one that is gone", () => {
    expect(
      shouldAutoPull(on, { upstream: null, ab: null, conflicted: [] })
    ).toBe(false);
    expect(
      shouldAutoPull(on, { upstream: "origin/x", ab: null, conflicted: [] })
    ).toBe(false);
  });
});

describe("autoSyncAction", () => {
  const both = { ...DEFAULT_SETTINGS, autoPull: true, autoPush: true };
  const status = (
    ahead: number,
    behind: number,
    conflicted: number = 0
  ): Parameters<typeof autoSyncAction>[1] => ({
    upstream: "origin/main",
    ab: { ahead, behind },
    conflicted: Array.from({ length: conflicted }, (_, i) => ({
      path: `c${i}.md`,
      kind: "conflicted" as const,
      area: "conflicted" as const
    }))
  });

  it("does nothing by default, whatever the counts", () => {
    for (const [a, b] of [[0, 0], [2, 0], [0, 2], [2, 2]]) {
      expect(autoSyncAction(DEFAULT_SETTINGS, status(a, b))).toBe("none");
    }
  });

  it("pushes commits made anywhere when strictly ahead", () => {
    expect(autoSyncAction({ ...DEFAULT_SETTINGS, autoPush: true }, status(6, 0))).toBe("push");
    expect(autoSyncAction(both, status(1, 0))).toBe("push");
  });

  it("pulls when strictly behind", () => {
    expect(autoSyncAction({ ...DEFAULT_SETTINGS, autoPull: true }, status(0, 1))).toBe("pull");
    expect(autoSyncAction(both, status(0, 4))).toBe("pull");
  });

  it("each switch acts only in its own direction", () => {
    expect(autoSyncAction({ ...DEFAULT_SETTINGS, autoPull: true }, status(3, 0))).toBe("none");
    expect(autoSyncAction({ ...DEFAULT_SETTINGS, autoPush: true }, status(0, 3))).toBe("none");
  });

  it("DIVERGED merges when auto-pull is on", () => {
    expect(autoSyncAction(both, status(6, 1))).toBe("merge");
    expect(autoSyncAction({ ...DEFAULT_SETTINGS, autoPull: true }, status(6, 1))).toBe("merge");
  });

  it("DIVERGED with only auto-push on: reported, nothing merges", () => {
    expect(autoSyncAction({ ...DEFAULT_SETTINGS, autoPush: true }, status(6, 1))).toBe("diverged");
  });

  it("in sync: nothing", () => {
    expect(autoSyncAction(both, status(0, 0))).toBe("none");
  });

  it("never mid-merge", () => {
    expect(autoSyncAction(both, status(2, 0, 1))).toBe("none");
    expect(autoSyncAction(both, status(0, 2, 1))).toBe("none");
  });

  it("needs background fetch on: the schedule is the fetch's", () => {
    expect(autoSyncAction({ ...both, backgroundFetch: false }, status(2, 0))).toBe("none");
  });

  it("never without an upstream, and never recreates a gone one", () => {
    expect(autoSyncAction(both, { upstream: null, ab: null, conflicted: [] })).toBe("none");
    expect(
      autoSyncAction(both, { upstream: "origin/feature-x", ab: null, conflicted: [] })
    ).toBe("none");
  });
});

describe("autoSyncDivergedNotice", () => {
  it("names the upstream and both counts, and says what to do", () => {
    const text = autoSyncDivergedNotice("origin/master", { ahead: 6, behind: 1 });
    expect(text).toContain("origin/master");
    expect(text).toContain("6 to push");
    expect(text).toContain("1 to pull");
    expect(text).toContain("the remote would refuse the push");
    expect(text).toContain("Turn on Pull automatically");
  });
});

describe("syncWhileHidden", () => {
  it("a bare fetch waits for the window to be visible", () => {
    expect(syncWhileHidden(DEFAULT_SETTINGS)).toBe(false);
  });

  it("auto-pull or auto-push keeps the clock running in the background", () => {
    expect(syncWhileHidden({ ...DEFAULT_SETTINGS, autoPush: true })).toBe(true);
    expect(syncWhileHidden({ ...DEFAULT_SETTINGS, autoPull: true })).toBe(true);
  });

  it("not without background fetch", () => {
    expect(
      syncWhileHidden({ ...DEFAULT_SETTINGS, backgroundFetch: false, autoPush: true })
    ).toBe(false);
  });
});

describe("fetchDue", () => {
  it("due when no fetch has been started yet", () => {
    expect(fetchDue(1_000, null, FETCH_INTERVAL_MS)).toBe(true);
  });

  it("not due inside the gap, due at it", () => {
    expect(fetchDue(FETCH_INTERVAL_MS - 1, 0, FETCH_INTERVAL_MS)).toBe(false);
    expect(fetchDue(FETCH_INTERVAL_MS, 0, FETCH_INTERVAL_MS)).toBe(true);
  });

  it("focus asks for a shorter gap than the interval", () => {
    expect(FETCH_FOCUS_GAP_MS).toBeLessThan(FETCH_INTERVAL_MS);
    expect(fetchDue(FETCH_FOCUS_GAP_MS, 0, FETCH_FOCUS_GAP_MS)).toBe(true);
    expect(fetchDue(FETCH_FOCUS_GAP_MS, 0, FETCH_INTERVAL_MS)).toBe(false);
  });
});

describe("pullNotice", () => {
  it("names the upstream on success", () => {
    expect(pullNotice({ kind: "pulled" }, "origin/main")).toBe(
      "Pulled from origin/main"
    );
    expect(pullNotice({ kind: "up_to_date" }, "origin/main")).toBe(
      "Already up to date with origin/main"
    );
  });

  it("diverged says nothing changed and what to do", () => {
    const text = pullNotice(
      { kind: "diverged", ahead: 2, behind: 5 },
      "origin/main"
    );
    expect(text).toContain("2 to push, 5 to pull");
    expect(text).toContain("Nothing was changed");
    expect(text).toContain("Merge or rebase in a terminal");
  });

  it("a failure carries git's own words", () => {
    expect(
      pullNotice(
        { kind: "failed", during: "merge", message: "fatal: boom" },
        "origin/main"
      )
    ).toBe("Pull failed: fatal: boom");
  });

  it("a timeout says which half, because only one of them can leave a mess", () => {
    expect(
      pullNotice({ kind: "timeout", during: "fetch" }, "origin/main")
    ).toContain("Nothing was changed");
    expect(
      pullNotice({ kind: "timeout", during: "merge" }, "origin/main")
    ).toContain("check in a terminal");
  });
});

/**
 * A bare remote and two clones of it: `local` is the vault's repository,
 * `other` stands in for another machine pushing to the same remote.
 */
function fixture(): { local: string; other: string } {
  const base = mkdtempSync(join(tmpdir(), "dgit-sync-"));
  const remote = join(base, "remote.git");
  const local = join(base, "local");
  const other = join(base, "other");
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] })
      .toString()
      .trim();

  git(base, "init", "-q", "--bare", "-b", "main", remote);
  git(base, "clone", "-q", remote, other);
  identify(other);
  writeFileSync(join(other, "a.md"), "one\n");
  writeFileSync(join(other, "b.md"), "bee\n");
  git(other, "add", "--", "a.md", "b.md");
  git(other, "commit", "-q", "-m", "init");
  git(other, "push", "-q", "-u", "origin", "HEAD:main");
  git(base, "clone", "-q", remote, local);
  identify(local);
  return { local, other };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"]
  })
    .toString()
    .trim();
}

function identify(dir: string): void {
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
}

/** Commit a change to `file` in `dir`; optionally push it. */
function commit(dir: string, file: string, content: string, push = false): void {
  writeFileSync(join(dir, file), content);
  git(dir, "add", "--", file);
  git(dir, "commit", "-q", "-m", `edit ${file}`);
  if (push) git(dir, "push", "-q");
}

function pull(dir: string): ReturnType<typeof executePull> {
  const runner = new GitRunner(dir);
  return executePull(
    (args) => runner.run(args),
    (args) => runner.run(args)
  );
}

async function ab(dir: string): Promise<{ ahead: number; behind: number } | null> {
  const res = await new GitRunner(dir).run(statusArgs());
  if (!res.ok) throw new Error(res.message);
  const parsed = parseStatus(res.stdout);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.status.ab;
}

describe("fetch (real git)", () => {
  it("moves the behind count and nothing in the working tree", async () => {
    const { local, other } = fixture();
    commit(other, "a.md", "two\n", true);
    expect(await ab(local)).toEqual({ ahead: 0, behind: 0 });
    const head = git(local, "rev-parse", "HEAD");

    const res = await new GitRunner(local).run(fetchArgs());
    expect(res.ok).toBe(true);

    expect(await ab(local)).toEqual({ ahead: 0, behind: 1 });
    expect(git(local, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(local, "a.md"), "utf8")).toBe("one\n");
  });
});

describe("executePull (real git)", () => {
  it("behind only: fast-forwards and reports pulled", async () => {
    const { local, other } = fixture();
    commit(other, "a.md", "two\n", true);

    expect(await pull(local)).toEqual({ kind: "pulled" });

    expect(readFileSync(join(local, "a.md"), "utf8")).toBe("two\n");
    expect(await ab(local)).toEqual({ ahead: 0, behind: 0 });
  });

  it("nothing new: reports up to date, HEAD untouched", async () => {
    const { local } = fixture();
    const head = git(local, "rev-parse", "HEAD");
    expect(await pull(local)).toEqual({ kind: "up_to_date" });
    expect(git(local, "rev-parse", "HEAD")).toBe(head);
  });

  it("only ahead: up to date, the local commit stays", async () => {
    const { local } = fixture();
    commit(local, "b.md", "mine\n");
    const head = git(local, "rev-parse", "HEAD");
    expect(await pull(local)).toEqual({ kind: "up_to_date" });
    expect(git(local, "rev-parse", "HEAD")).toBe(head);
  });

  /**
   * THE case the fast-forward-only rule exists for. Both sides edit the
   * same line, so a merge or a rebase here WOULD conflict.
   */
  function diverge(): { local: string; head: string } {
    const { local, other } = fixture();
    commit(other, "a.md", "theirs\n", true);
    commit(local, "a.md", "mine\n");
    return { local, head: git(local, "rev-parse", "HEAD") };
  }

  function expectUntouched(local: string, head: string): void {
    expect(git(local, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(local, "a.md"), "utf8")).toBe("mine\n");
    expect(git(local, "status", "--porcelain")).toBe("");
    const gitDir = join(local, ".git");
    expect(existsSync(join(gitDir, "MERGE_HEAD"))).toBe(false);
    expect(existsSync(join(gitDir, "rebase-merge"))).toBe(false);
    expect(existsSync(join(gitDir, "rebase-apply"))).toBe(false);
  }

  it("diverged: refuses, reports the counts, starts no merge", async () => {
    const { local, head } = diverge();
    expect(await pull(local)).toEqual({
      kind: "diverged",
      ahead: 1,
      behind: 1
    });
    expectUntouched(local, head);
  });

  it("diverged with pull.rebase=true: STILL refuses, starts no rebase", async () => {
    const { local, head } = diverge();
    git(local, "config", "pull.rebase", "true");
    expect((await pull(local)).kind).toBe("diverged");
    expectUntouched(local, head);
  });

  it("diverged with pull.ff=false (always merge): STILL refuses", async () => {
    const { local, head } = diverge();
    git(local, "config", "pull.ff", "false");
    expect((await pull(local)).kind).toBe("diverged");
    expectUntouched(local, head);
  });

  it("uncommitted edit to a file the pull changes: refused, the edit survives", async () => {
    const { local, other } = fixture();
    commit(other, "a.md", "theirs\n", true);
    writeFileSync(join(local, "a.md"), "UNSAVED WORK\n");
    const head = git(local, "rev-parse", "HEAD");

    const outcome = await pull(local);

    expect(outcome.kind).toBe("failed");
    expect(readFileSync(join(local, "a.md"), "utf8")).toBe("UNSAVED WORK\n");
    expect(git(local, "rev-parse", "HEAD")).toBe(head);
  });

  it("the same with merge.autoStash=true: no stash is made, the edit survives", async () => {
    const { local, other } = fixture();
    commit(other, "a.md", "theirs\n", true);
    git(local, "config", "merge.autoStash", "true");
    git(local, "config", "rebase.autoStash", "true");
    writeFileSync(join(local, "a.md"), "UNSAVED WORK\n");

    const head = git(local, "rev-parse", "HEAD");

    const outcome = await pull(local);

    expect(outcome.kind).toBe("failed");
    expect(readFileSync(join(local, "a.md"), "utf8")).toBe("UNSAVED WORK\n");
    expect(git(local, "stash", "list")).toBe("");
    expect(git(local, "rev-parse", "HEAD")).toBe(head);
  });

  it("an untracked file where the pull adds one: refused, the file survives", async () => {
    const { local, other } = fixture();
    commit(other, "new.md", "theirs\n", true);
    writeFileSync(join(local, "new.md"), "MINE, UNTRACKED\n");
    const head = git(local, "rev-parse", "HEAD");

    const outcome = await pull(local);

    expect(outcome.kind).toBe("failed");
    expect(readFileSync(join(local, "new.md"), "utf8")).toBe(
      "MINE, UNTRACKED\n"
    );
    expect(git(local, "rev-parse", "HEAD")).toBe(head);
  });

  /**
   * The case `git pull` cannot be told to refuse, and the reason the
   * pane's pull is fetch + merge: an untracked file that is IGNORED here
   * but committed elsewhere. A plain fast-forward replaces it without a
   * word, and nothing holds the old bytes.
   */
  function ignoredCollision(): { local: string; head: string } {
    const { local, other } = fixture();
    writeFileSync(join(other, "state.log"), "theirs\n");
    git(other, "add", "-f", "--", "state.log");
    git(other, "commit", "-q", "-m", "add state.log");
    git(other, "push", "-q");
    writeFileSync(join(local, ".git", "info", "exclude"), "*.log\n");
    writeFileSync(join(local, "state.log"), "MINE, IGNORED\n");
    return { local, head: git(local, "rev-parse", "HEAD") };
  }

  it("an IGNORED untracked file where the pull adds one: refused, the file survives", async () => {
    const { local, head } = ignoredCollision();

    const outcome = await pull(local);

    expect(outcome.kind).toBe("failed");
    expect(readFileSync(join(local, "state.log"), "utf8")).toBe(
      "MINE, IGNORED\n"
    );
    expect(git(local, "rev-parse", "HEAD")).toBe(head);
  });

  it("the hazard is real: a plain `git pull --ff-only` there destroys the file", () => {
    const { local } = ignoredCollision();
    git(local, "pull", "-q", "--ff-only");
    expect(readFileSync(join(local, "state.log"), "utf8")).toBe("theirs\n");
  });

  it("remote unreachable while the stale counts read diverged: git's failure, NOT 'diverged'", async () => {
    const { local, head } = diverge();
    // The counts are now +1 -1 in the tracking refs, and then the remote
    // goes away. A pull that classified on those counts would tell the
    // user to merge, hiding that it never reached the remote.
    git(local, "fetch", "-q");
    expect(await ab(local)).toEqual({ ahead: 1, behind: 1 });
    git(local, "remote", "set-url", "origin", join(local, "..", "gone.git"));

    const outcome = await pull(local);

    expect(outcome).toMatchObject({ kind: "failed", during: "fetch" });
    expectUntouched(local, head);
  });

  /**
   * The diverged tests above never reach the merge: status answers
   * first. These run the merge command ITSELF on a diverged branch, so
   * they fail if `--ff-only` is ever dropped from it — the case that
   * matters when a commit lands between the status and the merge.
   */
  describe("the merge command alone, on a diverged branch", () => {
    const configs: [string, string[][]][] = [
      ["no config", []],
      ["merge.ff=false", [["merge.ff", "false"]]],
      ["pull.twohead=ours", [["pull.twohead", "ours"]]],
      ["branch.main.mergeoptions=-s ours", [["branch.main.mergeoptions", "-s ours"]]],
      ["branch.main.mergeoptions=--no-ff", [["branch.main.mergeoptions", "--no-ff"]]]
    ];
    for (const [name, pairs] of configs) {
      it(`${name}: refuses and changes nothing`, async () => {
        const { local, head } = diverge();
        git(local, "fetch", "-q");
        for (const [key, value] of pairs) git(local, "config", key, value);

        const res = await new GitRunner(local).run(
          fastForwardArgs("refs/heads/main")
        );

        expect(res.ok).toBe(false);
        expectUntouched(local, head);
      });
    }
  });

  /**
   * Strictly behind, with config that makes a plain `merge --ff-only`
   * do something else and still exit 0. Measured on git 2.56: `ours`
   * writes a merge commit that discards the upstream's change; `--squash`
   * changes the files and leaves HEAD where it was.
   */
  describe("strictly behind, with merge config that defeats --ff-only", () => {
    const configs: [string, string, string][] = [
      ["pull.twohead=ours", "pull.twohead", "ours"],
      ["branch.main.mergeoptions=-s ours", "branch.main.mergeoptions", "-s ours"],
      ["branch.main.mergeoptions=--squash", "branch.main.mergeoptions", "--squash"],
      ["branch.main.mergeoptions=--no-such-option", "branch.main.mergeoptions", "--no-such-option"]
    ];
    for (const [name, key, value] of configs) {
      it(`${name}: still a plain fast-forward to the upstream`, async () => {
        const { local, other } = fixture();
        commit(other, "a.md", "theirs\n", true);
        git(local, "config", key, value);

        expect(await pull(local)).toEqual({ kind: "pulled" });

        expect(git(local, "rev-parse", "HEAD")).toBe(
          git(other, "rev-parse", "HEAD")
        );
        expect(readFileSync(join(local, "a.md"), "utf8")).toBe("theirs\n");
        expect(git(local, "status", "--porcelain")).toBe("");
      });
    }

    it("the hazard is real: without the overrides, `ours` exits 0 with a merge commit", () => {
      const { local, other } = fixture();
      commit(other, "a.md", "theirs\n", true);
      git(local, "config", "pull.twohead", "ours");
      git(local, "fetch", "-q");
      git(local, "merge", "-q", "--ff-only", "@{upstream}");
      expect(git(local, "rev-parse", "HEAD")).not.toBe(
        git(other, "rev-parse", "HEAD")
      );
      expect(readFileSync(join(local, "a.md"), "utf8")).toBe("one\n");
    });

    it("a branch name containing '=' still gets its options emptied", async () => {
      const { local, other } = fixture();
      git(local, "checkout", "-q", "--no-track", "-b", "a=b");
      git(local, "push", "-q", "-u", "origin", "a=b");
      git(other, "fetch", "-q");
      git(other, "checkout", "-q", "a=b");
      commit(other, "a.md", "theirs\n", true);
      git(local, "config", "branch.a=b.mergeoptions", "-s ours");

      expect(await pull(local)).toEqual({ kind: "pulled" });
      expect(git(local, "rev-parse", "HEAD")).toBe(
        git(other, "rev-parse", "HEAD")
      );
    });
  });

  it("uncommitted edit to an UNRELATED file: pulls, the edit survives", async () => {
    const { local, other } = fixture();
    commit(other, "a.md", "theirs\n", true);
    writeFileSync(join(local, "b.md"), "UNSAVED WORK\n");

    expect(await pull(local)).toEqual({ kind: "pulled" });

    expect(readFileSync(join(local, "a.md"), "utf8")).toBe("theirs\n");
    expect(readFileSync(join(local, "b.md"), "utf8")).toBe("UNSAVED WORK\n");
  });

  it("no upstream: fails with git's message, not 'diverged'", async () => {
    const { local } = fixture();
    // --no-track: with `branch.autoSetupMerge=always` in the developer's
    // own config the new branch would track local `main` and pull fine.
    git(local, "checkout", "-q", "--no-track", "-b", "solo");
    const outcome = await pull(local);
    expect(outcome.kind).toBe("failed");
  });
});

describe("plugin settings persistence", () => {
  async function load(data: unknown) {
    const { default: BetterGitPlugin } = await import("../src/main");
    const plugin = new (BetterGitPlugin as unknown as new (
      app: unknown,
      manifest: unknown
    ) => InstanceType<typeof BetterGitPlugin>)({}, {});
    const bag = plugin as unknown as { data: unknown; saves: unknown[] };
    bag.data = data;
    await plugin.onload();
    return { plugin, bag };
  }

  it("loading writes nothing: an untouched install has no data.json", async () => {
    const { plugin, bag } = await load(null);
    expect(plugin.settings).toEqual(DEFAULT_SETTINGS);
    expect(bag.saves).toEqual([]);
  });

  it("reads what was saved", async () => {
    const { plugin } = await load({ autoPush: true, backgroundFetch: false });
    expect(plugin.settings).toEqual({
      backgroundFetch: false,
      autoPull: false,
      autoPush: true
    });
  });

  it("a toggle takes effect at once and saves only the known keys", async () => {
    const { plugin, bag } = await load({ repoPath: "/old" });
    await plugin.updateSettings({ autoPull: true });
    expect(plugin.settings.autoPull).toBe(true);
    expect(bag.saves).toEqual([
      { backgroundFetch: true, autoPull: true, autoPush: false }
    ]);
  });
});

describe("executeFastForward (real git) — the automatic pull's half, no network", () => {
  it("does not fetch: with nothing fetched there is nothing to pull", async () => {
    const { local, other } = fixture();
    commit(other, "a.md", "two\n", true);
    const runner = new GitRunner(local);

    expect(await executeFastForward(
        (args) => runner.run(args),
        (args) => runner.run(args)
      )).toEqual({
      kind: "up_to_date"
    });
    expect(readFileSync(join(local, "a.md"), "utf8")).toBe("one\n");
  });

  it("after a fetch: fast-forwards", async () => {
    const { local, other } = fixture();
    commit(other, "a.md", "two\n", true);
    const runner = new GitRunner(local);
    expect((await runner.run(fetchArgs())).ok).toBe(true);

    expect(await executeFastForward(
        (args) => runner.run(args),
        (args) => runner.run(args)
      )).toEqual({
      kind: "pulled"
    });
    expect(readFileSync(join(local, "a.md"), "utf8")).toBe("two\n");
  });
});

describe("the automatic push's dry run (real git)", () => {
  async function wouldCreate(dir: string): Promise<string[]> {
    const res = await new GitRunner(dir).run(pushDryRunArgs());
    if (!res.ok) throw new Error(res.message);
    return branchesPushWouldCreate(res.stdout);
  }

  /** `local` on a pushed branch `feat` that tracks `origin/feat`. */
  function onFeature(): { local: string; other: string } {
    const { local, other } = fixture();
    git(local, "checkout", "-q", "--no-track", "-b", "feat");
    commit(local, "b.md", "feature\n");
    git(local, "push", "-q", "-u", "origin", "feat");
    return { local, other };
  }

  it("a live upstream with a commit to push: creates nothing", async () => {
    const { local } = fixture();
    commit(local, "b.md", "mine\n");
    expect(await wouldCreate(local)).toEqual([]);
  });

  it("the dry run pushes nothing", async () => {
    const { local, other } = fixture();
    commit(local, "b.md", "mine\n");
    await wouldCreate(local);
    git(other, "fetch", "-q");
    expect(git(other, "rev-parse", "origin/main")).toBe(
      git(other, "rev-parse", "HEAD")
    );
    expect(await ab(local)).toEqual({ ahead: 1, behind: 0 });
  });

  it("deleted on the remote, NOT pruned here: status still says in sync, the dry run says it would create it", async () => {
    const { local, other } = onFeature();
    git(other, "push", "-q", "origin", "--delete", "feat");
    git(local, "fetch", "-q");
    commit(local, "b.md", "more\n");

    // What makes this a hazard: nothing local shows the branch is gone.
    expect(await ab(local)).toEqual({ ahead: 1, behind: 0 });
    expect(
      shouldAutoPush(
        { ...DEFAULT_SETTINGS, autoPush: true },
        "origin/feat",
        await ab(local)
      )
    ).toBe(true);

    expect(await wouldCreate(local)).toEqual(["feat"]);
    expect(git(other, "ls-remote", "origin", "refs/heads/feat")).toBe("");
  });

  it("the hazard is real: a bare push there recreates the branch", () => {
    const { local, other } = onFeature();
    git(other, "push", "-q", "origin", "--delete", "feat");
    commit(local, "b.md", "more\n");
    git(local, "push", "-q");
    expect(git(other, "ls-remote", "origin", "refs/heads/feat")).not.toBe("");
  });

  it("push.default=current to a deleted branch that is NOT the upstream: still caught", async () => {
    const { local, other } = fixture();
    git(local, "config", "push.default", "current");
    git(local, "checkout", "-q", "-b", "feat", "--track", "origin/main");
    commit(local, "b.md", "feature\n");
    git(local, "push", "-q");
    git(other, "push", "-q", "origin", "--delete", "feat");
    commit(local, "b.md", "more\n");

    // The upstream, origin/main, is alive and well — a check that asked
    // about the upstream would say "exists" and the push would recreate
    // origin/feat.
    expect(await wouldCreate(local)).toEqual(["feat"]);
  });

  it("remote unreachable: the dry run FAILS, it does not report nothing to create", async () => {
    const { local } = fixture();
    commit(local, "b.md", "mine\n");
    git(local, "remote", "set-url", "origin", join(local, "..", "gone.git"));
    const res = await new GitRunner(local).run(pushDryRunArgs());
    expect(res.ok).toBe(false);
  });
});

describe("the background clock's decision after a fetch (real git)", () => {
  const both = { ...DEFAULT_SETTINGS, autoPull: true, autoPush: true };

  /** What maybeSync + autoSync decide: fetch, re-read status, decide. */
  async function afterFetch(dir: string): Promise<ReturnType<typeof autoSyncAction>> {
    const runner = new GitRunner(dir);
    const fetched = await runner.run(fetchArgs());
    if (!fetched.ok) throw new Error(fetched.message);
    const res = await runner.run(statusArgs());
    if (!res.ok) throw new Error(res.message);
    const parsed = parseStatus(res.stdout);
    if (!parsed.ok) throw new Error(parsed.error);
    return autoSyncAction(both, parsed.status);
  }

  it("commits made OUTSIDE the pane (a terminal, an agent) are pushed", async () => {
    const { local, other } = fixture();
    // Plain git, as an agent would: nothing the pane saw being made.
    commit(local, "a.md", "agent edit 1\n");
    commit(local, "b.md", "agent edit 2\n");

    expect(await afterFetch(local)).toBe("push");

    const runner = new GitRunner(local);
    const dry = await runner.run(pushDryRunArgs());
    expect(dry.ok).toBe(true);
    expect(branchesPushWouldCreate(dry.ok ? dry.stdout : "")).toEqual([]);
    expect((await runner.run(pushArgs())).ok).toBe(true);

    git(other, "pull", "-q", "--ff-only");
    expect(git(other, "rev-parse", "HEAD")).toBe(git(local, "rev-parse", "HEAD"));
    expect(await afterFetch(local)).toBe("none");
  });

  it("a remote that moved while local commits sat unpushed: merge", async () => {
    const { local, other } = fixture();
    commit(other, "b.md", "from elsewhere\n", true);
    commit(local, "a.md", "local\n");

    expect(await afterFetch(local)).toBe("merge");
    expect(await ab(local)).toEqual({ ahead: 1, behind: 1 });
  });

  it("strictly behind: pull", async () => {
    const { local, other } = fixture();
    commit(other, "b.md", "from elsewhere\n", true);
    expect(await afterFetch(local)).toBe("pull");
  });
});

describe("pathsInTheWay", () => {
  it("an exact path", () => {
    expect(pathsInTheWay(["a.md", "b.md"], ["a.md", "c.md"])).toEqual(["a.md"]);
  });

  it("the same path in another case: one file on macOS", () => {
    expect(pathsInTheWay(["notes.md"], ["Notes.md"])).toEqual(["notes.md"]);
  });

  it("a file where the other side has a directory, either way round", () => {
    expect(pathsInTheWay(["x/y.md"], ["x"])).toEqual(["x/y.md"]);
    expect(pathsInTheWay(["x"], ["x/y.md"])).toEqual(["x"]);
  });

  it("nothing in common: nothing in the way", () => {
    expect(pathsInTheWay(["a.md"], ["b.md", "a.md.bak", "ab/c.md"])).toEqual([]);
  });
});

describe("uncommittedPaths", () => {
  it("every area, and both sides of a rename", () => {
    const change = (path: string, origPath?: string) => ({
      path,
      origPath,
      kind: "modified" as const,
      area: "staged" as const
    });
    expect(
      uncommittedPaths({
        staged: [change("new.md", "old.md")],
        unstaged: [change("u.md")],
        untracked: [change("dir/")],
        conflicted: [change("c.md")]
      }).sort()
    ).toEqual(["c.md", "dir/", "new.md", "old.md", "u.md"]);
  });
});

describe("executeAutoMerge (real git) — a diverged branch, merged without touching local work", () => {
  async function autoMerge(dir: string): Promise<ReturnType<typeof executeAutoMerge>> {
    const runner = new GitRunner(dir);
    const res = await runner.run(statusArgs());
    if (!res.ok) throw new Error(res.message);
    const parsed = parseStatus(res.stdout);
    if (!parsed.ok) throw new Error(parsed.error);
    return executeAutoMerge(
      (args, codes) => runner.run(args, codes),
      (args) => runner.run(args),
      "origin/main",
      uncommittedPaths(parsed.status)
    );
  }

  /** `local` one commit ahead and one behind, on different files. */
  function diverged(): { local: string; other: string } {
    const { local, other } = fixture();
    commit(other, "b.md", "from elsewhere\n", true);
    commit(local, "a.md", "local\n");
    git(local, "-c", "commit.gpgsign=false", "fetch", "-q");
    return { local, other };
  }

  beforeEach(() => {
    // A developer's global commit.gpgSign must not reach the fixtures.
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "commit.gpgSign";
    process.env.GIT_CONFIG_VALUE_0 = "false";
  });
  afterEach(() => {
    delete process.env.GIT_CONFIG_COUNT;
    delete process.env.GIT_CONFIG_KEY_0;
    delete process.env.GIT_CONFIG_VALUE_0;
  });

  it("merges, keeps staged, unstaged and untracked work as it was, and then pushes", async () => {
    const { local, other } = diverged();
    const before = git(local, "rev-parse", "HEAD");
    // Unrelated work in progress: a plain `git merge` refuses on the
    // staged file alone.
    writeFileSync(join(local, "staged.md"), "staged\n");
    git(local, "add", "staged.md");
    writeFileSync(join(local, "a.md"), "local, still editing\n");
    writeFileSync(join(local, "scratch.md"), "untracked\n");

    expect(await autoMerge(local)).toEqual({ kind: "merged" });

    // A two-parent merge commit: the old HEAD and the upstream.
    expect(git(local, "rev-parse", "HEAD^1")).toBe(before);
    expect(git(local, "rev-parse", "HEAD^2")).toBe(git(local, "rev-parse", "origin/main"));
    expect(readFileSync(join(local, "b.md"), "utf8")).toBe("from elsewhere\n");
    // Local work untouched, and still where it was.
    expect(git(local, "diff", "--cached", "--name-only")).toBe("staged.md");
    expect(readFileSync(join(local, "a.md"), "utf8")).toBe("local, still editing\n");
    expect(readFileSync(join(local, "scratch.md"), "utf8")).toBe("untracked\n");
    expect(await ab(local)).toEqual({ ahead: 2, behind: 0 });

    // Now only ahead: the push the clock asks for goes through.
    git(local, "push", "-q");
    git(other, "pull", "-q", "--ff-only");
    expect(git(other, "rev-parse", "HEAD")).toBe(git(local, "rev-parse", "HEAD"));
  });

  it("a conflict git names NO file for (a directory rename split): still a conflict, nothing committed", async () => {
    const { local, other } = fixture();
    mkdirSync(join(other, "dir"));
    for (const f of ["a", "b", "c", "d"]) {
      writeFileSync(join(other, "dir", `${f}.md`), `${f}\n`);
    }
    git(other, "add", "dir");
    git(other, "commit", "-q", "-m", "dir");
    git(other, "push", "-q");
    git(local, "pull", "-q", "--ff-only");
    // Local splits dir/ in two; the remote adds a file to it.
    mkdirSync(join(local, "x"));
    mkdirSync(join(local, "y"));
    git(local, "mv", "dir/a.md", "x/a.md");
    git(local, "mv", "dir/b.md", "x/b.md");
    git(local, "mv", "dir/c.md", "y/c.md");
    git(local, "mv", "dir/d.md", "y/d.md");
    git(local, "commit", "-q", "-m", "split");
    commit(other, "dir/new.md", "new\n", true);
    git(local, "fetch", "-q");
    const before = git(local, "rev-parse", "HEAD");

    const outcome = await autoMerge(local);
    expect(outcome.kind).toBe("conflict");
    expect(git(local, "rev-parse", "HEAD")).toBe(before);
  });

  it("signs the merge commit for real when commit.gpgSign is on (throwaway SSH key)", async () => {
    const { local } = diverged();
    const key = join(local, "..", "signing-key");
    try {
      execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
    } catch {
      return; // no ssh-keygen here: the fake-git test above still covers -S
    }
    git(local, "config", "gpg.format", "ssh");
    git(local, "config", "user.signingkey", `${key}.pub`);
    process.env.GIT_CONFIG_VALUE_0 = "true";

    expect(await autoMerge(local)).toEqual({ kind: "merged" });
    expect(git(local, "cat-file", "-p", "HEAD")).toContain("gpgsig");
  });

  it("a conflict: names the files and changes nothing", async () => {
    const { local, other } = fixture();
    commit(other, "b.md", "theirs\n", true);
    commit(local, "b.md", "mine\n");
    git(local, "fetch", "-q");
    const before = git(local, "rev-parse", "HEAD");

    expect(await autoMerge(local)).toEqual({ kind: "conflict", paths: ["b.md"] });
    expect(git(local, "rev-parse", "HEAD")).toBe(before);
    expect(readFileSync(join(local, "b.md"), "utf8")).toBe("mine\n");
    expect(git(local, "status", "--porcelain")).toBe("");
  });

  it("an incoming change to a file with uncommitted edits: waits, changes nothing, writes no commit", async () => {
    const { local } = diverged();
    writeFileSync(join(local, "b.md"), "my edit\n");
    const before = git(local, "rev-parse", "HEAD");
    const objects = git(local, "count-objects");

    expect(await autoMerge(local)).toEqual({ kind: "in_the_way", paths: ["b.md"] });
    expect(git(local, "rev-parse", "HEAD")).toBe(before);
    expect(readFileSync(join(local, "b.md"), "utf8")).toBe("my edit\n");
    // merge-tree wrote a tree, but no commit was made for it: no
    // unreachable COMMIT object exists.
    expect(objects).toBeTruthy();
    const unreachable = execFileSync("git", ["fsck", "--unreachable", "--no-reflogs"], {
      cwd: local,
      stdio: ["ignore", "pipe", "ignore"]
    }).toString();
    expect(unreachable).not.toMatch(/unreachable commit/);
  });

  it("an untracked file where the merge would add one: waits", async () => {
    const { local, other } = fixture();
    commit(other, "new.md", "theirs\n", true);
    commit(local, "a.md", "local\n");
    git(local, "fetch", "-q");
    writeFileSync(join(local, "new.md"), "mine, untracked\n");

    expect(await autoMerge(local)).toEqual({ kind: "in_the_way", paths: ["new.md"] });
    expect(readFileSync(join(local, "new.md"), "utf8")).toBe("mine, untracked\n");
  });

  it("an IGNORED file where the merge would add one: the fast-forward refuses, nothing is overwritten", async () => {
    const { local, other } = fixture();
    commit(other, "generated.md", "theirs\n", true);
    commit(local, "a.md", "local\n");
    git(local, "fetch", "-q");
    writeFileSync(join(local, ".git", "info", "exclude"), "generated.md\n");
    writeFileSync(join(local, "generated.md"), "mine, ignored\n");
    const before = git(local, "rev-parse", "HEAD");

    const outcome = await autoMerge(local);
    expect(outcome.kind).toBe("failed");
    expect(git(local, "rev-parse", "HEAD")).toBe(before);
    expect(readFileSync(join(local, "generated.md"), "utf8")).toBe("mine, ignored\n");
  });
});

describe("executeAutoMerge — signing and a HEAD that moved (fake git)", () => {
  const TREE = "1".repeat(40);
  const MERGE = "2".repeat(40);

  function fakeGit(overrides: {
    sign?: GitResultLike;
    verify?: string;
    ff?: GitResultLike;
    headNow?: string;
  }) {
    const calls: string[][] = [];
    const run = async (args: string[]): Promise<GitResultLike> => {
      calls.push(args);
      switch (args[0]) {
        case "rev-parse":
          if (args.includes("--verify")) {
            return { ok: true, stdout: `${overrides.headNow ?? "head"}\n` };
          }
          return { ok: true, stdout: calls.some((c) => c.includes("--ff-only")) ? `${MERGE}\nupp` : "head\nupp" };
        case "symbolic-ref":
          return { ok: true, stdout: "refs/heads/main" };
        case "merge-tree":
          return { ok: true, stdout: `${TREE}\0` };
        case "diff":
          return { ok: true, stdout: "b.md\0" };
        case "config":
          if (args.includes("merge.verifySignatures")) {
            return { ok: true, stdout: overrides.verify ?? "" };
          }
          return overrides.sign ?? { ok: true, stdout: "" };
        case "commit-tree":
          return { ok: true, stdout: `${MERGE}\n` };
        default:
          if (args.includes("--ff-only")) return overrides.ff ?? { ok: true, stdout: "" };
          return { ok: true, stdout: "" };
      }
    };
    return { calls, run };
  }

  it("signs the merge commit when commit.gpgSign is true", async () => {
    const { calls, run } = fakeGit({ sign: { ok: true, stdout: "true\n" } });
    expect(await executeAutoMerge(run as never, run as never, "origin/main", [])).toEqual({ kind: "merged" });
    const ct = calls.find((c) => c[0] === "commit-tree");
    expect(ct).toContain("-S");
    expect(ct?.slice(-6, -2)).toEqual(["-p", "head", "-p", "upp"]);
  });

  it("does not sign when it is not set", async () => {
    const { calls, run } = fakeGit({});
    await executeAutoMerge(run as never, run as never, "origin/main", []);
    expect(calls.find((c) => c[0] === "commit-tree")).not.toContain("-S");
  });

  it("fast-forwards to the merge commit through the guarded command", async () => {
    const { calls, run } = fakeGit({});
    await executeAutoMerge(run as never, run as never, "origin/main", []);
    expect(calls.find((c) => c.includes("--ff-only"))).toEqual(
      fastForwardArgs("refs/heads/main", MERGE)
    );
  });

  it("a signing setting git cannot read: stops, writes no commit", async () => {
    const { calls, run } = fakeGit({
      sign: { ok: false, kind: "failed", message: "bad boolean config value", exitCode: 128 }
    });
    expect((await executeAutoMerge(run as never, run as never, "origin/main", [])).kind).toBe("failed");
    expect(calls.some((c) => c[0] === "commit-tree")).toBe(false);
  });

  it("merge.verifySignatures on: stands aside before merging anything", async () => {
    const { calls, run } = fakeGit({ verify: "true\n" });
    const outcome = await executeAutoMerge(run as never, run as never, "origin/main", []);
    expect(outcome.kind).toBe("failed");
    expect(calls.some((c) => c[0] === "merge-tree" || c[0] === "commit-tree")).toBe(false);
  });

  it("HEAD moved BACK while the merge commit was written: stops before the fast-forward", async () => {
    // A tool ran `git reset HEAD~1` meanwhile. The merge commit still
    // descends from the new HEAD, so the fast-forward would succeed and
    // bring the dropped commit back.
    const { calls, run } = fakeGit({ headNow: "older" });
    const outcome = await executeAutoMerge(run as never, run as never, "origin/main", []);
    expect(outcome.kind).toBe("failed");
    expect(calls.some((c) => c.includes("--ff-only"))).toBe(false);
  });

  it("a HEAD that moved forward meanwhile: the fast-forward refuses, and that is the answer", async () => {
    const { run } = fakeGit({
      ff: { ok: false, kind: "failed", message: "Not possible to fast-forward, aborting.", exitCode: 128 }
    });
    expect(await executeAutoMerge(run as never, run as never, "origin/main", [])).toEqual({
      kind: "failed",
      message: "Not possible to fast-forward, aborting."
    });
  });
});

describe("autoMergeNotice", () => {
  it("names up to three paths, then counts the rest", () => {
    const text = autoMergeNotice(
      { kind: "conflict", paths: ["a.md", "b.md", "c.md", "d.md", "e.md"] },
      "origin/main"
    );
    expect(text).toContain("a.md, b.md, c.md and 2 more");
    expect(text).toContain("Nothing was changed");
  });

  it("merged", () => {
    expect(autoMergeNotice({ kind: "merged" }, "origin/master")).toBe(
      "Merged origin/master automatically"
    );
  });
});

describe("branchesPushWouldCreate", () => {
  it("reads the * flag and nothing else", () => {
    const out = [
      "To /tmp/remote.git",
      " \trefs/heads/main:refs/heads/main\t1234567..89abcde",
      "*\trefs/heads/feat:refs/heads/feat\t[new branch]",
      "=\trefs/heads/same:refs/heads/same\t[up to date]",
      "Done"
    ].join("\n");
    expect(branchesPushWouldCreate(out)).toEqual(["feat"]);
  });

  it("names the DESTINATION when it differs from the local branch", () => {
    expect(
      branchesPushWouldCreate("*\tHEAD:refs/heads/theirs\t[new branch]\n")
    ).toEqual(["theirs"]);
  });

  it("a new tag is not a branch coming back", () => {
    expect(
      branchesPushWouldCreate("*\trefs/tags/v1:refs/tags/v1\t[new tag]\n")
    ).toEqual([]);
  });

  it("empty output creates nothing", () => {
    expect(branchesPushWouldCreate("")).toEqual([]);
  });
});

describe("autoPushRefusal", () => {
  it("nothing to create: no refusal", () => {
    expect(autoPushRefusal([])).toBeNull();
  });

  it("names the branch and the way to push anyway", () => {
    const text = autoPushRefusal(["feat"]);
    expect(text).toContain("the remote has no branch feat");
    expect(text).toContain("Click Push");
  });
});

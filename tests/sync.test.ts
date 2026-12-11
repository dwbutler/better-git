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
  readFileSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fastForwardArgs, fetchArgs, statusArgs } from "../src/commands";
import { GitRunner } from "../src/runner";
import { DEFAULT_SETTINGS, parseSettings } from "../src/settings";
import { parseStatus } from "../src/status";
import {
  FETCH_FOCUS_GAP_MS,
  FETCH_INTERVAL_MS,
  autoPushRefusal,
  executeFastForward,
  executePull,
  fetchDue,
  pullNotice,
  pullState,
  shouldAutoPull,
  shouldAutoPush,
  upstreamOnRemote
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
    expect(fastForwardArgs()).toEqual([
      "merge",
      "--ff-only",
      "--no-autostash",
      "--no-overwrite-ignore",
      "@{upstream}"
    ]);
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
      pullNotice({ kind: "failed", message: "fatal: boom" }, "origin/main")
    ).toBe("Pull failed: fatal: boom");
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

    expect(outcome.kind).toBe("failed");
    expectUntouched(local, head);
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

    expect(await executeFastForward((args) => runner.run(args))).toEqual({
      kind: "up_to_date"
    });
    expect(readFileSync(join(local, "a.md"), "utf8")).toBe("one\n");
  });

  it("after a fetch: fast-forwards", async () => {
    const { local, other } = fixture();
    commit(other, "a.md", "two\n", true);
    const runner = new GitRunner(local);
    expect((await runner.run(fetchArgs())).ok).toBe(true);

    expect(await executeFastForward((args) => runner.run(args))).toEqual({
      kind: "pulled"
    });
    expect(readFileSync(join(local, "a.md"), "utf8")).toBe("two\n");
  });
});

describe("upstreamOnRemote (real git) — the automatic push's last check", () => {
  function presence(dir: string): ReturnType<typeof upstreamOnRemote> {
    const runner = new GitRunner(dir);
    return upstreamOnRemote(
      (args) => runner.run(args),
      (args) => runner.run(args)
    );
  }

  /** `local` on a pushed branch `feat` that tracks `origin/feat`. */
  function onFeature(): { local: string; other: string } {
    const { local, other } = fixture();
    git(local, "checkout", "-q", "--no-track", "-b", "feat");
    commit(local, "b.md", "feature\n");
    git(local, "push", "-q", "-u", "origin", "feat");
    return { local, other };
  }

  it("a live upstream: exists", async () => {
    const { local } = fixture();
    expect(await presence(local)).toBe("exists");
  });

  it("deleted on the remote, NOT pruned here: status still says in sync, the remote says gone", async () => {
    const { local, other } = onFeature();
    git(other, "push", "-q", "origin", "--delete", "feat");
    git(local, "fetch", "-q");

    // What makes this a hazard: nothing local shows the branch is gone.
    expect(await ab(local)).toEqual({ ahead: 0, behind: 0 });
    expect(shouldAutoPush({ ...DEFAULT_SETTINGS, autoPush: true }, "origin/feat", await ab(local))).toBe(true);

    expect(await presence(local)).toBe("gone");
  });

  it("the hazard is real: a bare push there recreates the branch", () => {
    const { local, other } = onFeature();
    git(other, "push", "-q", "origin", "--delete", "feat");
    commit(local, "b.md", "more\n");
    git(local, "push", "-q");
    expect(git(other, "ls-remote", "origin", "refs/heads/feat")).not.toBe("");
  });

  it("a remote branch named differently from the local one is found by its remote name", async () => {
    const { local } = fixture();
    git(local, "checkout", "-q", "--no-track", "-b", "mine");
    git(local, "push", "-q", "origin", "mine:theirs");
    git(local, "branch", "-q", "--set-upstream-to=origin/theirs");
    expect(await presence(local)).toBe("exists");
  });

  it("remote unreachable: unreachable, not gone", async () => {
    const { local } = fixture();
    git(local, "remote", "set-url", "origin", join(local, "..", "gone.git"));
    expect(await presence(local)).toBe("unreachable");
  });

  it("detached HEAD: unknown", async () => {
    const { local } = fixture();
    git(local, "checkout", "-q", "--detach");
    expect(await presence(local)).toBe("unknown");
  });

  it("a branch with no upstream: unknown", async () => {
    const { local } = fixture();
    git(local, "checkout", "-q", "--no-track", "-b", "solo");
    expect(await presence(local)).toBe("unknown");
  });
});

describe("autoPushRefusal", () => {
  it("pushes when the branch exists", () => {
    expect(autoPushRefusal("exists", "origin/main")).toBeNull();
  });

  it("pushes when the remote is unreachable, so the push reports git's error", () => {
    expect(autoPushRefusal("unreachable", "origin/main")).toBeNull();
  });

  it("refuses a gone branch, naming it and the way to recreate it", () => {
    const text = autoPushRefusal("gone", "origin/feat");
    expect(text).toContain("origin/feat no longer exists on the remote");
    expect(text).toContain("Click Push");
  });

  it("refuses when it cannot tell where the upstream lives", () => {
    expect(autoPushRefusal("unknown", "origin/feat")).toContain("Not pushed");
  });
});

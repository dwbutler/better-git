import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { zoneFolderPaths } from "../src/groups";
import { GitRunner } from "../src/runner";
import {
  rmCachedArgs,
  rmCachedPathsArgs,
  stagePathsArgs,
  unstageArgs,
  unstagePathsArgs,
  verifyHeadArgs
} from "../src/commands";
import type { GitResult } from "../src/runner";
import type { FileChange } from "../src/status";
import { SerialQueue } from "../src/watcher";
import {
  executeCapturedWrite,
  executeGitPathsWrite,
  executeGitWrite
} from "../src/write";

const CHANGE: FileChange = {
  path: "note.md",
  kind: "added",
  area: "staged"
};

const restoreFailure: GitResult = {
  ok: false,
  kind: "failed",
  message: "fatal: could not resolve HEAD",
  exitCode: 128
};

describe("executeGitWrite", () => {
  it.each([
    {
      name: "timeout",
      probe: {
        ok: false,
        kind: "timeout",
        message: "git command timed out",
        exitCode: null
      } satisfies GitResult
    },
    {
      name: "exit 128",
      probe: {
        ok: false,
        kind: "failed",
        message: "fatal: corrupt HEAD",
        exitCode: 128
      } satisfies GitResult
    }
  ])("fails closed when the probe has an operational $name failure", async ({ probe }) => {
    const run = vi
      .fn<(args: string[]) => Promise<GitResult>>()
      .mockResolvedValueOnce(restoreFailure)
      .mockResolvedValueOnce(probe);

    await expect(executeGitWrite(run, "Unstage", CHANGE)).resolves.toBe(
      restoreFailure
    );
    expect(run.mock.calls).toEqual([
      [unstageArgs(CHANGE.path)],
      [verifyHeadArgs()]
    ]);
  });

  it("runs rm --cached only when the probe ran and exited 1", async () => {
    const fallback: GitResult = { ok: true, stdout: "" };
    const run = vi
      .fn<(args: string[]) => Promise<GitResult>>()
      .mockResolvedValueOnce(restoreFailure)
      .mockResolvedValueOnce({
        ok: false,
        kind: "failed",
        message: "git command failed",
        exitCode: 1
      })
      .mockResolvedValueOnce(fallback);

    await expect(executeGitWrite(run, "Unstage", CHANGE)).resolves.toBe(
      fallback
    );
    expect(run.mock.calls).toEqual([
      [unstageArgs(CHANGE.path)],
      [verifyHeadArgs()],
      [rmCachedArgs(CHANGE.path)]
    ]);
  });

  it("does not probe when restore's message does not match", async () => {
    const other: GitResult = {
      ok: false,
      kind: "failed",
      message: "fatal: index.lock exists",
      exitCode: 128
    };
    const run = vi.fn<(args: string[]) => Promise<GitResult>>().mockResolvedValue(other);
    await expect(executeGitWrite(run, "Unstage", CHANGE)).resolves.toBe(other);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("executeGitPathsWrite (git-history-inline-files CR, DP8)", () => {
  const PATHS = ["src/new.md", "old dir/old.md", "src/b.md"];

  it("stages the whole set in one invocation", async () => {
    const ok: GitResult = { ok: true, stdout: "" };
    const run = vi
      .fn<(args: string[]) => Promise<GitResult>>()
      .mockResolvedValue(ok);
    await expect(executeGitPathsWrite(run, "Stage", PATHS)).resolves.toBe(ok);
    expect(run.mock.calls).toEqual([[stagePathsArgs(PATHS)]]);
  });

  it("runs the rm --cached fallback only when the probe confirms unborn", async () => {
    const fallback: GitResult = { ok: true, stdout: "" };
    const run = vi
      .fn<(args: string[]) => Promise<GitResult>>()
      .mockResolvedValueOnce(restoreFailure)
      .mockResolvedValueOnce({
        ok: false,
        kind: "failed",
        message: "git command failed",
        exitCode: 1
      })
      .mockResolvedValueOnce(fallback);
    await expect(executeGitPathsWrite(run, "Unstage", PATHS)).resolves.toBe(
      fallback
    );
    expect(run.mock.calls).toEqual([
      [unstagePathsArgs(PATHS)],
      [verifyHeadArgs()],
      [rmCachedPathsArgs(PATHS)]
    ]);
  });

  it("fails closed when the probe fails operationally", async () => {
    const run = vi
      .fn<(args: string[]) => Promise<GitResult>>()
      .mockResolvedValueOnce(restoreFailure)
      .mockResolvedValueOnce({
        ok: false,
        kind: "failed",
        message: "fatal: corrupt HEAD",
        exitCode: 128
      });
    await expect(executeGitPathsWrite(run, "Unstage", PATHS)).resolves.toBe(
      restoreFailure
    );
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("does not probe when restore's message does not match", async () => {
    const other: GitResult = {
      ok: false,
      kind: "failed",
      message: "fatal: index.lock exists",
      exitCode: 128
    };
    const run = vi
      .fn<(args: string[]) => Promise<GitResult>>()
      .mockResolvedValue(other);
    await expect(executeGitPathsWrite(run, "Unstage", PATHS)).resolves.toBe(
      other
    );
    expect(run).toHaveBeenCalledTimes(1);
  });
});

/**
 * Integration against the real git binary (present on every dev machine
 * this desktop-only plugin targets), same pattern as runner.test.ts:
 * the folder-header buttons mutate the index, and AGENTS.md requires
 * fixture coverage of the promised index states, malformed input, and
 * repeated application for every write-logic change (review round 1
 * finding 4).
 */
describe("executeGitPathsWrite (real git)", () => {
  function scratchRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), "dgit-paths-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    return dir;
  }

  function commitAll(dir: string): void {
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync(
      "git",
      [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "-q",
        "-m",
        "init"
      ],
      { cwd: dir }
    );
  }

  // -uall matches the plugin's own statusArgs: without it porcelain
  // collapses an all-untracked directory to one "?? dir/" record and
  // per-file assertions can't see inside it.
  function porcelain(dir: string): string {
    return execFileSync(
      "git",
      ["status", "--porcelain", "--untracked-files=all"],
      { cwd: dir }
    ).toString();
  }

  it("stages and unstages a folder set, idempotent under repetition", async () => {
    const dir = scratchRepo();
    mkdirSync(join(dir, "dir"));
    mkdirSync(join(dir, "other"));
    writeFileSync(join(dir, "dir", "a.md"), "a\n");
    writeFileSync(join(dir, "dir", "b.md"), "b\n");
    writeFileSync(join(dir, "other", "c.md"), "c\n");
    commitAll(dir);
    writeFileSync(join(dir, "dir", "a.md"), "a2\n");
    writeFileSync(join(dir, "dir", "b.md"), "b2\n");
    writeFileSync(join(dir, "other", "c.md"), "c2\n");

    const runner = new GitRunner(dir);
    const run = (args: string[]) => runner.run(args);
    const paths = ["dir/a.md", "dir/b.md"];

    // Stage the set; the neighbor folder's edit stays unstaged.
    expect((await executeGitPathsWrite(run, "Stage", paths)).ok).toBe(true);
    expect(porcelain(dir)).toContain("M  dir/a.md");
    expect(porcelain(dir)).toContain("M  dir/b.md");
    expect(porcelain(dir)).toContain(" M other/c.md");

    // Repeated application changes nothing and still succeeds.
    expect((await executeGitPathsWrite(run, "Stage", paths)).ok).toBe(true);
    expect(porcelain(dir)).toContain("M  dir/a.md");

    // Unstage the set; the neighbor is untouched either way.
    expect((await executeGitPathsWrite(run, "Unstage", paths)).ok).toBe(true);
    expect(porcelain(dir)).toContain(" M dir/a.md");
    expect(porcelain(dir)).toContain(" M dir/b.md");
    expect(porcelain(dir)).toContain(" M other/c.md");

    // Repeated unstage of tracked paths is a successful no-op.
    expect((await executeGitPathsWrite(run, "Unstage", paths)).ok).toBe(true);
    expect(porcelain(dir)).toContain(" M dir/a.md");
  });

  it("falls back to rm --cached for a folder set on an unborn branch", async () => {
    const dir = scratchRepo();
    mkdirSync(join(dir, "dir"));
    writeFileSync(join(dir, "dir", "a.md"), "a\n");
    writeFileSync(join(dir, "dir", "b.md"), "b\n");

    const runner = new GitRunner(dir);
    const run = (args: string[]) => runner.run(args);
    const paths = ["dir/a.md", "dir/b.md"];

    expect((await executeGitPathsWrite(run, "Stage", paths)).ok).toBe(true);
    expect(porcelain(dir)).toContain("A  dir/a.md");

    // restore --staged has no HEAD here; the probe confirms unborn and
    // rm --cached removes the entries WITHOUT touching the worktree.
    expect((await executeGitPathsWrite(run, "Unstage", paths)).ok).toBe(true);
    const status = porcelain(dir);
    expect(status).toContain("?? dir/a.md");
    expect(status).toContain("?? dir/b.md");
    expect(status).not.toContain("A  dir/a.md");
  });

  it("a copy's folder unstage leaves the source's staged edit intact (finding 3)", async () => {
    const dir = scratchRepo();
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "orig.md"), "original\n");
    commitAll(dir);
    // The source gains its OWN staged edit; the copy is staged in
    // another folder. The porcelain parser models a C record as
    // kind "copied" with origPath = the source.
    writeFileSync(join(dir, "src", "orig.md"), "edited\n");
    execFileSync("git", ["add", "--", "src/orig.md"], { cwd: dir });
    mkdirSync(join(dir, "dir"));
    writeFileSync(join(dir, "dir", "copy.md"), "original\n");
    execFileSync("git", ["add", "--", "dir/copy.md"], { cwd: dir });

    // The zone-scoped path set for the copy's folder must exclude the
    // source — that is the finding-3 fix under test end to end.
    const paths = zoneFolderPaths(
      [
        {
          path: "dir/copy.md",
          origPath: "src/orig.md",
          kind: "copied",
          area: "staged"
        }
      ],
      "dir"
    );
    expect(paths).toEqual(["dir/copy.md"]);

    const runner = new GitRunner(dir);
    const run = (args: string[]) => runner.run(args);
    expect((await executeGitPathsWrite(run, "Unstage", paths)).ok).toBe(true);
    const status = porcelain(dir);
    expect(status).toContain("?? dir/copy.md");
    // The source's independent staged edit survives the folder button.
    expect(status).toContain("M  src/orig.md");
  });

  it("propagates git's failure for a path set naming an unknown file", async () => {
    const dir = scratchRepo();
    writeFileSync(join(dir, "real.md"), "hi\n");
    commitAll(dir);

    const runner = new GitRunner(dir);
    const run = (args: string[]) => runner.run(args);
    const res = await executeGitPathsWrite(run, "Stage", ["missing.md"]);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.message).toContain("pathspec");
  });
});

describe("executeCapturedWrite", () => {
  it("cancels a queued write after the repository generation changes", async () => {
    const queue = new SerialQueue();
    let release!: () => void;
    let generation = 1;
    const first = queue.run(
      () => new Promise<void>((resolve) => (release = resolve))
    );
    const execute = vi.fn(async () => undefined);
    const cancelled = vi.fn();
    const second = queue.run(() =>
      executeCapturedWrite(1, () => generation, execute, cancelled)
    );
    await Promise.resolve();
    generation = 2;
    release();
    await Promise.all([first, second]);
    expect(execute).not.toHaveBeenCalled();
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it("runs a queued write when the repository generation is unchanged", async () => {
    const queue = new SerialQueue();
    let release!: () => void;
    const first = queue.run(
      () => new Promise<void>((resolve) => (release = resolve))
    );
    const execute = vi.fn(async () => undefined);
    const cancelled = vi.fn();
    const second = queue.run(() =>
      executeCapturedWrite(1, () => 1, execute, cancelled)
    );
    await Promise.resolve();
    release();
    await Promise.all([first, second]);
    expect(execute).toHaveBeenCalledOnce();
    expect(cancelled).not.toHaveBeenCalled();
  });
});

describe("canCommit (git-commit-push CR)", () => {
  it("requires ≥1 staged file and a non-whitespace message", async () => {
    const { canCommit } = await import("../src/write");
    expect(canCommit(2, "fix: things")).toBe(true);
    expect(canCommit(0, "fix: things")).toBe(false);
    expect(canCommit(2, "")).toBe(false);
    expect(canCommit(2, "   \n\t")).toBe(false);
    expect(canCommit(1, "x")).toBe(true);
  });
});

describe("pushState (git-commit-push CR)", () => {
  it("disables with no upstream, regardless of any ab report", async () => {
    const { pushState } = await import("../src/write");
    expect(pushState(null, { ahead: 5, behind: 0 })).toEqual({
      enabled: false,
      reason: "no_upstream"
    });
    expect(pushState(null, null)).toEqual({
      enabled: false,
      reason: "no_upstream"
    });
  });

  it("disables when nothing is ahead; behind alone never enables", async () => {
    const { pushState } = await import("../src/write");
    expect(pushState("origin/main", { ahead: 0, behind: 0 })).toEqual({
      enabled: false,
      reason: "nothing_to_push"
    });
    expect(pushState("origin/main", { ahead: 0, behind: 3 })).toEqual({
      enabled: false,
      reason: "nothing_to_push"
    });
  });

  it("enables with an upstream and commits ahead", async () => {
    const { pushState } = await import("../src/write");
    expect(pushState("origin/main", { ahead: 2, behind: 1 })).toEqual({
      enabled: true,
      reason: "ready"
    });
  });

  it("gone upstream (set, but no ab report) stays ENABLED — bare push recreates it", async () => {
    const { pushState } = await import("../src/write");
    expect(pushState("origin/feature-x", null)).toEqual({
      enabled: true,
      reason: "upstream_gone"
    });
  });
});

describe("resetKind (git-row-open-delete-icons CR)", () => {
  const kindOf = async (
    kind: FileChange["kind"],
    area: FileChange["area"],
    origPath?: string
  ) => {
    const { resetKind } = await import("../src/write");
    return resetKind({
      path: "a.md",
      ...(origPath !== undefined ? { origPath } : {}),
      kind,
      area
    });
  };

  it("untracked rows reset via the vault trash — no committed state", async () => {
    expect(await kindOf("untracked", "untracked")).toBe("trash");
  });

  it("tracked rows reset via git, whatever their area or kind", async () => {
    expect(await kindOf("modified", "unstaged")).toBe("git");
    expect(await kindOf("added", "staged")).toBe("git");
    expect(await kindOf("renamed", "staged", "old.md")).toBe("git");
    expect(await kindOf("deleted", "unstaged")).toBe("git");
    expect(await kindOf("typechange", "unstaged")).toBe("git");
  });
});

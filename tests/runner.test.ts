import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Notice } from "obsidian";
import { describe, expect, it } from "vitest";
import {
  repoInfoArgs,
  resetArgs,
  restoreStagedDeletionArgs,
  rmCachedArgs,
  stageArgs,
  stagedDiffArgs,
  statusArgs,
  unstageArgs,
  verifyHeadArgs,
  worktreeCollisionProbeArgs
} from "../src/commands";
import {
  collidesWithProbe,
  parseWorktreeProbe,
  probePathspecs,
  probeVerdict,
  refusalNotice,
  resetCollides,
  restoreTouchedPaths,
  rowMenuItems
} from "../src/menu";
import type { FileChange } from "../src/status";
import { parseStatus } from "../src/status";
import { GitView } from "../src/view";
import { SerialQueue } from "../src/watcher";
import {
  GitRunner,
  classifyGitFailure,
  isUnbornHeadMessage
} from "../src/runner";

describe("classifyGitFailure", () => {
  it("maps a missing binary to git_missing", () => {
    expect(classifyGitFailure({ code: "ENOENT" }, "").kind).toBe(
      "git_missing"
    );
  });

  it("maps 'not a git repository' stderr to not_a_repo", () => {
    const c = classifyGitFailure(
      { code: 128 },
      "fatal: not a git repository (or any of the parent directories): .git"
    );
    expect(c.kind).toBe("not_a_repo");
  });

  it("maps a killed process to timeout", () => {
    expect(classifyGitFailure({ killed: true }, "").kind).toBe("timeout");
  });

  it("maps a maxBuffer overrun to output_cap", () => {
    expect(
      classifyGitFailure({ message: "stdout maxBuffer length exceeded" }, "")
        .kind
    ).toBe("output_cap");
  });

  it("falls back to failed with stderr as the message", () => {
    const c = classifyGitFailure({ code: 1 }, "fatal: pathspec did not match");
    expect(c.kind).toBe("failed");
    expect(c.exitCode).toBe(1);
    expect(c.message).toContain("pathspec");
  });
});

describe("isUnbornHeadMessage", () => {
  /**
   * Both spellings are live and the matcher must accept each. git 2.54
   * (Apple Git-157) QUOTES the ref — `could not resolve 'HEAD'` — while
   * earlier versions do not. The matcher shipped unquoted-only from
   * 69991fe9 and silently stopped firing when git was upgraded under it,
   * so these two cases are a version-skew regression guard: deleting
   * either one re-opens the bug for half the installed base.
   */
  it("matches git ≥ 2.54's QUOTED unborn-branch restore error", () => {
    expect(isUnbornHeadMessage("fatal: could not resolve 'HEAD'")).toBe(true);
  });

  it("matches pre-2.54 git's UNQUOTED unborn-branch restore error", () => {
    expect(isUnbornHeadMessage("fatal: could not resolve HEAD")).toBe(true);
  });

  it("does not match an unrelated git failure", () => {
    expect(
      isUnbornHeadMessage("fatal: pathspec 'notes.md' did not match any files")
    ).toBe(false);
  });

  /**
   * The realistic near-miss: this is the exact text `git reset HEAD
   * <path>` prints on an unborn branch (measured, git 2.54.0). It names
   * HEAD, in quotes, in a failure from the same situation — but it is a
   * DIFFERENT message, and a matcher loose enough to accept it would be
   * keying on "mentions HEAD" rather than on git's unborn-HEAD text.
   */
  it("does not match the unborn-branch `reset HEAD` ambiguous-argument text", () => {
    expect(
      isUnbornHeadMessage(
        "fatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree."
      )
    ).toBe(false);
  });

  it("does not match other errors that merely mention HEAD", () => {
    expect(
      isUnbornHeadMessage(
        "error: pathspec 'HEAD notes.md' did not match any file(s)"
      )
    ).toBe(false);
    expect(
      isUnbornHeadMessage("fatal: ambiguous argument 'HEAD~3': unknown revision")
    ).toBe(false);
  });

  /**
   * `HEAD` must be the WHOLE of what git could not resolve. A revision
   * suffix is a different, born-branch failure, and admitting it would
   * point the `rm --cached` fallback at a repo that has commits.
   */
  it("does not match when the unresolved ref is a HEAD-prefixed revision", () => {
    expect(isUnbornHeadMessage("fatal: could not resolve HEAD~3")).toBe(false);
    expect(isUnbornHeadMessage("fatal: could not resolve 'HEAD~3'")).toBe(
      false
    );
    expect(isUnbornHeadMessage("fatal: could not resolve HEADLESS")).toBe(
      false
    );
  });
});

/**
 * Integration against the real git binary (present on every dev machine
 * this desktop-only plugin targets). Regression guard: pathspecs glob by
 * default, so staging `a[1].md` also staged `a1.md` until the runner
 * pinned GIT_LITERAL_PATHSPECS=1.
 */
describe("GitRunner (real git)", () => {
  function scratchRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), "dgit-runner-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    return dir;
  }

  it("stages only the literal path when the name contains glob chars", async () => {
    const dir = scratchRepo();
    writeFileSync(join(dir, "a[1].md"), "bracketed\n");
    writeFileSync(join(dir, "a1.md"), "plain\n");

    const runner = new GitRunner(dir);
    const res = await runner.run(stageArgs("a[1].md"));
    expect(res.ok).toBe(true);

    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: dir
    }).toString();
    expect(status).toContain("A  a[1].md");
    expect(status).toContain("?? a1.md");

    const diff = await runner.run(stagedDiffArgs("a[1].md"));
    expect(diff.ok && diff.stdout).toContain("bracketed");
    expect(diff.ok && diff.stdout).not.toContain("plain");
  });

  it("reports toplevel and absolute git dir on separate lines", async () => {
    const dir = scratchRepo();
    const runner = new GitRunner(dir);
    const res = await runner.run(repoInfoArgs());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const [root, gitDir] = res.stdout.trim().split("\n");
    expect(root!.length).toBeGreaterThan(0);
    expect(gitDir!.endsWith(".git")).toBe(true);
    expect(gitDir!.startsWith("/")).toBe(true);
  });

  it("classifies a non-repo directory as not_a_repo", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dgit-norepo-"));
    const runner = new GitRunner(dir);
    const res = await runner.run(repoInfoArgs());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.kind).toBe("not_a_repo");
  });

  it("unborn-HEAD unstage: restore fails as predicted, probe confirms, rm --cached unstages", async () => {
    const dir = scratchRepo();
    writeFileSync(join(dir, "first.md"), "hello\n");
    const runner = new GitRunner(dir);
    expect((await runner.run(stageArgs("first.md"))).ok).toBe(true);

    // Pin the exact failure the view's fallback keys on.
    const restore = await runner.run(unstageArgs("first.md"));
    expect(restore.ok).toBe(false);
    if (restore.ok) return;
    expect(isUnbornHeadMessage(restore.message)).toBe(true);

    // The confirming probe: HEAD must NOT resolve here.
    const probe = await runner.run(verifyHeadArgs());
    expect(probe.ok).toBe(false);
    if (probe.ok) return;
    expect(probe.kind).toBe("failed");
    expect(probe.exitCode).toBe(1);

    // And the fallback actually unstages.
    expect((await runner.run(rmCachedArgs("first.md"))).ok).toBe(true);
    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: dir
    }).toString();
    expect(status).toContain("?? first.md");
    expect(status).not.toContain("A  first.md");
  });

  it("born branch: the probe resolves, so the fallback can never fire", async () => {
    const dir = scratchRepo();
    writeFileSync(join(dir, "first.md"), "hello\n");
    execFileSync("git", ["add", "--", "first.md"], { cwd: dir });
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

    const runner = new GitRunner(dir);
    expect((await runner.run(verifyHeadArgs())).ok).toBe(true);

    // Normal unstage works without any fallback on a born branch.
    writeFileSync(join(dir, "first.md"), "changed\n");
    expect((await runner.run(stageArgs("first.md"))).ok).toBe(true);
    expect((await runner.run(unstageArgs("first.md"))).ok).toBe(true);
    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: dir
    }).toString();
    expect(status).toContain(" M first.md");
  });
});

/**
 * The staged-deletion restore, against the REAL git binary.
 *
 * These cases were planned from the start and initially shipped without
 * them, on the belief that no real-git harness existed in `tests/`. One
 * does — `GitRunner (real git)` above — so they run here beside it and
 * reuse `scratchRepo()`.
 *
 * WHY THIS MUST BE A REAL-GIT TEST RATHER THAN AN ARGV ASSERTION. What
 * is under test is what git DOES with those arguments: that the restore
 * leaves `git status` empty rather than moving the row to Changes, and —
 * the case that matters most — that on a RECREATED path it silently
 * overwrites the new file. No amount of argv-shape assertion can catch
 * the second, and it is precisely the data-loss bug the first guard was
 * written for. The destructive behaviour is pinned here as a
 * CHARACTERISATION of git, so that the guard in `menu.ts` can never be
 * read as defending against a hazard nobody demonstrated.
 */
describe("staged-deletion restore (real git)", () => {
  function committedRepo(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), "dgit-restore-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(dir, rel);
      const slash = rel.lastIndexOf("/");
      if (slash >= 0) mkdirSync(join(dir, rel.slice(0, slash)), { recursive: true });
      writeFileSync(abs, content);
    }
    execFileSync("git", ["add", "--all"], { cwd: dir });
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
    return dir;
  }

  const porcelain = (dir: string): string =>
    execFileSync("git", ["status", "--porcelain"], { cwd: dir }).toString();

  it("restores a `git rm`'d file and leaves git status EMPTY", async () => {
    // Case 1, and the measurement the single-command mechanism rests on:
    // the row DISAPPEARS rather than moving to Changes, which is what
    // makes "Reset changes" the honest label.
    const dir = committedRepo({ "notes/a.md": "COMMITTED\n" });
    execFileSync("git", ["rm", "-q", "--", "notes/a.md"], { cwd: dir });
    expect(porcelain(dir)).toContain("D  notes/a.md");

    const runner = new GitRunner(dir);
    const res = await runner.run(restoreStagedDeletionArgs("notes/a.md"));
    expect(res.ok).toBe(true);

    expect(porcelain(dir).trim()).toBe("");
    expect(readFileSync(join(dir, "notes/a.md"), "utf8")).toBe("COMMITTED\n");
  });

  it("does the same for a file under `.obsidian/`", async () => {
    // Case 2. The acceptance path: `.obsidian/**` is ordinary repo dirt
    // to git, and the restore never consults the vault, so
    // `show-hidden-files` cannot reach this at all. Asserted anyway,
    // because "the vault is irrelevant here" is the claim.
    const dir = committedRepo({ ".obsidian/app.json": '{"x":1}\n' });
    execFileSync("git", ["rm", "-q", "--", ".obsidian/app.json"], { cwd: dir });

    const runner = new GitRunner(dir);
    expect(
      (await runner.run(restoreStagedDeletionArgs(".obsidian/app.json"))).ok
    ).toBe(true);

    expect(porcelain(dir).trim()).toBe("");
    expect(readFileSync(join(dir, ".obsidian/app.json"), "utf8")).toBe(
      '{"x":1}\n'
    );
  });

  it("a staged-only modification's reset stays a NO-OP and never unstages", async () => {
    // Case 3: the narrowed contract must not leak. `resetArgs` restores
    // from the INDEX, so on a row whose only change is staged there is
    // nothing to restore and nothing to unstage — the staged edit
    // survives verbatim. A "fix" that routed this through the
    // HEAD-sourced restore would silently unstage it, which is the
    // regression this pins.
    const dir = committedRepo({ "notes/a.md": "COMMITTED\n" });
    writeFileSync(join(dir, "notes/a.md"), "STAGED EDIT\n");
    execFileSync("git", ["add", "--", "notes/a.md"], { cwd: dir });
    expect(porcelain(dir)).toContain("M  notes/a.md");

    const runner = new GitRunner(dir);
    expect((await runner.run(resetArgs("notes/a.md"))).ok).toBe(true);

    // Still staged, still modified, and the staged content is untouched.
    expect(porcelain(dir)).toContain("M  notes/a.md");
    expect(readFileSync(join(dir, "notes/a.md"), "utf8")).toBe("STAGED EDIT\n");
  });

  /**
   * The recreation data loss, end to end. Three claims, each measured
   * rather than assumed.
   */
  describe("when the deleted path has been RECREATED", () => {
    function recreated(): string {
      const dir = committedRepo({ "notes/a.md": "COMMITTED\n" });
      execFileSync("git", ["rm", "-q", "--", "notes/a.md"], { cwd: dir });
      // `git rm` prunes the directory once it is empty, so recreating
      // the file means recreating its folder — which is exactly what a
      // user re-starting the note would do.
      mkdirSync(join(dir, "notes"), { recursive: true });
      writeFileSync(join(dir, "notes/a.md"), "NEW IMPORTANT CONTENT\n");
      return dir;
    }

    it("git reports TWO rows for one path, and parseStatus keeps both", async () => {
      // Claim 1 — the detection is possible from data already in hand.
      // `D ` lands in status.staged and `??` in status.untracked out of a
      // SINGLE status call, so the guard needs no extra git probe.
      const dir = recreated();
      const runner = new GitRunner(dir);
      const res = await runner.run(statusArgs());
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const parsed = parseStatus(res.stdout);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;

      expect(parsed.status.staged).toEqual([
        { path: "notes/a.md", kind: "deleted", area: "staged" }
      ]);
      expect(parsed.status.untracked).toEqual([
        { path: "notes/a.md", kind: "untracked", area: "untracked" }
      ]);
    });

    it("the restore DESTROYS the recreated file — characterising the hazard", async () => {
      // Claim 2 — the reason the guard exists. Run the command the guard
      // prevents and watch the new content vanish. If a future git ever
      // made this safe (it will not), this test fails and the guard can
      // be revisited on evidence rather than on belief.
      const dir = recreated();
      const runner = new GitRunner(dir);
      expect(
        (await runner.run(restoreStagedDeletionArgs("notes/a.md"))).ok
      ).toBe(true);

      expect(readFileSync(join(dir, "notes/a.md"), "utf8")).toBe("COMMITTED\n");
      // Gone, and to no trash: it was never committed and never staged,
      // so nothing in git holds a copy either.
      const log = execFileSync(
        "git",
        ["log", "--all", "-S", "NEW IMPORTANT CONTENT", "--oneline"],
        { cwd: dir }
      ).toString();
      expect(log.trim()).toBe("");
    });

    it("the guard sees the collision and the menu withholds the item", async () => {
      // Claim 3 — the fix, wired to the REAL status rather than a
      // hand-built fixture. This is the join the unit tests cannot make:
      // that what `parseStatus` actually produces for this repo is what
      // `resetCollides` actually refuses on.
      const dir = recreated();
      const runner = new GitRunner(dir);
      const res = await runner.run(statusArgs());
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const parsed = parseStatus(res.stdout);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;

      const row = parsed.status.staged[0];
      expect(resetCollides(row, parsed.status)).toBe(true);
      expect(rowMenuItems(row, parsed.status)).toEqual([]);

      // And the file on disk is untouched, because nothing ran.
      expect(readFileSync(join(dir, "notes/a.md"), "utf8")).toBe(
        "NEW IMPORTANT CONTENT\n"
      );
    });

    it("once the new file is moved aside, the restore is available and correct", async () => {
      // The remedy the Notice tells the user about, proven to work:
      // refusing is not a dead end.
      const dir = recreated();
      const runner = new GitRunner(dir);
      writeFileSync(join(dir, "notes/a.md.keep"), "NEW IMPORTANT CONTENT\n");
      execFileSync("rm", ["--", join(dir, "notes/a.md")]);

      const res = await runner.run(statusArgs());
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const parsed = parseStatus(res.stdout);
      if (!parsed.ok) return;
      const row = parsed.status.staged.find((c) => c.path === "notes/a.md")!;
      expect(resetCollides(row, parsed.status)).toBe(false);
      expect(rowMenuItems(row, parsed.status).map((i) => i.action)).toEqual([
        "reset"
      ]);

      expect(
        (await runner.run(restoreStagedDeletionArgs("notes/a.md"))).ok
      ).toBe(true);
      expect(readFileSync(join(dir, "notes/a.md"), "utf8")).toBe("COMMITTED\n");
      // The user's copy survived — that is the whole point of refusing.
      expect(readFileSync(join(dir, "notes/a.md.keep"), "utf8")).toBe(
        "NEW IMPORTANT CONTENT\n"
      );
    });
  });
});

/**
 * THE IGNORED RECREATION, end to end.
 *
 * The first guard detected the collision from `status.untracked`, which
 * is the `?` row. This suite exists because git DOES NOT EMIT THAT ROW
 * when the recreated path is `.gitignore`d: `statusArgs()` runs
 * `--untracked-files=all` and deliberately not `--ignored`, so the pane
 * saw the staged deletion alone, every one of the three re-checks
 * passed, and the restore overwrote a file that was never in git.
 *
 * The fixture is THIS REPOSITORY'S OWN `.gitignore` SHAPE — `.obsidian/*`
 * with a negated exception, then the exception dropped — which is what
 * made the gap realistic rather than contrived.
 *
 * Every test here drives the PANE'S ACTUAL PIPELINE
 * (`statusArgs` -> `parseStatus`, `worktreeCollisionProbeArgs` ->
 * `parseWorktreeProbe` -> `collidesWithProbe`, then
 * `resetCollides`/`rowMenuItems`) rather than a hand-built
 * fixture. A `GitStatus` literal cannot fail this way: the whole defect
 * was a disagreement between what git emits and what the fixtures
 * assumed it emits, so only real git can hold the two together.
 */
describe("staged deletion whose recreated path is IGNORED (real git)", () => {
  /**
   * A repo where `.obsidian/app.json` is committed under a negated
   * ignore rule, then untracked, then the negation is dropped and the
   * file recreated locally. Exactly the bug's original reproduction.
   */
  function ignoredRecreation(): string {
    const dir = mkdtempSync(join(tmpdir(), "dgit-ignored-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    mkdirSync(join(dir, ".obsidian"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), ".obsidian/*\n!.obsidian/app.json\n");
    writeFileSync(join(dir, ".obsidian/app.json"), "COMMITTED\n");
    execFileSync("git", ["add", "--all"], { cwd: dir });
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
    // Untrack it, then drop the negation so the path becomes ignored,
    // then recreate it locally — an ordinary "stop syncing this config
    // but keep my own copy" sequence.
    execFileSync("git", ["rm", "-q", "--cached", "--", ".obsidian/app.json"], {
      cwd: dir
    });
    writeFileSync(join(dir, ".gitignore"), ".obsidian/*\n");
    writeFileSync(join(dir, ".obsidian/app.json"), "LOCAL ONLY - PRECIOUS\n");
    return dir;
  }

  /** The pane's own status read, parsed. */
  async function paneStatus(runner: GitRunner) {
    const res = await runner.run(statusArgs());
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("status failed");
    const parsed = parseStatus(res.stdout);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.status;
  }

  /** The pane's own probe, for one path — what `probeDeletions` does. */
  async function paneProbe(
    runner: GitRunner,
    path: string
  ): Promise<ReadonlySet<string>> {
    const res = await runner.run(
      worktreeCollisionProbeArgs(restoreTouchedPaths(path))
    );
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("probe failed");
    const probed = parseWorktreeProbe(res.stdout);
    return collidesWithProbe(path, probed) ? new Set([path]) : new Set();
  }

  it("git emits the staged deletion and NO untracked row — the blind spot", async () => {
    // Claim 1, and the reason a status-only guard could not see this. If
    // a future git ever started emitting a `?` row for an ignored path
    // this test fails, and the second source could be revisited on
    // evidence rather than belief.
    const dir = ignoredRecreation();
    const status = await paneStatus(new GitRunner(dir));

    expect(status.staged).toContainEqual({
      path: ".obsidian/app.json",
      kind: "deleted",
      area: "staged"
    });
    expect(
      status.untracked.map((u) => u.path)
    ).not.toContain(".obsidian/app.json");
  });

  it("a guard on status ALONE is blind to it", async () => {
    // Claim 2 — the defect stated as a test. This is what the first
    // guard did: pass only the status and the predicate says "safe"
    // about a path the restore would destroy. Pinned deliberately, so
    // nobody "simplifies" the probe away believing the status source
    // covers this.
    const dir = ignoredRecreation();
    const status = await paneStatus(new GitRunner(dir));
    const row = status.staged.find((c) => c.path === ".obsidian/app.json")!;

    expect(resetCollides(row, status)).toBe(false);
  });

  it("the restore DESTROYS the ignored file — characterising the hazard", async () => {
    // Claim 3 — the harm, measured rather than asserted, exactly as the
    // plain case is characterised above. Being `.gitignore`d makes the
    // loss WORSE, not better: the content was never committed, never
    // staged, and git never had a copy to recover from.
    const dir = ignoredRecreation();
    const runner = new GitRunner(dir);
    expect(
      (await runner.run(restoreStagedDeletionArgs(".obsidian/app.json"))).ok
    ).toBe(true);

    expect(readFileSync(join(dir, ".obsidian/app.json"), "utf8")).toBe(
      "COMMITTED\n"
    );
    const log = execFileSync(
      "git",
      ["log", "--all", "-S", "LOCAL ONLY - PRECIOUS", "--oneline"],
      { cwd: dir }
    ).toString();
    expect(log.trim()).toBe("");
  });

  it("THE FIX: the pane's pipeline detects the collision and withholds Reset", async () => {
    // Claim 4 — the test that would have caught the bug. The probe
    // supplies what status cannot, and the menu goes empty.
    const dir = ignoredRecreation();
    const runner = new GitRunner(dir);
    const status = await paneStatus(runner);
    const row = status.staged.find((c) => c.path === ".obsidian/app.json")!;
    const recreated = await paneProbe(runner, ".obsidian/app.json");

    expect(recreated.has(".obsidian/app.json")).toBe(true);
    expect(resetCollides(row, status, recreated)).toBe(true);
    expect(rowMenuItems(row, status, recreated)).toEqual([]);

    // Nothing ran, so the user's file is untouched.
    expect(readFileSync(join(dir, ".obsidian/app.json"), "utf8")).toBe(
      "LOCAL ONLY - PRECIOUS\n"
    );
  });

  it("the probe does NOT fire when the ignored path was not recreated", async () => {
    // The other half of correctness: refusing everything would also pass
    // the test above. With the file absent the probe is empty, the guard
    // clears, and the restore is offered and works.
    const dir = ignoredRecreation();
    const runner = new GitRunner(dir);
    execFileSync("rm", ["--", join(dir, ".obsidian/app.json")]);

    const status = await paneStatus(runner);
    const row = status.staged.find((c) => c.path === ".obsidian/app.json")!;
    const recreated = await paneProbe(runner, ".obsidian/app.json");

    expect(recreated.size).toBe(0);
    expect(resetCollides(row, status, recreated)).toBe(false);
    expect(rowMenuItems(row, status, recreated).map((i) => i.action)).toEqual([
      "reset"
    ]);
    expect(
      (await runner.run(restoreStagedDeletionArgs(".obsidian/app.json"))).ok
    ).toBe(true);
    expect(readFileSync(join(dir, ".obsidian/app.json"), "utf8")).toBe(
      "COMMITTED\n"
    );
  });

  it("the probe also sees a NON-ignored recreation, so one source covers both", async () => {
    // The probe is not a special case bolted on for ignored paths — it
    // answers the real question ("is something at this path") for every
    // staged deletion. The `status.untracked` source is kept as a
    // no-git-call fallback, not because the probe misses this.
    const dir = mkdtempSync(join(tmpdir(), "dgit-plain-probe-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    mkdirSync(join(dir, "notes"), { recursive: true });
    writeFileSync(join(dir, "notes/a.md"), "COMMITTED\n");
    execFileSync("git", ["add", "--all"], { cwd: dir });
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
    execFileSync("git", ["rm", "-q", "--", "notes/a.md"], { cwd: dir });
    mkdirSync(join(dir, "notes"), { recursive: true });
    writeFileSync(join(dir, "notes/a.md"), "NEW\n");

    const runner = new GitRunner(dir);
    expect((await paneProbe(runner, "notes/a.md")).has("notes/a.md")).toBe(
      true
    );
  });

  it("a DIRECTORY created at the deleted path also collides", async () => {
    // `ls-files --others` reports the files INSIDE such a directory, not
    // the directory itself, so the exact-path test alone would miss it —
    // `collidesWithProbe` checks the `path/` prefix for exactly this.
    // Restoring over it cannot end well, and the modal's account of the
    // check would be describing a tree the command is about to fight
    // with.
    const dir = mkdtempSync(join(tmpdir(), "dgit-dir-probe-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    mkdirSync(join(dir, "notes"), { recursive: true });
    writeFileSync(join(dir, "notes/a.md"), "COMMITTED\n");
    execFileSync("git", ["add", "--all"], { cwd: dir });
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
    execFileSync("git", ["rm", "-q", "--", "notes/a.md"], { cwd: dir });
    mkdirSync(join(dir, "notes/a.md"), { recursive: true });
    writeFileSync(join(dir, "notes/a.md/inner.txt"), "KEEP ME\n");

    const runner = new GitRunner(dir);
    const res = await runner.run(
      worktreeCollisionProbeArgs(restoreTouchedPaths("notes/a.md"))
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const probed = parseWorktreeProbe(res.stdout);
    // git names the file inside, NOT the probed path — the reason the
    // prefix rule exists.
    expect(probed.has("notes/a.md")).toBe(false);
    expect(probed.has("notes/a.md/inner.txt")).toBe(true);
    // Names the row's own path: the directory IS at the row's path, so
    // that is what the user must move (the return was once a boolean; it
    // is now the blocking path).
    expect(collidesWithProbe("notes/a.md", probed)).toBe("notes/a.md");
  });

  it("IGNORED ENTRIES NEVER BECOME PANE ROWS", async () => {
    // The requirement the `--ignored` option would have put at risk, and
    // the reason the probe was chosen over it: the pane must not grow
    // `node_modules/` and `build/` rows. Two independent guarantees,
    // both asserted against real git rather than reasoned about.
    //
    // 1. `statusArgs()` does not ask for them, so they are not in the
    //    output at all.
    // 2. Even if they were, `parseStatus` drops every `!` record — the
    //    belt to that braces, asserted by feeding it output that HAS
    //    them.
    const dir = mkdtempSync(join(tmpdir(), "dgit-noignored-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    mkdirSync(join(dir, "node_modules/pkg"), { recursive: true });
    mkdirSync(join(dir, "build"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "node_modules/\nbuild/\n");
    writeFileSync(join(dir, "node_modules/pkg/index.js"), "x\n");
    writeFileSync(join(dir, "build/out.js"), "y\n");
    writeFileSync(join(dir, "real.md"), "visible\n");

    const runner = new GitRunner(dir);
    const res = await runner.run(statusArgs());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // Guarantee 1: git was never asked.
    expect(res.stdout).not.toContain("node_modules");
    expect(res.stdout).not.toContain("build/");

    const parsed = parseStatus(res.stdout);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const everyRow = [
      ...parsed.status.staged,
      ...parsed.status.unstaged,
      ...parsed.status.untracked,
      ...parsed.status.conflicted
    ].map((c) => c.path);
    expect(everyRow).toContain("real.md");
    expect(everyRow).not.toContain("node_modules/pkg/index.js");
    expect(everyRow).not.toContain("build/out.js");

    // Guarantee 2: the parser drops `!` records even when present. This
    // is the SAME repo, read WITH --ignored, so the fixture is real git
    // output rather than a hand-written string.
    const widened = await runner.run([...statusArgs(), "--ignored=matching"]);
    expect(widened.ok).toBe(true);
    if (!widened.ok) return;
    expect(widened.stdout).toContain("node_modules/");
    const fromWidened = parseStatus(widened.stdout);
    expect(fromWidened.ok).toBe(true);
    if (!fromWidened.ok) return;
    const widenedRows = [
      ...fromWidened.status.staged,
      ...fromWidened.status.unstaged,
      ...fromWidened.status.untracked,
      ...fromWidened.status.conflicted
    ].map((c) => c.path);
    expect(widenedRows).not.toContain("node_modules/");
    expect(widenedRows).not.toContain("build/");
    expect(widenedRows).toContain("real.md");
  });

  it("an ignored SIBLING does not make an uncreated path look collided", async () => {
    // Why `--ignored=matching` on statusArgs was rejected rather than
    // adopted, proven: git collapses a wholly-ignored directory to a
    // single `! build/` record naming NO files, so status cannot tell
    // `build/tracked.md` (deleted, not recreated) from `build/other.md`
    // (present). A prefix rule over that record would refuse a SAFE
    // restore. The targeted probe answers per-path and gets it right.
    const dir = mkdtempSync(join(tmpdir(), "dgit-sibling-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    mkdirSync(join(dir, "build"), { recursive: true });
    writeFileSync(join(dir, "build/tracked.md"), "COMMITTED\n");
    writeFileSync(join(dir, ".gitignore"), "build/\n");
    execFileSync("git", ["add", "--all", "-f"], { cwd: dir });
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
    execFileSync("git", ["rm", "-q", "--cached", "--", "build/tracked.md"], {
      cwd: dir
    });
    execFileSync("rm", ["--", join(dir, "build/tracked.md")]);
    // A DIFFERENT ignored file under the same collapsed directory.
    writeFileSync(join(dir, "build/other.md"), "unrelated\n");

    const runner = new GitRunner(dir);
    // Status's ignore view is the collapsed directory and nothing else —
    // measured, because this is the claim the design rests on.
    const raw = execFileSync(
      "git",
      [
        "status",
        "--porcelain=v2",
        "--untracked-files=all",
        "--ignored=matching"
      ],
      { cwd: dir }
    ).toString();
    expect(raw).toContain("! build/");
    expect(raw).not.toContain("! build/tracked.md");

    // The probe, asked about the actual path, says "nothing there".
    const recreated = await paneProbe(runner, "build/tracked.md");
    expect(recreated.size).toBe(0);

    const status = await paneStatus(runner);
    const row = status.staged.find((c) => c.path === "build/tracked.md")!;
    expect(resetCollides(row, status, recreated)).toBe(false);
    expect(rowMenuItems(row, status, recreated).map((i) => i.action)).toEqual([
      "reset"
    ]);
  });
});

/**
 * THE EXECUTION-TIME GUARD, AGAINST REAL GIT.
 *
 * This is the test that would have caught the stale-check window, and it
 * is deliberately end-to-end: the REAL
 * `GitView.runRestoreStagedDeletion`, the REAL `SerialQueue`, the REAL
 * `executeCapturedWrite`, and a REAL `GitRunner` on a REAL repository on
 * disk. Nothing about the collision is hand-fed.
 *
 * WHY IT CANNOT BE AN ARGV ASSERTION. The claim is "the file on disk
 * survives". Every argv-level test in `tests/row-actions.test.ts`
 * asserts which strings reach a stub; only this one asserts that the
 * bytes the user wrote are still there afterwards. The first two guards
 * both passed their argv tests and left this window open, which is
 * exactly why the requirement is stated at the filesystem.
 *
 * THE WINDOW, REPRODUCED FAITHFULLY. The file is recreated AFTER every
 * cached check has run and passed — the view's `status` and
 * `recreatedPaths` are populated from a clean probe, `runRowAction`'s
 * click check passes, the confirm callback passes — and BEFORE the
 * queued write reaches the runner. In production that is a live refresh
 * landing under an open modal, or another write ahead of this one in the
 * queue; here it is a write deliberately parked in front of it, which is
 * the same thing the queue does on its own.
 */
describe("execution-time collision guard (real git)", () => {
  function stagedDeletionRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), "dgit-exectime-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    mkdirSync(join(dir, "notes"), { recursive: true });
    writeFileSync(join(dir, "notes/a.md"), "COMMITTED\n");
    execFileSync("git", ["add", "--all"], { cwd: dir });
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
    execFileSync("git", ["rm", "-q", "--", "notes/a.md"], { cwd: dir });
    return dir;
  }

  const ROW: FileChange = {
    path: "notes/a.md",
    kind: "deleted",
    area: "staged"
  };

  /**
   * A `GitView` with only the landing points this write touches, wired
   * to a real runner on `dir`. Technique matches
   * `tests/row-actions.test.ts`; the queue and the capture guard are
   * the real ones, because a fake queue would make the ordering claim
   * below vacuous.
   */
  function viewOn(dir: string): {
    view: GitView;
    queue: SerialQueue;
    restore(): void;
    settle(): Promise<void>;
  } {
    const view = Object.create(GitView.prototype) as GitView;
    const bag = view as unknown as Record<string, unknown>;
    const queue = new SerialQueue();
    bag.runner = new GitRunner(dir);
    bag.configGeneration = 0;
    bag.writes = queue;
    bag.scheduler = { trigger: () => undefined };
    // `repoRoot` is what `fsOccupancy` joins the row path onto.
    // Production sets it in `reconfigure()` from git's own
    // `--show-toplevel`; without it the guard fails CLOSED and refuses
    // everything, which is the right behaviour but makes every case
    // below indistinguishable.
    bag.repoRoot = dir;
    return {
      view,
      queue,
      restore: () =>
        (
          view as unknown as {
            runRestoreStagedDeletion(c: FileChange): void;
          }
        ).runRestoreStagedDeletion(ROW),
      settle: () => queue.run(async () => undefined)
    };
  }

  const porcelain = (dir: string): string =>
    execFileSync("git", ["status", "--porcelain"], { cwd: dir }).toString();

  it("the file recreated BEFORE the queued write runs SURVIVES", async () => {
    const dir = stagedDeletionRepo();
    const h = viewOn(dir);
    Notice.clear();

    // Park a write in front of this one, so the restore is queued and
    // not yet running — the production case is another click, or a
    // refresh, holding the queue.
    let releaseGate = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    void h.queue.run(() => gate);

    // Everything the cached guards could see is clean at this instant:
    // nothing is at the path yet.
    expect(existsSync(join(dir, "notes/a.md"))).toBe(false);
    h.restore();

    // NOW the user re-starts the note, while the write waits its turn.
    mkdirSync(join(dir, "notes"), { recursive: true });
    writeFileSync(join(dir, "notes/a.md"), "NEW IMPORTANT CONTENT\n");

    releaseGate();
    await h.settle();

    // THE ASSERTION THAT MATTERS: the user's bytes are still on disk.
    expect(readFileSync(join(dir, "notes/a.md"), "utf8")).toBe(
      "NEW IMPORTANT CONTENT\n"
    );
    // And the destructive command did not run: the staged deletion is
    // still staged, untouched.
    expect(porcelain(dir)).toContain("D  notes/a.md");
    expect(Notice.messages).toHaveLength(1);
    expect(Notice.messages[0]).toContain("a new file now exists");
  });

  it("WITHOUT the guard, that very same sequence destroys the file", async () => {
    // The hazard, characterised against real git so the guard above can
    // never be read as defending something nobody demonstrated. This is
    // precisely what `runRestoreStagedDeletion` did before the
    // execution-time guard.
    const dir = stagedDeletionRepo();
    mkdirSync(join(dir, "notes"), { recursive: true });
    writeFileSync(join(dir, "notes/a.md"), "NEW IMPORTANT CONTENT\n");

    const runner = new GitRunner(dir);
    expect((await runner.run(restoreStagedDeletionArgs("notes/a.md"))).ok).toBe(
      true
    );

    expect(readFileSync(join(dir, "notes/a.md"), "utf8")).toBe("COMMITTED\n");
    // Nowhere in git, and no trash of any kind was involved.
    const log = execFileSync(
      "git",
      ["log", "--all", "-S", "NEW IMPORTANT CONTENT", "--oneline"],
      { cwd: dir }
    ).toString();
    expect(log.trim()).toBe("");
  });

  it("an uncollided restore still goes through, end to end", async () => {
    // The guard must not refuse the ordinary case: the whole point of
    // the feature is that this row gets its Reset back.
    const dir = stagedDeletionRepo();
    const h = viewOn(dir);
    Notice.clear();

    h.restore();
    await h.settle();

    expect(porcelain(dir).trim()).toBe("");
    expect(readFileSync(join(dir, "notes/a.md"), "utf8")).toBe("COMMITTED\n");
    expect(Notice.messages).toEqual([]);
  });

  it("a DIRECTORY created at the path also survives", async () => {
    // `ls-files` reports the files inside it, never the path — the
    // prefix rule in `collidesWithProbe`, proven against real git rather
    // than against a fixture that assumes git's output shape.
    const dir = stagedDeletionRepo();
    const h = viewOn(dir);
    Notice.clear();

    mkdirSync(join(dir, "notes/a.md"), { recursive: true });
    writeFileSync(join(dir, "notes/a.md/inner.txt"), "INSIDE\n");

    h.restore();
    await h.settle();

    expect(readFileSync(join(dir, "notes/a.md/inner.txt"), "utf8")).toBe(
      "INSIDE\n"
    );
    expect(Notice.messages[0]).toContain("a new file now exists");
  });

  it("an IGNORED recreation survives too — status could never have seen it", async () => {
    // The ignored-path blind spot, now closed by a guard that does not
    // consult `status` at all.
    const dir = stagedDeletionRepo();
    const h = viewOn(dir);
    Notice.clear();

    writeFileSync(join(dir, ".gitignore"), "notes/\n");
    mkdirSync(join(dir, "notes"), { recursive: true });
    writeFileSync(join(dir, "notes/a.md"), "LOCAL ONLY - PRECIOUS\n");
    // Proof the blind spot is real in THIS repo: no `?` row for it.
    expect(porcelain(dir)).not.toContain("?? notes/a.md");

    h.restore();
    await h.settle();

    expect(readFileSync(join(dir, "notes/a.md"), "utf8")).toBe(
      "LOCAL ONLY - PRECIOUS\n"
    );
    expect(Notice.messages[0]).toContain("a new file now exists");
  });

  it("FAILS CLOSED against real git: an unanswerable probe refuses", async () => {
    // The probe fails for real here — the repository is destroyed under
    // the runner between the queue admitting the write and the probe
    // running, so `ls-files` exits nonzero with "not a git repository".
    // No stub: this is the actual failure shape.
    const dir = stagedDeletionRepo();
    const h = viewOn(dir);
    Notice.clear();

    let releaseGate = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    void h.queue.run(() => gate);

    h.restore();
    // Make git unable to answer, then let the write proceed.
    rmSync(join(dir, ".git"), { recursive: true, force: true });
    mkdirSync(join(dir, "notes"), { recursive: true });
    writeFileSync(join(dir, "notes/a.md"), "NEW IMPORTANT CONTENT\n");
    releaseGate();
    await h.settle();

    // The file survives, and the Notice says we could not TELL rather
    // than claiming a file is in the way.
    expect(readFileSync(join(dir, "notes/a.md"), "utf8")).toBe(
      "NEW IMPORTANT CONTENT\n"
    );
    expect(Notice.messages).toHaveLength(1);
    expect(Notice.messages[0]).toContain("could not determine");
  });
});

/**
 * THE CASE-ONLY COLLISION, against real git.
 *
 * `git rm Readme.md` followed by creating `readme.md` is an ordinary
 * case-only rename. On a CASE-INSENSITIVE volume — the macOS default and
 * this repository's own `core.ignorecase=true` — those two names are one
 * inode, so `restore --source=HEAD --staged --worktree -- Readme.md`
 * overwrites the user's bytes. Every git-side check says otherwise,
 * because every one of them compares exactly:
 *
 *     status.untracked:  "readme.md" === "Readme.md"   -> false
 *     ls-files --others -z -- Readme.md                -> "" (empty)
 *     probeVerdict                                     -> "clear"
 *
 * WHY `core.ignorecase=true` IS SET AND WHY IT IS NOT ENOUGH.
 * The config is set explicitly rather than inherited, so the fixture
 * states its own assumption instead of depending on the host. But
 * MEASURED on a case-sensitive APFS volume (2026-09-17): the config
 * alone does NOT reproduce the hazard. On a case-sensitive filesystem
 * `Readme.md` and `readme.md` are two different files that coexist; the
 * restore recreates `Readme.md` and leaves `readme.md` untouched, so the
 * user's bytes survive WITH OR WITHOUT THE GUARD. A test that only
 * asserted "the bytes survive" would therefore pass for the wrong reason
 * on a case-sensitive CI box — green while guarding nothing.
 *
 * So the suite splits, and says which half it ran:
 *
 * - The END-TO-END destruction claim is asserted only where the
 *   filesystem can actually express it (`sameFileEitherCase()` probes
 *   the real volume rather than trusting the platform name).
 * - The GUARD'S DECISION — that given a present file at the path, the
 *   verdict refuses and the Notice names the on-disk spelling — is
 *   asserted UNCONDITIONALLY, because that is the plugin's own code and
 *   it is checkable anywhere.
 */
describe("case-only collision (real git)", () => {
  /**
   * Does THIS temp volume fold case? Asked of the filesystem rather than
   * assumed from `process.platform`: macOS can be formatted
   * case-sensitively, Linux volumes can be mounted case-insensitively,
   * and the answer changes which claim is meaningful.
   */
  function sameFileEitherCase(): boolean {
    const dir = mkdtempSync(join(tmpdir(), "dgit-casechk-"));
    writeFileSync(join(dir, "Probe.txt"), "x");
    try {
      return existsSync(join(dir, "probe.txt"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const CASE_INSENSITIVE = sameFileEitherCase();

  /** A repo with `Readme.md` committed, `git rm`'d, and `readme.md` written. */
  function caseOnlyRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), "dgit-caseonly-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    // Stated, not inherited — the fixture owns its own assumption.
    execFileSync("git", ["config", "core.ignorecase", "true"], { cwd: dir });
    writeFileSync(join(dir, "Readme.md"), "COMMITTED\n");
    execFileSync("git", ["add", "--all"], { cwd: dir });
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
    execFileSync("git", ["rm", "-q", "--", "Readme.md"], { cwd: dir });
    writeFileSync(join(dir, "readme.md"), "PRECIOUS USER CONTENT\n");
    return dir;
  }

  const ROW: FileChange = {
    path: "Readme.md",
    kind: "deleted",
    area: "staged"
  };

  function viewOn(dir: string): {
    restore(): void;
    settle(): Promise<void>;
  } {
    const view = Object.create(GitView.prototype) as GitView;
    const bag = view as unknown as Record<string, unknown>;
    const queue = new SerialQueue();
    bag.runner = new GitRunner(dir);
    bag.configGeneration = 0;
    bag.writes = queue;
    bag.scheduler = { trigger: () => undefined };
    bag.repoRoot = dir;
    return {
      restore: () =>
        (
          view as unknown as {
            runRestoreStagedDeletion(c: FileChange): void;
          }
        ).runRestoreStagedDeletion(ROW),
      settle: () => queue.run(async () => undefined)
    };
  }

  it("every GIT-side signal reports 'clear' — this is why the guard needed the filesystem", async () => {
    // The premise, pinned against real git so the fix can never be read
    // as defending a hazard nobody demonstrated. Unconditional: git's
    // exact matching behaves identically on either kind of volume.
    const dir = caseOnlyRepo();
    const runner = new GitRunner(dir);

    const status = await runner.run(statusArgs());
    expect(status.ok).toBe(true);
    if (!status.ok) return;
    const parsed = parseStatus(status.stdout);

    // git DOES report both rows — and their paths differ in case, which
    // is precisely what defeats `===`.
    expect(parsed.status.staged.map((c) => c.path)).toContain("Readme.md");
    expect(resetCollides(ROW, parsed.status, null)).toBe(false);

    // And the targeted probe comes back EMPTY for the staged path.
    const probe = await runner.run(
      worktreeCollisionProbeArgs(restoreTouchedPaths("Readme.md"))
    );
    expect(probe.ok).toBe(true);
    if (!probe.ok) return;
    expect(
      collidesWithProbe("Readme.md", parseWorktreeProbe(probe.stdout))
    ).toBeNull();
    expect(probeVerdict("Readme.md", probe)).toBe("clear");
  });

  it.runIf(CASE_INSENSITIVE)(
    "WITHOUT the guard, the restore destroys the user's bytes",
    async () => {
      // The characterisation. Only meaningful where the volume folds
      // case; on a case-sensitive one the two files simply coexist and
      // nothing is destroyed with or without a guard (measured
      // 2026-09-17 on case-sensitive APFS).
      const dir = caseOnlyRepo();
      const runner = new GitRunner(dir);

      expect(
        (await runner.run(restoreStagedDeletionArgs("Readme.md"))).ok
      ).toBe(true);

      expect(readFileSync(join(dir, "Readme.md"), "utf8")).toBe("COMMITTED\n");
      // Gone from the filesystem AND from git: never committed, never
      // staged, and no trash of any kind was involved.
      const log = execFileSync(
        "git",
        ["log", "--all", "-S", "PRECIOUS USER CONTENT", "--oneline"],
        { cwd: dir }
      ).toString();
      expect(log.trim()).toBe("");
    }
  );

  it.runIf(CASE_INSENSITIVE)(
    "WITH the guard, the user's bytes SURVIVE end to end",
    async () => {
      const dir = caseOnlyRepo();
      const h = viewOn(dir);
      Notice.clear();

      h.restore();
      await h.settle();

      // The assertion that matters, at the filesystem.
      expect(readFileSync(join(dir, "readme.md"), "utf8")).toBe(
        "PRECIOUS USER CONTENT\n"
      );
      // And the destructive command did not run: the deletion is still
      // staged, untouched.
      expect(
        execFileSync("git", ["status", "--porcelain"], { cwd: dir }).toString()
      ).toContain("D  Readme.md");
    }
  );

  it.runIf(CASE_INSENSITIVE)(
    "the refusal names the path ON DISK, not the one the user never typed",
    async () => {
      const dir = caseOnlyRepo();
      const h = viewOn(dir);
      Notice.clear();

      h.restore();
      await h.settle();

      expect(Notice.messages).toHaveLength(1);
      const message = Notice.messages[0] ?? "";
      // The file the user can actually find, spelled as the directory
      // entry spells it.
      expect(message).toContain("readme.md already exists on disk");
      // And the remedy, naming that same spelling.
      expect(message).toContain("Move readme.md aside first");
      // Distinct from BOTH other refusals — the whole reason
      // `"occupied"` is its own verdict.
      expect(message).not.toBe(refusalNotice("Readme.md", "collided"));
      expect(message).not.toBe(refusalNotice("Readme.md", "unknown"));
    }
  );

  it("the guard's DECISION refuses given a present file, on any filesystem", async () => {
    // The half that is checkable everywhere: whatever the volume does
    // about case, a file sitting at the exact path must refuse, and the
    // filesystem half of the guard is what answers when git cannot. Run
    // unconditionally so a case-sensitive CI box still exercises the new
    // code path rather than skipping the whole suite.
    const dir = caseOnlyRepo();
    // Put a file at the EXACT staged-deletion path. On a case-folding
    // volume this is the same entry `readme.md` already occupies; on a
    // case-sensitive one it is a second file. Either way the restore
    // would clobber it, and either way the guard must say so.
    writeFileSync(join(dir, "Readme.md"), "ALSO PRECIOUS\n");
    const h = viewOn(dir);
    Notice.clear();

    h.restore();
    await h.settle();

    expect(readFileSync(join(dir, "Readme.md"), "utf8")).toBe(
      "ALSO PRECIOUS\n"
    );
    expect(Notice.messages).toHaveLength(1);
    expect(Notice.messages[0]).toContain("Cannot restore Readme.md");
  });

  it("a non-ENOENT filesystem error REFUSES rather than restoring", async () => {
    // Fail-closed on the filesystem half, mirroring the git half's
    // "unanswerable probe refuses". The parent directory is made
    // unreadable and unsearchable, so `lstat` fails with EACCES rather
    // than ENOENT — "we could not look" must never read as "nothing is
    // there" on a command that destroys an untrashed file.
    //
    // Skipped for root, which ignores directory permissions entirely.
    const dir = mkdtempSync(join(tmpdir(), "dgit-fserr-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    mkdirSync(join(dir, "locked"), { recursive: true });
    writeFileSync(join(dir, "locked/a.md"), "COMMITTED\n");
    execFileSync("git", ["add", "--all"], { cwd: dir });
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
    execFileSync("git", ["rm", "-q", "--", "locked/a.md"], { cwd: dir });
    // Recreate the file, then seal the directory.
    mkdirSync(join(dir, "locked"), { recursive: true });
    writeFileSync(join(dir, "locked/a.md"), "PRECIOUS\n");
    execFileSync("git", ["config", "core.excludesfile", "/dev/null"], {
      cwd: dir
    });
    chmodSync(join(dir, "locked"), 0o000);

    let lstatFailed = false;
    try {
      lstatSync(join(dir, "locked/a.md"));
    } catch (err) {
      lstatFailed = (err as { code?: string }).code !== "ENOENT";
    }
    if (!lstatFailed) {
      // Running as root, or a filesystem that ignores mode bits. The
      // premise of the test cannot be established, so assert nothing
      // rather than assert something vacuous.
      chmodSync(join(dir, "locked"), 0o755);
      return;
    }

    const row: FileChange = {
      path: "locked/a.md",
      kind: "deleted",
      area: "staged"
    };
    const view = Object.create(GitView.prototype) as GitView;
    const bag = view as unknown as Record<string, unknown>;
    const queue = new SerialQueue();
    bag.runner = new GitRunner(dir);
    bag.configGeneration = 0;
    bag.writes = queue;
    bag.scheduler = { trigger: () => undefined };
    bag.repoRoot = dir;
    Notice.clear();
    (
      view as unknown as { runRestoreStagedDeletion(c: FileChange): void }
    ).runRestoreStagedDeletion(row);
    await queue.run(async () => undefined);

    // Refused, and said WHICH kind of refusal it was.
    expect(Notice.messages).toHaveLength(1);
    expect(Notice.messages[0]).toContain("could not determine");

    chmodSync(join(dir, "locked"), 0o755);
    // The user's bytes are still there, untouched by any restore.
    expect(readFileSync(join(dir, "locked/a.md"), "utf8")).toBe("PRECIOUS\n");
  });
});

/**
 * THE ANCESTOR COLLISION, against real git.
 *
 * `git restore --worktree` does not only write the leaf path. It creates
 * every missing ANCESTOR directory, and it does so with `state->force = 1`:
 * `create_directories()` in git's `entry.c` runs `mkdir(ancestor)` and,
 * on `EEXIST`, **`unlink()`s whatever is in the way** before retrying.
 * So an untracked file — or a symlink — occupying a parent component of
 * a staged deletion's path is destroyed by the restore, unrecoverably:
 * never committed, never staged, no trash of any kind.
 *
 * Every signal the previous guard had said "clear":
 *
 *     status.untracked:  "notes" === "notes/a.md"        -> false
 *     ls-files --others -z -- notes/a.md                 -> "" (empty)
 *     lstat("<root>/notes/a.md")                         -> ENOTDIR -> "absent"
 *
 * **The pane was DISPLAYING the `? notes` row it was about to destroy.**
 * No race, no concurrent writer, no timing; deterministic on every
 * filesystem, case-folding or not.
 *
 * THE FIX IS AN INVARIANT, NOT A FIFTH PER-SHAPE PATCH. The restore is
 * safe only if, for EVERY path it may write (`restoreTouchedPaths` — the
 * leaf and each ancestor), either nothing exists there or what exists is
 * what the restore would legitimately create: a DIRECTORY for an
 * ancestor, nothing at all for the leaf. All three signals now carry
 * that rule.
 *
 * The suite below asserts, at the filesystem, both the guard and the
 * hazard it defends against — and, critically, that an ancestor which is
 * an ORDINARY DIRECTORY still restores fine, because an over-broad
 * invariant that refuses `notes/` would break the feature the guard
 * exists to protect.
 */
describe("ancestor collision (real git)", () => {
  /**
   * A repo with `<leaf>` committed and then `git rm`'d, and the
   * now-empty ancestor directories pruned by git — which is exactly the
   * state that makes a file at an ancestor possible.
   */
  function stagedDeletionRepo(leaf: string): string {
    const dir = mkdtempSync(join(tmpdir(), "dgit-ancestor-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    mkdirSync(join(dir, leaf, ".."), { recursive: true });
    writeFileSync(join(dir, leaf), "COMMITTED\n");
    execFileSync("git", ["add", "--all"], { cwd: dir });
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
    execFileSync("git", ["rm", "-q", "--", leaf], { cwd: dir });
    return dir;
  }

  function viewOn(
    dir: string
  ): { restore(row: FileChange): void; settle(): Promise<void> } {
    const view = Object.create(GitView.prototype) as GitView;
    const bag = view as unknown as Record<string, unknown>;
    const queue = new SerialQueue();
    bag.runner = new GitRunner(dir);
    bag.configGeneration = 0;
    bag.writes = queue;
    bag.scheduler = { trigger: () => undefined };
    bag.repoRoot = dir;
    return {
      restore: (row) =>
        (
          view as unknown as {
            runRestoreStagedDeletion(c: FileChange): void;
          }
        ).runRestoreStagedDeletion(row),
      settle: () => queue.run(async () => undefined)
    };
  }

  const row = (path: string): FileChange => ({
    path,
    kind: "deleted",
    area: "staged"
  });

  const porcelain = (dir: string): string =>
    execFileSync("git", ["status", "--porcelain"], { cwd: dir }).toString();

  it("WITHOUT the guard, a FILE at the parent is destroyed by raw git", async () => {
    // The hazard, characterised. Without this the guard below could be
    // read as defending something nobody demonstrated — and four
    // earlier guards, each blind to a shape, are the evidence that
    // assuming is not good enough here.
    const dir = stagedDeletionRepo("notes/a.md");
    rmSync(join(dir, "notes"), { recursive: true, force: true });
    writeFileSync(join(dir, "notes"), "PRECIOUS FILE NAMED notes\n");
    // The state the pane shows: a staged deletion AND an untracked row.
    expect(porcelain(dir)).toContain("D  notes/a.md");
    expect(porcelain(dir)).toContain("?? notes");

    const runner = new GitRunner(dir);
    expect((await runner.run(restoreStagedDeletionArgs("notes/a.md"))).ok).toBe(
      true
    );

    // `notes` is now a DIRECTORY; the user's file is gone.
    expect(lstatSync(join(dir, "notes")).isDirectory()).toBe(true);
    expect(readFileSync(join(dir, "notes/a.md"), "utf8")).toBe("COMMITTED\n");
    const log = execFileSync(
      "git",
      ["log", "--all", "-S", "PRECIOUS FILE NAMED notes", "--oneline"],
      { cwd: dir }
    ).toString();
    expect(log.trim()).toBe("");
    rmSync(dir, { recursive: true, force: true });
  });

  it("WITH the guard, the file at the parent SURVIVES", async () => {
    const dir = stagedDeletionRepo("notes/a.md");
    rmSync(join(dir, "notes"), { recursive: true, force: true });
    writeFileSync(join(dir, "notes"), "PRECIOUS FILE NAMED notes\n");
    const h = viewOn(dir);
    Notice.clear();

    h.restore(row("notes/a.md"));
    await h.settle();

    // THE ASSERTION THAT MATTERS: the user's bytes, at the filesystem.
    expect(readFileSync(join(dir, "notes"), "utf8")).toBe(
      "PRECIOUS FILE NAMED notes\n"
    );
    expect(lstatSync(join(dir, "notes")).isFile()).toBe(true);
    // And the destructive command did not run.
    expect(porcelain(dir)).toContain("D  notes/a.md");
    // The Notice names the PARENT — what is actually in the way — and
    // not the leaf, which does not exist and which would send the user
    // hunting for the wrong thing.
    expect(Notice.messages).toHaveLength(1);
    expect(Notice.messages[0]).toContain("notes exists and is not a folder");
    expect(Notice.messages[0]).not.toContain("a new file now exists");
    rmSync(dir, { recursive: true, force: true });
  });

  it("WITHOUT the guard, a SYMLINK at the parent is destroyed by raw git", async () => {
    const dir = stagedDeletionRepo("notes/a.md");
    const target = mkdtempSync(join(tmpdir(), "dgit-anc-target-"));
    rmSync(join(dir, "notes"), { recursive: true, force: true });
    symlinkSync(target, join(dir, "notes"));
    expect(lstatSync(join(dir, "notes")).isSymbolicLink()).toBe(true);

    const runner = new GitRunner(dir);
    expect((await runner.run(restoreStagedDeletionArgs("notes/a.md"))).ok).toBe(
      true
    );

    // The link is gone, replaced by a real directory.
    expect(lstatSync(join(dir, "notes")).isSymbolicLink()).toBe(false);
    expect(lstatSync(join(dir, "notes")).isDirectory()).toBe(true);
    rmSync(dir, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  });

  it("WITH the guard, the SYMLINK at the parent SURVIVES", async () => {
    // `lstat` does not follow, which is what makes this visible: a
    // `stat` would report the link's TARGET as a directory and read as
    // the safe normal case, while git unlinks the link regardless.
    const dir = stagedDeletionRepo("notes/a.md");
    const target = mkdtempSync(join(tmpdir(), "dgit-anc-target-"));
    rmSync(join(dir, "notes"), { recursive: true, force: true });
    symlinkSync(target, join(dir, "notes"));
    const h = viewOn(dir);
    Notice.clear();

    h.restore(row("notes/a.md"));
    await h.settle();

    expect(lstatSync(join(dir, "notes")).isSymbolicLink()).toBe(true);
    expect(porcelain(dir)).toContain("D  notes/a.md");
    expect(Notice.messages[0]).toContain("notes exists and is not a folder");
    rmSync(dir, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  });

  it("checks EVERY component: a file at a DEEP ancestor survives", async () => {
    // `a/b/c.md` with `a/b` a file. The immediate parent of the leaf is
    // `a/b`, so this also proves the walk is not just "check the leaf
    // and its parent" — and `a` being a normal directory in the same
    // fixture proves the walk does not stop at the first thing it finds.
    const dir = stagedDeletionRepo("a/b/c.md");
    rmSync(join(dir, "a"), { recursive: true, force: true });
    mkdirSync(join(dir, "a"), { recursive: true });
    writeFileSync(join(dir, "a/b"), "PRECIOUS AT A DEEP ANCESTOR\n");
    const h = viewOn(dir);
    Notice.clear();

    h.restore(row("a/b/c.md"));
    await h.settle();

    expect(readFileSync(join(dir, "a/b"), "utf8")).toBe(
      "PRECIOUS AT A DEEP ANCESTOR\n"
    );
    expect(porcelain(dir)).toContain("D  a/b/c.md");
    expect(Notice.messages[0]).toContain("a/b exists and is not a folder");
    rmSync(dir, { recursive: true, force: true });
  });

  it("names the OUTERMOST obstruction when two ancestors are in the way", async () => {
    // Told `a/b` when `a` is also a file, the user would go looking
    // inside a directory that does not exist.
    const dir = stagedDeletionRepo("a/b/c.md");
    rmSync(join(dir, "a"), { recursive: true, force: true });
    writeFileSync(join(dir, "a"), "OUTERMOST\n");
    const h = viewOn(dir);
    Notice.clear();

    h.restore(row("a/b/c.md"));
    await h.settle();

    expect(readFileSync(join(dir, "a"), "utf8")).toBe("OUTERMOST\n");
    expect(Notice.messages[0]).toContain("a exists and is not a folder");
    rmSync(dir, { recursive: true, force: true });
  });

  it("THE MUST-NOT-BREAK CASE: an ordinary ancestor DIRECTORY restores fine", async () => {
    // The regression risk of an over-broad invariant. `notes/` being a
    // real directory with other files in it is the ORDINARY shape of a
    // staged deletion — refusing here would disarm the feature the
    // guard exists to protect, and every test above would still be
    // green.
    const dir = stagedDeletionRepo("notes/a.md");
    mkdirSync(join(dir, "notes"), { recursive: true });
    writeFileSync(join(dir, "notes/sibling.md"), "UNTRACKED SIBLING\n");
    const h = viewOn(dir);
    Notice.clear();

    h.restore(row("notes/a.md"));
    await h.settle();

    // It RAN: the file is back, the staged deletion is gone, and nothing
    // refused.
    expect(readFileSync(join(dir, "notes/a.md"), "utf8")).toBe("COMMITTED\n");
    expect(porcelain(dir)).not.toContain("D  notes/a.md");
    expect(Notice.messages).toEqual([]);
    // And the untracked sibling was not disturbed.
    expect(readFileSync(join(dir, "notes/sibling.md"), "utf8")).toBe(
      "UNTRACKED SIBLING\n"
    );
    rmSync(dir, { recursive: true, force: true });
  });

  it("a DEEP path whose ancestors are all ordinary directories restores fine", async () => {
    const dir = stagedDeletionRepo("a/b/c.md");
    const h = viewOn(dir);
    Notice.clear();

    h.restore(row("a/b/c.md"));
    await h.settle();

    expect(readFileSync(join(dir, "a/b/c.md"), "utf8")).toBe("COMMITTED\n");
    expect(porcelain(dir).trim()).toBe("");
    expect(Notice.messages).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("ENOTDIR at the leaf REFUSES — both directions of the branch", async () => {
    // No test once covered `ENOTDIR` at all, in either direction, and it
    // is the exact line the ancestor bug turned on. The previous code
    // mapped it to `absent`; it must never do so again.
    //
    // Direction 1: a file at the parent makes `lstat(leaf)` throw
    // ENOTDIR, and the guard refuses.
    const dir = stagedDeletionRepo("notes/a.md");
    rmSync(join(dir, "notes"), { recursive: true, force: true });
    writeFileSync(join(dir, "notes"), "IN THE WAY\n");
    // Pin the real errno rather than assuming it.
    let code: string | undefined;
    try {
      lstatSync(join(dir, "notes/a.md"));
    } catch (err) {
      code = (err as { code?: string }).code;
    }
    expect(code).toBe("ENOTDIR");

    const h = viewOn(dir);
    Notice.clear();
    h.restore(row("notes/a.md"));
    await h.settle();
    expect(readFileSync(join(dir, "notes"), "utf8")).toBe("IN THE WAY\n");
    expect(Notice.messages).toHaveLength(1);

    // Direction 2: the same repo with the obstruction removed produces
    // ENOENT instead, and the restore RUNS. Without this the assertion
    // above would be satisfied by a guard that refuses everything.
    rmSync(join(dir, "notes"), { force: true });
    const h2 = viewOn(dir);
    Notice.clear();
    h2.restore(row("notes/a.md"));
    await h2.settle();
    expect(readFileSync(join(dir, "notes/a.md"), "utf8")).toBe("COMMITTED\n");
    expect(Notice.messages).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * Does THIS temp volume fold case? Probed rather than assumed from
   * `process.platform`, exactly as the case-only suite does.
   */
  function sameFileEitherCase(): boolean {
    const dir = mkdtempSync(join(tmpdir(), "dgit-anccase-"));
    writeFileSync(join(dir, "Probe.txt"), "x");
    try {
      return existsSync(join(dir, "probe.txt"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const CASE_INSENSITIVE = sameFileEitherCase();

  it("BOTH signals are load-bearing: git alone cannot see a CASE-ONLY ancestor", async () => {
    // The `lstat` walk is not redundant with the probe's ancestor rule.
    // `git rm Notes/a.md` with a FILE at `notes` gives, measured against
    // git 2.54.0 on 2026-09-18:
    //
    //   ls-files --others -z -- Notes Notes/a.md   ->  "" (empty)
    //   lstat("Notes")  ->  succeeds, NOT a directory
    //
    // git's pathspec match is exact even for the ancestors, so the probe
    // is blind here for the same reason it is blind to a case-only
    // collision at the leaf. Only the filesystem walk refuses — which is
    // why removing it must fail a test.
    const dir = mkdtempSync(join(tmpdir(), "dgit-anccaseonly-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "core.ignorecase", "true"], { cwd: dir });
    mkdirSync(join(dir, "Notes"), { recursive: true });
    writeFileSync(join(dir, "Notes/a.md"), "COMMITTED\n");
    execFileSync("git", ["add", "--all"], { cwd: dir });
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
    execFileSync("git", ["rm", "-q", "--", "Notes/a.md"], { cwd: dir });
    rmSync(join(dir, "Notes"), { recursive: true, force: true });
    writeFileSync(join(dir, "notes"), "PRECIOUS, LOWER CASE\n");

    // Pin the blindness rather than assuming it: git really does report
    // nothing for these pathspecs.
    const runner = new GitRunner(dir);
    const probe = await runner.run(
      worktreeCollisionProbeArgs(restoreTouchedPaths("Notes/a.md"))
    );
    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(
        collidesWithProbe("Notes/a.md", parseWorktreeProbe(probe.stdout))
      ).toBeNull();
    }

    const h = viewOn(dir);
    Notice.clear();
    h.restore(row("Notes/a.md"));
    await h.settle();

    if (CASE_INSENSITIVE) {
      // Here `notes` IS the `Notes` the restore would write through, so
      // only the filesystem walk stands between git and those bytes.
      expect(Notice.messages).toHaveLength(1);
      expect(Notice.messages[0]).toContain("is not a folder");
    } else {
      // On a case-sensitive volume (Linux, CI) `Notes` and `notes` are
      // different entries: `lstat("Notes")` finds nothing, nothing is in
      // the way, and refusing would be wrong.
      expect(Notice.messages).toEqual([]);
    }
    // Either way, the file in the way keeps its bytes.
    expect(readFileSync(join(dir, "notes"), "utf8")).toBe(
      "PRECIOUS, LOWER CASE\n"
    );
    rmSync(dir, { recursive: true, force: true });
  });

  it("the BATCHED refresh probe sees an ancestor obstruction too", async () => {
    // The menu must be shaped by the same invariant the guard enforces,
    // or a collided row offers a Reset whose modal promises "Nothing is
    // discarded" and which the guard then refuses.
    const dir = stagedDeletionRepo("notes/a.md");
    rmSync(join(dir, "notes"), { recursive: true, force: true });
    writeFileSync(join(dir, "notes"), "IN THE WAY\n");

    const view = Object.create(GitView.prototype) as GitView;
    const bag = view as unknown as Record<string, unknown>;
    bag.runner = new GitRunner(dir);
    bag.repoRoot = dir;
    const statusRes = execFileSync(
      "git",
      ["status", "--porcelain=v2", "--branch", "-z", "-uall"],
      { cwd: dir }
    ).toString();
    const parsed = parseStatus(statusRes).status;
    const found = await (
      view as unknown as {
        probeDeletions(s: typeof parsed): Promise<ReadonlySet<string>>;
      }
    ).probeDeletions(parsed);

    expect(found.has("notes/a.md")).toBe(true);
    // And so the menu withholds the item entirely.
    expect(rowMenuItems(row("notes/a.md"), parsed, found)).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
});

/**
 * Issue #1: the UNSTAGED-deletion reset (`checkout -- <path>`) recreates
 * the file and its parent folders with force, exactly as the staged
 * restore does, so anything untracked in the way was deleted with no
 * trash. These run the pane's own `runReset` against real git, for both
 * reproductions in the issue and for the `AD` row that resets through
 * the same command.
 */
describe("unstaged-deletion reset (real git)", () => {
  /** `<leaf>` committed, then deleted from the working tree only. */
  function unstagedDeletionRepo(leaf: string): string {
    const dir = mkdtempSync(join(tmpdir(), "dgit-unstaged-del-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    mkdirSync(join(dir, leaf, ".."), { recursive: true });
    writeFileSync(join(dir, leaf), "COMMITTED\n");
    execFileSync("git", ["add", "--all"], { cwd: dir });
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
    rmSync(join(dir, leaf));
    return dir;
  }

  const ROW: FileChange = {
    path: "notes/a.md",
    kind: "deleted",
    area: "unstaged"
  };

  function parsedStatus(dir: string) {
    return parseStatus(
      execFileSync(
        "git",
        ["status", "--porcelain=v2", "--branch", "-z", "-uall"],
        { cwd: dir }
      ).toString()
    ).status;
  }

  /** The pane's real `runReset` and refresh probe, on a real runner. */
  function viewOn(dir: string): {
    reset(row: FileChange): void;
    probe(): Promise<ReadonlySet<string>>;
    settle(): Promise<void>;
  } {
    const view = Object.create(GitView.prototype) as GitView;
    const bag = view as unknown as Record<string, unknown>;
    const queue = new SerialQueue();
    bag.runner = new GitRunner(dir);
    bag.configGeneration = 0;
    bag.writes = queue;
    bag.scheduler = { trigger: () => undefined };
    bag.repoRoot = dir;
    // `runReset` reads the status at execution time to spot an `AD` row.
    bag.status = parsedStatus(dir);
    const priv = view as unknown as {
      runReset(c: FileChange): void;
      probeDeletions(s: unknown): Promise<ReadonlySet<string>>;
    };
    return {
      reset: (row) => priv.runReset(row),
      probe: () => priv.probeDeletions(parsedStatus(dir)),
      settle: () => queue.run(async () => undefined)
    };
  }

  const porcelain = (dir: string): string =>
    execFileSync("git", ["status", "--porcelain"], { cwd: dir }).toString();

  describe("a FILE where a parent folder needs to go", () => {
    function collided(): string {
      const dir = unstagedDeletionRepo("notes/a.md");
      rmSync(join(dir, "notes"), { recursive: true, force: true });
      writeFileSync(join(dir, "notes"), "PRECIOUS\n");
      expect(porcelain(dir)).toContain(" D notes/a.md");
      expect(porcelain(dir)).toContain("?? notes");
      return dir;
    }

    it("WITHOUT the guard, raw `checkout --` destroys the file", async () => {
      const dir = collided();
      const res = await new GitRunner(dir).run(resetArgs("notes/a.md"));
      expect(res.ok).toBe(true);
      expect(lstatSync(join(dir, "notes")).isDirectory()).toBe(true);
      expect(readFileSync(join(dir, "notes/a.md"), "utf8")).toBe(
        "COMMITTED\n"
      );
      rmSync(dir, { recursive: true, force: true });
    });

    it("WITH the guard, the file SURVIVES and the Notice names it", async () => {
      const dir = collided();
      const h = viewOn(dir);
      Notice.clear();
      h.reset(ROW);
      await h.settle();
      expect(readFileSync(join(dir, "notes"), "utf8")).toBe("PRECIOUS\n");
      expect(porcelain(dir)).toContain(" D notes/a.md");
      expect(Notice.messages).toHaveLength(1);
      expect(Notice.messages[0]).toContain("notes exists and is not a folder");
      rmSync(dir, { recursive: true, force: true });
    });

    it("the refresh probe marks the row and the menu withholds Reset", async () => {
      const dir = collided();
      const found = await viewOn(dir).probe();
      expect(found.has("notes/a.md")).toBe(true);
      expect(rowMenuItems(ROW, parsedStatus(dir), found)).toEqual([]);
      rmSync(dir, { recursive: true, force: true });
    });
  });

  describe("a FOLDER where the file needs to go", () => {
    function collided(): string {
      const dir = unstagedDeletionRepo("notes/a.md");
      mkdirSync(join(dir, "notes/a.md"), { recursive: true });
      writeFileSync(join(dir, "notes/a.md/keep.txt"), "PRECIOUS\n");
      expect(porcelain(dir)).toContain(" D notes/a.md");
      return dir;
    }

    it("WITHOUT the guard, raw `checkout --` destroys the folder and its contents", async () => {
      const dir = collided();
      const res = await new GitRunner(dir).run(resetArgs("notes/a.md"));
      expect(res.ok).toBe(true);
      expect(lstatSync(join(dir, "notes/a.md")).isFile()).toBe(true);
      expect(existsSync(join(dir, "notes/a.md/keep.txt"))).toBe(false);
      rmSync(dir, { recursive: true, force: true });
    });

    it("WITH the guard, the folder and its contents SURVIVE", async () => {
      const dir = collided();
      const h = viewOn(dir);
      Notice.clear();
      h.reset(ROW);
      await h.settle();
      expect(readFileSync(join(dir, "notes/a.md/keep.txt"), "utf8")).toBe(
        "PRECIOUS\n"
      );
      expect(porcelain(dir)).toContain(" D notes/a.md");
      expect(Notice.messages).toHaveLength(1);
      expect(Notice.messages[0]).toContain("Cannot restore notes/a.md");
      rmSync(dir, { recursive: true, force: true });
    });

    it("the refresh probe marks the row and the menu withholds Reset", async () => {
      const dir = collided();
      const found = await viewOn(dir).probe();
      expect(found.has("notes/a.md")).toBe(true);
      expect(rowMenuItems(ROW, parsedStatus(dir), found)).toEqual([]);
      rmSync(dir, { recursive: true, force: true });
    });
  });

  it("an `AD` row's Reset is guarded too: the file at the parent SURVIVES", async () => {
    // Staged as a new file, then its working copy deleted and a file put
    // where its folder was. The staged row's Reset is the same
    // `checkout --`, and recreates `notes/` just the same.
    const dir = mkdtempSync(join(tmpdir(), "dgit-ad-"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    mkdirSync(join(dir, "notes"));
    writeFileSync(join(dir, "notes/a.md"), "STAGED\n");
    execFileSync("git", ["add", "--all"], { cwd: dir });
    rmSync(join(dir, "notes"), { recursive: true, force: true });
    writeFileSync(join(dir, "notes"), "PRECIOUS\n");
    expect(porcelain(dir)).toContain("AD notes/a.md");

    const added: FileChange = {
      path: "notes/a.md",
      kind: "added",
      area: "staged"
    };
    const h = viewOn(dir);
    const found = await h.probe();
    expect(rowMenuItems(added, parsedStatus(dir), found).map((i) => i.action))
      .toEqual(["open", "remove"]);

    Notice.clear();
    h.reset(added);
    await h.settle();
    expect(readFileSync(join(dir, "notes"), "utf8")).toBe("PRECIOUS\n");
    expect(Notice.messages).toHaveLength(1);
    expect(Notice.messages[0]).toContain("notes exists and is not a folder");
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not list a big IGNORED folder beside the deleted file", async () => {
    // Unstaged deletions are common in a vault, so the probe runs on most
    // refreshes. Naming the parent folder as a pathspec made `ls-files
    // --others` (no `--exclude-standard`) list every ignored file under
    // it; a real directory cannot be in the way, so it is not named.
    const dir = unstagedDeletionRepo("vault/notes/a.md");
    writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
    mkdirSync(join(dir, "vault/node_modules"), { recursive: true });
    for (let i = 0; i < 200; i++) {
      writeFileSync(join(dir, `vault/node_modules/f${i}.js`), "x\n");
    }
    const isDir = (p: string): boolean => {
      try {
        return lstatSync(join(dir, p)).isDirectory();
      } catch {
        return false;
      }
    };
    const specs = probePathspecs("vault/notes/a.md", isDir);
    expect(specs).toEqual(["vault/notes/a.md"]);
    const res = await new GitRunner(dir).run(worktreeCollisionProbeArgs(specs));
    expect(res.ok && res.stdout).toBe("");
    // And the row stays resettable.
    const row: FileChange = { ...ROW, path: "vault/notes/a.md" };
    const found = await viewOn(dir).probe();
    expect(rowMenuItems(row, parsedStatus(dir), found)).toEqual(
      rowMenuItems(row)
    );
    rmSync(dir, { recursive: true, force: true });
  });

  it("THE MUST-NOT-BREAK CASE: an ordinary unstaged deletion restores", async () => {
    // `notes/` is still an ordinary folder (a sibling keeps it), which is
    // exactly what the restore wants.
    const dir = unstagedDeletionRepo("notes/a.md");
    writeFileSync(join(dir, "notes/other.md"), "UNRELATED\n");
    const h = viewOn(dir);
    Notice.clear();
    expect(await h.probe()).toEqual(new Set());
    h.reset(ROW);
    await h.settle();
    expect(readFileSync(join(dir, "notes/a.md"), "utf8")).toBe("COMMITTED\n");
    expect(porcelain(dir)).toBe("?? notes/other.md\n");
    expect(Notice.messages).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
});

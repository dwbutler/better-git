/**
 * The view's half of the background sync: `autoSync()` (the queued step
 * after a fetch) and `runPush("scheduled" | "after-commit")`. The decision
 * itself — `autoSyncAction()` — is covered in sync.test.ts; what is under
 * test here is the bookkeeping around it: the merge and its Notices, the
 * diverged Notice once per spell, the scheduled push's retry key, and the failure dedupe and when
 * it resets.
 *
 * Technique follows tests/row-actions.test.ts: `Object.create(
 * GitView.prototype)` with only what these methods read stubbed. The
 * write queue is the real `SerialQueue`.
 */
import { Notice } from "obsidian";
import { beforeEach, describe, expect, it } from "vitest";
import type { GitResult } from "../src/runner";
import { DEFAULT_SETTINGS } from "../src/settings";
import { GitView } from "../src/view";
import { SerialQueue } from "../src/watcher";
import { AUTO_PUSH_RETRY_MS } from "../src/write";

interface Harness {
  view: GitView;
  /** Every argv handed to the git runner, in order. */
  git: string[][];
  /** Set what `git status` reports from now on. */
  setStatus(ahead: number, behind: number, untracked?: string[]): void;
  /** Set what `rev-parse HEAD @{upstream}` reports from now on. */
  setTips(tips: string): void;
  /** Set what `git push` (and its dry run) answer from now on. */
  setPush(result: GitResult): void;
  /** Set what `git merge-tree` answers: conflicted paths, or none. */
  setConflicts(paths: string[]): void;
  autoSync(): Promise<boolean>;
  /** Make the HEAD/upstream pair read differently from now on. */
  moveTips(): void;
  /** Run a push of `mode` to completion. */
  push(mode: "scheduled" | "after-commit"): Promise<void>;
}

function statusText(ahead: number, behind: number, untracked: string[] = []): string {
  return [
    "# branch.oid 1111111111111111111111111111111111111111",
    "# branch.head master",
    "# branch.upstream origin/master",
    `# branch.ab +${ahead} -${behind}`,
    ...untracked.map((p) => `? ${p}`),
    ""
  ].join("\0");
}

function makeView(
  settings: Partial<typeof DEFAULT_SETTINGS> = { autoPull: true, autoPush: true }
): Harness {
  let status = statusText(0, 0);
  let tips = "aaa\nbbb";
  let push: GitResult = { ok: true, stdout: "" };
  let conflicts: string[] = [];
  const MERGE = "2".repeat(40);
  const git: string[][] = [];

  const view = Object.create(GitView.prototype) as GitView;
  const bag = view as unknown as Record<string, unknown>;
  bag.plugin = {
    settings: { ...DEFAULT_SETTINGS, ...settings }
  };
  bag.configGeneration = 0;
  bag.closed = false;
  bag.busyAction = null;
  bag.pushBtnEl = null;
  bag.status = null;
  bag.lastAutoPullFailure = null;
  bag.lastAutoPushFailure = null;
  bag.lastScheduledPush = null;
  bag.lastRefusedMerge = null;
  bag.divergedNoticeFor = null;
  bag.writes = new SerialQueue();
  bag.scheduler = { trigger: () => {} };
  const runner = {
    run: async (args: string[], codes: number[] = [0]): Promise<GitResult> => {
      git.push(args);
      if (args[0] === "status") return { ok: true, stdout: status };
      if (args[0] === "rev-parse" && args.includes("--verify")) {
        return { ok: true, stdout: tips.split("\n")[0] };
      }
      if (args[0] === "rev-parse") return { ok: true, stdout: tips };
      if (args[0] === "symbolic-ref") return { ok: true, stdout: "refs/heads/master\n" };
      if (args[0] === "merge-tree") {
        // A conflict is exit 1, as in git.
        if (conflicts.length > 0 && !codes.includes(1)) {
          return { ok: false, kind: "failed", message: "", exitCode: 1 } as GitResult;
        }
        return { ok: true, stdout: ["1".repeat(40), ...conflicts, ""].join("\0") };
      }
      if (args[0] === "commit-tree") return { ok: true, stdout: `${MERGE}\n` };
      if (args.includes("--ff-only")) {
        // The fast-forward lands: HEAD is now the merge commit, and the
        // branch is only ahead.
        tips = `${MERGE}\nbbb`;
        status = statusText(7, 0);
        return { ok: true, stdout: "" };
      }
      if (args[0] === "push") {
        // The dry run must succeed (and create nothing) for the real push
        // to be reached; a failing push answer applies to both.
        return push;
      }
      return { ok: true, stdout: "" };
    }
  };
  bag.runner = runner;

  const priv = view as unknown as {
    autoSync(r: typeof runner): Promise<boolean>;
    runPush(mode: string): void;
    writes: SerialQueue;
  };
  return {
    view,
    git,
    setStatus: (a, b, u) => {
      status = statusText(a, b, u);
    },
    setTips: (t) => {
      tips = t;
    },
    setPush: (r) => {
      push = r;
    },
    setConflicts: (p) => {
      conflicts = p;
    },
    moveTips: () => {
      tips = `ddd\n${tips.split("\n")[1]}`;
    },
    autoSync: () => priv.autoSync(runner),
    push: async (mode) => {
      priv.runPush(mode);
      // runPush queues its work; one more no-op behind it settles it.
      await priv.writes.run(async () => {});
    }
  };
}

beforeEach(() => {
  Notice.clear();
});

describe("autoSync: the scheduled push", () => {
  it("asks for a push when the branch is only ahead", async () => {
    const h = makeView();
    h.setStatus(3, 0);
    expect(await h.autoSync()).toBe(true);
  });

  it("does not retry the same commits against the same upstream right away", async () => {
    const h = makeView();
    h.setStatus(3, 0);
    expect(await h.autoSync()).toBe(true);
    expect(await h.autoSync()).toBe(false);
  });

  it("retries at once when HEAD or the upstream moves", async () => {
    const h = makeView();
    h.setStatus(3, 0);
    expect(await h.autoSync()).toBe(true);
    h.setTips("ccc\nbbb");
    expect(await h.autoSync()).toBe(true);
  });

  it("retries the same commits after the retry interval", async () => {
    const h = makeView();
    h.setStatus(3, 0);
    expect(await h.autoSync()).toBe(true);
    const bag = h.view as unknown as { lastScheduledPush: { at: number } };
    bag.lastScheduledPush.at -= AUTO_PUSH_RETRY_MS;
    expect(await h.autoSync()).toBe(true);
  });

  it("forgets the attempt once there is nothing to push", async () => {
    const h = makeView();
    h.setStatus(3, 0);
    expect(await h.autoSync()).toBe(true);
    h.setStatus(0, 0);
    expect(await h.autoSync()).toBe(false);
    h.setStatus(3, 0);
    expect(await h.autoSync()).toBe(true);
  });
});

describe("autoSync: a diverged branch, auto-pull on", () => {
  it("merges, says so, and pushes in the same cycle", async () => {
    const h = makeView();
    h.setStatus(6, 1);
    expect(await h.autoSync()).toBe(true);
    expect(Notice.messages).toContain("Merged origin/master automatically");
    expect(h.git.some((a) => a[0] === "commit-tree")).toBe(true);
  });

  it("merges but leaves the push to auto-push", async () => {
    const h = makeView({ autoPull: true, autoPush: false });
    h.setStatus(6, 1);
    expect(await h.autoSync()).toBe(false);
    expect(Notice.messages).toContain("Merged origin/master automatically");
  });

  it("a conflict: says so once, however many fetches it lasts, and writes no commit", async () => {
    const h = makeView();
    h.setStatus(6, 1);
    h.setConflicts(["b.md"]);
    expect(await h.autoSync()).toBe(false);
    expect(await h.autoSync()).toBe(false);
    expect(await h.autoSync()).toBe(false);
    const said = Notice.messages.filter((m) => m.startsWith("Auto-pull paused"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("b.md");
    expect(h.git.some((a) => a[0] === "commit-tree")).toBe(false);
  });
});

describe("autoSync: a merge that did not go through is not repeated as is", () => {
  it("the same HEAD, upstream and uncommitted paths: not retried; any change: retried", async () => {
    const h = makeView();
    h.setStatus(6, 1);
    h.setConflicts(["b.md"]);
    await h.autoSync();
    await h.autoSync();
    expect(h.git.filter((a) => a[0] === "merge-tree").length).toBe(2); // once, plus the naming re-run
    h.moveTips();
    await h.autoSync();
    expect(h.git.filter((a) => a[0] === "merge-tree").length).toBe(4);
  });

  it("a conflict is not retried just because other notes were edited", async () => {
    const h = makeView();
    h.setStatus(6, 1);
    h.setConflicts(["b.md"]);
    await h.autoSync();
    h.setStatus(6, 1, ["today.md"]);
    await h.autoSync();
    expect(h.git.filter((a) => a[0] === "merge-tree").length).toBe(2);
  });

  it("is forgotten once the branch is no longer diverged", async () => {
    const h = makeView();
    h.setStatus(6, 1);
    h.setConflicts(["b.md"]);
    await h.autoSync();
    h.setStatus(0, 0);
    await h.autoSync();
    h.setStatus(6, 1);
    await h.autoSync();
    expect(h.git.filter((a) => a[0] === "merge-tree").length).toBe(4);
  });
});

describe("autoSync: a diverged branch, only auto-push on", () => {
  it("says so once per diverged spell, and pushes nothing", async () => {
    const h = makeView({ autoPush: true });
    h.setStatus(6, 1);
    expect(await h.autoSync()).toBe(false);
    expect(await h.autoSync()).toBe(false);
    h.setStatus(7, 1);
    expect(await h.autoSync()).toBe(false);
    const paused = Notice.messages.filter((m) => m.startsWith("Auto-push paused"));
    expect(paused).toHaveLength(1);
    expect(paused[0]).toContain("origin/master");
    expect(paused[0]).toContain("6 to push");
    expect(h.git.some((a) => a[0] === "push" || a[0] === "merge")).toBe(false);
  });

  it("speaks again after the divergence was resolved and came back", async () => {
    const h = makeView({ autoPush: true });
    h.setStatus(6, 1);
    await h.autoSync();
    h.setStatus(0, 0);
    await h.autoSync();
    h.setStatus(1, 1);
    await h.autoSync();
    expect(
      Notice.messages.filter((m) => m.startsWith("Auto-push paused"))
    ).toHaveLength(2);
  });
});

describe("runPush: failure Notices", () => {
  const rejected: GitResult = {
    ok: false,
    kind: "failed",
    message: "rejected"
  } as GitResult;

  it("a scheduled push says the same failure once", async () => {
    const h = makeView();
    h.setPush(rejected);
    await h.push("scheduled");
    await h.push("scheduled");
    const said = Notice.messages.filter((m) => m.startsWith("Auto-push:"));
    expect(said).toHaveLength(1);
    // And no sticky progress Notice for a push nobody is waiting on.
    expect(Notice.messages.some((m) => m.startsWith("Pushing"))).toBe(false);
  });

  it("the same failure is news again once a sync found nothing to push", async () => {
    const h = makeView();
    h.setPush(rejected);
    await h.push("scheduled");
    h.setStatus(0, 0);
    await h.autoSync();
    await h.push("scheduled");
    expect(Notice.messages.filter((m) => m.startsWith("Auto-push:"))).toHaveLength(2);
  });

  it("the push after a commit in the pane always says how it failed", async () => {
    const h = makeView();
    h.setPush(rejected);
    await h.push("after-commit");
    await h.push("after-commit");
    expect(Notice.messages.filter((m) => m.startsWith("Auto-push:"))).toHaveLength(2);
  });

  it("a scheduled push that went through says Auto-pushed", async () => {
    const h = makeView();
    await h.push("scheduled");
    expect(Notice.messages).toContain("Auto-pushed");
    // It ran the dry run, then the push.
    expect(h.git.filter((a) => a[0] === "push").map((a) => a.join(" "))).toEqual([
      "push --dry-run --porcelain",
      "push"
    ]);
  });
});

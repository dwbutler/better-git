/**
 * Live-reload plumbing. Two halves:
 *
 * - RefreshScheduler: a pure debounce + serializer. Every change signal
 *   (fs.watch on .git, vault events, window focus) calls trigger(); at most
 *   one refresh runs at a time, and signals arriving mid-refresh coalesce
 *   into exactly one follow-up run — never a pile-up of concurrent
 *   `git status` processes.
 *
 * - watchGitDir: an fs.watch on the repo's `.git` directory. Non-recursive
 *   on purpose: `index`, `HEAD`, and `MERGE_HEAD` all live at the top
 *   level, which covers stage/commit/merge/branch-switch — the channel
 *   that sees the AGENT's actions (working-tree edits are the vault
 *   events' job, and window focus backstops anything both miss).
 */

export const REFRESH_DEBOUNCE_MS = 300;

export class RefreshScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private queued = false;
  private detached = false;

  constructor(
    private refresh: () => Promise<void>,
    private debounceMs = REFRESH_DEBOUNCE_MS
  ) {}

  trigger(): void {
    if (this.detached) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.fire();
    }, this.debounceMs);
  }

  /**
   * Refresh without the debounce delay but WITH the same running/queued
   * gate — for view open and reconfigure, where waiting is pointless but
   * a refresh racing a scheduled one must still be impossible (review R1:
   * direct refresh() calls bypassed the serialization promise).
   */
  triggerNow(): void {
    if (this.detached) return;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    void this.fire();
  }

  detach(): void {
    this.detached = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.queued = false;
  }

  private async fire(): Promise<void> {
    if (this.detached) return;
    if (this.running) {
      this.queued = true;
      return;
    }
    this.running = true;
    try {
      await this.refresh();
    } finally {
      this.running = false;
    }
    if (this.queued && !this.detached) {
      this.queued = false;
      void this.fire();
    }
  }
}

/**
 * One queued git write at a time, in click order. The test plan promises a
 * second stage/unstage requested mid-write QUEUES rather than spawning
 * concurrently; a bare busy-flag would silently drop it instead (review
 * R1). Errors in one operation never break the chain.
 */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private depth = 0;

  get busy(): boolean {
    return this.depth > 0;
  }

  run<T>(op: () => Promise<T>): Promise<T> {
    this.depth++;
    const result = this.tail.then(op).finally(() => {
      this.depth--;
    });
    this.tail = result.catch(() => undefined);
    return result;
  }
}

/**
 * Watch the repository's git directory for change events; returns a
 * disposer. The caller passes the RESOLVED absolute git dir (rev-parse
 * --absolute-git-dir), not `<root>/.git`: in linked worktrees and
 * submodules `.git` is a pointer file that never changes, while index/
 * HEAD live under the main repo's `.git/worktrees/<name>/`. Failures
 * (permissions, dir vanished, platform quirks) are swallowed — the focus
 * and vault channels still drive refreshes, just less promptly.
 */
export function watchGitDir(
  gitDir: string,
  onChange: () => void
): () => void {
  try {
    const fs = require("node:fs") as typeof import("node:fs");
    const watcher = fs.watch(gitDir, () => onChange());
    watcher.on("error", () => {
      /* degrade to the other refresh channels */
    });
    return () => watcher.close();
  } catch {
    return () => {};
  }
}

import type { App } from "obsidian";

/**
 * The narrow surface the git view needs from its host plugin. The
 * composition root (`main.ts`) implements it; tests can supply a stub.
 */
export interface GitHost {
  readonly app: App;
  /**
   * Take the pending commit-message prefill, clearing it
   * (CR-2026-08-03-session-review-autocommit). The commit bar consumes
   * it when it renders; `applyPrefill` (review.ts) decides whether the
   * message actually lands in the box. Null when nothing is pending.
   */
  consumePendingCommitMessage(): string | null;
}

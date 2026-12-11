import type { App } from "obsidian";
import type { BetterGitSettings } from "./settings";

/**
 * The narrow surface the git view needs from its host plugin. The
 * composition root (`main.ts`) implements it; tests can supply a stub.
 */
export interface GitHost {
  readonly app: App;
  /** The current settings. Read at the moment of use, never cached. */
  readonly settings: BetterGitSettings;
  /**
   * Take the pending commit-message prefill, clearing it. The commit bar
   * consumes it when it renders; `applyPrefill` (review.ts) decides
   * whether the message actually lands in the box. Null when nothing is
   * pending.
   */
  consumePendingCommitMessage(): string | null;
}

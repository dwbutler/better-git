/**
 * Commit-message prefill glue (CR-2026-08-03-session-review-autocommit):
 * the pending message on the plugin instance, its immediate application
 * into an already-rendered commit bar, and the consume-clears contract.
 * Instances are built via Object.create — no Obsidian lifecycle — with
 * every landing point stubbed so assertions, not TypeErrors, decide.
 */
import { describe, expect, it } from "vitest";
import DivergentGitPlugin from "../src/main";
import { GIT_VIEW_TYPE, GitView } from "../src/view";

interface FakeInput {
  value: string;
}
interface FakeButton {
  disabled: boolean;
}

function makeView(
  plugin: DivergentGitPlugin,
  opts: { draft?: string; barRendered?: boolean } = {}
): { view: GitView; input: FakeInput; button: FakeButton } {
  const view = Object.create(GitView.prototype) as GitView;
  const input: FakeInput = { value: opts.draft ?? "" };
  const button: FakeButton = { disabled: true };
  const bag = view as unknown as Record<string, unknown>;
  bag.plugin = plugin;
  bag.commitDraft = opts.draft ?? "";
  bag.commitInputEl = opts.barRendered === false ? null : input;
  bag.commitBtnEl = opts.barRendered === false ? null : button;
  bag.status = { staged: [{}] };
  bag.busyAction = null;
  return { view, input, button };
}

function makePlugin(leaves: { view: GitView }[] = []): DivergentGitPlugin {
  const plugin = Object.create(
    DivergentGitPlugin.prototype
  ) as DivergentGitPlugin;
  (plugin as unknown as Record<string, unknown>).app = {
    workspace: {
      getLeavesOfType: (type: string) =>
        type === GIT_VIEW_TYPE ? leaves : []
    }
  };
  return plugin;
}

describe("pending commit-message prefill", () => {
  it("stores until consumed; consuming clears (no stale reapply)", () => {
    const plugin = makePlugin();
    plugin.setPendingCommitMessage("feat: staged work");
    expect(plugin.consumePendingCommitMessage()).toBe("feat: staged work");
    // Cleared on consume: a later render gets nothing.
    expect(plugin.consumePendingCommitMessage()).toBeNull();
  });

  it("applies immediately into an already-rendered empty commit bar", () => {
    const plugin = makePlugin();
    const { input, button, view } = makeView(plugin);
    (plugin as unknown as Record<string, unknown>).app = {
      workspace: {
        getLeavesOfType: (type: string) =>
          type === GIT_VIEW_TYPE ? [{ view }] : []
      }
    };
    plugin.setPendingCommitMessage("feat: staged work");
    expect(input.value).toBe("feat: staged work");
    // Non-empty draft + staged file → commit becomes clickable.
    expect(button.disabled).toBe(false);
    // Consumed by the immediate apply: nothing pending for later.
    expect(plugin.consumePendingCommitMessage()).toBeNull();
  });

  it("never clobbers a user-typed message; the stale prefill is discarded", () => {
    const plugin = makePlugin();
    const { input, view } = makeView(plugin, { draft: "my own words" });
    (plugin as unknown as Record<string, unknown>).app = {
      workspace: {
        getLeavesOfType: (type: string) =>
          type === GIT_VIEW_TYPE ? [{ view }] : []
      }
    };
    plugin.setPendingCommitMessage("feat: staged work");
    expect(input.value).toBe("my own words");
    // Discarded rather than left to pop into the box at a later render.
    expect(plugin.consumePendingCommitMessage()).toBeNull();
  });

  it("with no commit bar rendered the message stays pending for the next render", () => {
    const plugin = makePlugin();
    const { view } = makeView(plugin, { barRendered: false });
    (plugin as unknown as Record<string, unknown>).app = {
      workspace: {
        getLeavesOfType: (type: string) =>
          type === GIT_VIEW_TYPE ? [{ view }] : []
      }
    };
    plugin.setPendingCommitMessage("feat: staged work");
    // Not consumed: renderCommitBar picks it up when the bar exists.
    expect(plugin.consumePendingCommitMessage()).toBe("feat: staged work");
  });
});

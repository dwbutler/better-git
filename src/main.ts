/**
 * Composition root for the **Git** plugin (id: divergent-git), the suite's
 * fourth plugin (CR-2026-07-22-divergent-git-plugin) — a live
 * Sourcetree-style change pane over the vault's git repository. Desktop
 * only (`isDesktopOnly: true`): it spawns the system git binary.
 *
 * This file is the ONLY git module that touches the Obsidian Plugin
 * lifecycle; everything under src/divergent-git/ imports nothing outside
 * this directory (the extractability boundary, enforced by
 * tests/boundary/imports.test.ts).
 */
import { FileSystemAdapter, Plugin, WorkspaceLeaf } from "obsidian";
import {
  numstatHeadArgs,
  repoInfoArgs,
  stagePathsArgs,
  untrackedListArgs,
  untrackedNumstatArgs,
  verifyHeadArgs
} from "./commands";
import type { GitHost } from "./host";
import type { MappedPath } from "./review";
import {
  mapToRepo,
  parseNumstatZ,
  parseZList,
  unmappedPaths
} from "./review";
import { GitRunner } from "./runner";
import { GIT_VIEW_TYPE, GitView } from "./view";

export default class DivergentGitPlugin extends Plugin implements GitHost {
  async onload(): Promise<void> {
    this.registerView(
      GIT_VIEW_TYPE,
      (leaf: WorkspaceLeaf) => new GitView(leaf, this)
    );

    this.addRibbonIcon("git-branch", "Open Git", () => {
      void this.activateGit();
    });

    this.addCommand({
      id: "open-git",
      name: "Open Git",
      callback: () => void this.activateGit()
    });

  }

  // No settings tab: the plugin's one setting, `repoPath`, was removed by
  // CR-2026-09-14-git-ops-outside-vault (nobody had used it, and
  // `git rev-parse --show-toplevel` already did the work it claimed to).
  // A persisted `data.json` from an older install is simply never read,
  // which is the specified migration — ignored, not honoured.

  private async activateGit(): Promise<void> {
    const workspace = this.app.workspace;
    let leaf = workspace.getLeavesOfType(GIT_VIEW_TYPE)[0];

    if (!leaf) {
      leaf = workspace.getLeaf("tab");
      await leaf.setViewState({ type: GIT_VIEW_TYPE, active: true });
    }

    await workspace.revealLeaf(leaf);
  }

  // ── Review seam (CR-2026-08-03-session-review-autocommit) ──
  //
  // PUBLIC RUNTIME API for the chat plugin
  // (ADR-2026-07-18-suite-plugin-interop): resolved by presence-check on
  // this plugin instance, never by import. Keep names and shapes stable,
  // or version them deliberately. Paths cross the seam VAULT-relative in
  // both directions; the repo mapping stays this plugin's business.

  /**
   * Commit-message prefill handed off by the chat plugin's Review flow.
   * Stored until the commit bar next renders (it only exists with ≥1
   * staged file); applied immediately when a bar is already on screen.
   */
  private pendingCommitMessage: string | null = null;

  setPendingCommitMessage(message: string): void {
    this.pendingCommitMessage = message;
    for (const leaf of this.app.workspace.getLeavesOfType(GIT_VIEW_TYPE)) {
      if (leaf.view instanceof GitView) leaf.view.applyPendingPrefill();
    }
  }

  consumePendingCommitMessage(): string | null {
    // `?? null` tolerates a partially-built instance (tests build via
    // Object.create, skipping field initializers).
    const pending = this.pendingCommitMessage ?? null;
    this.pendingCommitMessage = null;
    return pending;
  }

  /**
   * `+N −M` (and the still-dirty subset) for a set of vault-relative
   * paths: `git diff HEAD --numstat` over the tracked ones, a
   * `--no-index` numstat against the null device per untracked one.
   * Null when there is no repo to ask (chat hides the button). Paths
   * outside the repo are dropped; `dirty` comes back vault-relative.
   */
  async reviewNumstat(
    paths: string[]
  ): Promise<{ additions: number; deletions: number; dirty: string[] } | null> {
    const ctx = await this.reviewContext();
    if (ctx === null) return null;
    const mapped = mapToRepo(ctx.base, ctx.root, paths);
    if (mapped.length === 0) {
      return { additions: 0, deletions: 0, dirty: [] };
    }
    const repoPaths = mapped.map((m) => m.repoPath);
    const vaultPathOf = new Map(mapped.map((m) => [m.repoPath, m.vaultPath]));

    // `ls-files --others --exclude-standard` is the ONE authority on
    // "untracked and not ignored". It governs BOTH branches below: an
    // IGNORED path must never reach `dirty`, because the flow's dirt
    // filter would then hand it to `git add`, which exits 1 on ignored
    // paths — and the prune that would clear it needs a commit the
    // refused pane can never produce (doc-gate blocker: the unborn-HEAD
    // branch used to bypass this set entirely).
    const untrackedRes = await ctx.runner.run(untrackedListArgs(repoPaths));
    if (!untrackedRes.ok) return null;
    const untracked = new Set(parseZList(untrackedRes.stdout));

    let additions = 0;
    let deletions = 0;
    const dirty: string[] = [];
    const record = (repoPath: string, add: number, del: number): void => {
      additions += add;
      deletions += del;
      const vaultPath = vaultPathOf.get(repoPath);
      if (vaultPath !== undefined) dirty.push(vaultPath);
    };

    // Unborn HEAD (no commits yet): `diff HEAD` cannot run — there is
    // nothing to diff against — so the tracked branch is skipped and
    // the --no-index synthesis carries the whole answer. It does NOT
    // widen what counts as dirt: `untracked` still decides, so an
    // ignored path is clean in a fresh repo exactly as it is in a
    // committed one.
    const head = await ctx.runner.run(verifyHeadArgs());
    const headBorn = head.ok;
    if (headBorn) {
      const tracked = repoPaths.filter((p) => !untracked.has(p));
      if (tracked.length > 0) {
        const res = await ctx.runner.run(numstatHeadArgs(tracked));
        if (!res.ok) return null;
        for (const row of parseNumstatZ(res.stdout)) {
          record(row.path, row.additions, row.deletions);
        }
      }
    }
    const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
    const synthesized = repoPaths.filter((p) => untracked.has(p));
    for (const repoPath of synthesized) {
      // Exit 1 is --no-index's "inputs differ" answer; a hard failure
      // (path gone) simply contributes nothing.
      const res = await ctx.runner.run(
        untrackedNumstatArgs(repoPath, nullDevice),
        [0, 1]
      );
      if (!res.ok) continue;
      for (const row of parseNumstatZ(res.stdout)) {
        record(repoPath, row.additions, row.deletions);
      }
    }
    return { additions, deletions, dirty };
  }

  /**
   * Stage a set of vault-relative paths (`git add` through the hardened
   * runner) — the Review flow's deterministic session-note/attachment
   * sweep. Never commits, never pushes; that stays the user's act in
   * the pane (phase 1 scope).
   */
  async stagePaths(
    paths: string[]
  ): Promise<{ ok: boolean; message: string | null }> {
    const ctx = await this.reviewContext();
    if (ctx === null) {
      // Not "configured": CR-2026-09-14-git-ops-outside-vault removed the
      // only repository setting, so an operator sent looking for one would
      // find nothing. The repo is wherever the vault sits, or nowhere.
      return {
        ok: false,
        message: "This vault is not inside a git repository."
      };
    }
    const mapped: MappedPath[] = mapToRepo(ctx.base, ctx.root, paths);
    // A dropped path is a FAILURE here, not a shrug
    // (CR-2026-09-14-git-ops-outside-vault). `mapToRepo` silently keeps
    // only its successes, so the old `mapped.length === 0 => {ok: true}`
    // reported a staging that staged nothing, and the partial case
    // reported a complete one after staging a subset. Both leave the
    // caller's footprint incomplete while it believes otherwise — and
    // both callers (chat's Review flow and the `review` tool) already
    // abort correctly on `{ok: false}`, so the honest answer is the
    // useful one.
    const unmapped = unmappedPaths(paths, mapped);
    if (unmapped.length > 0) {
      return {
        ok: false,
        message: `${unmapped.length === paths.length ? "No path" : "Not every path"} could be placed in the repository at ${ctx.root}: ${unmapped.join(", ")}. Nothing was staged.`
      };
    }
    if (mapped.length === 0) return { ok: true, message: null };
    const res = await ctx.runner.run(
      stagePathsArgs(mapped.map((m) => m.repoPath))
    );
    return res.ok
      ? { ok: true, message: null }
      : { ok: false, message: res.message };
  }

  /** Resolve the repo exactly as the view does — probe the vault folder
   *  and take whatever root `git rev-parse --show-toplevel` reports, so a
   *  vault nested inside a larger repo still finds it — or null when
   *  nothing answers. */
  private async reviewContext(): Promise<{
    runner: GitRunner;
    root: string;
    base: string;
  } | null> {
    const adapter = this.app.vault.adapter;
    const base =
      adapter instanceof FileSystemAdapter ? adapter.getBasePath() : null;
    if (base === null) return null;
    const probe = new GitRunner(base);
    const res = await probe.run(repoInfoArgs());
    if (!res.ok) return null;
    const [root] = res.stdout.trim().split("\n");
    if (!root) return null;
    return { runner: new GitRunner(root), root, base };
  }
}

/**
 * Composition root for **Better Git** (id: better-git) — a live change
 * pane over the vault's git repository. Desktop only
 * (`isDesktopOnly: true`): it spawns the system git binary.
 *
 * This file is the ONLY module that touches the Obsidian Plugin lifecycle.
 */
import {
  App,
  FileSystemAdapter,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  type SettingDefinitionItem,
  WorkspaceLeaf,
  requireApiVersion
} from "obsidian";
import process from "node:process";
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
import type { BetterGitSettings } from "./settings";
import { DEFAULT_SETTINGS, parseSettings } from "./settings";
import { GIT_VIEW_TYPE, GitView } from "./view";

export default class BetterGitPlugin extends Plugin implements GitHost {
  /**
   * The three remote switches (settings.ts). The view reads this at the
   * moment of use, so a toggle takes effect without a reload.
   */
  settings: BetterGitSettings = { ...DEFAULT_SETTINGS };

  async onload(): Promise<void> {
    this.settings = parseSettings(await this.loadData());
    this.addSettingTab(new BetterGitSettingTab(this.app, this));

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

  // The repository is NOT a setting: `repoPath` was removed (nobody had
  // used it, and `git rev-parse --show-toplevel` already did the work it
  // claimed to). `parseSettings` ignores that key in a `data.json` an
  // older install left behind, and the first save drops it.

  /** Change one switch and persist. `data.json` is first written here —
   *  an install that never touches the settings tab never has one.
   *  Not part of the public API contract below, and neither is
   *  `settings`: both may change without a major version. */
  async updateSettings(patch: Partial<BetterGitSettings>): Promise<void> {
    this.settings = { ...this.settings, ...patch };
    try {
      await this.saveData(this.settings);
    } catch {
      // The switch is on for this session either way; say that it will
      // not survive a restart rather than failing silently.
      new Notice("Better Git could not save its settings.");
    }
  }

  private async activateGit(): Promise<void> {
    const workspace = this.app.workspace;
    let leaf = workspace.getLeavesOfType(GIT_VIEW_TYPE)[0];

    if (!leaf) {
      leaf = workspace.getLeaf("tab");
      await leaf.setViewState({ type: GIT_VIEW_TYPE, active: true });
    }

    await workspace.revealLeaf(leaf);
  }

  // ── Public runtime API ──
  //
  // For other plugins and scripts (e.g. `obsidian eval`): resolved by
  // presence-check on this plugin instance, never by import. Keep names
  // and shapes stable, or version them deliberately. Paths cross the seam VAULT-relative in
  // both directions; the repo mapping stays this plugin's business.

  /**
   * Commit-message prefill handed off by an external caller.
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
   * Null when there is no repo to ask. Paths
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
    // refused pane can never produce (the unborn-HEAD branch used to
    // bypass this set entirely).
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
   * the pane.
   */
  async stagePaths(
    paths: string[]
  ): Promise<{ ok: boolean; message: string | null }> {
    const ctx = await this.reviewContext();
    if (ctx === null) {
      // Not "configured": the only repository setting has been removed,
      // so an operator sent looking for one would find nothing. The repo
      // is wherever the vault sits, or nowhere.
      return {
        ok: false,
        message: "This vault is not inside a git repository."
      };
    }
    const mapped: MappedPath[] = mapToRepo(ctx.base, ctx.root, paths);
    // A dropped path is a FAILURE here, not a shrug. `mapToRepo` silently
    // keeps only its successes, so the old
    // `mapped.length === 0 => {ok: true}` reported a staging that staged
    // nothing, and the partial case reported a complete one after staging
    // a subset. Both leave the
    // caller's footprint incomplete while it believes otherwise, so the
    // honest answer is the useful one.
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

/**
 * The settings tab's three rows, as text, shared by both ways of drawing
 * it below so the declarative and the imperative tab can never disagree.
 */
const SETTING_ROWS: ReadonlyArray<{
  key: keyof BetterGitSettings;
  name: string;
  desc: string;
}> = [
  {
    key: "backgroundFetch",
    name: "Fetch in the background",
    desc: "While the Git pane is open, run git fetch when it opens, when the window regains focus, and every five minutes, so the count of commits to pull stays current. Fetching changes none of your files. With automatic pull or push on, this keeps running while Obsidian is in the background, so credentials that ask for a touch or a sign-in will ask then too."
  },
  {
    key: "autoPull",
    name: "Pull automatically",
    desc: "After a background fetch, fast-forward this branch when it is only behind its upstream, and merge the upstream in when both have new commits — only when git finds no conflict and none of the incoming changes touch a file with uncommitted changes. Your uncommitted work is never touched, and it never rebases. When it cannot pull, a Notice says so once. Needs background fetch."
  },
  {
    key: "autoPush",
    name: "Push automatically",
    desc: "After each background fetch, push this branch when it has commits its upstream lacks and is not behind it — commits made anywhere: in the Git pane, a terminal, or another tool. Also pushes right after each commit you make in the pane. Never force-pushes, and never pushes a branch the remote no longer has. The scheduled push needs background fetch."
  }
];

function isSettingKey(key: string): key is keyof BetterGitSettings {
  return SETTING_ROWS.some((row) => row.key === key);
}

/**
 * Exported for tests only; not part of the public API contract.
 *
 * Two renderings of the same three toggles. Obsidian 1.13 and later draw
 * the tab from `getSettingDefinitions()`, which also puts the rows in
 * Obsidian's settings search, and never call `display()`. Older versions
 * (the manifest allows 1.12.7) know nothing of definitions and call
 * `display()`. Either way every change goes through
 * `updateSettings()`, which is what saves `data.json`.
 */
export class BetterGitSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private host: BetterGitPlugin
  ) {
    super(app, host);
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return SETTING_ROWS.map((row) => ({
      name: row.name,
      desc: row.desc,
      control: {
        type: "toggle" as const,
        key: row.key,
        defaultValue: DEFAULT_SETTINGS[row.key],
        // Auto-pull acts only after a background fetch.
        disabled:
          row.key === "autoPull"
            ? () => !this.host.settings.backgroundFetch
            : undefined
      }
    }));
  }

  getControlValue(key: string): unknown {
    return isSettingKey(key) ? this.host.settings[key] : undefined;
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    if (!isSettingKey(key) || typeof value !== "boolean") return;
    await this.host.updateSettings({ [key]: value });
    // Auto-pull's row is disabled while background fetch is off. Only
    // Obsidian 1.13+ calls this method, but refreshDomState() is 1.13 API
    // and the manifest allows 1.12.7, so the directory's scanner requires
    // the explicit version guard.
    if (key === "backgroundFetch" && requireApiVersion("1.13.0")) {
      this.refreshDomState();
    }
  }

  /** Obsidian before 1.13 only; see the class comment. */
  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const { settings } = this.host;
    for (const row of SETTING_ROWS) {
      new Setting(containerEl)
        .setName(row.name)
        .setDesc(row.desc)
        .addToggle((toggle) =>
          toggle
            .setValue(settings[row.key])
            .setDisabled(row.key === "autoPull" && !settings.backgroundFetch)
            .onChange(async (value) => {
              await this.host.updateSettings({ [row.key]: value });
              // Auto-pull's row depends on background fetch.
              if (row.key === "backgroundFetch") this.display();
            })
        );
    }
  }
}

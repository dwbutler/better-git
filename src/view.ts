import {
  FileSystemAdapter,
  ItemView,
  Menu,
  Notice,
  type TAbstractFile,
  TFile,
  WorkspaceLeaf,
  setIcon
} from "obsidian";
import {
  commitArgs,
  fetchArgs,
  pushArgs,
  pushDryRunArgs,
  repoInfoArgs,
  resetArgs,
  restoreStagedDeletionArgs,
  showFileDiffArgs,
  showMessageArgs,
  showNameStatusArgs,
  stagedDiffArgs,
  statusArgs,
  headAndUpstreamArgs,
  unpushedArgs,
  unstagedDiffArgs,
  untrackedDiffArgs,
  worktreeCollisionProbeArgs
} from "./commands";
import { ConfirmModal } from "./confirm";
import { DiffLine, ParsedDiff, parseDiff } from "./diff";
import {
  DETAIL_WIDTH_BOUNDS,
  DetailKey,
  FolderOverrides,
  NavCursor,
  NavRow,
  NavZone,
  RowRef,
  SIDEBAR_WIDTH_BOUNDS,
  TreeNode,
  TreeRow,
  UnifiedMove,
  WidthBounds,
  applyFolderToggle,
  baseName,
  buildTree,
  clampWidth,
  configDirRepoPath,
  cursorOf,
  detailKeyAction,
  firstPaintedFile,
  folderOpenStates,
  navRowsOf,
  paintedRows,
  parseListOpen,
  parseWidth,
  previewTargets,
  rowLabel,
  rowTooltip,
  revalidateCursor,
  sameCursor,
  sameRow,
  stepUnifiedRow,
  subtreePathSets,
  vaultRelativePath
} from "./groups";
import type { GitHost } from "./host";
import {
  Commit,
  CommitFile,
  HISTORY_PAGE_SIZE,
  PageAnchor,
  absoluteTime,
  isEmptyHistoryMessage,
  logArgs,
  mergeCommits,
  nextPageAnchor,
  parseLog,
  parseLogPage,
  parseNameStatus,
  parseRevList,
  relativeTime,
  showMessage
} from "./log";
import {
  CollisionVerdict,
  FsOccupancy,
  RowMenuItem,
  chunkPathspecs,
  combineVerdicts,
  commitRowOpenable,
  confirmCopy,
  isStagedDeletion,
  occupancyVerdict,
  parseWorktreeProbe,
  probePathspecs,
  probeVerdictFor,
  probeVerdictFromSet,
  refusalNotice,
  resetCollides,
  respellFromEntries,
  restoreTouchedPaths,
  rowMenuItems,
  rowOpenable
} from "./menu";
import { applyPrefill } from "./review";
import {
  GitErrorKind,
  GitResult,
  GitRunner,
  SLOW_TIMEOUT_MS
} from "./runner";
import { ChangeArea, FileChange, GitStatus, parseStatus } from "./status";
import { RefreshScheduler, SerialQueue, watchGitDir } from "./watcher";
import { annotateWordDiff } from "./word-diff";
import {
  FETCH_FOCUS_GAP_MS,
  FETCH_INTERVAL_MS,
  canCommit,
  executeCapturedWrite,
  executeGitPathsWrite,
  executeFastForward,
  executeGitWrite,
  autoPushRefusal,
  autoSyncAction,
  autoSyncDivergedNotice,
  autoMergeNotice,
  branchesPushWouldCreate,
  executeAutoMerge,
  uncommittedPaths,
  scheduledPushDue,
  executePull,
  fetchDue,
  pullNotice,
  pullState,
  pushState,
  resetKind,
  shouldAutoPush,
  syncWhileHidden
} from "./write";

export const GIT_VIEW_TYPE = "better-git";

/**
 * The two Electron `shell` methods the pane uses on rows Obsidian does
 * not index (opening a file, and trashing one). Declared locally
 * rather than pulled from @types/electron: `electron` is an esbuild
 * external supplied by the host, not a package dependency, and this
 * subtree imports nothing outside itself.
 *
 * Note the asymmetry, which is the easy bug here — `openPath` RESOLVES
 * with a non-empty error string on failure (empty string is success),
 * while `trashItem` REJECTS. Both call sites handle their own shape.
 */
interface ElectronShell {
  openPath(path: string): Promise<string>;
  trashItem(path: string): Promise<void>;
}

const KIND_BADGES: Record<FileChange["kind"], string> = {
  modified: "M",
  added: "A",
  deleted: "D",
  renamed: "R",
  copied: "C",
  typechange: "T",
  untracked: "U",
  conflicted: "!"
};

interface Selection {
  area: ChangeArea;
  path: string;
}

/**
 * Which tree a folder row belongs to, for its open/closed key: one of
 * the working-tree zones, or the commit detail. A folder appearing in
 * two zones is two rows with independent state.
 */
type TreeScope = NavZone | "commit";

type RowAction = "stage" | "unstage" | "none";

/** One working-tree zone's tree, computed once per render. */
interface ZoneTree {
  rows: TreeRow<FileChange>[];
  /** Folder node path (deepest) → the zone-scoped path set its button
   * submits. */
  pathSets: Map<string, string[]>;
}

/** Idle commit-button label; shared by render and the busy-clear path. */
function commitIdleLabel(stagedCount: number): string {
  return stagedCount === 1
    ? "Commit 1 staged file"
    : `Commit ${stagedCount} staged files`;
}

export class GitView extends ItemView {
  private runner: GitRunner | null = null;
  /**
   * The worktree root git reported, kept so row paths (repo-relative)
   * can be mapped to vault-relative ones for open/remove. Null until
   * a repo resolves, and cleared with the runner on reconfigure.
   */
  private repoRoot: string | null = null;
  private status: GitStatus | null = null;
  /**
   * Deleted paths (staged or unstaged) with something untracked in the
   * way of their restore — the second source `resetCollides` reads.
   * Refreshed alongside `status` by `probeDeletions()`, because an IGNORED
   * recreation produces no `?` row for `status` to carry and git's
   * ignore reporting cannot be made path-addressable (see
   * `worktreeCollisionProbeArgs`).
   *
   * Empty — never null — once a refresh has completed, so "the probe ran
   * and found nothing" is distinguishable from "no probe has run".
   *
   * A path whose probe FAILED is in this set: membership means "do not
   * offer Reset", covering both "collided" and "could not tell". This
   * field shapes the menu only; it is NOT what authorises the destructive
   * command — see `refuseUnlessClear`.
   */
  private recreatedPaths: ReadonlySet<string> | null = null;
  private repoError: { kind: GitErrorKind; message: string } | null = null;
  private selected: Selection | null = null;
  private scheduler: RefreshScheduler;
  private unwatchGit: (() => void) | null = null;
  /** User-initiated git writes run one at a time, queued in click order. */
  private writes = new SerialQueue();
  /** Discards a diff render that finished after a newer request started. */
  private diffToken = 0;
  /**
   * Invalidates in-flight reconfigure() probes AND every write captured
   * against a given repo: a probe that resolves late must neither
   * install a watcher (leak) nor overwrite a newer one's runner. Its
   * original trigger is gone — a `repoPath` settings field once fired
   * reconfigure() per keystroke, that field was removed, and `onOpen()`
   * is now the sole caller, so in practice the generation only ever
   * goes 0 → 1 and the supersession branches below never fire. Kept
   * deliberately as the guard any future re-resolve trigger would need;
   * it is dormant, not load-bearing, and this comment says so rather
   * than inventing a live-view rebind no code path currently produces.
   */
  private configGeneration = 0;

  private headerEl: HTMLElement | null = null;
  /** The unified commit-list rail (still "sidebar" so the persisted
   * width key keeps its name). */
  private sidebarEl: HTMLElement | null = null;
  /** The detail rail: the selected row's content — the working-tree
   * zones or a commit's message + files. */
  private detailEl: HTMLElement | null = null;
  private diffEl: HTMLElement | null = null;
  private sidebarWidth = SIDEBAR_WIDTH_BOUNDS.default;
  private detailWidth = DETAIL_WIDTH_BOUNDS.default;
  /**
   * Whether the commit-list rail is showing: collapsed by default,
   * persisted vault-scoped alongside the rail widths — deliberately not
   * a view-local flag (as a chat pane's session list might be), because
   * the commit list is primary navigation, not a transient detour.
   */
  private listOpen = false;
  /** The selected LIST row's element, captured per render so a keyboard
   * move can scroll it into view without re-querying the DOM. */
  private selectedRowEl: HTMLElement | null = null;
  /**
   * Painted-row order for the uncommitted detail rail's keyboard walk
   * (file rows and folder rows alike), rebuilt every render from the
   * SAME painted rows renderStatusDetail paints so keyboard order and
   * painted order can never diverge. Empty while a commit's detail
   * shows — its file rows are mouse-only, as History's always were.
   */
  private navRows: NavRow[] = [];
  /**
   * The keyboard cursor over navRows: the row the user is ON, folder or
   * file. Deliberately SEPARATE from `selected`, which only ever names
   * a file and drives the diff rail: a cursor landing on a file selects
   * it (the same selectRow path a click takes), while a cursor on a
   * folder leaves `selected` — and the diff — exactly where they were,
   * so a folder can never ask for a diff. Re-validated against navRows
   * on every render; null when it names a row no longer painted.
   */
  private cursor: NavCursor | null = null;
  /** The cursor's row element, for scroll-into-view after a move. */
  private cursorRowEl: HTMLElement | null = null;
  /** The selected FILE row's element in the uncommitted rail, the
   * keyboard menu's anchor (Menu key / Shift+F10). */
  private selectedFileRowEl: HTMLElement | null = null;
  /**
   * The user's explicit folder toggles, one map per tree (a folder in
   * two zones is two rows with independent state), each keyed by
   * DIRECTORY path — never by anything about the row, whose shape
   * changes on any live refresh (folderOpenStates has the model and
   * the invariant). Per-view state, deliberately NOT persisted: a fresh
   * pane opens with every folder expanded except the config folder.
   * Only explicit toggles are recorded; an untouched directory takes
   * its default on every render, which is what keeps `.obsidian/`
   * closed across live refreshes without the user's own toggles being
   * undone by them. Cleared with the rest of the view state on
   * reconfigure.
   */
  private folderOverrides = new Map<TreeScope, FolderOverrides>();
  /**
   * Per-instance id for the selected row so aria-activedescendant resolves
   * within THIS view. Obsidian lets a user split or pop out a second Git
   * pane into the same document; a fixed id would collide across the two
   * and point one listbox's active descendant at the other's row.
   */
  private readonly instanceId = GitView.instanceSeq++;
  private readonly selectedRowId = `dgit-row-selected-${this.instanceId}`;
  /** DOM id for the list rail, so the collapse toggle's aria-controls
   * can name it. */
  private readonly sidebarDomId = `dgit-sidebar-${this.instanceId}`;
  private static instanceSeq = 0;
  /**
   * The commit-message draft lives HERE, not in the DOM: the commit bar
   * unmounts whenever the index empties (it renders only with ≥1 staged
   * file) and every refresh rebuilds the sidebar, so a DOM-held value
   * would be eaten mid-typing. The input handler mirrors keystrokes in;
   * render() writes it back out.
   */
  private commitDraft = "";
  /**
   * The last prefill THIS view applied into `commitDraft`, so
   * `applyPrefill` can tell an UNEDITED earlier handoff (replaceable —
   * a caller's revised message must land) from text the user typed or
   * edited (never clobbered). Set only where a prefill
   * applies; cleared on a successful commit, when the committed prefill
   * is spent. A user EDIT needs no bookkeeping: editing makes the draft
   * differ from this value, and that comparison is the test.
   */
  private lastAppliedPrefill: string | null = null;
  private commitInputEl: HTMLTextAreaElement | null = null;
  private commitBtnEl: HTMLButtonElement | null = null;
  /**
   * Which slow action is running, from click until it finishes. Both the
   * renders and the commit-input listener consult it, so the buttons stay
   * genuinely disabled across the live refreshes that rebuild them —
   * a render-local `disabled` alone is re-enabled by the next rebuild.
   * Carrying WHICH action (not a boolean) lets a mid-action rebuild
   * restore the right in-progress label ("Pushing…" / "Pulling…" /
   * "Committing…") — a
   * push can legitimately run for many seconds and a button that looks
   * idle reads as a dead click. Stage/unstage stay outside this flag:
   * queueing several is normal use.
   */
  private busyAction: "commit" | "push" | "pull" | null = null;
  private pushBtnEl: HTMLButtonElement | null = null;
  private pullBtnEl: HTMLButtonElement | null = null;
  /**
   * Background sync bookkeeping (`maybeSync`). `lastFetchAttempt` is when
   * a fetch was last STARTED, so a fetch that fails — offline is ordinary
   * — waits the full gap like any other instead of retrying at once.
   */
  private lastFetchAttempt: number | null = null;
  private syncInFlight = false;
  /** git's message from the last background fetch, null once one succeeds. */
  private fetchError: string | null = null;
  /**
   * Bumped by every clicked Pull. A background fetch that started before
   * one and finishes after it must not write its older answer over the
   * Pull's newer one.
   */
  private fetchEpoch = 0;
  /** Set by onClose: a sync still in flight then must do nothing more. */
  private closed = false;
  /**
   * The last auto-pull failure shown. An auto-pull that cannot go through
   * is retried on every fetch, and would otherwise raise the same Notice
   * every five minutes; it speaks again only when the reason changes.
   */
  private lastAutoPullFailure: string | null = null;
  /**
   * Same, for the scheduled push. Cleared by a successful push and by any
   * sync that finds nothing to push, so a failure that comes back after
   * the branch was in sync is news again.
   */
  private lastAutoPushFailure: string | null = null;
  /**
   * The last scheduled push attempted: HEAD and upstream, and when.
   * `scheduledPushDue` keeps a push that did not go through from being
   * retried every five minutes against the same commits.
   */
  private lastScheduledPush: { key: string; at: number } | null = null;
  /**
   * The last automatic merge that did not go through: HEAD, upstream and
   * the uncommitted paths it saw, and when. The same attempt is not
   * repeated until one of those changes (or the retry interval passes),
   * so a merge the final fast-forward refuses for something the pre-check
   * cannot see — an ignored file, a merge in progress, a lock — does not
   * write and SIGN a new commit on every fetch.
   */
  private lastRefusedMerge: {
    key: string;
    at: number;
    /** Keyed on the uncommitted paths too: only when THEY were in the way. */
    withPaths: boolean;
  } | null = null;
  /**
   * The upstream the "auto-sync paused" Notice was last raised for, null
   * while the branch is not diverged. One Notice per diverged spell, not
   * one per fetch or per new commit.
   */
  private divergedNoticeFor: string | null = null;

  /** Loaded commit pages, newest first. */
  private commits: Commit[] = [];
  /**
   * The sha page 1 started at — every later page re-walks THIS commit's
   * history with a growing --skip (an oldest-sha cursor would walk only
   * its own ancestors and drop merged side-branch commits). Null until
   * page 1 lands; cleared by every reset.
   */
  private historyAnchor: string | null = null;
  /**
   * Scroll positions of the history regions, mirrored on every scroll so
   * the rebuild-everything render() can restore them — without this,
   * every live refresh and every selection click yanked the commit list
   * back to the top.
   */
  private histScrollTop = 0;
  private histFilesScrollTop = 0;
  /** Same mirror for the uncommitted detail's zone scroller — the rail
   * is rebuilt per render like everything else. */
  private statusScrollTop = 0;
  /** One page in flight at a time; the sentinel checks before loading. */
  private historyLoading = false;
  /** A short page was seen — the true root is loaded, stop paging. */
  private historyEnd = false;
  private historyError: string | null = null;
  /** Unborn branch / no commits: a valid empty state, not an error. */
  private historyEmpty = false;
  /**
   * Invalidates in-flight history reads across a reset (tip change,
   * reconfigure), same pattern as diffToken: a page requested against
   * the old list must never append into the new one.
   */
  private historyToken = 0;
  /**
   * The unified list's selection, a two-kind union: a commit sha, or
   * null for the pinned "Uncommitted file changes" row. The
   * always-a-selected-row invariant rides on the encoding — null is
   * not "nothing selected", it IS the uncommitted row, which always
   * exists, so a row is selected in every state the view can reach.
   */
  private selectedSha: string | null = null;
  private commitMessage: string | null = null;
  private commitFiles: CommitFile[] | null = null;
  private commitDetailError: string | null = null;
  private selectedCommitFile: CommitFile | null = null;
  /** Shas on HEAD but not on the upstream — the rows that get badges. */
  private unpushed: Set<string> = new Set();
  /** Watches the lazy-load sentinel; rebuilt per history render. */
  private histObserver: IntersectionObserver | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    private plugin: GitHost
  ) {
    super(leaf);
    this.scheduler = new RefreshScheduler(() => this.refresh());
  }

  getViewType(): string {
    return GIT_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Git";
  }

  getIcon(): string {
    return "git-branch";
  }

  async onOpen(): Promise<void> {
    this.closed = false;
    this.contentEl.addClass("dgit");
    const root = this.contentEl.createDiv({ cls: "dgit-root" });
    this.headerEl = root.createDiv({ cls: "dgit-header" });
    const body = root.createDiv({ cls: "dgit-body" });
    // Three rails: [commit list] | [detail] | [diff]. tabindex makes
    // the list focusable so it can receive arrow keys; role/aria
    // label it as a listbox for assistive tech.
    this.sidebarEl = body.createDiv({
      cls: "dgit-sidebar",
      attr: {
        id: this.sidebarDomId,
        tabindex: "0",
        role: "listbox",
        "aria-label": "Commits and uncommitted changes"
      }
    });
    // The list's divider hides with the list — no orphan splitter
    // dragging a hidden rail; the class is what the CSS keys on.
    const listDivider = body.createDiv({
      cls: "dgit-divider dgit-divider--list"
    });
    // The detail rail is its own labelled container, NOT part of the
    // listbox: its file rows are not options of the list. Focusable
    // so it can receive the uncommitted rail's file-row arrow keys
    // and so a stage-button click's focus has somewhere to land after
    // the rebuild destroys the button.
    this.detailEl = body.createDiv({
      cls: "dgit-detail",
      attr: {
        tabindex: "0",
        role: "group",
        "aria-label": "Uncommitted file changes"
      }
    });
    const detailDivider = body.createDiv({ cls: "dgit-divider" });
    this.diffEl = body.createDiv({ cls: "dgit-diff" });

    this.registerDomEvent(this.sidebarEl, "keydown", (evt: KeyboardEvent) =>
      this.onListKeydown(evt)
    );
    this.registerDomEvent(this.detailEl, "keydown", (evt: KeyboardEvent) =>
      this.onDetailKeydown(evt)
    );

    this.sidebarWidth = parseWidth(
      this.readStored(this.widthStorageKey()),
      SIDEBAR_WIDTH_BOUNDS
    );
    this.detailWidth = parseWidth(
      this.readStored(this.detailWidthStorageKey()),
      DETAIL_WIDTH_BOUNDS
    );
    this.listOpen = parseListOpen(this.readStored(this.listOpenStorageKey()));
    this.applySidebarWidth();
    this.applyDetailWidth();
    this.applyListState();

    this.setupSplitter(listDivider, SIDEBAR_WIDTH_BOUNDS, {
      get: () => this.sidebarWidth,
      set: (width) => {
        this.sidebarWidth = width;
        this.applySidebarWidth();
      },
      persist: () =>
        this.writeStored(this.widthStorageKey(), String(this.sidebarWidth))
    });
    this.setupSplitter(detailDivider, DETAIL_WIDTH_BOUNDS, {
      get: () => this.detailWidth,
      set: (width) => {
        this.detailWidth = width;
        this.applyDetailWidth();
      },
      persist: () =>
        this.writeStored(
          this.detailWidthStorageKey(),
          String(this.detailWidth)
        )
    });

    // Working-tree edits inside the vault. Path-agnostic on purpose: any
    // vault change may alter git status, and the scheduler debounces.
    const onVaultEvent = () => this.scheduler.trigger();
    this.registerEvent(this.app.vault.on("modify", onVaultEvent));
    this.registerEvent(this.app.vault.on("create", onVaultEvent));
    this.registerEvent(this.app.vault.on("delete", onVaultEvent));
    this.registerEvent(this.app.vault.on("rename", onVaultEvent));

    // Wake/refocus backstop for anything fs.watch and vault events missed
    // — vault events only fire for files Obsidian indexes, so a change to
    // e.g. `.obsidian/**` reaches the pane through this channel or the
    // git-dir watch, never through `vault.on("modify")`.
    this.registerDomEvent(window, "focus", () => {
      this.scheduler.trigger();
      this.maybeSync(FETCH_FOCUS_GAP_MS);
    });
    // The background fetch's own clock. It ticks every minute and
    // `fetchDue` decides, so a pane opened before its first status, or a
    // setting switched on later, is picked up without special wiring.
    this.registerInterval(
      window.setInterval(() => this.maybeSync(FETCH_INTERVAL_MS), 60_000)
    );
    this.registerDomEvent(
      this.contentEl.ownerDocument,
      "visibilitychange",
      () => {
        if (!this.contentEl.ownerDocument.hidden) this.scheduler.trigger();
      }
    );

    await this.reconfigure();
  }

  async onClose(): Promise<void> {
    this.closed = true;
    this.scheduler.detach();
    this.unwatchGit?.();
    this.unwatchGit = null;
    this.histObserver?.disconnect();
    this.histObserver = null;
  }

  /** Re-resolve the repo root. `onOpen()` is the only caller since the
   *  `repoPath` settings field was removed, so this runs once per view;
   *  the configGeneration guard it bumps survives as dormant machinery
   *  for a future re-resolve trigger. */
  async reconfigure(): Promise<void> {
    const generation = ++this.configGeneration;
    this.unwatchGit?.();
    this.unwatchGit = null;
    this.runner = null;
    this.repoRoot = null;
    this.status = null;
    this.selected = null;
    this.cursor = null;
    // History belongs to the old repo wholesale: list, selection, detail.
    // Nulling selectedSha is not "nothing selected": it re-establishes
    // the uncommitted row, so "a row is always selected" holds across a
    // repo change.
    this.resetHistory();
    this.selectedSha = null;
    this.commitMessage = null;
    this.commitFiles = null;
    this.commitDetailError = null;
    this.selectedCommitFile = null;
    this.unpushed = new Set();
    this.lastFetchAttempt = null;
    this.fetchError = null;
    this.lastAutoPullFailure = null;
    this.lastAutoPushFailure = null;
    this.lastScheduledPush = null;
    this.lastRefusedMerge = null;
    this.divergedNoticeFor = null;
    this.folderOverrides = new Map();

    const candidate = this.resolveCandidatePath();
    if (candidate === null) {
      this.repoError = {
        kind: "failed",
        message: "This vault has no filesystem path."
      };
      this.render();
      return;
    }

    const probe = new GitRunner(candidate);
    const res = await probe.run(repoInfoArgs());
    // A newer reconfigure superseded this one while the probe ran: it owns
    // the state now; installing anything here would leak or clobber it.
    if (generation !== this.configGeneration) return;
    if (!res.ok) {
      this.repoError = { kind: res.kind, message: res.message };
      this.render();
      return;
    }

    // Two lines, in argument order: worktree root, absolute git dir.
    const [root, gitDir] = res.stdout.trim().split("\n");
    if (!root || !gitDir) {
      this.repoError = {
        kind: "failed",
        message: "Unexpected rev-parse output."
      };
      this.render();
      return;
    }

    this.repoError = null;
    this.runner = new GitRunner(root);
    this.repoRoot = root;
    // Stage/commit/merge/branch-switch land in the git dir — the channel
    // that sees the agent acting from a terminal.
    this.unwatchGit = watchGitDir(gitDir, () => this.scheduler.trigger());
    this.scheduler.triggerNow();
  }

  private widthStorageKey(): string {
    // Vault-scoped because desktop localStorage is APP-level, shared by
    // every vault. The "sidebar" name predates the unified view and is
    // KEPT: the commit-list rail inherits the old sidebar's persisted
    // width, so renaming the key would reset every user's drag.
    return `dgit-sidebar-width:${this.app.vault.getName()}`;
  }

  private detailWidthStorageKey(): string {
    return `dgit-detail-width:${this.app.vault.getName()}`;
  }

  private listOpenStorageKey(): string {
    return `dgit-list-open:${this.app.vault.getName()}`;
  }

  // localStorage can throw (disabled storage, quota); layout persistence
  // is never worth an error surfacing to the user.
  private readStored(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  private writeStored(key: string, value: string): void {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* keep the in-memory value for this session */
    }
  }

  private applySidebarWidth(): void {
    if (this.sidebarEl) {
      this.sidebarEl.style.width = `${this.sidebarWidth}px`;
    }
  }

  private applyDetailWidth(): void {
    if (this.detailEl) {
      this.detailEl.style.width = `${this.detailWidth}px`;
    }
  }

  /** The same pattern as a chat pane's session picker: boolean → class
   * toggle → CSS hides the rail AND its divider. */
  private applyListState(): void {
    this.contentEl.toggleClass("dgit-list-open", this.listOpen);
  }

  /**
   * ONE splitter implementation for both dividers, parameterized by
   * bounds and storage rather than cloned per rail: pointer capture,
   * clamp on move, persist on release. pointercancel ends the drag too —
   * without it a cancelled drag leaves onMove attached, and every later
   * hover over the divider would resize against the stale anchor.
   */
  private setupSplitter(
    divider: HTMLElement,
    bounds: WidthBounds,
    rail: {
      get: () => number;
      set: (width: number) => void;
      persist: () => void;
    }
  ): void {
    this.registerDomEvent(divider, "pointerdown", (evt: PointerEvent) => {
      if (evt.button !== 0) return;
      evt.preventDefault();
      divider.setPointerCapture(evt.pointerId);
      const startX = evt.clientX;
      const startWidth = rail.get();
      const onMove = (move: PointerEvent) => {
        rail.set(clampWidth(startWidth + (move.clientX - startX), bounds));
      };
      const onUp = () => {
        divider.removeEventListener("pointermove", onMove);
        divider.removeEventListener("pointerup", onUp);
        divider.removeEventListener("pointercancel", onUp);
        rail.persist();
      };
      divider.addEventListener("pointermove", onMove);
      divider.addEventListener("pointerup", onUp);
      divider.addEventListener("pointercancel", onUp);
    });
  }

  /**
   * Where to probe for a repository: the vault folder, always (there is
   * no `repoPath` setting any more). `repoInfoArgs()` — `git rev-parse
   * --show-toplevel` — walks up from here, so a vault nested inside a
   * larger repo still resolves to the real root. That was never the
   * setting's doing.
   */
  private resolveCandidatePath(): string | null {
    const adapter = this.app.vault.adapter;
    return adapter instanceof FileSystemAdapter
      ? adapter.getBasePath()
      : null;
  }

  private async refresh(): Promise<void> {
    // Snapshot the generation: a status read that was in flight when a
    // reconfigure() superseded this configuration must not apply its
    // result — in the reconfigure-failure path there is no follow-up
    // refresh to correct it, so the stale paint would be permanent.
    const generation = this.configGeneration;
    if (!this.runner) {
      this.render();
      return;
    }
    const res = await this.runner.run(statusArgs());
    if (generation !== this.configGeneration) return;
    if (!res.ok) {
      this.repoError = { kind: res.kind, message: res.message };
      this.status = null;
      this.render();
      return;
    }
    const parsed = parseStatus(res.stdout);
    if (!parsed.ok) {
      this.repoError = { kind: "failed", message: parsed.error };
      this.status = null;
      this.render();
      return;
    }
    this.repoError = null;
    this.status = parsed.status;

    // The deletion collision probe. Runs HERE, inside the
    // refresh, so the three check-sites stay SYNCHRONOUS:
    // `showRowMenu` returns a boolean the keyboard entrance uses to
    // decide whether it consumed the key, and the confirm callback has
    // nowhere to await. An async probe at those points would also open
    // a fresh race rather than close one.
    //
    // It costs NOTHING at all when the status has no deletion, staged or
    // unstaged, which is almost every status. When it has some, it is ONE
    // `ls-files` per CHUNK of the deduplicated pathspec list, not one
    // per row: every row's leaf and ancestors go into a single set and
    // `chunkPathspecs` splits it only when it exceeds the argv budget,
    // so the ordinary case is a single spawn (`probeDeletions`).
    // An earlier version of this comment said "one `ls-files` PER
    // STAGED DELETION" — that was the old per-row loop, which the
    // batching replaced.
    const recreated = await this.probeDeletions(parsed.status);
    // Same generation guard as the status read above: the probe awaited,
    // so a reconfigure() may have superseded this configuration while it
    // ran, and a stale answer here is a stale SAFETY answer.
    if (generation !== this.configGeneration) return;
    this.recreatedPaths = recreated;

    // Keep the selection only while the file still sits in the same
    // section; when the agent commits it away, fall back to the placeholder
    // rather than jumping to a different file.
    if (this.selected && !this.findSelected(parsed.status, this.selected)) {
      this.selected = null;
    }
    this.render();
    // The first status is what tells the pane there is an upstream to
    // fetch from, so the opening fetch starts here. Every later call is a
    // no-op until the interval has passed.
    this.maybeSync(FETCH_INTERVAL_MS);
    // Reconcile the commit list against the (possibly moved) tip on
    // every refresh — with one unified list there is no hidden tab left
    // to defer this to, and the dirty-count badge and the commits must
    // move together.
    void this.reconcileHistory();
    if (this.selectedSha !== null) {
      // A commit's diff is immutable; a status refresh must not repaint
      // (or placeholder over) it.
      return;
    }
    if (this.selected) void this.loadDiff();
    else this.renderDiffPlaceholder("Select a file to see its changes.");
  }

  /**
   * Which deleted paths, staged or unstaged, have something in the way
   * of their restore — at the path itself, or at any ANCESTOR the restore would
   * write. The `.gitignore`d case is the fact `status` structurally
   * cannot carry; the ancestor case is the one `status` reports
   * plainly and an older comparison still missed.
   *
   * BATCHED `git ls-files --others`, keyed on a DEDUPLICATED pathspec
   * set rather than on rows. A per-row loop cost ~22 ms each on every
   * refresh, and the folder tree's `/` sweep makes a 300-deletion set
   * one click away — ~6.6 s of spawning per refresh, re-paid on every
   * vault write.
   *
   * **One call per CHUNK, which is one call in every realistic case but
   * is not one by construction**. Each row contributes its leaf and
   * every ancestor, ancestors are shared between siblings, and the
   * deduplicated list is then split by `chunkPathspecs` against a fixed
   * argv budget — so a list above that budget produces several calls.
   * Say "one per chunk", not "one call": the unqualified form
   * overstates the batching.
   *
   * Still `ls-files` rather than one widened `git status --ignored` for
   * the whole repo. The widened call is not merely wasteful, it is
   * WRONG: `--ignored=matching`
   * collapses a wholly-ignored directory to a single `! build/` record
   * that names no files, so a staged deletion at `build/tracked.md` is
   * indistinguishable from an unrelated `build/other.md`, while
   * `--ignored=traditional` recurses and emits thousands of rows. The
   * reasoning and the measurement live on `worktreeCollisionProbeArgs`.
   *
   * A FAILED PROBE JOINS THE SET. It used to `continue` — contributing
   * nothing — and downstream that was INDISTINGUISHABLE from "probed
   * successfully, found nothing", i.e. an unknown answer reading as
   * safe. The set feeds `resetCollides`, whose only consequence
   * is "withhold the item", so a third `"unknown"` state here would buy
   * nothing the menu could act on differently: the menu's correct
   * response to "we do not know" is identical to its response to "yes,
   * collided" — do not offer a Reset whose modal promises "Nothing is
   * discarded."
   *
   * The distinction is not lost, it is relocated to where it MATTERS:
   * `runRestoreStagedDeletion`'s execution-time probe, which is the
   * check that actually decides, keeps `"collided"` and `"unknown"`
   * apart so the Notice can name the user's actual remedy. This field
   * only ever shapes a menu, and a menu has one way to say no.
   *
   * The cost is a deleted row's Reset item withheld while git is
   * misbehaving. That is the conservative direction, and the pane is
   * already unusable in that state for other reasons. With the batched
   * call one failed chunk withholds the item for EVERY row, for the same
   * reason: a partial answer is per-row indistinguishable from "asked
   * and found nothing".
   */
  private async probeDeletions(
    status: GitStatus
  ): Promise<ReadonlySet<string>> {
    const found = new Set<string>();
    const runner = this.runner;
    if (!runner) return found;
    // BOTH AREAS. The unstaged deletion's `checkout --` writes the same
    // paths with the same force as the staged one's restore (issue #1).
    // A staged `A`/`M` row on the same path as an unstaged deletion reads
    // its answer from that deletion's entry here (`resetCollides`).
    const rows = [...status.staged, ...status.unstaged].filter(
      (c) => c.kind === "deleted"
    );
    if (rows.length === 0) return found;

    // ONE git call for the whole set, chunked. Each row contributes
    // its leaf AND every ancestor component that is not an ordinary
    // directory, because the restore writes all of them
    // (`restoreTouchedPaths`) and a real directory cannot be in the way
    // (`probePathspecs`, which also says why naming one is expensive);
    // ancestors are shared between sibling rows, so the deduplicated
    // pathspec list is typically far smaller than rows × depth.
    const isDirectory = (p: string): boolean => this.isDirectoryOnDisk(p);
    const pathspecs = new Set<string>();
    for (const row of rows) {
      for (const p of probePathspecs(row.path, isDirectory)) pathspecs.add(p);
    }

    const probed = new Set<string>();
    let probeFailed = false;
    for (const chunk of chunkPathspecs([...pathspecs])) {
      const res = await runner.run(worktreeCollisionProbeArgs(chunk));
      if (!res.ok) {
        // FAIL CLOSED for the whole refresh. A partial answer cannot be
        // distinguished per row from "asked and found nothing", and this
        // set's only consequence is withholding menu items — so one
        // failed chunk withholds them all rather than silently shaping
        // some rows from an answer nobody got.
        probeFailed = true;
        break;
      }
      for (const p of parseWorktreeProbe(res.stdout)) probed.add(p);
    }
    if (probeFailed) {
      for (const row of rows) found.add(row.path);
      return found;
    }

    for (const row of rows) {
      // The SAME combined verdict the execution-time guard uses, so the
      // menu is shaped correctly for a case-only collision and for an
      // ancestor obstruction too: without those halves, the row would
      // offer a Reset whose modal tells the user there is nothing there
      // to discard, and which the real guard would then refuse. Shaping
      // the menu right is the whole job of this field.
      //
      // Each row reads ITS OWN answer out of the shared result set —
      // `probeVerdictFromSet` keys every rule on that row's path and its
      // own ancestors, so another row's entries cannot be misattributed
      // to this one.
      //
      // "clear" is the ONLY verdict that leaves the path out — a path we
      // could not resolve joins the set exactly as a collided one does.
      const fromGit = probeVerdictFromSet(row.path, probed);
      const fromFs = occupancyVerdict(this.fsOccupancy(row));
      if (combineVerdicts(fromGit.verdict, fromFs) !== "clear") {
        found.add(row.path);
      }
    }
    return found;
  }

  private findSelected(
    status: GitStatus,
    sel: Selection
  ): FileChange | undefined {
    const list =
      sel.area === "staged"
        ? status.staged
        : sel.area === "unstaged"
          ? status.unstaged
          : sel.area === "untracked"
            ? status.untracked
            : status.conflicted;
    return list.find((c) => c.path === sel.path);
  }

  private render(): void {
    if (!this.headerEl || !this.sidebarEl || !this.detailEl) return;
    // Keyboard focus lives on a child element (a row or a stage button)
    // that empty() is about to destroy; if a rail had focus, restore it
    // to that rail after rebuilding so keyboard use survives a re-render
    // — including a live refresh or a mouse-driven stage.
    const active = this.contentEl.ownerDocument.activeElement;
    const hadListFocus = this.sidebarEl.contains(active);
    const hadDetailFocus = this.detailEl.contains(active);
    // Typing in the commit box while a live refresh lands must not eat
    // the caret: capture which control had focus (and where the caret
    // was) before empty() destroys it, restore after the rebuild.
    const draftHadFocus =
      this.commitInputEl !== null && active === this.commitInputEl;
    const caretStart = draftHadFocus ? this.commitInputEl!.selectionStart : 0;
    const caretEnd = draftHadFocus ? this.commitInputEl!.selectionEnd : 0;
    this.commitInputEl = null;
    this.commitBtnEl = null;
    this.pushBtnEl = null;
    this.pullBtnEl = null;
    this.histObserver?.disconnect();
    this.histObserver = null;
    this.headerEl.empty();
    this.sidebarEl.empty();
    this.detailEl.empty();

    // One top bar: the list toggle on the left, repo state — counts,
    // Push, live, branch — grouped beside it.
    this.renderListToggle();
    const state = this.headerEl.createSpan({ cls: "dgit-repo-state" });
    this.renderUpstream(state);
    if (this.unwatchGit) {
      state.createSpan({
        cls: "dgit-live",
        text: "live"
      });
    }
    const branchEl = state.createSpan({ cls: "dgit-branch" });
    setIcon(branchEl.createSpan({ cls: "dgit-branch-icon" }), "git-branch");
    branchEl.createSpan({
      text: this.status?.branch ?? ""
    });

    this.selectedRowEl = null;
    this.selectedFileRowEl = null;
    this.cursorRowEl = null;
    // Cleared here; renderStatusDetail rebuilds it when the uncommitted
    // detail paints, so the keyboard walk is empty in every other state.
    this.navRows = [];
    // Cleared here; the list renderers re-point it at the selected row.
    this.sidebarEl.removeAttribute("aria-activedescendant");

    if (this.repoError) {
      // The repo-level error paints in the DETAIL rail: the list rail
      // may be collapsed (its default), and an error only a hidden
      // rail shows is an error nobody sees.
      this.detailEl.setAttr("aria-label", "Git error");
      this.renderEmptyState(this.repoError.kind, this.repoError.message);
      this.renderDiffPlaceholder("");
      return;
    }
    if (!this.status) return;

    const commitsEl = this.renderList();
    let detailScrollEl: HTMLElement | null;
    if (this.selectedSha === null) {
      detailScrollEl = this.renderStatusDetail();
    } else {
      detailScrollEl = this.renderCommitDetail();
    }

    // Restore the mirrored scroll positions — render() rebuilds these
    // elements from scratch, and without the restore every live refresh
    // and every selection click yanked the regions to the top. Restored
    // only AFTER every region is attached, so no intermediate layout
    // clamps a near-bottom position. The listeners keep the mirrors
    // current; they die with their elements on the next rebuild.
    commitsEl.scrollTop = this.histScrollTop;
    commitsEl.addEventListener("scroll", () => {
      this.histScrollTop = commitsEl.scrollTop;
    });
    if (detailScrollEl !== null) {
      const scroll = detailScrollEl;
      if (this.selectedSha === null) {
        scroll.scrollTop = this.statusScrollTop;
        scroll.addEventListener("scroll", () => {
          this.statusScrollTop = scroll.scrollTop;
        });
      } else {
        scroll.scrollTop = this.histFilesScrollTop;
        scroll.addEventListener("scroll", () => {
          this.histFilesScrollTop = scroll.scrollTop;
        });
      }
    }

    // Draft-input focus wins over container focus: the input sits inside
    // the detail rail, so both checks are true while typing.
    if (draftHadFocus && this.commitInputEl) {
      const input: HTMLTextAreaElement = this.commitInputEl;
      input.focus();
      input.setSelectionRange(caretStart, caretEnd);
    } else if (hadListFocus) {
      this.sidebarEl.focus();
    } else if (hadDetailFocus) {
      this.detailEl.focus();
    }
  }

  /**
   * The header button that reveals/hides the commit list, wearing the
   * same glyph a chat pane's session picker uses — same affordance,
   * same icon, same muscle memory. Clicking flips the boolean,
   * toggles the class, and persists; no re-render, so the rails'
   * content is untouched and the selection survives the collapse.
   */
  private renderListToggle(): void {
    const btn = this.headerEl!.createEl("button", {
      cls: "clickable-icon dgit-list-toggle",
      attr: {
        "aria-label": "Toggle commit list",
        "aria-expanded": this.listOpen ? "true" : "false",
        "aria-controls": this.sidebarDomId,
        title: "Show or hide the commit list"
      }
    });
    setIcon(btn, "history");
    btn.addEventListener("click", () => {
      this.listOpen = !this.listOpen;
      this.applyListState();
      this.writeStored(
        this.listOpenStorageKey(),
        this.listOpen ? "1" : "0"
      );
      btn.setAttr("aria-expanded", this.listOpen ? "true" : "false");
    });
  }

  /** Header upstream group: ahead/behind counts, then Pull and Push. */
  private renderUpstream(container: HTMLElement): void {
    if (this.repoError || !this.status) return;
    const group = container.createSpan({ cls: "dgit-upstream" });
    const { upstream, ab } = this.status;
    const state = pushState(upstream, ab);

    if (state.reason === "no_upstream") {
      group.createSpan({
        cls: "dgit-upstream-note",
        text: "no upstream",
        title: "This branch has no configured upstream to push to"
      });
    } else if (state.reason === "upstream_gone") {
      // Upstream set but git reported no ahead/behind: the remote branch
      // no longer exists. Push stays enabled — a bare `git push`
      // recreates it, which is exactly what the user's own push would do.
      group.createSpan({
        cls: "dgit-upstream-note",
        text: "upstream gone",
        title: `${upstream} no longer exists — push recreates it`
      });
    } else if (ab && ab.ahead === 0 && ab.behind === 0) {
      group.createSpan({
        cls: "dgit-upstream-note",
        text: "up to date",
        title: `In sync with ${upstream}`
      });
    } else if (ab) {
      if (ab.ahead > 0) {
        group.createSpan({
          cls: "dgit-count dgit-count--ahead",
          text: `↑${ab.ahead}`,
          title: `${ab.ahead} commit(s) to push to ${upstream}`
        });
      }
      if (ab.behind > 0) {
        group.createSpan({
          cls: "dgit-count dgit-count--behind",
          text: `↓${ab.behind}`,
          title: `${ab.behind} commit(s) to pull from ${upstream}`
        });
      }
    }
    if (this.fetchError !== null && upstream !== null) {
      // Without this a pane that cannot reach the remote would go on
      // reading "up to date" with nothing to say the count is stale.
      group.createSpan({
        cls: "dgit-upstream-note dgit-upstream-note--stale",
        text: "fetch failed",
        title: `The last background fetch failed, so the counts may be out of date: ${this.fetchError}`
      });
    }

    const pull = pullState(upstream, ab);
    const pullBtn = group.createEl("button", {
      cls: "dgit-pull",
      text: this.busyAction === "pull" ? "Pulling…" : "Pull",
      attr: { "aria-label": "Pull from upstream (fast-forward only)" }
    });
    pullBtn.disabled = !pull.enabled || this.busyAction !== null;
    pullBtn.title = pull.enabled
      ? "Fast-forward to the upstream. Never merges or rebases."
      : pull.reason === "no_upstream"
        ? "No upstream configured"
        : "The upstream branch no longer exists";
    pullBtn.addEventListener("click", () => this.runPull());
    this.pullBtnEl = pullBtn;

    const btn = group.createEl("button", {
      cls: "dgit-push",
      text: this.busyAction === "push" ? "Pushing…" : "Push",
      attr: { "aria-label": "Push to upstream" }
    });
    btn.disabled = !state.enabled || this.busyAction !== null;
    if (!state.enabled) {
      btn.title =
        state.reason === "no_upstream"
          ? "No upstream configured"
          : "Nothing to push";
    }
    btn.addEventListener("click", () => this.runPush());
    this.pushBtnEl = btn;
  }

  /**
   * The commit bar renders INSIDE the staged zone, and only when at least
   * one file is staged — the gray block reads as one commit unit: the
   * message, the button, then what you're committing (the bar sits above
   * the files).
   */
  private renderCommitBar(section: HTMLElement, stagedCount: number): void {
    // Pending Review prefill (`setPendingCommitMessage()`): consumed at
    // render, applied only into an EMPTY draft or over this view's own
    // still-unedited earlier prefill (so a walk revision lands) — a
    // message the user typed or edited is never clobbered (and the
    // stale prefill is discarded rather than left to pop up on a later
    // render).
    const prefill = applyPrefill(
      this.plugin.consumePendingCommitMessage(),
      this.commitDraft,
      this.lastAppliedPrefill
    );
    this.commitDraft = prefill.draft;
    if (prefill.applied) this.lastAppliedPrefill = prefill.draft;
    const bar = section.createDiv({ cls: "dgit-commit" });
    const input = bar.createEl("textarea", {
      cls: "dgit-commit-input",
      attr: {
        placeholder: "Commit message",
        rows: "3",
        "aria-label": "Commit message"
      }
    });
    input.value = this.commitDraft;
    const btn = bar.createEl("button", {
      cls: "dgit-commit-btn",
      text:
        this.busyAction === "commit"
          ? "Committing…"
          : commitIdleLabel(stagedCount)
    });
    btn.disabled =
      !canCommit(stagedCount, this.commitDraft) || this.busyAction !== null;
    // Keystrokes update state and the button directly — never render(),
    // which would rebuild the textarea under the caret.
    input.addEventListener("input", () => {
      this.commitDraft = input.value;
      btn.disabled =
        !canCommit(stagedCount, this.commitDraft) ||
        this.busyAction !== null;
    });
    btn.addEventListener("click", () => this.runCommit());
    this.commitInputEl = input;
    this.commitBtnEl = btn;
  }

  /**
   * Immediate half of the prefill contract: a handoff landing while the
   * commit bar is ALREADY rendered applies now instead of waiting for
   * the next refresh. With no bar on screen the pending message stays
   * stored — renderCommitBar consumes it when the bar next exists.
   */
  applyPendingPrefill(): void {
    const input = this.commitInputEl;
    const btn = this.commitBtnEl;
    if (!input || !btn) return;
    const applied = applyPrefill(
      this.plugin.consumePendingCommitMessage(),
      this.commitDraft,
      this.lastAppliedPrefill
    );
    if (!applied.applied) return;
    this.commitDraft = applied.draft;
    this.lastAppliedPrefill = applied.draft;
    input.value = applied.draft;
    btn.disabled =
      !canCommit(this.status?.staged.length ?? 0, this.commitDraft) ||
      this.busyAction !== null;
  }

  private renderEmptyState(kind: GitErrorKind, message: string): void {
    if (!this.detailEl) return;
    const empty = this.detailEl.createDiv({ cls: "dgit-empty" });
    const headline =
      kind === "not_a_repo"
        ? "Not a git repository"
        : kind === "git_missing"
          ? "Git not found"
          : "Git error";
    empty.createDiv({ cls: "dgit-empty-title", text: headline });
    if (message) empty.createDiv({ cls: "dgit-empty-detail", text: message });
  }

  /**
   * The unified list: the pinned uncommitted row, then the commits,
   * paged exactly as History paged them. The uncommitted row renders
   * in EVERY history state — loading, error, empty repo — because it
   * is the fallback selection (a row is always selected) and must
   * never go missing. Returns the scroll container; render() restores
   * its mirrored position after all regions attach.
   */
  private renderList(): HTMLElement {
    const commitsEl = this.sidebarEl!.createDiv({ cls: "dgit-hist-commits" });
    this.renderUncommittedRow(commitsEl);

    if (this.historyError !== null && this.commits.length === 0) {
      commitsEl.createDiv({
        cls: "dgit-empty",
        text: `Could not load history: ${this.historyError}`
      });
      return commitsEl;
    }
    if (this.historyEmpty) {
      commitsEl.createDiv({ cls: "dgit-empty", text: "No commits yet" });
      return commitsEl;
    }
    if (this.commits.length === 0) {
      commitsEl.createDiv({ cls: "dgit-empty", text: "Loading history…" });
      return commitsEl;
    }

    const nowSecs = Math.floor(Date.now() / 1000);
    for (const commit of this.commits) {
      this.renderCommitRow(commitsEl, commit, nowSecs);
    }

    if (this.historyError !== null) {
      // Loaded rows stay visible; the failure (a transient lock, a
      // timeout) demotes to a footer note. The next healthy probe
      // resets and reloads.
      commitsEl.createDiv({
        cls: "dgit-hist-sentinel",
        text: `Could not load more: ${this.historyError}`
      });
    } else if (!this.historyEnd) {
      // The lazy-load trigger: when the sentinel scrolls into the list's
      // viewport and no page is in flight, fetch the next page. Rebuilt
      // every render (the old observer is disconnected up in render()).
      const sentinel = commitsEl.createDiv({
        cls: "dgit-hist-sentinel",
        text: "Loading more…"
      });
      const observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) this.loadMoreHistory();
        },
        { root: commitsEl }
      );
      observer.observe(sentinel);
      this.histObserver = observer;
    }
    return commitsEl;
  }

  /**
   * The pinned top row. Its badge is the TOTAL dirty count — staged,
   * unstaged, untracked, AND conflicted, the same sum the old File
   * Status tab label carried — so a conflict is never invisible dirt.
   */
  private renderUncommittedRow(container: HTMLElement): void {
    const selected = this.selectedSha === null;
    const row = container.createDiv({
      cls: "dgit-uncommitted-row",
      attr: { role: "option", "aria-selected": selected ? "true" : "false" }
    });
    if (selected) {
      row.addClass("is-selected");
      this.selectedRowEl = row;
      row.id = this.selectedRowId;
      this.sidebarEl?.setAttr("aria-activedescendant", this.selectedRowId);
    }
    row.createSpan({
      cls: "dgit-uncommitted-name",
      text: "Uncommitted file changes"
    });
    const status = this.status;
    const dirty = status
      ? status.staged.length +
        status.unstaged.length +
        status.untracked.length +
        status.conflicted.length
      : 0;
    row.createSpan({
      cls: "dgit-uncommitted-count",
      text: String(dirty)
    });
    row.addEventListener("click", () => this.selectUncommitted());
  }

  private renderCommitRow(
    container: HTMLElement,
    commit: Commit,
    nowSecs: number
  ): void {
    const selected = commit.sha === this.selectedSha;
    const row = container.createDiv({
      cls: "dgit-hist-row",
      attr: { role: "option", "aria-selected": selected ? "true" : "false" }
    });
    if (selected) {
      row.addClass("is-selected");
      this.selectedRowEl = row;
      row.id = this.selectedRowId;
      this.sidebarEl?.setAttr("aria-activedescendant", this.selectedRowId);
    }
    const top = row.createDiv({ cls: "dgit-hist-row-top" });
    if (this.unpushed.has(commit.sha)) {
      top.createSpan({
        cls: "dgit-hist-unpushed",
        attr: { "aria-label": "Not pushed" },
        title: "Not pushed"
      });
    }
    top.createSpan({
      cls: "dgit-hist-subject",
      text: commit.subject,
      title: commit.subject
    });
    row.createDiv({
      cls: "dgit-hist-meta",
      text: `${commit.shortSha} · ${commit.author} · ${relativeTime(
        commit.timestamp,
        nowSecs
      )}`,
      title: absoluteTime(new Date(commit.timestamp * 1000))
    });
    row.addEventListener("click", () => this.selectCommit(commit.sha));
  }

  /**
   * The detail rail for the uncommitted row: Staged (hosting the commit
   * bar, as it always has), Unstaged, and Conflicted when present, each
   * a folder tree. Unstaged holds the modified-unstaged AND the untracked
   * rows in one zone (restoring the earlier "Changes" grouping): the
   * badges still tell them apart, and both stage with `+`. Their
   * FileChange areas stay distinct, so selection, diff loading, and the
   * per-row menus are untouched by the merge. Returns the zone scroller
   * for render()'s after-everything-attaches scroll restore, or null for
   * the clean tree.
   */
  private renderStatusDetail(): HTMLElement | null {
    const detail = this.detailEl!;
    detail.setAttr("aria-label", "Uncommitted file changes");
    const status = this.status!;

    if (
      status.staged.length === 0 &&
      status.unstaged.length === 0 &&
      status.untracked.length === 0 &&
      status.conflicted.length === 0
    ) {
      const empty = detail.createDiv({ cls: "dgit-empty" });
      empty.createDiv({ text: "Working tree clean" });
      return null;
    }

    // No sort here: buildTree is the single authority on order, so a
    // pre-sort would be dead work. ONE traversal per zone, computed
    // here and handed to BOTH the renderer and the keyboard walk, so
    // painted order and keyboard order cannot diverge — and a collapsed
    // folder, painting no children, contributes none to the walk
    // either.
    const unstaged = [...status.unstaged, ...status.untracked];
    const stagedZone = this.zoneTree("staged", status.staged);
    const unstagedZone = this.zoneTree("unstaged", unstaged);
    const conflictedZone = this.zoneTree("conflicted", status.conflicted);
    this.navRows = navRowsOf([
      { zone: "staged", rows: stagedZone.rows },
      { zone: "unstaged", rows: unstagedZone.rows },
      { zone: "conflicted", rows: conflictedZone.rows }
    ]);
    // A cursor naming a row this render does not paint falls back to the
    // selected file's row, else to none (revalidateCursor).
    this.cursor = revalidateCursor(this.navRows, this.cursor, this.selected);
    const scroll = detail.createDiv({ cls: "dgit-detail-scroll" });
    this.renderZone(
      scroll,
      "Staged",
      "staged",
      status.staged,
      stagedZone,
      "unstage",
      (section) => {
        // The commit bar lives INSIDE the staged zone, above the staged
        // files: the tinted block reads as one commit unit — the
        // message, the button, then what you're committing.
        if (status.staged.length > 0) {
          this.renderCommitBar(section, status.staged.length);
        } else {
          section.createDiv({
            cls: "dgit-stage-hint",
            text: "Stage files to commit them"
          });
        }
      }
    );
    this.renderZone(
      scroll,
      "Unstaged",
      "unstaged",
      unstaged,
      unstagedZone,
      "stage"
    );
    if (status.conflicted.length > 0) {
      this.renderZone(
        scroll,
        "Conflicted",
        "conflicted",
        status.conflicted,
        conflictedZone,
        "none"
      );
    }
    return scroll;
  }

  /**
   * One zone's tree, built ONCE per render: its painted rows under this
   * view's folder state, and every folder's zone-scoped path set
   * derived from the same tree in one pass (per-row zone scans made a
   * large tree quadratic before painting).
   */
  private zoneTree(scope: TreeScope, items: FileChange[]): ZoneTree {
    const tree = buildTree(items);
    return {
      rows: paintedRows(tree, this.folderOpenPredicate(scope, tree)),
      pathSets: subtreePathSets(tree)
    };
  }

  /**
   * The open/closed state of every folder row in one tree, resolved
   * ONCE per tree from that tree's directory overrides (via
   * folderOpenStates — the model that makes single-child folder
   * compression a pure rendering) and returned as the predicate
   * paintedRows walks with.
   */
  private folderOpenPredicate<T extends { path: string }>(
    scope: TreeScope,
    tree: TreeNode<T>
  ): (node: TreeNode<T>) => boolean {
    const states = folderOpenStates(
      tree,
      this.overridesFor(scope),
      this.configDirPath()
    );
    // Every node of the tree is in the map; the fallback is for the type.
    return (node) => states.get(node) ?? true;
  }

  private overridesFor(scope: TreeScope): FolderOverrides {
    let overrides = this.folderOverrides.get(scope);
    if (!overrides) {
      overrides = new Map();
      this.folderOverrides.set(scope, overrides);
    }
    return overrides;
  }

  /**
   * Where the vault's config folder sits in the repo's tree, or null
   * when it lies outside the repo (configDirRepoPath). Resolved per
   * render: the repo root is only known once a repo resolves.
   */
  private configDirPath(): string | null {
    const adapter = this.app.vault.adapter;
    const base =
      adapter instanceof FileSystemAdapter ? adapter.getBasePath() : null;
    return configDirRepoPath(base, this.repoRoot, this.app.vault.configDir);
  }

  /** `open` is the row's CURRENT state, as painted; the toggle records
   * the opposite onto the row's directories (applyFolderToggle). */
  private toggleFolder(
    scope: TreeScope,
    node: TreeNode<{ path: string }>,
    open: boolean
  ): void {
    applyFolderToggle(
      this.overridesFor(scope),
      node,
      !open,
      this.configDirPath()
    );
    // The toggled row becomes the cursor, whether the toggle came
    // from a click, the chevron, or Left/Right/Enter: arrows continue
    // from the row the user just acted on. Not for the commit detail,
    // whose rows are mouse-only and never in navRows.
    if (scope !== "commit") {
      this.cursor = { kind: "folder", zone: scope, path: node.path };
    }
    // A full render, like every other state change: the rows below the
    // folder appear or vanish, and the keyboard walk (navRows) must be
    // rebuilt from the same traversal that paints them.
    this.render();
  }

  /**
   * The detail rail for a commit: its full message ABOVE its file list
   * (both rails read top-down: what this is, then which files),
   * read-only. Returns the file scroller for render()'s scroll restore.
   */
  private renderCommitDetail(): HTMLElement | null {
    const detail = this.detailEl!;
    detail.setAttr("aria-label", "Commit detail");
    this.renderCommitMessageRegion(detail);
    return this.renderCommitFilesRegion(detail);
  }

  /** Returns the file-list scroll container (for the caller's scroll
   * restore, done after ALL regions attach), or null when the region
   * rendered an error/loading state with nothing to scroll. */
  private renderCommitFilesRegion(detail: HTMLElement): HTMLElement | null {
    const region = detail.createDiv({ cls: "dgit-hist-files" });
    if (this.commitDetailError !== null) {
      region.createDiv({
        cls: "dgit-empty",
        text: `Could not load commit: ${this.commitDetailError}`
      });
      return null;
    }
    const files = this.commitFiles;
    if (files === null) {
      region.createDiv({ cls: "dgit-hist-files-title", text: "Loading…" });
      return null;
    }
    region.createDiv({
      cls: "dgit-hist-files-title",
      text: files.length === 1 ? "1 file" : `${files.length} files`
    });
    const scroll = region.createDiv({ cls: "dgit-hist-files-scroll" });
    // The same tree as the working-tree zones — folder rows, collapse,
    // `.obsidian/` closed, basenames — the commit detail included; the
    // stage/unstage buttons are the writable rails' own, so action
    // "none" and no path set. The open-note button is the one exception
    // (renderCommitFileRow).
    const tree = buildTree(files);
    const rows = paintedRows(tree, this.folderOpenPredicate("commit", tree));
    this.renderTree(scroll, rows, "commit", "none", (container, file, depth) =>
      this.renderCommitFileRow(container, file, depth)
    );
    return scroll;
  }

  private renderCommitFileRow(
    container: HTMLElement,
    file: CommitFile,
    depth: number
  ): HTMLElement {
    const selected =
      this.selectedCommitFile !== null &&
      this.selectedCommitFile.path === file.path;
    // No role="option": the detail rail's rows are NOT options of the
    // list rail's listbox, and they have no listbox of their own — they
    // live in the rail's labelled group container.
    const row = container.createDiv({ cls: "dgit-row dgit-hist-file" });
    row.setCssProps({ "--dgit-depth": String(depth) });
    if (selected) row.addClass("is-selected");
    row.createSpan({
      cls: `dgit-badge dgit-badge--${file.kind}`,
      text: KIND_BADGES[file.kind]
    });
    const label =
      file.origPath !== undefined
        ? `${baseName(file.origPath)} → ${baseName(file.path)}`
        : baseName(file.path);
    const tooltip =
      file.origPath !== undefined ? `${file.origPath} → ${file.path}` : file.path;
    row.createSpan({ cls: "dgit-path", text: label, title: tooltip });
    // The one button a commit-detail row carries: still action "none",
    // no stage/unstage. Offered by the DIFF HEADER's rule rather than
    // the working-tree rows' — this row describes the file as it was in
    // the commit, so its kind says nothing about the present; the only
    // question is whether the file EXISTS now (commitRowOpenable over
    // existsOnDisk). Existence, not vault membership: an unindexed file
    // still opens, by the OS. What opens is the CURRENT file; a
    // since-deleted one gets no icon rather than a dead one. Tab reaches
    // the button like any other control, while the ROW stays mouse-only:
    // navRows is empty here, so the rail's key handler ignores
    // everything.
    if (commitRowOpenable(file, this.existsOnDisk(file.path))) {
      this.renderOpenButton(row, file.path);
    }
    row.addEventListener("click", () => this.selectCommitFile(file));
    return row;
  }

  private renderCommitMessageRegion(detail: HTMLElement): void {
    const region = detail.createDiv({ cls: "dgit-hist-message" });
    const commit = this.commits.find((c) => c.sha === this.selectedSha);
    const meta = region.createDiv({ cls: "dgit-hist-meta" });
    if (commit) {
      meta.setText(
        `${commit.shortSha} · ${commit.author} · ${absoluteTime(
          new Date(commit.timestamp * 1000)
        )}`
      );
    } else if (this.selectedSha) {
      meta.setText(this.selectedSha.slice(0, 7));
    }
    // The list's subject stands in until the full message arrives — the
    // region never flashes empty on selection.
    const text = this.commitMessage ?? commit?.subject ?? "";
    region.createDiv({ cls: "dgit-hist-message-body", text });
  }

  /**
   * Restart paging (tip moved, or the repo itself changed). The token
   * bump strands any in-flight page so it cannot append into the new
   * list. Selection is NOT cleared here — a sha is immutable, so the
   * selected commit's detail stays valid; reconfigure() clears it.
   *
   * `keepRows` keeps the LOADED rows painted while page 1 reloads:
   * emptying them would leave NO selected row on screen for the whole
   * reload — and permanently if page 1 fails — breaking the
   * always-a-selected-row invariant. The stale rows cannot page
   * (historyAnchor is null, so nextPageAnchor refuses) and page 1
   * REPLACES rather than merges. reconfigure() passes false: another
   * repo's rows are not stale, they are wrong.
   */
  private resetHistory(keepRows = false): void {
    this.historyToken++;
    this.historyAnchor = null;
    this.historyLoading = false;
    this.historyEnd = false;
    this.historyError = null;
    this.historyEmpty = false;
    if (!keepRows) {
      this.commits = [];
      this.histScrollTop = 0;
    }
  }

  /**
   * Reconcile the loaded list against the repo, on EVERY refresh — the
   * unified list is always on screen, which absorbs the old tab-entry
   * reconcile (a list must never be trusted past commits that landed
   * while it wasn't looking) into the ordinary refresh. One `log -n 1`
   * probe tells whether the tip moved. Unchanged tip keeps the loaded
   * list — and the user's scroll position — untouched; a moved tip (new
   * commit, amend, branch switch) resets to page 1. A lingering error
   * also forces the reset: the error state hid rows, so a healthy probe
   * is the recovery signal. The unpushed set is re-read either way: a
   * push changes it without moving the tip.
   */
  private async reconcileHistory(): Promise<void> {
    const runner = this.runner;
    if (!runner) return;
    const generation = this.configGeneration;
    const token = this.historyToken;
    const res = await runner.run(logArgs(1));
    if (
      generation !== this.configGeneration ||
      token !== this.historyToken
    ) {
      return;
    }
    if (!res.ok) {
      if (isEmptyHistoryMessage(res.message)) {
        if (this.commits.length > 0 || !this.historyEmpty) {
          this.resetHistory();
          this.historyEmpty = true;
          this.historyEnd = true;
          // A branch switch onto an unborn branch: no commit exists, so
          // a selected sha cannot either.
          if (this.selectedSha !== null) this.fallBackToUncommitted();
          this.render();
        }
      } else {
        this.historyError = res.message;
        this.render();
      }
      return;
    }
    const tip = parseLog(res.stdout)[0]?.sha ?? null;
    const loadedTip = this.commits[0]?.sha ?? null;
    if (tip !== loadedTip || this.commits.length === 0) {
      // keepRows: the stale list stays painted — with its selected row —
      // until the fresh page 1 replaces it, so a row stays selected
      // through the reload and through a reload that fails.
      this.resetHistory(true);
      this.render();
      void this.loadHistoryPage();
    } else if (this.historyError !== null) {
      // Same tip, rows still loaded: the list is valid — clearing the
      // error footer re-arms the sentinel; no need to throw away the
      // list and the user's scroll position.
      this.historyError = null;
      this.render();
    }
    void this.loadUnpushed();
  }

  private loadMoreHistory(): void {
    if (this.historyLoading || this.historyEnd || this.historyError !== null)
      return;
    const anchor = nextPageAnchor(this.historyAnchor, this.commits.length);
    if (anchor === null) return;
    void this.loadHistoryPage(anchor);
  }

  private async loadHistoryPage(anchor?: PageAnchor): Promise<void> {
    const runner = this.runner;
    if (!runner || this.historyLoading) return;
    const generation = this.configGeneration;
    const token = this.historyToken;
    this.historyLoading = true;
    const res = await runner.run(logArgs(HISTORY_PAGE_SIZE, anchor));
    if (
      generation !== this.configGeneration ||
      token !== this.historyToken
    ) {
      // A reset already reclaimed historyLoading; this page is orphaned.
      return;
    }
    this.historyLoading = false;
    if (!res.ok) {
      if (anchor === undefined && isEmptyHistoryMessage(res.message)) {
        // Only a FIRST page may mean "no commits yet". The same text on
        // an anchor page means the anchor sha itself is gone (rebase +
        // prune) — that is a moved tip, not an empty repo: start over.
        // Any stale keepRows list is wrong now — the repo has no
        // commits — so it clears with the fallback.
        this.commits = [];
        this.histScrollTop = 0;
        this.historyEmpty = true;
        this.historyEnd = true;
        if (this.selectedSha !== null) this.fallBackToUncommitted();
      } else if (isEmptyHistoryMessage(res.message)) {
        this.resetHistory(true);
        this.render();
        void this.loadHistoryPage();
        return;
      } else {
        // The stale keepRows list stays painted under the error footer:
        // a selected row remains on screen, and the next healthy probe
        // resets and reloads.
        this.historyError = res.message;
      }
      this.render();
      return;
    }
    const page = parseLogPage(res.stdout);
    // End detection counts RAW records: a page with one mangled record
    // still spanned a full window.
    if (page.records < HISTORY_PAGE_SIZE) this.historyEnd = true;
    // Page 1 REPLACES the list — after a keepRows reset the loaded rows
    // are the OLD tip's, and merging would interleave two histories.
    // Later pages extend the list they were requested against (the
    // token guard above already discarded cross-reset stragglers).
    this.commits =
      anchor === undefined
        ? page.commits
        : mergeCommits(this.commits, page.commits);
    if (anchor === undefined) {
      this.historyAnchor = this.commits[0]?.sha ?? null;
      // resetHistory kept the selection (a sha is immutable), but after
      // an amend or branch switch the sha may be ABSENT from the
      // reloaded list — fall back to the uncommitted row, which cannot
      // go missing. First page only: later pages merely append, and a
      // selection already in the list stays put.
      if (
        this.selectedSha !== null &&
        !this.commits.some((c) => c.sha === this.selectedSha)
      ) {
        this.fallBackToUncommitted();
      }
    }
    if (this.commits.length === 0) this.historyEmpty = true;
    this.render();
    if (anchor === undefined) void this.loadUnpushed();
  }

  /**
   * Re-read the unpushed set. No upstream → no badges: with nothing to
   * compare against, every local commit is trivially unpushed and
   * badging all rows would be noise; the header's "no upstream" note
   * carries that state. Failures (gone upstream) degrade to no badges.
   */
  private async loadUnpushed(): Promise<void> {
    const runner = this.runner;
    if (!runner) return;
    const generation = this.configGeneration;
    const token = this.historyToken;
    if (!this.status?.upstream) {
      if (this.unpushed.size > 0) {
        this.unpushed = new Set();
        this.render();
      }
      return;
    }
    const res = await runner.run(unpushedArgs());
    if (
      generation !== this.configGeneration ||
      token !== this.historyToken
    ) {
      return;
    }
    const next = res.ok ? parseRevList(res.stdout) : new Set<string>();
    const changed =
      next.size !== this.unpushed.size ||
      [...next].some((sha) => !this.unpushed.has(sha));
    this.unpushed = next;
    if (changed) this.render();
  }

  /**
   * The always-a-selected-row fallback, and the uncommitted row's click
   * path: selection moves to the always-present top row. The
   * commit-detail state clears with it so a later reselection of that
   * commit reloads fresh, and the diff pane follows the uncommitted
   * rail's own file selection.
   */
  private fallBackToUncommitted(): void {
    this.selectedSha = null;
    this.commitMessage = null;
    this.commitFiles = null;
    this.commitDetailError = null;
    this.selectedCommitFile = null;
    this.histFilesScrollTop = 0;
    if (this.selected) void this.loadDiff();
    else this.renderDiffPlaceholder("Select a file to see its changes.");
  }

  private selectUncommitted(): void {
    if (this.selectedSha === null) return;
    this.fallBackToUncommitted();
    this.render();
  }

  private selectCommit(sha: string): void {
    if (this.selectedSha === sha) {
      // Re-clicking the selected commit is the retry path for a failed
      // detail load; with detail present or in flight there is nothing
      // to do.
      if (this.commitDetailError !== null) {
        this.commitDetailError = null;
        this.render();
        void this.loadCommitDetail(sha);
      }
      return;
    }
    this.selectedSha = sha;
    this.commitMessage = null;
    this.commitFiles = null;
    this.commitDetailError = null;
    this.selectedCommitFile = null;
    // A different commit gets a fresh file list — its scroll starts at 0.
    this.histFilesScrollTop = 0;
    this.render();
    this.renderDiffPlaceholder("");
    void this.loadCommitDetail(sha);
  }

  /**
   * Message and file list for the selected commit, loaded per selection
   * (never in the list page). Guarded by the current selection, not a
   * token: a stale detail resolving after the user moved on must not
   * paint the wrong commit's files.
   */
  private async loadCommitDetail(sha: string): Promise<void> {
    const runner = this.runner;
    if (!runner) return;
    const generation = this.configGeneration;
    const [msgRes, filesRes] = await Promise.all([
      runner.run(showMessageArgs(sha)),
      runner.run(showNameStatusArgs(sha))
    ]);
    // Guarded by the CURRENT selection, not a token: a stale detail
    // resolving after the user moved on — including onto the uncommitted
    // row, which nulls selectedSha — must not paint the wrong commit's
    // files.
    if (generation !== this.configGeneration || this.selectedSha !== sha) {
      return;
    }
    if (!filesRes.ok) {
      this.commitDetailError = filesRes.message;
      this.render();
      return;
    }
    this.commitMessage = msgRes.ok ? showMessage(msgRes.stdout) : null;
    this.commitFiles = parseNameStatus(filesRes.stdout);
    // Auto-select the first file so the diff pane fills immediately —
    // the same list → file → diff rhythm as the uncommitted rail. The
    // first VISIBLE file in painted order (the tree, under this view's
    // folder state), not git's record order, so the highlight lands on
    // the top row rather than inside a collapsed `.obsidian/`; when
    // every file is inside a collapsed folder, the first file of the
    // fully expanded tree, so the diff still fills.
    const tree = buildTree(this.commitFiles);
    this.selectedCommitFile =
      firstPaintedFile(tree, this.folderOpenPredicate("commit", tree)) ??
      firstPaintedFile(tree, () => true);
    this.render();
    if (this.selectedCommitFile) {
      void this.loadCommitFileDiff(sha, this.selectedCommitFile);
    } else {
      // A merge commit with no first-parent changes: a real "no files"
      // state, not an empty box.
      this.renderDiffPlaceholder("This commit changed no files.");
    }
  }

  private selectCommitFile(file: CommitFile): void {
    const sha = this.selectedSha;
    if (sha === null) return;
    this.selectedCommitFile = file;
    this.render();
    void this.loadCommitFileDiff(sha, file);
  }

  private async loadCommitFileDiff(
    sha: string,
    file: CommitFile
  ): Promise<void> {
    const runner = this.runner;
    if (!this.diffEl || !runner) return;
    const token = ++this.diffToken;
    const res = await runner.run(showFileDiffArgs(sha, file.path, file.origPath));
    if (token !== this.diffToken || !this.diffEl) return;
    this.renderDiffResult(file.path, `${file.kind} · ${sha.slice(0, 7)}`, res);
  }

  private renderZone(
    container: HTMLElement,
    title: string,
    scope: Exclude<TreeScope, "commit">,
    items: FileChange[],
    zone: ZoneTree,
    action: RowAction,
    afterTitle?: (section: HTMLElement) => void
  ): void {
    // Each zone is its own bounded block so a variant can carry a
    // background tint — Staged reads as a distinct zone from the others
    // rather than one continuous list separated only by count labels.
    // afterTitle is how the staged zone hosts the commit bar above its
    // files.
    const section = container.createDiv({
      cls: `dgit-section dgit-section--${scope}`
    });
    section.createDiv({
      cls: "dgit-section-title",
      text: `${title} (${items.length})`
    });
    afterTitle?.(section);
    this.renderTree(
      section,
      zone.rows,
      scope,
      action,
      (parent, change, depth) => this.renderRow(parent, change, depth, action),
      // The path sets were derived from THIS zone's tree only: a
      // subtree spanning zones submits just the clicked zone's files.
      // Every painted folder node is in the map; the fallback is for
      // the type, not a reachable state.
      (node) => zone.pathSets.get(node.path) ?? []
    );
  }

  /**
   * Paint one tree's rows in painted order. The rows arrive already
   * flattened by paintedRows — collapsed subtrees absent — so painting
   * is one pass; the hover/focus previews attach afterwards from
   * previewTargets, which maps each folder row to itself plus every row
   * painted beneath it, so no wrapper element per subtree is needed and
   * a collapsed folder still previews on its own row. `pathsFor` is the
   * writable rails' own; the commit detail passes none and gets headers
   * without buttons.
   */
  private renderTree<T extends { path: string }>(
    container: HTMLElement,
    rows: TreeRow<T>[],
    scope: TreeScope,
    action: RowAction,
    renderFile: (container: HTMLElement, file: T, depth: number) => HTMLElement,
    pathsFor?: (node: TreeNode<T>) => string[]
  ): void {
    const els: HTMLElement[] = [];
    const buttons = new Map<number, HTMLElement>();
    rows.forEach((row, i) => {
      if (row.kind === "file") {
        els.push(renderFile(container, row.file, row.depth));
        return;
      }
      const painted = this.renderFolderRow(
        container,
        row,
        scope,
        action,
        pathsFor ? pathsFor(row.node) : undefined
      );
      els.push(painted.row);
      if (painted.button) buttons.set(i, painted.button);
    });
    if (action === "none" || buttons.size === 0) return;
    for (const [i, indices] of previewTargets(rows)) {
      const btn = buttons.get(i);
      if (!btn) continue;
      const targets = indices.map((idx) => els[idx]);
      this.attachPreview(btn, action, () => targets);
    }
  }

  /**
   * A folder row: a disclosure toggle, the folder's label (a compressed
   * run reads `a/b/c`), and — when the rail is writable — its own
   * stage/unstage button. The button acts on the folder's whole subtree
   * WITHIN ITS ZONE, via the zone's subtreePathSets entry for the node's
   * deepest path, so a compressed row acts on the run's deepest
   * directory. The repo-root row ("/") is no exception: it sweeps its
   * ENTIRE ZONE, which gives a one-click sweep on the surface that
   * already existed rather than a new control. The zone boundary still
   * holds: `/` never reaches another zone's files. Its LABEL moved with
   * its behaviour; "at the repository root" described the old
   * root-level-only set and would now be a lie about the
   * widest-blast-radius button in the pane. The commit-detail rail
   * reuses the row with action "none" (and so no path set): the tree is
   * universal, buttons are not.
   *
   * Clicking anywhere on the row except the action button toggles it;
   * the chevron is a real button so the toggle is reachable by Tab and
   * Enter, and its aria-expanded tells assistive tech the state.
   *
   * Returns the row and its action button (if any); renderTree wires
   * the button's hover/focus preview once every row is painted, over
   * this row and the rows under it — only in this zone, because the
   * rows of another zone live in another tree.
   */
  private renderFolderRow<T extends { path: string }>(
    container: HTMLElement,
    row: { node: TreeNode<T>; depth: number; open: boolean },
    scope: TreeScope,
    action: RowAction,
    paths: string[] | undefined
  ): { row: HTMLElement; button: HTMLElement | null } {
    const { node, depth, open } = row;
    const isRoot = node.path === "";
    const shown = isRoot ? "/" : node.label;
    const header = container.createDiv({ cls: "dgit-folder" });
    header.setCssProps({ "--dgit-depth": String(depth) });
    if (
      scope !== "commit" &&
      sameCursor(this.cursor, { kind: "folder", zone: scope, path: node.path })
    ) {
      // The keyboard cursor: the accent bar while the rail has focus,
      // and the element to scroll into view after a move. Never in the
      // commit detail, whose rows the cursor does not walk.
      header.addClass("is-cursor");
      this.cursorRowEl = header;
    }
    // Open/closed state is carried by aria-expanded and the chevron; no
    // state class.
    const toggle = header.createEl("button", {
      cls: "dgit-folder-toggle clickable-icon",
      attr: {
        "aria-expanded": open ? "true" : "false",
        "aria-label": `${open ? "Collapse" : "Expand"} ${
          isRoot ? "repository root" : shown
        }`
      }
    });
    setIcon(toggle, open ? "chevron-down" : "chevron-right");
    header.createSpan({
      cls: "dgit-folder-name",
      text: shown,
      title: isRoot ? "Repository root" : node.path
    });
    // The toggle button's own click bubbles here; one handler, one
    // toggle. The action button stops propagation so it never toggles.
    header.addEventListener("click", () =>
      this.toggleFolder(scope, node, open)
    );
    if (action === "none" || paths === undefined) {
      return { row: header, button: null };
    }
    const where = isRoot ? "in this repository" : `under ${node.path}`;
    const label =
      action === "stage"
        ? `Stage all files ${where}`
        : `Unstage all files ${where}`;
    const btn = header.createEl("button", {
      cls: `dgit-action dgit-action--${action} clickable-icon`,
      attr: { "aria-label": label, title: label }
    });
    setIcon(btn, action === "stage" ? "plus" : "minus");
    btn.addEventListener("click", (evt) => {
      evt.stopPropagation();
      this.runPathsWrite(action === "stage" ? "Stage" : "Unstage", paths);
    });
    return { row: header, button: btn };
  }

  /**
   * The hover/focus preview: while the pointer is over a stage/unstage
   * button — or the button holds keyboard focus (`:focus-visible`
   * parity, checked at focus time so a mouse click's transient focus
   * does not paint one) — the rows that click will submit carry the
   * action's tint class: a file's own row, or a folder's own row plus
   * everything painted under it (previewTargets). A class toggled from
   * here rather than CSS alone because a folder's rows are siblings
   * painted after it, not descendants of its button, and the file case
   * takes the same path so the two cannot drift.
   */
  private attachPreview(
    btn: HTMLElement,
    action: "stage" | "unstage",
    targets: () => HTMLElement[]
  ): void {
    const cls = `dgit-preview--${action}`;
    // Pointer and keyboard each own their own flag, and the tint shows
    // while EITHER holds: a focus moving away must not clear a preview
    // the pointer still owns, nor the pointer leaving one that focus
    // still owns.
    let hovered = false;
    let focused = false;
    const apply = () => {
      const on = hovered || focused;
      for (const el of targets()) el.toggleClass(cls, on);
    };
    btn.addEventListener("mouseenter", () => {
      hovered = true;
      apply();
    });
    btn.addEventListener("mouseleave", () => {
      hovered = false;
      apply();
    });
    btn.addEventListener("focus", () => {
      focused = btn.matches(":focus-visible");
      apply();
    });
    btn.addEventListener("blur", () => {
      focused = false;
      apply();
    });
  }

  private renderRow(
    container: HTMLElement,
    change: FileChange,
    depth: number,
    action: RowAction
  ): HTMLElement {
    const selected = this.selected !== null && sameRow(this.selected, change);
    // No role="option" and no activedescendant bookkeeping: these rows
    // live in the detail rail's labelled group, not in the list rail's
    // listbox.
    const row = container.createDiv({ cls: "dgit-row" });
    row.setCssProps({ "--dgit-depth": String(depth) });
    if (selected) {
      row.addClass("is-selected");
      // Remembered so the Menu key can anchor the context menu at it.
      this.selectedFileRowEl = row;
    }
    if (
      sameCursor(this.cursor, {
        kind: "file",
        area: change.area,
        path: change.path
      })
    ) {
      row.addClass("is-cursor");
      this.cursorRowEl = row;
    }
    row.createSpan({
      cls: `dgit-badge dgit-badge--${change.kind}`,
      text: KIND_BADGES[change.kind]
    });
    row.createSpan({
      cls: "dgit-path",
      text: rowLabel(change),
      title: rowTooltip(change)
    });
    if (rowOpenable(change)) {
      // The row's "Open note" button: the context menu's own action,
      // surfaced — same rule (rowOpenable, defined through the menu
      // table) and the same openNote behind the click, so the icon and
      // the menu item cannot disagree about a row. No vault test: a row
      // outside the index still opens, by the OS.
      this.renderOpenButton(row, change.path);
    }
    if (action !== "none") {
      const btn = row.createEl("button", {
        cls: `dgit-action dgit-action--${action} clickable-icon`,
        attr: {
          "aria-label": action === "stage" ? "Stage file" : "Unstage file"
        }
      });
      setIcon(btn, action === "stage" ? "plus" : "minus");
      btn.addEventListener("click", (evt) => {
        evt.stopPropagation();
        this.runWrite(action === "stage" ? "Stage" : "Unstage", change);
      });
      // A file button previews its own row.
      this.attachPreview(btn, action, () => [row]);
    }
    row.addEventListener("click", () => {
      this.selectRow({ area: change.area, path: change.path });
    });
    // Right-click selects the row FIRST, so the menu's target is the row
    // the diff pane shows — the pane live-refreshes, and a menu acting on
    // an unselected row would act on something the user is not looking
    // at. The captured `change` (not a re-read of this.selected) is what
    // every menu action uses.
    row.addEventListener("contextmenu", (evt: MouseEvent) => {
      evt.preventDefault();
      if (!sameRow(this.selected, change)) {
        this.selectRow({ area: change.area, path: change.path });
      }
      this.showRowMenu(change, { x: evt.clientX, y: evt.clientY });
    });
    return row;
  }

  /**
   * The inline "Open note" button, appended to a file row — a
   * working-tree row or a commit-detail row, each having already decided
   * by its own rule that the row is openable. One creation site so the
   * two rows cannot drift, and so tests/styles.test.ts can pin that the
   * button is created INSIDE the `.dgit-row` the CSS positions it
   * against. CSS reveals it on row hover or its own keyboard focus,
   * never at rest (the label has ~54px at depth 4 of the 180px floor).
   * It opens the note and does NOTHING else: propagation stops so the
   * row's click cannot select it, the cursor and the diff are untouched,
   * and it gets no hover preview — it stages nothing, so it must not
   * tint the row as though it did.
   */
  private renderOpenButton(row: HTMLElement, path: string): void {
    const open = row.createEl("button", {
      cls: "dgit-action dgit-open clickable-icon",
      attr: { "aria-label": "Open note", title: "Open note" }
    });
    setIcon(open, "file-text");
    open.addEventListener("click", (evt) => {
      evt.stopPropagation();
      this.openNote(path);
    });
  }

  /**
   * The row context menu: open note / reset / remove, built from pure
   * per-kind descriptors. One code path with two entrances — the mouse
   * (contextmenu) and the keyboard (Menu key / Shift+F10) — so the two
   * cannot drift. An empty descriptor list shows nothing rather than a
   * dead menu; the boolean says which happened, so the keyboard entrance
   * can leave the key unconsumed when no menu appeared.
   *
   * NO ROW KIND PRODUCES AN EMPTY LIST TODAY. The staged deletion was
   * the last one, until it gained Reset.
   *
   * ONE ROW STILL PRODUCES AN EMPTY LIST, and it is not a row *kind*:
   * a deletion, staged or unstaged, with something untracked at its path
   * or at a parent folder. Restoring it would overwrite or delete that
   * and send nothing to any trash, so the item is withheld and the menu
   * does not open — an empty popup would be worse, and a modal
   * explaining why the only item cannot be used would be worse still.
   * That is why `this.status` is handed to `rowMenuItems` alongside the
   * row: the collision is a fact about the whole status model (a `D `
   * row and a `??` row for one path), not about the `FileChange` this
   * method receives.
   *
   * `this.recreatedPaths` rides with it because `status` is NOT enough:
   * when the recreated path is `.gitignore`d, git emits the
   * staged-deletion row and no `?` row at all, so the status model is
   * silent about a collision that is really there. That second source
   * is filled by `probeDeletions()` during the refresh — which is
   * why this method can stay synchronous and still be right.
   */
  private showRowMenu(
    change: FileChange,
    pos: { x: number; y: number }
  ): boolean {
    const items = rowMenuItems(change, this.status, this.recreatedPaths);
    if (items.length === 0) return false;
    const menu = new Menu();
    for (const item of items) {
      menu.addItem((mi) =>
        mi
          .setTitle(item.title)
          .setIcon(item.icon)
          .onClick(() => this.runRowAction(item, change))
      );
    }
    menu.showAtPosition(pos);
    return true;
  }

  /**
   * Map a repo-relative path into the vault, or null when it lies
   * outside. No longer an availability gate: a null here — or a
   * mapped path Obsidian never indexed, which this cannot distinguish
   * — now selects the Electron mechanism for open/remove instead of
   * hiding them. Takes the bare path because every entrance has one:
   * a working-tree `FileChange`, a `CommitFile`, the diff header's
   * string.
   */
  private vaultPathOf(path: string): string | null {
    return vaultRelativePath(this.vaultBasePath(), this.repoRoot, path);
  }

  /** The vault's filesystem base, or null off-desktop (no mapping). */
  private vaultBasePath(): string | null {
    const adapter = this.app.vault.adapter;
    return adapter instanceof FileSystemAdapter ? adapter.getBasePath() : null;
  }

  /**
   * The ABSOLUTE filesystem path of a repo-relative one — what the
   * Electron `shell` fallbacks take and what existsOnDisk asks about.
   * Rows are repo-relative, so this is the repo root joined with the
   * row path; null before reconfigure() has resolved a root, which is
   * the same "nothing to act on" state every other write path already
   * checks.
   */
  private absolutePathOf(path: string): string | null {
    const root = this.repoRoot;
    if (root === null) return null;
    const nodePath = require("node:path") as typeof import("node:path");
    return nodePath.join(root, path);
  }

  /**
   * Is anything in the way of restoring this row — ANYWHERE ALONG THE
   * PATH THE RESTORE WRITES, not only at its leaf.
   *
   * THE QUESTION GIT CANNOT ANSWER. Every git-side comparison in this
   * guard is exact, including git's own pathspec matching under
   * `GIT_LITERAL_PATHSPECS=1`. On a case-insensitive volume — the macOS
   * default, and this repository's own `core.ignorecase=true` — a
   * case-only recreation (`git rm Readme.md`, then create `readme.md`)
   * is the same inode and WILL be clobbered, while `ls-files --others --
   * Readme.md` returns empty and `status.untracked` carries a path that
   * fails `===`. So the execution-time git probe runs live, at the right
   * moment, and still answers `"clear"`. An `lstat` does not: the volume
   * resolves the name in its own case semantics, which is the same
   * resolution the restore's own `open()` will perform.
   *
   * AND IT WALKS THE ANCESTORS. `git restore --worktree` does not only
   * write the leaf: it creates every missing ancestor with `force`, and
   * `create_directories()` in git's `entry.c` UNLINKS whatever is in the
   * way on `EEXIST` before retrying the mkdir. With a staged deletion at
   * `notes/a.md` and an untracked FILE at `notes`, an earlier version of
   * this method `lstat`ed only `notes/a.md`, got `ENOTDIR`, and mapped it
   * to `absent` on the reasoning "nothing can be at our path" — true, and
   * beside the point, because the clobber is one level up. The restore
   * ran and the user's file was gone. So the walk runs
   * `restoreTouchedPaths` root-most-first and applies the invariant per
   * component:
   *
   * - An ANCESTOR that is a DIRECTORY is fine, and is the normal case —
   *   git walks into it. **Refusing here would break the feature**, so
   *   this is the one branch that continues rather than reporting.
   * - An ANCESTOR that is anything else — a file, or a symlink of ANY
   *   kind, since `lstat` does not follow and git unlinks either — is in
   *   the way, and is reported with ITS OWN path so `refusalNotice` can
   *   name what the user must actually move.
   * - The LEAF is in the way if anything at all is there.
   *
   * `lstatSync`, NOT `existsSync`/`statSync`. Both of the latter follow
   * symlinks, so a DANGLING symlink at the path reports "nothing here"
   * — while still occupying the path the restore would write through.
   * At an ancestor the difference is sharper still: a symlink to a real
   * directory would `stat` as a directory and read as the safe normal
   * case, when git will in fact unlink it.
   *
   * FAILS CLOSED, the same rule as the git probe. Only ENOENT means
   * "nothing here" for a component. ENOTDIR can still be seen at the
   * LEAF when a race changes a component under the walk; it is treated as
   * `present` rather than `absent`, because it means a parent is not a
   * directory, which is precisely the ancestor hazard. Every other errno
   * — EACCES on the parent, EIO, ELOOP — and every non-Error throw
   * becomes `"error"`, which `occupancyVerdict` turns into `"unknown"`
   * and the caller refuses on. A null `repoRoot` or an unavailable
   * `require` is an error too: "we could not look" must never be reported
   * as "nothing is there".
   *
   * The on-disk SPELLING comes from the parent directory listing, and
   * only when it differs from what we asked for. That is the case-only
   * collision, and `refusalNotice` needs the real name because telling a
   * user "Readme.md is in the way" when their file is `readme.md` names
   * a path they never created. The decidable half is `respellFromEntries`
   * in `menu.ts`; a readdir failure is not fatal here — we already know
   * something is present, so we fall back to the requested spelling and
   * still refuse.
   */
  private fsOccupancy(change: FileChange): FsOccupancy {
    const root = this.repoRoot;
    if (root === null) return { kind: "error" };
    try {
      if (typeof require !== "function") return { kind: "error" };
      const fs = require("node:fs") as typeof import("node:fs");
      const nodePath = require("node:path") as typeof import("node:path");
      const touched = restoreTouchedPaths(change.path);
      if (touched.length === 0) return { kind: "error" };
      for (const rel of touched) {
        const isLeaf = rel === change.path;
        const absolute = nodePath.join(root, rel);
        let stat: import("node:fs").Stats;
        try {
          stat = fs.lstatSync(absolute);
        } catch (err) {
          const code = (err as { code?: string } | null)?.code;
          // ENOENT: nothing here. For an ancestor that also means every
          // component below it is absent, so the walk is done and the
          // path is clear.
          if (code === "ENOENT") return { kind: "absent" };
          // ENOTDIR at the leaf means a component above it stopped being
          // a directory since we looked — report PRESENT, never absent.
          if (code === "ENOTDIR" && isLeaf) {
            return {
              kind: "present",
              onDisk: rel,
              role: "ancestor"
            };
          }
          return { kind: "error" };
        }
        if (!isLeaf && stat.isDirectory()) continue;
        return {
          kind: "present",
          onDisk: this.onDiskSpelling(fs, nodePath, root, rel),
          role: isLeaf ? "leaf" : "ancestor"
        };
      }
      return { kind: "absent" };
    } catch {
      return { kind: "error" };
    }
  }

  /**
   * Is there an ordinary DIRECTORY (not a symlink to one) at this
   * repo-relative path right now? `lstat`, so a symlink reads false.
   * Every failure — no repo root, no `node:fs`, ENOENT, EACCES — reads
   * false, which keeps the path in the probe (`probePathspecs`): only a
   * positive answer may drop it.
   */
  private isDirectoryOnDisk(rel: string): boolean {
    const root = this.repoRoot;
    if (root === null) return false;
    try {
      if (typeof require !== "function") return false;
      const fs = require("node:fs") as typeof import("node:fs");
      const nodePath = require("node:path") as typeof import("node:path");
      return fs.lstatSync(nodePath.join(root, rel)).isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * Whether this row's own entry is on disk right now, where git will
   * look for it: every ancestor an ordinary DIRECTORY (`lstat`, so a
   * symlinked parent fails — `checkout --` would replace that symlink
   * with a real folder), and SOMETHING at the leaf. The leaf may be a
   * file, a symlink, or a directory: on a row that is not deleted, a
   * directory at the leaf is a submodule, whose Reset must keep working.
   * Any failure reads false, which sends `runReset` through the
   * collision check rather than around it.
   */
  private ownEntryOnDisk(rel: string): boolean {
    const root = this.repoRoot;
    if (root === null) return false;
    try {
      if (typeof require !== "function") return false;
      const fs = require("node:fs") as typeof import("node:fs");
      const nodePath = require("node:path") as typeof import("node:path");
      const touched = restoreTouchedPaths(rel);
      if (touched.length === 0) return false;
      for (const p of touched) {
        const stat = fs.lstatSync(nodePath.join(root, p));
        if (p !== rel && !stat.isDirectory()) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * A repo-relative path respelled as the directory entry spells it —
   * the I/O half only. The decision is `respellFromEntries` in
   * `menu.ts`, which is pure and table-tested; this does the
   * `readdir` and hands it over.
   */
  private onDiskSpelling(
    fs: typeof import("node:fs"),
    nodePath: typeof import("node:path"),
    root: string,
    rel: string
  ): string {
    try {
      const absolute = nodePath.join(root, rel);
      const entries = fs.readdirSync(nodePath.dirname(absolute));
      return respellFromEntries(rel, entries);
    } catch {
      return rel;
    }
  }

  /**
   * The verdict that AUTHORISES the destructive restore: the git probe
   * and the filesystem walk, combined fail-closed (`combineVerdicts`).
   *
   * Both run over the SAME path set — every path the restore may write
   * (`restoreTouchedPaths`) — and the asymmetry between them is NOT the
   * ignored case. This comment used to say the probe covered an ignored
   * recreation the filesystem could not see; that is false. `lstat` sees
   * an occupied leaf whether or not the path is `.gitignore`d — ignore
   * rules are a git concept and have no bearing on whether a directory
   * entry exists.
   *
   * WHAT EACH ONE ACTUALLY CONTRIBUTES:
   *
   * - The FILESYSTEM WALK is the one with a signal nothing else has: a
   *   CASE-ONLY occupant, at the leaf or at an ancestor. git's pathspec
   *   match is exact even for ancestors, so `ls-files --others -z --
   *   Notes Notes/a.md` returns EMPTY with a file sitting at `notes`,
   *   while `lstat("Notes")` succeeds and reports a non-directory. Only
   *   the walk refuses there — measured, and pinned by
   *   `tests/runner.test.ts`, *BOTH signals are load-bearing*.
   * - The GIT PROBE is kept for two narrower reasons, neither of them a
   *   filesystem blind spot. It states the directory-at-the-leaf rule
   *   EXPLICITLY (`collidesWithProbe`'s `path/` prefix test) rather than
   *   inferring it from a stat mode, and it is what gives `"collided"`
   *   its distinct, more specific Notice — the original refusal message,
   *   naming a path git reports rather than one the walk respelled. It
   *   is also the source that historically found the ignored case, which
   *   is why the ignored framing stuck.
   *
   * So the honest statement of the pair is: the walk is load-bearing for
   * correctness, the probe for specificity and for an explicit rule, and
   * combining them fail-closed is cheaper than arguing either away.
   * `docs/architecture.md`, *Two signals: git and the filesystem*,
   * states this correctly and is the reference.
   *
   * If EITHER is inconclusive the result is `"unknown"` and
   * the caller refuses — an undetermined answer on the one command in
   * this pane that destroys an uncommitted file with no trash must never
   * read as safe.
   *
   * Returns WHAT IS IN THE WAY alongside the verdict, and whether it is
   * the leaf or an ancestor, so the Notice can name the path the user can
   * actually find. git's answer is preferred when both fire, matching
   * `combineVerdicts`' own precedence.
   */
  private async collisionVerdictFor(
    change: FileChange,
    runner: GitRunner
  ): Promise<{
    verdict: CollisionVerdict;
    blocking: string;
    role: "leaf" | "ancestor";
  }> {
    // EVERY path the restore may write that could be in the way: the
    // leaf, and each ancestor that is not an ordinary directory
    // (`probePathspecs`). Single-path here by construction — this runs
    // for ONE action, so it has none of the fan-out the refresh probe
    // had to batch away.
    const probe = await runner.run(
      worktreeCollisionProbeArgs(
        probePathspecs(change.path, (p) => this.isDirectoryOnDisk(p))
      )
    );
    const fromGit = probeVerdictFor(change.path, probe);
    const occupancy = this.fsOccupancy(change);
    const fromFs = occupancyVerdict(occupancy);
    const verdict = combineVerdicts(fromGit.verdict, fromFs);
    // The naming follows the verdict that WON, so the message and the
    // decision cannot describe different obstructions.
    if (verdict === "collided" && fromGit.blocking !== null) {
      return {
        verdict,
        blocking: fromGit.blocking,
        role: fromGit.blocking === change.path ? "leaf" : "ancestor"
      };
    }
    if (occupancy.kind === "present") {
      return { verdict, blocking: occupancy.onDisk, role: occupancy.role };
    }
    return { verdict, blocking: change.path, role: "leaf" };
  }

  /**
   * Whether anything sits at a repo-relative path on disk RIGHT NOW —
   * the open-note button's availability test on the two surfaces whose
   * row kind cannot answer it: commit-detail rows, which describe a file
   * as it was in a commit, and the diff header, which paints for commit
   * diffs too. EXISTENCE, not vault membership. "Obsidian has not
   * indexed it" is a mechanism question openNote answers with the OS
   * handler; "it is gone" is a real absence and the one case that gets
   * no icon rather than a dead one. Asked of the filesystem because
   * nothing else can answer it: the vault index cannot see a file it
   * does not hold, and `git status` says nothing about a commit's files.
   * Resolved at paint time, never cached — one stat per row, and the
   * click re-resolves through openNote anyway. A read, not a write; the
   * plugin is `isDesktopOnly`, so `node:fs` is always there
   * (watcher.ts).
   */
  private existsOnDisk(path: string): boolean {
    const absolute = this.absolutePathOf(path);
    if (absolute === null) return false;
    const fs = require("node:fs") as typeof import("node:fs");
    return fs.existsSync(absolute);
  }

  /**
   * The Obsidian vault ENTRY behind a repo-relative path, or null when
   * Obsidian does not index it — the mechanism switch for open/remove
   * (`docs/architecture.md`, *The mechanism switch*). Two ways to land
   * on null and they are deliberately the same answer: the path may fall
   * outside the vault entirely, or it may sit inside it and simply not
   * be in the file index (`.obsidian/**` without `show-hidden-files`).
   * Obsidian cannot represent either, so both take the Electron path.
   *
   * Deliberately a `TAbstractFile` and NOT narrowed to `TFile` — the two
   * actions need different amounts of narrowing and each does its own.
   * `fileManager.trashFile` takes a `TAbstractFile`, so Remove works on
   * anything Obsidian indexes; narrowing here would silently route an
   * indexed non-`TFile` entry to the SYSTEM trash, bypassing the vault
   * trash policy for a path Obsidian does index. `git status` emits file
   * paths, so that is not a reachable row today — but the dispatch
   * should be correct on purpose rather than by accident.
   */
  private indexedEntryAt(path: string): TAbstractFile | null {
    const rel = this.vaultPathOf(path);
    if (rel === null) return null;
    return this.app.vault.getAbstractFileByPath(rel);
  }

  /**
   * The same lookup narrowed for OPEN, which is the action that really
   * does need a `TFile`: `workspace.openFile` takes nothing else. A
   * non-`TFile` entry degrades to the Electron `shell.openPath`
   * fallback, the same branch an unindexed row takes.
   */
  private indexedFileAt(path: string): TFile | null {
    const entry = this.indexedEntryAt(path);
    return entry instanceof TFile ? entry : null;
  }

  /**
   * Electron's `shell`, or null where the require fails. Lazy and
   * guarded in the house style (as in watcher.ts): the plugin is
   * `isDesktopOnly` so this should always succeed, but a throw out of a
   * menu click would take the view down, and a Notice is a strictly
   * better failure. `electron` is an esbuild external — the host
   * supplies it at runtime and it is deliberately not a package
   * dependency, hence the local shape above rather than @types/electron.
   */
  private electronShell(): ElectronShell | null {
    try {
      if (typeof require !== "function") return null;
      const { shell } = require("electron") as { shell?: ElectronShell };
      return shell ?? null;
    } catch {
      return null;
    }
  }

  private runRowAction(item: RowMenuItem, change: FileChange): void {
    if (item.action === "open") {
      this.openNote(change.path);
      return;
    }
    // A STAGED DELETION restores through git and nothing else. It is the
    // one row kind with NO FILE OF ITS OWN ON DISK, so it must not reach
    // the vault/Electron dispatch at ALL — not `runTrash`, and not even the
    // `indexedEntryFor` lookup below, whose only job is to pick which trash
    // the modal names. There is no trash in this reset. If something IS at
    // the path it is the collision, not this row's file, and a lookup that
    // answers about it is worse than useless: this reset deletes nothing,
    // so nothing here may be routed to a trash. Handled before that lookup
    // rather than inside the callback, so the short-circuit is structural
    // rather than something a later edit to the branch below could undo.
    // `indexed` is passed false only because the signature wants a boolean;
    // confirmCopy's staged-deletion case ignores it, and tests/menu.test.ts
    // pins that it is indexing-independent.
    if (isStagedDeletion(change)) {
      // RE-CHECKED at click time, not only at menu-build time. The pane
      // live-refreshes, so the user can recreate the file — or a tool
      // can — between the right-click that built this menu and the click
      // that fires it, and `rowMenuItems` decided against a status that
      // is by then stale. Refusing here costs one array scan and closes
      // the window in which the modal would describe its check to a user
      // on a row already known to be collided. That sentence once read
      // "Nothing is discarded.", and later promised a cancellation; it
      // now describes the check rather than promising any outcome.
      //
      // THE TEXT COMES FROM `refusalNotice`, NOT FROM HERE. This site
      // used to hand-write the string and the confirm callback below
      // hand-wrote a TRUNCATED copy that dropped the "Move it aside
      // first" remedy — the drift the helper was written to prevent, in
      // the same commit that added the helper. These two sites know the
      // verdict is `"collided"` by construction: `resetCollides`
      // is exactly the cached reading of "git reports something at this
      // path".
      if (resetCollides(change, this.status, this.recreatedPaths)) {
        const message = refusalNotice(change.path, "collided");
        if (message !== null) new Notice(message);
        return;
      }
      new ConfirmModal(this.app, confirmCopy("reset", change, false), () => {
        // Checked a THIRD time, inside the confirm callback: the modal
        // can sit open across any number of refreshes. Same reasoning,
        // and the last point at which refusing is still free.
        //
        // STILL NOT THE GUARD, and this callback's synchronous contract
        // is therefore not a problem. It reads cached state, so it
        // cannot see a recreation that happened after the last refresh —
        // but it does not have to: the check that decides runs LIVE
        // inside `runRestoreStagedDeletion`'s queued write, which is
        // already async and sits after this callback returns. Making
        // this callback async would only move an early check slightly
        // later; it would not close the window, because the write still
        // waits in the queue afterwards. The modal contract stays sync.
        if (resetCollides(change, this.status, this.recreatedPaths)) {
          const message = refusalNotice(change.path, "collided");
          if (message !== null) new Notice(message);
          return;
        }
        this.runRestoreStagedDeletion(change);
      }).open();
      return;
    }
    // Both destructive actions confirm, each with its own copy built
    // from the captured change — a refresh under the open dialog cannot
    // retarget it.
    // `indexed` only picks the modal's wording — which trash the file
    // lands in. The actual mechanism is re-resolved at execute time
    // inside runTrash, so a file that becomes (un)indexed under the open
    // dialog still gets trashed by whatever works then. Asked of the
    // ENTRY, not the narrowed file, so the wording matches the branch
    // runTrash will actually take.
    //
    // A Reset that brings back a missing file — an UNSTAGED deletion, or
    // a staged row whose working file was deleted (`AD`) — gets the same
    // cached refusals as the staged deletion above, at click time and
    // again at confirm time (issue #1). `resetCollides` is false for
    // every other row, so this costs them nothing. Neither check is the
    // guard; `runReset` runs the live one inside the queued write.
    const collided = (): boolean => {
      if (item.action !== "reset") return false;
      if (!resetCollides(change, this.status, this.recreatedPaths)) {
        return false;
      }
      const message = refusalNotice(change.path, "collided");
      if (message !== null) new Notice(message);
      return true;
    };
    if (collided()) return;
    const indexed = this.indexedEntryAt(change.path) !== null;
    new ConfirmModal(this.app, confirmCopy(item.action, change, indexed), () => {
      if (collided()) return;
      if (item.action === "remove" || resetKind(change) === "trash") {
        this.runTrash(item.action === "remove" ? "Remove" : "Reset", change);
      } else {
        this.runReset(change);
      }
    }).open();
  }

  /**
   * Open the file at a repo-relative path — the ONE implementation
   * behind every entrance: the row menu's "Open note", the inline row
   * buttons and the diff header's. It takes the path because that is
   * what all of them have (a `FileChange`, a `CommitFile`, a bare header
   * string) and all the decision needs. Indexed files open in a tab
   * exactly as before; everything else hands the absolute path to the OS
   * (the pane shows you the file, the OS decides how). Obsidian
   * genuinely cannot render a file it has not indexed, so the choice was
   * between the system handler and no Open at all. The mechanism is
   * chosen HERE and nowhere else, and so is the failure Notice — an
   * entrance that forked its own copy could drift from the menu.
   */
  private openNote(path: string): void {
    const file = this.indexedFileAt(path);
    if (file !== null) {
      void this.app.workspace.getLeaf("tab").openFile(file);
      return;
    }
    const absolute = this.absolutePathOf(path);
    const shell = absolute === null ? null : this.electronShell();
    if (absolute === null || shell === null) {
      new Notice(`Could not open ${path}.`);
      return;
    }
    // shell.openPath RESOLVES with a non-empty error string on failure
    // rather than rejecting (no handler, file gone) — the empty string
    // is success. Catching alone would silently swallow every real
    // failure.
    void shell
      .openPath(absolute)
      .then((error: string) => {
        if (error) new Notice(`Could not open ${path} — ${error}`);
      })
      .catch((err: unknown) => {
        new Notice(`Could not open ${path} — ${String(err)}`);
      });
  }

  /**
   * Reset a tracked row: restore the file from the index.
   *
   * When that brings back a MISSING file — an unstaged deletion, or a
   * staged row whose working file was deleted (`AD`) — `checkout --`
   * writes paths the row does not own: the leaf, and any parent folder
   * it has to create, unlinking whatever untracked file or folder is in
   * the way (issue #1). So that case runs the same live check as the
   * staged deletion's restore (`refuseUnlessClear`), inside the queued
   * write, immediately before the command. Every other row restores a
   * file that is already there, and runs exactly as before.
   *
   * WHICH CASE THIS IS IS DECIDED LIVE, from the filesystem, not from the
   * cached status: a deleted row is always checked, and any other row is
   * checked unless its own entry is on disk right now (`ownEntryOnDisk`).
   * A status-based choice would miss a file deleted, and a file put
   * where its folder was, after the last refresh — the reset would then
   * run unchecked. `resetRecreatesFile` is the same question asked of
   * the status, for the menu, which has no other source.
   */
  private runReset(change: FileChange): void {
    const runner = this.runner;
    const generation = this.configGeneration;
    if (!runner) return;
    void this.writes.run(() =>
      executeCapturedWrite(
        generation,
        () => this.configGeneration,
        async () => {
          const recreates =
            change.kind === "deleted" || !this.ownEntryOnDisk(change.path);
          if (recreates && (await this.refuseUnlessClear(change, runner))) {
            return;
          }
          const res = await runner.run(resetArgs(change.path));
          if (!res.ok) new Notice(`Reset failed: ${res.message}`);
          this.scheduler.trigger();
        },
        () =>
          new Notice("Git write cancelled because the repository changed.")
      )
    );
  }

  /**
   * Reset a STAGED DELETION: restore the file from HEAD into both the
   * index and the working tree. A PURE GIT operation — the row has no
   * file of its own on disk, so there is nothing to look up in the
   * vault, nothing to trash, and no Electron branch. (Anything that IS
   * at the path is the collision this function probes for below and
   * refuses; it is never trashed.) The shape is runReset's exactly: the
   * same write queue, the same `executeCapturedWrite` generation guard,
   * the same Notice-and-refresh on failure.
   *
   * ONE command, not `restore --staged` then `checkout --`: a two-step
   * sequence can fail between its halves and leave the deletion
   * unstaged with the file still gone — a state the user did not ask
   * for and would have to understand to recover from. There is
   * deliberately no half-applied-state handling here because there is
   * no window in which to half-apply.
   *
   * THE COLLISION CHECK THAT ACTUALLY DECIDES LIVES HERE, INSIDE THE
   * QUEUED WRITE, IMMEDIATELY BEFORE THE DESTRUCTIVE COMMAND. Every
   * earlier check — `rowMenuItems()` at menu-build time,
   * `runRowAction()` at click time, the confirm callback — evaluates
   * against CACHED `status`/`recreatedPaths` and all three fire BEFORE
   * this function is even called. A file recreated after the last
   * refresh (while the modal sat open, or while this write waited behind
   * other writes in the queue) is invisible to all of them, and each
   * earlier check closed a different door onto the same room.
   *
   * So this one runs the probe LIVE, at execution time, after the queue
   * has drained ahead of it, and does not consult `recreatedPaths` at
   * all. The ANCESTOR WALK RUNS HERE TOO — it is one check over every
   * path the restore may write, not a leaf check with a step bolted on.
   *
   * THE REMAINING GAP IS THE PROCESS-LEVEL RACE, AND ONLY THAT. The
   * probe and the restore are two `execFile` spawns, so a file created
   * in the milliseconds between them is still destroyed; closing that
   * absolutely would mean abandoning `restore --worktree`. It is narrow
   * — it needs a concurrent writer hitting that window — and EVERY
   * earlier gap found in this guard was wider than it and was not it:
   * each needed no race at all. Stated as a residual rather than as "no
   * gap", because a confident claim the code does not support is what
   * this hazard was repeatedly described under.
   *
   * THE EARLIER CHECKS STAY, AS CHEAP FRONT-ENDS AND NOT AS THE GUARD.
   * They cost an array scan, they give the MENU its right shape (a
   * collided row offers nothing rather than an item that would refuse),
   * and they stop the modal from making its safety claim at all on a row
   * we already know is collided. This check is the BACKSTOP the claim
   * rests on; they are the courtesy that keeps the user from meeting it.
   *
   * IT DOES NOT MAKE ANY CLAIM UNCONDITIONAL, which is why `confirmCopy`
   * no longer writes one in any form (an earlier replacement for the
   * original promise turned out to be a second absolute). The modal's
   * wording — "it checks that path first, and stops if it finds anything
   * there" — describes THIS CHECK and stops there. It deliberately does
   * not say what will be true after the restore, because inside the
   * residual window below the entrant is overwritten: no refusal runs
   * after the restore starts, so any phrasing that promises a
   * cancellation there is false.
   *
   * AND IT FAILS CLOSED. A probe that errors yields `"unknown"`, which
   * refuses exactly as `"collided"` does but says something different,
   * because the user's remedy differs (`refusalNotice`). An undetermined
   * answer must never read as safe on the one command in this pane that
   * destroys an uncommitted file with no trash of any kind behind it.
   */
  private runRestoreStagedDeletion(change: FileChange): void {
    const runner = this.runner;
    const generation = this.configGeneration;
    if (!runner) return;
    void this.writes.run(() =>
      executeCapturedWrite(
        generation,
        () => this.configGeneration,
        async () => {
          if (await this.refuseUnlessClear(change, runner)) return;
          const res = await runner.run(
            restoreStagedDeletionArgs(change.path)
          );
          if (!res.ok) new Notice(`Reset failed: ${res.message}`);
          this.scheduler.trigger();
        },
        () =>
          new Notice("Git write cancelled because the repository changed.")
      )
    );
  }

  /**
   * THE LIVE CHECK, shared by both restores that can bring back a missing
   * file: `runRestoreStagedDeletion` and `runReset`. Runs inside the
   * queued write, immediately before the destructive command, and
   * returns true when it REFUSED — after raising the Notice that names
   * what is in the way and scheduling a refresh, since the pane's cached
   * view of this row is by definition out of date with what the probe
   * just saw. One function so the two callers cannot drift apart on the
   * verdict, the wording, or the refresh.
   */
  private async refuseUnlessClear(
    change: FileChange,
    runner: GitRunner
  ): Promise<boolean> {
    const { verdict, blocking, role } = await this.collisionVerdictFor(
      change,
      runner
    );
    if (verdict === "clear") return false;
    const message = refusalNotice(change.path, verdict, blocking, role);
    if (message !== null) new Notice(message);
    this.scheduler.trigger();
    return true;
  }

  /**
   * Remove a row's file — and reset-of-untracked, which IS a removal
   * (no committed state to restore). NEVER an unlink: recoverability is
   * what makes this icon safe to click, and both branches preserve it
   * (`docs/architecture.md`, *Removal stays recoverable in both
   * branches*).
   *
   * - Indexed ⇒ `FileManager.trashFile`, unchanged. The vault's trash
   *   setting, link handling, and Obsidian's own policy still apply.
   *   "Indexed" here means Obsidian has ANY entry for the path, not
   *   specifically a `TFile` — `trashFile` takes a `TAbstractFile`, and
   *   anything the vault indexes belongs in the vault's own trash.
   * - Not indexed ⇒ Electron `shell.trashItem` on the absolute path,
   *   i.e. the SYSTEM trash. This answers the objection to an `fs`
   *   fallback rather than overruling it: an `fs` unlink was refused
   *   because the same icon would be reversible in one repo and
   *   permanent in another, and system trash keeps every row
   *   recoverable. Only the can differs, and the confirm modal says
   *   which one.
   *
   * Queued with the git writes so a trash never interleaves a running
   * commit.
   */
  private runTrash(label: "Remove" | "Reset", change: FileChange): void {
    const generation = this.configGeneration;
    void this.writes.run(() =>
      executeCapturedWrite(
        generation,
        () => this.configGeneration,
        async () => {
          // Resolve at execute time, not menu time: the queue may hold
          // earlier writes, and the file can be gone — or have become
          // indexed — by our turn.
          const entry = this.indexedEntryAt(change.path);
          if (entry !== null) {
            try {
              await this.app.fileManager.trashFile(entry);
            } catch (err) {
              new Notice(`${label} failed: ${String(err)}`);
            }
            this.scheduler.trigger();
            return;
          }
          const absolute = this.absolutePathOf(change.path);
          const shell = absolute === null ? null : this.electronShell();
          if (absolute === null || shell === null) {
            new Notice(`${label} failed: cannot reach ${change.path}.`);
          } else {
            try {
              // Rejects on failure (unlike openPath); a missing file and
              // a permission error both land here.
              await shell.trashItem(absolute);
            } catch (err) {
              new Notice(`${label} failed: ${String(err)}`);
            }
          }
          this.scheduler.trigger();
        },
        () =>
          new Notice("Git write cancelled because the repository changed.")
      )
    );
  }

  /**
   * Select a detail-rail file row and show its diff — the single path
   * every entrance takes (click, contextmenu, and the keyboard walk in
   * onDetailKeydown), so none of them can drift. Selection lives in
   * `this.selected` (keyed area+path); render() re-applies is-selected.
   */
  private selectRow(ref: RowRef): void {
    this.selected = { area: ref.area, path: ref.path };
    // A selected file is also where the keyboard cursor is: a click,
    // like an arrow landing here, is where the next arrow continues
    // from.
    this.cursor = { kind: "file", area: ref.area, path: ref.path };
    this.render();
    void this.loadDiff();
  }

  /**
   * Arrow navigation over the unified list's two row kinds — the
   * uncommitted row and the commits — with the same clamp-at-the-ends
   * contract the file lists had. The detail rail has its own walk over
   * the UNCOMMITTED file rows (onDetailKeydown below); a commit's file
   * rows stay mouse-only. The list's height never changes as the
   * selection moves (the reason the accordion design was rejected).
   */
  private onListKeydown(evt: KeyboardEvent): void {
    // Keys typed inside the commit bar (textarea, button) must never be
    // read as list navigation. The bar lives in the detail rail today,
    // outside this handler's subtree, but the guard is deliberate
    // insurance: re-parenting the bar must not turn typing into
    // selection moves.
    if (
      evt.target instanceof HTMLElement &&
      evt.target.closest(".dgit-commit") !== null
    ) {
      return;
    }
    // Leave modifier chords to the OS/Obsidian — Cmd/Ctrl/Alt/Shift+Arrow
    // are not plain list navigation and must not be swallowed.
    if (evt.metaKey || evt.ctrlKey || evt.altKey || evt.shiftKey) return;

    let move: UnifiedMove;
    switch (evt.key) {
      case "ArrowDown":
        move = "down";
        break;
      case "ArrowUp":
        move = "up";
        break;
      case "Home":
        move = "home";
        break;
      case "End":
        move = "end";
        break;
      default:
        return;
    }
    evt.preventDefault();
    const next = stepUnifiedRow(
      this.commits.map((c) => c.sha),
      this.selectedSha,
      move
    );
    if (next === this.selectedSha) {
      // Already at the clamped end — nothing moves, no reselect churn.
      return;
    }
    if (next === null) this.selectUncommitted();
    else this.selectCommit(next);
    // render() rebuilt the rows and captured the newly selected element.
    this.selectedRowEl?.scrollIntoView({ block: "nearest" });
  }

  /**
   * Keyboard navigation over the uncommitted detail rail's painted rows,
   * file rows and folder rows alike. The routing — what each key does
   * from each row, and which targets are ours — is the pure
   * detailKeyAction; this handler only builds its input from the event
   * and applies the result. A "select" is a FILE row and goes through
   * selectRow, the same path a click takes, so the diff follows; a
   * "cursor" is a folder row and moves only the cursor, so the diff
   * stays on the selected file. Scoped to the UNCOMMITTED rail: navRows
   * is empty while a commit's detail shows, so its file rows stay
   * mouse-only, as History's always were. The chevron button keeps its
   * own Tab/Enter route untouched.
   */
  private onDetailKeydown(evt: KeyboardEvent): void {
    const target = evt.target;
    const key: DetailKey = {
      key: evt.key,
      shift: evt.shiftKey,
      modifier: evt.metaKey || evt.ctrlKey || evt.altKey,
      target:
        target instanceof HTMLElement && target.closest(".dgit-commit") !== null
          ? "commit-bar"
          : target === this.detailEl
            ? "rail"
            : "control"
    };
    const action = detailKeyAction(this.navRows, this.cursor, key);
    if (action.kind === "ignore") return;
    // The Menu key is consumed only when a menu actually opens: with no
    // selected file (or one whose row the menu has no items for) there
    // is nothing for the rail to show, and swallowing the key would turn
    // it into a silent dead key instead of letting the platform's own
    // context menu through.
    if (action.kind === "menu") {
      if (this.openSelectedFileMenu()) evt.preventDefault();
      return;
    }
    evt.preventDefault();
    switch (action.kind) {
      case "consume":
        return;
      case "select":
        this.selectRow({ area: action.row.area, path: action.row.path });
        break;
      case "cursor":
        this.cursor = cursorOf(action.row);
        this.render();
        break;
      case "toggle":
        this.toggleFolder(action.row.zone, action.row.node, action.row.open);
        break;
    }
    // render() rebuilt the rows and captured the cursor's element.
    this.cursorRowEl?.scrollIntoView({ block: "nearest" });
  }

  /**
   * Menu key / Shift+F10: the SELECTED FILE's context menu — the same
   * menu the mouse path builds — anchored at its row. Because the
   * cursor can sit on folder rows, the selected file's row can be
   * hidden by two keystrokes (Left to the parent, Left to collapse)
   * while the diff still shows the file, so when its row is not
   * painted the menu anchors at the cursor's row instead, and failing
   * that at the rail itself: the menu acts on the file the diff shows,
   * and is never a silent no-op while there is a selected file to act
   * on. With no selected file there is nothing a menu could act on — a
   * folder has no menu — so nothing opens.
   *
   * Returns whether a menu actually opened, so the caller consumes the
   * key only then.
   */
  private openSelectedFileMenu(): boolean {
    const sel =
      this.selected && this.status
        ? this.findSelected(this.status, this.selected)
        : undefined;
    const anchor = this.selectedFileRowEl ?? this.cursorRowEl ?? this.detailEl;
    if (!sel || !anchor) return false;
    const rect = anchor.getBoundingClientRect();
    return this.showRowMenu(sel, { x: rect.left + 24, y: rect.bottom });
  }

  private runCommit(): void {
    const runner = this.runner;
    const generation = this.configGeneration;
    const staged = this.status?.staged.length ?? 0;
    const message = this.commitDraft;
    if (!runner || this.busyAction !== null || !canCommit(staged, message))
      return;
    this.busyAction = "commit";
    // Immediate visible reaction at the click, before the queued work
    // starts: an idle-looking button during a slow action reads as a
    // dead click. The sticky notice (duration 0) stands in for a progress
    // dialog until the result notice replaces it.
    if (this.commitBtnEl) {
      this.commitBtnEl.disabled = true;
      this.commitBtnEl.setText("Committing…");
    }
    const progress = new Notice("Committing…", 0);
    let committed = false;
    void this.writes.run(async () => {
      try {
        await executeCapturedWrite(
          generation,
          () => this.configGeneration,
          async () => {
            // Own budget: a commit can sit behind slow hooks or a GPG
            // pinentry that the read timeout would kill mid-work.
            const res = await runner.run(commitArgs(message), [0], SLOW_TIMEOUT_MS);
            if (res.ok) {
              // Clear the draft only for the message that was committed —
              // typing that continued while the commit ran is preserved.
              if (this.commitDraft === message) this.commitDraft = "";
              // The committed prefill is spent either way: the next
              // session's handoff keys off the draft (empty, or the
              // user's own new typing), never a message already in
              // history.
              this.lastAppliedPrefill = null;
              committed = true;
              new Notice("Committed");
              // Commit-boundary signal for any other plugin that wants
              // to know a commit landed. Namespaced; carries no
              // payload — listeners re-ask git for the truth.
              this.app.workspace.trigger("better-git:commit");
            } else if (res.kind === "timeout") {
              new Notice(
                "Commit timed out — a hook or signing step may be stuck; check in a terminal."
              );
            } else {
              new Notice(`Commit failed: ${res.message}`);
            }
          },
          () =>
            new Notice("Git write cancelled because the repository changed.")
        );
      } finally {
        progress.hide();
        this.busyAction = null;
        // Restore the idle label NOW, not at the debounced refresh: a
        // keystroke in the commit input during that window re-enables
        // the button (busyAction is already null), and a clickable
        // button must not still read "Committing…". The refresh then
        // reconciles count and disabled state against fresh status.
        if (this.commitBtnEl) {
          this.commitBtnEl.setText(
            commitIdleLabel(this.status?.staged.length ?? 0)
          );
        }
        this.scheduler.trigger();
        // Auto-push rides the ordinary Push path — same queue, same
        // button state, same Notices — so it can fail in no way a click
        // could not. Decided on the status from BEFORE the commit, which
        // is all there is here: only its upstream matters, and a commit
        // does not change that.
        if (
          committed &&
          shouldAutoPush(
            this.plugin.settings,
            this.status?.upstream ?? null,
            this.status?.ab ?? null
          )
        ) {
          this.runPush("after-commit");
        }
      }
    });
  }

  /**
   * `mode` says who asked. A push nobody clicked — `after-commit`, which
   * follows a commit made in the pane, or `scheduled`, the background
   * clock's — first runs the push as a dry run, and stops if that push
   * would create a branch on the remote; a clicked Push never asks,
   * creating the branch is what that click means. Their failures are
   * prefixed `Auto-push:`. The scheduled one also raises no progress
   * Notice and says each failure once, not on every retry.
   */
  private runPush(mode: "click" | "after-commit" | "scheduled" = "click"): void {
    const auto = mode !== "click";
    const scheduled = mode === "scheduled";
    const runner = this.runner;
    const generation = this.configGeneration;
    if (!runner || this.busyAction !== null) return;
    this.busyAction = "push";
    // Same immediate-reaction contract as runCommit, doubly important
    // here: a push crosses the network and can take many seconds.
    if (this.pushBtnEl) {
      this.pushBtnEl.disabled = true;
      this.pushBtnEl.setText("Pushing…");
    }
    const upstream = this.status?.upstream;
    // Nobody is waiting on a scheduled push, and it may run while the
    // window is in the background: no sticky progress Notice for it.
    const progress = scheduled
      ? null
      : new Notice(upstream ? `Pushing to ${upstream}…` : "Pushing…", 0);
    const fail = (text: string): void => {
      const said = auto ? `Auto-push: ${text}` : text;
      if (!scheduled || said !== this.lastAutoPushFailure) new Notice(said);
      if (scheduled) this.lastAutoPushFailure = said;
    };
    void this.writes.run(async () => {
      try {
        await executeCapturedWrite(
          generation,
          () => this.configGeneration,
          async () => {
            // Own budget: a push moves packs over a network; the read
            // timeout would kill a legitimately slow one mid-transfer.
            let res = auto
              ? await runner.run(pushDryRunArgs(), [0], SLOW_TIMEOUT_MS)
              : null;
            if (res !== null && res.ok) {
              const refusal = autoPushRefusal(
                branchesPushWouldCreate(res.stdout)
              );
              if (refusal !== null) {
                fail(refusal);
                return;
              }
              res = null;
            }
            // A dry run that FAILED is the answer: the real push would
            // fail the same way, and pushing after "could not ask" is
            // how a branch gets recreated on a flaky connection. It
            // falls through to the failure Notices below.
            if (res === null) {
              res = await runner.run(pushArgs(), [0], SLOW_TIMEOUT_MS);
            }
            // Failures surface git's own words; the plugin never prompts
            // for credentials (GIT_TERMINAL_PROMPT=0) — interactive auth
            // belongs in the user's terminal.
            if (res.ok) {
              this.lastAutoPushFailure = null;
              // Not "to <upstream>": under remote.pushDefault or
              // push.default=current the push may write elsewhere.
              new Notice(scheduled ? "Auto-pushed" : "Pushed");
            } else if (res.kind === "timeout") {
              fail(
                "Push timed out — it may still have completed; check in a terminal."
              );
            } else {
              fail(`Push failed: ${res.message}`);
            }
          },
          () =>
            new Notice("Git write cancelled because the repository changed.")
        );
      } finally {
        progress?.hide();
        this.busyAction = null;
        // Same immediate label restore as runCommit; the button stays
        // disabled until the refresh recomputes push state.
        if (this.pushBtnEl) this.pushBtnEl.setText("Push");
        this.scheduler.trigger();
      }
    });
  }

  private runPull(): void {
    const runner = this.runner;
    const generation = this.configGeneration;
    if (!runner || this.busyAction !== null) return;
    this.busyAction = "pull";
    // Same immediate-reaction contract as runPush.
    if (this.pullBtnEl) {
      this.pullBtnEl.disabled = true;
      this.pullBtnEl.setText("Pulling…");
    }
    const upstream = this.status?.upstream ?? null;
    const progress = new Notice(
      upstream ? `Pulling from ${upstream}…` : "Pulling…",
      0
    );
    void this.writes.run(async () => {
      try {
        await executeCapturedWrite(
          generation,
          () => this.configGeneration,
          async () => {
            const outcome = await executePull(
              (args) => runner.run(args),
              (args) => runner.run(args, [0], SLOW_TIMEOUT_MS)
            );
            // A pull the user asked for always answers, and whatever it
            // says supersedes an earlier auto-pull complaint.
            this.lastAutoPullFailure = null;
            // The header's "fetch failed" follows this pull's own fetch:
            // cleared unless that is the half that failed.
            this.fetchEpoch++;
            const fetchFailed =
              (outcome.kind === "failed" || outcome.kind === "timeout") &&
              outcome.during === "fetch";
            this.fetchError = !fetchFailed
              ? null
              : outcome.kind === "failed"
                ? outcome.message
                : "git fetch timed out";
            new Notice(pullNotice(outcome, upstream));
          },
          () =>
            new Notice("Git write cancelled because the repository changed.")
        );
      } finally {
        progress.hide();
        this.busyAction = null;
        if (this.pullBtnEl) this.pullBtnEl.setText("Pull");
        this.scheduler.trigger();
      }
    });
  }

  /**
   * The background half: fetch, and — only if the user switched them on —
   * fast-forward or push (`autoSyncAction`). Called from three clocks (the minute tick, window
   * focus, the end of a refresh); `gapMs` is how long since the last
   * fetch that caller insists on, and everything else that could make
   * this the wrong moment is checked here.
   *
   * THE FETCH RUNS OUTSIDE THE WRITE QUEUE. It moves remote-tracking
   * refs and nothing a queued write reads, and it can hang for as long as
   * the network likes — an unreachable remote, an SSH agent waiting for a
   * touch. Inside the queue every Stage and Commit clicked meanwhile
   * would wait behind a fetch nobody asked for. Only the fast-forward,
   * which does change the branch and the files, is queued.
   *
   * It is deliberately silent about a fetch that fails: being offline is
   * ordinary, and the header says "fetch failed" instead of a Notice
   * every five minutes.
   */
  private maybeSync(gapMs: number): void {
    const runner = this.runner;
    const generation = this.configGeneration;
    if (!runner || this.syncInFlight || this.busyAction !== null) return;
    if (!this.plugin.settings.backgroundFetch) return;
    // No upstream, nothing to compare against — and no reason to touch
    // the network for a repository that has never been given a remote.
    if (!this.status || this.status.upstream === null) return;
    if (
      this.contentEl.ownerDocument.hidden &&
      !syncWhileHidden(this.plugin.settings)
    )
      return;
    const now = Date.now();
    if (!fetchDue(now, this.lastFetchAttempt, gapMs)) return;
    this.lastFetchAttempt = now;
    this.syncInFlight = true;
    const epoch = this.fetchEpoch;
    void (async () => {
      const fetched = await runner.run(fetchArgs(), [0], SLOW_TIMEOUT_MS);
      if (this.closed || generation !== this.configGeneration) return;
      if (epoch === this.fetchEpoch) {
        this.fetchError = fetched.ok ? null : fetched.message;
      }
      const { autoPull, autoPush } = this.plugin.settings;
      if (!fetched.ok || !(autoPull || autoPush)) return;
      let pushDue = false;
      await this.writes.run(() =>
        executeCapturedWrite(
          generation,
          () => this.configGeneration,
          async () => {
            // The pane may have closed while this waited its turn.
            if (!this.closed) pushDue = await this.autoSync(runner);
          },
          () => {}
        )
      );
      // The push goes through the ordinary Push path — its own queue
      // slot, button state and dry run — so a scheduled push can fail in
      // no way a click could not. A commit or pull the user started in
      // the meantime holds busyAction, and runPush then does nothing; the
      // next fetch asks again.
      if (pushDue && !this.closed && generation === this.configGeneration) {
        this.runPush("scheduled");
      }
    })()
      // Nothing in here is worth an unhandled rejection: the next tick
      // simply tries again.
      .catch(() => undefined)
      .finally(() => {
        this.syncInFlight = false;
        this.scheduler.trigger();
      });
  }

  /**
   * The queued half of a background sync. Decided on a status read HERE,
   * after the fetch and inside the queue: the pane's cached status
   * predates the fetch, and a commit may have been queued ahead of this.
   * Pulls in place; returns true when the caller should push.
   */
  private async autoSync(runner: GitRunner): Promise<boolean> {
    const settings = this.plugin.settings;
    const res = await runner.run(statusArgs());
    if (!res.ok) return false;
    const parsed = parseStatus(res.stdout);
    if (!parsed.ok) return false;
    const action = autoSyncAction(settings, parsed.status);
    const { upstream, ab } = parsed.status;
    if (action === "diverged" && upstream !== null && ab !== null) {
      if (this.divergedNoticeFor !== upstream) {
        new Notice(autoSyncDivergedNotice(upstream, ab));
      }
      this.divergedNoticeFor = upstream;
    } else {
      this.divergedNoticeFor = null;
    }
    if (action !== "push" && action !== "merge") {
      // Nothing to push: a push failure, if it comes back later, is news.
      // (A merge is followed by a push, whose failure is still the same
      // news while merges keep coming.)
      this.lastAutoPushFailure = null;
      this.lastScheduledPush = null;
    }
    if (action !== "merge") this.lastRefusedMerge = null;
    if (action !== "pull" && action !== "merge") {
      // Whatever was refused before is no longer what is happening, so
      // the same refusal, if it comes back, is news again.
      this.lastAutoPullFailure = null;
    }
    if (action === "push") return this.claimScheduledPush(runner);
    if (action === "merge" && upstream !== null) {
      const local = uncommittedPaths(parsed.status);
      const tips = await runner.run(headAndUpstreamArgs());
      if (!tips.ok) return false;
      // A refusal over uncommitted paths is retried when those change; any
      // other (a conflict, or a fast-forward refused for something status
      // does not list) only when HEAD or the upstream does — in a vault
      // that is always being edited, the paths change every fetch.
      const tipsKey = tips.stdout.trim();
      const pathsKey = `${tipsKey}\n${[...local].sort().join("\0")}`;
      const last = this.lastRefusedMerge;
      const now = Date.now();
      if (!scheduledPushDue(last, last?.withPaths ? pathsKey : tipsKey, now)) {
        return false;
      }
      const outcome = await executeAutoMerge(
        (args, codes) => runner.run(args, codes),
        (args) => runner.run(args, [0], SLOW_TIMEOUT_MS),
        upstream,
        local
      );
      const text = autoMergeNotice(outcome, upstream);
      if (outcome.kind !== "merged") {
        const withPaths = outcome.kind === "in_the_way";
        this.lastRefusedMerge = {
          key: withPaths ? pathsKey : tipsKey,
          at: now,
          withPaths
        };
        if (text !== this.lastAutoPullFailure) new Notice(text);
        this.lastAutoPullFailure = text;
        return false;
      }
      this.lastRefusedMerge = null;
      this.lastAutoPullFailure = null;
      new Notice(text);
      // Now only ahead: push in this same cycle rather than five minutes
      // from now.
      return settings.autoPush ? this.claimScheduledPush(runner) : false;
    }
    if (action !== "pull") return false;
    const outcome = await executeFastForward(
      (args) => runner.run(args),
      (args) => runner.run(args, [0], SLOW_TIMEOUT_MS)
    );
    if (outcome.kind === "pulled") {
      this.lastAutoPullFailure = null;
      new Notice(pullNotice(outcome, upstream));
    } else if (outcome.kind === "up_to_date") {
      this.lastAutoPullFailure = null;
    } else {
      const text = `Auto-pull: ${pullNotice(outcome, upstream)}`;
      if (text !== this.lastAutoPullFailure) new Notice(text);
      this.lastAutoPullFailure = text;
    }
    return false;
  }

  /**
   * Record a scheduled push for HEAD and the upstream as they stand, and
   * say whether it is due (`scheduledPushDue`).
   */
  private async claimScheduledPush(runner: GitRunner): Promise<boolean> {
    const tips = await runner.run(headAndUpstreamArgs());
    if (!tips.ok) return false;
    const key = tips.stdout.trim();
    const now = Date.now();
    if (!scheduledPushDue(this.lastScheduledPush, key, now)) return false;
    this.lastScheduledPush = { key, at: now };
    return true;
  }

  private runWrite(label: "Stage" | "Unstage", change: FileChange): void {
    const runner = this.runner;
    const generation = this.configGeneration;
    if (!runner) return;
    void this.writes.run(() =>
      executeCapturedWrite(
        generation,
        () => this.configGeneration,
        async () => {
          const res = await executeGitWrite(
            (args) => runner.run(args),
            label,
            change
          );
          if (!res.ok) new Notice(`${label} failed: ${res.message}`);
          // Never optimistic: the refresh re-reads git and re-renders the
          // truth.
          this.scheduler.trigger();
        },
        () =>
          new Notice("Git write cancelled because the repository changed.")
      )
    );
  }

  /**
   * A folder-header button click: the pre-computed zone-scoped path
   * set, one git invocation, queued and generation-guarded exactly like
   * the per-file writes. Stage/unstage stay outside busyAction for the
   * same reason renderRow's do: queueing several is normal use.
   */
  private runPathsWrite(label: "Stage" | "Unstage", paths: string[]): void {
    const runner = this.runner;
    const generation = this.configGeneration;
    if (!runner || paths.length === 0) return;
    void this.writes.run(() =>
      executeCapturedWrite(
        generation,
        () => this.configGeneration,
        async () => {
          const res = await executeGitPathsWrite(
            (args) => runner.run(args),
            label,
            paths
          );
          if (!res.ok) new Notice(`${label} failed: ${res.message}`);
          // Never optimistic: the refresh re-reads git and re-renders
          // the truth.
          this.scheduler.trigger();
        },
        () =>
          new Notice("Git write cancelled because the repository changed.")
      )
    );
  }

  private async loadDiff(): Promise<void> {
    if (!this.diffEl) return;
    const sel = this.selected;
    const runner = this.runner;
    if (!sel || !runner) {
      this.renderDiffPlaceholder("Select a file to see its changes.");
      return;
    }
    if (sel.area === "conflicted") {
      // `git diff` on an unmerged path emits combined-diff (`@@@`, two
      // marker columns) which the single-column parser would mangle.
      this.renderDiffPlaceholder(
        "Merge conflict — resolve the file, then stage it."
      );
      return;
    }
    const token = ++this.diffToken;
    const change = this.status ? this.findSelected(this.status, sel) : null;

    let res: GitResult;
    if (sel.area === "staged") {
      res = await runner.run(stagedDiffArgs(sel.path, change?.origPath));
    } else if (sel.area === "untracked") {
      const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
      res = await runner.run(untrackedDiffArgs(sel.path, nullDevice), [0, 1]);
    } else {
      res = await runner.run(unstagedDiffArgs(sel.path));
    }
    if (token !== this.diffToken || !this.diffEl) return;
    this.renderDiffResult(sel.path, `${change?.kind ?? ""} · ${sel.area}`, res);
  }

  /**
   * Shared diff-pane painter for both modes: header (path, origin,
   * stats) plus the parsed body. Callers own the token guard; by the
   * time this runs the result is current.
   */
  private renderDiffResult(
    path: string,
    origin: string,
    res: GitResult
  ): void {
    if (!this.diffEl) return;
    this.diffEl.empty();
    const header = this.diffEl.createDiv({ cls: "dgit-diff-header" });
    header.createSpan({ cls: "dgit-diff-path", text: path });
    if (this.existsOnDisk(path)) {
      // The diff pane's own "Open note" button: always visible — this
      // header has room — for the file the diff is showing, uncommitted
      // or from a commit. Offered while a file EXISTS at that path, so a
      // deleted row's diff, or a commit's file since removed, gets no
      // dead icon; vault membership is not the question — an unindexed
      // file opens by the OS — and the click re-resolves through
      // openNote like every other entrance. Opens the note and nothing
      // else: the pane's selection and this diff stay put.
      const open = header.createEl("button", {
        cls: "dgit-action dgit-diff-open clickable-icon",
        attr: { "aria-label": "Open note", title: "Open note" }
      });
      setIcon(open, "file-text");
      open.addEventListener("click", () => this.openNote(path));
    }
    header.createSpan({ cls: "dgit-diff-origin", text: origin });

    if (!res.ok) {
      this.diffEl.createDiv({
        cls: "dgit-empty",
        text: `Could not load diff: ${res.message}`
      });
      return;
    }

    const parsed = parseDiff(res.stdout);
    if (!parsed.binary) {
      header.createSpan({
        cls: "dgit-diff-stats",
        text: `+${parsed.additions} −${parsed.deletions}`
      });
    }
    this.renderDiffBody(parsed);
  }

  private renderDiffBody(parsed: ParsedDiff): void {
    if (!this.diffEl) return;
    const body = this.diffEl.createDiv({ cls: "dgit-diff-body" });
    if (parsed.binary) {
      body.createDiv({
        cls: "dgit-empty",
        text: "Binary file — no text diff"
      });
      return;
    }
    if (parsed.hunks.length === 0) {
      body.createDiv({ cls: "dgit-empty", text: "No text changes" });
      return;
    }
    annotateWordDiff(parsed);
    for (const hunk of parsed.hunks) {
      body.createDiv({ cls: "dgit-line dgit-line--hunk", text: hunk.header });
      for (const line of hunk.lines) {
        this.renderDiffLine(body, line);
        if (line.noNewline) {
          body.createDiv({
            cls: "dgit-line dgit-line--note",
            text: "No newline at end of file"
          });
        }
      }
    }
    if (parsed.truncated) {
      body.createDiv({
        cls: "dgit-line dgit-line--note",
        text: "Diff truncated — too many lines to render"
      });
    }
  }

  /**
   * One diff line. A line `annotateWordDiff` paired with its replacement
   * carries `segments`, and its changed stretches get a stronger tint of
   * the line's own color; every other line is the single text run it
   * always was. Each segment is its own span set through `text`, never
   * markup: the diff is file content, and a `<b>` in a note must render
   * as the four characters it is.
   */
  private renderDiffLine(body: HTMLElement, line: DiffLine): void {
    const cls = `dgit-line dgit-line--${line.kind}`;
    if (!line.segments) {
      body.createDiv({ cls, text: line.text });
      return;
    }
    const el = body.createDiv({ cls });
    for (const segment of line.segments) {
      el.createSpan(
        segment.changed
          ? { cls: `dgit-word dgit-word--${line.kind}`, text: segment.text }
          : { text: segment.text }
      );
    }
  }

  private renderDiffPlaceholder(text: string): void {
    // The placeholder supersedes any in-flight loadDiff: without this
    // bump, a diff for a just-deselected file could resolve late and
    // paint over it.
    this.diffToken++;
    if (!this.diffEl) return;
    this.diffEl.empty();
    if (text) this.diffEl.createDiv({ cls: "dgit-empty", text });
  }
}

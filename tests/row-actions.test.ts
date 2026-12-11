/**
 * The indexed/unindexed MECHANISM SWITCH for the git pane's row Open and
 * Remove actions.
 *
 * This is the central behavior of operating on files outside the vault,
 * and it once had no test at all: nothing asserted that an indexed row
 * reaches `fileManager.trashFile` / `workspace.openFile` while an
 * unindexed one reaches Electron's `shell.trashItem` / `shell.openPath`.
 * Two serious bugs both lived in exactly this dispatch and both fixes
 * were at first left unasserted — re-narrowing `indexedEntryAt()` back
 * to `TFile`, or dropping the third branch of `vaultRelativePath()`,
 * would each have left `npm test` fully green. The folder-trash case and
 * the nested-repo case below are the regression guards for those two
 * bugs specifically; see the comments on each.
 *
 * Technique follows tests/prefill.test.ts: instances via
 * `Object.create(GitView.prototype)` with only the landing points the
 * methods actually read stubbed, so assertions rather than TypeErrors
 * decide. The write queue and `executeCapturedWrite` are the REAL ones
 * (`SerialQueue` from watcher.ts) — a fake queue that swallowed the
 * callback would make every assertion below vacuous.
 *
 * `electronShell()` is overridden per instance: the process-level
 * `require("electron")` is the seam's boundary, not the logic under
 * test, which is *which* mechanism gets called. `absolutePathOf()` is
 * left REAL — it is only `repoRoot` joined with the row path, so the
 * absolute strings asserted below are the ones production would build,
 * and the `repoRoot === null` cases exercise its own guard.
 *
 * Open is reached as `openNote(path)`: `openRow(change)` was reshaped to
 * take the repo-relative path so the inline row buttons and the diff
 * header — which hold a `CommitFile` or a bare string, not a
 * `FileChange` — route through the SAME function as the menu. The
 * dispatch under test is unchanged; only the entrance is.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeEl, FileSystemAdapter, Modal, Notice, TFile } from "obsidian";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { refusalNotice } from "../src/menu";
import { GitView } from "../src/view";
import type { GitResult } from "../src/runner";
import type {
  FileChange,
  GitStatus
} from "../src/status";
import { SerialQueue } from "../src/watcher";

/** A folder-shaped vault entry: indexed by Obsidian, but NOT a `TFile`.
 *  `TAbstractFile` is a type-only import in view.ts and the obsidian test
 *  mock has no TFolder, so the shape is what matters — the dispatch only
 *  ever asks `instanceof TFile` and hands the entry to `trashFile`. */
class FakeFolder {
  constructor(public path = "") {}
}

interface Calls {
  openFile: unknown[];
  openPath: string[];
  trashFile: unknown[];
  trashItem: string[];
  refreshes: number;
  /** Every argv handed to the git runner, in order. */
  git: string[][];
  /** Vault-index lookups, so a test can assert one never happened. */
  vaultLookups: string[];
}

interface Harness {
  view: GitView;
  calls: Calls;
  /** Resolves when the queued write (if any) has fully settled. */
  settle(): Promise<void>;
}

interface Options {
  /** What `getAbstractFileByPath` returns for the mapped vault path. */
  entry?: unknown;
  /** Absolute filesystem root of the repo; null models "not configured". */
  repoRoot?: string | null;
  /** Vault base path handed to a real FileSystemAdapter. */
  vaultBase?: string;
  /** null models Electron being unreachable (mobile / require failure). */
  shell?: {
    openPath?: (p: string) => Promise<string>;
    trashItem?: (p: string) => Promise<void>;
  } | null;
  /** What the git runner answers. Default: success. */
  gitResult?: GitResult;
  /**
   * Per-argv git answers, for the probe wiring: `probeDeletions`
   * must get DIFFERENT stdout per path, which the single `gitResult`
   * above cannot express. Returning undefined falls through to it.
   */
  gitResultFor?: (args: string[]) => GitResult | undefined;
  /** null models "no runner yet" — the view's own not-configured guard. */
  runner?: null;
  /**
   * The view's parsed `GitStatus`. Only the staged-deletion collision
   * check reads it (`resetCollides`), and it defaults to null —
   * which that predicate treats as "no collision known", so every
   * pre-existing case keeps its meaning.
   */
  status?: GitStatus | null;
  /**
   * The view's probe answer — the SECOND source the collision guard
   * reads. Defaults to null, meaning "no probe answer", which leaves the
   * `status` source in charge and keeps every pre-existing case in this
   * file meaning exactly what it did.
   */
  recreatedPaths?: ReadonlySet<string> | null;
}

function makeView(opts: Options = {}): Harness {
  const calls: Calls = {
    openFile: [],
    openPath: [],
    trashFile: [],
    trashItem: [],
    refreshes: 0,
    git: [],
    vaultLookups: []
  };
  const repoRoot = opts.repoRoot === undefined ? "/repo" : opts.repoRoot;
  const vaultBase = opts.vaultBase ?? "/repo";

  const view = Object.create(GitView.prototype) as GitView;
  const bag = view as unknown as Record<string, unknown>;

  bag.app = {
    vault: {
      // A REAL FileSystemAdapter: vaultPathOf gates on
      // `instanceof FileSystemAdapter` before reading the base path, so
      // a plain object would silently take the null branch and route
      // every row to Electron — the exact bug these tests must catch.
      adapter: new FileSystemAdapter(vaultBase),
      getAbstractFileByPath: (path: string) => {
        // Recorded, not just answered: the staged-deletion restore must
        // never reach this at all (that row has no file of its own on
        // disk, and anything at the path is the collision, not it), and
        // "was it consulted?" is the only way to assert that.
        calls.vaultLookups.push(path);
        return opts.entry ?? null;
      }
    },
    fileManager: {
      trashFile: async (entry: unknown) => {
        calls.trashFile.push(entry);
      }
    },
    workspace: {
      getLeaf: (_kind: string) => ({
        openFile: async (file: unknown) => {
          calls.openFile.push(file);
        }
      })
    }
  };
  bag.repoRoot = repoRoot;
  bag.status = opts.status ?? null;
  bag.recreatedPaths = opts.recreatedPaths ?? null;
  // `Object.create` skips field initialisers, so these read `undefined`
  // where the real constructor leaves `null`. `renderFolderRow` passes
  // the cursor to `sameCursor`, which dereferences it — so the default
  // has to be restored explicitly for a render-driving test to run.
  bag.cursor = null;
  bag.cursorRowEl = null;
  bag.configGeneration = 0;
  // The real queue and the real executeCapturedWrite run underneath;
  // only the refresh side effect is observed rather than performed.
  bag.writes = new SerialQueue();
  // The git seam. Real queue, real executeCapturedWrite, stubbed process:
  // what is under test is WHICH argv a row action produces and whether it
  // reaches git at all, not execFile.
  bag.runner =
    opts.runner === null
      ? null
      : {
          run: async (args: string[]): Promise<GitResult> => {
            calls.git.push(args);
            return (
              opts.gitResultFor?.(args) ??
              opts.gitResult ?? { ok: true, stdout: "" }
            );
          }
        };
  bag.scheduler = {
    trigger: () => {
      calls.refreshes++;
    }
  };

  const shell =
    opts.shell === undefined
      ? {
          openPath: async (_p: string) => "",
          trashItem: async (_p: string) => undefined
        }
      : opts.shell;
  bag.electronShell = () =>
    shell === null
      ? null
      : {
          openPath: (p: string) => {
            calls.openPath.push(p);
            return (shell.openPath ?? (async () => ""))(p);
          },
          trashItem: (p: string) => {
            calls.trashItem.push(p);
            return (shell.trashItem ?? (async () => undefined))(p);
          }
        };

  return {
    view,
    calls,
    settle: async () => {
      // Drain the SerialQueue: a no-op enqueued after the work under
      // test cannot resolve until that work has settled.
      await (bag.writes as SerialQueue).run(async () => undefined);
    }
  };
}

function change(
  path: string,
  kind: FileChange["kind"] = "modified"
): FileChange {
  return { path, kind, area: "unstaged" };
}

/** Private methods reached deliberately: the dispatch is the unit. */
function openRow(view: GitView, c: FileChange): void {
  // What runRowAction does with the menu's Open item — the row button
  // and the diff header call the same method with their own path.
  (view as unknown as { openNote(path: string): void }).openNote(c.path);
}
function existsOnDisk(view: GitView, path: string): boolean {
  return (
    view as unknown as { existsOnDisk(path: string): boolean }
  ).existsOnDisk(path);
}
function runTrash(
  view: GitView,
  label: "Remove" | "Reset",
  c: FileChange
): void {
  (
    view as unknown as {
      runTrash(l: "Remove" | "Reset", c: FileChange): void;
    }
  ).runTrash(label, c);
}

beforeEach(() => {
  Notice.clear();
  opened.length = 0;
});

describe("openNote — the indexed/unindexed mechanism switch", () => {
  it("indexed TFile opens in a tab; the OS handler is never asked", async () => {
    const file = new TFile("note.md");
    const h = makeView({ entry: file });
    openRow(h.view, change("note.md"));
    await h.settle();
    expect(h.calls.openFile).toEqual([file]);
    expect(h.calls.openPath).toEqual([]);
    expect(Notice.messages).toEqual([]);
  });

  it("unindexed row hands the ABSOLUTE path to shell.openPath", async () => {
    const h = makeView({ entry: null });
    openRow(h.view, change("outside/thing.txt"));
    await h.settle();
    expect(h.calls.openPath).toEqual(["/repo/outside/thing.txt"]);
    expect(h.calls.openFile).toEqual([]);
    expect(Notice.messages).toEqual([]);
  });

  it("indexed NON-TFile entry falls through to shell.openPath", async () => {
    // `workspace.openFile` takes nothing but a TFile, so Open narrows
    // where Remove does not. Indexed-but-not-a-file therefore takes the
    // same branch as unindexed — deliberately, not by omission.
    const h = makeView({ entry: new FakeFolder("dir") });
    openRow(h.view, change("dir"));
    await h.settle();
    expect(h.calls.openFile).toEqual([]);
    expect(h.calls.openPath).toEqual(["/repo/dir"]);
  });

  it("openPath's EMPTY resolved string is success — no Notice", async () => {
    const h = makeView({ entry: null, shell: { openPath: async () => "" } });
    openRow(h.view, change("outside/thing.txt"));
    await h.settle();
    expect(Notice.messages).toEqual([]);
  });

  it("openPath's NON-EMPTY resolved string is a failure — Notice raised", async () => {
    // The asymmetry that makes this easy to get wrong: openPath RESOLVES
    // with an error string (trashItem rejects). A bare catch would
    // swallow every real failure here.
    const h = makeView({
      entry: null,
      shell: { openPath: async () => "no handler" }
    });
    openRow(h.view, change("outside/thing.txt"));
    await h.settle();
    expect(Notice.messages).toHaveLength(1);
    expect(Notice.messages[0]).toContain("outside/thing.txt");
    expect(Notice.messages[0]).toContain("no handler");
  });

  it("openPath REJECTING also surfaces a Notice", async () => {
    const h = makeView({
      entry: null,
      shell: {
        openPath: async () => {
          throw new Error("boom");
        }
      }
    });
    openRow(h.view, change("outside/thing.txt"));
    await h.settle();
    expect(Notice.messages).toHaveLength(1);
    expect(Notice.messages[0]).toContain("boom");
  });

  it("Electron unavailable ⇒ Notice, no throw", async () => {
    const h = makeView({ entry: null, shell: null });
    expect(() => openRow(h.view, change("outside/thing.txt"))).not.toThrow();
    await h.settle();
    expect(Notice.messages).toEqual(["Could not open outside/thing.txt."]);
  });

  it("no repoRoot ⇒ Notice, no throw, openPath never called", async () => {
    const h = makeView({ entry: null, repoRoot: null });
    expect(() => openRow(h.view, change("outside/thing.txt"))).not.toThrow();
    await h.settle();
    expect(h.calls.openPath).toEqual([]);
    expect(Notice.messages).toEqual(["Could not open outside/thing.txt."]);
  });
});

describe("existsOnDisk — the commit-row and diff-header availability test", () => {
  /**
   * A commit-detail row describes a file as it was IN THE COMMIT, so its
   * kind cannot say whether there is anything to open now; the diff
   * header paints for commit diffs too. Both ask this instead, and the
   * question is EXISTENCE, not vault membership: a file Obsidian never
   * indexed (`.obsidian/**` with hidden files off) is on disk and must
   * get its icon — the old live-`TFile` test suppressed it, which is
   * exactly the disarming that counts as a defect. Driven against a real
   * directory: the whole point is what the FILESYSTEM says, independent
   * of what `getAbstractFileByPath` returns.
   */
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dlos-dgit-exists-"));
    writeFileSync(join(dir, "present.md"), "# here\n");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("true for a file on disk, whether or not the vault indexes it", () => {
    // `entry: null` — Obsidian has NO entry for the path. The icon must
    // still be offered; the click then opens through the OS.
    const h = makeView({ entry: null, repoRoot: dir });
    expect(existsOnDisk(h.view, "present.md")).toBe(true);
  });

  it("false for a path with nothing on disk — the one real absence", () => {
    // Even a claimed vault entry does not resurrect it: the row's file is
    // gone, so a dead icon is what the test exists to prevent.
    const h = makeView({ entry: new TFile("gone.md"), repoRoot: dir });
    expect(existsOnDisk(h.view, "gone.md")).toBe(false);
  });

  it("false before a repo root is configured — no path to ask about", () => {
    const h = makeView({ entry: null, repoRoot: null });
    expect(existsOnDisk(h.view, "present.md")).toBe(false);
  });

  it("agrees with openNote's own reach: what exists opens, by one mechanism or the other", async () => {
    // The icon promises a click that does something. An unindexed file
    // that exists is handed to shell.openPath with the absolute path
    // existsOnDisk just checked.
    const h = makeView({ entry: null, repoRoot: dir });
    expect(existsOnDisk(h.view, "present.md")).toBe(true);
    openRow(h.view, change("present.md"));
    await h.settle();
    expect(h.calls.openPath).toEqual([join(dir, "present.md")]);
    expect(h.calls.openFile).toEqual([]);
  });
});

describe("runTrash — the vault trash policy", () => {
  it("indexed row goes to the VAULT trash, never the system trash", async () => {
    // The single most important assertion in this file: an indexed row
    // must keep Obsidian's own trash setting and link handling.
    const file = new TFile("note.md");
    const h = makeView({ entry: file });
    runTrash(h.view, "Remove", change("note.md"));
    await h.settle();
    expect(h.calls.trashFile).toEqual([file]);
    expect(h.calls.trashItem).toEqual([]);
    expect(h.calls.refreshes).toBe(1);
  });

  it("indexed FOLDER entry still goes to the vault trash", async () => {
    // Regression guard: `indexedEntryAt` returns a TAbstractFile
    // precisely so Remove is not narrowed to TFile. Narrowing it would
    // route an entry Obsidian DOES index to the SYSTEM trash, bypassing
    // the vault trash policy. Re-narrowing must fail here.
    const folder = new FakeFolder("dir");
    const h = makeView({ entry: folder });
    runTrash(h.view, "Remove", change("dir"));
    await h.settle();
    expect(h.calls.trashFile).toEqual([folder]);
    expect(h.calls.trashItem).toEqual([]);
  });

  it("unindexed row goes to the SYSTEM trash with the absolute path", async () => {
    const h = makeView({ entry: null });
    runTrash(h.view, "Remove", change("outside/thing.txt"));
    await h.settle();
    expect(h.calls.trashItem).toEqual(["/repo/outside/thing.txt"]);
    expect(h.calls.trashFile).toEqual([]);
    expect(h.calls.refreshes).toBe(1);
  });

  it("reset-of-untracked takes the same dispatch, labelled Reset", async () => {
    const h = makeView({ entry: null });
    runTrash(h.view, "Reset", change("outside/new.txt", "untracked"));
    await h.settle();
    expect(h.calls.trashItem).toEqual(["/repo/outside/new.txt"]);
    expect(h.calls.trashFile).toEqual([]);
  });

  it("trashFile throwing ⇒ Notice, refresh still runs, nothing unhandled", async () => {
    const view = makeView({ entry: new TFile("note.md") });
    (
      (view.view as unknown as Record<string, unknown>).app as {
        fileManager: { trashFile: (e: unknown) => Promise<void> };
      }
    ).fileManager.trashFile = async () => {
      throw new Error("locked");
    };
    runTrash(view.view, "Remove", change("note.md"));
    await view.settle();
    expect(Notice.messages).toHaveLength(1);
    expect(Notice.messages[0]).toContain("Remove failed");
    expect(Notice.messages[0]).toContain("locked");
    expect(view.calls.refreshes).toBe(1);
  });

  it("trashItem REJECTING ⇒ Notice, refresh still runs", async () => {
    const h = makeView({
      entry: null,
      shell: {
        trashItem: async () => {
          throw new Error("permission denied");
        }
      }
    });
    runTrash(h.view, "Remove", change("outside/thing.txt"));
    await h.settle();
    expect(Notice.messages).toHaveLength(1);
    expect(Notice.messages[0]).toContain("permission denied");
    expect(h.calls.refreshes).toBe(1);
  });

  it("Electron unavailable ⇒ Notice, nothing trashed, refresh still runs", async () => {
    const h = makeView({ entry: null, shell: null });
    expect(() =>
      runTrash(h.view, "Remove", change("outside/thing.txt"))
    ).not.toThrow();
    await h.settle();
    expect(h.calls.trashFile).toEqual([]);
    expect(h.calls.trashItem).toEqual([]);
    expect(Notice.messages).toEqual([
      "Remove failed: cannot reach outside/thing.txt."
    ]);
    expect(h.calls.refreshes).toBe(1);
  });

  it("no repoRoot ⇒ Notice, nothing trashed, refresh still runs", async () => {
    const h = makeView({ entry: null, repoRoot: null });
    expect(() =>
      runTrash(h.view, "Remove", change("outside/thing.txt"))
    ).not.toThrow();
    await h.settle();
    expect(h.calls.trashItem).toEqual([]);
    expect(Notice.messages).toEqual([
      "Remove failed: cannot reach outside/thing.txt."
    ]);
    expect(h.calls.refreshes).toBe(1);
  });
});

describe("nested vault inside a larger repo", () => {
  /**
   * Regression guard. When the vault sits UNDER the repo root, rows are
   * repo-relative and only those beneath the vault's own prefix are in
   * the vault. That is `vaultRelativePath`'s third branch, and it is
   * driven for real here — the mapping is NOT stubbed — so deleting the
   * branch makes the dispatch fall to Electron and this test fail.
   */
  const REPO = "/repo";
  const VAULT = "/repo/vault";

  it("row under the vault prefix that IS indexed uses the vault trash", async () => {
    const file = new TFile("note.md");
    const h = makeView({
      repoRoot: REPO,
      vaultBase: VAULT,
      // Only the vault-relative path resolves; anything else is unindexed.
      entry: undefined
    });
    const bag = h.view as unknown as Record<string, unknown>;
    (bag.app as { vault: { getAbstractFileByPath: unknown } }).vault
      .getAbstractFileByPath = (path: string) =>
      path === "note.md" ? file : null;

    runTrash(h.view, "Remove", change("vault/note.md"));
    await h.settle();
    expect(h.calls.trashFile).toEqual([file]);
    expect(h.calls.trashItem).toEqual([]);
  });

  it("row OUTSIDE the vault prefix takes the system trash", async () => {
    // The other half of the same branch: a sibling of the vault
    // directory maps to null and must not be handed to trashFile.
    const h = makeView({ repoRoot: REPO, vaultBase: VAULT, entry: null });
    runTrash(h.view, "Remove", change("docs/readme.md"));
    await h.settle();
    expect(h.calls.trashFile).toEqual([]);
    expect(h.calls.trashItem).toEqual(["/repo/docs/readme.md"]);
  });

  it("an indexed row under the vault prefix opens in a tab", async () => {
    const file = new TFile("note.md");
    const h = makeView({ repoRoot: REPO, vaultBase: VAULT });
    const bag = h.view as unknown as Record<string, unknown>;
    (bag.app as { vault: { getAbstractFileByPath: unknown } }).vault
      .getAbstractFileByPath = (path: string) =>
      path === "note.md" ? file : null;

    openRow(h.view, change("vault/note.md"));
    await h.settle();
    expect(h.calls.openFile).toEqual([file]);
    expect(h.calls.openPath).toEqual([]);
  });
});

/**
 * The STAGED-DELETION reset. This row kind is the one with NO FILE ON
 * DISK, so its whole requirement is negative as much as positive: it
 * must reach git, and it must reach NOTHING ELSE. Driven through
 * `runRowAction` rather than the private restore method, because the
 * branch under test is the dispatch — routing it to `runTrash`, or
 * merely letting it consult the vault index on the way past, is the
 * failure this file exists to catch, and both would be invisible to a
 * test that called the restore directly.
 */
function runRowAction(
  view: GitView,
  item: { action: "open" | "reset" | "remove"; title: string; icon: string },
  c: FileChange
): void {
  (
    view as unknown as {
      runRowAction(i: unknown, c: FileChange): void;
    }
  ).runRowAction(item, c);
}

const RESET_ITEM = {
  action: "reset" as const,
  title: "Reset changes",
  icon: "rotate-ccw"
};

function stagedDeletion(path = "notes/gone.md"): FileChange {
  return { path, kind: "deleted", area: "staged" };
}

/**
 * The modals opened during one test. The obsidian mock has no registry,
 * so `Modal.prototype.open` is wrapped here rather than in the shared
 * mock: this file is the only consumer, and the real `onOpen()` still
 * runs underneath — so the buttons found below are the ones the REAL
 * `ConfirmModal` built from the REAL `confirmCopy()` output, not a
 * restatement of the expected copy.
 */
const opened: Modal[] = [];
const realOpen = Modal.prototype.open;
Modal.prototype.open = function patchedOpen(this: Modal): void {
  opened.push(this);
  realOpen.call(this);
};

/** Click the confirm (CTA) button of the modal just opened. */
function confirmLastModal(): void {
  const modal = lastModal();
  const buttons = modal.contentEl.findAllByClass("mod-warning");
  expect(buttons).toHaveLength(1);
  buttons[0].dispatch("click");
}

function lastModal(): Modal {
  expect(opened.length).toBeGreaterThan(0);
  return opened[opened.length - 1];
}

describe("staged-deletion reset — a PURE git operation", () => {
  it("runs the atomic restore and never touches the vault or Electron", async () => {
    const h = makeView({ entry: new TFile("notes/gone.md") });
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    confirmLastModal();
    await h.settle();
    // TWO git calls now, in this order: the EXECUTION-TIME collision
    // probe and then the restore it authorises. The probe is not
    // optional decoration — its position immediately before the
    // destructive command, inside the queued write, is the fix.
    expect(h.calls.git).toEqual([
      // Ancestors as pathspecs too: the restore writes `notes` as well
      // as `notes/gone.md`, so the probe must ask about both or a file
      // at `notes` reads as clear.
      ["ls-files", "--others", "-z", "--", "notes", "notes/gone.md"],
      [
        "restore",
        "--source=HEAD",
        "--staged",
        "--worktree",
        "--",
        "notes/gone.md"
      ]
    ]);
    // The negatives, which are the point. `entry` above is deliberately
    // a real TFile: even when Obsidian WOULD have an entry for this
    // path, none of the file-acting machinery may be reached.
    expect(h.calls.trashFile).toEqual([]);
    expect(h.calls.trashItem).toEqual([]);
    expect(h.calls.openFile).toEqual([]);
    expect(h.calls.openPath).toEqual([]);
    // Not even the LOOKUP: `indexedEntryFor` exists only to name a trash
    // can, and there is no trash here. Short-circuited before it in
    // runRowAction so the restore cannot drift into the trash branch.
    expect(h.calls.vaultLookups).toEqual([]);
    expect(h.calls.refreshes).toBe(1);
    expect(Notice.messages).toEqual([]);
  });

  it("does the same for a row Obsidian does not index", async () => {
    // `.obsidian/**` with show-hidden-files off — the acceptance path.
    // Nothing about the mechanism changes, because there is no mechanism
    // switch on this row at all.
    const h = makeView({ entry: null });
    runRowAction(h.view, RESET_ITEM, stagedDeletion(".obsidian/app.json"));
    confirmLastModal();
    await h.settle();
    expect(h.calls.git).toEqual([
      ["ls-files", "--others", "-z", "--", ".obsidian", ".obsidian/app.json"],
      [
        "restore",
        "--source=HEAD",
        "--staged",
        "--worktree",
        "--",
        ".obsidian/app.json"
      ]
    ]);
    expect(h.calls.trashItem).toEqual([]);
    expect(h.calls.vaultLookups).toEqual([]);
  });

  it("confirms first — cancelling runs no git at all", async () => {
    const h = makeView();
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    // Open, but not confirmed. The modal's own Cancel does nothing but
    // close, so simply not clicking the CTA is the cancel path.
    await h.settle();
    expect(h.calls.git).toEqual([]);
    expect(h.calls.refreshes).toBe(0);
  });

  it("the modal says RESTORE, not discard — and never names a trash", () => {
    const h = makeView({ entry: new TFile("notes/gone.md") });
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    const modal = lastModal();
    const text = `${modal.titleEl.allText()} ${modal.contentEl.allText()}`;
    expect(text).toContain("notes/gone.md");
    expect(text).toContain("brings the file back");
    expect(text).toContain("Restore file");
    expect(text).not.toContain("cannot be recovered");
    expect(text).not.toContain("trash");
  });

  it("a git failure surfaces a Notice and still refreshes — nothing unhandled", async () => {
    // Only the RESTORE fails here. The execution-time probe must succeed
    // for the restore to be reached at all, so a blanket failure would
    // exercise the refusal path instead of this one.
    const h = makeView({
      gitResultFor: (args) =>
        args[0] === "restore"
          ? {
              ok: false,
              kind: "failed",
              message: "fatal: pathspec did not match",
              exitCode: 1
            }
          : undefined
    });
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    confirmLastModal();
    await h.settle();
    expect(Notice.messages).toEqual([
      "Reset failed: fatal: pathspec did not match"
    ]);
    // The scheduler fires either way: the pane must re-read git rather
    // than keep painting a row whose fate it no longer knows.
    expect(h.calls.refreshes).toBe(1);
    expect(h.calls.trashItem).toEqual([]);
  });

  it("runs ONE command, so there is no half-applied state to recover from", async () => {
    // Recorded deliberately rather than leaving the case silently
    // missing: the reset uses the single atomic `git restore
    // --source=HEAD --staged --worktree` precisely BECAUSE the two-step
    // alternative — `restore --staged` then `checkout --` — can fail
    // between its halves and leave the deletion unstaged with the file
    // still gone. There is no window between two commands here to test,
    // and this assertion is what keeps that true: a future "fix" that
    // splits the restore into two invocations fails here.
    const h = makeView();
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    confirmLastModal();
    await h.settle();
    // Exactly one RESTORE. The other call is the read-only collision
    // probe, which mutates nothing and so cannot half-apply; the
    // requirement is about the MUTATING command.
    const mutating = h.calls.git.filter((a) => a[0] !== "ls-files");
    expect(mutating).toHaveLength(1);
    expect(mutating[0][0]).toBe("restore");
  });

  it("is a no-op with no runner configured — no throw, no modal side effect", async () => {
    const h = makeView({ runner: null });
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    confirmLastModal();
    await h.settle();
    expect(h.calls.git).toEqual([]);
    expect(h.calls.refreshes).toBe(0);
  });

  it("an UNSTAGED deletion still restores from the INDEX, after the live probe", async () => {
    // The narrowed rule must not leak: every other row kind still
    // restores from the INDEX via `checkout --`. Since issue #1 an
    // unstaged deletion runs the same live collision probe first, because
    // `checkout --` recreates the file and its parent folders with force.
    const h = makeView();
    const unstagedDeletion: FileChange = {
      path: "notes/gone.md",
      kind: "deleted",
      area: "unstaged"
    };
    runRowAction(h.view, RESET_ITEM, unstagedDeletion);
    confirmLastModal();
    await h.settle();
    expect(h.calls.git).toEqual([
      ["ls-files", "--others", "-z", "--", "notes", "notes/gone.md"],
      ["checkout", "--", "notes/gone.md"]
    ]);
  });

  it("an UNSTAGED deletion is REFUSED when the live probe finds something in the way", async () => {
    const h = makeView({
      gitResultFor: (args) =>
        args[0] === "ls-files"
          ? { ok: true, stdout: "notes\0" }
          : undefined
    });
    Notice.clear();
    runRowAction(h.view, RESET_ITEM, {
      path: "notes/gone.md",
      kind: "deleted",
      area: "unstaged"
    });
    confirmLastModal();
    await h.settle();
    // The probe ran; the checkout did not.
    expect(h.calls.git).toEqual([
      ["ls-files", "--others", "-z", "--", "notes", "notes/gone.md"]
    ]);
    expect(Notice.messages).toHaveLength(1);
    expect(Notice.messages[0]).toContain("notes exists and is not a folder");
  });

  it("an UNSTAGED deletion whose collision is already known opens NO modal", async () => {
    const row: FileChange = {
      path: "notes/gone.md",
      kind: "deleted",
      area: "unstaged"
    };
    const h = makeView({
      status: {
        branch: "main",
        upstream: null,
        ab: null,
        staged: [],
        unstaged: [row],
        untracked: [{ path: "notes", kind: "untracked", area: "untracked" }],
        conflicted: []
      }
    });
    Notice.clear();
    const before = opened.length;
    runRowAction(h.view, RESET_ITEM, row);
    await h.settle();
    expect(opened.length).toBe(before);
    expect(h.calls.git).toEqual([]);
    expect(Notice.messages).toEqual([
      refusalNotice("notes/gone.md", "collided")
    ]);
  });

  /** A real repo root holding `notes/a.md`, so the row's file is on disk. */
  function rootWithFile(): string {
    const root = mkdtempSync(join(tmpdir(), "bg-reset-"));
    mkdirSync(join(root, "notes"));
    writeFileSync(join(root, "notes/a.md"), "EDITED\n");
    return root;
  }

  it("a MODIFIED row with its file on disk runs no probe", async () => {
    // Only a reset that brings back a MISSING file is guarded; every
    // other tracked reset is the single checkout it always was.
    const root = rootWithFile();
    const h = makeView({ repoRoot: root });
    runRowAction(h.view, RESET_ITEM, {
      path: "notes/a.md",
      kind: "modified",
      area: "unstaged"
    });
    confirmLastModal();
    await h.settle();
    expect(h.calls.git).toEqual([["checkout", "--", "notes/a.md"]]);
    rmSync(root, { recursive: true, force: true });
  });

  it("a MODIFIED row whose file VANISHED since the refresh is checked live", async () => {
    // The cached status still says "modified", but the file is gone and
    // a file named `notes` sits where its folder was. The choice to check
    // is made from the disk at execution time, so the probe runs and the
    // checkout does not.
    const root = mkdtempSync(join(tmpdir(), "bg-reset-"));
    writeFileSync(join(root, "notes"), "PRECIOUS\n");
    const h = makeView({
      repoRoot: root,
      gitResultFor: (args) =>
        args[0] === "ls-files" ? { ok: true, stdout: "notes\0" } : undefined
    });
    Notice.clear();
    runRowAction(h.view, RESET_ITEM, {
      path: "notes/a.md",
      kind: "modified",
      area: "unstaged"
    });
    confirmLastModal();
    await h.settle();
    expect(h.calls.git).toEqual([
      ["ls-files", "--others", "-z", "--", "notes", "notes/a.md"]
    ]);
    expect(Notice.messages[0]).toContain("notes exists and is not a folder");
    expect(readFileSync(join(root, "notes"), "utf8")).toBe("PRECIOUS\n");
    rmSync(root, { recursive: true, force: true });
  });

  it("a modified SUBMODULE (a folder at the leaf) resets without a probe", async () => {
    // On a row that is not deleted, a folder at the path is the
    // submodule itself, not an obstruction.
    const root = mkdtempSync(join(tmpdir(), "bg-reset-"));
    mkdirSync(join(root, "sub"));
    const h = makeView({ repoRoot: root });
    runRowAction(h.view, RESET_ITEM, {
      path: "sub",
      kind: "modified",
      area: "unstaged"
    });
    confirmLastModal();
    await h.settle();
    expect(h.calls.git).toEqual([["checkout", "--", "sub"]]);
    rmSync(root, { recursive: true, force: true });
  });

  it("a MODIFIED row reached through a SYMLINKED parent is checked live", async () => {
    // `checkout --` would replace the symlink `notes` with a real folder,
    // so a file found through it does not count as the row's own.
    const root = mkdtempSync(join(tmpdir(), "bg-reset-"));
    mkdirSync(join(root, "elsewhere"));
    writeFileSync(join(root, "elsewhere/a.md"), "THERE\n");
    symlinkSync(join(root, "elsewhere"), join(root, "notes"));
    const h = makeView({ repoRoot: root });
    Notice.clear();
    runRowAction(h.view, RESET_ITEM, {
      path: "notes/a.md",
      kind: "modified",
      area: "unstaged"
    });
    confirmLastModal();
    await h.settle();
    expect(h.calls.git[0][0]).toBe("ls-files");
    expect(h.calls.git.some((a) => a[0] === "checkout")).toBe(false);
    expect(Notice.messages[0]).toContain("notes exists and is not a folder");
    rmSync(root, { recursive: true, force: true });
  });

  it("a staged MODIFICATION's reset still never touches the index", async () => {
    // The no-unstage guarantee, asserted at the dispatch rather than
    // only at the argv builder: a staged-only row's reset is a checkout
    // from the index — a no-op — and must not have become an unstage.
    const root = rootWithFile();
    const h = makeView({ repoRoot: root });
    const stagedMod: FileChange = {
      path: "notes/a.md",
      kind: "modified",
      area: "staged"
    };
    runRowAction(h.view, RESET_ITEM, stagedMod);
    confirmLastModal();
    await h.settle();
    expect(h.calls.git).toEqual([["checkout", "--", "notes/a.md"]]);
    expect(h.calls.git[0]).not.toContain("--staged");
    rmSync(root, { recursive: true, force: true });
  });
});

/**
 * The COLLIDED staged deletion.
 *
 * `git rm a.md` then writing a new `a.md` gives one path two rows — a
 * staged deletion and an untracked file — and the atomic restore
 * overwrites the new file with HEAD's content. That content was never
 * committed and reaches no trash, so it is unrecoverable — the one
 * outcome a row action must never have.
 *
 * These are the VIEW-level assertions: that **no destructive git command
 * runs** for such a row. The pure decision is asserted in
 * tests/menu.test.ts; the real-git proof that the overwrite is genuine
 * is in tests/runner.test.ts.
 */
function collidedStatus(path = "notes/gone.md"): GitStatus {
  return {
    branch: "main",
    upstream: null,
    ab: null,
    staged: [{ path, kind: "deleted", area: "staged" }],
    unstaged: [],
    untracked: [{ path, kind: "untracked", area: "untracked" }],
    conflicted: []
  };
}

function showRowMenu(view: GitView, c: FileChange): boolean {
  return (
    view as unknown as {
      showRowMenu(c: FileChange, pos: { x: number; y: number }): boolean;
    }
  ).showRowMenu(c, { x: 0, y: 0 });
}

describe("staged-deletion reset — REFUSED when the file has been recreated", () => {
  it("runs NO git command and opens NO modal", async () => {
    // The central assertion. Driven through `runRowAction`, the same
    // entrance a menu click uses, so a guard that only existed in
    // `rowMenuItems` would not satisfy it.
    const h = makeView({ status: collidedStatus() });
    const before = opened.length;
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    await h.settle();
    expect(h.calls.git).toEqual([]);
    expect(opened.length).toBe(before);
    expect(h.calls.refreshes).toBe(0);
    // And nothing else destructive either.
    expect(h.calls.trashFile).toEqual([]);
    expect(h.calls.trashItem).toEqual([]);
  });

  it("explains itself in a Notice rather than failing silently", async () => {
    const h = makeView({ status: collidedStatus() });
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    await h.settle();
    expect(Notice.messages).toHaveLength(1);
    const msg = Notice.messages[0];
    expect(msg).toContain("notes/gone.md");
    // The user's remedy has to be in the message: this is the only place
    // they are told the row is not broken, just blocked.
    expect(msg).toContain("Move it aside");
    // And it must NOT repeat the modal's safety sentence, which does not
    // apply here — this IS the collision the sentence defers to. Both
    // retired absolutes are pinned out too, so neither can come back
    // through this path.
    expect(msg).not.toContain("Nothing is discarded");
    expect(msg).not.toContain("nothing here to discard");
    expect(msg).not.toContain("cancelled rather than written over");
  });

  it("the MENU withholds the item, so the refusal is not the first thing seen", async () => {
    // Belt and braces, and in that order: the item is absent at build
    // time, so a user normally never reaches the Notice above. An empty
    // descriptor list means showRowMenu opens nothing and returns false,
    // which is also what leaves the keyboard entrance's key unconsumed.
    const h = makeView({ status: collidedStatus() });
    expect(showRowMenu(h.view, stagedDeletion())).toBe(false);
    // The same row without the recreated file still gets its menu.
    const clean = makeView({
      status: {
        ...collidedStatus(),
        untracked: []
      }
    });
    expect(showRowMenu(clean.view, stagedDeletion())).toBe(true);
  });

  it("a collision APPEARING under the open modal still refuses at confirm time", async () => {
    // The live-refresh window: the menu was built against a clean
    // status, the modal opened describing a check that had already run
    // clean, and the file came back before the user clicked Restore. The
    // confirm callback re-checks, so a stale reading cannot reach a
    // write.
    const h = makeView({ status: { ...collidedStatus(), untracked: [] } });
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    expect(opened.length).toBeGreaterThan(0);
    // The refresh lands while the dialog sits open.
    (h.view as unknown as { status: GitStatus }).status = collidedStatus();
    confirmLastModal();
    await h.settle();
    expect(h.calls.git).toEqual([]);
    expect(Notice.messages).toHaveLength(1);
    expect(Notice.messages[0]).toContain("notes/gone.md");
  });

  it("an UNRELATED untracked row does not block the restore", async () => {
    // The guard keys on the exact path. A repo with untracked files in
    // it — which is most repos — must not lose the restore on every
    // staged deletion.
    const h = makeView({
      status: {
        ...collidedStatus(),
        untracked: [
          { path: "notes/other.md", kind: "untracked", area: "untracked" }
        ]
      }
    });
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    confirmLastModal();
    await h.settle();
    expect(h.calls.git).toEqual([
      // Ancestors as pathspecs too: the restore writes `notes` as well
      // as `notes/gone.md`, so the probe must ask about both or a file
      // at `notes` reads as clear.
      ["ls-files", "--others", "-z", "--", "notes", "notes/gone.md"],
      [
        "restore",
        "--source=HEAD",
        "--staged",
        "--worktree",
        "--",
        "notes/gone.md"
      ]
    ]);
  });

  /**
   * THE IGNORED RECREATION, at the view.
   *
   * `statusArgs()` runs `--untracked-files=all` and NOT `--ignored`, so
   * when the recreated path is `.gitignore`d git emits the staged
   * deletion row and NO untracked row: `status.untracked` is EMPTY while
   * a precious file really does sit at that path. Every status in this
   * block therefore has an empty `untracked` — that is the whole shape
   * of the bug — and the refusal has to come from the probe instead.
   */
  describe("when the recreated file is IGNORED and status cannot see it", () => {
    const IGNORED = ".obsidian/app.json";
    const ignoredRow: FileChange = {
      path: IGNORED,
      kind: "deleted",
      area: "staged"
    };
    /** What git really reports: a staged deletion and nothing else. */
    const ignoredStatus = (): GitStatus => ({
      branch: "main",
      upstream: null,
      ab: null,
      staged: [ignoredRow],
      unstaged: [],
      untracked: [],
      conflicted: []
    });

    it("runs NO git command, because the probe saw the file", async () => {
      // The assertion that would have failed before the fix. Note the
      // empty `untracked`: a status-only guard has nothing to fire on.
      const h = makeView({
        status: ignoredStatus(),
        recreatedPaths: new Set([IGNORED])
      });
      const before = opened.length;
      runRowAction(h.view, RESET_ITEM, ignoredRow);
      await h.settle();
      expect(h.calls.git).toEqual([]);
      expect(opened.length).toBe(before);
      expect(h.calls.trashFile).toEqual([]);
      expect(h.calls.trashItem).toEqual([]);
      expect(Notice.messages[0]).toContain(IGNORED);
    });

    it("the MENU withholds the item too", () => {
      const h = makeView({
        status: ignoredStatus(),
        recreatedPaths: new Set([IGNORED])
      });
      expect(showRowMenu(h.view, ignoredRow)).toBe(false);
    });

    it("WITHOUT the probe the very same status lets the write through", async () => {
      // The bug, pinned. Identical status, probe absent — and the
      // destructive command runs. This is the data loss as reproduced,
      // and it is here so that deleting the probe wiring fails a test
      // rather than quietly restoring the data-loss path.
      const h = makeView({ status: ignoredStatus(), recreatedPaths: null });
      runRowAction(h.view, RESET_ITEM, ignoredRow);
      confirmLastModal();
      await h.settle();
      // The execution-time probe answers "clear" here — the harness's
      // default stdout is empty — so it authorises the restore rather
      // than substituting for the missing cached source.
      expect(h.calls.git).toEqual([
        ["ls-files", "--others", "-z", "--", ".obsidian", IGNORED],
        ["restore", "--source=HEAD", "--staged", "--worktree", "--", IGNORED]
      ]);
    });

    it("a collision the probe finds under the OPEN modal still refuses", async () => {
      // Same live-refresh window as the plain case, through the probe:
      // the menu and the click both passed against a probe that had not
      // yet seen the file, and the refresh that did lands while the
      // dialog sits open. The confirm callback re-reads the field.
      const h = makeView({ status: ignoredStatus(), recreatedPaths: new Set() });
      runRowAction(h.view, RESET_ITEM, ignoredRow);
      expect(opened.length).toBeGreaterThan(0);
      (
        h.view as unknown as { recreatedPaths: ReadonlySet<string> }
      ).recreatedPaths = new Set([IGNORED]);
      confirmLastModal();
      await h.settle();
      expect(h.calls.git).toEqual([]);
      expect(Notice.messages).toHaveLength(1);
      expect(Notice.messages[0]).toContain(IGNORED);
    });

    it("an empty probe leaves the restore available", async () => {
      // The other half: a probe that RAN and found nothing must not
      // disarm the row, or the guard would block every staged deletion.
      const h = makeView({ status: ignoredStatus(), recreatedPaths: new Set() });
      runRowAction(h.view, RESET_ITEM, ignoredRow);
      confirmLastModal();
      await h.settle();
      expect(h.calls.git).toEqual([
        ["ls-files", "--others", "-z", "--", ".obsidian", IGNORED],
        ["restore", "--source=HEAD", "--staged", "--worktree", "--", IGNORED]
      ]);
    });

    /**
     * THE WIRING ITSELF — `probeDeletions()`.
     *
     * The cases above hand `recreatedPaths` to the view directly, which
     * proves the GUARD reads it but says nothing about whether anything
     * ever FILLS it. Deleting the refresh's `this.recreatedPaths =`
     * assignment left all of them green — a mutation check caught that,
     * and these close it. Without them the probe could be wired to
     * nothing and every other test in this file would still pass.
     */
    describe("probeDeletions fills the field", () => {
      const probe = (
        view: GitView,
        status: GitStatus
      ): Promise<ReadonlySet<string>> =>
        (
          view as unknown as {
            probeDeletions(s: GitStatus): Promise<ReadonlySet<string>>;
          }
        ).probeDeletions(status);

      it("runs ONE ls-files for the WHOLE set, and none otherwise", async () => {
        const h = makeView({});
        const status: GitStatus = {
          branch: "main",
          upstream: null,
          ab: null,
          staged: [
            { path: "a.md", kind: "deleted", area: "staged" },
            // Not a deletion: must not be probed.
            { path: "b.md", kind: "modified", area: "staged" }
          ],
          // An UNSTAGED deletion is probed too: its `checkout --` writes
          // the same paths with the same force (issue #1).
          unstaged: [{ path: "c.md", kind: "deleted", area: "unstaged" }],
          untracked: [],
          conflicted: []
        };
        await probe(h.view, status);
        expect(h.calls.git).toEqual([
          ["ls-files", "--others", "-z", "--", "a.md", "c.md"]
        ]);
      });

      it("BATCHES many staged deletions into a single spawn", async () => {
        // This used to be one spawn per row, on EVERY refresh — and the
        // `/` sweep makes a 300-row staged-deletion set one click away,
        // at ~22 ms per spawn.
        const h = makeView({});
        const paths = Array.from({ length: 300 }, (_, i) => `notes/n${i}.md`);
        await probe(h.view, {
          branch: "main",
          upstream: null,
          ab: null,
          staged: paths.map((path) => ({
            path,
            kind: "deleted" as const,
            area: "staged" as const
          })),
          unstaged: [],
          untracked: [],
          conflicted: []
        });
        expect(h.calls.git).toHaveLength(1);
        const argv = h.calls.git[0];
        expect(argv.slice(0, 4)).toEqual(["ls-files", "--others", "-z", "--"]);
        // Every leaf is asked about, and `notes` — the shared ancestor —
        // exactly once rather than 300 times.
        for (const p of paths) expect(argv).toContain(p);
        expect(argv.filter((a) => a === "notes")).toHaveLength(1);
      });

      it("asks about every ANCESTOR as well as the leaf", async () => {
        // The ancestor invariant at the refresh site: the menu must be
        // shaped by the same path set the execution-time guard checks,
        // or it offers a Reset the guard then refuses.
        const h = makeView({});
        await probe(h.view, {
          branch: "main",
          upstream: null,
          ab: null,
          staged: [{ path: "a/b/c.md", kind: "deleted", area: "staged" }],
          unstaged: [],
          untracked: [],
          conflicted: []
        });
        expect(h.calls.git).toEqual([
          ["ls-files", "--others", "-z", "--", "a", "a/b", "a/b/c.md"]
        ]);
      });

      it("marks the row whose ANCESTOR the batched probe found", async () => {
        // And attributes it to the right row: `a/b` blocks `a/b/c.md`
        // and says nothing about the unrelated `x/y.md` in the same
        // batch.
        const h = makeView({
          gitResultFor: () => ({ ok: true, stdout: "a/b\0" })
        });
        const found = await probe(h.view, {
          branch: "main",
          upstream: null,
          ab: null,
          staged: [
            { path: "a/b/c.md", kind: "deleted", area: "staged" },
            { path: "x/y.md", kind: "deleted", area: "staged" }
          ],
          unstaged: [],
          untracked: [],
          conflicted: []
        });
        expect(found.has("a/b/c.md")).toBe(true);
        expect(found.has("x/y.md")).toBe(false);
      });

      it("makes NO git call when there is no deletion", async () => {
        // The common status. The probe must cost nothing there.
        const h = makeView({});
        await probe(h.view, {
          branch: "main",
          upstream: null,
          ab: null,
          staged: [{ path: "b.md", kind: "modified", area: "staged" }],
          unstaged: [],
          untracked: [],
          conflicted: []
        });
        expect(h.calls.git).toEqual([]);
      });

      it("returns the paths whose probe found a file, and only those", async () => {
        const h = makeView({
          gitResultFor: (args) =>
            // One batched call carrying BOTH pathspecs; git reports only
            // the one that is actually occupied.
            args.includes("hit.md")
              ? { ok: true, stdout: "hit.md\0" }
              : { ok: true, stdout: "" }
        });
        const found = await probe(h.view, {
          branch: "main",
          upstream: null,
          ab: null,
          staged: [
            { path: "hit.md", kind: "deleted", area: "staged" },
            { path: "miss.md", kind: "deleted", area: "staged" }
          ],
          unstaged: [],
          untracked: [],
          conflicted: []
        });
        // ATTRIBUTION: one shared result set, and each row reads only
        // its own answer out of it. A batched probe that marked every
        // row because ANY row collided would pass a laxer assertion.
        expect(found.has("hit.md")).toBe(true);
        expect(found.has("miss.md")).toBe(false);
      });

      it("counts a FILESYSTEM occupancy as a collision, with git silent", async () => {
        // The case-only collision, at the REFRESH site rather than the
        // execution site. Without this, a case-only collision leaves the
        // menu offering a Reset whose modal promises "Nothing is
        // discarded" and which the real guard then refuses — the two
        // halves of the guard disagreeing about the same row.
        //
        // git reports NOTHING here (exactly what an exact-match probe
        // returns for `Readme.md` when `readme.md` is what exists), so
        // only the `lstat` can see the file.
        const dir = mkdtempSync(join(tmpdir(), "dgit-probefs-"));
        writeFileSync(join(dir, "occupied.md"), "PRECIOUS\n");
        const h = makeView({
          repoRoot: dir,
          gitResultFor: () => ({ ok: true, stdout: "" })
        });
        const found = await probe(h.view, {
          branch: "main",
          upstream: null,
          ab: null,
          staged: [
            { path: "occupied.md", kind: "deleted", area: "staged" },
            { path: "absent.md", kind: "deleted", area: "staged" }
          ],
          unstaged: [],
          untracked: [],
          conflicted: []
        });
        expect(found.has("occupied.md")).toBe(true);
        // And the negative control: an absent path is still clear, so
        // this is not a guard that marks everything.
        expect(found.has("absent.md")).toBe(false);
        rmSync(dir, { recursive: true, force: true });
      });

      it("counts a DIRECTORY at the path as a collision", async () => {
        // `ls-files --others` names the files inside, not the path.
        const h = makeView({
          gitResultFor: () => ({ ok: true, stdout: "d.md/inner.txt\0" })
        });
        const found = await probe(h.view, {
          branch: "main",
          upstream: null,
          ab: null,
          staged: [{ path: "d.md", kind: "deleted", area: "staged" }],
          unstaged: [],
          untracked: [],
          conflicted: []
        });
        expect(found.has("d.md")).toBe(true);
      });

      it("a FAILED probe marks the path COLLIDED, never a false safe", async () => {
        // It used to `continue` — the path fell out of the set, and
        // downstream that is INDISTINGUISHABLE from "probed fine,
        // nothing there". On an operation that destroys an uncommitted
        // file with no trash behind it, an unknown must not read as
        // safe, so the failure joins the set and the menu withholds the
        // item.
        const h = makeView({
          gitResultFor: () => ({
            ok: false,
            kind: "failed",
            message: "boom",
            exitCode: 1
          })
        });
        const found = await probe(h.view, {
          branch: "main",
          upstream: null,
          ab: null,
          staged: [{ path: "a.md", kind: "deleted", area: "staged" }],
          unstaged: [],
          untracked: [],
          conflicted: []
        });
        expect(found.has("a.md")).toBe(true);
      });

      /**
       * `refresh()` must ACTUALLY STORE the probe's answer.
       *
       * Everything above proves the guard reads `recreatedPaths` and
       * that `probeDeletions` computes it. Neither notices if the
       * refresh drops the result on the floor — deleting the
       * `this.recreatedPaths = ...` assignment left all of them green,
       * which is precisely the "test that passes against the bug" this
       * suite exists to avoid. So the real `refresh()` runs here, with
       * only its two painting collaborators stubbed.
       */
      it("REFRESH stores the probe answer where the guard reads it", async () => {
        const h = makeView({
          gitResultFor: (args) => {
            if (args[0] === "status") {
              // A staged deletion at an IGNORED path: the `1 D.` record
              // and no `?` record, exactly as git emits it.
              return {
                ok: true,
                stdout:
                  "# branch.head main\0" +
                  "1 D. N... 100644 000000 000000 abc def .obsidian/app.json\0"
              };
            }
            if (args[0] === "ls-files") {
              return { ok: true, stdout: ".obsidian/app.json\0" };
            }
            return { ok: true, stdout: "" };
          }
        });
        const bag = h.view as unknown as Record<string, unknown>;
        // The two collaborators refresh() calls that need a painted DOM.
        bag.render = () => undefined;
        bag.reconcileHistory = async () => undefined;
        bag.renderDiffPlaceholder = () => undefined;
        bag.configGeneration = 0;

        await (h.view as unknown as { refresh(): Promise<void> }).refresh();

        const stored = bag.recreatedPaths as ReadonlySet<string> | null;
        expect(stored).not.toBeNull();
        expect(stored!.has(".obsidian/app.json")).toBe(true);

        // And the guard, reading the field the refresh just filled,
        // refuses — the whole chain, with nothing hand-fed.
        const row: FileChange = {
          path: ".obsidian/app.json",
          kind: "deleted",
          area: "staged"
        };
        expect(showRowMenu(h.view, row)).toBe(false);
      });

      it("makes no git call with no runner configured", async () => {
        const h = makeView({ runner: null });
        const found = await probe(h.view, {
          branch: "main",
          upstream: null,
          ab: null,
          staged: [{ path: "a.md", kind: "deleted", area: "staged" }],
          unstaged: [],
          untracked: [],
          conflicted: []
        });
        expect(found.size).toBe(0);
        expect(h.calls.git).toEqual([]);
      });
    });

    it("a probe hit on an UNRELATED path does not block this row", async () => {
      const h = makeView({
        status: ignoredStatus(),
        recreatedPaths: new Set(["notes/somewhere-else.md"])
      });
      runRowAction(h.view, RESET_ITEM, ignoredRow);
      confirmLastModal();
      await h.settle();
      expect(h.calls.git).toEqual([
        ["ls-files", "--others", "-z", "--", ".obsidian", IGNORED],
        ["restore", "--source=HEAD", "--staged", "--worktree", "--", IGNORED]
      ]);
    });
  });
});

/**
 * The `/` sweep button writes WITHOUT confirming.
 *
 * This requirement previously lived in tests/groups.test.ts as a
 * check that `groups.ts` exports no identifier matching /confirm/i. That
 * guarded nothing — a confirmation would be added HERE, in
 * `renderFolderRow()`, so the export list would be unchanged and the
 * assertion would stay green through the exact regression it named.
 *
 * So the button is RENDERED and CLICKED, and the assertion is behavioural:
 * the git write happens, and `Modal.prototype.open` is never called. The
 * `opened` registry above is the same one the staged-deletion cases use,
 * so "no modal" means the real thing here.
 */
function renderFolderRow(
  view: GitView,
  node: { path: string; dirs: string[]; label: string; folders: []; files: [] },
  action: "stage" | "unstage",
  paths: string[]
): { row: FakeElLike; button: FakeElLike | null } {
  const container = new FakeEl("div");
  return (
    view as unknown as {
      renderFolderRow(
        c: unknown,
        r: unknown,
        s: string,
        a: string,
        p: string[]
      ): { row: FakeElLike; button: FakeElLike | null };
    }
  ).renderFolderRow(
    container,
    { node, depth: 0, open: true },
    action === "stage" ? "unstaged" : "staged",
    action,
    paths
  );
}

interface FakeElLike {
  attrs: Record<string, string>;
  dispatch(type: string, init?: Record<string, unknown>): void;
}

/** The repo-root node: `path: ""` is what makes `renderFolderRow` treat
 *  it as "/" rather than a named folder. */
const ROOT_NODE = {
  path: "",
  dirs: [""],
  label: "",
  folders: [] as [],
  files: [] as []
};

describe("the `/` sweep button writes WITHOUT confirming", () => {
  it("stages the whole recursive set on one click, and opens NO modal", async () => {
    const h = makeView();
    // The cursor must be unset or renderFolderRow consults sameCursor;
    // Object.create leaves it undefined, which is falsy either way.
    const paths = ["a.md", "docs/b.md", "docs/deep/c.md"];
    const { button } = renderFolderRow(h.view, ROOT_NODE, "stage", paths);
    expect(button).not.toBeNull();

    const before = opened.length;
    button!.dispatch("click");
    await h.settle();

    // The write actually happened — a test that only asserted "no modal"
    // would pass if the button did nothing at all.
    expect(h.calls.git).toEqual([["add", "--", ...paths]]);
    expect(h.calls.refreshes).toBe(1);
    // And nothing asked the user first. THIS is the requirement.
    expect(opened.length).toBe(before);
    expect(Notice.messages).toEqual([]);
  });

  it("unstages the whole set on one click, also without confirming", async () => {
    // The Staged zone's mirror button. It dismantles a
    // deliberately-built commit, which is the one that most invites a
    // confirmation — so it is pinned explicitly rather than assumed to
    // follow from the stage case.
    const h = makeView();
    const paths = ["a.md", "docs/b.md"];
    const { button } = renderFolderRow(h.view, ROOT_NODE, "unstage", paths);
    const before = opened.length;
    button!.dispatch("click");
    await h.settle();

    expect(h.calls.git).toEqual([
      ["restore", "--staged", "--", "a.md", "docs/b.md"]
    ]);
    expect(opened.length).toBe(before);
  });

  it("a NAMED folder's button is the same path and also does not confirm", async () => {
    // The root is not special here: every folder row shares this code.
    const h = makeView();
    const { button } = renderFolderRow(
      h.view,
      { ...ROOT_NODE, path: "docs", dirs: ["docs"], label: "docs" },
      "stage",
      ["docs/b.md"]
    );
    const before = opened.length;
    button!.dispatch("click");
    await h.settle();
    expect(h.calls.git).toEqual([["add", "--", "docs/b.md"]]);
    expect(opened.length).toBe(before);
  });

  it("the root button's LABEL claims the whole repository, matching what it submits", () => {
    // The label change. A button that sweeps the zone while saying "at
    // the repository root" is the lie this label removes, and the
    // aria-label is what a screen reader reads out before the click.
    const h = makeView();
    const { button } = renderFolderRow(h.view, ROOT_NODE, "stage", ["a.md"]);
    expect(button!.attrs["aria-label"]).toBe("Stage all files in this repository");
  });
});

/**
 * THE EXECUTION-TIME COLLISION CHECK.
 *
 * Each of the earlier guards evaluates CACHED state at a point BEFORE
 * the write runs: `rowMenuItems()` at menu-build time, `runRowAction()`
 * at click time, the confirm callback when the modal closes. A file
 * recreated after the last refresh — while the modal sat open, or while
 * this write waited in the queue behind other writes — is invisible to
 * all three, and the destructive command runs.
 *
 * So the check that DECIDES now runs live, inside the queued write,
 * immediately before the restore. These are the assertions that pin its
 * POSITION and its FAIL-CLOSED behaviour; `tests/runner.test.ts`
 * proves the same thing against the real binary, and
 * `tests/menu.test.ts` covers the pure verdict.
 */
describe("the EXECUTION-TIME collision check", () => {
  it("probes immediately before the restore, in that order", async () => {
    const h = makeView();
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    confirmLastModal();
    await h.settle();
    expect(h.calls.git.map((a) => a[0])).toEqual(["ls-files", "restore"]);
  });

  it("refuses when the probe finds a file, even though EVERY cached check passed", async () => {
    // The window, reproduced: `status` has no `?` row and
    // `recreatedPaths` is empty, so the menu offered the item, the click
    // let it through, and the confirm callback let it through. Only the
    // live probe sees the truth.
    const h = makeView({
      status: {
        branch: "main",
        upstream: null,
        ab: null,
        staged: [stagedDeletion()],
        unstaged: [],
        untracked: [],
        conflicted: []
      },
      recreatedPaths: new Set(),
      gitResultFor: (args) =>
        args[0] === "ls-files"
          ? { ok: true, stdout: "notes/gone.md\0" }
          : undefined
    });
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    confirmLastModal();
    await h.settle();
    // The probe ran; the restore did NOT.
    expect(h.calls.git).toEqual([
      ["ls-files", "--others", "-z", "--", "notes", "notes/gone.md"]
    ]);
    expect(Notice.messages).toHaveLength(1);
    expect(Notice.messages[0]).toContain("a new file now exists");
    // The pane's cached view is provably stale, so it re-reads.
    expect(h.calls.refreshes).toBe(1);
  });

  it("a DIRECTORY at the path refuses too", async () => {
    // `ls-files` reports the files INSIDE a directory created at the
    // path, never the path itself — `collidesWithProbe`'s prefix rule.
    const h = makeView({
      gitResultFor: (args) =>
        args[0] === "ls-files"
          ? { ok: true, stdout: "notes/gone.md/inner.txt\0" }
          : undefined
    });
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    confirmLastModal();
    await h.settle();
    expect(h.calls.git.map((a) => a[0])).toEqual(["ls-files"]);
    expect(Notice.messages[0]).toContain("a new file now exists");
  });

  it("FAILS CLOSED: a failed probe refuses rather than restores", async () => {
    // An unknown must never authorise the one command in this pane that
    // destroys an uncommitted file with no trash of any kind behind it.
    const h = makeView({
      gitResultFor: (args) =>
        args[0] === "ls-files"
          ? { ok: false, kind: "failed", message: "boom", exitCode: 128 }
          : undefined
    });
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    confirmLastModal();
    await h.settle();
    expect(h.calls.git.map((a) => a[0])).toEqual(["ls-files"]);
    expect(h.calls.git).not.toContainEqual(
      expect.arrayContaining(["restore"])
    );
    expect(Notice.messages).toHaveLength(1);
    expect(h.calls.refreshes).toBe(1);
  });

  it("the two refusals say DIFFERENT things, because the remedies differ", async () => {
    // "Move the new file aside" is something the user can do. "git is
    // not answering" is not, and telling them the first when the second
    // happened sends them looking for a file that is not there.
    const collided = makeView({
      gitResultFor: (args) =>
        args[0] === "ls-files"
          ? { ok: true, stdout: "notes/gone.md\0" }
          : undefined
    });
    runRowAction(collided.view, RESET_ITEM, stagedDeletion());
    confirmLastModal();
    await collided.settle();
    const collidedMessage = Notice.messages[0];

    Notice.clear();
    const unknown = makeView({
      gitResultFor: (args) =>
        args[0] === "ls-files"
          ? { ok: false, kind: "failed", message: "boom", exitCode: 128 }
          : undefined
    });
    runRowAction(unknown.view, RESET_ITEM, stagedDeletion());
    confirmLastModal();
    await unknown.settle();
    const unknownMessage = Notice.messages[0];

    expect(collidedMessage).not.toBe(unknownMessage);
    expect(collidedMessage).toContain("a new file now exists");
    expect(unknownMessage).toContain("could not determine");
    // Both name the path, and neither promises anything was preserved.
    expect(collidedMessage).toContain("notes/gone.md");
    expect(unknownMessage).toContain("notes/gone.md");
  });

  it("a recreation landing AFTER the confirm still refuses", async () => {
    // The precise window: every cached check has already run and passed,
    // and the file appears while the write sits in the queue. Modelled
    // by flipping the probe's answer at the moment the queued write
    // reaches it — which is exactly when production's probe would first
    // see the new file.
    let recreated = false;
    const h = makeView({
      gitResultFor: (args) =>
        args[0] === "ls-files"
          ? { ok: true, stdout: recreated ? "notes/gone.md\0" : "" }
          : undefined
    });
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    // Between the confirm and the write's turn at the queue.
    confirmLastModal();
    recreated = true;
    await h.settle();
    expect(h.calls.git.map((a) => a[0])).toEqual(["ls-files"]);
    expect(Notice.messages[0]).toContain("a new file now exists");
  });
});

/**
 * The FILESYSTEM half of the execution-time guard.
 *
 * `repoRoot` in this file is `/repo`, which does not exist — so `lstat`
 * returns ENOENT and the filesystem half answers `"clear"`, leaving
 * git's verdict to decide. That is what keeps every test above
 * meaningful, and it is also why these cases point `repoRoot` at a REAL
 * temp directory: the new signal cannot be exercised against a path that
 * is not there.
 */
describe("the FILESYSTEM half of the collision guard", () => {
  it("refuses when a file occupies the path and git reported NOTHING", async () => {
    // The case-only shape, with git's blindness supplied directly: the
    // probe succeeds and comes back EMPTY (exactly what a case-only
    // collision produces against real git), and only the `lstat` sees
    // the file. Before this fix the verdict was "clear" and the restore
    // ran.
    const dir = mkdtempSync(join(tmpdir(), "dgit-rowfs-"));
    mkdirSync(join(dir, "notes"), { recursive: true });
    writeFileSync(join(dir, "notes/gone.md"), "PRECIOUS\n");

    const h = makeView({
      repoRoot: dir,
      gitResultFor: (args) =>
        args[0] === "ls-files" ? { ok: true, stdout: "" } : undefined
    });
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    confirmLastModal();
    await h.settle();

    // The probe ran; the RESTORE did not.
    expect(h.calls.git.map((a) => a[0])).toEqual(["ls-files"]);
    expect(Notice.messages).toHaveLength(1);
    expect(Notice.messages[0]).toContain("Cannot restore notes/gone.md");
    // The file is untouched, which is the whole point.
    expect(readFileSync(join(dir, "notes/gone.md"), "utf8")).toBe("PRECIOUS\n");
    rmSync(dir, { recursive: true, force: true });
  });

  it("a DANGLING SYMLINK occupies the path too — lstat, not stat", async () => {
    // `existsSync`/`statSync` follow the link and would report ENOENT
    // for a path the restore still writes through. `lstatSync` does not.
    const dir = mkdtempSync(join(tmpdir(), "dgit-rowlink-"));
    mkdirSync(join(dir, "notes"), { recursive: true });
    symlinkSync(join(dir, "nowhere-at-all"), join(dir, "notes/gone.md"));
    // Prove the premise: the link is dangling.
    expect(existsSync(join(dir, "notes/gone.md"))).toBe(false);

    const h = makeView({
      repoRoot: dir,
      gitResultFor: (args) =>
        args[0] === "ls-files" ? { ok: true, stdout: "" } : undefined
    });
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    confirmLastModal();
    await h.settle();

    expect(h.calls.git.map((a) => a[0])).toEqual(["ls-files"]);
    expect(Notice.messages[0]).toContain("Cannot restore notes/gone.md");
    rmSync(dir, { recursive: true, force: true });
  });

  it("an ABSENT path still restores — the new check does not refuse everything", async () => {
    // The necessary negative control. Without it, a filesystem check
    // that answered "occupied" unconditionally would pass every
    // assertion above.
    const dir = mkdtempSync(join(tmpdir(), "dgit-rowclear-"));
    const h = makeView({
      repoRoot: dir,
      gitResultFor: (args) =>
        args[0] === "ls-files" ? { ok: true, stdout: "" } : undefined
    });
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    confirmLastModal();
    await h.settle();

    expect(h.calls.git.map((a) => a[0])).toEqual(["ls-files", "restore"]);
    expect(Notice.messages).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("FAILS CLOSED when repoRoot is unresolved: refuses rather than restores", async () => {
    // "We could not look" is not "nothing is there". A null root means
    // `fsOccupancy` cannot build a path at all, which is an ERROR and
    // must not degrade to clear.
    const h = makeView({
      repoRoot: null,
      gitResultFor: (args) =>
        args[0] === "ls-files" ? { ok: true, stdout: "" } : undefined
    });
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    confirmLastModal();
    await h.settle();

    expect(h.calls.git.map((a) => a[0])).toEqual(["ls-files"]);
    expect(Notice.messages[0]).toContain("could not determine");
  });
});

/**
 * `refusalNotice()` exists so the refusal messages "cannot drift apart",
 * and `view.ts` bypassed it twice — once verbatim, once TRUNCATED so it
 * dropped the actionable remedy. These assert the remedy survives at
 * every site, which is what the truncated copy lost.
 */
describe("every refusal site carries the SAME full message", () => {
  it("the CLICK-time refusal names the remedy", async () => {
    const h = makeView({ status: collidedStatus() });
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    await h.settle();
    expect(Notice.messages).toHaveLength(1);
    expect(Notice.messages[0]).toBe(
      refusalNotice("notes/gone.md", "collided")
    );
  });

  it("the CONFIRM-time refusal names it too — this is the one that was truncated", async () => {
    // The collision appears while the modal is open, so the click-time
    // check passed and the confirm callback is the one that refuses.
    const h = makeView({ recreatedPaths: new Set() });
    runRowAction(h.view, RESET_ITEM, stagedDeletion());
    const bag = h.view as unknown as Record<string, unknown>;
    bag.recreatedPaths = new Set(["notes/gone.md"]);
    confirmLastModal();
    await h.settle();

    expect(Notice.messages).toHaveLength(1);
    // Byte-identical to the helper, and specifically NOT the truncated
    // variant that stopped at "at that path."
    expect(Notice.messages[0]).toBe(
      refusalNotice("notes/gone.md", "collided")
    );
    expect(Notice.messages[0]).toContain("Move it aside first");
    // No git ran: this refused before the write was even enqueued.
    expect(h.calls.git).toEqual([]);
  });
});

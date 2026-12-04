/**
 * The open-note button as RENDERED, checked against an oracle that is not
 * the code under test (CR-2026-09-11-git-pane-affordances, review round 3
 * finding 2).
 *
 * menu.test.ts proves `rowOpenable` agrees with `rowMenuItems` — which it
 * must, being defined through it — but nothing reached the `if` in
 * `renderRow` that decides whether the button EXISTS. Round 3 mutated
 * that condition to `change.kind === "deleted"` and the suite stayed
 * green: the agreement test compared a function with itself. So this file
 * drives the real `renderRow`, `renderCommitFileRow` and
 * `renderDiffResult` onto the mock's FakeEl tree and looks for the button
 * in the DOM they built, with the expected answer taken from:
 *
 * - the menu table (`rowMenuItems`) for working-tree rows — DP7's
 *   guarantee is "icon iff the menu offers Open note", and the menu
 *   table is the independent statement of the right-hand side;
 * - a real directory for commit-detail rows and the diff header — their
 *   test is existence on disk (DP6 as narrowed by DP7), so the oracle is
 *   whether the file was written.
 *
 * Instances via `Object.create(GitView.prototype)` with only the landing
 * points the three painters read stubbed (the technique of
 * row-actions.test.ts / prefill.test.ts). `openNote` is stubbed to record
 * where a click went, except in the one test that leaves it REAL to show a
 * rendered click on an unindexed row reaches Electron — the whole DP7
 * chain, from paint to mechanism.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeEl, FileSystemAdapter, iconOf } from "obsidian";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommitFile } from "../src/log";
import { rowMenuItems } from "../src/menu";
import type {
  ChangeArea,
  ChangeKind,
  FileChange
} from "../src/status";
import { GitView } from "../src/view";

interface Harness {
  view: GitView;
  /** Paths handed to the (stubbed) openNote, in order. */
  opened: string[];
  /** Row selections the row's own click handlers made. */
  selected: unknown[];
  /** Absolute paths handed to the (stubbed) Electron shell. */
  shellOpened: string[];
}

function makeView(opts: {
  repoRoot?: string | null;
  /** What `getAbstractFileByPath` returns — null models "not indexed". */
  entry?: unknown;
  /** Leave the real openNote in place (default: record the path). */
  realOpen?: boolean;
} = {}): Harness {
  const view = Object.create(GitView.prototype) as GitView;
  const bag = view as unknown as Record<string, unknown>;
  const opened: string[] = [];
  const selected: unknown[] = [];
  const shellOpened: string[] = [];
  const repoRoot = opts.repoRoot === undefined ? "/repo" : opts.repoRoot;

  bag.app = {
    vault: {
      adapter: new FileSystemAdapter(repoRoot ?? "/repo"),
      getAbstractFileByPath: (_path: string) => opts.entry ?? null
    },
    workspace: {
      getLeaf: () => ({ openFile: async () => undefined })
    }
  };
  bag.repoRoot = repoRoot;
  // renderRow reads the selection and the cursor to decorate the row;
  // neither is under test here.
  bag.selected = null;
  bag.cursor = null;
  bag.selectedFileRowEl = null;
  bag.cursorRowEl = null;
  bag.selectedCommitFile = null;
  bag.diffEl = new FakeEl("div", { cls: "dgit-diff" });
  bag.selectRow = (ref: unknown) => {
    selected.push(ref);
  };
  bag.selectCommitFile = (file: unknown) => {
    selected.push(file);
  };
  bag.runWrite = () => undefined;
  bag.electronShell = () => ({
    openPath: async (p: string) => {
      shellOpened.push(p);
      return "";
    },
    trashItem: async () => undefined
  });
  if (opts.realOpen !== true) {
    bag.openNote = (path: string) => {
      opened.push(path);
    };
  }
  return { view, opened, selected, shellOpened };
}

type RowAction = "stage" | "unstage" | "none";

/** Private painters reached deliberately: the rendered DOM is the unit. */
function paintRow(
  view: GitView,
  change: FileChange,
  action: RowAction = "none"
): FakeEl {
  const container = new FakeEl();
  (
    view as unknown as {
      renderRow(
        c: FakeEl,
        change: FileChange,
        depth: number,
        action: RowAction
      ): FakeEl;
    }
  ).renderRow(container, change, 1, action);
  expect(container.children).toHaveLength(1);
  return container.children[0];
}

function paintCommitRow(view: GitView, file: CommitFile): FakeEl {
  const container = new FakeEl();
  (
    view as unknown as {
      renderCommitFileRow(c: FakeEl, file: CommitFile, depth: number): FakeEl;
    }
  ).renderCommitFileRow(container, file, 1);
  expect(container.children).toHaveLength(1);
  return container.children[0];
}

function paintDiffHeader(view: GitView, path: string): FakeEl {
  (
    view as unknown as {
      renderDiffResult(path: string, origin: string, res: unknown): void;
    }
  ).renderDiffResult(path, "modified · unstaged", {
    ok: false,
    kind: "failed",
    message: "not under test",
    exitCode: 1
  });
  const diffEl = (view as unknown as { diffEl: FakeEl }).diffEl;
  const header = diffEl.querySelector(".dgit-diff-header");
  expect(header).not.toBeNull();
  return header!;
}

const openButtons = (el: FakeEl) => el.findAllByClass("dgit-open");

function change(kind: ChangeKind, area: ChangeArea, path = "notes/a.md"): FileChange {
  return {
    path,
    ...(kind === "renamed" || kind === "copied" ? { origPath: "old/b.md" } : {}),
    kind,
    area
  };
}

const KINDS: ChangeKind[] = [
  "modified",
  "added",
  "deleted",
  "renamed",
  "copied",
  "typechange",
  "untracked",
  "conflicted"
];
const AREAS: ChangeArea[] = ["staged", "unstaged", "untracked", "conflicted"];
/** The action each zone paints its rows with (renderStatusDetail). */
const ACTION_FOR: Record<ChangeArea, RowAction> = {
  staged: "unstage",
  unstaged: "stage",
  untracked: "stage",
  conflicted: "none"
};

describe("renderRow — the button exists exactly when the menu offers Open note (DP7)", () => {
  it("agrees with rowMenuItems on every kind and area, in the vault and under .obsidian/", () => {
    // The oracle is the MENU TABLE, not rowOpenable: if renderRow's
    // condition is replaced by anything that is not the menu's rule —
    // round 3's `change.kind === "deleted"` mutation, or a revived vault
    // gate — some cell here disagrees and the DOM shows it.
    const h = makeView({ entry: null });
    for (const kind of KINDS) {
      for (const area of AREAS) {
        for (const path of ["notes/a.md", ".obsidian/workspace.json"]) {
          const c = change(kind, area, path);
          const row = paintRow(h.view, c, ACTION_FOR[area]);
          const menuOffersOpen = rowMenuItems(c).some((i) => i.action === "open");
          expect(openButtons(row), `${kind}/${area} ${path}`).toHaveLength(
            menuOffersOpen ? 1 : 0
          );
        }
      }
    }
  });

  it("paints the button on a row Obsidian does not index — the vault gate is gone", () => {
    // `entry: null` is "not indexed"; before DP7 this row lost its icon.
    const h = makeView({ entry: null });
    const row = paintRow(
      h.view,
      change("modified", "unstaged", ".obsidian/community-plugins.json"),
      "stage"
    );
    expect(openButtons(row)).toHaveLength(1);
  });

  it("paints NO button on a deletion, staged or unstaged — nothing to open", () => {
    const h = makeView();
    expect(openButtons(paintRow(h.view, change("deleted", "unstaged"), "stage"))).toHaveLength(0);
    expect(openButtons(paintRow(h.view, change("deleted", "staged"), "unstage"))).toHaveLength(0);
  });

  it("the button opens the row's path and nothing else — no selection, no stage, no preview", () => {
    const h = makeView();
    const row = paintRow(h.view, change("modified", "unstaged"), "stage");
    const [button] = openButtons(row);
    expect(iconOf(button)).toBe("file-text");
    expect(button.attrs["aria-label"]).toBe("Open note");
    // Not a stage/unstage control: no action modifier, so the DP4 tint
    // rules cannot reach it, and no preview listeners were attached.
    expect(button.classes).not.toContain("dgit-action--stage");
    expect(button.classes).not.toContain("dgit-action--unstage");
    expect(button.listenerCount("mouseenter")).toBe(0);
    expect(button.listenerCount("focus")).toBe(0);

    button.dispatch("click");
    expect(h.opened).toEqual(["notes/a.md"]);
    // FakeEl does not bubble, so "the row was not selected" is asserted
    // as the outcome — and the row's own click IS a selection, so the
    // empty list above is not vacuous.
    expect(h.selected).toEqual([]);
    row.dispatch("click");
    expect(h.selected).toHaveLength(1);
    expect(h.opened).toEqual(["notes/a.md"]);
  });

  it("stage/unstage buttons are untouched: present when the zone has an action, absent otherwise", () => {
    const h = makeView();
    const staged = paintRow(h.view, change("modified", "staged"), "unstage");
    expect(staged.findAllByClass("dgit-action--unstage")).toHaveLength(1);
    expect(openButtons(staged)).toHaveLength(1);
    const conflicted = paintRow(h.view, change("conflicted", "conflicted"), "none");
    expect(conflicted.findAllByClass("dgit-action--stage")).toHaveLength(0);
    expect(conflicted.findAllByClass("dgit-action--unstage")).toHaveLength(0);
    expect(openButtons(conflicted)).toHaveLength(1);
  });

  it("a rendered click on an unindexed row reaches Electron with the absolute path (the whole chain)", () => {
    // openNote left REAL: paint → click → mechanism switch → shell.
    const h = makeView({ entry: null, realOpen: true, repoRoot: "/repo" });
    const row = paintRow(
      h.view,
      change("untracked", "untracked", ".obsidian/plugins/x/data.json"),
      "stage"
    );
    openButtons(row)[0].dispatch("click");
    expect(h.shellOpened).toEqual(["/repo/.obsidian/plugins/x/data.json"]);
  });
});

describe("renderCommitFileRow — the button exists exactly when the file exists on disk (DP6/DP7)", () => {
  let dir = "";
  const COMMIT_KINDS: CommitFile["kind"][] = [
    "added",
    "modified",
    "deleted",
    "renamed",
    "copied",
    "typechange"
  ];
  const commitFile = (kind: CommitFile["kind"], path: string): CommitFile => ({
    path,
    ...(kind === "renamed" || kind === "copied" ? { origPath: "old/b.md" } : {}),
    kind
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dlos-dgit-render-"));
    writeFileSync(join(dir, "present.md"), "# here\n");
    mkdirSync(join(dir, ".obsidian"));
    writeFileSync(join(dir, ".obsidian", "hidden.json"), "{}");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("paints the button for a file on disk, whatever the row's kind — including a historical deletion", () => {
    // `entry: null`: the vault index has nothing for it. Existence is the
    // test, so the button is there anyway.
    const h = makeView({ repoRoot: dir, entry: null });
    for (const kind of COMMIT_KINDS) {
      const row = paintCommitRow(h.view, commitFile(kind, "present.md"));
      expect(openButtons(row), kind).toHaveLength(1);
      // Still action "none": the open button is the ONLY control.
      expect(row.findAllByClass("dgit-action"), kind).toHaveLength(1);
    }
  });

  it("paints the button for an existing file Obsidian does not index (.obsidian/**)", () => {
    const h = makeView({ repoRoot: dir, entry: null });
    const row = paintCommitRow(h.view, commitFile("modified", ".obsidian/hidden.json"));
    expect(openButtons(row)).toHaveLength(1);
    openButtons(row)[0].dispatch("click");
    expect(h.opened).toEqual([".obsidian/hidden.json"]);
    expect(h.selected).toEqual([]);
  });

  it("paints NO button for a file that is gone, whatever the row's kind — even one the vault still claims", () => {
    // A stale index entry does not resurrect a file: the disk is the
    // oracle, and a dead icon is what the rule exists to prevent.
    const h = makeView({ repoRoot: dir, entry: { path: "gone.md" } });
    for (const kind of COMMIT_KINDS) {
      const row = paintCommitRow(h.view, commitFile(kind, "gone.md"));
      expect(openButtons(row), kind).toHaveLength(0);
      expect(row.findAllByClass("dgit-action"), kind).toHaveLength(0);
    }
  });

  it("paints NO button before a repo root is configured", () => {
    const h = makeView({ repoRoot: null });
    expect(openButtons(paintCommitRow(h.view, commitFile("added", "present.md")))).toHaveLength(0);
  });
});

describe("renderDiffResult — the header button follows the same existence rule", () => {
  let dir = "";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dlos-dgit-render-"));
    writeFileSync(join(dir, "present.md"), "# here\n");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("paints the header button for a file on disk, indexed or not, and it opens that path", () => {
    const h = makeView({ repoRoot: dir, entry: null });
    const header = paintDiffHeader(h.view, "present.md");
    const buttons = header.findAllByClass("dgit-diff-open");
    expect(buttons).toHaveLength(1);
    expect(iconOf(buttons[0])).toBe("file-text");
    buttons[0].dispatch("click");
    expect(h.opened).toEqual(["present.md"]);
  });

  it("paints NO header button for a file that is gone", () => {
    const h = makeView({ repoRoot: dir, entry: { path: "gone.md" } });
    const header = paintDiffHeader(h.view, "gone.md");
    expect(header.findAllByClass("dgit-diff-open")).toHaveLength(0);
    // The header itself still paints: path and origin are unconditional.
    expect(header.findAllByClass("dgit-diff-path")).toHaveLength(1);
    expect(header.findAllByClass("dgit-diff-origin")).toHaveLength(1);
  });
});

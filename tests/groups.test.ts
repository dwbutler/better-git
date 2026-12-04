import { describe, expect, it } from "vitest";
import {
  DETAIL_WIDTH_BOUNDS,
  SIDEBAR_WIDTH_BOUNDS,
  DetailKey,
  DetailKeyAction,
  FolderOverrides,
  NavCursor,
  NavMove,
  NavRow,
  NavZone,
  TreeNode,
  TreeRow,
  applyFolderToggle,
  baseName,
  buildTree,
  clampWidth,
  configDirRepoPath,
  cursorOf,
  detailKeyAction,
  firstPaintedFile,
  folderOf,
  folderOpenStates,
  navIndex,
  navRowsOf,
  paintedRows,
  parseListOpen,
  parseWidth,
  previewTargets,
  revalidateCursor,
  rowLabel,
  rowTooltip,
  sameCursor,
  sameRow,
  stepNav,
  stepUnifiedRow,
  subtreePathSets,
  vaultRelativePath,
  zoneFolderPaths
} from "../src/groups";
import { repoRelativePath } from "../src/review";
import type { ChangeArea, FileChange } from "../src/status";

function change(path: string, origPath?: string): FileChange {
  return {
    path,
    ...(origPath !== undefined ? { origPath } : {}),
    kind: "modified",
    area: "unstaged"
  };
}

const CONFIG_DIR = ".obsidian";

/** The DP2 default with nothing toggled: every row open unless one of
 * the directories it stands for is the config folder. (folderOpenStates
 * with empty overrides must agree — asserted in its suite.) */
const defaultOpen = (node: TreeNode<{ path: string }>) =>
  !node.dirs.includes(CONFIG_DIR);

/** The view's predicate: row states resolved once per tree. */
function openPredicate<T extends { path: string }>(
  tree: TreeNode<T>,
  overrides: ReadonlyMap<string, boolean> = new Map(),
  configDirPath: string | null = CONFIG_DIR
): (node: TreeNode<T>) => boolean {
  const states = folderOpenStates(tree, overrides, configDirPath);
  return (node) => {
    const state = states.get(node);
    if (state === undefined) throw new Error(`no state for ${node.path}`);
    return state;
  };
}

const allOpen = () => true;

/** A compact, order-preserving picture of painted rows for assertions:
 * `depth:label/` for folders (`+` when collapsed), `depth:path` for files. */
function picture<T extends { path: string }>(rows: TreeRow<T>[]): string[] {
  return rows.map((row) =>
    row.kind === "folder"
      ? `${row.depth}:${row.node.path === "" ? "/" : row.node.label}/${
          row.open ? "" : "+"
        }`
      : `${row.depth}:${row.file.path}`
  );
}

describe("buildTree (git-hierarchical-file-tree CR)", () => {
  it("puts root-level files on the root node itself, never a phantom folder", () => {
    const tree = buildTree([change("root.md"), change("another root.md")]);
    expect(tree.path).toBe("");
    expect(tree.folders).toEqual([]);
    expect(tree.files.map((f) => f.path)).toEqual([
      "another root.md",
      "root.md"
    ]);
  });

  it("nests every segment as a node, files hanging off their directory", () => {
    const tree = buildTree([
      change("a/b/y.md"),
      change("a/x.md"),
      change("a/d/z.md")
    ]);
    expect(tree.files).toEqual([]);
    expect(tree.folders.map((n) => n.label)).toEqual(["a"]);
    const a = tree.folders[0];
    expect(a.path).toBe("a");
    expect(a.files.map((f) => f.path)).toEqual(["a/x.md"]);
    // `a` branches (a file plus two folders), so its children are their
    // own rows: b and d, each holding one file.
    expect(a.folders.map((n) => [n.label, n.path])).toEqual([
      ["b", "a/b"],
      ["d", "a/d"]
    ]);
    expect(a.folders[0].files.map((f) => f.path)).toEqual(["a/b/y.md"]);
  });

  it("handles mixed depths: root files, a shallow folder, and a deep one", () => {
    const tree = buildTree([
      change("deep/er/est/f.md"),
      change("top.md"),
      change("shallow/s.md")
    ]);
    expect(tree.files.map((f) => f.path)).toEqual(["top.md"]);
    expect(tree.folders.map((n) => n.label)).toEqual(["deep/er/est", "shallow"]);
  });

  it("sorts child folders by label and files by basename", () => {
    const tree = buildTree([
      change("z/1.md"),
      change("a/1.md"),
      change("a/zz.md"),
      change("a/bb.md")
    ]);
    expect(tree.folders.map((n) => n.label)).toEqual(["a", "z"]);
    expect(tree.folders[0].files.map((f) => f.path)).toEqual([
      "a/1.md",
      "a/bb.md",
      "a/zz.md"
    ]);
  });

  it("returns a bare root for no changes", () => {
    expect(buildTree([])).toEqual({
      path: "",
      dirs: [""],
      label: "",
      folders: [],
      files: []
    });
  });

  it("lists every directory a row stands for, first to deepest", () => {
    const tree = buildTree([change("a/b/c/f.md"), change("x/y.md"), change("x/z.md")]);
    const [run, x] = tree.folders;
    expect(run.path).toBe("a/b/c");
    expect(run.dirs).toEqual(["a", "a/b", "a/b/c"]);
    expect(x.path).toBe("x");
    expect(x.dirs).toEqual(["x"]);
    expect(tree.dirs).toEqual([""]);
  });

  it("places a rename under the NEW path's folder", () => {
    const tree = buildTree([change("new dir/renamed.md", "old dir/original.md")]);
    expect(tree.folders.map((n) => n.path)).toEqual(["new dir"]);
  });
});

describe("buildTree compression (DP3)", () => {
  it("compresses a run of single-child directories into one row", () => {
    const tree = buildTree([
      change("knowledge-base/change-requests/CR-x/plan.md")
    ]);
    expect(tree.folders).toHaveLength(1);
    const run = tree.folders[0];
    expect(run.label).toBe("knowledge-base/change-requests/CR-x");
    // path is the run's DEEPEST directory — the one holding content and
    // the one a button acts on; dirs is every directory the row spans.
    expect(run.path).toBe("knowledge-base/change-requests/CR-x");
    expect(run.dirs).toEqual([
      "knowledge-base",
      "knowledge-base/change-requests",
      "knowledge-base/change-requests/CR-x"
    ]);
    expect(run.folders).toEqual([]);
    expect(run.files.map((f) => f.path)).toEqual([
      "knowledge-base/change-requests/CR-x/plan.md"
    ]);
  });

  it("stops at a branch of two folders", () => {
    const tree = buildTree([change("a/b/c/1.md"), change("a/d/2.md")]);
    // `a` has two folder children: its own row, then b/c compresses
    // (b's only content is c) and d stands alone.
    expect(tree.folders.map((n) => n.label)).toEqual(["a"]);
    expect(tree.folders[0].folders.map((n) => n.label)).toEqual(["b/c", "d"]);
  });

  it("stops at a branch of one folder plus one file", () => {
    const tree = buildTree([change("a/b/1.md"), change("a/2.md")]);
    expect(tree.folders.map((n) => n.label)).toEqual(["a"]);
    const a = tree.folders[0];
    expect(a.files.map((f) => f.path)).toEqual(["a/2.md"]);
    expect(a.folders.map((n) => n.label)).toEqual(["b"]);
  });

  it("does not compress a directory holding only two files", () => {
    const tree = buildTree([change("a/b/1.md"), change("a/b/2.md")]);
    expect(tree.folders.map((n) => n.label)).toEqual(["a/b"]);
    expect(tree.folders[0].files).toHaveLength(2);
  });

  it("never absorbs the root into a run", () => {
    // Every change under one top-level folder: that folder must still
    // be a top-level row, not vanish into a rootless label.
    const tree = buildTree([change("only/x.md")]);
    expect(tree.path).toBe("");
    expect(tree.folders.map((n) => n.label)).toEqual(["only"]);
  });

  it("resumes compression below a branch", () => {
    const tree = buildTree([
      change("a/1.md"),
      change("a/b/c/d/2.md")
    ]);
    const a = tree.folders[0];
    expect(a.folders.map((n) => [n.label, n.path, n.dirs])).toEqual([
      ["b/c/d", "a/b/c/d", ["a/b", "a/b/c", "a/b/c/d"]]
    ]);
  });
});

describe("configDirRepoPath (review round 2 finding 3)", () => {
  it("is the bare config dir when the repo IS the vault", () => {
    expect(configDirRepoPath("/v", "/v", ".obsidian")).toBe(".obsidian");
    expect(configDirRepoPath("/v/", "/v", "config")).toBe("config");
  });

  it("prefixes the vault's repo-relative path when the repo root is ABOVE the vault", () => {
    expect(configDirRepoPath("/mono/vault", "/mono", ".obsidian")).toBe(
      "vault/.obsidian"
    );
    expect(configDirRepoPath("/mono/a/vault", "/mono", ".obsidian")).toBe(
      "a/vault/.obsidian"
    );
  });

  it("is null when the config dir lies outside the repo (repo inside the vault, or unrelated)", () => {
    expect(configDirRepoPath("/v", "/v/sub/repo", ".obsidian")).toBeNull();
    expect(configDirRepoPath("/v", "/elsewhere", ".obsidian")).toBeNull();
    expect(configDirRepoPath(null, "/v", ".obsidian")).toBeNull();
    expect(configDirRepoPath("/v", null, ".obsidian")).toBeNull();
  });

  it("never false-matches a sibling prefix", () => {
    expect(configDirRepoPath("/mono-vault", "/mono", ".obsidian")).toBeNull();
  });
});

describe("folderOpenStates default (DP2, nothing toggled)", () => {
  it("opens every row except one standing for the config folder", () => {
    const tree = buildTree([change("src/a.ts"), change(".obsidian/app.json")]);
    const open = openPredicate(tree);
    const [obsidian, src] = tree.folders;
    expect(open(src)).toBe(true);
    expect(open(obsidian)).toBe(false);
    expect(open(tree)).toBe(true);
  });

  it("closes a compressed run that STARTS at the config folder (DP3's last consequence)", () => {
    const tree = buildTree([change(".obsidian/plugins/x/main.js")]);
    const run = tree.folders[0];
    expect(run.label).toBe(".obsidian/plugins/x");
    expect(openPredicate(tree)(run)).toBe(false);
  });

  it("closes a run the config folder sits INSIDE — a vault under the repo root", () => {
    // Only `.obsidian` is dirty under the vault, so the run reads
    // `vault/.obsidian`: the config folder is its second directory.
    const tree = buildTree([change("vault/.obsidian/app.json")]);
    const run = tree.folders[0];
    expect(run.label).toBe("vault/.obsidian");
    expect(openPredicate(tree, new Map(), "vault/.obsidian")(run)).toBe(false);
    // And a bare top-level `.obsidian` name would match nothing there.
    expect(openPredicate(tree, new Map(), ".obsidian")(run)).toBe(true);
  });

  it("honors a renamed config folder rather than the literal", () => {
    const tree = buildTree([change("config/app.json"), change(".obsidian/x")]);
    const [dot, cfg] = tree.folders;
    const open = openPredicate(tree, new Map(), "config");
    expect(open(cfg)).toBe(false);
    expect(open(dot)).toBe(true);
  });

  it("does not match a folder that merely starts with the name", () => {
    const tree = buildTree([change(".obsidian-backup/x")]);
    expect(openPredicate(tree)(tree.folders[0])).toBe(true);
  });

  it("is inert with a null config path", () => {
    const tree = buildTree([change(".obsidian/app.json")]);
    expect(openPredicate(tree, new Map(), null)(tree.folders[0])).toBe(true);
  });

  it("agrees with the simple default predicate on every row", () => {
    const tree = buildTree([
      change("a.md"),
      change("src/a.ts"),
      change(".obsidian/app.json"),
      change(".obsidian/plugins/p/main.js"),
      change("deep/er/f.md")
    ]);
    const open = openPredicate(tree);
    const all: TreeNode<FileChange>[] = [];
    const collect = (n: TreeNode<FileChange>) => {
      all.push(n);
      n.folders.forEach(collect);
    };
    collect(tree);
    for (const node of all) expect(open(node)).toBe(defaultOpen(node));
  });
});

/**
 * The REFERENCE MODEL for folder state (review round 2 finding 1): the
 * tree with NO compression, one row per directory, the rules of
 * folderOpenStates' doc comment applied directory by directory. A file
 * is visible iff every directory on its path is effectively open; a
 * root-level file iff the root ("") is. The implementation must agree
 * with this on every file set, every override map, and every reshape —
 * that agreement is what "compression is only a rendering" means.
 */
function referenceVisible(
  items: { path: string }[],
  overrides: ReadonlyMap<string, boolean>,
  configDirPath: string | null
): string[] {
  const children = new Map<string, Set<string>>();
  const dirsOf = (path: string): string[] => {
    const segs = path.split("/");
    segs.pop();
    const dirs: string[] = [];
    let cur = "";
    for (const seg of segs) {
      cur = cur === "" ? seg : `${cur}/${seg}`;
      dirs.push(cur);
    }
    return dirs;
  };
  for (const item of items) {
    let parent = "";
    for (const dir of dirsOf(item.path)) {
      if (!children.has(parent)) children.set(parent, new Set());
      children.get(parent)!.add(dir);
      parent = dir;
    }
  }
  const revealedMemo = new Map<string, boolean>();
  const revealed = (dir: string): boolean => {
    const memo = revealedMemo.get(dir);
    if (memo !== undefined) return memo;
    let result = false;
    for (const child of children.get(dir) ?? []) {
      const o = overrides.get(child);
      if (o === true || (o === undefined && revealed(child))) {
        result = true;
        break;
      }
    }
    revealedMemo.set(dir, result);
    return result;
  };
  const effective = (dir: string): boolean =>
    overrides.get(dir) ?? (revealed(dir) || dir !== configDirPath);
  const visible: string[] = [];
  for (const item of items) {
    const dirs = dirsOf(item.path);
    const chain = dirs.length === 0 ? [""] : dirs;
    if (chain.every(effective)) visible.push(item.path);
  }
  return visible.sort();
}

/** The files the compressed rendering actually paints. */
function paintedVisible(
  items: FileChange[],
  overrides: ReadonlyMap<string, boolean>,
  configDirPath: string | null
): string[] {
  const tree = buildTree(items);
  return paintedRows(tree, openPredicate(tree, overrides, configDirPath))
    .filter((r) => r.kind === "file")
    .map((r) => (r.kind === "file" ? r.file.path : ""))
    .sort();
}

/** Open state of the painted row whose deepest directory is `deepest`,
 * or undefined when no such row is painted. */
function rowState(
  items: FileChange[],
  overrides: ReadonlyMap<string, boolean>,
  deepest: string,
  configDirPath: string | null = CONFIG_DIR
): boolean | undefined {
  const tree = buildTree(items);
  for (const r of paintedRows(tree, openPredicate(tree, overrides, configDirPath))) {
    if (r.kind === "folder" && r.node.path === deepest) return r.open;
  }
  return undefined;
}

/** Toggle the painted row whose deepest directory is `deepest`, as the
 * view does: read its painted state, record the opposite. */
function toggleRow(
  items: FileChange[],
  overrides: FolderOverrides,
  deepest: string,
  configDirPath: string | null = CONFIG_DIR
): void {
  const tree = buildTree(items);
  const rows = paintedRows(tree, openPredicate(tree, overrides, configDirPath));
  const row = rows.find((r) => r.kind === "folder" && r.node.path === deepest);
  if (!row || row.kind !== "folder") {
    throw new Error(`no painted row for ${deepest}`);
  }
  applyFolderToggle(overrides, row.node, !row.open, configDirPath);
}

describe("folder state across reshapes (review round 2 finding 1) — matrix", () => {
  const files = (...paths: string[]) => paths.map((p) => change(p));

  interface Reshape {
    name: string;
    configDirPath?: string | null;
    before: string[];
    /** Toggles applied to painted rows of `before`, by deepest dir. */
    toggles: string[];
    after: string[];
    /** Expected painted state of rows in `after`, by deepest dir. */
    rows: Record<string, boolean>;
    /** Files that must (not) be painted in `after`. */
    visible?: string[];
    hidden?: string[];
  }

  const matrix: Reshape[] = [
    {
      name: "(a) branch above DISSOLVES: collapse of b/c survives a/1.md being staged away",
      before: ["a/1.md", "a/b/c/f.md"],
      toggles: ["a/b/c"],
      after: ["a/b/c/f.md"],
      rows: { "a/b/c": false },
      hidden: ["a/b/c/f.md"]
    },
    {
      name: "(b) branch above FORMS: collapse of run a/b/c does not hide the new a/1.md",
      before: ["a/b/c/f.md"],
      toggles: ["a/b/c"],
      after: ["a/b/c/f.md", "a/1.md"],
      rows: { a: true, "a/b/c": false },
      visible: ["a/1.md"],
      hidden: ["a/b/c/f.md"]
    },
    {
      name: "(c) expanded run VANISHES: a plain .obsidian row is back to closed",
      before: [".obsidian/plugins/x/main.js"],
      toggles: [".obsidian/plugins/x"],
      after: [".obsidian/workspace.json"],
      rows: { ".obsidian": false },
      hidden: [".obsidian/workspace.json"]
    },
    {
      name: "(round 1) expanded .obsidian run SPLITS: the path to the opened directory stays revealed",
      before: [".obsidian/plugins/x/main.js"],
      toggles: [".obsidian/plugins/x"],
      after: [".obsidian/plugins/x/main.js", ".obsidian/app.json"],
      rows: { ".obsidian": true, ".obsidian/plugins/x": true },
      visible: [".obsidian/app.json", ".obsidian/plugins/x/main.js"]
    },
    {
      name: "(a inverse) expand of a branching .obsidian survives the branch dissolving into a run",
      before: [".obsidian/app.json", ".obsidian/plugins/x/main.js"],
      toggles: [".obsidian"],
      after: [".obsidian/plugins/x/main.js"],
      rows: { ".obsidian/plugins/x": true },
      visible: [".obsidian/plugins/x/main.js"]
    },
    {
      name: "(b inverse) collapse of a branching a/ survives the branch dissolving into a run",
      before: ["a/1.md", "a/b/c/f.md"],
      toggles: ["a"],
      after: ["a/b/c/f.md"],
      rows: { "a/b/c": false },
      hidden: ["a/b/c/f.md"]
    },
    {
      name: "(c inverse) a collapsed .obsidian row that becomes a run stays closed",
      before: [".obsidian/app.json", ".obsidian/plugins/x/main.js"],
      toggles: [".obsidian", ".obsidian"],
      after: [".obsidian/plugins/x/main.js"],
      rows: { ".obsidian/plugins/x": false }
    },
    {
      name: "tail EXTENDS: collapse of a/b hides the deeper a/b/c that later forms",
      before: ["a/b/f.md"],
      toggles: ["a/b"],
      after: ["a/b/c/g.md"],
      rows: { "a/b/c": false },
      hidden: ["a/b/c/g.md"]
    },
    {
      name: "tail SHORTENS: collapse of a/b/c is inert once c is gone",
      before: ["a/b/c/f.md"],
      toggles: ["a/b/c"],
      after: ["a/b/f.md"],
      rows: { "a/b": true },
      visible: ["a/b/f.md"]
    },
    {
      name: "branch BELOW forms: a collapsed run keeps its new subfolder hidden",
      before: ["a/b/c/f.md"],
      toggles: ["a/b/c"],
      after: ["a/b/c/f.md", "a/b/c/d/e.md"],
      rows: { "a/b/c": false },
      hidden: ["a/b/c/f.md", "a/b/c/d/e.md"]
    },
    {
      name: "branch BELOW dissolves: an expanded .obsidian/plugins stays open as it joins a run",
      before: [".obsidian/plugins/x/1.md", ".obsidian/plugins/y/2.md"],
      toggles: [".obsidian/plugins"],
      after: [".obsidian/plugins/x/1.md"],
      rows: { ".obsidian/plugins/x": true },
      visible: [".obsidian/plugins/x/1.md"]
    },
    {
      name: "runs MERGE: collapse of the deeper run survives the middle file vanishing",
      before: ["a/1.md", "a/b/c/f.md", "a/b/c/d/e/g.md"],
      toggles: ["a/b/c/d/e"],
      after: ["a/b/c/d/e/g.md"],
      rows: { "a/b/c/d/e": false },
      hidden: ["a/b/c/d/e/g.md"]
    },
    {
      name: "runs SPLIT twice: an opened .obsidian run stays revealed through two new branches",
      before: [".obsidian/plugins/x/main.js"],
      toggles: [".obsidian/plugins/x"],
      after: [
        ".obsidian/plugins/x/main.js",
        ".obsidian/plugins/y/main.js",
        ".obsidian/app.json"
      ],
      rows: {
        ".obsidian": true,
        ".obsidian/plugins": true,
        ".obsidian/plugins/x": true
      },
      visible: [".obsidian/plugins/x/main.js"]
    },
    {
      name: "config folder at DEPTH: vault/.obsidian closes as a run and after a split",
      configDirPath: "vault/.obsidian",
      before: ["vault/.obsidian/plugins/x/main.js"],
      toggles: [],
      after: ["vault/.obsidian/plugins/x/main.js", "vault/note.md"],
      rows: { vault: true, "vault/.obsidian/plugins/x": false },
      visible: ["vault/note.md"],
      hidden: ["vault/.obsidian/plugins/x/main.js"]
    },
    {
      name: "config folder at DEPTH, expanded: the expand survives the vault-level split",
      configDirPath: "vault/.obsidian",
      before: ["vault/.obsidian/plugins/x/main.js"],
      toggles: ["vault/.obsidian/plugins/x"],
      after: ["vault/.obsidian/plugins/x/main.js", "vault/note.md"],
      rows: { vault: true, "vault/.obsidian/plugins/x": true },
      visible: ["vault/.obsidian/plugins/x/main.js"]
    }
  ];

  for (const scenario of matrix) {
    it(scenario.name, () => {
      const configDirPath =
        scenario.configDirPath === undefined ? CONFIG_DIR : scenario.configDirPath;
      const before = files(...scenario.before);
      const overrides: FolderOverrides = new Map();
      for (const deepest of scenario.toggles) {
        toggleRow(before, overrides, deepest, configDirPath);
      }
      const after = files(...scenario.after);
      for (const [deepest, open] of Object.entries(scenario.rows)) {
        expect(rowState(after, overrides, deepest, configDirPath), deepest).toBe(open);
      }
      const painted = paintedVisible(after, overrides, configDirPath);
      for (const p of scenario.visible ?? []) expect(painted).toContain(p);
      for (const p of scenario.hidden ?? []) expect(painted).not.toContain(p);
      // And the compressed rendering agrees with the uncompressed model.
      expect(painted).toEqual(referenceVisible(after, overrides, configDirPath));
    });
  }

  it("closed intermediate blocks reveal; an explicit close on the deepest wins over reveal", () => {
    const items = files(
      ".obsidian/app.json",
      ".obsidian/plugins/x/1.md",
      ".obsidian/plugins/y/2.md"
    );
    const overrides: FolderOverrides = new Map([
      [".obsidian/plugins", false],
      [".obsidian/plugins/x", true]
    ]);
    expect(rowState(items, overrides, ".obsidian")).toBe(false);
    overrides.delete(".obsidian/plugins");
    expect(rowState(items, overrides, ".obsidian")).toBe(true);
    expect(rowState(items, overrides, ".obsidian/plugins")).toBe(true);
    overrides.set(".obsidian", false);
    expect(rowState(items, overrides, ".obsidian")).toBe(false);
  });

  it("re-opening a run whose intermediate was closed clears that close, so the toggle takes", () => {
    const branching = files(".obsidian/app.json", ".obsidian/plugins/x/1.md");
    const overrides: FolderOverrides = new Map();
    toggleRow(branching, overrides, ".obsidian"); // open
    toggleRow(branching, overrides, ".obsidian"); // close
    expect(overrides.get(".obsidian")).toBe(false);
    const run = files(".obsidian/plugins/x/1.md");
    expect(rowState(run, overrides, ".obsidian/plugins/x")).toBe(false);
    toggleRow(run, overrides, ".obsidian/plugins/x");
    expect(rowState(run, overrides, ".obsidian/plugins/x")).toBe(true);
    expect(overrides.has(".obsidian")).toBe(false);
    expect(overrides.get(".obsidian/plugins/x")).toBe(true);
    // The intermediate's own explicit OPEN, by contrast, is kept.
    overrides.set(".obsidian", true);
    toggleRow(run, overrides, ".obsidian/plugins/x"); // close
    toggleRow(run, overrides, ".obsidian/plugins/x"); // open
    expect(overrides.get(".obsidian")).toBe(true);
  });

  it("a collapse records only the deepest directory", () => {
    const run = files("a/b/c/f.md");
    const overrides: FolderOverrides = new Map();
    toggleRow(run, overrides, "a/b/c");
    expect([...overrides.entries()]).toEqual([["a/b/c", false]]);
  });

  it("closing the row that revealed an untoggled .obsidian pins .obsidian open rather than collapsing it", () => {
    // Expand the run, then a split makes `.obsidian` its own row, open
    // only by reveal through x. Closing x must not take .obsidian with it.
    const run = files(".obsidian/plugins/x/1.md");
    const overrides: FolderOverrides = new Map();
    toggleRow(run, overrides, ".obsidian/plugins/x");
    const split = files(".obsidian/plugins/x/1.md", ".obsidian/app.json");
    expect(rowState(split, overrides, ".obsidian")).toBe(true);
    toggleRow(split, overrides, ".obsidian/plugins/x");
    expect(rowState(split, overrides, ".obsidian/plugins/x")).toBe(false);
    expect(rowState(split, overrides, ".obsidian")).toBe(true);
    expect(paintedVisible(split, overrides, CONFIG_DIR)).toEqual([".obsidian/app.json"]);
    // Closing a row with no config-folder ancestor pins nothing.
    const plain = files("a/b/1.md", "a/c/2.md");
    const none: FolderOverrides = new Map();
    toggleRow(plain, none, "a/b");
    expect([...none.entries()]).toEqual([["a/b", false]]);
  });
});

/** Deterministic PRNG (mulberry32) so a failure reproduces. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("folder state across reshapes — property over generated reshapes", () => {
  // A tiny alphabet so runs, branches and the config folder collide
  // constantly; depth up to 4 so runs can be long.
  const SEGMENTS = ["a", "b", ".obsidian", "plugins", "x"];
  const NAMES = ["1.md", "2.md", "3.md"];

  function randomPath(rand: () => number): string {
    const depth = Math.floor(rand() * 5);
    const parts: string[] = [];
    for (let i = 0; i < depth; i++) {
      parts.push(SEGMENTS[Math.floor(rand() * SEGMENTS.length)]);
    }
    parts.push(NAMES[Math.floor(rand() * NAMES.length)]);
    return parts.join("/");
  }

  function dirsOf(path: string): string[] {
    const segs = path.split("/");
    segs.pop();
    const out: string[] = [];
    let cur = "";
    for (const s of segs) {
      cur = cur === "" ? s : `${cur}/${s}`;
      out.push(cur);
    }
    return out;
  }

  /** The invariant, checked directly against the painted result. */
  function checkInvariant(
    items: FileChange[],
    overrides: FolderOverrides,
    configDirPath: string | null,
    label: string
  ): void {
    const painted = paintedVisible(items, overrides, configDirPath);
    // 1. Compression is only a rendering: the painted files are exactly
    //    the uncompressed model's.
    expect(painted, label).toEqual(referenceVisible(items, overrides, configDirPath));
    const present = new Set<string>([""]);
    for (const item of items) for (const d of dirsOf(item.path)) present.add(d);
    for (const item of items) {
      const dirs = dirsOf(item.path);
      const chain = dirs.length === 0 ? [""] : dirs;
      const shown = painted.includes(item.path);
      // 2. A directory the user closed hides everything beneath it.
      if (chain.some((d) => overrides.get(d) === false)) {
        expect(shown, `${label}: ${item.path} under a closed dir`).toBe(false);
      }
      // 3. A file directly in a directory the user opened, with nothing
      //    closed above it, is visible — the path stays revealed even
      //    through the config folder.
      const deepest = chain[chain.length - 1];
      if (
        overrides.get(deepest) === true &&
        !chain.some((d) => overrides.get(d) === false)
      ) {
        expect(shown, `${label}: ${item.path} in an opened dir`).toBe(true);
      }
      // 4. With no toggle anywhere on or beneath the config folder, its
      //    contents are hidden; with no config folder on the path and no
      //    toggle on it, the file is visible.
      const cfgIdx = configDirPath === null ? -1 : chain.indexOf(configDirPath);
      const touched = [...overrides.keys()].some(
        (k) => k === configDirPath || k.startsWith(`${configDirPath}/`)
      );
      if (cfgIdx >= 0 && !touched) {
        expect(shown, `${label}: ${item.path} under untouched config dir`).toBe(false);
      }
      if (cfgIdx < 0 && !chain.some((d) => overrides.has(d))) {
        expect(shown, `${label}: ${item.path} untouched, no config dir`).toBe(true);
      }
    }
    // 5. Overrides on absent directories are inert: dropping them
    //    changes nothing painted.
    const pruned: FolderOverrides = new Map(
      [...overrides].filter(([k]) => present.has(k))
    );
    expect(paintedVisible(items, pruned, configDirPath), `${label}: pruned`).toEqual(
      painted
    );
  }

  it("holds across 300 random reshape sequences of adds, removes and toggles", () => {
    const rand = prng(20260910);
    for (let run = 0; run < 300; run++) {
      const configDirPath = rand() < 0.15 ? "a/.obsidian" : rand() < 0.1 ? null : CONFIG_DIR;
      const overrides: FolderOverrides = new Map();
      let paths = new Set<string>();
      const count = 1 + Math.floor(rand() * 6);
      for (let i = 0; i < count; i++) paths.add(randomPath(rand));
      const items = () => [...paths].map((p) => change(p));
      checkInvariant(items(), overrides, configDirPath, `run ${run} start`);
      const steps = 4 + Math.floor(rand() * 10);
      for (let step = 0; step < steps; step++) {
        const op = rand();
        const label = `run ${run} step ${step}`;
        if (op < 0.35) {
          paths.add(randomPath(rand));
        } else if (op < 0.6 && paths.size > 1) {
          const arr = [...paths];
          paths = new Set(arr.filter((_, i) => i !== Math.floor(rand() * arr.length)));
        } else {
          // Toggle a random PAINTED folder row, as the user would.
          const tree = buildTree(items());
          const rows = paintedRows(tree, openPredicate(tree, overrides, configDirPath));
          const folders = rows.filter((r) => r.kind === "folder");
          if (folders.length === 0) continue;
          const pick = folders[Math.floor(rand() * folders.length)];
          if (pick.kind !== "folder") continue;
          const beforeStates = new Map<string, boolean>();
          for (const r of folders) {
            if (r.kind === "folder") beforeStates.set(r.node.path, r.open);
          }
          applyFolderToggle(overrides, pick.node, !pick.open, configDirPath);
          // 6. Toggling takes effect: the same row (same directories)
          //    now paints in the opposite state.
          expect(
            rowState(items(), overrides, pick.node.path, configDirPath),
            `${label}: toggle of ${pick.node.label}`
          ).toBe(!pick.open);
          // 7. And moves NO other row: every folder row painted before,
          //    outside the toggled row's subtree, is still painted in
          //    the same state.
          const after = buildTree(items());
          const afterStates = new Map<string, boolean>();
          for (const r of paintedRows(after, openPredicate(after, overrides, configDirPath))) {
            if (r.kind === "folder") afterStates.set(r.node.path, r.open);
          }
          const subtree = pick.node.path === "" ? null : `${pick.node.path}/`;
          for (const [path, open] of beforeStates) {
            if (path === pick.node.path) continue;
            if (subtree !== null && path.startsWith(subtree)) continue;
            expect(afterStates.get(path), `${label}: row ${path} moved`).toBe(open);
          }
        }
        checkInvariant(items(), overrides, configDirPath, label);
      }
    }
  });

  it("DP5 keyboard walk and its controller hold across 300 random multi-zone trees and every Left/Right fold", { timeout: 30000 }, () => {
    const rand = prng(505);
    const AREAS: ChangeArea[] = ["staged", "unstaged", "untracked", "conflicted"];
    const zoneOf = (area: ChangeArea): NavZone =>
      area === "untracked" ? "unstaged" : area;
    for (let run = 0; run < 300; run++) {
      const configDirPath = rand() < 0.2 ? "a/.obsidian" : CONFIG_DIR;
      const items: FileChange[] = [];
      const seen = new Set<string>();
      const count = 1 + Math.floor(rand() * 8);
      for (let i = 0; i < count; i++) {
        const path = randomPath(rand);
        const area = AREAS[Math.floor(rand() * AREAS.length)];
        if (seen.has(`${area}:${path}`)) continue;
        seen.add(`${area}:${path}`);
        items.push({ path, kind: "modified", area });
      }
      const overridesByZone = new Map<NavZone, FolderOverrides>();
      const build = () =>
        (["staged", "unstaged", "conflicted"] as NavZone[]).map((zone) => {
          if (!overridesByZone.has(zone)) overridesByZone.set(zone, new Map());
          return zoneRows(
            zone,
            items.filter((c) => zoneOf(c.area) === zone),
            overridesByZone.get(zone)!,
            configDirPath
          );
        });
      let rows = checkNav(build(), `run ${run}`);
      // Fold every folder row both ways, applying the step as the view
      // would, and re-check the contract after each.
      for (let step = 0; step < 6 && rows.length > 0; step++) {
        const folders = rows.filter((r) => r.kind === "folder");
        if (folders.length === 0) break;
        const pick = folders[Math.floor(rand() * folders.length)];
        if (pick.kind !== "folder") continue;
        const fold = stepNav(rows, cursorOf(pick), pick.open ? "left" : "right");
        expect(fold?.kind, `run ${run} step ${step}`).toBe(pick.open ? "collapse" : "expand");
        applyFolderToggle(overridesByZone.get(pick.zone)!, pick.node, !pick.open, configDirPath);
        const next = checkNav(build(), `run ${run} step ${step} after fold`);
        // The folded row is still there, flipped, at the same cursor —
        // and a collapse removed its descendants (the next row is no
        // deeper than it), an expand painted its first child under it.
        const i = navIndex(next, cursorOf(pick));
        expect(i, `run ${run} step ${step}: row kept`).toBeGreaterThanOrEqual(0);
        const after = next[i];
        expect(after.kind === "folder" && after.open).toBe(!pick.open);
        if (pick.open) {
          if (i + 1 < next.length) expect(next[i + 1].depth).toBeLessThanOrEqual(after.depth);
        } else if (pick.path !== "") {
          expect(next[i + 1]?.parent).toBe(i);
        } else {
          // The "/" row is the one folder that can be open with NO
          // painted child (CR-2026-09-16-git-pane-sweep-and-staged-reset,
          // B1): it is painted whenever the zone has content, and the
          // top-level folders are its SIBLINGS at depth 0, not its
          // children. So expanding it paints a child only when the zone
          // has root-level files. When it does, the ordinary rule holds.
          if (next[i + 1] !== undefined && next[i + 1].parent === i) {
            expect(next[i + 1].depth).toBeGreaterThan(after.depth);
          } else {
            expect(after.node.files).toHaveLength(0);
          }
        }
        rows = next;
      }
    }
  });

  it("agrees with the reference model for arbitrary override maps, not only toggled ones", () => {
    // Overrides can sit on intermediate directories of a run, on absent
    // directories, or conflict up and down a chain; the rendering must
    // still be the uncompressed model's.
    const rand = prng(99);
    for (let run = 0; run < 300; run++) {
      const paths = new Set<string>();
      const count = 1 + Math.floor(rand() * 6);
      for (let i = 0; i < count; i++) paths.add(randomPath(rand));
      const items = [...paths].map((p) => change(p));
      const overrides: FolderOverrides = new Map();
      const dirs = new Set<string>([""]);
      for (const p of paths) for (const d of dirsOf(p)) dirs.add(d);
      for (const d of dirs) {
        const r = rand();
        if (r < 0.2) overrides.set(d, true);
        else if (r < 0.4) overrides.set(d, false);
      }
      if (rand() < 0.3) overrides.set(randomPath(rand), rand() < 0.5);
      const configDirPath = rand() < 0.2 ? "a/.obsidian" : CONFIG_DIR;
      expect(paintedVisible(items, overrides, configDirPath), `run ${run}`).toEqual(
        referenceVisible(items, overrides, configDirPath)
      );
    }
  });
});

describe("previewTargets (DP4, review round 1 finding 2)", () => {
  const items = [
    change("root.md"),
    change("a/x.md"),
    change("a/b/y.md"),
    change("c/z.md")
  ];

  it("maps each folder row to itself plus every row painted beneath it", () => {
    const rows = paintedRows(buildTree(items), allOpen);
    // 0 "/", 1 root.md, 2 a/, 3 b/, 4 a/b/y.md, 5 a/x.md, 6 c/, 7 c/z.md
    expect(picture(rows)[2]).toBe("0:a/");
    const targets = previewTargets(rows);
    expect([...targets.keys()]).toEqual([0, 2, 3, 6]);
    // The "/" row tints EVERY painted row (B3,
    // CR-2026-09-16-git-pane-sweep-and-staged-reset). Measured pre-fix:
    // `[0, 1]` — itself and its own file only — because the ancestor
    // stack popped it at the first depth-0 top-level folder.
    expect(targets.get(0)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    // Every OTHER folder is untouched by that fix: a root-only change.
    expect(targets.get(2)).toEqual([2, 3, 4, 5]);
    expect(targets.get(3)).toEqual([3, 4]);
    expect(targets.get(6)).toEqual([6, 7]);
    // No row is counted twice — the root is an ancestor of rows the
    // depth stack ALSO walks (its own files at depth 1), so a naive
    // "push to the root too" would duplicate them.
    const rootTargets = targets.get(0) ?? [];
    expect(new Set(rootTargets).size).toBe(rootTargets.length);
  });

  it("a COLLAPSED folder still targets its own row — the hidden subtree's visible stand-in", () => {
    const closedA = (node: TreeNode<FileChange>) => node.path !== "a";
    const rows = paintedRows(buildTree(items), closedA);
    // 0 "/", 1 root.md, 2 a/+ (collapsed), 3 c/, 4 c/z.md
    expect(picture(rows)[2]).toBe("0:a/+");
    const targets = previewTargets(rows);
    expect(targets.get(2)).toEqual([2]);
    expect(targets.get(2)).not.toHaveLength(0);
    expect(targets.get(3)).toEqual([3, 4]);
  });

  it("starts .obsidian collapsed with a non-empty preview under the default state", () => {
    const rows = paintedRows(
      buildTree([change(".obsidian/plugins/p/main.js"), change("a.md")]),
      defaultOpen
    );
    const obsidianIdx = rows.findIndex(
      (r) => r.kind === "folder" && r.node.dirs[0] === ".obsidian"
    );
    expect(obsidianIdx).toBeGreaterThan(-1);
    expect(previewTargets(rows).get(obsidianIdx)).toEqual([obsidianIdx]);
  });

  it("gives file rows no entry and an empty tree no entries", () => {
    const rows = paintedRows(buildTree([change("f.md")]), allOpen);
    expect(previewTargets(rows).has(1)).toBe(false);
    expect(previewTargets([]).size).toBe(0);
  });
});

describe("subtreePathSets (DP1, review round 1 finding 3)", () => {
  it("yields the same set zoneFolderPaths does, for every node, from one pass", () => {
    const rename: FileChange = {
      path: "src/new.ts",
      origPath: "old dir/old.ts",
      kind: "renamed",
      area: "staged"
    };
    const copy: FileChange = {
      path: "dir/copy.md",
      origPath: "src/orig.md",
      kind: "copied",
      area: "staged"
    };
    const zone = [
      change("root.md"),
      change("src/a.ts"),
      change("src/deep/c.ts"),
      change("src/deep/er/d.ts"),
      rename,
      copy,
      change("kb/crs/CR-x/plan.md")
    ];
    const tree = buildTree(zone);
    const sets = subtreePathSets(tree);
    const nodes: TreeNode<FileChange>[] = [];
    const collect = (n: TreeNode<FileChange>) => {
      nodes.push(n);
      n.folders.forEach(collect);
    };
    collect(tree);
    expect(nodes.length).toBeGreaterThan(4);
    for (const node of nodes) {
      expect(sets.has(node.path)).toBe(true);
      expect([...(sets.get(node.path) ?? [])].sort()).toEqual(
        zoneFolderPaths(zone, node.path).sort()
      );
    }
    // The discipline itself, spelled out: rename both sides, copy source
    // excluded, compressed run resolved — and, since
    // CR-2026-09-16-git-pane-sweep-and-staged-reset (B2), the root row
    // recursive like every other folder rather than root-level only.
    expect(sets.get("src")).toContain("old dir/old.ts");
    expect(sets.get("dir")).toEqual(["dir/copy.md"]);
    expect(sets.get("")).toEqual([
      "root.md",
      "dir/copy.md",
      "kb/crs/CR-x/plan.md",
      "src/a.ts",
      "src/new.ts",
      "old dir/old.ts",
      "src/deep/c.ts",
      "src/deep/er/d.ts"
    ]);
    expect(sets.get("kb/crs/CR-x")).toEqual(["kb/crs/CR-x/plan.md"]);
  });

  it("is derived without rescanning the zone per folder", () => {
    // N files in N distinct folders. The old per-row scan touched every
    // file's path once per folder row — N² reads (25 million at 5,000,
    // the reviewer's figure). Count reads through a getter: building
    // the tree costs a few reads per file (split, sort comparisons),
    // and the path sets must add O(N), not O(N²).
    const n = 2000;
    let reads = 0;
    const items: FileChange[] = [];
    for (let i = 0; i < n; i++) {
      const path = `dir${i}/file.md`;
      items.push({
        get path() {
          reads++;
          return path;
        },
        kind: "modified",
        area: "unstaged"
      });
    }
    const tree = buildTree(items);
    const afterBuild = reads;
    const sets = subtreePathSets(tree);
    expect(sets.size).toBe(n + 1);
    const setReads = reads - afterBuild;
    expect(setReads).toBeLessThan(n * 4);
    // And the reference scan, for one folder, already costs a full N.
    reads = 0;
    zoneFolderPaths(items, "dir7");
    expect(reads).toBeGreaterThanOrEqual(n);
  });
});

describe("paintedRows (painted order, collapsed subtrees skipped)", () => {
  const items = [
    change("root.md"),
    change("a/x.md"),
    change("a/b/y.md"),
    change("c/z.md")
  ];

  it("paints root files under a '/' row first, then folders before files, one level deeper", () => {
    expect(picture(paintedRows(buildTree(items), allOpen))).toEqual([
      "0://",
      "1:root.md",
      "0:a/",
      "1:b/",
      "2:a/b/y.md",
      "1:a/x.md",
      "0:c/",
      "1:c/z.md"
    ]);
  });

  it("paints the '/' row even with NO root-level files (B1)", () => {
    // CR-2026-09-16-git-pane-sweep-and-staged-reset, B1. Measured
    // pre-fix: `["0:a/", "1:a/x.md"]` — no "/" row at all, because
    // `paintedRows` gated it on `root.files.length > 0`, so the row's
    // presence tracked an irrelevant fact about WHERE the changes sat
    // and its zone-wide sweep button vanished with it.
    //
    // NOTE the "/" row has no child painted directly beneath it here —
    // `a/` is its SIBLING at depth 0, not its child. That is deliberate
    // (depths do not move) and is exactly the case stepNav's Right had
    // to learn about.
    expect(picture(paintedRows(buildTree([change("a/x.md")]), allOpen))).toEqual(
      ["0://", "0:a/", "1:a/x.md"]
    );
  });

  it("still paints NOTHING for a zone with no changes at all", () => {
    // B1 is "always paint `/` when the tree has content", not "always
    // paint `/`". An empty zone has no rows and `/` is not an exception.
    expect(paintedRows(buildTree([]), allOpen)).toEqual([]);
  });

  it("omits a collapsed folder's whole subtree, keeping the folder row", () => {
    const closedA = (node: TreeNode<FileChange>) => node.path !== "a";
    expect(picture(paintedRows(buildTree(items), closedA))).toEqual([
      "0://",
      "1:root.md",
      "0:a/+",
      "0:c/",
      "1:c/z.md"
    ]);
  });

  it("omits a collapsed nested folder without touching its siblings", () => {
    const closedB = (node: TreeNode<FileChange>) => node.path !== "a/b";
    expect(picture(paintedRows(buildTree(items), closedB))).toEqual([
      "0://",
      "1:root.md",
      "0:a/",
      "1:b/+",
      "1:a/x.md",
      "0:c/",
      "1:c/z.md"
    ]);
  });

  it("can collapse the root row's own files", () => {
    const closedRoot = (node: TreeNode<FileChange>) => node.path !== "";
    expect(picture(paintedRows(buildTree(items), closedRoot))).toEqual([
      "0://+",
      "0:a/",
      "1:b/",
      "2:a/b/y.md",
      "1:a/x.md",
      "0:c/",
      "1:c/z.md"
    ]);
  });

  it("starts .obsidian collapsed under the default state, including a compressed run", () => {
    const rows = paintedRows(
      buildTree([change(".obsidian/plugins/p/main.js"), change("a.md")]),
      defaultOpen
    );
    expect(picture(rows)).toEqual(["0://", "1:a.md", "0:.obsidian/plugins/p/+"]);
  });

  it("is empty for an empty tree", () => {
    expect(paintedRows(buildTree([]), allOpen)).toEqual([]);
  });
});

describe("the '/' row (CR-2026-09-16-git-pane-sweep-and-staged-reset, B1/B2/B3)", () => {
  // THREE levels — root, one down, two down — and that is not
  // decoration. A two-level fixture cannot tell a RECURSIVE root set
  // from a one-level-deep one, so it would pass against a half-fix. This
  // is the fixture every measurement in the CR's plan was taken on.
  const items = [change("a.md"), change("docs/b.md"), change("docs/deep/c.md")];
  const tree = buildTree(items);
  const rows = paintedRows(tree, allOpen);

  // Measured 2026-09-16 against the pre-fix code, and pinned so a reader
  // can see exactly what moved:
  //   painted: 0://  1:a.md  2:docs/  3:docs/deep/  4:…c.md  5:…b.md
  //   sets.get("")     => ["a.md"]                        NOT recursive
  //   sets.get("docs") => ["docs/b.md", "docs/deep/c.md"] recursive
  //   previewTargets(rows).get(0) => [0, 1]               2 of 6 rows
  it("paints the fixture in the expected shape, at unchanged depths", () => {
    expect(picture(rows)).toEqual([
      "0://",
      "1:a.md",
      "0:docs/",
      "1:deep/",
      "2:docs/deep/c.md",
      "1:docs/b.md"
    ]);
  });

  it("B1 — paints '/' when every change sits in subfolders", () => {
    // The pre-fix gate was `root.files.length > 0`, so this zone had no
    // "/" row and therefore no sweep control at all.
    const noRootFile = buildTree([
      change("docs/b.md"),
      change("docs/deep/c.md")
    ]);
    const painted = paintedRows(noRootFile, allOpen);
    expect(picture(painted)).toEqual([
      "0://",
      "0:docs/",
      "1:deep/",
      "2:docs/deep/c.md",
      "1:docs/b.md"
    ]);
    // And it still sweeps the whole zone despite having no direct files.
    expect(subtreePathSets(noRootFile).get("")).toEqual([
      "docs/b.md",
      "docs/deep/c.md"
    ]);
  });

  it("B2 — '/'s path set is the whole zone, two levels down included", () => {
    // Pre-fix: ["a.md"]. The `if (node.path !== "")` guard in
    // subtreePathSets was true for every node EXCEPT the root.
    const sets = subtreePathSets(tree);
    expect(sets.get("")).toEqual(["a.md", "docs/b.md", "docs/deep/c.md"]);
    // The two-level file is the one a shallower fix would have missed.
    expect(sets.get("")).toContain("docs/deep/c.md");
  });

  it("B3 — '/'s preview tints EVERY painted row, as an exact array", () => {
    // Pre-fix: [0, 1]. Asserted as the exact array of every index, not a
    // length and not a subset: the defect is UNDER-inclusion, and a
    // subset assertion (`toContain`, `arrayContaining`) passes happily
    // against the bug it is supposed to catch.
    expect(previewTargets(rows).get(0)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(rows).toHaveLength(6);
  });

  it("B2 and B3 AGREE — the preview describes exactly the submitted set", () => {
    // The property that keeps DP3 honest. David answered "no
    // confirmation" on the grounds that *"it highlights what will be
    // staged which is enough confirmation"*, so the highlight and the
    // write must name the same files. Checking each separately would not
    // catch them drifting apart, which is precisely how B3 came to be
    // truthful only by accident (a non-recursive button matched a
    // non-recursive tint) before B2 was fixed.
    const submitted = new Set(subtreePathSets(tree).get("") ?? []);
    const tintedFiles = new Set(
      (previewTargets(rows).get(0) ?? [])
        .map((i) => rows[i])
        .filter((r) => r.kind === "file")
        .map((r) => (r.kind === "file" ? r.file.path : ""))
    );
    expect(tintedFiles).toEqual(submitted);
    // Every file row in the zone is in both — nothing is silently
    // excluded from the pair.
    expect(tintedFiles.size).toBe(items.length);
  });

  it("is a ROOT-ONLY fix — every other folder's set and preview are unchanged", () => {
    const sets = subtreePathSets(tree);
    expect(sets.get("docs")).toEqual(["docs/b.md", "docs/deep/c.md"]);
    expect(sets.get("docs/deep")).toEqual(["docs/deep/c.md"]);
    const targets = previewTargets(rows);
    expect(targets.get(2)).toEqual([2, 3, 4, 5]);
    expect(targets.get(3)).toEqual([3, 4]);
    // File rows still have no entry at all.
    expect(targets.has(1)).toBe(false);
    expect(targets.has(4)).toBe(false);
    expect([...targets.keys()]).toEqual([0, 2, 3]);
  });

  it("painted DEPTHS are unchanged for every non-root row — no indentation moves", () => {
    // `depth` feeds BOTH previewTargets and the rendered indent
    // (`--dgit-depth`, 14px a level in styles/git.css), so a fix that
    // re-depthed the tree to make the root a true ancestor would have
    // shifted every folder right. B3 special-cases the root in
    // previewTargets instead, precisely so this stays true.
    expect(rows.map((r) => r.depth)).toEqual([0, 1, 0, 1, 2, 1]);
    // Including in the B1-only case, where the "/" row is newly present:
    // the top-level folder stays at depth 0 beside it, not indented
    // under it.
    const noRootFile = paintedRows(
      buildTree([change("docs/b.md"), change("docs/deep/c.md")]),
      allOpen
    );
    expect(noRootFile.map((r) => r.depth)).toEqual([0, 0, 1, 2, 1]);
  });

  it("'/' sweeps only ITS OWN zone — no cross-zone leakage", () => {
    // The hierarchical-tree CR's DP1 rule, which B2 widens the scope
    // WITHIN but does not touch: each zone gets its own tree, so the
    // recursive root set can never reach another zone's files.
    const stagedZone = [change("a.md"), change("docs/b.md")];
    const unstagedZone = [change("docs/deep/c.md"), change("other/d.md")];
    expect(subtreePathSets(buildTree(stagedZone)).get("")).toEqual([
      "a.md",
      "docs/b.md"
    ]);
    expect(subtreePathSets(buildTree(unstagedZone)).get("")).toEqual([
      "docs/deep/c.md",
      "other/d.md"
    ]);
  });

  it("'/' includes rows Obsidian does not index", () => {
    // Staging never consulted the vault
    // (CR-2026-09-14-git-ops-outside-vault), and the recursive root set
    // must not quietly re-introduce a gate. `.obsidian/**` is the
    // acceptance case. Its row starts COLLAPSED by default, which is
    // exactly why the folder row stands in for its hidden subtree in the
    // preview — and the path set is unaffected by collapse either way.
    const zone = [
      change(".obsidian/community-plugins.json"),
      change(".obsidian/plugins/p/data.json"),
      change("notes/n.md")
    ];
    expect(subtreePathSets(buildTree(zone)).get("")).toEqual([
      ".obsidian/community-plugins.json",
      ".obsidian/plugins/p/data.json",
      "notes/n.md"
    ]);
    // Collapsed `.obsidian/` still tints, via its own stand-in row, and
    // "/" still covers it.
    const collapsed = paintedRows(buildTree(zone), defaultOpen);
    const targets = previewTargets(collapsed);
    expect(targets.get(0)).toEqual(
      collapsed.map((_r, i) => i)
    );
  });

  it("a rename contributes BOTH sides through the root's set", () => {
    // pushPathspec's discipline is unchanged by B2, but the root is now
    // the one row that can submit a rename it does not directly contain.
    const rename: FileChange = {
      path: "docs/new.md",
      origPath: "docs/old.md",
      kind: "renamed",
      area: "staged"
    };
    expect(subtreePathSets(buildTree([rename])).get("")).toEqual([
      "docs/new.md",
      "docs/old.md"
    ]);
  });

  it("computes a path set for the root — the data the sweep button submits", () => {
    // DP3 = A (no confirmation) is a claim about the VIEW, and it used
    // to be asserted here by checking that `groups.ts` exports no
    // identifier matching /confirm/i. That guarded nothing: a modal
    // would be added in `view.ts`'s `renderFolderRow()`, so the export
    // list would stay unchanged and the test stay green (review round 2,
    // F3). The real assertion now drives the `/` button and asserts no
    // modal opens — tests/git/row-actions.test.ts, "the `/` sweep button
    // writes WITHOUT confirming".
    //
    // What belongs here is what `groups.ts` actually decides: the root's
    // recursive path set (B2), which is the payload that button submits.
    const zone = [change("a.md"), change("docs/b.md"), change("docs/deep/c.md")];
    expect(subtreePathSets(buildTree(zone)).get("")).toEqual([
      "a.md",
      "docs/b.md",
      "docs/deep/c.md"
    ]);
  });
});

describe("firstPaintedFile", () => {
  it("is the first VISIBLE file in painted order, null when none is visible", () => {
    const tree = buildTree([
      change(".obsidian/app.json"),
      change("src/a.ts"),
      change("src/b.ts")
    ]);
    expect(firstPaintedFile(tree, defaultOpen)?.path).toBe("src/a.ts");
    expect(firstPaintedFile(tree, allOpen)?.path).toBe(".obsidian/app.json");
    const onlyHidden = buildTree([change(".obsidian/app.json")]);
    expect(firstPaintedFile(onlyHidden, defaultOpen)).toBeNull();
    expect(firstPaintedFile(onlyHidden, allOpen)?.path).toBe(".obsidian/app.json");
    expect(firstPaintedFile(buildTree([]), allOpen)).toBeNull();
  });
});

describe("labels", () => {
  it("splits folder and basename, tolerating root files", () => {
    expect(folderOf("a/b/c.md")).toBe("a/b");
    expect(folderOf("c.md")).toBe("");
    expect(baseName("a/b/c.md")).toBe("c.md");
    expect(baseName("c.md")).toBe("c.md");
  });

  it("labels a plain file with its basename, tooltip with the full path", () => {
    const c = change("knowledge-base/system/chat.md");
    expect(rowLabel(c)).toBe("chat.md");
    expect(rowTooltip(c)).toBe("knowledge-base/system/chat.md");
  });

  it("labels a rename old → new in basenames, tooltip in full paths", () => {
    const c = change("new dir/new.md", "old dir/old.md");
    expect(rowLabel(c)).toBe("old.md → new.md");
    expect(rowTooltip(c)).toBe("old dir/old.md → new dir/new.md");
  });
});

describe("parseWidth", () => {
  it("yields the DEFAULT (not the minimum) for an absent or empty key", () => {
    // Number(null) is 0 — without the null guard every fresh install
    // would clamp to the min-width floor (review R5 finding 19).
    expect(parseWidth(null, SIDEBAR_WIDTH_BOUNDS)).toBe(
      SIDEBAR_WIDTH_BOUNDS.default
    );
    expect(parseWidth("", SIDEBAR_WIDTH_BOUNDS)).toBe(
      SIDEBAR_WIDTH_BOUNDS.default
    );
    expect(parseWidth("  ", SIDEBAR_WIDTH_BOUNDS)).toBe(
      SIDEBAR_WIDTH_BOUNDS.default
    );
    expect(parseWidth(null, DETAIL_WIDTH_BOUNDS)).toBe(
      DETAIL_WIDTH_BOUNDS.default
    );
    expect(parseWidth("", DETAIL_WIDTH_BOUNDS)).toBe(
      DETAIL_WIDTH_BOUNDS.default
    );
  });

  it("parses and clamps stored values, defaulting garbage", () => {
    expect(parseWidth("300", SIDEBAR_WIDTH_BOUNDS)).toBe(300);
    expect(parseWidth("50", SIDEBAR_WIDTH_BOUNDS)).toBe(
      SIDEBAR_WIDTH_BOUNDS.min
    );
    expect(parseWidth("9999", SIDEBAR_WIDTH_BOUNDS)).toBe(
      SIDEBAR_WIDTH_BOUNDS.max
    );
    expect(parseWidth("wide", SIDEBAR_WIDTH_BOUNDS)).toBe(
      SIDEBAR_WIDTH_BOUNDS.default
    );
  });

  it("keeps the two rails' bounds sets from bleeding into each other", () => {
    // 190 is legal for the sidebar (min 180) but below the detail
    // rail's floor (min 200): each parse must honor ITS bounds only.
    expect(parseWidth("190", SIDEBAR_WIDTH_BOUNDS)).toBe(190);
    expect(parseWidth("190", DETAIL_WIDTH_BOUNDS)).toBe(
      DETAIL_WIDTH_BOUNDS.min
    );
    expect(parseWidth("650", DETAIL_WIDTH_BOUNDS)).toBe(650);
    expect(parseWidth("650", SIDEBAR_WIDTH_BOUNDS)).toBe(
      SIDEBAR_WIDTH_BOUNDS.max
    );
  });
});

describe("clampWidth", () => {
  it("clamps into the given range and defaults garbage", () => {
    expect(clampWidth(SIDEBAR_WIDTH_BOUNDS.min - 50, SIDEBAR_WIDTH_BOUNDS)).toBe(
      SIDEBAR_WIDTH_BOUNDS.min
    );
    expect(clampWidth(SIDEBAR_WIDTH_BOUNDS.max + 50, SIDEBAR_WIDTH_BOUNDS)).toBe(
      SIDEBAR_WIDTH_BOUNDS.max
    );
    expect(clampWidth(300, SIDEBAR_WIDTH_BOUNDS)).toBe(300);
    expect(clampWidth(Number.NaN, SIDEBAR_WIDTH_BOUNDS)).toBe(
      SIDEBAR_WIDTH_BOUNDS.default
    );
    expect(clampWidth(Number.POSITIVE_INFINITY, SIDEBAR_WIDTH_BOUNDS)).toBe(
      SIDEBAR_WIDTH_BOUNDS.default
    );
    expect(clampWidth(Number.NaN, DETAIL_WIDTH_BOUNDS)).toBe(
      DETAIL_WIDTH_BOUNDS.default
    );
  });

  it("keeps the sidebar bounds' values stable (persisted widths depend on them)", () => {
    // The sidebar keeps the pre-CR range so no user's stored width
    // re-clamps to a different value (DP7).
    expect(SIDEBAR_WIDTH_BOUNDS).toEqual({ min: 180, max: 600, default: 260 });
  });
});

describe("parseListOpen", () => {
  it("is collapsed for an absent key — DP6's default — and for garbage", () => {
    expect(parseListOpen(null)).toBe(false);
    expect(parseListOpen("")).toBe(false);
    expect(parseListOpen("true")).toBe(false);
    expect(parseListOpen("0")).toBe(false);
  });

  it("opens only on the exact stored value", () => {
    expect(parseListOpen("1")).toBe(true);
  });
});

function areaChange(path: string, area: ChangeArea): FileChange {
  return { path, kind: "modified", area };
}

/** One zone's painted rows under the given folder state. */
function zoneRows(
  zone: NavZone,
  items: FileChange[],
  overrides: ReadonlyMap<string, boolean> = new Map(),
  configDirPath: string | null = CONFIG_DIR
): { zone: NavZone; rows: TreeRow<FileChange>[] } {
  const tree = buildTree(items);
  return { zone, rows: paintedRows(tree, openPredicate(tree, overrides, configDirPath)) };
}

/** The independent reading of a row's parent: the nearest earlier
 * folder row of the same zone at a smaller depth. */
function expectedParent(rows: NavRow[], i: number): number {
  for (let j = i - 1; j >= 0; j--) {
    if (rows[j].zone !== rows[i].zone) return -1;
    if (rows[j].kind === "folder" && rows[j].depth < rows[i].depth) return j;
  }
  return -1;
}

/**
 * DP5's keyboard contract, checked row by row against an independently
 * computed reading of the painted structure. Shared by the property run
 * and the boundary table below.
 */
/** A DetailKey landing on the rail itself, no modifiers. */
function railKey(key: string, extra: Partial<DetailKey> = {}): DetailKey {
  return { key, shift: false, modifier: false, target: "rail", ...extra };
}

const NAV_KEY_OF: Record<NavMove, string> = {
  up: "ArrowUp",
  down: "ArrowDown",
  home: "Home",
  end: "End",
  left: "ArrowLeft",
  right: "ArrowRight"
};

/** The action the view applies for a stepNav result. */
function actionFor(
  step: ReturnType<typeof stepNav>
): DetailKeyAction {
  if (step === null) return { kind: "consume" };
  if (step.kind === "move") {
    return step.row.kind === "file"
      ? { kind: "select", row: step.row }
      : { kind: "cursor", row: step.row };
  }
  return { kind: "toggle", row: step.row };
}

/**
 * The view-layer half of DP5 (review round 4): for a given nav sequence
 * and cursor, the pure controller routes every key the way the view
 * must apply it, and revalidation never yields an unpainted cursor.
 */
function checkController(
  rows: NavRow[],
  cursor: NavCursor | null,
  label: string
): void {
  const act = (k: DetailKey) => detailKeyAction(rows, cursor, k);
  if (rows.length === 0) {
    expect(act(railKey("ArrowDown")), label).toEqual({ kind: "ignore" });
    expect(act(railKey("ContextMenu")), label).toEqual({ kind: "ignore" });
    return;
  }
  // Arrows/Home/End follow stepNav exactly: file → select, folder →
  // cursor, fold → toggle, nothing → consume (never ignore: the pane
  // must not scroll instead).
  for (const move of Object.keys(NAV_KEY_OF) as NavMove[]) {
    expect(act(railKey(NAV_KEY_OF[move])), `${label}: ${move}`).toEqual(
      actionFor(stepNav(rows, cursor, move))
    );
    // The same from an inner control: arrows still walk.
    expect(act(railKey(NAV_KEY_OF[move], { target: "control" }))).toEqual(
      actionFor(stepNav(rows, cursor, move))
    );
    // Modifier chords and the commit bar are never ours.
    expect(act(railKey(NAV_KEY_OF[move], { modifier: true }))).toEqual({ kind: "ignore" });
    expect(act(railKey(NAV_KEY_OF[move], { shift: true }))).toEqual({ kind: "ignore" });
    expect(act(railKey(NAV_KEY_OF[move], { target: "commit-bar" }))).toEqual({
      kind: "ignore"
    });
  }
  // Enter/Space activate the cursor's row on the rail only: a folder
  // toggles, a file re-selects (consumed, so Space cannot page-scroll);
  // an inner control keeps its own Enter/Space; no cursor → not ours.
  const idx = navIndex(rows, cursor);
  for (const k of ["Enter", " "]) {
    const expected: DetailKeyAction =
      idx < 0
        ? { kind: "ignore" }
        : rows[idx].kind === "folder"
          ? { kind: "toggle", row: rows[idx] as NavRow & { kind: "folder" } }
          : { kind: "select", row: rows[idx] as NavRow & { kind: "file" } };
    expect(act(railKey(k)), `${label}: ${JSON.stringify(k)}`).toEqual(expected);
    expect(act(railKey(k, { target: "control" }))).toEqual({ kind: "ignore" });
    expect(act(railKey(k, { target: "commit-bar" }))).toEqual({ kind: "ignore" });
  }
  // Menu key / Shift+F10 → menu, even though Shift is held; from the
  // commit bar, never.
  expect(act(railKey("ContextMenu"))).toEqual({ kind: "menu" });
  expect(act(railKey("F10", { shift: true }))).toEqual({ kind: "menu" });
  expect(act(railKey("F10"))).toEqual({ kind: "ignore" });
  expect(act(railKey("ContextMenu", { target: "commit-bar" }))).toEqual({ kind: "ignore" });
  // Anything else is not ours.
  expect(act(railKey("a"))).toEqual({ kind: "ignore" });
  expect(act(railKey("Escape"))).toEqual({ kind: "ignore" });
  // A "select" action only ever names a FILE row — the one kind that
  // loads a diff — whatever row the cursor sits on.
  for (const k of [...Object.values(NAV_KEY_OF), "Enter", " "]) {
    const a = act(railKey(k));
    if (a.kind === "select") expect(a.row.kind, `${label}: ${k}`).toBe("file");
  }
  // Revalidation: a painted cursor is kept; an unpainted one falls back
  // to the selected file if painted, else null; never an unpainted row.
  const stale: NavCursor = { kind: "folder", zone: "staged", path: "no/such/dir" };
  expect(revalidateCursor(rows, cursor, null), label).toEqual(
    navIndex(rows, cursor) >= 0 ? cursor : null
  );
  const firstFile = rows.find((r) => r.kind === "file");
  if (firstFile && firstFile.kind === "file") {
    const sel = { area: firstFile.area, path: firstFile.path };
    expect(revalidateCursor(rows, stale, sel)).toEqual({ kind: "file", ...sel });
    expect(revalidateCursor(rows, null, sel)).toEqual({ kind: "file", ...sel });
    const kept = cursor === null ? null : revalidateCursor(rows, cursor, sel);
    if (cursor !== null && navIndex(rows, cursor) >= 0) expect(kept).toEqual(cursor);
  }
  expect(revalidateCursor(rows, stale, { area: "staged", path: "gone.md" })).toBeNull();
  expect(revalidateCursor(rows, stale, null)).toBeNull();
  const result = revalidateCursor(rows, cursor, null);
  if (result !== null) expect(navIndex(rows, result)).toBeGreaterThanOrEqual(0);
}

function checkNav(
  zones: { zone: NavZone; rows: TreeRow<FileChange>[] }[],
  label: string
): NavRow[] {
  const rows = navRowsOf(zones);
  // 1. The walk IS the painted rows — folders included, collapsed
  //    subtrees absent — zone after zone.
  const painted = zones.flatMap((z) =>
    z.rows.map((r) => (r.kind === "file" ? `${z.zone}:${r.file.path}` : `${z.zone}:${r.node.path}/`))
  );
  expect(
    rows.map((r) => (r.kind === "file" ? `${r.zone}:${r.path}` : `${r.zone}:${r.path}/`)),
    label
  ).toEqual(painted);
  // 2. Parent links, and the depth/open state carried through.
  rows.forEach((row, i) => {
    expect(row.parent, `${label}: parent of #${i}`).toBe(expectedParent(rows, i));
    expect(row.depth).toBe(zones.flatMap((z) => z.rows)[i].depth);
  });
  const last = rows.length - 1;
  // 3. No cursor, or a cursor no longer painted: Down/Home land on the
  //    first row, Up/End on the last; Left/Right — motions relative to
  //    a row — do nothing, so an orientation keypress never selects a
  //    file and loads its diff (round 4 finding 3).
  const stale: NavCursor = { kind: "folder", zone: "staged", path: "no/such/dir" };
  for (const cursor of [null, stale]) {
    for (const move of ["down", "home"] as NavMove[]) {
      expect(stepNav(rows, cursor, move), `${label}: ${move} from none`).toEqual(
        rows.length === 0 ? null : { kind: "move", row: rows[0] }
      );
    }
    for (const move of ["up", "end"] as NavMove[]) {
      expect(stepNav(rows, cursor, move), `${label}: ${move} from none`).toEqual(
        rows.length === 0 ? null : { kind: "move", row: rows[last] }
      );
    }
    for (const move of ["left", "right"] as NavMove[]) {
      expect(stepNav(rows, cursor, move), `${label}: ${move} from none`).toBeNull();
    }
    checkController(rows, cursor, `${label}: controller from none`);
  }
  rows.forEach((row, i) => {
    const cursor = cursorOf(row);
    const at = `${label}: #${i} ${row.kind} ${row.path}`;
    expect(navIndex(rows, cursor), at).toBe(i);
    checkController(rows, cursor, at);
    // 4. A folder cursor carries no file identity — nothing for the
    //    diff to load; a file cursor IS its file selection.
    if (row.kind === "folder") {
      expect(cursor.kind).toBe("folder");
      expect("area" in cursor).toBe(false);
    } else {
      expect(cursor).toEqual({ kind: "file", area: row.area, path: row.path });
    }
    // 5. Up/Down/Home/End: one row, clamped; null when nothing moves.
    const moveTo = (to: number) => (to === i ? null : { kind: "move", row: rows[to] });
    expect(stepNav(rows, cursor, "down"), `${at} down`).toEqual(moveTo(Math.min(last, i + 1)));
    expect(stepNav(rows, cursor, "up"), `${at} up`).toEqual(moveTo(Math.max(0, i - 1)));
    expect(stepNav(rows, cursor, "home"), `${at} home`).toEqual(moveTo(0));
    expect(stepNav(rows, cursor, "end"), `${at} end`).toEqual(moveTo(last));
    // 6. Left: collapse an expanded folder; otherwise out to the parent;
    //    no-op at the top level.
    const left = stepNav(rows, cursor, "left");
    if (row.kind === "folder" && row.open) {
      expect(left, `${at} left`).toEqual({ kind: "collapse", row });
    } else if (row.parent >= 0) {
      expect(left, `${at} left`).toEqual({ kind: "move", row: rows[row.parent] });
      expect(rows[row.parent].kind).toBe("folder");
      expect(rows[row.parent].depth).toBeLessThan(row.depth);
    } else {
      expect(left, `${at} left`).toBeNull();
    }
    // 7. Right: expand a collapsed folder; into the first child of an
    //    expanded one (the next painted row, WHEN that row is its
    //    child); no-op on a file, and no-op on an expanded folder with
    //    no painted child.
    //
    //    That last case became reachable with
    //    CR-2026-09-16-git-pane-sweep-and-staged-reset's B1: an open "/"
    //    in a zone whose changes all sit in subfolders paints no child
    //    of its own, and its next row is a top-level FOLDER that
    //    paintedRows deliberately keeps as its SIBLING at depth 0.
    //    Stepping onto it would move the cursor on a Right that had
    //    nothing to step into. This assertion is what caught it.
    const right = stepNav(rows, cursor, "right");
    const next = rows[i + 1];
    if (row.kind === "file") {
      expect(right, `${at} right`).toBeNull();
    } else if (!row.open) {
      expect(right, `${at} right`).toEqual({ kind: "expand", row });
    } else if (next !== undefined && next.parent === i) {
      expect(right, `${at} right`).toEqual({ kind: "move", row: next });
      expect(next.depth, `${at} first child deeper`).toBeGreaterThan(row.depth);
    } else {
      expect(right, `${at} right`).toBeNull();
    }
  });
  return rows;
}

describe("navRowsOf / stepNav (DP5 keyboard walk) — boundary table", () => {
  // One tree with every boundary: a "/" row with root files, a
  // top-level folder, a nested run, a collapsed folder, a deepest leaf,
  // a second zone. Collapsed: `a/b/c` (the run) in unstaged.
  const staged = [
    areaChange("root.md", "staged"),
    areaChange("a/x.md", "staged"),
    areaChange("a/b/c/y.md", "staged"),
    areaChange("d/z.md", "staged")
  ];
  const unstaged = [
    areaChange("a/b/c/y.md", "unstaged"),
    areaChange("n.md", "untracked")
  ];
  const overrides: FolderOverrides = new Map([["a/b/c", false]]);
  const zones = [
    zoneRows("staged", staged),
    zoneRows("unstaged", unstaged, overrides),
    zoneRows("conflicted", [])
  ];
  const rows = checkNav(zones, "table");
  const key = (r: NavRow) => `${r.zone}:${r.kind === "file" ? r.path : `${r.path}/`}`;

  it("paints folders and files in order, collapsed subtree absent", () => {
    expect(rows.map(key)).toEqual([
      "staged:/",
      "staged:root.md",
      "staged:a/",
      "staged:a/b/c/",
      "staged:a/b/c/y.md",
      "staged:a/x.md",
      "staged:d/",
      "staged:d/z.md",
      "unstaged:/",
      "unstaged:n.md",
      "unstaged:a/b/c/"
    ]);
  });

  const at = (k: string) => rows[rows.map(key).indexOf(k)];
  const step = (k: string, move: NavMove) => {
    const r = stepNav(rows, cursorOf(at(k)), move);
    return r === null ? null : r.kind === "move" ? `move ${key(r.row)}` : `${r.kind} ${key(r.row)}`;
  };

  it("first row: Up and Home are no-ops, Left on the expanded root row collapses it", () => {
    expect(step("staged:/", "up")).toBeNull();
    expect(step("staged:/", "home")).toBeNull();
    expect(step("staged:/", "left")).toBe("collapse staged:/");
    expect(step("staged:/", "right")).toBe("move staged:root.md");
  });

  it("a root-level file: Left goes to the '/' row, Right is a no-op", () => {
    expect(step("staged:root.md", "left")).toBe("move staged:/");
    expect(step("staged:root.md", "right")).toBeNull();
  });

  it("a top-level folder: Left is a no-op — '/' is its sibling, not its parent", () => {
    expect(step("staged:a/", "left")).toBe("collapse staged:a/");
    expect(step("staged:d/", "left")).toBe("collapse staged:d/");
    expect(step("staged:d/z.md", "left")).toBe("move staged:d/");
    // Once collapsed, Left on the top-level folder does nothing.
    const collapsed = checkNav(
      [zoneRows("staged", staged, new Map([["d", false]]))],
      "collapsed d"
    );
    const d = collapsed.find((r) => r.kind === "folder" && r.path === "d")!;
    expect(stepNav(collapsed, cursorOf(d), "left")).toBeNull();
    expect(stepNav(collapsed, cursorOf(d), "right")).toEqual({ kind: "expand", row: d });
  });

  it("the deepest leaf: Left goes to the compressed run row, Down crosses siblings then zones", () => {
    expect(step("staged:a/b/c/y.md", "left")).toBe("move staged:a/b/c/");
    expect(step("staged:a/b/c/", "left")).toBe("collapse staged:a/b/c/");
    expect(step("staged:a/b/c/", "right")).toBe("move staged:a/b/c/y.md");
    expect(step("staged:d/z.md", "down")).toBe("move unstaged:/");
    expect(step("unstaged:/", "up")).toBe("move staged:d/z.md");
  });

  it("last row, a collapsed folder: Down/End are no-ops, Right expands, Left is a no-op at top level", () => {
    expect(step("unstaged:a/b/c/", "down")).toBeNull();
    expect(step("unstaged:a/b/c/", "end")).toBeNull();
    expect(step("unstaged:a/b/c/", "right")).toBe("expand unstaged:a/b/c/");
    expect(step("unstaged:a/b/c/", "left")).toBeNull();
  });

  it("the same folder in two zones is two distinct cursors", () => {
    expect(sameCursor(cursorOf(at("staged:a/b/c/")), cursorOf(at("unstaged:a/b/c/")))).toBe(false);
    expect(sameCursor(cursorOf(at("staged:a/b/c/y.md")), cursorOf(at("staged:a/b/c/y.md")))).toBe(true);
    expect(sameCursor(null, cursorOf(at("staged:/")))).toBe(false);
  });

  it("is empty, and every move null, for empty zones", () => {
    expect(checkNav([zoneRows("staged", [])], "empty")).toEqual([]);
  });

  it("Space on a file row re-selects it rather than falling through to a scroll (round 4 finding 2)", () => {
    const file = at("staged:root.md");
    expect(detailKeyAction(rows, cursorOf(file), railKey(" "))).toEqual({
      kind: "select",
      row: file
    });
    expect(detailKeyAction(rows, cursorOf(file), railKey("Enter"))).toEqual({
      kind: "select",
      row: file
    });
    // On the collapsed folder, Space toggles; on a control, neither.
    const folder = at("unstaged:a/b/c/");
    expect(detailKeyAction(rows, cursorOf(folder), railKey(" "))).toEqual({
      kind: "toggle",
      row: folder
    });
    expect(detailKeyAction(rows, cursorOf(folder), railKey(" ", { target: "control" }))).toEqual(
      { kind: "ignore" }
    );
  });

  it("Left/Right with no cursor do nothing; Up/Down/Home/End still land on an end (round 4 finding 3)", () => {
    expect(detailKeyAction(rows, null, railKey("ArrowLeft"))).toEqual({ kind: "consume" });
    expect(detailKeyAction(rows, null, railKey("ArrowRight"))).toEqual({ kind: "consume" });
    const first = detailKeyAction(rows, null, railKey("ArrowDown"));
    expect(first.kind === "cursor" && first.row === rows[0]).toBe(true);
    const lastAction = detailKeyAction(rows, null, railKey("ArrowUp"));
    expect(lastAction.kind === "cursor" && lastAction.row === rows[rows.length - 1]).toBe(true);
  });

  it("revalidation after a collapse hides the cursor's row falls back to the selected file, then to none", () => {
    // Cursor on staged a/b/c/y.md; collapse staged a/b/c from above.
    const hidden = zoneRows("staged", staged, new Map([["a/b/c", false]]));
    const after = navRowsOf([hidden]);
    const cursor: NavCursor = { kind: "file", area: "staged", path: "a/b/c/y.md" };
    expect(navIndex(after, cursor)).toBe(-1);
    expect(revalidateCursor(after, cursor, { area: "staged", path: "a/b/c/y.md" })).toBeNull();
    expect(revalidateCursor(after, cursor, { area: "staged", path: "a/x.md" })).toEqual({
      kind: "file",
      area: "staged",
      path: "a/x.md"
    });
    // The same path in another zone is not the selected file's row.
    expect(revalidateCursor(after, cursor, { area: "unstaged", path: "a/x.md" })).toBeNull();
  });
});

describe("zoneFolderPaths (git-hierarchical-file-tree CR, DP1)", () => {
  const staged = [
    change("src/a.ts"),
    change("src/b.ts"),
    change("src/deep/c.ts"),
    change("root.md")
  ];

  it("submits the zone's files in that folder AND its whole subtree", () => {
    expect(zoneFolderPaths(staged, "src")).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/deep/c.ts"
    ]);
  });

  it("a nested folder's row owns only its own subtree", () => {
    expect(zoneFolderPaths(staged, "src/deep")).toEqual(["src/deep/c.ts"]);
  });

  it("never matches a sibling folder sharing the prefix", () => {
    const zone = [change("src/a.ts"), change("src-old/b.ts"), change("srcx.ts")];
    expect(zoneFolderPaths(zone, "src")).toEqual(["src/a.ts"]);
  });

  it("gives the repo-root row the WHOLE ZONE, recursively (B2)", () => {
    // Reversed by CR-2026-09-16-git-pane-sweep-and-staged-reset (B2).
    // The previous CR kept "/" to root-level files on the reasoning that
    // its row sits beside the top-level folders rather than above them.
    // The owner reported that as a bug: the button reads "Stage all
    // files…" and staging a fraction is worse than offering nothing,
    // because the count drops and the sweep looks done.
    //
    // Measured pre-fix on this same fixture: `["root.md"]` alone.
    // Order here is the ZONE LIST's, since this is the linear scan; the
    // tree-order set is subtreePathSets's, and the differential test
    // below compares them sorted for exactly that reason.
    expect(zoneFolderPaths(staged, "")).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/deep/c.ts",
      "root.md"
    ]);
    // What did NOT change, and is the boundary that keeps this safe: the
    // set is still ONE ZONE's. A file in another zone is unreachable.
    expect(zoneFolderPaths([], "")).toEqual([]);
  });

  it("scopes a subtree spanning zones to the zone list it was given", () => {
    // A folder whose files sit in both zones appears in both trees;
    // each button receives only ITS zone's list, so the same node's
    // button in the Unstaged tree submits none of the staged files.
    const unstagedZone = [change("src/b.ts"), change("src/deep/z.ts")];
    expect(zoneFolderPaths(unstagedZone, "src")).toEqual([
      "src/b.ts",
      "src/deep/z.ts"
    ]);
    expect(zoneFolderPaths(staged, "src")).not.toContain("src/deep/z.ts");
  });

  it("resolves a compressed row to the run's deepest node (DP3)", () => {
    const zone = [
      change("kb/crs/CR-x/plan.md"),
      change("kb/crs/CR-x/notes/a.md"),
      change("other.md")
    ];
    const run = buildTree(zone).folders[0];
    expect(run.label).toBe("kb/crs/CR-x");
    // The view hands the node's path — the deepest directory — to the
    // path set, and that subtree IS the run's whole subtree.
    expect(zoneFolderPaths(zone, run.path)).toEqual([
      "kb/crs/CR-x/plan.md",
      "kb/crs/CR-x/notes/a.md"
    ]);
  });

  it("emits BOTH sides of a rename, unstageArgs's discipline", () => {
    const rename: FileChange = {
      path: "src/new.ts",
      origPath: "old dir/old.ts",
      kind: "renamed",
      area: "staged"
    };
    const zone = [rename, change("src/a.ts")];
    expect(zoneFolderPaths(zone, "src")).toEqual([
      "src/new.ts",
      "old dir/old.ts",
      "src/a.ts"
    ]);
  });

  it("does NOT emit a copy's source — review round 1 finding 3", () => {
    // With status.renames=copies a staged C record's origPath names the
    // still-existing SOURCE. Submitting it would unstage the source's
    // own independent staged changes from another folder's button.
    const copy: FileChange = {
      path: "dir/copy.md",
      origPath: "src/orig.md",
      kind: "copied",
      area: "staged"
    };
    expect(zoneFolderPaths([copy], "dir")).toEqual(["dir/copy.md"]);
  });

  it("returns an empty set for a folder with no files in the zone", () => {
    expect(zoneFolderPaths(staged, "elsewhere")).toEqual([]);
  });
});

describe("stepUnifiedRow (git-history-inline-files CR)", () => {
  const shas = ["aaa", "bbb", "ccc"];

  it("walks from the uncommitted row into the commits and back", () => {
    expect(stepUnifiedRow(shas, null, "down")).toBe("aaa");
    expect(stepUnifiedRow(shas, "aaa", "down")).toBe("bbb");
    expect(stepUnifiedRow(shas, "aaa", "up")).toBeNull();
  });

  it("clamps at both ends rather than wrapping", () => {
    expect(stepUnifiedRow(shas, null, "up")).toBeNull();
    expect(stepUnifiedRow(shas, "ccc", "down")).toBe("ccc");
  });

  it("Home is the uncommitted row, End the oldest loaded commit", () => {
    expect(stepUnifiedRow(shas, "bbb", "home")).toBeNull();
    expect(stepUnifiedRow(shas, null, "end")).toBe("ccc");
  });

  it("treats a vanished sha as the uncommitted row — the DP4 fallback", () => {
    expect(stepUnifiedRow(shas, "gone", "down")).toBe("aaa");
    expect(stepUnifiedRow(shas, "gone", "up")).toBeNull();
  });

  it("clamps to the uncommitted row when no commits are loaded", () => {
    expect(stepUnifiedRow([], null, "down")).toBeNull();
    expect(stepUnifiedRow([], null, "end")).toBeNull();
    expect(stepUnifiedRow([], null, "up")).toBeNull();
  });
});

describe("sameRow", () => {
  it("matches on area and path, nulls never match", () => {
    const r = { area: "staged" as ChangeArea, path: "a" };
    expect(sameRow(r, { area: "staged", path: "a" })).toBe(true);
    expect(sameRow(r, { area: "unstaged", path: "a" })).toBe(false);
    expect(sameRow(r, { area: "staged", path: "b" })).toBe(false);
    expect(sameRow(null, r)).toBe(false);
    expect(sameRow(r, null)).toBe(false);
    expect(sameRow(null, null)).toBe(false);
  });
});

describe("vaultRelativePath (git-row-open-delete-icons CR)", () => {
  it("passes the row path through when the repo IS the vault", () => {
    expect(vaultRelativePath("/Users/x/vault", "/Users/x/vault", "a.md")).toBe(
      "a.md"
    );
    expect(
      vaultRelativePath("/Users/x/vault", "/Users/x/vault", "notes/deep/a.md")
    ).toBe("notes/deep/a.md");
  });

  it("prefixes the subdir when the repo is nested inside the vault", () => {
    expect(
      vaultRelativePath("/Users/x/vault", "/Users/x/vault/sub/repo", "a.md")
    ).toBe("sub/repo/a.md");
  });

  it("returns null when the repo lies outside the vault", () => {
    expect(
      vaultRelativePath("/Users/x/vault", "/Users/x/elsewhere", "a.md")
    ).toBeNull();
    expect(vaultRelativePath(null, "/Users/x/repo", "a.md")).toBeNull();
    expect(vaultRelativePath("/Users/x/vault", null, "a.md")).toBeNull();
  });

  it("never false-matches a sibling prefix (/vault-other vs /vault)", () => {
    expect(
      vaultRelativePath("/Users/x/vault", "/Users/x/vault-other", "a.md")
    ).toBeNull();
    expect(
      vaultRelativePath("/Users/x/vault-other", "/Users/x/vault", "a.md")
    ).toBeNull();
  });

  it("tolerates trailing separators on either root", () => {
    expect(
      vaultRelativePath("/Users/x/vault/", "/Users/x/vault", "a.md")
    ).toBe("a.md");
    expect(
      vaultRelativePath("/Users/x/vault", "/Users/x/vault/sub/", "a.md")
    ).toBe("sub/a.md");
  });

  it("passes legal-but-awkward filename characters through untouched", () => {
    expect(
      vaultRelativePath(
        "/Users/x/vault",
        "/Users/x/vault",
        "notes/a b #1 [x].md"
      )
    ).toBe("notes/a b #1 [x].md");
  });

  it("maps a `.obsidian/` path like any other — indexing is not its job", () => {
    // CR-2026-09-14-git-ops-outside-vault. The bug it fixes looked like a
    // mapping failure ("says the files are not in the vault") but is not
    // one: with repo === vault these paths map fine, and always did.
    // What changed underneath was Obsidian's FILE INDEX — disabling
    // `show-hidden-files` removed `.obsidian/**` from it, so
    // `getAbstractFileByPath` started returning null for a path this
    // function still resolves. That gap is exactly why the view now
    // treats a null TFile, not a null here, as the mechanism switch.
    // This function's contract is unchanged; pinning the case keeps a
    // future reader from "fixing" it in the wrong place.
    expect(
      vaultRelativePath(
        "/Users/x/vault",
        "/Users/x/vault",
        ".obsidian/community-plugins.json"
      )
    ).toBe(".obsidian/community-plugins.json");
    expect(
      vaultRelativePath(
        "/Users/x/vault",
        "/Users/x/vault",
        ".obsidian/plugins/divergent-git/data.json"
      )
    ).toBe(".obsidian/plugins/divergent-git/data.json");
  });
});

describe("vaultRelativePath — vault nested inside a larger repo", () => {
  // CR-2026-09-14-git-ops-outside-vault, review round 2 finding 1. This
  // branch was MISSING while its inverse (repoRelativePath) had it, so
  // every indexed note in a monorepo vault mapped to null and was
  // treated as unindexed: Open left Obsidian and Remove bypassed the
  // vault trash policy. The layout is not exotic — it is what
  // `git rev-parse --show-toplevel` resolves whenever the vault folder
  // is not itself a repo root.
  it("strips the vault's prefix from a row under it", () => {
    expect(vaultRelativePath("/repo/vault", "/repo", "vault/a.md")).toBe(
      "a.md"
    );
  });

  it("handles deep paths on both sides of the prefix", () => {
    expect(
      vaultRelativePath("/repo/apps/vault", "/repo", "apps/vault/notes/deep/a.md")
    ).toBe("notes/deep/a.md");
  });

  it("returns null for a row outside the vault's prefix", () => {
    expect(vaultRelativePath("/repo/vault", "/repo", "a.md")).toBeNull();
    expect(
      vaultRelativePath("/repo/vault", "/repo", "other/a.md")
    ).toBeNull();
    expect(
      vaultRelativePath("/repo/apps/vault", "/repo", "apps/other/a.md")
    ).toBeNull();
  });

  it("returns null for the prefix path ITSELF, not the empty string", () => {
    // Mirrors repoRelativePath's `if (vaultPath === prefix) return null`.
    // The prefix names the vault DIRECTORY, not a file inside it, so
    // there is no vault-relative path for it; "" would be a phantom row.
    expect(vaultRelativePath("/repo/vault", "/repo", "vault")).toBeNull();
    expect(
      vaultRelativePath("/repo/apps/vault", "/repo", "apps/vault")
    ).toBeNull();
  });

  it("never false-matches a sibling prefix (/repo/vault-other vs /repo/vault)", () => {
    // The trailing "/" in the comparison is what does this; without it
    // `vault-other/a.md` would map to `-other/a.md`.
    expect(
      vaultRelativePath("/repo/vault", "/repo", "vault-other/a.md")
    ).toBeNull();
    expect(
      vaultRelativePath("/repo/vault-other", "/repo", "vault/a.md")
    ).toBeNull();
  });

  it("tolerates trailing separators on either root", () => {
    expect(vaultRelativePath("/repo/vault/", "/repo", "vault/a.md")).toBe(
      "a.md"
    );
    expect(vaultRelativePath("/repo/vault", "/repo/", "vault/a.md")).toBe(
      "a.md"
    );
  });

  it("passes legal-but-awkward filename characters through untouched", () => {
    expect(
      vaultRelativePath("/repo/vault", "/repo", "vault/a b #1 [x].md")
    ).toBe("a b #1 [x].md");
  });
});

describe("vaultRelativePath ↔ repoRelativePath round-trip", () => {
  // The symmetry obligation, asserted rather than commented: the two
  // functions are inverses, and a layout handled by one and not the
  // other is a silent mis-classification. That asymmetry is exactly what
  // CR-2026-09-14-git-ops-outside-vault's review round 2 found.
  const layouts: {
    name: string;
    vault: string;
    repo: string;
    rows: string[];
  }[] = [
    {
      name: "repo === vault",
      vault: "/x/vault",
      repo: "/x/vault",
      rows: ["a.md", "notes/deep/a.md", ".obsidian/app.json"]
    },
    {
      name: "repo inside the vault",
      vault: "/x/vault",
      repo: "/x/vault/sub/repo",
      rows: ["a.md", "notes/deep/a.md"]
    },
    {
      name: "vault inside a larger repo",
      vault: "/x/repo/apps/vault",
      repo: "/x/repo",
      rows: ["apps/vault/a.md", "apps/vault/notes/deep/a.md"]
    }
  ];

  for (const layout of layouts) {
    it(`round-trips every in-vault row: ${layout.name}`, () => {
      for (const rowPath of layout.rows) {
        const vaultPath = vaultRelativePath(layout.vault, layout.repo, rowPath);
        expect(vaultPath).not.toBeNull();
        expect(
          repoRelativePath(layout.vault, layout.repo, vaultPath as string)
        ).toBe(rowPath);
      }
    });
  }

  it("degrades to null for a vault opened through a symlinked path", () => {
    // Git reports the RESOLVED worktree root; the adapter reports the
    // vault as OPENED. This is pure string comparison, so the two never
    // meet and every row maps to null. What that COSTS changed under
    // CR-2026-09-14-git-ops-outside-vault: a null no longer removes any
    // control (row actions no longer consult the vault), it only forces
    // the view's mechanism switch down its Electron `shell` branch — so
    // rows still open, by the OS rather than in a tab. The behavior
    // roadmap/git-pane.md records ("Symlinked vault-root path mapping");
    // the fix — realpath both roots — belongs in the view, and this test
    // pins the pure function's contract until then.
    expect(
      vaultRelativePath("/Users/x/vault", "/Volumes/data/vault", "a.md")
    ).toBeNull();
  });
});

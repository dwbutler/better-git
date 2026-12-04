import type { ChangeArea, FileChange } from "./status";

/**
 * One node of the hierarchical file tree
 * (CR-2026-09-09-git-hierarchical-file-tree): a directory, its files,
 * and its child directories. Generic over the row type because every
 * rail shows the same tree (the previous CR's DP5): the working-tree
 * zones carry FileChange, a commit's read-only file list carries
 * CommitFile, and the tree needs only the path.
 *
 * A node may stand for a RUN of single-child directories compressed
 * into one row (DP3, `a/b/c`). `path` is then the run's DEEPEST
 * directory — the only one holding content, and so the one a button or
 * a path set acts on — while `label` carries the whole run and `dirs`
 * lists every directory the row stands for, first to deepest. A row
 * has NO identity of its own: open/closed state lives on the
 * directories in `dirs` (folderOpenStates), because a run's shape —
 * where it starts, where it ends, how long it is — changes on any
 * ordinary live refresh, and state keyed on any feature of the shape
 * is silently lost or misapplied when it does (review rounds 1 and 2,
 * finding 1).
 */
export interface TreeNode<T extends { path: string } = FileChange> {
  /** Repo-relative directory path of the deepest segment; "" = root. */
  path: string;
  /** Every directory the row stands for, first to deepest: a single
   * `[path]` when nothing compressed, `[""]` for the root. */
  dirs: string[];
  /** Row text: one segment, or the compressed run joined by "/". */
  label: string;
  /** Child directories, sorted by label. */
  folders: TreeNode<T>[];
  /** Files directly in this directory, sorted by basename. */
  files: T[];
}

export function baseName(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx < 0 ? path : path.slice(idx + 1);
}

export function folderOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx < 0 ? "" : path.slice(0, idx);
}

/**
 * Row text. Renames read `old → new` in basenames (grouped under the NEW
 * path's folder); the tooltip carries the full old and new paths, so a
 * cross-folder rename is never ambiguous even though the label is short.
 */
export function rowLabel(change: FileChange): string {
  if (change.origPath !== undefined) {
    return `${baseName(change.origPath)} → ${baseName(change.path)}`;
  }
  return baseName(change.path);
}

export function rowTooltip(change: FileChange): string {
  if (change.origPath !== undefined) {
    return `${change.origPath} → ${change.path}`;
  }
  return change.path;
}

/** Mutable trie node used only while building; frozen into TreeNode. */
interface Trie<T extends { path: string }> {
  segment: string;
  path: string;
  children: Map<string, Trie<T>>;
  files: T[];
}

/**
 * Build the tree for one file list
 * (CR-2026-09-09-git-hierarchical-file-tree): every path segment is a
 * node, files hang off their directory node, root-level files hang off
 * the returned ROOT node itself — never off a phantom "" folder. Child
 * folders sort by label and files by basename, so painted order is a
 * property of the tree, not of git's record order. Renames sit under
 * the NEW path's folder, as the flat grouping always put them.
 *
 * Single-child runs compress (DP3 answer A): a directory whose only
 * content is one child directory merges into that child's row, and
 * the run ends at the first BRANCH — two children of any kind, files,
 * folders, or one of each. The root never joins a run, so a repository
 * whose every change sits under one top-level folder must still show
 * that folder as a top-level row rather than absorb it.
 *
 * THE TREE'S SHAPE IS UNCHANGED by
 * CR-2026-09-16-git-pane-sweep-and-staged-reset. That CR made the "/"
 * row unconditional (B1) and its path set recursive (B2), but both are
 * decisions `paintedRows` and `subtreePathSets` make ABOUT this tree, not
 * changes to it — `buildTree` still hangs root-level files off the
 * returned root node and still keeps the root out of every run. The
 * older phrasing here, that the root "has no row of its own beyond its
 * files", described `paintedRows`' old emit rule rather than this
 * function, and is no longer true of either.
 */
export function buildTree<T extends { path: string }>(
  items: T[]
): TreeNode<T> {
  const root: Trie<T> = {
    segment: "",
    path: "",
    children: new Map(),
    files: []
  };
  for (const item of items) {
    const segments = item.path.split("/");
    segments.pop();
    let node = root;
    for (const segment of segments) {
      let child = node.children.get(segment);
      if (!child) {
        child = {
          segment,
          path: node.path === "" ? segment : `${node.path}/${segment}`,
          children: new Map(),
          files: []
        };
        node.children.set(segment, child);
      }
      node = child;
    }
    node.files.push(item);
  }
  return freezeNode(root, true);
}

function freezeNode<T extends { path: string }>(
  trie: Trie<T>,
  isRoot: boolean
): TreeNode<T> {
  let label = trie.segment;
  let node = trie;
  const dirs = [trie.path];
  // Compression: follow the run while the node has exactly one child
  // directory and nothing else. The root is excluded by construction.
  while (!isRoot && node.children.size === 1 && node.files.length === 0) {
    const [only] = node.children.values();
    label = `${label}/${only.segment}`;
    node = only;
    dirs.push(node.path);
  }
  const folders = [...node.children.values()]
    .map((child) => freezeNode(child, false))
    .sort((a, b) => a.label.localeCompare(b.label));
  const files = [...node.files].sort((a, b) =>
    baseName(a.path).localeCompare(baseName(b.path))
  );
  return { path: node.path, dirs, label, folders, files };
}

/**
 * The repo-relative path of the vault's config folder (`.obsidian/`
 * unless the user renamed it — `Vault#configDir`), the one directory
 * DP2 closes by default. It is only a top-level name when the repo IS
 * the vault; with the repo root ABOVE the vault (a vault inside a
 * monorepo) it is `<vault-rel>/<configDir>`, and matching the bare name
 * against top-level rows would silently never fire — the churn this
 * CR exists to hide would paint fully expanded (review round 2 finding
 * 3). With the repo INSIDE the vault the config folder lies outside
 * the repo entirely: null, and the rule is inert, which is the same
 * degradation floor CR-2026-07-28's D3 recorded — nothing to hide,
 * nothing wrongly hidden. Same root normalization and same
 * sibling-prefix guard as vaultRelativePath.
 */
export function configDirRepoPath(
  vaultBase: string | null,
  repoRoot: string | null,
  configDir: string
): string | null {
  if (vaultBase === null || repoRoot === null) return null;
  const vault = normalizeRoot(vaultBase);
  const repo = normalizeRoot(repoRoot);
  if (repo === vault) return configDir;
  if (vault.startsWith(`${repo}/`)) {
    return `${vault.slice(repo.length + 1)}/${configDir}`;
  }
  return null;
}

/**
 * The user's explicit folder toggles for ONE tree, keyed by the
 * repo-relative DIRECTORY path whose contents the toggle governed
 * (review round 2 finding 1 — never by anything about the row).
 * Per-view, never persisted (DP2).
 */
export type FolderOverrides = Map<string, boolean>;

/**
 * Open/closed state of every folder row in a tree, derived from
 * per-DIRECTORY overrides so that compression (DP3) is purely a
 * rendering and never a state boundary (review round 2 finding 1).
 *
 * THE MODEL. Think of the tree UNCOMPRESSED — one row per directory.
 * Every present directory D has an effective state:
 *
 *   effective(D) = override(D)            if the user toggled D;
 *                = open                    if D is revealed from below;
 *                = default(D)              otherwise — open, except the
 *                                          config folder, which is closed.
 *
 * "Revealed from below" means some child directory C of D either
 * carries an explicit OPEN override, or carries no override and is
 * itself revealed. The path down to something the user opened stays
 * open, and the chain stops at any explicitly CLOSED directory, whose
 * contents are hidden regardless of what lies beneath.
 *
 * A compressed row standing for directories D1..Dk is open iff EVERY
 * Di is effectively open — exactly when the k nested rows it replaces
 * would all be open, so the files it shows are the files the
 * uncompressed tree would show.
 *
 * THE INVARIANT this guarantees, for every present directory D and
 * across any reshape (files appearing or vanishing that split a run,
 * merge runs, form or dissolve a branch above or below D, lengthen or
 * shorten a run, or move the config folder's row): the contents of D
 * are visible iff every directory on the path from the root through D
 * is effectively open — a state that depends only on the overrides on
 * those directories and on what lies beneath them, never on which rows
 * currently group them. So: a directory the user closed stays closed
 * while it exists; a directory the user opened stays open, and the
 * path to it stays revealed, while it exists and nothing above it is
 * explicitly closed; a directory the user never toggled shows its
 * default, and the config folder's default is closed even when it is
 * an intermediate directory of a run. Overrides on directories no
 * longer present are inert until they return.
 *
 * One post-order pass; returns the row-open state per node. `configDirPath`
 * is the repo-relative config folder path (configDirRepoPath), or null
 * when it lies outside the repo.
 */
export function folderOpenStates<T extends { path: string }>(
  root: TreeNode<T>,
  overrides: ReadonlyMap<string, boolean>,
  configDirPath: string | null
): Map<TreeNode<T>, boolean> {
  const states = new Map<TreeNode<T>, boolean>();
  // Whether the child's FIRST directory reveals its parent: explicitly
  // open, or untoggled and itself revealed.
  const reveals = (dir: string, revealed: boolean): boolean => {
    const override = overrides.get(dir);
    return override === undefined ? revealed : override;
  };
  const visit = (node: TreeNode<T>): boolean => {
    let revealedBelow = false;
    for (const child of node.folders) {
      if (visit(child)) revealedBelow = true;
    }
    // Walk the run deepest-first: each directory is revealed by the
    // one beneath it, and the deepest by the child nodes.
    let open = true;
    let revealed = revealedBelow;
    for (let i = node.dirs.length - 1; i >= 0; i--) {
      const dir = node.dirs[i];
      const override = overrides.get(dir);
      const effective =
        override !== undefined
          ? override
          : revealed || dir !== configDirPath;
      if (!effective) open = false;
      revealed = reveals(dir, revealed);
    }
    states.set(node, open);
    return revealed;
  };
  visit(root);
  return states;
}

/**
 * Record a toggle of the row standing for `node`, into the model
 * above. The rule it keeps: A TOGGLE CHANGES THE TOGGLED ROW AND ITS
 * CONTENTS, AND NO OTHER PAINTED ROW.
 *
 * Opening records OPEN on the row's DEEPEST directory — the one whose
 * contents the user asked to see — and clears any CLOSED override on
 * the intermediate directories of the run, since a closed one would
 * keep the row shut; explicit opens on them are kept, being the user's
 * own. Closing records CLOSED on the deepest directory only: that alone
 * hides the row's contents, and the intermediates, which have no
 * contents of their own, are left as the user last set them — so when
 * a file later appears in one of them and splits the run, that file is
 * shown, not hidden by a collapse the user never made.
 *
 * Closing also PINS OPEN any untoggled config-folder ancestor of the
 * row (a prefix of its first directory): such an ancestor is open only
 * because something beneath it was explicitly opened — possibly this
 * very row — and without the pin the close would un-reveal it and
 * collapse a row the user did not touch. Any other untoggled ancestor
 * is open by default and needs no pin.
 */
export function applyFolderToggle(
  overrides: FolderOverrides,
  node: TreeNode<{ path: string }>,
  open: boolean,
  configDirPath: string | null
): void {
  const deepest = node.dirs[node.dirs.length - 1];
  if (open) {
    for (let i = 0; i < node.dirs.length - 1; i++) {
      if (overrides.get(node.dirs[i]) === false) overrides.delete(node.dirs[i]);
    }
  } else if (configDirPath !== null && !overrides.has(configDirPath)) {
    const first = node.dirs[0];
    if (first.startsWith(`${configDirPath}/`)) overrides.set(configDirPath, true);
  }
  overrides.set(deepest, open);
}

/**
 * One painted row of a tree: a folder header or a file, with the
 * indentation depth the renderer paints it at.
 */
export type TreeRow<T extends { path: string } = FileChange> =
  | { kind: "folder"; node: TreeNode<T>; depth: number; open: boolean }
  | { kind: "file"; file: T; depth: number };

/**
 * The rows a tree paints, in painted order, with COLLAPSED subtrees
 * omitted entirely — this one traversal feeds both the renderer and the
 * DP11 keyboard walk, so a closed folder's children are neither painted
 * nor stepped into invisibly. Order: the root's own files first under a
 * "/" header (root first, as the flat grouping always was), then each
 * folder: its header, then, when open, its child folders before its
 * files, each one level deeper.
 *
 * THE "/" ROW IS PAINTED WHENEVER THE TREE HAS ANY CONTENT AT ALL —
 * files directly at the root, or folders beneath it, or both
 * (CR-2026-09-16-git-pane-sweep-and-staged-reset, B1). It used to be
 * gated on `root.files.length > 0` alone, so the row appeared only when
 * a root-level file happened to be dirty: its presence tracked an
 * irrelevant fact about WHERE the changes sat, and the zone-wide sweep
 * button it carries vanished along with it. A `/` row with no direct
 * files still paints its children and its button still submits the whole
 * zone, so it behaves like any other folder row holding only subfolders
 * — nothing new is invented, the row simply appears in a case where it
 * previously did not (DP4).
 *
 * An EMPTY tree still paints nothing: a zone with no changes has no
 * rows, and `/` is not an exception to that.
 *
 * `/` REMAINS COLLAPSIBLE, AND ITS TOGGLE STILL GOVERNS ITS OWN DIRECT
 * FILES ONLY — deliberately unchanged. Collapsing it does not hide the
 * top-level folders, because they are painted as its siblings by the
 * separate walk below (`depth: 0`, matching its own), not as its
 * children. B1 makes one new case reachable — a `/` row with no direct
 * files, whose collapse therefore hides nothing — and that is the
 * accepted cost of not re-parenting the tree. The alternative,
 * collapsing the whole zone from `/`, is a behaviour nobody asked for
 * and would hide the very rows its own sweep button previews. Anyone
 * changing this must change `navRowsOf`'s parent links and the renderer's
 * indentation together; see previewTargets for why those are coupled.
 *
 * DEPTHS ARE UNCHANGED by that CR. The root row stays at depth 0 and
 * top-level folders stay at depth 0 beside it, because depth is what the
 * renderer indents by (`--dgit-depth`, 14px a level) AND what
 * `navRowsOf` derives parent links from — re-depthing to make the root a
 * true ancestor would shift every folder's indentation right and make
 * Left on a top-level folder land on `/`, neither of which this CR asked
 * for. `previewTargets` special-cases the root instead; see there.
 */
export function paintedRows<T extends { path: string }>(
  root: TreeNode<T>,
  isOpen: (node: TreeNode<T>) => boolean
): TreeRow<T>[] {
  const rows: TreeRow<T>[] = [];
  if (root.files.length > 0 || root.folders.length > 0) {
    const open = isOpen(root);
    rows.push({ kind: "folder", node: root, depth: 0, open });
    if (open) {
      for (const file of root.files) rows.push({ kind: "file", file, depth: 1 });
    }
  }
  const visit = (node: TreeNode<T>, depth: number) => {
    const open = isOpen(node);
    rows.push({ kind: "folder", node, depth, open });
    if (!open) return;
    for (const child of node.folders) visit(child, depth + 1);
    for (const file of node.files) {
      rows.push({ kind: "file", file, depth: depth + 1 });
    }
  };
  for (const child of root.folders) visit(child, 0);
  return rows;
}

/**
 * Which painted rows each folder row's stage/unstage preview tints
 * (DP4), by row index: the folder row ITSELF plus every row painted
 * beneath it. One pass with an ancestor stack over the already-flat
 * painted rows — every row deeper than an open folder row is its
 * descendant. The folder's own row is always a target: a COLLAPSED
 * folder paints no descendants yet its click submits the whole hidden
 * subtree, and `.obsidian/` starts exactly that way, so the row must
 * stand in as the visible representative of what the click touches
 * (review round 1 finding 2). Only folder rows have entries.
 *
 * THE "/" ROW IS THE ONE EXCEPTION, and it is a special case here rather
 * than a depth change (CR-2026-09-16-git-pane-sweep-and-staged-reset,
 * B3). `/`'s button submits the WHOLE ZONE recursively
 * (subtreePathSets), but the root row is painted at depth 0 as a SIBLING
 * of the top-level folders, not their parent — so the ancestor stack
 * popped it at the first top-level folder and its preview tinted only
 * `/` and its own direct files. Measured on
 * `[a.md, docs/b.md, docs/deep/c.md]`, 2026-09-16: `get(0)` was
 * `[0, 1]` out of 6 painted rows.
 *
 * WHY THIS IS NOT OPTIONAL. Before B2 the tint was truthful by accident
 * — a non-recursive button highlighting a non-recursive set. Making the
 * button recursive without this makes the preview LIE: it would stage
 * everything while highlighting a fraction, which is strictly worse than
 * the bug B2 fixed. DP3 answered "no confirmation on stage/unstage"
 * precisely because the preview IS the confirmation, so the preview and
 * the submitted set must describe the same files or that answer is
 * unfounded.
 *
 * WHY NOT RE-DEPTH THE TREE. Painting top-level folders at depth 1 would
 * make the root a true ancestor and need no special case, but `depth` is
 * consumed twice more: the renderer indents by it (`--dgit-depth`, 14px
 * a level in `styles/git.css`), so every folder in the pane would shift
 * right; and `navRowsOf` builds keyboard parent links from it, so Left
 * on a top-level folder would start moving to `/` instead of being the
 * documented no-op. Neither is in this CR's scope, and the constraint
 * was explicit that no row's painted indentation may move. Special-casing
 * one row here changes exactly the one thing that is wrong.
 *
 * The root row is identified structurally — a folder row whose node is
 * the tree root (`dirs` is exactly `[""]`; `buildTree` never lets the
 * root join a compressed run) — not by its index, so a caller painting
 * rows in some other order cannot silently mis-target.
 */
export function previewTargets<T extends { path: string }>(
  rows: TreeRow<T>[]
): Map<number, number[]> {
  const targets = new Map<number, number[]>();
  const ancestors: { depth: number; indices: number[] }[] = [];
  let rootIndices: number[] | null = null;
  rows.forEach((row, i) => {
    while (
      ancestors.length > 0 &&
      ancestors[ancestors.length - 1].depth >= row.depth
    ) {
      ancestors.pop();
    }
    // The root, if painted, is an ancestor of EVERY later row whatever
    // its depth — so it is held outside the stack rather than on it, and
    // the stack's own pass skips it. Doing it this way (instead of
    // pushing to `rootIndices` after the stack pass) is what keeps a row
    // at depth ≥ 1 under the root from being counted twice.
    for (const ancestor of ancestors) {
      if (ancestor.indices !== rootIndices) ancestor.indices.push(i);
    }
    if (rootIndices !== null) rootIndices.push(i);
    if (row.kind === "folder") {
      const indices = [i];
      ancestors.push({ depth: row.depth, indices });
      targets.set(i, indices);
      if (rootIndices === null && isRootNode(row.node)) rootIndices = indices;
    }
  });
  return targets;
}

/** The tree root: `buildTree` gives it `dirs === [""]` and never lets it
 * join a compressed run, so this identifies it without relying on the
 * row's position. */
function isRootNode<T extends { path: string }>(node: TreeNode<T>): boolean {
  return node.dirs.length === 1 && node.dirs[0] === "";
}

/** The first file in painted order, or null for an empty tree. */
export function firstPaintedFile<T extends { path: string }>(
  root: TreeNode<T>,
  isOpen: (node: TreeNode<T>) => boolean
): T | null {
  for (const row of paintedRows(root, isOpen)) {
    if (row.kind === "file") return row.file;
  }
  return null;
}

/**
 * The pathspec a folder-row stage/unstage button submits
 * (CR-2026-09-09-git-hierarchical-file-tree, DP1 answer A): the given
 * zone's files in that folder AND every folder beneath it — the whole
 * subtree the row visually contains. The caller passes ONE zone's list,
 * so a subtree spanning several zones submits only the clicked zone's
 * files; the previous CR's DP8 zone rule survives, only its "exactly
 * that folder" scope is loosened. A compressed row passes its DEEPEST
 * directory, whose subtree IS the run's whole subtree (DP3).
 *
 * THE REPO-ROOT ROW ("") IS NOT AN EXCEPTION — not since
 * CR-2026-09-16-git-pane-sweep-and-staged-reset (B2). It used to submit
 * ROOT-LEVEL files only, on the reasoning that its row sits as a sibling
 * of the top-level folders rather than their parent, so the files
 * "visually under it" were exactly the root-level ones. That was the
 * previous CR's deliberate choice and the owner reported it as a bug:
 * `/` is labelled "Stage all files at the repository root" and staging
 * three of twenty changes is worse than offering nothing, because the
 * count drops and the sweep looks done. It now means what every other
 * folder row means — everything beneath me, within my zone.
 *
 * Sweeping the whole ZONE is still the boundary that matters and it is
 * unchanged: the caller passes one zone's list, so `/` can never reach
 * another zone's files.
 *
 * RENAMES contribute BOTH sides, the same discipline as unstageArgs:
 * naming only the new path leaves the old path's staged deletion
 * behind. A COPY's origPath must NOT ride along, though it uses the same
 * field: it names the still-existing copy SOURCE, not a half of this
 * change, and adding it would stage/unstage the source's own independent
 * changes from another folder's button (review round 1 finding 3).
 *
 * NOT CALLED BY THE VIEW, and deliberately kept: the renderer derives
 * every folder's set from `subtreePathSets` in one pass per zone, and
 * this per-folder scan is that pass's DIFFERENTIAL ORACLE — the tests
 * assert the two agree on every node of generated trees, which only
 * means something while this stays an independent second implementation.
 * So neither delete it as unused nor re-wire it into the render path
 * (that was the O(folders x files) render round 1 finding 3 removed).
 */
export function zoneFolderPaths(
  zoneFiles: FileChange[],
  folder: string
): string[] {
  const paths: string[] = [];
  for (const change of zoneFiles) {
    // The root matches EVERYTHING in the zone (B2): every repo-relative
    // path is under "". Every other folder matches its own prefix.
    const inScope =
      folder === "" || change.path.startsWith(`${folder}/`);
    if (!inScope) continue;
    pushPathspec(paths, change);
  }
  return paths;
}

/** The one place the rename/copy discipline above is encoded: a
 * change contributes its path, plus origPath for a RENAME only. */
function pushPathspec(paths: string[], change: FileChange): void {
  paths.push(change.path);
  if (change.origPath !== undefined && change.kind === "renamed") {
    paths.push(change.origPath);
  }
}

/**
 * Every folder row's DP1 path set for one zone, derived from the zone's
 * tree in ONE post-order pass and keyed by the node's deepest `path` —
 * the same sets zoneFolderPaths yields per folder, without the per-row
 * scan of the whole zone that made a render O(folders × files) (review
 * round 1 finding 3: a default-expanded 5,000-file tree was 25 million
 * path tests before painting). A node's set is its own files followed
 * by its child folders' sets, in tree order. Compressed runs need no
 * special case: the node IS the run's deepest directory.
 *
 * THE ROOT IS RECURSIVE LIKE EVERY OTHER FOLDER
 * (CR-2026-09-16-git-pane-sweep-and-staged-reset, B2). It used to be
 * excluded by an `if (node.path !== "")` guard — a condition true for
 * every node EXCEPT the root — so `/`'s button submitted root-level
 * files only while every other folder row was recursive. Measured on
 * `[a.md, docs/b.md, docs/deep/c.md]`, 2026-09-16: `get("")` was
 * `["a.md"]` while `get("docs")` was the full
 * `["docs/b.md", "docs/deep/c.md"]`. A control reading "Stage all files
 * at the repository root" that staged three of twenty changes was worse
 * than a missing one: the user saw the count drop and reasonably
 * believed the sweep worked.
 *
 * ZONE SCOPE IS UNCHANGED and is what keeps this safe: the caller passes
 * ONE zone's tree (the hierarchical-tree CR's DP1 rule), so `/`'s set is
 * that zone's every file and never another zone's.
 *
 * `previewTargets` special-cases the root to match, and the two MUST
 * agree — the preview is the only confirmation a stage/unstage gets
 * (DP3). `tests/git/groups.test.ts` asserts that agreement directly
 * rather than checking each in isolation, which would not catch them
 * drifting apart.
 *
 * `zoneFolderPaths` — the tests' independent differential oracle — moves
 * with it, so the two still agree on EVERY node including the root.
 * Letting them disagree there would have needed an exception in the very
 * assertion that makes the oracle worth keeping.
 */
export function subtreePathSets(
  root: TreeNode<FileChange>
): Map<string, string[]> {
  const sets = new Map<string, string[]>();
  const visit = (node: TreeNode<FileChange>): string[] => {
    const paths: string[] = [];
    for (const file of node.files) pushPathspec(paths, file);
    for (const child of node.folders) {
      for (const path of visit(child)) paths.push(path);
    }
    sets.set(node.path, paths);
    return paths;
  };
  visit(root);
  return sets;
}

/** Normalize an absolute path for comparison: forward slashes, no trailing slash. */
export function normalizeRoot(path: string): string {
  const forward = path.replace(/\\/g, "/");
  return forward.length > 1 ? forward.replace(/\/+$/, "") : forward;
}

/**
 * Map a repo-relative row path to a vault-relative one, or null when the
 * row lies outside the vault (CR-2026-07-28-git-row-open-delete-icons,
 * D3's degradation floor). Pure string work over the two roots; every
 * boundary check appends "/" so a sibling prefix (/vault-other vs
 * /vault) can never false-match. Row paths pass through untouched — git
 * already emits them /-separated, and characters like spaces, #, [ are
 * legal in both worlds.
 *
 * THREE LAYOUTS, because all three are reachable and none is exotic:
 *
 * - **repo === vault** — the ordinary install, and what D3 meant by
 *   "the repo is always the vault". Row paths already are vault paths.
 * - **repo INSIDE the vault** — a sub-repo checked out under the vault
 *   folder. A row is `<repo-subdir>/<row>` from the vault's root.
 * - **vault INSIDE a larger repo** — a vault living in a monorepo, which
 *   is what `git rev-parse --show-toplevel` resolves to whenever the
 *   vault folder is not itself a repo root. Rows are then repo-relative
 *   and only those under the vault's own prefix are vault files; the
 *   rest genuinely lie outside and stay null.
 *
 * THIS IS THE EXACT INVERSE OF `repoRelativePath` (review.ts), AND THE
 * TWO MUST STAY SYMMETRIC. Until CR-2026-09-14-git-ops-outside-vault
 * this function was missing the third branch while its inverse had it,
 * and the asymmetry WAS the bug: `indexedEntryAt()` uses this as the
 * indexed/unindexed mechanism switch, so in a vault nested inside a
 * larger repo every indexed note was classified unindexed — Open left
 * Obsidian for the system handler and Remove bypassed the vault trash
 * policy for files Obsidian does index. Adding a layout to either
 * function without the other re-creates that class of bug.
 */
export function vaultRelativePath(
  vaultBase: string | null,
  repoRoot: string | null,
  rowPath: string
): string | null {
  if (vaultBase === null || repoRoot === null) return null;
  const vault = normalizeRoot(vaultBase);
  const repo = normalizeRoot(repoRoot);
  if (repo === vault) return rowPath;
  if (repo.startsWith(`${vault}/`)) {
    return `${repo.slice(vault.length + 1)}/${rowPath}`;
  }
  if (vault.startsWith(`${repo}/`)) {
    // Rows are repo-relative here, so only those under the vault's own
    // prefix are in the vault. The prefix PATH ITSELF is the vault
    // directory, not a file in it, so it maps to nothing — mirroring
    // `repoRelativePath`'s `if (vaultPath === prefix) return null`.
    const prefix = vault.slice(repo.length + 1);
    if (rowPath === prefix) return null;
    if (rowPath.startsWith(`${prefix}/`)) {
      return rowPath.slice(prefix.length + 1);
    }
    return null;
  }
  return null;
}

/**
 * Clamp bounds for a draggable rail width. Per-rail, not global
 * (CR-2026-08-25-git-history-inline-files, DP7): the commit list and the
 * detail rail persist independently and carry their own ranges.
 */
export interface WidthBounds {
  min: number;
  max: number;
  default: number;
}

/**
 * The commit-list rail — the direct descendant of the old sidebar, so it
 * keeps the `dgit-sidebar-width:<vault>` key AND these exact values:
 * changing either would reset every user's dragged width.
 */
export const SIDEBAR_WIDTH_BOUNDS: WidthBounds = {
  min: 180,
  max: 600,
  default: 260
};

/** The detail rail (new in this CR); a fresh key, its own range. */
export const DETAIL_WIDTH_BOUNDS: WidthBounds = {
  min: 200,
  max: 700,
  default: 300
};

export function clampWidth(width: number, bounds: WidthBounds): number {
  if (!Number.isFinite(width)) return bounds.default;
  return Math.min(bounds.max, Math.max(bounds.min, width));
}

/**
 * Parse a persisted width. Absent key and empty string must yield the
 * DEFAULT, not the minimum: `Number(null)` is 0, which clamps to the
 * min-width floor — so every fresh install would open at the narrowest
 * legal width, the exact unreadability this feature exists to fix
 * (review R5 finding 19).
 */
export function parseWidth(raw: string | null, bounds: WidthBounds): number {
  if (raw === null || raw.trim() === "") return bounds.default;
  return clampWidth(Number(raw), bounds);
}

/**
 * Parse the persisted commit-list collapse state
 * (CR-2026-08-25-git-history-inline-files, DP9). An absent key is
 * COLLAPSED — DP6's "collapsed by default" is the value a fresh install
 * parses to — and only the exact stored "1" opens the list, so garbage
 * degrades to the default rather than to a surprise-open rail.
 */
export function parseListOpen(raw: string | null): boolean {
  return raw === "1";
}

/** A file's identity for selection/navigation (area + path). */
export interface RowRef {
  area: ChangeArea;
  path: string;
}

export function sameRow(a: RowRef | null, b: RowRef | null): boolean {
  return a !== null && b !== null && a.area === b.area && a.path === b.path;
}

/**
 * The keyboard cursor's identity in the uncommitted detail rail
 * (CR-2026-09-09-git-hierarchical-file-tree, DP5): a file row, keyed
 * like the diff selection (area + path) so that a cursor on a file IS
 * that file's selection; or a folder row, keyed by its tree and its
 * deepest directory. Ephemeral — it names the row the user is on RIGHT
 * NOW and is re-validated against the painted rows every render — so,
 * unlike folder open/closed state, keying it by the row's current
 * deepest path is fine: a reshape that removes the row simply drops the
 * cursor, and the next arrow press starts from an end.
 */
export type NavCursor =
  | { kind: "file"; area: ChangeArea; path: string }
  | { kind: "folder"; zone: NavZone; path: string };

/**
 * The three working-tree zones the keyboard walk crosses, in painted
 * order. A closed union rather than `string` so a zone added or renamed
 * at the navRowsOf call site is a compile error, not a silently
 * mis-keyed override map (review round 4 finding 4).
 */
export type NavZone = "staged" | "unstaged" | "conflicted";

/**
 * One painted row of the uncommitted rail as the keyboard walks it
 * (DP5): folders AND files, in painted order, with the index of the
 * row's parent folder row (-1 at the top level) so Left/Right can step
 * out to the parent and in to the first child.
 */
export type NavRow =
  | {
      kind: "file";
      zone: NavZone;
      area: ChangeArea;
      path: string;
      depth: number;
      parent: number;
    }
  | {
      kind: "folder";
      zone: NavZone;
      path: string;
      node: TreeNode<FileChange>;
      depth: number;
      open: boolean;
      parent: number;
    };

/**
 * The rows the keyboard walks, in the exact visual order the
 * uncommitted detail rail paints — staged, then unstaged, then
 * conflicted, each a tree, folder rows included (DP5) and collapsed
 * subtrees absent because they painted nothing. Built from the SAME
 * painted rows renderZone consumes (paintedRows, one call per zone, made
 * by renderStatusDetail) rather than from a second traversal that could
 * drift. Parent links come from the depth stack: a row's parent is the
 * nearest earlier folder row of its zone at a smaller depth — for a
 * root-level file that is the "/" row; a top-level folder has none, and
 * the "/" row is its sibling, not its parent.
 */
export function navRowsOf(
  zones: { zone: NavZone; rows: TreeRow<FileChange>[] }[]
): NavRow[] {
  const out: NavRow[] = [];
  for (const { zone, rows } of zones) {
    const stack: { depth: number; index: number }[] = [];
    for (const row of rows) {
      while (stack.length > 0 && stack[stack.length - 1].depth >= row.depth) {
        stack.pop();
      }
      const parent = stack.length > 0 ? stack[stack.length - 1].index : -1;
      if (row.kind === "file") {
        out.push({
          kind: "file",
          zone,
          area: row.file.area,
          path: row.file.path,
          depth: row.depth,
          parent
        });
      } else {
        out.push({
          kind: "folder",
          zone,
          path: row.node.path,
          node: row.node,
          depth: row.depth,
          open: row.open,
          parent
        });
        stack.push({ depth: row.depth, index: out.length - 1 });
      }
    }
  }
  return out;
}

export function cursorOf(row: NavRow): NavCursor {
  return row.kind === "file"
    ? { kind: "file", area: row.area, path: row.path }
    : { kind: "folder", zone: row.zone, path: row.path };
}

export function sameCursor(
  a: NavCursor | null,
  b: NavCursor | null
): boolean {
  if (a === null || b === null || a.kind !== b.kind) return false;
  if (a.kind === "file" && b.kind === "file") {
    return a.area === b.area && a.path === b.path;
  }
  if (a.kind === "folder" && b.kind === "folder") {
    return a.zone === b.zone && a.path === b.path;
  }
  return false;
}

export function navIndex(rows: NavRow[], cursor: NavCursor | null): number {
  if (cursor === null) return -1;
  return rows.findIndex((r) => sameCursor(cursorOf(r), cursor));
}

export type NavMove = "up" | "down" | "home" | "end" | "left" | "right";

/** What a key does: move the cursor, or fold the folder it sits on. */
export type NavStep =
  | { kind: "move"; row: NavRow }
  | { kind: "collapse"; row: NavRow & { kind: "folder" } }
  | { kind: "expand"; row: NavRow & { kind: "folder" } };

/**
 * The conventional file-tree keyboard walk (DP5) over the painted rows:
 *
 * - Up/Down step one painted row, folders and files alike, CLAMPING at
 *   the ends rather than wrapping; Home/End go to the first/last row.
 *   With no cursor yet, Down/Home land on the first row and Up/End on
 *   the last — the pre-DP5 first-press behavior — while Left/Right are
 *   no-ops: they are motions RELATIVE to a row, and with none there is
 *   nothing to step out of or into; landing them on a row would select
 *   a file, and load its diff, from a keypress that asked for neither
 *   (review round 4 finding 3).
 * - Left on an EXPANDED folder collapses it; on a collapsed folder or a
 *   file it moves to the parent folder row, and is a no-op at the top
 *   level — the "/" row is a sibling of the top-level folders, so Left
 *   on a top-level folder never lands on it.
 * - Right on a COLLAPSED folder expands it; on an expanded folder it
 *   moves to the first child, which is the next painted row WHEN that
 *   row is actually its child; on a file it is a no-op.
 *
 *   That qualifier is not defensive padding
 *   (CR-2026-09-16-git-pane-sweep-and-staged-reset, B1). Until B1 an
 *   open folder always painted at least one child, because the only node
 *   that could be childless — the root — was painted only when it had
 *   direct files. `/` is now painted whenever the zone has ANY content,
 *   so an open `/` in a zone whose changes all sit in subfolders paints
 *   no child of its own: its next row is a top-level FOLDER, which
 *   `paintedRows` deliberately keeps as its sibling at the same depth.
 *   Stepping onto it would move the cursor on a Right that had nothing
 *   to step into. The generated DP5 property test caught this the moment
 *   B1 landed.
 *
 * Returns null when nothing changes, so the caller can skip a render. A
 * cursor no longer in the rows counts as no cursor.
 */
export function stepNav(
  rows: NavRow[],
  cursor: NavCursor | null,
  move: NavMove
): NavStep | null {
  if (rows.length === 0) return null;
  const idx = navIndex(rows, cursor);
  const first = rows[0];
  const last = rows[rows.length - 1];
  if (idx < 0) {
    if (move === "left" || move === "right") return null;
    return {
      kind: "move",
      row: move === "down" || move === "home" ? first : last
    };
  }
  const current = rows[idx];
  const moveTo = (to: number): NavStep | null =>
    to === idx ? null : { kind: "move", row: rows[to] };
  switch (move) {
    case "down":
      return moveTo(Math.min(rows.length - 1, idx + 1));
    case "up":
      return moveTo(Math.max(0, idx - 1));
    case "home":
      return moveTo(0);
    case "end":
      return moveTo(rows.length - 1);
    case "left":
      if (current.kind === "folder" && current.open) {
        return { kind: "collapse", row: current };
      }
      return current.parent < 0 ? null : moveTo(current.parent);
    case "right": {
      if (current.kind !== "folder") return null;
      if (!current.open) return { kind: "expand", row: current };
      const next = rows[idx + 1];
      // An open `/` with no direct files paints a SIBLING next, not a
      // child (B1) — `parent` is the one fact that distinguishes them.
      return next !== undefined && next.parent === idx ? moveTo(idx + 1) : null;
    }
  }
}

/**
 * The cursor a render keeps (DP5): the current one if this render paints
 * its row; else the selected file's row if THAT is painted (its file
 * left, its folder got collapsed from above, a run reshaped); else none,
 * so the next arrow press starts from an end. Never returns a cursor
 * that is not in `rows`.
 */
export function revalidateCursor(
  rows: NavRow[],
  cursor: NavCursor | null,
  selected: RowRef | null
): NavCursor | null {
  if (cursor !== null && navIndex(rows, cursor) >= 0) return cursor;
  if (
    selected !== null &&
    rows.some(
      (r) =>
        r.kind === "file" && r.area === selected.area && r.path === selected.path
    )
  ) {
    return { kind: "file", area: selected.area, path: selected.path };
  }
  return null;
}

/**
 * A keydown in the detail rail, reduced to what the pure controller
 * needs: the key, whether Shift or any other modifier is held, and WHERE
 * the key landed — the rail itself, a control inside it (a chevron or
 * stage button, which owns its own Enter/Space), or the commit bar
 * (whose keys are typing, never navigation).
 */
export interface DetailKey {
  key: string;
  shift: boolean;
  /** Meta, Ctrl or Alt — chords the OS/Obsidian own (review R7). */
  modifier: boolean;
  target: "rail" | "control" | "commit-bar";
}

/**
 * What the view does with a detail-rail key. "ignore" lets the event
 * bubble untouched; every other kind consumes it. "select" is a FILE
 * row — the one kind that may load a diff; "cursor" is a folder row —
 * the cursor moves and nothing else; "toggle" folds a folder; "menu"
 * opens the selected file's context menu (D6).
 */
export type DetailKeyAction =
  | { kind: "ignore" }
  | { kind: "consume" }
  | { kind: "menu" }
  | { kind: "select"; row: NavRow & { kind: "file" } }
  | { kind: "cursor"; row: NavRow & { kind: "folder" } }
  | { kind: "toggle"; row: NavRow & { kind: "folder" } };

const NAV_KEYS: Record<string, NavMove> = {
  ArrowDown: "down",
  ArrowUp: "up",
  ArrowLeft: "left",
  ArrowRight: "right",
  Home: "home",
  End: "end"
};

/**
 * The detail rail's keyboard controller (DP11 of the previous CR, DP5 of
 * this one), pure so its routing is testable apart from the DOM (review
 * round 4): the view turns a KeyboardEvent into a DetailKey and applies
 * the action. In order:
 *
 * 1. No rows (a commit's detail, a clean tree): nothing is ours.
 * 2. Commit-bar keys are typing — Up/Down/Home/End are caret movement,
 *    Enter is a newline, and the bar keeps its own Menu-key behavior.
 * 3. Menu key / Shift+F10 → the SELECTED FILE's menu (a folder has no
 *    menu, and the file the diff shows is the one a menu must act on).
 *    Before the modifier guard, since Shift+F10 carries Shift.
 * 4. Any modifier chord is left to the OS/Obsidian (review R7).
 * 5. Enter/Space ACTIVATE the cursor's row when the RAIL itself has
 *    focus: a folder toggles, a file re-selects (the diff it already
 *    shows — activation on a file is idempotent, but the key must be
 *    consumed or Space page-scrolls the rail, review round 4 finding
 *    2). On an inner control the control's own Enter/Space already
 *    fire its click, so the rail stays out of it; with no cursor there
 *    is no row to activate and the key is not ours.
 * 6. Arrows/Home/End go through stepNav: a move onto a file selects it,
 *    onto a folder places the cursor, a fold toggles; a null step (a
 *    clamped end, Left at the top level, Right on a file, Left/Right
 *    with no cursor) is consumed so the pane does not scroll instead.
 */
export function detailKeyAction(
  rows: NavRow[],
  cursor: NavCursor | null,
  key: DetailKey
): DetailKeyAction {
  if (rows.length === 0) return { kind: "ignore" };
  if (key.target === "commit-bar") return { kind: "ignore" };
  if (key.key === "ContextMenu" || (key.shift && key.key === "F10")) {
    return { kind: "menu" };
  }
  if (key.modifier || key.shift) return { kind: "ignore" };
  if (key.key === "Enter" || key.key === " ") {
    if (key.target !== "rail") return { kind: "ignore" };
    const idx = navIndex(rows, cursor);
    if (idx < 0) return { kind: "ignore" };
    const row = rows[idx];
    return row.kind === "folder"
      ? { kind: "toggle", row }
      : { kind: "select", row };
  }
  const move = NAV_KEYS[key.key];
  if (move === undefined) return { kind: "ignore" };
  const step = stepNav(rows, cursor, move);
  if (step === null) return { kind: "consume" };
  if (step.kind === "move") {
    return step.row.kind === "file"
      ? { kind: "select", row: step.row }
      : { kind: "cursor", row: step.row };
  }
  return { kind: "toggle", row: step.row };
}

export type UnifiedMove = "up" | "down" | "home" | "end";

/**
 * Keyboard nav over the unified list
 * (CR-2026-08-25-git-history-inline-files): row 0 is the pinned
 * "Uncommitted file changes" row (selection `null`), rows 1..n the
 * commit shas, newest first. Movement CLAMPS at the ends rather than
 * wrapping, as the file lists always have. Row 0 always exists (DP4), so
 * this never returns "nothing selected" — and a selected sha no longer
 * in the list counts as row 0, the same uncommitted fallback DP4
 * prescribes for a vanished commit.
 */
export function stepUnifiedRow(
  shas: string[],
  current: string | null,
  move: UnifiedMove
): string | null {
  // Index into the unified sequence: 0 = uncommitted, i+1 = shas[i].
  // A missing sha's indexOf(-1) lands on 0 — the DP4 fallback.
  const idx = current === null ? 0 : Math.max(0, shas.indexOf(current) + 1);
  let next: number;
  switch (move) {
    case "down":
      next = Math.min(shas.length, idx + 1);
      break;
    case "up":
      next = Math.max(0, idx - 1);
      break;
    case "home":
      next = 0;
      break;
    case "end":
      next = shas.length;
      break;
  }
  return next === 0 ? null : shas[next - 1];
}

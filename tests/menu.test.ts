import { describe, expect, it } from "vitest";
import {
  chunkPathspecs,
  collidesWithProbe,
  combineVerdicts,
  commitRowOpenable,
  confirmCopy,
  occupancyVerdict,
  parseWorktreeProbe,
  probePathspecs,
  probeVerdict,
  probeVerdictFromSet,
  refusalNotice,
  resetCollides,
  respellFromEntries,
  restoreTouchedPaths,
  rowMenuItems,
  rowOpenable
} from "../src/menu";
import type { CommitFile } from "../src/log";
import type {
  ChangeArea,
  ChangeKind,
  FileChange,
  GitStatus
} from "../src/status";

function change(
  kind: ChangeKind,
  area: ChangeArea,
  origPath?: string
): FileChange {
  return {
    path: "notes/a.md",
    ...(origPath !== undefined ? { origPath } : {}),
    kind,
    area
  };
}

const actions = (c: FileChange) => rowMenuItems(c).map((i) => i.action);

describe("rowMenuItems", () => {
  it("offers the full set on staged, modified, and untracked rows", () => {
    expect(actions(change("added", "staged"))).toEqual([
      "open",
      "reset",
      "remove"
    ]);
    expect(actions(change("modified", "unstaged"))).toEqual([
      "open",
      "reset",
      "remove"
    ]);
    expect(actions(change("untracked", "untracked"))).toEqual([
      "open",
      "reset",
      "remove"
    ]);
  });

  it("offers the full set on a staged rename", () => {
    expect(actions(change("renamed", "staged", "old/b.md"))).toEqual([
      "open",
      "reset",
      "remove"
    ]);
  });

  it("offers only reset on an unstaged deletion (restores the file)", () => {
    expect(actions(change("deleted", "unstaged"))).toEqual(["reset"]);
  });

  it("offers RESET on a staged deletion, which restores the file", () => {
    // This cell used to be `[]`: `checkout --` matches no pathspec once
    // the index has dropped the file, and restoring requires touching
    // the index, which reset never otherwise does. The reasoning was
    // right about the mechanism and wrong about the menu — the working
    // path was Unstage → Reset and nothing in the UI said so. The view
    // runs `restoreStagedDeletionArgs` for this one cell instead.
    expect(actions(change("deleted", "staged"))).toEqual(["reset"]);
  });

  it("gives the staged deletion the SAME label as every other reset", () => {
    // Reset's user-facing meaning is unchanged — it has always meant
    // "restore this file to its committed state", and on BOTH deleted
    // rows that has always meant undelete. A different label here would
    // invent a vocabulary split that does not exist.
    const staged = rowMenuItems(change("deleted", "staged"))[0];
    const unstaged = rowMenuItems(change("deleted", "unstaged"))[0];
    expect(staged).toEqual(unstaged);
    expect(staged.title).toBe("Reset changes");
    expect(staged.icon).toBe("rotate-ccw");
  });

  it("offers the staged-deletion reset regardless of vault membership", () => {
    // The vault-independence rule applied to this cell: availability is
    // a function of kind and area alone, so an `.obsidian/**` staged
    // deletion gets the same item an indexed note's does.
    const hidden: FileChange = {
      path: ".obsidian/plugins/x/data.json",
      kind: "deleted",
      area: "staged"
    };
    expect(actions(hidden)).toEqual(["reset"]);
  });

  it("offers only open on a conflicted row", () => {
    expect(actions(change("conflicted", "conflicted"))).toEqual(["open"]);
  });

  it("does NOT consult vault membership — a row git reports is actionable", () => {
    // This replaced an earlier degradation floor. The old rule dropped
    // open/remove (and untracked reset) whenever the path did not map
    // into the vault, which silently disarmed the pane for
    // `.obsidian/**` once `show-hidden-files` was off. There is no
    // longer a parameter that could re-introduce it: the function takes
    // the change and nothing else, so "unindexed" cannot be expressed at
    // this seam at all. The view picks the mechanism instead.
    expect(rowMenuItems.length).toBe(1);
    // The paths that used to lose items keep them. `.obsidian/**` is the
    // acceptance case; an untracked row is the one whose reset IS a
    // trash and therefore used to drop with the rest.
    const hidden: FileChange = {
      path: ".obsidian/community-plugins.json",
      kind: "modified",
      area: "unstaged"
    };
    expect(actions(hidden)).toEqual(["open", "reset", "remove"]);
    const hiddenNew: FileChange = {
      path: ".obsidian/plugins/x/data.json",
      kind: "untracked",
      area: "untracked"
    };
    expect(actions(hiddenNew)).toEqual(["open", "reset", "remove"]);
    const hiddenConflict: FileChange = {
      path: ".obsidian/workspace.json",
      kind: "conflicted",
      area: "conflicted"
    };
    expect(actions(hiddenConflict)).toEqual(["open"]);
  });

  it("keeps the per-kind table across every kind and area", () => {
    // The table was never about the vault, so removing that gate must
    // leave it byte-for-byte. Exhaustive rather than sampled: this is
    // the regression this test exists to catch.
    //
    // The staged-deletion reset changed EXACTLY ONE CELL of it:
    // `["deleted", "staged"]` went from `[]` to `["reset"]`. Every other
    // row below is byte-for-byte what it was before. If a future diff
    // touches another cell here, that is a behavior change to justify,
    // not a test to update.
    const table: [ChangeKind, ChangeArea, string[]][] = [
      ["modified", "staged", ["open", "reset", "remove"]],
      ["modified", "unstaged", ["open", "reset", "remove"]],
      ["added", "staged", ["open", "reset", "remove"]],
      ["renamed", "staged", ["open", "reset", "remove"]],
      ["untracked", "untracked", ["open", "reset", "remove"]],
      ["deleted", "unstaged", ["reset"]],
      ["deleted", "staged", ["reset"]],
      ["conflicted", "conflicted", ["open"]]
    ];
    for (const [kind, area, expected] of table) {
      expect(actions(change(kind, area))).toEqual(expected);
    }
  });

  it("carries stable titles and icons for the view to render", () => {
    const items = rowMenuItems(change("modified", "unstaged"));
    expect(items.map((i) => [i.title, i.icon])).toEqual([
      ["Open note", "file-text"],
      ["Reset changes", "rotate-ccw"],
      ["Remove file", "trash-2"]
    ]);
  });
});

describe("rowOpenable", () => {
  it("offers the inline button on every row the menu offers Open for", () => {
    expect(rowOpenable(change("modified", "unstaged"))).toBe(true);
    expect(rowOpenable(change("added", "staged"))).toBe(true);
    expect(rowOpenable(change("untracked", "untracked"))).toBe(true);
    expect(rowOpenable(change("renamed", "staged", "old/b.md"))).toBe(true);
    expect(rowOpenable(change("conflicted", "conflicted"))).toBe(true);
  });

  it("offers nothing to open on a deletion, staged or not", () => {
    expect(rowOpenable(change("deleted", "unstaged"))).toBe(false);
    expect(rowOpenable(change("deleted", "staged"))).toBe(false);
  });

  it("does NOT consult vault membership — a row outside the index is openable", () => {
    // This reverses an earlier "no vault target, no icon" rule: a row
    // `git status` reports is actionable, and the view picks the
    // MECHANISM (Obsidian tab when indexed, Electron `shell` when not).
    // So there is no parameter through which "unindexed" could be said
    // here at all — the same shape rowMenuItems has — and a
    // `.obsidian/**` row, the case the old gate silently disarmed,
    // carries the icon like any other.
    expect(rowOpenable.length).toBe(1);
    const inVault: FileChange = {
      path: "notes/a.md",
      kind: "modified",
      area: "unstaged"
    };
    const hidden: FileChange = {
      path: ".obsidian/community-plugins.json",
      kind: "modified",
      area: "unstaged"
    };
    const hiddenNew: FileChange = {
      path: ".obsidian/plugins/x/data.json",
      kind: "untracked",
      area: "untracked"
    };
    const hiddenConflict: FileChange = {
      path: ".obsidian/workspace.json",
      kind: "conflicted",
      area: "conflicted"
    };
    expect(rowOpenable(inVault)).toBe(true);
    expect(rowOpenable(hidden)).toBe(true);
    expect(rowOpenable(hiddenNew)).toBe(true);
    expect(rowOpenable(hiddenConflict)).toBe(true);
    // The kind rule still binds regardless of where the path lies: a
    // deleted `.obsidian/**` row has nothing to open either.
    expect(
      rowOpenable({ path: ".obsidian/gone.json", kind: "deleted", area: "unstaged" })
    ).toBe(false);
  });

  it("agrees with rowMenuItems on every kind and area", () => {
    // The icon and the menu item must never disagree about a row; this
    // is the drift guard that starts paying the moment anyone
    // reimplements rowOpenable beside the table instead of through it.
    const kinds: ChangeKind[] = [
      "modified",
      "added",
      "deleted",
      "renamed",
      "copied",
      "typechange",
      "untracked",
      "conflicted"
    ];
    const areas: ChangeArea[] = ["staged", "unstaged", "untracked", "conflicted"];
    for (const kind of kinds) {
      for (const area of areas) {
        for (const path of ["notes/a.md", ".obsidian/workspace.json"]) {
          const c: FileChange = {
            ...change(kind, area, kind === "renamed" ? "old/b.md" : undefined),
            path
          };
          expect(rowOpenable(c), `${kind}/${area} ${path}`).toBe(
            rowMenuItems(c).some((i) => i.action === "open")
          );
        }
      }
    }
  });
});

describe("commitRowOpenable", () => {
  const KINDS: CommitFile["kind"][] = [
    "added",
    "modified",
    "deleted",
    "renamed",
    "copied",
    "typechange"
  ];
  const commitFile = (kind: CommitFile["kind"]): CommitFile => ({
    path: "notes/a.md",
    ...(kind === "renamed" || kind === "copied" ? { origPath: "old/b.md" } : {}),
    kind
  });

  it("offers the button whenever a file EXISTS on disk at the path, whatever the row's kind", () => {
    // Existence, not vault membership: the view answers this with the
    // filesystem, so a file Obsidian never indexed — `.obsidian/**` with
    // hidden files off, or a repo wider than the vault — still gets its
    // icon and opens through the OS.
    for (const kind of KINDS) {
      expect(commitRowOpenable(commitFile(kind), true), kind).toBe(true);
    }
    expect(
      commitRowOpenable(
        { path: ".obsidian/community-plugins.json", kind: "modified" },
        true
      )
    ).toBe(true);
  });

  it("offers nothing when nothing exists there, whatever the row's kind", () => {
    // No icon rather than a dead one: a file the commit ADDED may since
    // have been removed, and the row's kind cannot know that. "Gone" is
    // the one real absence left once vault-indexing was taken out.
    for (const kind of KINDS) {
      expect(commitRowOpenable(commitFile(kind), false), kind).toBe(false);
    }
  });

  it("does not read the kind — unlike rowOpenable, which must", () => {
    // The row describes the file as it was IN THE COMMIT: a deletion
    // there says nothing about now (the file may be back), so the file
    // on disk wins. A working-tree deletion is the present tense, and
    // the menu rule rightly says there is nothing to open.
    expect(commitRowOpenable(commitFile("deleted"), true)).toBe(true);
    expect(rowOpenable(change("deleted", "unstaged"))).toBe(false);
  });
});

describe("confirmCopy", () => {
  it("names the file in every body", () => {
    for (const action of ["remove", "reset"] as const) {
      for (const c of [
        change("modified", "unstaged"),
        change("untracked", "untracked")
      ]) {
        for (const indexed of [true, false]) {
          expect(confirmCopy(action, c, indexed).body).toContain("notes/a.md");
        }
      }
    }
  });

  it("remove copy distinguishes tracked (git has a copy) from untracked", () => {
    const tracked = confirmCopy("remove", change("modified", "unstaged"), true);
    const untracked = confirmCopy(
      "remove",
      change("untracked", "untracked"),
      true
    );
    expect(tracked.title).toBe("Move to trash?");
    expect(tracked.body).toContain("committed version");
    expect(untracked.body).toContain("only copy");
    expect(untracked.cta).toBe("Move to trash");
  });

  it("reset copy on a tracked row states the irreversibility", () => {
    const copy = confirmCopy("reset", change("modified", "unstaged"), true);
    expect(copy.title).toBe("Discard changes?");
    expect(copy.body).toContain("cannot be recovered");
    expect(copy.cta).toBe("Discard changes");
  });

  it("reset copy on an untracked row says it DELETES, via the trash", () => {
    // The one convergence of remove and reset: no committed state to
    // restore, so the modal must not reuse the restore wording.
    const copy = confirmCopy("reset", change("untracked", "untracked"), true);
    expect(copy.title).toBe("Reset — this deletes the file");
    expect(copy.body).toContain("vault trash");
    expect(copy.body).not.toContain("restored");
    expect(copy.cta).toBe("Move to trash");
  });

  it("names the SYSTEM trash on a row Obsidian does not index", () => {
    // The unindexed path trashes through Electron `shell.trashItem`, so
    // the old unconditional "your vault trash" was simply false there —
    // and the modal is the one place the user is told where to look to
    // undo it.
    for (const c of [
      change("modified", "unstaged"),
      change("untracked", "untracked")
    ]) {
      const copy = confirmCopy("remove", c, false);
      expect(copy.body).toContain("the system trash");
      expect(copy.body).not.toContain("vault trash");
      // Only the destination moves; the tracked/untracked distinction
      // is orthogonal and must survive.
      expect(copy.title).toBe("Move to trash?");
      expect(copy.cta).toBe("Move to trash");
    }
    expect(confirmCopy("remove", change("modified", "unstaged"), false).body)
      .toContain("committed version");
    expect(
      confirmCopy("remove", change("untracked", "untracked"), false).body
    ).toContain("only copy");
  });

  it("untracked RESET on an unindexed row also names the system trash", () => {
    // Untracked reset IS a removal, and it takes the same Electron
    // branch, so its copy has to move with it.
    const copy = confirmCopy("reset", change("untracked", "untracked"), false);
    expect(copy.title).toBe("Reset — this deletes the file");
    expect(copy.body).toContain("the system trash");
    expect(copy.body).not.toContain("vault trash");
    expect(copy.cta).toBe("Move to trash");
  });

  it("staged-deletion RESET copy says the file is RESTORED, not destroyed", () => {
    // This reset restores; it destroys nothing. The default reset copy
    // would be false for it twice over — nothing is "discarded", and
    // "uncommitted edits cannot be recovered" is exactly backwards when
    // the committed version is precisely what comes back.
    const copy = confirmCopy("reset", change("deleted", "staged"), true);
    expect(copy.body).toContain("notes/a.md");
    expect(copy.body).toContain("brings the file back");
    expect(copy.body).not.toContain("cannot be recovered");
    expect(copy.body).not.toContain("will be discarded");
    expect(copy.body).not.toContain("trash");
    // It says something positive outright, rather than merely omitting
    // the destructive claim — the modal is the only place the user is
    // told what this reset does before it runs. What it says is the
    // CHECK, not a result: "checks that path first, and stops if it
    // finds anything there".
    expect(copy.body).toContain("checks that path first");
    expect(copy.body).toContain("stops if it finds anything there");
    // AND NOT ANY PROMISE OF AN OUTCOME. Two absolutes were tried and
    // the accepted TOCTOU residual falsified both: "Nothing is
    // discarded." and "...this is cancelled rather than written over",
    // the second of which promised the refusal always fires when inside
    // the window nothing refuses at all. Both are pinned out here so
    // neither can return, and so can the giveaway verbs of a third: this
    // sentence must describe what the code does, never guarantee what
    // will be true after it.
    expect(copy.body).not.toContain("Nothing is discarded");
    expect(copy.body).not.toContain("nothing here to discard");
    expect(copy.body).not.toContain("cancelled rather than written over");
    expect(copy.body).not.toContain("never");
    expect(copy.body).not.toContain("always");
    expect(copy.body).not.toContain("guarantee");
    // Distinct from BOTH neighbours it could be confused with: the
    // remove copy and the ordinary modified-row reset copy.
    const modifiedReset = confirmCopy(
      "reset",
      change("modified", "unstaged"),
      true
    );
    const remove = confirmCopy("remove", change("modified", "unstaged"), true);
    expect(copy).not.toEqual(modifiedReset);
    expect(copy).not.toEqual(remove);
    expect(copy.title).not.toBe(modifiedReset.title);
    expect(copy.cta).not.toBe(modifiedReset.cta);
    expect(copy.cta).not.toBe(remove.cta);
  });

  it("staged-deletion RESET copy is indexing-independent", () => {
    // No trash is involved and the row has no file of its own on disk,
    // so the `indexed` flag — which exists only to name a trash can —
    // must not reach this wording. This is what lets view.ts pass `false`
    // unconditionally without ever calling indexedEntryFor for this row.
    const a = confirmCopy("reset", change("deleted", "staged"), true);
    const b = confirmCopy("reset", change("deleted", "staged"), false);
    expect(b).toEqual(a);
  });

  it("an UNSTAGED deletion keeps the ordinary tracked-reset copy", () => {
    // Root-only change: only the staged cell gained a case. The unstaged
    // deletion already restored through `checkout --` and its modal is
    // untouched.
    expect(confirmCopy("reset", change("deleted", "unstaged"), true)).toEqual(
      confirmCopy("reset", change("modified", "unstaged"), true)
    );
  });

  it("tracked RESET copy is indexing-independent (no trash is involved)", () => {
    // `checkout --` restores from the index; nothing moves to any trash,
    // so the wording must not gain a destination it does not have.
    const a = confirmCopy("reset", change("modified", "unstaged"), true);
    const b = confirmCopy("reset", change("modified", "unstaged"), false);
    expect(b).toEqual(a);
    expect(b.body).not.toContain("trash");
  });
});

/**
 * The staged-deletion RECREATION collision.
 *
 * `git rm a.txt` followed by writing a new `a.txt` is an ordinary
 * sequence, and git reports it as TWO rows for one path — a staged
 * deletion AND an untracked file. `git restore --source=HEAD --staged
 * --worktree -- a.txt` then overwrites the new file with HEAD's content,
 * which was never committed and goes to no trash: unrecoverable. So the
 * menu withholds the item entirely rather than offering a Reset that
 * destroys.
 *
 * These cases assert the PURE decision. The view-level proof that no git
 * command runs for a collided row lives in tests/row-actions.test.ts,
 * and the real-git proof that the overwrite is real — and that refusing
 * is what saves the file — lives in tests/runner.test.ts.
 */
function status(over: Partial<GitStatus> = {}): GitStatus {
  return {
    branch: "main",
    upstream: null,
    ab: null,
    staged: [],
    unstaged: [],
    untracked: [],
    conflicted: [],
    ...over
  };
}

const deletedStaged = change("deleted", "staged");
const untrackedSamePath: FileChange = {
  path: "notes/a.md",
  kind: "untracked",
  area: "untracked"
};

describe("resetCollides", () => {
  it("is TRUE when an untracked row shares the staged deletion's path", () => {
    expect(
      resetCollides(
        deletedStaged,
        status({ staged: [deletedStaged], untracked: [untrackedSamePath] })
      )
    ).toBe(true);
  });

  it("is FALSE for a plain staged deletion with no file recreated", () => {
    expect(
      resetCollides(deletedStaged, status({ staged: [deletedStaged] }))
    ).toBe(false);
  });

  it("matches on the EXACT path, not a prefix or a basename", () => {
    // A sibling `notes/a.md.bak`, a same-named file in another folder,
    // and a path this one is a prefix of must all leave the restore
    // available: the overwrite hazard is per-path, and a looser match
    // would disarm Reset on rows that are perfectly safe.
    const near: FileChange[] = [
      { path: "notes/a.md.bak", kind: "untracked", area: "untracked" },
      { path: "other/a.md", kind: "untracked", area: "untracked" },
      { path: "notes/a.md/nested", kind: "untracked", area: "untracked" },
      { path: "a.md", kind: "untracked", area: "untracked" }
    ];
    expect(
      resetCollides(deletedStaged, status({ untracked: near }))
    ).toBe(false);
  });

  it("is TRUE when an untracked row sits at a PARENT component", () => {
    // The ancestor case, and the most visible shape of it: the pane is
    // DISPLAYING the `? notes` row it is about to destroy. `git restore
    // --worktree` creates the missing ancestors with force and unlinks
    // whatever is in the way, so a file at `notes` is destroyed by a
    // restore of `notes/a.md`. An exact `u.path === change.path`
    // comparison returned false here.
    expect(
      resetCollides(
        deletedStaged,
        status({
          staged: [deletedStaged],
          untracked: [{ path: "notes", kind: "untracked", area: "untracked" }]
        })
      )
    ).toBe(true);
  });

  it("is TRUE for a DEEP ancestor, not only the immediate parent", () => {
    const deep: FileChange = {
      path: "a/b/c.md",
      kind: "deleted",
      area: "staged"
    };
    expect(
      resetCollides(
        deep,
        status({
          staged: [deep],
          untracked: [{ path: "a", kind: "untracked", area: "untracked" }]
        })
      )
    ).toBe(true);
  });

  it("is FALSE when the ancestor is an ordinary DIRECTORY — the normal case", () => {
    // THE MUST-NOT-BREAK CASE. `git status` never reports an untracked
    // DIRECTORY that contains tracked files under its own name; a normal
    // `notes/` shows up only through its untracked contents, if at all.
    // Refusing on those would disarm Reset on the ordinary shape of this
    // entire feature.
    expect(
      resetCollides(
        deletedStaged,
        status({
          staged: [deletedStaged],
          untracked: [
            { path: "notes/other.md", kind: "untracked", area: "untracked" },
            { path: "notesX", kind: "untracked", area: "untracked" },
            // A string prefix of `notes` that is not a path component.
            { path: "note", kind: "untracked", area: "untracked" }
          ]
        })
      )
    ).toBe(false);
  });

  it("is TRUE for an UNSTAGED deletion too — `checkout --` clobbers the same way", () => {
    // Issue #1: the unstaged deletion's reset recreates the file and its
    // parent folders with force, exactly as the staged restore does.
    const unstaged = change("deleted", "unstaged");
    expect(
      resetCollides(unstaged, status({ untracked: [untrackedSamePath] }))
    ).toBe(true);
    // And an untracked FILE where a parent folder must go.
    const atParent: FileChange = {
      path: "notes",
      kind: "untracked",
      area: "untracked"
    };
    expect(resetCollides(unstaged, status({ untracked: [atParent] }))).toBe(
      true
    );
    expect(resetCollides(unstaged, status({ unstaged: [unstaged] }))).toBe(
      false
    );
  });

  it("is TRUE for a STAGED row whose working file was deleted (`AD`)", () => {
    // Its Reset is the same `checkout --`, so it recreates the file just
    // as the deleted row beside it would.
    const added = change("added", "staged");
    const gone = change("deleted", "unstaged");
    const atParent: FileChange = {
      path: "notes",
      kind: "untracked",
      area: "untracked"
    };
    expect(
      resetCollides(
        added,
        status({ staged: [added], unstaged: [gone], untracked: [atParent] })
      )
    ).toBe(true);
    // Without the unstaged deletion its file is on disk, and Reset only
    // discards its edits.
    expect(
      resetCollides(added, status({ staged: [added], untracked: [atParent] }))
    ).toBe(false);
  });

  it("is FALSE for every row whose own file is on disk", () => {
    // A reset that rewrites a file already at the path writes no parent
    // folder and has no untracked occupant to clobber, so an untracked
    // row sharing its path must not disarm it.
    const kinds: FileChange[] = [
      change("modified", "unstaged"),
      change("modified", "staged"),
      change("untracked", "untracked"),
      change("conflicted", "conflicted")
    ];
    for (const c of kinds) {
      expect(
        resetCollides(c, status({ untracked: [untrackedSamePath] }))
      ).toBe(false);
    }
  });

  it("is FALSE when the status is null — nothing is known, nothing is claimed", () => {
    expect(resetCollides(deletedStaged, null)).toBe(false);
  });
});

describe("rowMenuItems on a COLLIDED staged deletion", () => {
  it("offers NOTHING, so no path leads to the destructive restore", () => {
    expect(
      rowMenuItems(
        deletedStaged,
        status({ staged: [deletedStaged], untracked: [untrackedSamePath] })
      )
    ).toEqual([]);
  });

  it("still offers Reset on the SAME row once the new file is gone", () => {
    // The refusal is a property of the collision, not a permanent
    // disarming of the row: the user's remedy is to move the new file
    // aside, after which Reset is available again with no extra step.
    expect(
      rowMenuItems(deletedStaged, status({ staged: [deletedStaged] })).map(
        (i) => i.action
      )
    ).toEqual(["reset"]);
  });

  it("defaults to the uncollided answer when no status is supplied", () => {
    // The status parameter is optional so every existing caller and test
    // keeps its meaning. That default is SAFE only because the view
    // always passes the real status and re-checks at click time; this
    // pins the default rather than leaving it incidental.
    expect(rowMenuItems(deletedStaged).map((i) => i.action)).toEqual(["reset"]);
  });

  it("leaves OTHER rows' menus untouched when a collision exists elsewhere", () => {
    const s = status({
      staged: [deletedStaged],
      untracked: [untrackedSamePath]
    });
    expect(actions2(change("modified", "unstaged"), s)).toEqual([
      "open",
      "reset",
      "remove"
    ]);
    expect(actions2(change("deleted", "unstaged"), s)).toEqual([]);
    // A deletion elsewhere in the tree leaves an unrelated deletion's
    // Reset in place.
    const elsewhere: FileChange = {
      path: "other/b.md",
      kind: "deleted",
      area: "unstaged"
    };
    expect(actions2(elsewhere, s)).toEqual(["reset"]);
  });

  it("withholds Reset — and only Reset — from an `AD` row whose restore collides", () => {
    const added = change("added", "staged");
    const s = status({
      staged: [added],
      unstaged: [change("deleted", "unstaged")],
      untracked: [{ path: "notes", kind: "untracked", area: "untracked" }]
    });
    expect(actions2(added, s)).toEqual(["open", "remove"]);
  });
});

const actions2 = (c: FileChange, s: GitStatus) =>
  rowMenuItems(c, s).map((i) => i.action);

/**
 * THE PROBE SOURCE.
 *
 * A guard that reads `status.untracked` alone misses a case: git emits
 * NO `?` row when the recreated path is `.gitignore`d, because
 * `statusArgs()` runs `--untracked-files=all` without `--ignored`. Such
 * a guard sees nothing, the menu offers Reset, and the file is
 * overwritten. The second source is a targeted `git ls-files
 * --others` per staged deletion, whose output these functions turn into
 * the decision.
 *
 * Everything here is the PURE half. The real-git proof that git really
 * withholds that row, and that the pipeline really refuses, is in
 * tests/runner.test.ts.
 */
describe("parseWorktreeProbe", () => {
  it("reads NUL-separated paths and drops the trailing empty token", () => {
    expect(parseWorktreeProbe("a.md\0b/c.md\0")).toEqual(
      new Set(["a.md", "b/c.md"])
    );
  });

  it("is empty for empty output — the 'nothing there' answer", () => {
    // `ls-files` exits 0 with no output when nothing matches, so this is
    // the ordinary safe case and not an error.
    expect(parseWorktreeProbe("")).toEqual(new Set());
    expect(parseWorktreeProbe("\0")).toEqual(new Set());
  });

  it("keeps a path containing a newline intact", () => {
    // Why the builder passes `-z`: a path may contain a newline, and a
    // line-based reader would split one path into two and then match
    // neither.
    expect(parseWorktreeProbe("weird\nname.md\0")).toEqual(
      new Set(["weird\nname.md"])
    );
  });
});

describe("collidesWithProbe", () => {
  // Returns WHICH path is in the way, not merely whether one is: the
  // Notice has to name something the user can find, and for an ancestor
  // obstruction that is not the row's path.
  it("names the exact path when a file was recreated there", () => {
    expect(collidesWithProbe("notes/a.md", new Set(["notes/a.md"]))).toBe(
      "notes/a.md"
    );
  });

  it("names the path when a DIRECTORY was created at it", () => {
    // `ls-files --others` names the files INSIDE such a directory, never
    // the directory itself, so the exact-path test alone would miss it.
    // The blocking path reported is still the row's own — the directory
    // is at the row's path, and that is what the user must move.
    expect(
      collidesWithProbe("notes/a.md", new Set(["notes/a.md/inner.txt"]))
    ).toBe("notes/a.md");
  });

  it("names the ANCESTOR when an untracked file sits at a parent", () => {
    // The ancestor case. `ls-files` reports an untracked FILE under its
    // own name, so a probe that includes `notes` among its pathspecs
    // gets `notes` back — and the restore would unlink it to make the
    // directory. A prefix rule that only looks BENEATH the path runs the
    // wrong way and sees nothing.
    expect(collidesWithProbe("notes/a.md", new Set(["notes"]))).toBe("notes");
  });

  it("names the OUTERMOST blocking ancestor when several are in the way", () => {
    // Root-most first: told `a/b` when `a` is also a file, the user
    // would go looking inside a directory that does not exist.
    expect(collidesWithProbe("a/b/c.md", new Set(["a", "a/b"]))).toBe("a");
  });

  it("names a DEEP ancestor, not just the immediate parent", () => {
    expect(collidesWithProbe("a/b/c/d.md", new Set(["a/b"]))).toBe("a/b");
  });

  it("is null when an ancestor is an ordinary DIRECTORY — the normal case", () => {
    // THE MUST-NOT-BREAK CASE. A directory is never reported by
    // `ls-files` under its own name; only its untracked contents are.
    // Refusing here would break the whole feature, since `notes/` being
    // a real directory is the ordinary shape of a staged deletion.
    expect(
      collidesWithProbe("notes/a.md", new Set(["notes/other.md"]))
    ).toBeNull();
  });

  it("is null on a sibling that merely shares a prefix", () => {
    // `notes/a.md.bak` starts with `notes/a.md` as a STRING but is not
    // beneath it as a PATH; the separator in the prefix is what keeps
    // this from disarming Reset on a perfectly safe row.
    expect(
      collidesWithProbe("notes/a.md", new Set(["notes/a.md.bak"]))
    ).toBeNull();
  });

  it("is null on an ancestor-shaped prefix that is not a path ancestor", () => {
    // `note` is a prefix of `notes` as a string but is not a component
    // of `notes/a.md`, so a file there blocks nothing.
    expect(collidesWithProbe("notes/a.md", new Set(["note"]))).toBeNull();
  });

  it("is null for an empty probe", () => {
    expect(collidesWithProbe("notes/a.md", new Set())).toBeNull();
  });

  it("checks the leaf of a ROOT-LEVEL path with no ancestors at all", () => {
    expect(collidesWithProbe("a.md", new Set(["a.md"]))).toBe("a.md");
    expect(collidesWithProbe("a.md", new Set(["b.md"]))).toBeNull();
  });
});

describe("restoreTouchedPaths", () => {
  // The invariant's path set: every path `git restore --worktree` may
  // write, root-most first.
  it("lists each ancestor component then the leaf, root-most first", () => {
    expect(restoreTouchedPaths("a/b/c.md")).toEqual(["a", "a/b", "a/b/c.md"]);
  });

  it("is just the path itself at the repository root", () => {
    expect(restoreTouchedPaths("a.md")).toEqual(["a.md"]);
  });

  it("drops empty components rather than yielding an empty path", () => {
    // A path that would `join()` back to the repo root itself is the one
    // thing this must never emit. git does not produce these, but a
    // malformed input must degrade to fewer paths, not to the root.
    expect(restoreTouchedPaths("a//b.md")).toEqual(["a", "a/b.md"]);
    expect(restoreTouchedPaths("")).toEqual([]);
    expect(restoreTouchedPaths("/")).toEqual([]);
  });
});

describe("respellFromEntries", () => {
  // The decidable half of `onDiskSpelling`, pure so its case-fold branch
  // is reachable on a case-SENSITIVE CI box — where a successful lstat
  // always meant the exact spelling existed, so no test could ever reach
  // it before.
  it("returns the path unchanged when the entry spells it that way", () => {
    expect(respellFromEntries("notes/Readme.md", ["Readme.md", "x"])).toBe(
      "notes/Readme.md"
    );
  });

  it("respells the basename from a case-folded entry, keeping the parent", () => {
    expect(respellFromEntries("notes/Readme.md", ["readme.md"])).toBe(
      "notes/readme.md"
    );
  });

  it("respells a root-level path with no parent to keep", () => {
    expect(respellFromEntries("Readme.md", ["readme.md"])).toBe("readme.md");
  });

  it("returns the path unchanged when nothing folds onto it", () => {
    // A miss only costs the Notice the on-disk spelling. The refusal was
    // already decided by the lstat, so this must never be load-bearing.
    expect(respellFromEntries("notes/Readme.md", ["other.md"])).toBe(
      "notes/Readme.md"
    );
    expect(respellFromEntries("notes/Readme.md", [])).toBe("notes/Readme.md");
  });

  it("prefers the EXACT entry over a folded one when both exist", () => {
    // A case-sensitive volume can hold both. Naming the one the caller
    // asked about is right there.
    expect(
      respellFromEntries("notes/Readme.md", ["readme.md", "Readme.md"])
    ).toBe("notes/Readme.md");
  });
});

describe("chunkPathspecs", () => {
  it("keeps a small set in ONE chunk — the batching's whole point", () => {
    const paths = Array.from({ length: 300 }, (_, i) => `notes/n${i}.md`);
    expect(chunkPathspecs(paths)).toHaveLength(1);
  });

  it("splits once the byte budget is exceeded, losing no path", () => {
    const paths = ["aaaa", "bbbb", "cccc", "dddd"];
    // Budget of 10 bytes fits two 5-byte (4 + NUL) entries per chunk.
    const chunks = chunkPathspecs(paths, 10);
    expect(chunks).toEqual([
      ["aaaa", "bbbb"],
      ["cccc", "dddd"]
    ]);
    expect(chunks.flat()).toEqual(paths);
  });

  it("gives an over-budget path its OWN chunk rather than dropping it", () => {
    // Silently probing less than we were asked to is the one outcome
    // this guard cannot afford.
    const chunks = chunkPathspecs(["short", "x".repeat(50), "tail"], 10);
    expect(chunks.flat()).toEqual(["short", "x".repeat(50), "tail"]);
    expect(chunks.some((c) => c.length === 1 && c[0].length === 50)).toBe(true);
  });

  it("counts UTF-8 BYTES, not UTF-16 units", () => {
    // Four emoji are 16 bytes in the argv the kernel sees but 8
    // `String.length` units; counting the latter would under-count 2x
    // and could still blow the real limit.
    const emoji = "\u{1F600}".repeat(4);
    expect(chunkPathspecs([emoji, emoji], 20)).toHaveLength(2);
  });

  it("is empty for no paths", () => {
    expect(chunkPathspecs([])).toEqual([]);
  });
});

describe("resetCollides with the probe source", () => {
  const ignoredRow: FileChange = {
    path: ".obsidian/app.json",
    kind: "deleted",
    area: "staged"
  };

  it("is TRUE from the probe ALONE when status has no untracked row", () => {
    // The ignored-recreation case as a unit test: this exact status — a
    // staged deletion and an EMPTY untracked list — is what git reports
    // for an ignored recreation, and a status-only guard answers `false`
    // for it.
    const s = status({ staged: [ignoredRow], untracked: [] });
    expect(resetCollides(ignoredRow, s)).toBe(false);
    expect(
      resetCollides(ignoredRow, s, new Set([".obsidian/app.json"]))
    ).toBe(true);
  });

  it("withholds the menu item from the probe alone", () => {
    const s = status({ staged: [ignoredRow], untracked: [] });
    expect(
      rowMenuItems(ignoredRow, s, new Set([".obsidian/app.json"]))
    ).toEqual([]);
  });

  it("KEEPS the status source working when the probe is empty", () => {
    // The two sources are OR-ed, and the plain case must survive a probe
    // that ran and found nothing — otherwise adding the probe would have
    // silently replaced the status-based guard rather than extending it.
    expect(
      resetCollides(
        deletedStaged,
        status({ staged: [deletedStaged], untracked: [untrackedSamePath] }),
        new Set()
      )
    ).toBe(true);
  });

  it("KEEPS the status source working when the probe is null", () => {
    // Null is "no probe answer yet" — before the first refresh, or after
    // a failed probe. The guard falls back to the status-only behaviour
    // rather than to 'safe'.
    expect(
      resetCollides(
        deletedStaged,
        status({ staged: [deletedStaged], untracked: [untrackedSamePath] }),
        null
      )
    ).toBe(true);
  });

  it("is TRUE from the probe even when the status is null entirely", () => {
    // The probe is an independent source, not a filter on the status.
    expect(
      resetCollides(deletedStaged, null, new Set(["notes/a.md"]))
    ).toBe(true);
  });

  it("is TRUE for an UNSTAGED deletion with a probe hit", () => {
    // An ignored file or folder in the way of `checkout --` is invisible
    // to `status` exactly as it is for the staged restore.
    expect(
      resetCollides(
        change("deleted", "unstaged"),
        null,
        new Set(["notes/a.md"])
      )
    ).toBe(true);
  });

  it("is FALSE for a row whose own file is on disk, even with a probe hit", () => {
    // The kind gate comes FIRST and the probe cannot reopen it: a reset
    // that rewrites a file already at the path has no untracked occupant
    // to overwrite, so an occupied path must not disarm it.
    for (const c of [
      change("modified", "unstaged"),
      change("untracked", "untracked")
    ]) {
      expect(
        resetCollides(c, null, new Set(["notes/a.md"]))
      ).toBe(false);
    }
  });

  it("is FALSE when the probe names only an unrelated path", () => {
    expect(
      resetCollides(
        deletedStaged,
        status({ staged: [deletedStaged] }),
        new Set(["other/b.md"])
      )
    ).toBe(false);
  });
});

/**
 * The verdict the EXECUTION-TIME check runs on.
 *
 * Pure, so the decision that authorises an unrecoverable write is
 * testable without a git binary — `view.ts` supplies only the
 * `GitResult` it already has and acts on the answer.
 */
describe("probeVerdict", () => {
  it("an empty successful probe is CLEAR", () => {
    expect(probeVerdict("notes/a.md", { ok: true, stdout: "" })).toBe("clear");
  });

  it("the exact path coming back is COLLIDED", () => {
    expect(
      probeVerdict("notes/a.md", { ok: true, stdout: "notes/a.md\0" })
    ).toBe("collided");
  });

  it("a path BENEATH it — a directory at the path — is COLLIDED", () => {
    expect(
      probeVerdict("notes/a.md", { ok: true, stdout: "notes/a.md/inner.txt\0" })
    ).toBe("collided");
  });

  it("an UNRELATED path coming back is still CLEAR", () => {
    // `--` plus GIT_LITERAL_PATHSPECS should make this unreachable, but
    // the verdict must not widen if it ever is: refusing every staged
    // deletion because some other file is untracked is its own defect.
    expect(
      probeVerdict("notes/a.md", { ok: true, stdout: "notes/other.md\0" })
    ).toBe("clear");
  });

  it("a prefix that is not a path SEGMENT is CLEAR", () => {
    // `notes/a.md-backup` starts with the path as a string but is not
    // inside it. A naive startsWith would refuse this.
    expect(
      probeVerdict("notes/a.md", { ok: true, stdout: "notes/a.md-backup\0" })
    ).toBe("clear");
  });

  it("a FAILED probe is UNKNOWN — and specifically NOT clear", () => {
    // The failed-probe case, at its source. The old code turned this
    // into "not in the set", which downstream was indistinguishable
    // from a successful empty probe.
    const verdict = probeVerdict("notes/a.md", { ok: false });
    expect(verdict).toBe("unknown");
    expect(verdict).not.toBe("clear");
  });

  it("an untracked file at a PARENT is COLLIDED — the ancestor case", () => {
    // With the ancestors passed as pathspecs, `ls-files` names the file
    // at `notes`, and the restore would unlink it to make the folder.
    expect(probeVerdict("notes/a.md", { ok: true, stdout: "notes\0" })).toBe(
      "collided"
    );
  });
});

describe("probeVerdictFromSet", () => {
  // The batched refresh probe's reader: one `ls-files` answers for every
  // staged-deletion row, and each row reads its own answer out of the
  // SHARED set.
  it("attributes each row's answer to the RIGHT row", () => {
    const probed = new Set(["hit.md", "other/blocked"]);
    expect(probeVerdictFromSet("hit.md", probed)).toEqual({
      verdict: "collided",
      blocking: "hit.md"
    });
    expect(probeVerdictFromSet("miss.md", probed)).toEqual({
      verdict: "clear",
      blocking: null
    });
    // Another row's ancestor obstruction is that row's, not this one's.
    expect(probeVerdictFromSet("other/blocked/x.md", probed)).toEqual({
      verdict: "collided",
      blocking: "other/blocked"
    });
    expect(probeVerdictFromSet("elsewhere/x.md", probed)).toEqual({
      verdict: "clear",
      blocking: null
    });
  });

  it("does not let one row's LEAF entry block an unrelated row", () => {
    // `hit.md` in the set says nothing about `hit.md.bak` or `hits/x.md`.
    const probed = new Set(["hit.md"]);
    expect(probeVerdictFromSet("hit.md.bak", probed).verdict).toBe("clear");
    expect(probeVerdictFromSet("hits/x.md", probed).verdict).toBe("clear");
  });
});

describe("refusalNotice", () => {
  it("says nothing when the verdict is clear", () => {
    expect(refusalNotice("notes/a.md", "clear")).toBeNull();
  });

  it("the COLLIDED message names the remedy the user can actually perform", () => {
    const m = refusalNotice("notes/a.md", "collided");
    expect(m).toContain("notes/a.md");
    expect(m).toContain("a new file now exists");
    expect(m).toContain("Move it aside");
  });

  it("the UNKNOWN message says we could not tell, and does NOT claim a file is there", () => {
    const m = refusalNotice("notes/a.md", "unknown");
    expect(m).toContain("notes/a.md");
    expect(m).toContain("could not determine");
    // The specific confusion to avoid: sending the user looking for a
    // file that may not exist.
    expect(m).not.toContain("Move it aside");
  });

  it("the two refusals are DIFFERENT text", () => {
    expect(refusalNotice("notes/a.md", "collided")).not.toBe(
      refusalNotice("notes/a.md", "unknown")
    );
  });

  it("an ANCESTOR obstruction names the ANCESTOR, not the row", () => {
    // Naming `notes/a.md` when the problem is `notes` sends the user
    // hunting for a file that is not there — there is nothing at
    // `notes/a.md` at all, and they would conclude the pane is broken.
    const m = refusalNotice("notes/a.md", "collided", "notes", "ancestor");
    expect(m).toContain("notes exists and is not a folder");
    expect(m).toContain("in the way");
    // It must say what is at stake, because the restore DELETES it.
    expect(m).toContain("DELETE notes");
    expect(m).toContain("move it aside");
  });

  it("the ancestor wording is the same whichever signal found it", () => {
    // git's probe and the lstat walk mean the identical thing here — a
    // non-directory where a directory must go — so the message must not
    // vary with which one noticed.
    expect(refusalNotice("a/b/c.md", "collided", "a/b", "ancestor")).toBe(
      refusalNotice("a/b/c.md", "occupied", "a/b", "ancestor")
    );
  });

  it("the ancestor message differs from the leaf message", () => {
    expect(refusalNotice("notes/a.md", "collided", "notes", "ancestor")).not.toBe(
      refusalNotice("notes/a.md", "collided")
    );
  });

  it("the OCCUPIED case-only message names the on-disk spelling", () => {
    const m = refusalNotice("Readme.md", "occupied", "readme.md");
    expect(m).toContain("readme.md already exists on disk");
    expect(m).toContain("same file");
  });

  it("the OCCUPIED message with no respelling says git did not report it", () => {
    const m = refusalNotice("notes/a.md", "occupied");
    expect(m).toContain("something already exists at that path");
    expect(m).toContain("git does not report it");
  });

  it("the UNKNOWN message covers the way to the path, not only the path", () => {
    // The walk can fail on an ancestor, so the wording must not promise
    // that only the leaf was checked.
    expect(refusalNotice("notes/a.md", "unknown")).toContain("on the way to it");
  });
});

/**
 * The FILESYSTEM half of the collision guard. Pure, so the whole
 * decision is checkable without touching a disk — `view.ts` performs the
 * `lstat` and hands the outcome here.
 */
describe("occupancyVerdict", () => {
  it("absent is clear", () => {
    expect(occupancyVerdict({ kind: "absent" })).toBe("clear");
  });

  it("present is OCCUPIED — its own verdict, not 'collided'", () => {
    // The distinction is entirely about the Notice: `"occupied"` is the
    // case git could not see, and it is the one that must name the
    // on-disk spelling.
    const v = occupancyVerdict({
      kind: "present",
      onDisk: "readme.md",
      role: "leaf"
    });
    expect(v).toBe("occupied");
    expect(v).not.toBe("collided");
  });

  it("an ANCESTOR obstruction is OCCUPIED too — the ancestor shape", () => {
    // The walk reports the ancestor rather than the leaf, and the
    // verdict must refuse the same way. The role only steers the Notice.
    expect(
      occupancyVerdict({ kind: "present", onDisk: "notes", role: "ancestor" })
    ).toBe("occupied");
  });

  it("FAILS CLOSED: an error is unknown, never clear", () => {
    // A permissions error on the parent directory must not read as
    // "nothing is there" on a command that destroys an untrashed file.
    const v = occupancyVerdict({ kind: "error" });
    expect(v).toBe("unknown");
    expect(v).not.toBe("clear");
  });
});

describe("combineVerdicts", () => {
  it("runs the restore ONLY when both signals say clear", () => {
    expect(combineVerdicts("clear", "clear")).toBe("clear");
  });

  it("the filesystem alone can refuse — this IS the case-only fix", () => {
    // The case-only collision: git's exact matching returns "clear" and
    // the filesystem is the only signal that sees the file.
    expect(combineVerdicts("clear", "occupied")).toBe("occupied");
  });

  it("git alone can refuse — the filesystem is not a replacement", () => {
    // Kept because the probe states the directory-prefix rule
    // explicitly and is the signal most hardened against edge cases.
    expect(combineVerdicts("collided", "clear")).toBe("collided");
  });

  it("UNKNOWN DOMINATES from either side", () => {
    // Fail closed: if either check is inconclusive the answer is
    // inconclusive, because a file may be destroyed with no trash and no
    // commit behind it.
    expect(combineVerdicts("unknown", "clear")).toBe("unknown");
    expect(combineVerdicts("clear", "unknown")).toBe("unknown");
    expect(combineVerdicts("unknown", "occupied")).toBe("unknown");
    expect(combineVerdicts("collided", "unknown")).toBe("unknown");
  });

  it("collided outranks occupied when both fire", () => {
    // git's answer is the more specific one, and its message is the one
    // users have seen since the guard first shipped. `"occupied"` is
    // reserved for the case git could not see, which is exactly when its
    // wording is needed.
    expect(combineVerdicts("collided", "occupied")).toBe("collided");
  });

  it("no combination of refusing inputs ever yields clear", () => {
    const all = ["clear", "collided", "occupied", "unknown"] as const;
    for (const g of all) {
      for (const f of all) {
        const out = combineVerdicts(g, f);
        if (g !== "clear" || f !== "clear") {
          expect(out).not.toBe("clear");
        }
      }
    }
  });
});

describe("refusalNotice — the OCCUPIED case", () => {
  it("names the ON-DISK spelling, not the path the user never typed", () => {
    // The whole reason this verdict exists. The guard knows `Readme.md`
    // (from the staged deletion); the user has `readme.md`.
    const m = refusalNotice("Readme.md", "occupied", "readme.md");
    expect(m).toContain("readme.md already exists on disk");
    expect(m).toContain("Move readme.md aside first");
  });

  it("explains WHY two spellings are one file", () => {
    // Without the clause, "Readme.md is taken by readme.md" reads as
    // nonsense.
    const m = refusalNotice("Readme.md", "occupied", "readme.md");
    expect(m).toContain("same file");
  });

  it("degrades sensibly when the on-disk name matches the row path", () => {
    // Something git did not report is sitting at the exact path — real,
    // but there is no case difference to explain.
    const m = refusalNotice("notes/a.md", "occupied");
    expect(m).toContain("notes/a.md");
    expect(m).toContain("git does not report it");
    expect(m).toContain("Move it aside first");
  });

  it("is DIFFERENT text from both other refusals", () => {
    // The requirement: the user can tell which situation they are in,
    // because the remedies differ.
    const occupied = refusalNotice("Readme.md", "occupied", "readme.md");
    expect(occupied).not.toBe(refusalNotice("Readme.md", "collided"));
    expect(occupied).not.toBe(refusalNotice("Readme.md", "unknown"));
  });

  it("still says nothing when the verdict is clear, on-disk name or not", () => {
    expect(refusalNotice("Readme.md", "clear", "readme.md")).toBeNull();
  });
});

describe("probePathspecs", () => {
  it("drops ancestors that are ordinary directories, and only those", () => {
    const dirs = new Set(["a", "a/b"]);
    expect(probePathspecs("a/b/c/d.md", (p) => dirs.has(p))).toEqual([
      "a/b/c",
      "a/b/c/d.md"
    ]);
  });

  it("keeps the leaf even when it is a directory — that IS a collision", () => {
    expect(probePathspecs("notes/a.md", () => true)).toEqual(["notes/a.md"]);
  });

  it("keeps every ancestor when nothing can be confirmed a directory", () => {
    expect(probePathspecs("notes/deep/a.md", () => false)).toEqual([
      "notes",
      "notes/deep",
      "notes/deep/a.md"
    ]);
  });
});

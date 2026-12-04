import { describe, expect, it } from "vitest";
import { parseStatus } from "../src/status";

/** Join porcelain-v2 records the way `-z` emits them: NUL after each. */
function z(...records: string[]): string {
  return records.map((r) => `${r}\0`).join("");
}

const HEADERS = [
  "# branch.oid 1234567890abcdef1234567890abcdef12345678",
  "# branch.head main"
];

describe("parseStatus (porcelain v2 -z)", () => {
  it("parses a clean tree to empty lists and the branch name", () => {
    const res = parseStatus(z(...HEADERS));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.status.branch).toBe("main");
    expect(res.status.staged).toEqual([]);
    expect(res.status.unstaged).toEqual([]);
    expect(res.status.untracked).toEqual([]);
    expect(res.status.conflicted).toEqual([]);
  });

  it("parses empty input without error", () => {
    const res = parseStatus("");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.status.branch).toBeNull();
  });

  it("reports a detached HEAD as-is", () => {
    const res = parseStatus(z("# branch.head (detached)"));
    expect(res.ok && res.status.branch).toBe("(detached)");
  });

  it("puts a staged-only modification in staged alone", () => {
    const res = parseStatus(
      z("1 M. N... 100644 100644 100644 aaaa bbbb notes/todo.md")
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.status.staged).toEqual([
      { path: "notes/todo.md", kind: "modified", area: "staged" }
    ]);
    expect(res.status.unstaged).toEqual([]);
  });

  it("puts an unstaged-only modification in unstaged alone", () => {
    const res = parseStatus(
      z("1 .M N... 100644 100644 100644 aaaa aaaa notes/todo.md")
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.status.staged).toEqual([]);
    expect(res.status.unstaged).toEqual([
      { path: "notes/todo.md", kind: "modified", area: "unstaged" }
    ]);
  });

  it("lists an MM entry in BOTH staged and unstaged", () => {
    const res = parseStatus(
      z("1 MM N... 100644 100644 100644 aaaa bbbb notes/todo.md")
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.status.staged).toHaveLength(1);
    expect(res.status.unstaged).toHaveLength(1);
    expect(res.status.staged[0].path).toBe("notes/todo.md");
    expect(res.status.unstaged[0].path).toBe("notes/todo.md");
  });

  it("maps added, deleted, and type-changed codes", () => {
    const res = parseStatus(
      z(
        "1 A. N... 000000 100644 100644 0000 bbbb new.md",
        "1 .D N... 100644 100644 000000 aaaa aaaa gone.md",
        "1 T. N... 100644 120000 120000 aaaa bbbb link.md"
      )
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.status.staged.map((c) => c.kind)).toEqual([
      "added",
      "typechange"
    ]);
    expect(res.status.unstaged.map((c) => c.kind)).toEqual(["deleted"]);
  });

  it("parses a staged rename with spaces in both paths", () => {
    const res = parseStatus(
      z(
        "2 R. N... 100644 100644 100644 aaaa aaaa R100 new dir/new name.md",
        "old dir/old name.md"
      )
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.status.staged).toEqual([
      {
        path: "new dir/new name.md",
        origPath: "old dir/old name.md",
        kind: "renamed",
        area: "staged"
      }
    ]);
  });

  it("fails on a rename record missing its origin path", () => {
    const res = parseStatus(
      z("2 R. N... 100644 100644 100644 aaaa aaaa R100 new.md")
    );
    expect(res.ok).toBe(false);
  });

  it("routes unmerged entries to conflicted, not staged/unstaged", () => {
    const res = parseStatus(
      z("u UU N... 100644 100644 100644 100644 aaaa bbbb cccc clash.md")
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.status.conflicted).toEqual([
      { path: "clash.md", kind: "conflicted", area: "conflicted" }
    ]);
    expect(res.status.staged).toEqual([]);
    expect(res.status.unstaged).toEqual([]);
  });

  it("collects untracked files and skips ignored ones", () => {
    const res = parseStatus(z("? scratch idea.md", "! build/out.js"));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.status.untracked).toEqual([
      { path: "scratch idea.md", kind: "untracked", area: "untracked" }
    ]);
  });

  it("ignores unknown header lines without error", () => {
    const res = parseStatus(z("# stash 3", "# branch.head main"));
    expect(res.ok && res.status.branch).toBe("main");
  });

  it("returns a typed failure for truncated records, never a throw", () => {
    expect(parseStatus(z("1 M.")).ok).toBe(false);
    expect(parseStatus(z("zzz what-is-this")).ok).toBe(false);
    expect(parseStatus(z("u UU N... 100644")).ok).toBe(false);
  });
});

describe("upstream and ahead/behind headers (git-commit-push CR)", () => {
  it("parses upstream and both counts", () => {
    const res = parseStatus(
      z(...HEADERS, "# branch.upstream origin/main", "# branch.ab +2 -1")
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.status.upstream).toBe("origin/main");
    expect(res.status.ab).toEqual({ ahead: 2, behind: 1 });
  });

  it("defaults to no upstream and no ab report when headers are absent", () => {
    const res = parseStatus(z(...HEADERS));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.status.upstream).toBeNull();
    expect(res.status.ab).toBeNull();
  });

  it("keeps in-sync (+0 -0) distinguishable from an absent ab report", () => {
    const sync = parseStatus(
      z(...HEADERS, "# branch.upstream origin/main", "# branch.ab +0 -0")
    );
    expect(sync.ok && sync.status.ab).toEqual({ ahead: 0, behind: 0 });
    const behind = parseStatus(
      z(...HEADERS, "# branch.upstream origin/main", "# branch.ab +0 -3")
    );
    expect(behind.ok && behind.status.ab).toEqual({ ahead: 0, behind: 3 });
  });

  it("gone upstream: branch.upstream present with NO branch.ab → ab null", () => {
    // The remote branch was deleted (routine after a merged PR). Git
    // emits the upstream header but no ab report; this must NOT read as
    // in-sync — a bare push succeeds there (review R1 finding 1).
    const res = parseStatus(
      z(...HEADERS, "# branch.upstream origin/feature-x")
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.status.upstream).toBe("origin/feature-x");
    expect(res.status.ab).toBeNull();
  });

  it("leaves a malformed branch.ab null without failing the parse", () => {
    const res = parseStatus(
      z(...HEADERS, "# branch.upstream origin/main", "# branch.ab garbage")
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.status.ab).toBeNull();
    expect(res.status.upstream).toBe("origin/main");
  });

  it("detached HEAD (no upstream/ab headers) parses without error", () => {
    const res = parseStatus(z("# branch.head (detached)"));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.status.upstream).toBeNull();
    expect(res.status.ab).toBeNull();
  });
});

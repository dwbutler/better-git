/**
 * Pure review-seam halves (CR-2026-08-03-session-review-autocommit):
 * numstat parsing (both -z record shapes, verified against real git
 * output), the vault→repo path mapping, and the commit-message prefill
 * rule the commit bar consumes.
 */
import { describe, expect, it } from "vitest";
import {
  applyPrefill,
  mapToRepo,
  parseNumstatZ,
  parseZList,
  repoRelativePath,
  unmappedPaths
} from "../src/review";

describe("parseNumstatZ", () => {
  it("parses single-path records (tracked diff, --no-renames)", () => {
    // Byte-for-byte the shape `git diff HEAD --numstat --no-renames -z`
    // emits (verified live): A\tD\tpath NUL, path spaces intact.
    const stdout = "1\t0\tf.md\0" + "2\t3\tsp ace.md\0";
    expect(parseNumstatZ(stdout)).toEqual([
      { path: "f.md", additions: 1, deletions: 0 },
      { path: "sp ace.md", additions: 2, deletions: 3 }
    ]);
  });

  it("parses the two-path record --no-index emits (dest wins)", () => {
    // Verified live: `git diff --numstat --no-index -z -- /dev/null f.md`
    // → `2\t0\t\0/dev/null\0f.md\0`.
    const stdout = "2\t0\t\0/dev/null\0f.md\0";
    expect(parseNumstatZ(stdout)).toEqual([
      { path: "f.md", additions: 2, deletions: 0 }
    ]);
  });

  it("binary counts (-) parse as 0/0 but still yield a dirty row", () => {
    expect(parseNumstatZ("-\t-\timg.png\0")).toEqual([
      { path: "img.png", additions: 0, deletions: 0 }
    ]);
  });

  it("empty output parses to no rows", () => {
    expect(parseNumstatZ("")).toEqual([]);
  });
});

describe("parseZList", () => {
  it("splits NUL-separated paths and drops the trailing empty", () => {
    expect(parseZList("a.md\0sub/b.md\0")).toEqual(["a.md", "sub/b.md"]);
    expect(parseZList("")).toEqual([]);
  });
});

describe("repoRelativePath / mapToRepo", () => {
  it("repo == vault: paths pass through", () => {
    expect(repoRelativePath("/v", "/v", "a.md")).toBe("a.md");
  });

  it("repo inside the vault: strips the prefix, drops outsiders", () => {
    expect(repoRelativePath("/v", "/v/repo", "repo/a.md")).toBe("a.md");
    expect(repoRelativePath("/v", "/v/repo", "elsewhere/a.md")).toBeNull();
    expect(repoRelativePath("/v", "/v/repo", "repo")).toBeNull();
  });

  it("vault inside a larger repo: prepends the vault's prefix", () => {
    expect(repoRelativePath("/repo/vault", "/repo", "a.md")).toBe(
      "vault/a.md"
    );
  });

  it("traversal-shaped and absolute vault paths never become pathspecs", () => {
    expect(repoRelativePath("/v", "/v", "../escape.md")).toBeNull();
    expect(repoRelativePath("/v", "/v", "..")).toBeNull();
    expect(repoRelativePath("/v", "/v", "/etc/passwd")).toBeNull();
    expect(repoRelativePath("/v", "/v", "C:/win.md")).toBeNull();
  });

  it("disjoint roots and null bases drop everything", () => {
    expect(repoRelativePath("/v", "/w", "a.md")).toBeNull();
    expect(repoRelativePath(null, "/v", "a.md")).toBeNull();
    expect(repoRelativePath("/v", null, "a.md")).toBeNull();
  });

  it("mapToRepo keeps the vault↔repo pairing and drops outsiders", () => {
    expect(mapToRepo("/v", "/v/repo", ["repo/a.md", "other/b.md"])).toEqual([
      { vaultPath: "repo/a.md", repoPath: "a.md" }
    ]);
  });
});

describe("applyPrefill (commit-message prefill rule)", () => {
  it("populates an empty box", () => {
    expect(applyPrefill("feat: staged", "", null)).toEqual({
      draft: "feat: staged",
      applied: true
    });
    expect(applyPrefill("feat: staged", "   ", null)).toEqual({
      draft: "feat: staged",
      applied: true
    });
  });

  it("never clobbers a user-typed message (pending discarded by caller)", () => {
    expect(applyPrefill("feat: staged", "my own words", null)).toEqual({
      draft: "my own words",
      applied: false
    });
  });

  it("REPLACES its own earlier prefill while the user has not edited it (round 4, finding 3)", () => {
    // The walk's revision loop: handoff one filled the box, the user
    // asked for a reword, and handoff two must land — the old
    // empty-only rule consumed-then-refused it silently.
    expect(
      applyPrefill("feat: reworded", "feat: staged", "feat: staged")
    ).toEqual({ draft: "feat: reworded", applied: true });
  });

  it("refuses to replace a prefill the user has EDITED", () => {
    expect(
      applyPrefill(
        "feat: reworded",
        "feat: staged, plus my note",
        "feat: staged"
      )
    ).toEqual({ draft: "feat: staged, plus my note", applied: false });
    // Even a one-character edit makes it the user's text.
    expect(
      applyPrefill("feat: reworded", "feat: staged!", "feat: staged")
    ).toEqual({ draft: "feat: staged!", applied: false });
  });

  it("refuses user-typed-from-scratch text, stale lastApplied or none", () => {
    expect(applyPrefill("feat: reworded", "my own words", null)).toEqual({
      draft: "my own words",
      applied: false
    });
    expect(
      applyPrefill("feat: reworded", "my own words", "feat: staged")
    ).toEqual({ draft: "my own words", applied: false });
  });

  it("a commit clears the way: an empty box accepts the next prefill regardless of history", () => {
    // The view nulls lastApplied at commit, but even a stale value must
    // not block the empty-box rule.
    expect(applyPrefill("next session", "", null)).toEqual({
      draft: "next session",
      applied: true
    });
    expect(applyPrefill("next session", "", "previous prefill")).toEqual({
      draft: "next session",
      applied: true
    });
  });

  it("repeated application is idempotent", () => {
    const once = applyPrefill("feat: same", "feat: same", "feat: same");
    expect(once).toEqual({ draft: "feat: same", applied: true });
    const twice = applyPrefill("feat: same", once.draft, "feat: same");
    expect(twice).toEqual({ draft: "feat: same", applied: true });
  });

  it("nothing pending leaves the draft alone", () => {
    expect(applyPrefill(null, "typed", null)).toEqual({
      draft: "typed",
      applied: false
    });
    expect(applyPrefill(null, "", null)).toEqual({ draft: "", applied: false });
    expect(applyPrefill(null, "feat: staged", "feat: staged")).toEqual({
      draft: "feat: staged",
      applied: false
    });
  });
});

describe("unmappedPaths", () => {
  const VAULT = "/Users/x/vault";

  it("is empty when every requested path landed in the repo", () => {
    const paths = ["a.md", "notes/b.md"];
    expect(unmappedPaths(paths, mapToRepo(VAULT, VAULT, paths))).toEqual([]);
  });

  it("is empty for an empty request (nothing asked, nothing dropped)", () => {
    // The distinction `mapToRepo`'s result alone cannot express, and the
    // one stagePaths must not turn into a failure: an empty ask is a
    // legitimate no-op, not a silent drop.
    expect(unmappedPaths([], [])).toEqual([]);
  });

  it("names every path mapToRepo dropped, in request order", () => {
    // Repo nested inside the vault: anything outside the subdir is
    // unmappable (CR-2026-09-14-git-ops-outside-vault).
    const repo = `${VAULT}/sub`;
    const paths = ["sub/in.md", "outside.md", "sub/also-in.md", "../up.md"];
    expect(unmappedPaths(paths, mapToRepo(VAULT, repo, paths))).toEqual([
      "outside.md",
      "../up.md"
    ]);
  });

  it("reports the WHOLE set when nothing maps", () => {
    const paths = ["a.md", "b.md"];
    expect(unmappedPaths(paths, mapToRepo(VAULT, "/elsewhere", paths))).toEqual(
      paths
    );
  });

  it("keys on the vault path, so a duplicated request is fully accounted", () => {
    // mapToRepo emits one entry per input, duplicates included; the
    // membership test must not mistake "one copy mapped" for "all did".
    const paths = ["a.md", "a.md"];
    expect(unmappedPaths(paths, mapToRepo(VAULT, VAULT, paths))).toEqual([]);
    expect(unmappedPaths(paths, [])).toEqual(["a.md", "a.md"]);
  });
});

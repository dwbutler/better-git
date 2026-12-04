import { describe, expect, it } from "vitest";
import { parseDiff } from "../src/diff";

const SIMPLE = [
  "diff --git a/notes.md b/notes.md",
  "index aaaa..bbbb 100644",
  "--- a/notes.md",
  "+++ b/notes.md",
  "@@ -1,3 +1,3 @@ heading",
  " context before",
  "-old line",
  "+new line",
  " context after",
  ""
].join("\n");

describe("parseDiff (unified diff)", () => {
  it("parses kinds and order for a simple modification", () => {
    const d = parseDiff(SIMPLE);
    expect(d.binary).toBe(false);
    expect(d.truncated).toBe(false);
    expect(d.hunks).toHaveLength(1);
    expect(d.hunks[0].header).toBe("@@ -1,3 +1,3 @@ heading");
    expect(d.hunks[0].lines.map((l) => l.kind)).toEqual([
      "context",
      "del",
      "add",
      "context"
    ]);
    expect(d.hunks[0].lines.map((l) => l.text)).toEqual([
      "context before",
      "old line",
      "new line",
      "context after"
    ]);
    expect(d.additions).toBe(1);
    expect(d.deletions).toBe(1);
  });

  it("keeps multiple hunks separate with verbatim headers", () => {
    const text = [
      "@@ -1,2 +1,2 @@",
      "-a",
      "+b",
      "@@ -10,2 +10,2 @@ second",
      "-c",
      "+d",
      ""
    ].join("\n");
    const d = parseDiff(text);
    expect(d.hunks.map((h) => h.header)).toEqual([
      "@@ -1,2 +1,2 @@",
      "@@ -10,2 +10,2 @@ second"
    ]);
    expect(d.hunks[1].lines).toHaveLength(2);
  });

  it("parses new-file and deleted-file diffs", () => {
    const added = [
      "diff --git a/new.md b/new.md",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new.md",
      "@@ -0,0 +1,2 @@",
      "+first",
      "+second",
      ""
    ].join("\n");
    const d = parseDiff(added);
    expect(d.additions).toBe(2);
    expect(d.deletions).toBe(0);

    const deleted = [
      "diff --git a/gone.md b/gone.md",
      "deleted file mode 100644",
      "--- a/gone.md",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-bye",
      ""
    ].join("\n");
    expect(parseDiff(deleted).deletions).toBe(1);
  });

  it("returns empty hunks for a rename-only diff", () => {
    const text = [
      "diff --git a/old.md b/new.md",
      "similarity index 100%",
      "rename from old.md",
      "rename to new.md",
      ""
    ].join("\n");
    const d = parseDiff(text);
    expect(d.hunks).toEqual([]);
    expect(d.binary).toBe(false);
  });

  it("attaches the no-newline marker to the preceding line", () => {
    const text = [
      "@@ -1,1 +1,1 @@",
      "-old",
      "+new without newline",
      "\\ No newline at end of file",
      ""
    ].join("\n");
    const d = parseDiff(text);
    const lines = d.hunks[0].lines;
    expect(lines).toHaveLength(2);
    expect(lines[1].noNewline).toBe(true);
    expect(lines[0].noNewline).toBeUndefined();
  });

  it("flags binary diffs and drops hunks", () => {
    const text = [
      "diff --git a/img.png b/img.png",
      "index aaaa..bbbb 100644",
      "Binary files a/img.png and b/img.png differ",
      ""
    ].join("\n");
    const d = parseDiff(text);
    expect(d.binary).toBe(true);
    expect(d.hunks).toEqual([]);
  });

  it("handles a mode-change-only diff without crashing", () => {
    const text = [
      "diff --git a/run.sh b/run.sh",
      "old mode 100644",
      "new mode 100755",
      ""
    ].join("\n");
    const d = parseDiff(text);
    expect(d.hunks).toEqual([]);
    expect(d.binary).toBe(false);
  });

  it("truncates rendering past the line cap but keeps exact counts", () => {
    const many = ["@@ -1,9 +1,9 @@"];
    for (let i = 0; i < 20; i++) many.push(`+line ${i}`);
    many.push("-gone");
    const d = parseDiff(many.join("\n"), 10);
    expect(d.truncated).toBe(true);
    // 1 hunk header + 9 lines hit the cap of 10 rendered lines...
    expect(d.hunks[0].lines).toHaveLength(9);
    // ...but the +/− totals cover the WHOLE diff, not just the rendered
    // part — the header stat must not understate a truncated change.
    expect(d.additions).toBe(20);
    expect(d.deletions).toBe(1);
  });

  it("keeps counting across hunks that fall entirely past the cap", () => {
    const text = [
      "@@ -1,2 +1,2 @@",
      "+a",
      "+b",
      "@@ -10,2 +10,2 @@",
      "+c",
      "-d",
      ""
    ].join("\n");
    const d = parseDiff(text, 3);
    expect(d.truncated).toBe(true);
    expect(d.hunks).toHaveLength(1);
    expect(d.additions).toBe(3);
    expect(d.deletions).toBe(1);
  });

  it("parses --no-index output for an untracked file as all-added", () => {
    const text = [
      "diff --git a/dev/null b/scratch.md",
      "new file mode 100644",
      "index 0000000..e69de29",
      "--- /dev/null",
      "+++ b/scratch.md",
      "@@ -0,0 +1,2 @@",
      "+an idea",
      "+another idea",
      ""
    ].join("\n");
    const d = parseDiff(text);
    expect(d.additions).toBe(2);
    expect(d.deletions).toBe(0);
    expect(d.hunks[0].lines.every((l) => l.kind === "add")).toBe(true);
  });

  it("treats empty input as an empty diff", () => {
    const d = parseDiff("");
    expect(d.hunks).toEqual([]);
    expect(d.binary).toBe(false);
    expect(d.truncated).toBe(false);
  });
});

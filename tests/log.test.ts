import { describe, expect, it } from "vitest";
import {
  Commit,
  HISTORY_PAGE_SIZE,
  absoluteTime,
  isEmptyHistoryMessage,
  logArgs,
  mergeCommits,
  nextPageAnchor,
  parseLog,
  parseNameStatus,
  parseRevList,
  relativeTime
} from "../src/log";

const FS = "\x1f";
const RS = "\x1e";

function record(
  sha: string,
  shortSha: string,
  author: string,
  at: string,
  subject: string
): string {
  return [sha, shortSha, author, at, subject].join(FS) + RS + "\n";
}

describe("logArgs", () => {
  it("builds the first page from bare git log", () => {
    expect(logArgs(100)).toEqual([
      "log",
      `--format=%H${FS}%h${FS}%an${FS}%at${FS}%s${RS}`,
      "-n",
      "100"
    ]);
  });

  it("has no --skip and no revision on the first page (bare git log = HEAD)", () => {
    expect(logArgs(100).some((a) => a.startsWith("--skip"))).toBe(false);
    expect(logArgs(1)).toEqual([
      "log",
      `--format=%H${FS}%h${FS}%an${FS}%at${FS}%s${RS}`,
      "-n",
      "1"
    ]);
  });

  it("anchors later pages at the page-1 tip sha with a growing skip", () => {
    // Pinned: pages re-walk the ANCHOR's history — never a bare --skip=N
    // (HEAD moves) and never an oldest-loaded-sha cursor (walks only that
    // commit's own ancestors, dropping merged side-branch commits — the
    // round-1 blocker).
    const args = logArgs(HISTORY_PAGE_SIZE, { tip: "abc123", skip: 200 });
    expect(args.slice(-3)).toEqual(["100", "--skip=200", "abc123"]);
  });
});

describe("nextPageAnchor", () => {
  it("targets the anchor with skip = loaded count", () => {
    expect(nextPageAnchor("abc123", 200)).toEqual({
      tip: "abc123",
      skip: 200
    });
  });

  it("returns null when no anchor or nothing loaded (start over instead)", () => {
    expect(nextPageAnchor(null, 200)).toBeNull();
    expect(nextPageAnchor("abc123", 0)).toBeNull();
  });
});

describe("parseLog", () => {
  it("parses a normal multi-record page", () => {
    const out =
      record("a".repeat(40), "aaaaaaa", "David Butler", "1753790000", "one") +
      record("b".repeat(40), "bbbbbbb", "Ada Lovelace", "1753780000", "two");
    expect(parseLog(out)).toEqual([
      {
        sha: "a".repeat(40),
        shortSha: "aaaaaaa",
        author: "David Butler",
        timestamp: 1753790000,
        subject: "one"
      },
      {
        sha: "b".repeat(40),
        shortSha: "bbbbbbb",
        author: "Ada Lovelace",
        timestamp: 1753780000,
        subject: "two"
      }
    ]);
  });

  it("passes subjects through verbatim (quotes, arrows, emoji, dashes)", () => {
    const subject = `--force "quoted" → révisé 🚀 -m`;
    const out = record("c".repeat(40), "ccccccc", "A", "1", subject);
    expect(parseLog(out)[0].subject).toBe(subject);
  });

  it("returns [] for empty output and tolerates trailing separators", () => {
    expect(parseLog("")).toEqual([]);
    expect(parseLog("\n")).toEqual([]);
    const out = record("d".repeat(40), "ddddddd", "A", "2", "s") + "\n";
    expect(parseLog(out)).toHaveLength(1);
  });

  it("skips malformed records without failing the page, but counts them", async () => {
    const { parseLogPage } = await import("../src/log");
    const good = record("e".repeat(40), "eeeeeee", "A", "3", "kept");
    const badFieldCount = `onlyone${RS}\n`;
    const emptySha = record("", "x", "A", "4", "dropped");
    const page = parseLogPage(badFieldCount + good + emptySha);
    expect(page.commits).toHaveLength(1);
    expect(page.commits[0].subject).toBe("kept");
    expect(page.records).toBe(3);
  });

  it("folds separator bytes in a subject back together and never ends the page early", async () => {
    const { parseLogPage } = await import("../src/log");
    // A subject legally containing the field separator (git does NOT
    // strip control bytes from %s — review R2 finding 9): the extras
    // fold back into the subject.
    const evil = record("a".repeat(40), "aaaaaaa", "A", "5", `weird${FS}subject`);
    const good = record("b".repeat(40), "bbbbbbb", "B", "6", "fine");
    const page = parseLogPage(evil + good);
    expect(page.records).toBe(2);
    expect(page.commits).toHaveLength(2);
    expect(page.commits[0].subject).toBe(`weird${FS}subject`);
    // A subject containing the RECORD separator splits into a mangled
    // tail record: the tail is dropped but COUNTED, so end-of-history
    // detection (records < limit) can never latch early because of it.
    const split = record("c".repeat(40), "ccccccc", "C", "7", `head${RS}tail`);
    const page2 = parseLogPage(split + good);
    expect(page2.records).toBe(3);
    expect(page2.commits).toHaveLength(2);
    expect(page2.commits[0].subject).toBe("head");
  });

  it("degrades a non-numeric timestamp to 0", () => {
    const out = record("f".repeat(40), "fffffff", "A", "notanumber", "s");
    expect(parseLog(out)[0].timestamp).toBe(0);
  });
});

describe("mergeCommits", () => {
  const mk = (sha: string): Commit => ({
    sha,
    shortSha: sha.slice(0, 7),
    author: "A",
    timestamp: 1,
    subject: "s"
  });

  it("appends fresh commits in order and dedupes by sha", () => {
    const existing = [mk("a".repeat(40)), mk("b".repeat(40))];
    const page = [mk("b".repeat(40)), mk("c".repeat(40))];
    const merged = mergeCommits(existing, page);
    expect(merged.map((c) => c.sha)).toEqual([
      "a".repeat(40),
      "b".repeat(40),
      "c".repeat(40)
    ]);
  });

  it("returns the existing array unchanged when nothing is fresh", () => {
    const existing = [mk("a".repeat(40))];
    expect(mergeCommits(existing, [mk("a".repeat(40))])).toBe(existing);
  });
});

describe("parseNameStatus", () => {
  it("parses single-path records", () => {
    const out = ["M", "notes/a.md", "A", "b.md", "D", "old.md", "T", "l"].join(
      "\0"
    ) + "\0";
    expect(parseNameStatus(out)).toEqual([
      { kind: "modified", path: "notes/a.md" },
      { kind: "added", path: "b.md" },
      { kind: "deleted", path: "old.md" },
      { kind: "typechange", path: "l" }
    ]);
  });

  it("parses renames and copies as origPath → path", () => {
    const out = ["R100", "old/name.md", "new/name.md", "C75", "src.md", "copy.md"].join("\0") + "\0";
    expect(parseNameStatus(out)).toEqual([
      { kind: "renamed", path: "new/name.md", origPath: "old/name.md" },
      { kind: "copied", path: "copy.md", origPath: "src.md" }
    ]);
  });

  it("degrades an unknown status letter to modified", () => {
    const out = ["X", "weird.md"].join("\0") + "\0";
    expect(parseNameStatus(out)).toEqual([
      { kind: "modified", path: "weird.md" }
    ]);
  });

  it("handles empty output and a truncated trailing record", () => {
    expect(parseNameStatus("")).toEqual([]);
    // Status token with no following path: stop rather than invent a row.
    expect(parseNameStatus("M")).toEqual([]);
  });

  it("tolerates a leading newline before the first status token", () => {
    expect(parseNameStatus("\nM\0notes/a.md\0")).toEqual([
      { kind: "modified", path: "notes/a.md" }
    ]);
  });
});

describe("parseRevList", () => {
  it("splits shas on whitespace into a set", () => {
    const set = parseRevList(`${"a".repeat(40)}\n${"b".repeat(40)}\n`);
    expect(set.has("a".repeat(40))).toBe(true);
    expect(set.has("b".repeat(40))).toBe(true);
    expect(set.size).toBe(2);
  });

  it("returns an empty set for empty output", () => {
    expect(parseRevList("").size).toBe(0);
    expect(parseRevList("\n").size).toBe(0);
  });
});

describe("isEmptyHistoryMessage", () => {
  it("recognizes the unborn-branch and unknown-revision texts", () => {
    expect(
      isEmptyHistoryMessage(
        "fatal: your current branch 'main' does not have any commits yet"
      )
    ).toBe(true);
    expect(isEmptyHistoryMessage("fatal: bad default revision 'HEAD'")).toBe(
      true
    );
    expect(
      isEmptyHistoryMessage(
        "fatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree."
      )
    ).toBe(true);
  });

  it("does not swallow real errors", () => {
    expect(isEmptyHistoryMessage("fatal: not a git repository")).toBe(false);
    expect(isEmptyHistoryMessage("git binary not found on PATH")).toBe(false);
  });
});

describe("relativeTime", () => {
  const now = 1753790000;

  it("formats each band with a fixed clock", () => {
    expect(relativeTime(now - 5, now)).toBe("now");
    expect(relativeTime(now - 90, now)).toBe("1m");
    expect(relativeTime(now - 3 * 3600 - 10, now)).toBe("3h");
    expect(relativeTime(now - 12 * 86400, now)).toBe("12d");
  });

  it("falls through to an absolute date past ~30 days", () => {
    const old = now - 60 * 86400;
    expect(relativeTime(old, now)).toMatch(/^[A-Z][a-z]{2} \d{1,2}$/);
    const lastYear = now - 400 * 86400;
    expect(relativeTime(lastYear, now)).toMatch(/^[A-Z][a-z]{2} \d{1,2}, \d{4}$/);
  });

  it("clamps future skew to now", () => {
    expect(relativeTime(now + 500, now)).toBe("now");
  });
});

describe("absoluteTime", () => {
  it("formats noon/midnight edges in 12h time", () => {
    expect(absoluteTime(new Date(2026, 6, 29, 0, 5))).toBe(
      "Jul 29, 2026, 12:05 AM"
    );
    expect(absoluteTime(new Date(2026, 6, 29, 12, 0))).toBe(
      "Jul 29, 2026, 12:00 PM"
    );
    expect(absoluteTime(new Date(2026, 2, 6, 8, 12))).toBe(
      "Mar 6, 2026, 8:12 AM"
    );
  });
});

/**
 * Pure parser for unified diff text (`git diff` output for one file) into a
 * renderable hunk/line model. No git or diff library — the format is
 * stable and small, and the view needs only line kinds, not patching.
 */

export type DiffLineKind = "context" | "add" | "del";

export interface DiffLine {
  kind: DiffLineKind;
  /** Line content WITHOUT the leading +/-/space marker. */
  text: string;
  /** Set when git flagged this line with "\ No newline at end of file". */
  noNewline?: boolean;
  /**
   * Word-level highlighting, set only by `annotateWordDiff` (word-diff.ts)
   * on a removed/added line paired with its replacement. The texts
   * concatenate to exactly `text`. Absent means render the line whole.
   */
  segments?: DiffSegment[];
}

/** A stretch of one diff line, and whether it is part of the edit. */
export interface DiffSegment {
  text: string;
  changed: boolean;
}

export interface DiffHunk {
  /** The full `@@ -a,b +c,d @@ ...` header, preserved verbatim. */
  header: string;
  lines: DiffLine[];
}

export interface ParsedDiff {
  binary: boolean;
  hunks: DiffHunk[];
  /** True when parsing stopped at the line cap; the tail was dropped. */
  truncated: boolean;
  additions: number;
  deletions: number;
}

/**
 * Rendered-line cap. A lockfile churn or vendored blob must not freeze the
 * pane building tens of thousands of DOM rows; past the cap the parser
 * stops and the view shows a truncation notice.
 */
export const DIFF_LINE_CAP = 5000;

export function parseDiff(text: string, maxLines = DIFF_LINE_CAP): ParsedDiff {
  const result: ParsedDiff = {
    binary: false,
    hunks: [],
    truncated: false,
    additions: 0,
    deletions: 0
  };

  // `hunk` is null past the cap; `inHunk` still tracks structure so the
  // +/− totals stay exact — only RENDERING is capped, or the header stat
  // would silently understate the change right when the truncation notice
  // appears (review R1).
  let hunk: DiffHunk | null = null;
  let inHunk = false;
  let rendered = 0;

  // Drop the artifact of the terminating newline, not a real (empty) line.
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  for (const raw of lines) {
    if (raw.startsWith("Binary files ") || raw.startsWith("GIT binary patch")) {
      result.binary = true;
      result.hunks = [];
      return result;
    }

    if (raw.startsWith("@@")) {
      inHunk = true;
      if (rendered < maxLines) {
        hunk = { header: raw, lines: [] };
        result.hunks.push(hunk);
        rendered++;
      } else {
        result.truncated = true;
        hunk = null;
      }
      continue;
    }

    if (!inHunk) continue; // file headers: diff --git, index, ---, +++, modes

    if (raw.startsWith("\\")) {
      // "\ No newline at end of file" annotates the PRECEDING line.
      const last = hunk?.lines[hunk.lines.length - 1];
      if (last) last.noNewline = true;
      continue;
    }

    let kind: DiffLineKind;
    if (raw.startsWith("+")) kind = "add";
    else if (raw.startsWith("-")) kind = "del";
    else if (raw.startsWith(" ") || raw === "") kind = "context";
    else continue; // any other header-ish line between hunks

    if (kind === "add") result.additions++;
    if (kind === "del") result.deletions++;

    if (hunk && rendered < maxLines) {
      hunk.lines.push({ kind, text: raw.slice(1) });
      rendered++;
    } else {
      result.truncated = true;
      hunk = null;
    }
  }

  return result;
}

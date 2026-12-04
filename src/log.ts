/**
 * Pure log-side model for the History tab
 * (CR-2026-07-29-git-commit-history): the `git log` argv builder and its
 * parser, the commit-detail parsers (message, name-status file list,
 * unpushed set), the row time formatter, and the page bookkeeping.
 * Nothing here touches Node or the DOM; the view supplies execution.
 */

export interface Commit {
  sha: string;
  shortSha: string;
  author: string;
  /** Author time as unix seconds (git %at). */
  timestamp: number;
  subject: string;
}

/** A file changed by a commit, from `--name-status` (read-only lens). */
export interface CommitFile {
  path: string;
  /** Present on renames/copies: the path the content came from. */
  origPath?: string;
  kind:
    | "added"
    | "modified"
    | "deleted"
    | "renamed"
    | "copied"
    | "typechange";
}

export const HISTORY_PAGE_SIZE = 100;

/**
 * Field/record separators for the log format. Git does NOT strip these
 * from author names or subjects (verified live, review R2 finding 9) —
 * a subject can legally contain either byte — so the parser is
 * defensive instead: extra field separators fold back into the subject
 * (the last field), and the page accounting counts raw records, never
 * parsed commits, so a hostile record can only mangle its own row —
 * never end pagination early and hide older history.
 */
const FIELD_SEP = "";
const RECORD_SEP = "";
const LOG_FORMAT = `%H${FIELD_SEP}%h${FIELD_SEP}%an${FIELD_SEP}%at${FIELD_SEP}%s${RECORD_SEP}`;

/** A later page's window: skip `skip` commits of `tip`'s history. */
export interface PageAnchor {
  /** The first-loaded tip sha — every page walks THIS commit's history. */
  tip: string;
  /** How many commits are already loaded from that traversal. */
  skip: number;
}

/**
 * First page: bare `git log` — the checked-out branch's history (D2),
 * exactly what `git log` prints in a terminal, and on an unborn branch it
 * fails with git's own "does not have any commits yet", which the view
 * maps to the "No commits yet" empty state.
 *
 * Subsequent pages re-walk from the ANCHOR — the immutable sha page 1
 * started at — with `--skip=<loaded>`, never from a bare `--skip=N`
 * (HEAD moves; the window would shift when a commit lands mid-scroll,
 * duplicating or dropping rows) and never from the oldest loaded sha
 * (an "oldest-commit cursor" walks only that commit's OWN ancestors,
 * silently dropping merged side-branch commits that fall past a page
 * boundary — review R1 finding 1, measured live: 51 of 476 commits
 * missing on this repo). A pinned sha cannot move, and its traversal is
 * identical to page 1's, so `--skip` counts against a stable sequence.
 */
export function logArgs(limit: number, anchor?: PageAnchor): string[] {
  const args = ["log", `--format=${LOG_FORMAT}`, "-n", String(limit)];
  if (anchor !== undefined) args.push(`--skip=${anchor.skip}`, anchor.tip);
  return args;
}

/**
 * The anchor for the next page given what is loaded, or null when no
 * further page can be requested (nothing loaded yet, or the anchor is
 * unknown because the list predates one — both mean "start over with a
 * first page instead").
 */
export function nextPageAnchor(
  anchor: string | null,
  loadedCount: number
): PageAnchor | null {
  if (anchor === null || loadedCount === 0) return null;
  return { tip: anchor, skip: loadedCount };
}

export interface LogPage {
  commits: Commit[];
  /**
   * RAW record count, including records too malformed to yield a
   * commit. End-of-history detection MUST compare THIS against the
   * requested limit: comparing parsed commits would read a page with
   * one mangled record as "short" and latch historyEnd, silently
   * hiding all older history (review R2 finding 9).
   */
  records: number;
}

/**
 * Parse one `git log --format` page. Records are separated by
 * RECORD_SEP (git additionally inserts a newline between records, which
 * is stripped). A subject containing FIELD_SEP inflates the field count
 * — the extras fold back into the subject, since %s is the only
 * free-text field in trailing position. A record still malformed after
 * that (fewer than 5 fields — e.g. the tail of a subject containing
 * RECORD_SEP — or an empty sha) is skipped but COUNTED, so one anomaly
 * mangles at most its own row. Empty output (unborn probe, end of
 * history) yields no commits and no records.
 */
export function parseLogPage(stdout: string): LogPage {
  const commits: Commit[] = [];
  let records = 0;
  for (const raw of stdout.split(RECORD_SEP)) {
    const record = raw.replace(/^\n+/, "");
    if (record.trim() === "") continue;
    records++;
    const fields = record.split(FIELD_SEP);
    if (fields.length < 5) continue;
    const [sha, shortSha, author, at] = fields;
    const subject = fields.slice(4).join(FIELD_SEP);
    if (sha === "") continue;
    const timestamp = Number.parseInt(at, 10);
    commits.push({
      sha,
      shortSha,
      author,
      timestamp: Number.isFinite(timestamp) ? timestamp : 0,
      subject
    });
  }
  return { commits, records };
}

/** The commits alone — for the tip probe and other single-shot reads. */
export function parseLog(stdout: string): Commit[] {
  return parseLogPage(stdout).commits;
}

/**
 * Append a page to the loaded list, deduplicating by sha. The anchor
 * scheme makes overlap impossible in the steady state; the dedupe is a
 * cheap invariant for the race the tip-change reset already handles
 * (a commit landing between two page loads).
 */
export function mergeCommits(existing: Commit[], page: Commit[]): Commit[] {
  const seen = new Set(existing.map((c) => c.sha));
  const fresh = page.filter((c) => !seen.has(c.sha));
  return fresh.length === 0 ? existing : [...existing, ...fresh];
}

/**
 * Full message for the selected commit: `git show -s --format=%B` emits
 * subject + body verbatim. Kept out of the list format on purpose — the
 * list stays one bounded line per commit; the body loads per selection.
 */
export function showMessage(stdout: string): string {
  return stdout.replace(/\n+$/, "");
}

const NAME_STATUS_KIND: Record<string, CommitFile["kind"]> = {
  M: "modified",
  A: "added",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "typechange"
};

/**
 * Parse `--name-status -z` output for one commit. NUL-separated tokens:
 * a status token (`M`, `A`, `D`, `T`, or `R<score>`/`C<score>`) followed
 * by one path — or two for renames/copies (source, then destination;
 * surfaced as origPath → path, matching the status model). An unknown
 * status letter degrades to "modified" (same posture as the status
 * parser); a trailing empty token from the final NUL is ignored.
 */
export function parseNameStatus(stdout: string): CommitFile[] {
  const tokens = stdout.split("\0");
  if (tokens.length > 0 && tokens[tokens.length - 1] === "") tokens.pop();
  const files: CommitFile[] = [];
  let i = 0;
  while (i < tokens.length) {
    // `git show` may prefix the block with a blank line from the empty
    // --format; skip stray empties between records defensively.
    const status = tokens[i].replace(/^\n+/, "");
    i++;
    if (status === "") continue;
    const letter = status[0];
    const kind = NAME_STATUS_KIND[letter] ?? "modified";
    const twoPath = letter === "R" || letter === "C";
    const first = tokens[i];
    const second = twoPath ? tokens[i + 1] : undefined;
    i += twoPath ? 2 : 1;
    if (first === undefined || (twoPath && second === undefined)) break;
    if (twoPath) {
      files.push({ kind, path: second!, origPath: first });
    } else {
      files.push({ kind, path: first });
    }
  }
  return files;
}

/** Parse `git rev-list` output into the unpushed-sha set (D3). */
export function parseRevList(stdout: string): Set<string> {
  return new Set(stdout.split(/\s+/).filter((s) => s !== ""));
}

/**
 * Does this `git log` failure mean "there is no history yet" rather than
 * a real error? Covers the unborn-branch texts git emits for a bare
 * `git log` ("does not have any commits yet") and for explicit revisions
 * ("bad default revision", "unknown revision").
 */
export function isEmptyHistoryMessage(message: string): boolean {
  return (
    message.includes("does not have any commits yet") ||
    message.includes("bad default revision") ||
    message.includes("unknown revision")
  );
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec"
];

const MINUTE = 60;
const HOUR = 3600;
const DAY = 86400;

/**
 * Compact age for a commit row: "now", "5m", "3h", "12d", then an
 * absolute "Mar 6" / "Mar 6, 2025" past ~30 days. Both arguments are
 * unix seconds so the formatter stays clock-free and testable; clock
 * skew (a commit "from the future") clamps to "now" rather than
 * rendering a negative age.
 */
export function relativeTime(thenSecs: number, nowSecs: number): string {
  const delta = nowSecs - thenSecs;
  if (delta < MINUTE) return "now";
  if (delta < HOUR) return `${Math.floor(delta / MINUTE)}m`;
  if (delta < DAY) return `${Math.floor(delta / HOUR)}h`;
  if (delta < 30 * DAY) return `${Math.floor(delta / DAY)}d`;
  // Local-time parts, matching absoluteTime: the row label and its own
  // tooltip must never disagree about which calendar day a commit is.
  const then = new Date(thenSecs * 1000);
  const now = new Date(nowSecs * 1000);
  const label = `${MONTHS[then.getMonth()]} ${then.getDate()}`;
  return then.getFullYear() === now.getFullYear()
    ? label
    : `${label}, ${then.getFullYear()}`;
}

/**
 * Full timestamp for the message pane's meta line ("Jul 29, 2026, 8:12
 * AM"), UTC-agnostic: rendered from the local-time parts of the Date the
 * view constructs. Extracted here so it stays testable against fixed
 * instants.
 */
export function absoluteTime(d: Date): string {
  const hours24 = d.getHours();
  const hours = hours24 % 12 === 0 ? 12 : hours24 % 12;
  const minutes = String(d.getMinutes()).padStart(2, "0");
  const ampm = hours24 < 12 ? "AM" : "PM";
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}, ${hours}:${minutes} ${ampm}`;
}

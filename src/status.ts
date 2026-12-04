/**
 * Pure parser for `git status --porcelain=v2 --branch -z` output.
 *
 * Porcelain v2 with NUL termination is the only status format that is
 * simultaneously stable across git versions and unambiguous for paths
 * containing spaces or newlines (no C-quoting to undo). Record shapes:
 *
 *   # <header key> <value...>          branch.head, branch.oid, ...
 *   1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
 *   2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path> NUL <origPath>
 *   u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
 *   ? <path>
 *   ! <path>
 *
 * X is the staged (index) side, Y the unstaged (worktree) side; `.` means
 * unchanged on that side. One physical entry can therefore yield BOTH a
 * staged and an unstaged FileChange (e.g. XY = MM), mirroring how
 * Sourcetree lists such a file in both panes.
 */

export type ChangeKind =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "typechange"
  | "untracked"
  | "conflicted";

export type ChangeArea = "staged" | "unstaged" | "untracked" | "conflicted";

export interface FileChange {
  path: string;
  /** Present on renames/copies: the path the content came from. */
  origPath?: string;
  kind: ChangeKind;
  area: ChangeArea;
}

export interface GitStatus {
  /** Branch name, "(detached)" for a detached HEAD, null if not reported. */
  branch: string | null;
  /**
   * The configured upstream (`# branch.upstream origin/main`), null when
   * none is set — in which case Push is disabled rather than the plugin
   * setting one (CR-2026-07-22-git-commit-push non-goal).
   */
  upstream: string | null;
  /**
   * Commits ahead of / behind the upstream (`# branch.ab +A -B`), or null
   * when git did not report it. Null with an upstream SET is the
   * "upstream gone" state (remote branch deleted after a merge): git
   * emits branch.upstream but no branch.ab there, and a bare `git push`
   * would succeed and recreate the branch — so null must stay
   * distinguishable from "+0 -0" in-sync (review R1 finding 1).
   * `behind` is display-only awareness — pull is out of scope.
   */
  ab: { ahead: number; behind: number } | null;
  staged: FileChange[];
  unstaged: FileChange[];
  untracked: FileChange[];
  conflicted: FileChange[];
}

export type StatusParseResult =
  | { ok: true; status: GitStatus }
  | { ok: false; error: string };

const KIND_BY_CODE: Record<string, ChangeKind> = {
  M: "modified",
  A: "added",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "typechange"
};

/**
 * Unknown codes degrade to "modified" rather than failing the whole parse:
 * a future git adding a code must not blank the pane, and "something
 * changed here" is the honest fallback reading.
 */
function kindFromCode(code: string): ChangeKind {
  return KIND_BY_CODE[code] ?? "modified";
}

/**
 * Split off the first `n` space-separated fields; the remainder (which may
 * itself contain spaces) is returned as the final element. Returns null if
 * fewer than n+1 pieces exist — a malformed record.
 */
function splitFields(record: string, n: number): string[] | null {
  const fields: string[] = [];
  let rest = record;
  for (let i = 0; i < n; i++) {
    const cut = rest.indexOf(" ");
    if (cut < 0) return null;
    fields.push(rest.slice(0, cut));
    rest = rest.slice(cut + 1);
  }
  if (rest.length === 0) return null;
  fields.push(rest);
  return fields;
}

export function parseStatus(text: string): StatusParseResult {
  const status: GitStatus = {
    branch: null,
    upstream: null,
    ab: null,
    staged: [],
    unstaged: [],
    untracked: [],
    conflicted: []
  };

  // -z terminates every record with NUL, so a trailing empty token is
  // expected; interior empty tokens are not (only rename records carry a
  // second NUL-separated field, consumed explicitly below).
  const tokens = text.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const record = tokens[i];
    i++;
    if (record === "") continue;

    if (record.startsWith("# ")) {
      const header = splitFields(record.slice(2), 1);
      if (header && header[0] === "branch.head") {
        status.branch = header[1];
      } else if (header && header[0] === "branch.upstream") {
        status.upstream = header[1];
      } else if (header && header[0] === "branch.ab") {
        // "+A -B", both always present. A malformed value stays null —
        // indistinguishable from ab-absent, which errs toward enabling a
        // bare push (exactly what git itself would do) rather than
        // claiming a sync state we could not read.
        const ab = /^\+(\d+) -(\d+)$/.exec(header[1]);
        if (ab) {
          status.ab = { ahead: Number(ab[1]), behind: Number(ab[2]) };
        }
      }
      continue;
    }

    if (record.startsWith("1 ")) {
      const fields = splitFields(record.slice(2), 7);
      if (!fields) return { ok: false, error: `malformed record: ${record}` };
      const xy = fields[0];
      const path = fields[7];
      pushSides(status, xy, path, undefined);
      continue;
    }

    if (record.startsWith("2 ")) {
      const fields = splitFields(record.slice(2), 8);
      if (!fields) return { ok: false, error: `malformed record: ${record}` };
      const xy = fields[0];
      const path = fields[8];
      const origPath = tokens[i];
      if (origPath === undefined || origPath === "") {
        return { ok: false, error: `rename record missing origin: ${record}` };
      }
      i++;
      pushSides(status, xy, path, origPath);
      continue;
    }

    if (record.startsWith("u ")) {
      const fields = splitFields(record.slice(2), 9);
      if (!fields) return { ok: false, error: `malformed record: ${record}` };
      status.conflicted.push({
        path: fields[9],
        kind: "conflicted",
        area: "conflicted"
      });
      continue;
    }

    if (record.startsWith("? ")) {
      status.untracked.push({
        path: record.slice(2),
        kind: "untracked",
        area: "untracked"
      });
      continue;
    }

    if (record.startsWith("! ")) continue;

    return { ok: false, error: `unrecognized record: ${record}` };
  }

  return { ok: true, status };
}

function pushSides(
  status: GitStatus,
  xy: string,
  path: string,
  origPath: string | undefined
): void {
  if (xy.length !== 2) return;
  const x = xy[0];
  const y = xy[1];
  if (x !== ".") {
    status.staged.push({
      path,
      ...(origPath !== undefined ? { origPath } : {}),
      kind: kindFromCode(x),
      area: "staged"
    });
  }
  if (y !== ".") {
    // A worktree-side rename cannot exist (git only detects renames via the
    // index), so origPath stays on the staged entry alone.
    status.unstaged.push({
      path,
      kind: kindFromCode(y),
      area: "unstaged"
    });
  }
}

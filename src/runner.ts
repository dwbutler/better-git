/**
 * The module that executes git. Spawns the system `git` binary via
 * execFile (argv array, never a shell, so no quoting/injection surface;
 * paths additionally ride behind `--`, built in commands.ts). Desktop-only
 * by manifest, so Node's modules are imported directly (esbuild leaves
 * them external; the host supplies them). watcher.ts and view.ts also
 * touch Node, but only for fs.watch, filesystem checks, path joins and
 * the platform check — git runs nowhere but here.
 */

import { execFile } from "node:child_process";
import process from "node:process";
import { EMPTY_VALUE_ENV } from "./commands";

export type GitErrorKind =
  | "git_missing"
  | "not_a_repo"
  | "timeout"
  | "output_cap"
  | "failed";

export type GitResult =
  | { ok: true; stdout: string }
  | {
      ok: false;
      kind: GitErrorKind;
      message: string;
      /** Numeric status only when git started and exited normally. */
      exitCode: number | null;
    };

interface ExecFailure {
  code?: string | number | null;
  killed?: boolean;
  signal?: string | null;
  message?: string;
}

/**
 * Pure classifier for a failed execFile call, exported for tests. `code` on
 * the error is the spawn errno (string, e.g. "ENOENT") when the process
 * never ran, and the numeric exit code when it ran and failed.
 */
export function classifyGitFailure(
  err: ExecFailure,
  stderr: string
): { kind: GitErrorKind; message: string; exitCode: number | null } {
  const exitCode = typeof err.code === "number" ? err.code : null;
  if (err.code === "ENOENT") {
    return {
      kind: "git_missing",
      message: "git binary not found on PATH",
      exitCode
    };
  }
  if (err.killed || err.signal === "SIGTERM") {
    return { kind: "timeout", message: "git command timed out", exitCode };
  }
  if (typeof err.message === "string" && err.message.includes("maxBuffer")) {
    return {
      kind: "output_cap",
      message: "git output exceeded the size cap",
      exitCode
    };
  }
  if (stderr.toLowerCase().includes("not a git repository")) {
    return { kind: "not_a_repo", message: stderr.trim(), exitCode };
  }
  return {
    kind: "failed",
    message: stderr.trim() || err.message || "git command failed",
    exitCode
  };
}

/**
 * Does this failure message look like `restore --staged` on an unborn
 * branch (no commits yet)?
 *
 * **The quoting varies by git version and BOTH spellings are live.** git
 * 2.54 (Apple Git-157) emits `fatal: could not resolve 'HEAD'`; earlier
 * versions emit it unquoted, `fatal: could not resolve HEAD`. Matching
 * only the unquoted form silently disabled the fallback here when git
 * was upgraded under it, so do not "simplify" this back to one literal —
 * dropping either spelling trades one broken git for another.
 *
 * Still deliberately narrow: the quoting is the ONLY thing optional, and
 * `HEAD` must be the whole of what git could not resolve, so the
 * unknown-revision text `git reset HEAD <path>` produces on an unborn
 * branch (`fatal: ambiguous argument 'HEAD': …`) does not match. The
 * narrowness is affordable because the caller uses this only as a hint:
 * the fallback additionally CONFIRMS unborn-ness with a
 * `rev-parse --verify HEAD` probe before switching to `rm --cached`,
 * which on a born branch would stage a deletion.
 * The probe, not this string, is what makes the fallback safe.
 */
const UNBORN_HEAD_RE = /could not resolve ('HEAD'|HEAD)(?=\s|$)/;

export function isUnbornHeadMessage(message: string): boolean {
  return UNBORN_HEAD_RE.test(message);
}

const TIMEOUT_MS = 15_000;
/**
 * Commit and push get their own budget: 15s is sized for local status/
 * diff reads, but a push moves packs over a network and a commit can sit
 * behind slow hooks or a GPG pinentry — SIGTERM-killing those at 15s
 * reports failure for work that may have succeeded. Two minutes is
 * generous without letting a truly wedged command hold the write queue
 * forever.
 */
export const SLOW_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 32 * 1024 * 1024;

export class GitRunner {
  constructor(private cwd: string) {}

  /**
   * Run git with the given argv. `okExitCodes` admits non-zero exits that
   * are answers rather than failures (`diff --no-index` exits 1 when the
   * inputs differ — which is the expected result for untracked-file
   * diffs).
   */
  run(
    args: string[],
    okExitCodes: number[] = [0],
    timeoutMs: number = TIMEOUT_MS
  ): Promise<GitResult> {
    return new Promise((resolve) => {
      execFile(
        "git",
        args,
        {
          cwd: this.cwd,
          timeout: timeoutMs,
          maxBuffer: MAX_BUFFER,
          env: {
            ...process.env,
            // Stable, untranslated output for the parsers; optional locks
            // off so status reads never contend with an agent's writes.
            LC_ALL: "C",
            GIT_OPTIONAL_LOCKS: "0",
            // Never prompt: with a controlling tty a credential-needing
            // push would block on /dev/tty until the timeout and surface
            // as a misleading "timed out". Disabled, git fails fast with
            // its own credential error, which the Notice shows verbatim.
            // The plugin never handles credentials — interactive auth
            // belongs in the user's terminal.
            GIT_TERMINAL_PROMPT: "0",
            // Paths coming back from `git status` are fed into add/restore/
            // diff as pathspecs, and pathspecs glob by default: with
            // `a[1].md` and `a1.md` both present, `add -- a[1].md` would
            // stage BOTH (verified live). Literal matching at the env
            // level covers every command in one place; `--no-index` args
            // are plain paths and unaffected.
            GIT_LITERAL_PATHSPECS: "1",
            // An empty value for `--config-env` to point at
            // (fastForwardArgs in commands.ts).
            [EMPTY_VALUE_ENV]: ""
          }
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ ok: true, stdout });
            return;
          }
          const failure = error as ExecFailure;
          if (
            typeof failure.code === "number" &&
            okExitCodes.includes(failure.code) &&
            !failure.killed
          ) {
            resolve({ ok: true, stdout });
            return;
          }
          resolve({ ok: false, ...classifyGitFailure(failure, stderr) });
        }
      );
    });
  }
}

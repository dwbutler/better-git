/**
 * Word-level highlighting for a parsed diff (CR-2026-10-14-git-word-diff).
 *
 * `git diff` says WHICH lines changed; on prose that is a whole paragraph
 * per line, so a one-word edit (`Martha` → `Marta` in a 1,200-character
 * paragraph) reads as one full red line and one full green line. This
 * pairs each removed line with the added line that replaced it, diffs the
 * pair by token, and records which stretches of each line actually
 * changed. Presentation only: the git call, the line model, the stats and
 * the truncation are untouched — a line this leaves alone renders exactly
 * as before.
 *
 * Pure, no diff library: a token LCS over two lines is small, and the caps
 * below keep it bounded.
 */

import type { DiffLine, DiffSegment, ParsedDiff } from "./diff";

/**
 * Below this, a pair is "mostly rewritten" and gets no highlighting: a
 * line marked everywhere is noisier than the plain line tint. Similarity
 * is 2 × unchanged characters ÷ (len A + len B). A starting value, tuned
 * by the manual smoke against real prose edits.
 */
export const WORD_DIFF_SIMILARITY_FLOOR = 0.5;

/**
 * Per-pair bound on tokens(A) × tokens(B) — the size of the LCS table, so
 * it bounds both time and memory. Spaces and punctuation are tokens too:
 * the motivating ~1,360-character paragraph is 523 tokens a side (~274k
 * cells), well inside; a minified blob is not.
 */
export const WORD_DIFF_CELL_CAP = 1_000_000;

/**
 * Per-diff bound on search work (Myers steps + table cells) across every
 * pair of one annotate call: the per-pair cap alone still lets 2,500
 * reordered paragraphs freeze the pane for ~5.5 s. Spent in pair order;
 * once a pair cannot be afforded, it and every later pair stay plain.
 *
 * Sized against two measured cases at the 5,000-line render cap: 2,500
 * paragraph pairs with three scattered edits spend ~1.5M in total (33×
 * headroom, nothing cut), while 2,500 reordered-word paragraphs spend
 * ~545k EACH and stop after ~90 of them, ~200 ms in.
 */
export const WORD_DIFF_BUDGET = 50_000_000;

/** Search work still allowed; markMiddle spends it, annotate shares it. */
export interface WorkBudget {
  remaining: number;
}

/**
 * One token is a word, a whitespace run, an emoji sequence, or a single
 * other character. Unicode-aware, so accented and non-Latin prose splits
 * on its words, not on its letters:
 *
 * - words carry combining marks (`\p{M}`), so a decomposed `né` stays one
 *   word instead of losing its accent to a separate token;
 * - an emoji with its modifiers, variation selectors and ZWJ joins, or a
 *   flag's pair of regional indicators, stays one token, so a highlight
 *   never cuts a family emoji or a flag in half;
 * - the final `\S` alternative takes anything else one code point at a
 *   time (the `u` flag keeps surrogate pairs whole), so the tokens of a
 *   line always concatenate back to the line.
 *
 * The leading ASCII-word alternative is the same word rule, only faster:
 * property classes are slow to match, and most words in most lines start
 * in ASCII. Once the cheap prefix matches, the optional group carries the
 * word on through any accented tail (`café`). It halves tokenizing time,
 * which dominates the annotation of a long paragraph.
 */
const TOKEN_RE =
  /[A-Za-z0-9_]+(?:[\p{L}\p{N}\p{M}_]+)?|\s+|[\p{L}\p{N}\p{M}_]+|\p{RI}{2}|\p{Extended_Pictographic}[\p{EMod}\p{M}]*(?:\u200D\p{Extended_Pictographic}[\p{EMod}\p{M}]*)*|\S\p{M}*/gu;

export function tokenize(text: string): string[] {
  return text.match(TOKEN_RE) ?? [];
}

const isSpace = (token: string) => /^\s/.test(token);

export interface WordDiff {
  a: DiffSegment[];
  b: DiffSegment[];
}

/**
 * Diff two lines by token. Returns each side as ordered segments whose
 * texts concatenate to exactly that side's line, or null when the pair
 * should stay plain: identical, too big ({@link WORD_DIFF_CELL_CAP}),
 * mostly rewritten ({@link WORD_DIFF_SIMILARITY_FLOOR}), or more search
 * than `budget` has left (spent as it goes; unlimited when absent).
 */
export function wordDiff(
  a: string,
  b: string,
  budget?: WorkBudget
): WordDiff | null {
  if (a === b) return null;
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.length * tb.length > WORD_DIFF_CELL_CAP) return null;

  // Similarity below the floor means fewer than this many unchanged
  // characters; markChanges uses it to give up early on a rewrite.
  const needed = (WORD_DIFF_SIMILARITY_FLOOR * (a.length + b.length)) / 2;
  const marks = markChanges(ta, tb, needed, budget);
  if (!marks) return null;
  const [changedA, changedB] = marks;

  // Similarity from the matched tokens, before the readability pass below
  // inflates the change: it measures the edit, not the highlight.
  let unchanged = 0;
  for (let i = 0; i < ta.length; i++) {
    if (!changedA[i]) unchanged += ta[i].length;
  }
  if ((2 * unchanged) / (a.length + b.length) < WORD_DIFF_SIMILARITY_FLOOR) {
    return null;
  }

  absorbWhitespace(ta, changedA);
  absorbWhitespace(tb, changedB);
  return { a: segments(ta, changedA), b: segments(tb, changedB) };
}

/**
 * Which tokens of each side fall outside a longest common subsequence of
 * the two — the edit. Exported for the optimality tests; `wordDiff` is the
 * entry point.
 *
 * Returns null, without searching, when the lines cannot share
 * `minUnchanged` characters (see markMiddle) — the caller's similarity
 * floor, so a rewrite costs a token count rather than an LCS. Also null
 * when the search would overrun `budget` (unlimited when absent).
 */
export function markChanges(
  ta: string[],
  tb: string[],
  minUnchanged = 0,
  budget?: WorkBudget
): [boolean[], boolean[]] | null {
  const changedA = new Array<boolean>(ta.length).fill(false);
  const changedB = new Array<boolean>(tb.length).fill(false);

  // A common prefix and suffix are always part of some LCS and never need
  // the search. For a one-word edit that is nearly the whole line.
  let start = 0;
  while (start < ta.length && start < tb.length && ta[start] === tb[start]) {
    start++;
  }
  let endA = ta.length;
  let endB = tb.length;
  while (endA > start && endB > start && ta[endA - 1] === tb[endB - 1]) {
    endA--;
    endB--;
  }
  let trimmed = 0;
  for (let i = 0; i < start; i++) trimmed += ta[i].length;
  for (let i = endA; i < ta.length; i++) trimmed += ta[i].length;
  const ok = markMiddle(
    ta,
    tb,
    start,
    endA,
    endB,
    minUnchanged - trimmed,
    budget,
    changedA,
    changedB
  );
  return ok ? [changedA, changedB] : null;
}

/**
 * Mark every token of the unmatched middle `[start, endA)` ×
 * `[start, endB)` that is not in a longest common subsequence as changed.
 *
 * Myers' O((n+m)·D) algorithm first: a prose edit is a handful of tokens
 * in a few hundred, so D is small and this is near-linear. Its cost grows
 * with D², though, and a heavy rewrite of a long line would outrun the
 * plain n·m table — so Myers gives up past that much work and the table
 * finishes the job. Either way the answer is an LCS, and the worst case is
 * about twice the table, which the cell cap already bounds.
 *
 * Tokens are interned to integers so both inner loops compare numbers.
 *
 * Before either, a cheap upper bound: no common subsequence can share
 * more characters than the two token multisets do. When even that falls
 * short of `minUnchanged`, the pair is known to be under the similarity
 * floor and the search is skipped (returns false, nothing marked). A
 * rewritten paragraph usually fails here — it shares its spaces and small
 * words, not its order — and is then as cheap as tokenizing it.
 */
function markMiddle(
  ta: string[],
  tb: string[],
  start: number,
  endA: number,
  endB: number,
  minUnchanged: number,
  budget: WorkBudget | undefined,
  changedA: boolean[],
  changedB: boolean[]
): boolean {
  const n = endA - start;
  const m = endB - start;
  if (n === 0 || m === 0) {
    if (minUnchanged > 0) return false;
    for (let i = start; i < endA; i++) changedA[i] = true;
    for (let j = start; j < endB; j++) changedB[j] = true;
    return true;
  }

  const ids = new Map<string, number>();
  const intern = (token: string) => {
    let id = ids.get(token);
    if (id === undefined) {
      id = ids.size;
      ids.set(token, id);
    }
    return id;
  };
  const a = new Int32Array(n);
  const b = new Int32Array(m);
  for (let i = 0; i < n; i++) a[i] = intern(ta[start + i]);
  for (let j = 0; j < m; j++) b[j] = intern(tb[start + j]);

  if (minUnchanged > 0) {
    const count = new Int32Array(ids.size);
    for (let i = 0; i < n; i++) count[a[i]]++;
    let shared = 0;
    for (let j = 0; j < m; j++) {
      if (count[b[j]] > 0) {
        count[b[j]]--;
        shared += tb[start + j].length;
      }
    }
    if (shared < minUnchanged) return false;
  }

  const delA = new Uint8Array(n);
  const insB = new Uint8Array(m);
  // With a budget, Myers runs on what is left of it, and the table only
  // if what is left after Myers still covers all n·m cells. A pair that
  // cannot be afforded zeroes the budget rather than leaving a remainder
  // a smaller later pair could use: exhaustion is one cut in pair order,
  // not a scatter of plain lines through the diff.
  const cells = n * m;
  const limit = budget ? Math.min(cells, budget.remaining) : cells;
  const used = myers(a, b, delA, insB, limit);
  if (budget) budget.remaining -= used < 0 ? limit : used;
  if (used < 0) {
    if (budget && budget.remaining < cells) {
      budget.remaining = 0;
      return false;
    }
    lcsTable(a, b, delA, insB);
    if (budget) budget.remaining -= cells;
  }
  for (let i = 0; i < n; i++) if (delA[i]) changedA[start + i] = true;
  for (let j = 0; j < m; j++) if (insB[j]) changedB[start + j] = true;
  return true;
}

/**
 * Myers' greedy shortest edit script. `v[k]` is the furthest x reached on
 * diagonal k = x − y, or −1 when no path of this length reaches it inside
 * the grid — the bounds check is explicit rather than left to the snake,
 * so a move off the edge can never stand in for a valid one. One slice of
 * `v` is kept per D for the walk back. Returns the work done (diagonals
 * visited plus snake steps), or −1, having marked nothing, once that
 * exceeds `budget` — checked per D, so the overrun is at most one round.
 */
function myers(
  a: Int32Array,
  b: Int32Array,
  delA: Uint8Array,
  insB: Uint8Array,
  budget: number
): number {
  const n = a.length;
  const m = b.length;
  const off = n + m + 1;
  const v = new Int32Array(2 * off + 1).fill(-1);
  const trace: Int32Array[] = [];
  let work = 0;

  for (let d = 0; d <= n + m; d++) {
    work += 2 * d + 1;
    if (work > budget) return -1;
    for (let k = -d; k <= d; k += 2) {
      let x = d === 0 ? 0 : step(v, off, k, d, n, m);
      if (x >= 0) {
        let y = x - k;
        const from = x;
        while (x < n && y < m && a[x] === b[y]) {
          x++;
          y++;
        }
        work += x - from;
        if (x === n && y === m) {
          v[off + k] = x;
          trace.push(v.slice(off - d, off + d + 1));
          walkBack(trace, n, m, delA, insB);
          return work;
        }
      }
      v[off + k] = x;
    }
    trace.push(v.slice(off - d, off + d + 1));
  }
  return -1; // unreachable: d = n + m always reaches (n, m)
}

/**
 * Where a D-path on diagonal k starts its snake: one step down from k + 1
 * (an inserted b token) or right from k − 1 (a deleted a token), whichever
 * is in the grid and reaches further — down on a tie, as in Myers' paper.
 * −1 when neither is. `v` is read through `off`, so the same function
 * replays the choice from a trace slice during the walk back.
 */
function step(
  v: Int32Array,
  off: number,
  k: number,
  d: number,
  n: number,
  m: number
): number {
  const down = k < d ? v[off + k + 1] : -1;
  const downOk = down >= 0 && down - k <= m;
  const prev = k > -d ? v[off + k - 1] : -1;
  const right = prev >= 0 ? prev + 1 : -1;
  const rightOk = right >= 0 && right <= n;
  if (downOk && (!rightOk || down >= right)) return down;
  return rightOk ? right : -1;
}

/** From (n, m) back to the origin, marking the one edit of each D step. */
function walkBack(
  trace: Int32Array[],
  n: number,
  m: number,
  delA: Uint8Array,
  insB: Uint8Array
): void {
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d--) {
    // Replay the forward choice from the D − 1 slice, which holds
    // diagonal k at index k + (d − 1).
    const prev = trace[d - 1];
    const k = x - y;
    const from = step(prev, d - 1, k, d, n, m);
    if (k < d && prev[k + d] === from && from - k <= m) {
      // Down from diagonal k + 1: b[from − k − 1] was inserted.
      x = from;
      y = from - k - 1;
      insB[y] = 1;
    } else {
      // Right from diagonal k − 1: a[from − 1] was deleted.
      x = from - 1;
      y = x - (k - 1);
      delA[x] = 1;
    }
  }
}

/**
 * The plain table: lcs[i * w + j] = LCS length of a[i..] and b[j..], the
 * last row and column left zero, filled backwards so the walk runs
 * forwards. Lengths are at most min(n, m) ≤ 1,000 under the cell cap,
 * which fits Uint16.
 */
function lcsTable(
  a: Int32Array,
  b: Int32Array,
  delA: Uint8Array,
  insB: Uint8Array
): void {
  const n = a.length;
  const m = b.length;
  const w = m + 1;
  const lcs = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    const row = i * w;
    const next = row + w;
    const ai = a[i];
    for (let j = m - 1; j >= 0; j--) {
      if (ai === b[j]) {
        lcs[row + j] = lcs[next + j + 1] + 1;
      } else {
        const down = lcs[next + j];
        const right = lcs[row + j + 1];
        lcs[row + j] = down > right ? down : right;
      }
    }
  }

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if (lcs[(i + 1) * w + j] >= lcs[i * w + j + 1]) {
      delA[i++] = 1;
    } else {
      insB[j++] = 1;
    }
  }
  for (; i < n; i++) delA[i] = 1;
  for (; j < m; j++) insB[j] = 1;
}


/**
 * A space between two changed words joins them, so a replaced phrase
 * reads as one highlight rather than a stutter of separate words. The
 * tokenizer merges whitespace runs, so a whitespace token's neighbours
 * are never whitespace and one pass is enough.
 */
function absorbWhitespace(tokens: string[], changed: boolean[]): void {
  for (let i = 1; i < tokens.length - 1; i++) {
    if (!changed[i] && changed[i - 1] && changed[i + 1] && isSpace(tokens[i])) {
      changed[i] = true;
    }
  }
}

/** Runs of equal `changed` merged into one segment each. */
function segments(tokens: string[], changed: boolean[]): DiffSegment[] {
  const out: DiffSegment[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const last = out[out.length - 1];
    if (last && last.changed === changed[i]) last.text += tokens[i];
    else out.push({ text: tokens[i], changed: changed[i] });
  }
  return out;
}

/**
 * Attach `segments` to the removed/added lines of every replacement in
 * the diff. Mutates `parsed`; idempotent (stale segments are cleared
 * first, so annotating twice yields the same lines).
 *
 * A replacement is what `git diff` emits for one: a maximal run of `del`
 * lines immediately followed by a maximal run of `add` lines, within one
 * hunk. Inside it the i-th removed line pairs with the i-th added line.
 * Surplus lines on either side are pure removals or additions and stay
 * plain — the line tint already says everything — as does any pair
 * {@link wordDiff} declines, and any side of a pair with nothing marked.
 *
 * All pairs share one search allowance ({@link WORD_DIFF_BUDGET}, or
 * `budget` for tests), spent in diff order. Once it runs out, every later
 * pair stays plain — the same pairs on every call, since the spend depends
 * only on the text.
 */
export function annotateWordDiff(
  parsed: ParsedDiff,
  budget = WORD_DIFF_BUDGET
): void {
  const work: WorkBudget = { remaining: budget };
  for (const hunk of parsed.hunks) {
    const lines = hunk.lines;
    for (const line of lines) delete line.segments;

    let i = 0;
    while (i < lines.length) {
      if (lines[i].kind !== "del") {
        i++;
        continue;
      }
      const delStart = i;
      while (i < lines.length && lines[i].kind === "del") i++;
      const addStart = i;
      while (i < lines.length && lines[i].kind === "add") i++;
      const pairs = Math.min(addStart - delStart, i - addStart);
      for (let p = 0; p < pairs && work.remaining > 0; p++) {
        annotatePair(lines[delStart + p], lines[addStart + p], work);
      }
    }
  }
}

function annotatePair(del: DiffLine, add: DiffLine, work: WorkBudget): void {
  const diff = wordDiff(del.text, add.text, work);
  if (!diff) return;
  if (diff.a.some((s) => s.changed)) del.segments = diff.a;
  if (diff.b.some((s) => s.changed)) add.segments = diff.b;
}

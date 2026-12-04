/**
 * Word-level highlighting (CR-2026-10-14-git-word-diff): which stretches
 * of a paired removed/added line get marked, and which pairs are left as
 * plain tinted lines.
 *
 * The motivating case is a long prose paragraph — a ~1,350-character line
 * in which only `Martha` became `Marta` — reproduced by a synthetic fixture
 * of the same shape. Before this CR it rendered as one full red and one
 * full green line.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type DiffLine,
  type DiffSegment,
  type ParsedDiff,
  parseDiff
} from "../src/diff";
import {
  annotateWordDiff,
  markChanges,
  tokenize,
  WORD_DIFF_BUDGET,
  WORD_DIFF_CELL_CAP,
  wordDiff
} from "../src/word-diff";

/**
 * The synthetic long-paragraph diff. Stored as its lines in JSON (the
 * trailing "" keeps the final newline) because the plugin-repo generator's
 * allowlist ships `fixtures/*.json` and no other data extension.
 */
const FIXTURE = (
  JSON.parse(
    readFileSync(join(__dirname, "fixtures/long-paragraph-one-word.json"), "utf8")
  ) as string[]
).join("\n");

/** A one-hunk diff from marker-prefixed lines ("-old", "+new", " ctx"). */
function diffOf(...lines: string[]): string {
  return [
    "diff --git a/n.md b/n.md",
    "--- a/n.md",
    "+++ b/n.md",
    "@@ -1,1 +1,1 @@",
    ...lines,
    ""
  ].join("\n");
}

/**
 * Parse, annotate, and check the one invariant every annotated line must
 * hold: its segments concatenate to exactly its text (so rendering them
 * can never show different content from the plain line).
 */
function annotated(text: string, maxLines?: number): ParsedDiff {
  const parsed = parseDiff(text, maxLines);
  annotateWordDiff(parsed);
  for (const line of allLines(parsed)) {
    if (line.segments) {
      expect(line.segments.map((s) => s.text).join("")).toBe(line.text);
      expect(line.segments.length).toBeGreaterThan(0);
    }
  }
  return parsed;
}

const allLines = (parsed: ParsedDiff): DiffLine[] =>
  parsed.hunks.flatMap((h) => h.lines);

const changed = (segments: DiffSegment[] | undefined) =>
  (segments ?? []).filter((s) => s.changed).map((s) => s.text);

/** The plain table LCS length — the oracle for markChanges' optimality. */
function lcsLength(a: string[], b: string[]): number {
  const t = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0)
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      t[i][j] =
        a[i] === b[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
    }
  }
  return t[0][0];
}

describe("annotateWordDiff — the motivating paragraph", () => {
  it("marks only Martha and Marta in the long-paragraph edit", () => {
    const parsed = annotated(FIXTURE);
    const lines = allLines(parsed);
    const del = lines.filter((l) => l.kind === "del");
    const add = lines.filter((l) => l.kind === "add");
    expect(del).toHaveLength(1);
    expect(add).toHaveLength(1);
    expect(del[0].text.length).toBeGreaterThan(1200);

    expect(changed(del[0].segments)).toEqual(["Martha"]);
    expect(changed(add[0].segments)).toEqual(["Marta"]);
    // Everything else is one unchanged run either side of the name.
    expect(del[0].segments).toHaveLength(3);
    expect(add[0].segments).toHaveLength(3);
    expect(del[0].segments![0].text).toBe(add[0].segments![0].text);
    expect(del[0].segments![2].text).toBe(add[0].segments![2].text);
  });

  it("leaves the surrounding context paragraphs alone", () => {
    const lines = allLines(annotated(FIXTURE));
    for (const line of lines.filter((l) => l.kind === "context")) {
      expect(line.segments).toBeUndefined();
    }
  });
});

describe("tokenize", () => {
  it("splits words, whitespace runs and single punctuation", () => {
    expect(tokenize("Hello,  world!\tok")).toEqual([
      "Hello",
      ",",
      "  ",
      "world",
      "!",
      "\t",
      "ok"
    ]);
    expect(tokenize("**Anna's** clock_2")).toEqual([
      "*",
      "*",
      "Anna",
      "'",
      "s",
      "*",
      "*",
      " ",
      "clock_2"
    ]);
  });

  it("keeps Unicode words, combining marks and emoji sequences whole", () => {
    expect(tokenize("née Petrov")).toEqual(["née", " ", "Petrov"]);
    expect(tokenize("café")).toEqual(["café"]);
    // Decomposed: e + U+0301 COMBINING ACUTE stays inside the word.
    expect(tokenize("née x")).toEqual(["née", " ", "x"]);
    expect(tokenize("Привет, мир")).toEqual(["Привет", ",", " ", "мир"]);
    expect(tokenize("ok 👨‍👩‍👧 👍🏽 🇺🇸 ❤️")).toEqual([
      "ok",
      " ",
      "👨‍👩‍👧",
      " ",
      "👍🏽",
      " ",
      "🇺🇸",
      " ",
      "❤️"
    ]);
  });

  it("always concatenates back to its input", () => {
    for (const text of [
      "",
      "   ",
      "a",
      "#42. **The town brings its clocks in spring.** —",
      "é ́x \ud83d lone-surrogate",
      "mixed nbsp and\r\nCRLF",
      FIXTURE
    ]) {
      expect(tokenize(text).join("")).toBe(text);
    }
  });

  it("highlights the changed Unicode word, not its letters", () => {
    const d = wordDiff("born né Petrov", "born née Petrov");
    expect(changed(d?.a)).toEqual(["né"]);
    expect(changed(d?.b)).toEqual(["née"]);
    const e = wordDiff("Он сказал привет", "Он сказал пока");
    expect(changed(e?.a)).toEqual(["привет"]);
    expect(changed(e?.b)).toEqual(["пока"]);
    const f = wordDiff("thumbs 👍🏽 up here", "thumbs 👍🏿 up here");
    expect(changed(f?.a)).toEqual(["👍🏽"]);
    expect(changed(f?.b)).toEqual(["👍🏿"]);
  });
});

describe("wordDiff — readability passes", () => {
  it("absorbs the space between two changed words into one highlight", () => {
    const d = wordDiff(
      "the quick brown fox jumps over",
      "the slow red fox jumps over"
    );
    expect(changed(d?.a)).toEqual(["quick brown"]);
    expect(changed(d?.b)).toEqual(["slow red"]);
  });

  it("does not absorb a space next to an unchanged word", () => {
    const d = wordDiff("one two three four five", "one 2 three 4 five");
    expect(changed(d?.a)).toEqual(["two", "four"]);
    expect(changed(d?.b)).toEqual(["2", "4"]);
  });

  it("merges adjacent changed tokens into one segment", () => {
    const d = wordDiff("call foo(bar) now", "call baz[qux] now");
    expect(changed(d?.a)).toEqual(["foo(bar)"]);
    expect(changed(d?.b)).toEqual(["baz[qux]"]);
  });

  it("marks a whitespace-only change: trailing space, doubled space", () => {
    const trailing = wordDiff("the end", "the end ");
    expect(changed(trailing?.a)).toEqual([]);
    expect(changed(trailing?.b)).toEqual([" "]);

    const doubled = wordDiff("one two three", "one  two three");
    expect(changed(doubled?.a)).toEqual([" "]);
    expect(changed(doubled?.b)).toEqual(["  "]);
  });
});

describe("wordDiff — when a pair stays plain", () => {
  it("skips identical text", () => {
    expect(wordDiff("same", "same")).toBeNull();
    expect(wordDiff("", "")).toBeNull();
  });

  it("skips a fully rewritten line (similarity floor)", () => {
    expect(
      wordDiff(
        "The kettle boiled over on the stove.",
        "Nobody expected what happened next."
      )
    ).toBeNull();
  });

  it("annotates a line at ~60% shared, and treats exactly 0.5 as passing", () => {
    // Unchanged "aaaa bbbb cccc " + one space = 16 of 24+24: 0.67.
    const d = wordDiff("aaaa bbbb cccc dddd eeee", "aaaa bbbb cccc xxxx yyyy");
    expect(changed(d?.a)).toEqual(["dddd eeee"]);
    expect(changed(d?.b)).toEqual(["xxxx yyyy"]);

    // "aaa " shared of 8 + 8: exactly 0.5 — not below the floor.
    expect(wordDiff("aaa bbbb", "aaa cccc")).not.toBeNull();
    // "aa " shared of 8 + 8: 0.375 — below it.
    expect(wordDiff("aa bbbbb", "aa ccccc")).toBeNull();
  });

  it("skips an empty line paired with a non-empty one", () => {
    expect(wordDiff("", "new text")).toBeNull();
    expect(wordDiff("old text", "")).toBeNull();
  });

  it("skips a pair over the token-cell cap, promptly", () => {
    // 600 words → 1,199 tokens a side: 1.44M cells.
    const words = (tag: string) =>
      Array.from({ length: 600 }, (_, i) => `${tag}${i}`).join(" ");
    const a = words("w");
    const b = words("w").replace("w0", "changed");
    expect(tokenize(a).length * tokenize(b).length).toBeGreaterThan(
      WORD_DIFF_CELL_CAP
    );
    const t0 = performance.now();
    expect(wordDiff(a, b)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(200);

    // Just under the cap the same edit is still annotated.
    const c = Array.from({ length: 450 }, (_, i) => `w${i}`).join(" ");
    const d = wordDiff(c, c.replace("w0", "changed"));
    expect(changed(d?.a)).toEqual(["w0"]);
    expect(changed(d?.b)).toEqual(["changed"]);
  });
});

describe("markChanges — the unchanged tokens are a LONGEST common subsequence", () => {
  it("matches the plain-table LCS on random token sequences", () => {
    // Small alphabets give long matches (the Myers path finishes inside
    // its budget); large ones give short matches (it gives up and the
    // table runs). Both must agree with the oracle.
    let seed = 7;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let t = 0; t < 2000; t++) {
      const alphabet = 1 + Math.floor(rnd() * 26);
      const gen = () =>
        Array.from({ length: Math.floor(rnd() * 30) }, () =>
          String.fromCharCode(97 + Math.floor(rnd() * alphabet))
        );
      const a = gen();
      const b = gen();
      const [ca, cb] = markChanges(a, b)!;
      const keptA = a.filter((_, i) => !ca[i]);
      const keptB = b.filter((_, i) => !cb[i]);
      expect(keptA).toEqual(keptB);
      expect(keptA.length).toBe(lcsLength(a, b));
    }
  });

  it("handles the extremes: disjoint, reversed, one side empty", () => {
    const abc = "abcdefghijklmnopqrstuvwxyz".split("");
    const [dA, dB] = markChanges(abc, abc.map((c) => c.toUpperCase()))!;
    expect(dA.every(Boolean) && dB.every(Boolean)).toBe(true);

    const [rA, rB] = markChanges(abc, [...abc].reverse())!;
    expect(rA.filter((c) => !c)).toHaveLength(1);
    expect(rB.filter((c) => !c)).toHaveLength(1);

    expect(markChanges([], ["x"])).toEqual([[], [true]]);
    expect(markChanges(["x"], [])).toEqual([[true], []]);
  });
});

describe("annotateWordDiff — pairing within a change block", () => {
  it("pairs 2 dels with 2 adds one to one, in order", () => {
    const lines = allLines(
      annotated(
        diffOf("-the red cat sat", "-a big dog ran", "+the blue cat sat", "+a big fox ran")
      )
    );
    expect(lines.map((l) => changed(l.segments))).toEqual([
      ["red"],
      ["dog"],
      ["blue"],
      ["fox"]
    ]);
  });

  it("pairs the first of 3 dels with the 1 add and leaves the rest plain", () => {
    const lines = allLines(
      annotated(diffOf("-the red cat", "-the red dog", "-the red fox", "+the blue cat"))
    );
    expect(changed(lines[0].segments)).toEqual(["red"]);
    expect(lines[1].segments).toBeUndefined();
    expect(lines[2].segments).toBeUndefined();
    expect(changed(lines[3].segments)).toEqual(["blue"]);
  });

  it("pairs the first of 3 adds with the 1 del and leaves the rest plain", () => {
    const lines = allLines(
      annotated(diffOf("-the red cat", "+the blue cat", "+the red dog", "+more"))
    );
    expect(changed(lines[0].segments)).toEqual(["red"]);
    expect(changed(lines[1].segments)).toEqual(["blue"]);
    expect(lines[2].segments).toBeUndefined();
    expect(lines[3].segments).toBeUndefined();
  });

  it("gives an add-only or del-only block no segments", () => {
    for (const text of [
      diffOf(" ctx", "+added one", "+added two", " ctx"),
      diffOf(" ctx", "-gone one", "-gone two", " ctx")
    ]) {
      for (const line of allLines(annotated(text))) {
        expect(line.segments).toBeUndefined();
      }
    }
  });

  it("does not pair an add that comes BEFORE a del", () => {
    // Not the shape git emits for a replacement; never guess at it.
    const lines = allLines(annotated(diffOf("+the blue cat", "-the red cat")));
    expect(lines.every((l) => l.segments === undefined)).toBe(true);
  });

  it("never gives a context line segments", () => {
    const lines = allLines(
      annotated(diffOf(" the red cat", "-the red cat", "+the blue cat", " the blue cat"))
    );
    expect(lines[0].segments).toBeUndefined();
    expect(lines[3].segments).toBeUndefined();
    expect(changed(lines[1].segments)).toEqual(["red"]);
  });

  it("pairs two blocks in one hunk independently across context", () => {
    const lines = allLines(
      annotated(
        diffOf(
          "-first old line",
          "+first new line",
          " between",
          "-second old line",
          "-extra removed",
          "+second new line"
        )
      )
    );
    expect(lines.map((l) => changed(l.segments))).toEqual([
      ["old"],
      ["new"],
      [],
      ["old"],
      [],
      ["new"]
    ]);
    // The extra del in block 2 must not have paired with block 1's add.
    expect(lines[4].segments).toBeUndefined();
  });

  it("pairs blocks in separate hunks independently", () => {
    const text = [
      "diff --git a/n.md b/n.md",
      "@@ -1,1 +1,1 @@",
      "-alpha one",
      "@@ -9,1 +9,1 @@",
      "+alpha two",
      ""
    ].join("\n");
    for (const line of allLines(annotated(text))) {
      expect(line.segments).toBeUndefined();
    }
  });

  it("leaves a pair whose text is identical (only noNewline differs) plain", () => {
    const lines = allLines(
      annotated(diffOf("-same text", "\\ No newline at end of file", "+same text"))
    );
    expect(lines[0].noNewline).toBe(true);
    expect(lines.every((l) => l.segments === undefined)).toBe(true);
  });

  it("gives a declined pair's lines no segments at all", () => {
    const lines = allLines(
      annotated(diffOf("-completely different words here", "+nothing alike at all, really"))
    );
    expect(lines.every((l) => l.segments === undefined)).toBe(true);
  });
});

describe("annotateWordDiff — malformed and edge input", () => {
  it("does not throw on empty, binary or hunkless diffs", () => {
    for (const text of [
      "",
      "garbage\nnot a diff\n",
      "diff --git a/x.png b/x.png\nBinary files a/x.png and b/x.png differ\n",
      "diff --git a/n.md b/n.md\n--- a/n.md\n+++ b/n.md\n"
    ]) {
      expect(() => annotated(text)).not.toThrow();
    }
  });

  it("handles empty lines in a block", () => {
    const lines = allLines(annotated(diffOf("-", "+", "-", "+x y z")));
    expect(lines.every((l) => l.segments === undefined)).toBe(true);
  });

  it("pairs what survived when the line cap cut a block", () => {
    // Cap 4 = header + 3 lines: three dels kept, every add dropped.
    const text = diffOf("-one a", "-two b", "-three c", "+one A", "+two B");
    const parsed = annotated(text, 4);
    expect(parsed.truncated).toBe(true);
    expect(allLines(parsed).every((l) => l.segments === undefined)).toBe(true);

    // Cap 5: three dels and one add — the first del pairs with it.
    const lines = allLines(annotated(text, 5));
    expect(lines.map((l) => l.kind)).toEqual(["del", "del", "del", "add"]);
    expect(changed(lines[0].segments)).toEqual(["a"]);
    expect(changed(lines[3].segments)).toEqual(["A"]);
  });

  it("is idempotent, and clears stale segments", () => {
    const parsed = parseDiff(FIXTURE);
    annotateWordDiff(parsed);
    const once = JSON.parse(JSON.stringify(parsed)) as ParsedDiff;
    annotateWordDiff(parsed);
    expect(parsed).toEqual(once);

    // A segment on a line that should have none does not survive.
    const context = allLines(parsed).find((l) => l.kind === "context")!;
    context.segments = [{ text: context.text, changed: true }];
    annotateWordDiff(parsed);
    expect(parsed).toEqual(once);
  });
});

describe("annotateWordDiff — cost", () => {
  /** The fixture's removed paragraph, ~1,350 characters. */
  const paragraph = allLines(parseDiff(FIXTURE)).find((l) => l.kind === "del")!
    .text;

  /** One hunk of 2,500 dels then 2,500 adds — the render cap's worth. */
  function blockOf(pairs: [string, string][]): ParsedDiff {
    const lines: DiffLine[] = [
      ...pairs.map(([a]) => ({ kind: "del" as const, text: a })),
      ...pairs.map(([, b]) => ({ kind: "add" as const, text: b }))
    ];
    return {
      binary: false,
      truncated: false,
      additions: pairs.length,
      deletions: pairs.length,
      hunks: [{ header: "@@ -1 +1 @@", lines }]
    };
  }

  /** Best of a few runs: the guard is against an algorithm, not a GC pause. */
  function bestMs(run: () => void): number {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      run();
      best = Math.min(best, performance.now() - t0);
    }
    return best;
  }

  it("annotates 2,500 pairs of ~1,200-character paragraphs well under a second", () => {
    // Edits near the start, middle and end of every paragraph, so the
    // common prefix/suffix trim cannot do the work: this is the LCS
    // search itself, at the render cap.
    const words = paragraph.split(" ");
    const pairs: [string, string][] = [];
    for (let k = 0; k < 2500; k++) {
      const edited = words.slice();
      edited[1] = `first${k}`;
      edited[Math.floor(words.length / 2)] = `middle${k}`;
      edited[words.length - 2] = `last${k}`;
      pairs.push([paragraph, edited.join(" ")]);
    }
    const parsed = blockOf(pairs);
    const ms = bestMs(() => annotateWordDiff(parsed));
    expect(allLines(parsed).every((l) => l.segments !== undefined)).toBe(true);
    expect(changed(allLines(parsed)[2500].segments)).toEqual([
      "first0",
      "middle0",
      "last0"
    ]);
    expect(ms).toBeLessThan(1000);
  });

  it("declines 2,500 rewritten paragraphs as cheaply", () => {
    // A different paragraph of the same text: shared vocabulary, no
    // shared order. The token-multiset bound turns these away before any
    // LCS search.
    const other = allLines(parseDiff(FIXTURE)).find(
      (l) => l.kind === "context" && l.text.startsWith("#43.")
    )!.text;
    const pairs: [string, string][] = [];
    for (let k = 0; k < 2500; k++) pairs.push([paragraph, `${other} ${k}`]);
    const parsed = blockOf(pairs);
    const ms = bestMs(() => annotateWordDiff(parsed));
    expect(allLines(parsed).every((l) => l.segments === undefined)).toBe(true);
    expect(ms).toBeLessThan(1000);
  });
});

describe("annotateWordDiff — the per-diff work budget", () => {
  const paragraph = allLines(parseDiff(FIXTURE)).find((l) => l.kind === "del")!
    .text;
  const words = paragraph.split(" ");

  /** The realistic edit: three scattered words, distinct per k. */
  const edited = (k: number): [string, string] => {
    const e = words.slice();
    e[1] = `first${k}`;
    e[Math.floor(words.length / 2)] = `middle${k}`;
    e[words.length - 2] = `last${k}`;
    return [paragraph, e.join(" ")];
  };
  /** The pathological one: the same words, reversed — every token is
   *  shared, so the multiset bound passes and the full search runs. */
  const reordered = (k: number): [string, string] => [
    paragraph,
    `${words.slice().reverse().join(" ")} ${k}`
  ];

  function blockOf(pairs: [string, string][]): ParsedDiff {
    return {
      binary: false,
      truncated: false,
      additions: pairs.length,
      deletions: pairs.length,
      hunks: [
        {
          header: "@@ -1 +1 @@",
          lines: [
            ...pairs.map(([a]) => ({ kind: "del" as const, text: a })),
            ...pairs.map(([, b]) => ({ kind: "add" as const, text: b }))
          ]
        }
      ]
    };
  }

  /** The changed words of the i-th pair's added line. */
  const addedWords = (parsed: ParsedDiff, i: number, pairs: number) =>
    changed(parsed.hunks[0].lines[pairs + i].segments);

  it("cuts off 2,500 reordered paragraphs promptly", () => {
    // Unbudgeted this is ~5.5 s on the dev machine; 1.5 s is generous
    // for a ~200 ms run under full-suite load.
    const parsed = blockOf(Array.from({ length: 2500 }, (_, k) => reordered(k)));
    const t0 = performance.now();
    annotateWordDiff(parsed);
    expect(performance.now() - t0).toBeLessThan(1500);
    expect(allLines(parsed).every((l) => l.segments === undefined)).toBe(true);
  });

  it("leaves every realistic pair annotated — the budget is not reached", () => {
    const parsed = blockOf(Array.from({ length: 2500 }, (_, k) => edited(k)));
    annotateWordDiff(parsed);
    for (let k = 0; k < 2500; k++) {
      expect(addedWords(parsed, k, 2500)).toEqual([
        `first${k}`,
        `middle${k}`,
        `last${k}`
      ]);
    }
  });

  it("annotates pairs before exhaustion correctly and leaves later ones plain", () => {
    // 50 realistic, then 200 reordered (~545k each: past the budget well
    // before the end), then 50 realistic that would annotate on their own.
    const pairs = [
      ...Array.from({ length: 50 }, (_, k) => edited(k)),
      ...Array.from({ length: 200 }, (_, k) => reordered(k)),
      ...Array.from({ length: 50 }, (_, k) => edited(1000 + k))
    ];
    const parsed = blockOf(pairs);
    annotateWordDiff(parsed);
    for (let k = 0; k < 50; k++) {
      expect(addedWords(parsed, k, pairs.length)).toEqual([
        `first${k}`,
        `middle${k}`,
        `last${k}`
      ]);
    }
    for (let k = 250; k < 300; k++) {
      expect(parsed.hunks[0].lines[k].segments).toBeUndefined();
      expect(parsed.hunks[0].lines[pairs.length + k].segments).toBeUndefined();
    }
    // The same tail annotates when the budget is lifted: it was the
    // budget, not the text, that left it plain.
    annotateWordDiff(parsed, Infinity);
    expect(addedWords(parsed, 299, pairs.length)).toEqual([
      "first1049",
      "middle1049",
      "last1049"
    ]);
  });

  it("cuts at the same pair on every call", () => {
    const pairs = [
      ...Array.from({ length: 50 }, (_, k) => edited(k)),
      ...Array.from({ length: 200 }, (_, k) => reordered(k)),
      ...Array.from({ length: 50 }, (_, k) => edited(1000 + k))
    ];
    const first = blockOf(pairs);
    annotateWordDiff(first);
    const snapshot = JSON.parse(JSON.stringify(first)) as ParsedDiff;
    annotateWordDiff(first);
    expect(first).toEqual(snapshot);
    const fresh = blockOf(pairs);
    annotateWordDiff(fresh);
    expect(fresh).toEqual(snapshot);
  });

  it("spends in diff order: a small budget annotates a prefix of the pairs", () => {
    // Each realistic pair spends a few hundred units; 2,000 covers the
    // first few and no more. Whatever the exact cut, annotated pairs form
    // an unbroken prefix and each one is right.
    const pairs = Array.from({ length: 40 }, (_, k) => edited(k));
    const parsed = blockOf(pairs);
    annotateWordDiff(parsed, 2000);
    const annotatedPairs = pairs.map(
      (_, k) => parsed.hunks[0].lines[40 + k].segments !== undefined
    );
    const cut = annotatedPairs.indexOf(false);
    expect(cut).toBeGreaterThan(0);
    expect(annotatedPairs.slice(cut).every((a) => !a)).toBe(true);
    for (let k = 0; k < cut; k++) {
      expect(addedWords(parsed, k, 40)).toEqual([
        `first${k}`,
        `middle${k}`,
        `last${k}`
      ]);
    }
  });

  it("is generous enough that the budget, not the cell cap, is the outer bound", () => {
    // One pair at the cell cap — Myers then the full table — fits many
    // times over: the budget only ever cuts a diff with many such pairs.
    expect(WORD_DIFF_BUDGET).toBeGreaterThanOrEqual(20 * 2 * WORD_DIFF_CELL_CAP);
  });
});

/**
 * Word-level highlighting as RENDERED (CR-2026-10-14-git-word-diff):
 * drives the real `renderDiffResult` → `renderDiffBody` → `renderDiffLine`
 * path onto the mock's FakeEl tree, from raw `git diff` text, so the call
 * to `annotateWordDiff` is under test too — not just the pure module.
 *
 * Instance via `Object.create(GitView.prototype)` with only what the
 * painter reads stubbed (the technique of open-button-render.test.ts).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeEl } from "obsidian";
import { describe, expect, it } from "vitest";
import { GitView } from "../src/view";

function paintDiff(stdout: string): FakeEl {
  const view = Object.create(GitView.prototype) as GitView;
  const bag = view as unknown as Record<string, unknown>;
  bag.diffEl = new FakeEl("div", { cls: "dgit-diff" });
  bag.existsOnDisk = () => false;
  (
    view as unknown as {
      renderDiffResult(path: string, origin: string, res: unknown): void;
    }
  ).renderDiffResult("n.md", "modified · unstaged", { ok: true, stdout });
  const body = (bag.diffEl as FakeEl).querySelector(".dgit-diff-body");
  expect(body).not.toBeNull();
  return body!;
}

function diffOf(...lines: string[]): string {
  return [
    "diff --git a/n.md b/n.md",
    "--- a/n.md",
    "+++ b/n.md",
    "@@ -1,3 +1,3 @@",
    ...lines,
    ""
  ].join("\n");
}

const linesOf = (body: FakeEl, kind: string) =>
  body.findAllByClass(`dgit-line--${kind}`);

describe("renderDiffBody — word-level spans", () => {
  it("wraps exactly the changed words, and the line still reads as its text", () => {
    const body = paintDiff(
      diffOf(" before", "-The letter went to Martha first.", "+The letter went to Marta first.", " after")
    );
    const [del] = linesOf(body, "del");
    const [add] = linesOf(body, "add");

    // Line classes are unchanged, so the line tint still applies.
    expect(del.classes).toEqual(["dgit-line", "dgit-line--del"]);
    expect(add.classes).toEqual(["dgit-line", "dgit-line--add"]);

    const delWords = del.findAllByClass("dgit-word");
    const addWords = add.findAllByClass("dgit-word");
    expect(delWords.map((w) => [w.classes, w.textContent])).toEqual([
      [["dgit-word", "dgit-word--del"], "Martha"]
    ]);
    expect(addWords.map((w) => [w.classes, w.textContent])).toEqual([
      [["dgit-word", "dgit-word--add"], "Marta"]
    ]);
    // No add-colored word on a removed line, or the reverse.
    expect(del.findAllByClass("dgit-word--add")).toHaveLength(0);
    expect(add.findAllByClass("dgit-word--del")).toHaveLength(0);

    expect(del.textContent).toBe("The letter went to Martha first.");
    expect(add.textContent).toBe("The letter went to Marta first.");
    // In order: unchanged, changed, unchanged.
    expect(del.children.map((c) => c.text)).toEqual([
      "The letter went to ",
      "Martha",
      " first."
    ]);
  });

  it("renders the long-paragraph fixture with one marked word a side", () => {
    const body = paintDiff(
      (
        JSON.parse(
          readFileSync(join(__dirname, "fixtures/long-paragraph-one-word.json"), "utf8")
        ) as string[]
      ).join("\n")
    );
    const [del] = linesOf(body, "del");
    const [add] = linesOf(body, "add");
    expect(del.findAllByClass("dgit-word").map((w) => w.textContent)).toEqual([
      "Martha"
    ]);
    expect(add.findAllByClass("dgit-word").map((w) => w.textContent)).toEqual([
      "Marta"
    ]);
    expect(del.textContent.length).toBeGreaterThan(1200);
  });

  it("renders a line without segments as today: one text run, no children", () => {
    const body = paintDiff(
      diffOf(" context line", "-entirely different words", "+nothing alike at all, really", "+an extra added line")
    );
    const lines = body.children.filter((c) => c.classes.includes("dgit-line"));
    // Hunk header, context, del, add, add.
    expect(lines).toHaveLength(5);
    for (const line of lines) {
      expect(line.children).toHaveLength(0);
      expect(line.findAllByClass("dgit-word")).toHaveLength(0);
    }
    expect(linesOf(body, "context")[0].text).toBe("context line");
    expect(linesOf(body, "add").map((l) => l.text)).toEqual([
      "nothing alike at all, really",
      "an extra added line"
    ]);
  });

  it("renders markup in the diff as literal text", () => {
    const body = paintDiff(
      diffOf("-a <b>bold</b> claim", "+a <b>brave</b> claim")
    );
    const [del] = linesOf(body, "del");
    const [add] = linesOf(body, "add");
    expect(del.textContent).toBe("a <b>bold</b> claim");
    expect(add.textContent).toBe("a <b>brave</b> claim");
    expect(add.findAllByClass("dgit-word").map((w) => w.textContent)).toEqual([
      "brave"
    ]);
    // Nothing was parsed into elements: every node is a span built by
    // the painter, none is a <b>.
    const tags = (el: FakeEl): string[] =>
      el.children.flatMap((c) => [c.tag, ...tags(c)]);
    expect(new Set([...tags(del), ...tags(add)])).toEqual(new Set(["span"]));
  });

  it("keeps the no-newline note after a word-diffed line", () => {
    const body = paintDiff(
      diffOf("-last old line", "\\ No newline at end of file", "+last new line")
    );
    const kinds = body.children.map((c) => c.classes.join(" "));
    expect(kinds).toEqual([
      "dgit-line dgit-line--hunk",
      "dgit-line dgit-line--del",
      "dgit-line dgit-line--note",
      "dgit-line dgit-line--add"
    ]);
    expect(linesOf(body, "add")[0].findAllByClass("dgit-word")).toHaveLength(1);
  });
});

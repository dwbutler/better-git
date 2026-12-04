/**
 * Layout invariants of `styles/git.css` that nothing at runtime relates
 * and no unit test can render (CR-2026-09-11-git-pane-affordances,
 * review round 2 finding 1).
 *
 * The hidden open-note button on a file row is taken out of flow with
 * `position: absolute`. That only works if its ROW is its containing
 * block — `.dgit-row { position: relative }` — and the two declarations
 * live in different rules with nothing tying them together. Drop the
 * row's `position` and every hidden button lays out against the
 * document instead: it stops scrolling with its row, inflates the
 * document's scroll height, and a Tab onto a deep row's button scrolls
 * the whole window off-screen while the rail never moves. Round 2 of
 * this CR's code review measured exactly that; round 1 missed it.
 *
 * No CSS executes in this suite (`environment: "node"`), so this reads
 * the stylesheet as text and checks the RULE PAIRING, the same way
 * `tests/boundary/icon-buttons.test.ts` checks a class list rather than
 * a pixel. What it cannot see: whether the pairing actually produces
 * the intended layout — that is `open-button-layout.test.ts`, which
 * measures it in a real browser where one is available.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const CSS = readFileSync(join(__dirname, "../styles/git.css"), "utf8");
const VIEW = readFileSync(
  join(__dirname, "../src/view.ts"),
  "utf8"
);

/** `selector → declarations` for every rule, comments stripped, later
 * rules for the same selector merged over earlier ones (cascade order
 * within one file). */
function rules(css: string): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(stripped)) !== null) {
    const selector = match[1].replace(/\s+/g, " ").trim();
    const decls = out.get(selector) ?? new Map<string, string>();
    for (const decl of match[2].split(";")) {
      const idx = decl.indexOf(":");
      if (idx < 0) continue;
      decls.set(
        decl.slice(0, idx).trim(),
        decl.slice(idx + 1).replace(/\s+/g, " ").trim()
      );
    }
    out.set(selector, decls);
  }
  return out;
}

const RULES = rules(CSS);
const decls = (selector: string) => {
  const found = RULES.get(selector);
  expect(found, `rule for ${selector}`).toBeDefined();
  return found!;
};

/**
 * Every absolutely positioned element in the pane, with the class of
 * the element that must be its containing block. Adding a
 * `position: absolute` rule without registering its host here fails
 * the suite — which is the point: the host is a separate rule that
 * nothing else checks.
 */
const CONTAINING_BLOCKS: Record<string, string> = {
  ".dgit-open": ".dgit-row"
};

const POSITIONED = new Set(["relative", "absolute", "fixed", "sticky"]);

describe("git.css: the hidden open-note button and its containing block", () => {
  it("takes the button out of flow at rest, invisible and inert", () => {
    const rest = decls(".dgit-open");
    expect(rest.get("position")).toBe("absolute");
    expect(rest.get("opacity")).toBe("0");
    expect(rest.get("pointer-events")).toBe("none");
  });

  it("keeps the button in the Tab order (no display:none, no visibility:hidden)", () => {
    // The whole reason for opacity/pointer-events over display:none
    // (plan deviation 4): focus is how the keyboard reaches the button,
    // and either of these removes it from the focus order.
    const rest = decls(".dgit-open");
    expect(rest.get("display")).not.toBe("none");
    expect(rest.get("visibility")).not.toBe("hidden");
  });

  it("returns the button to flow on row hover or its own keyboard focus", () => {
    const shown = decls(".dgit-row:hover .dgit-open, .dgit-open:focus-visible");
    expect(shown.get("position")).toBe("static");
    expect(shown.get("opacity")).toBe("1");
    expect(shown.get("pointer-events")).toBe("auto");
  });

  it("makes the row the button's containing block", () => {
    expect(decls(".dgit-row").get("position")).toBe("relative");
  });

  it("registers a positioned host for EVERY absolutely positioned rule", () => {
    for (const [selector, d] of RULES) {
      if (d.get("position") !== "absolute") continue;
      const host = CONTAINING_BLOCKS[selector];
      expect(
        host,
        `${selector} is position:absolute but has no registered containing block`
      ).toBeDefined();
      expect(
        POSITIONED.has(decls(host).get("position") ?? ""),
        `${host} must be positioned to contain ${selector}`
      ).toBe(true);
    }
  });

  it("the view creates the button INSIDE the row the CSS positions it against", () => {
    // The registry above says `.dgit-row` contains `.dgit-open`; this
    // checks the DOM the view builds agrees. The button has ONE creation
    // site, renderOpenButton, which creates it on the `row` it is handed;
    // both callers — renderRow (DP2) and renderCommitFileRow (DP6) — hand
    // it the element they made with a "dgit-row" class.
    const created = VIEW.match(
      /(\w+)\.createEl\(\s*"button"\s*,\s*\{\s*cls:\s*"[^"]*\bdgit-open\b/g
    );
    expect(created, "exactly one creation site for dgit-open").toHaveLength(1);
    expect(created![0].startsWith("row.")).toBe(true);
    expect(VIEW).toMatch(
      /private renderOpenButton\(row: HTMLElement, path: string\): void/
    );

    const rows = VIEW.match(
      /const row = container\.createDiv\(\{ cls: "dgit-row(?: [\w-]+)*" \}\);/g
    );
    expect(rows, "the working-tree row and the commit-detail row").toHaveLength(2);
    expect(rows).toContain('const row = container.createDiv({ cls: "dgit-row" });');
    expect(rows).toContain(
      'const row = container.createDiv({ cls: "dgit-row dgit-hist-file" });'
    );
    const calls = VIEW.match(/this\.renderOpenButton\((\w+), /g);
    expect(calls, "both rows append the button").toHaveLength(2);
    for (const call of calls!) expect(call).toBe("this.renderOpenButton(row, ");
  });
});

describe("git.css: word-level highlighting (CR-2026-10-14-git-word-diff)", () => {
  it("tints a changed word ~3× stronger than its line, in the line's color", () => {
    // The view emits `dgit-word--${line.kind}`, so a word inherits its
    // line's meaning; these are the two kinds that can carry segments.
    expect(decls(".dgit-line--add").get("background")).toBe(
      "rgba(var(--color-green-rgb), 0.12)"
    );
    expect(decls(".dgit-word--add").get("background")).toBe(
      "rgba(var(--color-green-rgb), 0.35)"
    );
    expect(decls(".dgit-line--del").get("background")).toBe(
      "rgba(var(--color-red-rgb), 0.12)"
    );
    expect(decls(".dgit-word--del").get("background")).toBe(
      "rgba(var(--color-red-rgb), 0.35)"
    );
  });

  it("lifts a removed word out of its muted line to normal text", () => {
    expect(decls(".dgit-line--del").get("color")).toBe("var(--text-muted)");
    expect(decls(".dgit-word--del").get("color")).toBe("var(--text-normal)");
  });

  it("styles the class names the view actually emits", () => {
    expect(VIEW).toContain("dgit-word dgit-word--${line.kind}");
  });
});

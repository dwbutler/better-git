/**
 * The open-note button's layout and its two reveal routes, MEASURED in
 * a real browser (CR-2026-09-11-git-pane-affordances, review round 2
 * finding 1).
 *
 * `styles.test.ts` pins the rule pairing as text; this checks what the
 * pairing produces, which is the only thing that matters and the thing
 * a text check cannot see: that the hidden button lays out against its
 * row, scrolls with it, costs the label nothing at rest, and that the
 * two routes DP2 was answered on actually reveal it — a REAL Tab and a
 * REAL pointer move, driven through Chrome's DevTools protocol, so
 * `:focus-visible` and `:hover` are the browser's own verdicts rather
 * than a heuristic guessed at from script `focus()` (which matched
 * `:focus-visible` on one run and not the next). The blocker shipped
 * the opposite of the keyboard route: with no positioned row the
 * button's containing block was the document, `focus()` scrolled the
 * window 3662px and the rail 0, and the button was never revealed.
 *
 * Runs against the real `styles/git.css` in headless Chrome over
 * `--remote-debugging-pipe` (fds 3/4, NUL-delimited JSON — no port, no
 * websocket, no extra dependency), with a fixture that reproduces the
 * pane's element nesting (root → body → detail → scroller → section →
 * rows) and stubs the theme variables the rules read. Skipped —
 * visibly, as a skip — where no Chrome binary is found (CI, a machine
 * without it); set CHROME_BIN to point at one. That skip is the honest
 * limit of this coverage: the suite cannot see layout without a
 * browser, and this is the one test that borrows one.
 *
 * A binary that exists but cannot RUN is the same case wearing a path
 * (review round 3, R3-F1: the review sandbox's Chrome aborts with
 * SIGABRT). The first version waited out the 60s hook timeout and then
 * the 10s cleanup timeout — every CDP call was a resolve-only promise
 * nothing ever rejected, and close() listened for an exit that had
 * already happened. Now the child's own `error`/`exit` reject every
 * pending and future call, startup is bounded, close is idempotent, and
 * a launch failure skips each measurement with the reason rather than
 * failing the gate for a browser the suite does not have.
 */
import { ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CSS = readFileSync(join(__dirname, "../styles/git.css"), "utf8");

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN ?? "",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser"
].filter((p) => p !== "");

const CHROME = CHROME_CANDIDATES.find((p) => existsSync(p)) ?? null;

const ROWS = 200;
/** How long Chrome gets to answer its first DevTools call. A binary
 * that starts but never speaks on the pipe would otherwise wait out the
 * whole hook timeout. */
const STARTUP_MS = 15_000;
/** The rail's viewport in the fixture; the window is taller so a
 * document scroll, if one happens, is measurable. */
const RAIL_HEIGHT = 213;
const WINDOW = { width: 400, height: 300 };

/** Theme variables the rules read; values are irrelevant, presence is not. */
const THEME = `
html, body { margin: 0;
  --interactive-accent: #7f6df2; --background-modifier-border: #444;
  --background-modifier-hover: #333; --text-muted: #aaa; --text-faint: #888;
  --text-normal: #ddd; --font-ui-small: 13px; --font-ui-smaller: 11px;
  --color-green-rgb: 0,200,0; --color-red-rgb: 200,0,0; --color-yellow-rgb: 200,200,0; }
.dgit-detail { height: ${RAIL_HEIGHT}px; width: 180px; }`;

/** The pane's nesting down to the detail rail; `detail` is what the
 * view paints inside it for the mode under test. */
function page(detail: string): string {
  return (
    `<!doctype html><html><head><style>${THEME}${CSS}</style></head><body>` +
    `<div class="dgit"><div class="dgit-root"><div class="dgit-body">` +
    `<div class="dgit-detail" tabindex="0">${detail}</div></div></div></div>` +
    `</body></html>`
  );
}

/** The working-tree rail (renderStatusDetail → renderRow): a stage
 * button beside the open-note one. */
function workingTreeFixture(): string {
  const rows = Array.from(
    { length: ROWS },
    (_, i) =>
      `<div class="dgit-row" style="--dgit-depth:${i % 5}">` +
      `<span class="dgit-badge">M</span>` +
      `<span class="dgit-path">a-long-enough-file-name-${i}.md</span>` +
      `<button class="dgit-action dgit-open clickable-icon" id="o${i}">o</button>` +
      `<button class="dgit-action clickable-icon">+</button></div>`
  ).join("");
  return page(
    `<div class="dgit-detail-scroll"><div class="dgit-section">${rows}</div></div>`
  );
}

/** The commit-detail rail (renderCommitDetail → renderCommitFileRow,
 * DP6): message region on top, then the file list in ITS OWN scroller,
 * `.dgit-hist-files-scroll`; the rows are `.dgit-row.dgit-hist-file`
 * and carry the open-note button and nothing else. */
function commitFixture(): string {
  const rows = Array.from(
    { length: ROWS },
    (_, i) =>
      `<div class="dgit-row dgit-hist-file" style="--dgit-depth:${i % 5}">` +
      `<span class="dgit-badge">M</span>` +
      `<span class="dgit-path">a-long-enough-file-name-${i}.md</span>` +
      `<button class="dgit-action dgit-open clickable-icon" id="c${i}">o</button></div>`
  ).join("");
  return page(
    `<div class="dgit-hist-message"><div class="dgit-hist-meta">abc1234 · a · now</div></div>` +
      `<div class="dgit-hist-files"><div class="dgit-hist-files-title">${ROWS} files</div>` +
      `<div class="dgit-hist-files-scroll">${rows}</div></div>`
  );
}

interface CdpMessage {
  id?: number;
  result?: {
    targetId?: string;
    sessionId?: string;
    result?: { value?: unknown };
    exceptionDetails?: unknown;
  };
}

interface Pending {
  resolve: (m: CdpMessage) => void;
  reject: (err: Error) => void;
}

/** The smallest DevTools client that can drive one page over the pipe. */
class Chrome {
  private readonly child: ChildProcess;
  private readonly input: Writable;
  private nextId = 0;
  private buffer = "";
  private readonly pending = new Map<number, Pending>();
  private session = "";
  /** Set once the child is gone — by its own doing (a crash, a SIGABRT,
   * a path that is not really Chrome) or by close(). Every pending and
   * future CDP call rejects with it, so nothing can wait on a dead
   * process (R3-F1). */
  private gone: Error | null = null;
  private closing = false;

  constructor(binary: string, profile: string) {
    this.child = spawn(
      binary,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-extensions",
        "--no-first-run",
        // Own profile dir: never touch, or wait on, the user's running Chrome.
        `--user-data-dir=${profile}`,
        `--window-size=${WINDOW.width},${WINDOW.height}`,
        "--remote-debugging-pipe",
        "about:blank"
      ],
      { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] }
    );
    // The two ways a child stops being there: it never started (`error`:
    // ENOENT, EACCES) or it started and died (`exit`: a signal, or a
    // code). Either one strands every in-flight CDP call unless it is
    // told — which is exactly what the first version never did.
    this.child.once("error", (err) => {
      this.die(new Error(`Chrome could not be started (${binary}): ${err.message}`));
    });
    this.child.once("exit", (code, signal) => {
      this.die(
        new Error(
          this.closing
            ? "Chrome was closed"
            : `Chrome exited before the suite finished (${
                signal ?? `exit code ${code}`
              }) — ${binary}`
        )
      );
    });
    this.input = this.child.stdio[3] as Writable;
    // Writing to a pipe whose reader has died raises EPIPE on the stream,
    // asynchronously; unhandled, that is a process-level crash rather
    // than a rejected call.
    this.input.on("error", (err) => {
      this.die(new Error(`Chrome's DevTools pipe broke: ${err.message}`));
    });
    (this.child.stdio[4] as Readable).on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let end: number;
      while ((end = this.buffer.indexOf("\0")) >= 0) {
        const message = JSON.parse(this.buffer.slice(0, end)) as CdpMessage;
        this.buffer = this.buffer.slice(end + 1);
        if (message.id !== undefined) {
          this.pending.get(message.id)?.resolve(message);
          this.pending.delete(message.id);
        }
      }
    });
  }

  /** Record the death once and fail everything waiting on the child. */
  private die(err: Error): void {
    if (this.gone !== null) return;
    this.gone = err;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  send(method: string, params: object = {}): Promise<CdpMessage> {
    if (this.gone !== null) return Promise.reject(this.gone);
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      this.pending.set(id, { resolve, reject });
      const message: Record<string, unknown> = { id, method, params };
      if (this.session !== "") message.sessionId = this.session;
      this.input.write(`${JSON.stringify(message)}\0`);
    });
  }

  /** Attach to a fresh page, or reject: promptly if the child dies, and
   * within STARTUP_MS if it lives but never answers. */
  async open(url: string): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            `Chrome started but its DevTools pipe did not answer within ${STARTUP_MS}ms`
          )
        );
      }, STARTUP_MS);
    });
    try {
      await Promise.race([this.attach(url), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async attach(url: string): Promise<void> {
    const target = await this.send("Target.createTarget", { url });
    const attached = await this.send("Target.attachToTarget", {
      targetId: target.result!.targetId,
      flatten: true
    });
    this.session = attached.result!.sessionId!;
    for (let i = 0; i < 100; i++) {
      if ((await this.eval("!!document.querySelector('.dgit-detail')")) === true)
        return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("fixture never loaded");
  }

  /** Evaluate in the page; throws on a page-side exception rather than
   * returning undefined, so a broken fixture fails loudly. */
  async eval<T>(expression: string): Promise<T> {
    const m = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true
    });
    if (m.result?.exceptionDetails !== undefined) {
      throw new Error(`page threw for: ${expression}`);
    }
    return m.result!.result!.value as T;
  }

  async pressTab(): Promise<void> {
    const key = { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 };
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", ...key });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
  }

  async moveMouse(x: number, y: number): Promise<void> {
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  }

  /** SIGKILL, not SIGTERM: a fresh-profile headless Chrome takes ~20s
   * to shut down politely, and nothing here needs saving. Idempotent —
   * a child that already exited resolves at once instead of waiting for
   * an `exit` that fired before anyone listened (R3-F1's second
   * timeout). */
  close(): Promise<void> {
    this.closing = true;
    if (
      this.gone !== null ||
      this.child.exitCode !== null ||
      this.child.signalCode !== null
    ) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.child.once("exit", () => resolve());
      this.child.kill("SIGKILL");
    });
  }
}

interface Rest {
  docScrollHeight: number;
  hitTarget: string;
  labelWidth: number;
  buttonOpacity: string;
}
interface Scrolled {
  rowY: number;
  buttonY: number;
}
interface Focused {
  active: string;
  focusVisible: boolean;
  buttonOpacity: string;
  windowScrollY: number;
  railScrollTop: number;
  insideRail: boolean;
}
interface Hovered {
  rowHovered: boolean;
  buttonOpacity: string;
  buttonPosition: string;
  labelWidth: number;
}

const ROW3 = "document.querySelectorAll('.dgit-row')[3]";
const LABEL3 = "document.querySelectorAll('.dgit-path')[3]";
const SCROLLER = "document.querySelector('.dgit-detail-scroll')";
/** The commit detail's file list scrolls on its own (DP6 fixture). */
const COMMIT_SCROLLER = "document.querySelector('.dgit-hist-files-scroll')";

describe.skipIf(CHROME === null)("open-note button layout (headless Chrome)", () => {
  let dir = "";
  let chrome: Chrome;
  /** Why the browser never came up, when it did not. Each measurement
   * below skips with this as its note rather than failing on a `rest`
   * that was never taken. */
  let unavailable: string | null = null;
  /** `it`, skipped — visibly, with the reason — when there is no
   * browser to have measured with. */
  const measured = (name: string, fn: () => void) =>
    it(name, (ctx) => {
      if (unavailable !== null) ctx.skip(unavailable);
      fn();
    });
  let rest: Rest;
  let scrolled: Scrolled;
  let tabbed: Focused;
  let deep: Focused;
  let hovered: Hovered;
  let commitRest: Rest;
  let commitDeep: Focused;
  let commitHovered: Hovered;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "dlos-dgit-layout-"));
    const tree = join(dir, "fixture.html");
    writeFileSync(tree, workingTreeFixture());
    chrome = new Chrome(CHROME!, join(dir, "profile"));
    try {
      await chrome.open(pathToFileURL(tree).href);
    } catch (err) {
      // A Chrome path that exists but cannot run is the no-browser case
      // wearing a binary's name (R3-F1). Skip the measurements, saying
      // why, rather than fail a gate over a browser the suite has not
      // got — the same honesty as the describe-level skip above.
      unavailable = err instanceof Error ? err.message : String(err);
      await chrome.close();
      console.warn(`open-button-layout: skipping — ${unavailable}`);
      return;
    }

    rest = await chrome.eval<Rest>(`(() => {
      const b = document.getElementById('o3').getBoundingClientRect();
      return {
        docScrollHeight: document.documentElement.scrollHeight,
        hitTarget: document.elementFromPoint(b.x + 2, b.y + 2).className,
        labelWidth: ${LABEL3}.getBoundingClientRect().width,
        buttonOpacity: getComputedStyle(document.getElementById('o3')).opacity
      };
    })()`);

    scrolled = await chrome.eval<Scrolled>(`(() => {
      ${SCROLLER}.scrollTop = 32;
      const out = {
        rowY: ${ROW3}.getBoundingClientRect().y,
        buttonY: document.getElementById('o3').getBoundingClientRect().y
      };
      ${SCROLLER}.scrollTop = 0;
      return out;
    })()`);

    const focused = (id: string, scroller: string) => `(() => {
      const d = document.getElementById('${id}');
      const br = d.getBoundingClientRect(), sr = ${scroller}.getBoundingClientRect();
      return {
        active: document.activeElement.id,
        focusVisible: d.matches(':focus-visible'),
        buttonOpacity: getComputedStyle(d).opacity,
        windowScrollY: window.scrollY,
        railScrollTop: ${scroller}.scrollTop,
        insideRail: br.top >= sr.top && br.bottom <= sr.bottom
      };
    })()`;
    // The keyboard route, as a user takes it: focus the rail, press a
    // REAL Tab (the first focusable inside is row 0's open button)…
    await chrome.eval("document.querySelector('.dgit-detail').focus(), 0");
    await chrome.pressTab();
    tabbed = await chrome.eval<Focused>(focused("o0", SCROLLER));
    // …then, standing in for 150 more Tabs, script focus onto a deep
    // row's button — which the browser now treats as keyboard focus.
    await chrome.eval("document.getElementById('o150').focus(), 0");
    deep = await chrome.eval<Focused>(focused("o150", SCROLLER));

    // The pointer route: a REAL mouse move over row 3.
    await chrome.eval(`document.activeElement.blur(), ${SCROLLER}.scrollTop = 0`);
    const r = await chrome.eval<{ x: number; y: number; height: number }>(
      `(() => { const r = ${ROW3}.getBoundingClientRect(); return { x: r.x, y: r.y, height: r.height }; })()`
    );
    await chrome.moveMouse(r.x + 40, r.y + r.height / 2);
    hovered = await chrome.eval<Hovered>(`(() => ({
      rowHovered: ${ROW3}.matches(':hover'),
      buttonOpacity: getComputedStyle(document.getElementById('o3')).opacity,
      buttonPosition: getComputedStyle(document.getElementById('o3')).position,
      labelWidth: ${LABEL3}.getBoundingClientRect().width
    }))()`);

    // The commit-detail rail (DP6), on its own page: the same rows and
    // the same button, but under `.dgit-hist-files-scroll` rather than
    // `.dgit-detail-scroll` — so the thing to measure is that THAT
    // scroller is the one a deep focus moves.
    const commit = join(dir, "commit.html");
    writeFileSync(commit, commitFixture());
    await chrome.open(pathToFileURL(commit).href);

    commitRest = await chrome.eval<Rest>(`(() => {
      const b = document.getElementById('c3').getBoundingClientRect();
      return {
        docScrollHeight: document.documentElement.scrollHeight,
        hitTarget: document.elementFromPoint(b.x + 2, b.y + 2).className,
        labelWidth: ${LABEL3}.getBoundingClientRect().width,
        buttonOpacity: getComputedStyle(document.getElementById('c3')).opacity
      };
    })()`);
    await chrome.eval("document.querySelector('.dgit-detail').focus(), 0");
    await chrome.eval("document.getElementById('c150').focus(), 0");
    commitDeep = await chrome.eval<Focused>(focused("c150", COMMIT_SCROLLER));

    await chrome.eval(
      `document.activeElement.blur(), ${COMMIT_SCROLLER}.scrollTop = 0`
    );
    const c = await chrome.eval<{ x: number; y: number; height: number }>(
      `(() => { const r = ${ROW3}.getBoundingClientRect(); return { x: r.x, y: r.y, height: r.height }; })()`
    );
    await chrome.moveMouse(c.x + 40, c.y + c.height / 2);
    commitHovered = await chrome.eval<Hovered>(`(() => ({
      rowHovered: ${ROW3}.matches(':hover'),
      buttonOpacity: getComputedStyle(document.getElementById('c3')).opacity,
      buttonPosition: getComputedStyle(document.getElementById('c3')).position,
      labelWidth: ${LABEL3}.getBoundingClientRect().width
    }))()`);
  }, 60_000);

  afterAll(async () => {
    await chrome?.close();
    if (dir !== "") {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  measured("does not inflate the document: the hidden buttons live inside the rail", () => {
    // Against the ICB, 200 hidden buttons stacked the document to ~5000px.
    expect(rest.docScrollHeight).toBeLessThanOrEqual(WINDOW.height);
  });

  measured("is invisible and inert at rest — the badge under it stays the hit target", () => {
    expect(rest.buttonOpacity).toBe("0");
    expect(rest.hitTarget).toContain("dgit-badge");
  });

  measured("scrolls with its row", () => {
    // At rest the button sits at the row's padding edge (3px in), so the
    // two y's differ by that padding, never by the scroll distance.
    expect(Math.abs(scrolled.buttonY - scrolled.rowY)).toBeLessThan(8);
  });

  measured("a real Tab reaches the button and reveals it", () => {
    expect(tabbed.active).toBe("o0");
    expect(tabbed.focusVisible).toBe(true);
    expect(tabbed.buttonOpacity).toBe("1");
  });

  measured("focusing a deep row's button scrolls the RAIL, not the window, and reveals it", () => {
    expect(deep.active).toBe("o150");
    expect(deep.windowScrollY).toBe(0);
    expect(deep.railScrollTop).toBeGreaterThan(0);
    expect(deep.insideRail).toBe(true);
    expect(deep.focusVisible).toBe(true);
    expect(deep.buttonOpacity).toBe("1");
  });

  measured("a real pointer hover returns the button to flow and the label yields to it", () => {
    expect(hovered.rowHovered).toBe(true);
    expect(hovered.buttonPosition).toBe("static");
    expect(hovered.buttonOpacity).toBe("1");
    expect(hovered.labelWidth).toBeLessThan(rest.labelWidth);
  });

  describe("commit-detail rows (DP6)", () => {
    measured("hide the button inside the rail at rest, inert, with the badge the hit target", () => {
      expect(commitRest.docScrollHeight).toBeLessThanOrEqual(WINDOW.height);
      expect(commitRest.buttonOpacity).toBe("0");
      expect(commitRest.hitTarget).toContain("dgit-badge");
    });

    measured("focusing a deep row's button scrolls the FILE LIST, not the window, and reveals it", () => {
      expect(commitDeep.active).toBe("c150");
      expect(commitDeep.windowScrollY).toBe(0);
      expect(commitDeep.railScrollTop).toBeGreaterThan(0);
      expect(commitDeep.insideRail).toBe(true);
      expect(commitDeep.focusVisible).toBe(true);
      expect(commitDeep.buttonOpacity).toBe("1");
    });

    measured("a real pointer hover reveals the button and the label yields to it", () => {
      expect(commitHovered.rowHovered).toBe(true);
      expect(commitHovered.buttonPosition).toBe("static");
      expect(commitHovered.buttonOpacity).toBe("1");
      expect(commitHovered.labelWidth).toBeLessThan(commitRest.labelWidth);
    });
  });
});

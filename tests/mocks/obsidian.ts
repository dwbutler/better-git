/**
 * Minimal obsidian module stub for unit tests (vitest alias). Only what
 * pure-logic tests touch; view-level behavior stays manual-smoke.
 */
export function normalizePath(path: string): string {
  return path
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^\//, "");
}

/**
 * Records the icon on the element instead of rendering an SVG. The real
 * `setIcon` injects `lucide-<name>`; a no-op cannot tell a test whether
 * a control wears the glyph its face function chose, and some tests turn
 * on exactly that (a save/diskette glyph in both persistence states).
 * Read it back with `iconOf`.
 */
export function setIcon(el: unknown, icon?: string): void {
  if (el && typeof el === "object") {
    (el as { icon?: string }).icon = icon;
  }
}

/** The icon `setIcon` last set on `el`, or null if none was ever set. */
export function iconOf(el: unknown): string | null {
  if (!el || typeof el !== "object") return null;
  return (el as { icon?: string }).icon ?? null;
}

/**
 * Obsidian's tag validity rule, extracted from the installed bundle
 * (obsidian-1.13.4.asar, app.js): `iO(e)` = the FT charset match consumes
 * the whole string AND the ASCII all-digit floor `nO = /^#\d+$/` does not
 * hit. FT is a NEGATIVE class — everything except General Punctuation
 * (U+2000–U+206F), Supplemental Punctuation (U+2E00–U+2E7F), the listed
 * ASCII punctuation, and whitespace is a tag character (emoji included).
 * `\d` is ASCII, so `#١٢٣` and `#１２３` are valid indexed tags.
 */
const VALID_TAG =
  /^#[^\u2000-\u206F\u2E00-\u2E7F'!"#$%&()*+,.:;<=>?@^`{|}~[\]\\\s]+$/;
const ALL_ASCII_DIGITS = /^#\d+$/;

/**
 * Faithful stand-in for Obsidian's `getAllTags(cache)`, transcribed from
 * the extracted 1.13.4 implementation (obsidian-1.13.4.asar: `kD` reads
 * `cache.tags` plus `XT` over the frontmatter):
 *
 *     KT(e, t) → for (var n in e) if (own(e,n) && t.test(n)) return e[n]
 *     GT(e, t) → scalar: [n.trim()]  (ONE candidate, never split)
 *                array : strings only, trimmed
 *     XT(e)    → GT(e, /^tags$/i).filter(e => !!e && !e.includes(" "))
 *                then a leading "#" is added if absent
 *
 * Two things this deliberately does NOT do, both of which it used to:
 *
 * - **It does not validate frontmatter members** against the tag charset
 *   (`FT`) or the all-numeric floor (`nO`). Real `getAllTags` applies
 *   neither; `iO` validity belongs to `getTags()`, the vault-wide corpus.
 *   Modelling a function Obsidian does not have is what once let two
 *   real bugs through — the test asserting "identical to getAllTags"
 *   pinned agreement with a fiction, so it could not fail.
 * - **It does not accept numbers.** `GT` keeps `typeof === "string"`
 *   members only, so `tags: [42]` and `tags: 42` index nothing.
 *
 * The `/^tags$/i` match is case-INSENSITIVE and the FIRST matching key
 * wins (`for…in`, i.e. YAML insertion order), so a note carrying both
 * `TAGS:` and `tags:` has exactly one key Obsidian reads.
 *
 * Returned WITH the `#` prefix, exact duplicates removed. The dedupe is
 * the one place this is knowingly tidier than `kD`, which can emit a tag
 * present in both body and frontmatter twice; every caller here runs
 * `canonicalTags` (which dedupes) over the result, so the difference is
 * unobservable through the module under test — unlike the validity
 * fiction above, which changed membership.
 */
export function getAllTags(
  cache: {
    tags?: { tag: string }[];
    frontmatter?: Record<string, unknown>;
  } | null
): string[] | null {
  if (!cache) return null;
  const out: string[] = [];
  const push = (raw: string): void => {
    const tag = raw.startsWith("#") ? raw : `#${raw}`;
    if (!out.includes(tag)) out.push(tag);
  };
  // Body tags come from the indexer, which only ever emits valid tags —
  // validated here (unlike the frontmatter branch) because that is where
  // the real split lies: `kD` takes `cache.tags` from the indexer, whose
  // own tokenizer applied `iO` before the entry ever reached the cache.
  for (const entry of cache.tags ?? []) {
    const tag = entry.tag.startsWith("#") ? entry.tag : `#${entry.tag}`;
    if (VALID_TAG.test(tag) && !ALL_ASCII_DIGITS.test(tag)) push(tag);
  }
  const frontmatter = cache.frontmatter ?? {};
  // KT: the FIRST own key matching /^tags$/i, and only that key.
  const key = Object.keys(frontmatter).find((k) => /^tags$/i.test(k));
  if (key === undefined) return out;
  const value = frontmatter[key];
  // GT: strings only, trimmed; a scalar is one candidate, never split.
  const candidates = Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : typeof value === "string"
      ? [value]
      : [];
  // XT: drop empties and anything containing a space. No charset check.
  for (const candidate of candidates) {
    const text = candidate.trim();
    if (text !== "" && !text.includes(" ")) push(text);
  }
  return out;
}

interface MenuItemLike {
  setTitle(title: string): MenuItemLike;
  setIcon(icon: string): MenuItemLike;
  onClick(cb: () => void): MenuItemLike;
}

export class Menu {
  /** `icon` is the per-item glyph — how a menu marks its CURRENT value
   *  (`setIcon("check")`), which is the difference between a picker that
   *  shows where it currently sits and one that does not. */
  items: { title: string; icon?: string; onClick: () => void }[] = [];

  addItem(cb: (item: MenuItemLike) => void): this {
    const record: { title: string; icon?: string; onClick: () => void } = {
      title: "",
      onClick: () => undefined
    };
    const item: MenuItemLike = {
      setTitle: (title) => {
        record.title = title;
        return item;
      },
      setIcon: (icon) => {
        record.icon = icon;
        return item;
      },
      onClick: (fn) => {
        record.onClick = fn;
        return item;
      }
    };
    cb(item);
    this.items.push(record);
    return this;
  }

  showAtMouseEvent(_event: unknown): void {
    // no-op in tests
  }

  /** The git pane's row menu opens at a POSITION rather than an event,
   *  because the keyboard entrance (Menu key / Shift+F10) has no mouse
   *  event to open from. Recorded rather than ignored: "did a menu
   *  actually open?" is the assertion behind the collided staged
   *  deletion's refusal (tests/row-actions.test.ts). */
  shownAt: { x: number; y: number }[] = [];

  showAtPosition(pos: { x: number; y: number }): void {
    this.shownAt.push(pos);
  }
}

/**
 * A DOM target that records/removes listeners like FakeEl — for the `window`
 * and `document` a view's date-watcher binds `focus`/`visibilitychange` to via
 * `registerDomEvent`. Kept separate from FakeEl so `contentEl.ownerDocument`
 * can carry a `defaultView` without FakeEl growing document fields.
 */
class FakeEventTarget {
  private handlers: Record<string, ((event: unknown) => void)[]> = {};
  hidden = false;
  defaultView: FakeEventTarget | null = null;
  /** `document.body`: the anchor for overlays a view attaches OUTSIDE its
   *  own pane — the shared confetti layer is created there so a burst can
   *  outlive the pane's next re-render (src/shared/confetti.ts). */
  body: FakeEl = new FakeEl("body");
  /** `Window.innerHeight`, read by the confetti fall math. */
  innerHeight = 800;

  /** `Window.matchMedia`: the confetti's prefers-reduced-motion bail asks
   *  this. Tests flip `reducedMotion` to exercise the bail. */
  reducedMotion = false;

  matchMedia(query: string): { matches: boolean } {
    return {
      matches:
        this.reducedMotion && query.includes("prefers-reduced-motion")
    };
  }

  /** `Document.adoptNode`: the popout follow re-parents the layer. */
  adoptNode(node: FakeEl): FakeEl {
    return node;
  }

  addEventListener(type: string, handler: (event: unknown) => void): void {
    (this.handlers[type] ??= []).push(handler);
  }

  removeEventListener(type: string, handler: (event: unknown) => void): void {
    const list = this.handlers[type];
    if (!list) return;
    this.handlers[type] = list.filter((h) => h !== handler);
  }
}

/**
 * Obsidian's `Component`: the lifecycle unit `MarkdownRenderer.render`
 * takes so post-processor children unload with their owner. Modeled
 * because the jobs dashboard scopes each render pass's renderers under a
 * per-pass child it swaps out on the next pass — the property under test
 * is "N re-renders leave ONE live scope, not N", which needs a faithful
 * load/unload/addChild/removeChild. `ItemView` extends it, as in
 * Obsidian, so the disposer mechanics the views already rely on live
 * here unchanged.
 */
export class Component {
  /** Whether `load()` has run and `unload()` has not — Obsidian's
   *  `_loaded`. A child added to a loaded parent loads immediately. */
  loaded = false;
  children: Component[] = [];
  /** Teardown thunks registered by `registerDomEvent`/`register`, run on
   *  unload — mirrors Obsidian's Component lifecycle so a view's DOM listeners
   *  are actually removed when the leaf closes. */
  private disposers: (() => void)[] = [];

  load(): void {
    if (this.loaded) return;
    this.loaded = true;
    this.onload();
    for (const child of this.children) child.load();
  }

  onload(): void {
    // subclasses override
  }

  /**
   * Obsidian tears a component down by running every registered disposer
   * (removing DOM listeners), unloading its children, then `onunload`.
   * Views expose this as the seam a test can call to observe listener
   * removal.
   */
  unload(): void {
    if (!this.loaded) return;
    this.loaded = false;
    for (const dispose of this.disposers.splice(0)) dispose();
    for (const child of this.children) child.unload();
    this.onunload();
  }

  onunload(): void {
    // subclasses override
  }

  addChild<T extends Component>(child: T): T {
    this.children.push(child);
    if (this.loaded) child.load();
    return child;
  }

  removeChild<T extends Component>(child: T): T {
    this.children = this.children.filter((c) => c !== child);
    child.unload();
    return child;
  }

  /**
   * Obsidian's Component.registerDomEvent: bind `handler` to `el` and remember
   * how to unbind it, so unloading the component removes the listener. Modeled
   * faithfully because the planner's link wiring relies on exactly this — the
   * click/auxclick handlers must go on `contentEl` at open and come off at
   * close.
   */
  registerDomEvent(
    el: { addEventListener: (t: string, h: (e: unknown) => void) => void; removeEventListener: (t: string, h: (e: unknown) => void) => void },
    type: string,
    handler: (event: unknown) => void
  ): void {
    el.addEventListener(type, handler);
    this.disposers.push(() => el.removeEventListener(type, handler));
  }

  /** Component.register: remember an arbitrary teardown thunk. */
  register(cb: () => void): void {
    this.disposers.push(cb);
  }

  /** Component.registerEvent: the vault event refs the view registers have no
   *  observable teardown in tests, so this is inert. */
  registerEvent(_ref: unknown): void {
    // no-op in tests
  }

  /** Component.registerInterval: records nothing the tests read; the id would
   *  be cleared on unload by the real thing, immaterial here. */
  registerInterval(id: number): number {
    return id;
  }
}

/** `MarkdownRenderChild`: a Component owning a rendered container. */
export class MarkdownRenderChild extends Component {
  constructor(public containerEl: unknown) {
    super();
  }
}

/* Minimal class/value stubs so modules with Obsidian runtime imports
 * (e.g. the chat view, tested only through its pure exports) load. */
export class ItemView extends Component {
  contentEl = new FakeEl();
  /**
   * Obsidian's view root. Real views reach their render host as
   * `containerEl.children[1]` — index 0 is the view header, index 1 the
   * content — so the fake mirrors that shape: two children, the second
   * being `contentEl`. Without it a view whose `onOpen` renders into
   * `containerEl.children[1]` cannot be driven headless at all.
   */
  containerEl = new FakeEl();

  constructor(public leaf: unknown) {
    super();
    // A view attached to a leaf is a LOADED component in Obsidian (the
    // leaf loads it before onOpen), so children added during render load
    // immediately — the shape the per-pass render scope depends on.
    this.loaded = true;
    this.containerEl.createDiv({ cls: "view-header" });
    this.contentEl.parent = this.containerEl;
    this.containerEl.children.push(this.contentEl);
    // `registerDateWatcher` reads `contentEl.ownerDocument.defaultView`; give
    // the fake tree a document/window pair that record listeners.
    const win = new FakeEventTarget();
    const doc = new FakeEventTarget();
    doc.defaultView = win;
    (this.contentEl as unknown as { ownerDocument: FakeEventTarget }).ownerDocument =
      doc;
  }

  /**
   * Obsidian tears a view down by unloading its component (every
   * registered disposer runs, children unload) and then calls `onClose`.
   * Tests drive this via `onClose()` on the concrete view; that override
   * calls `super.onClose()` only if it chooses to, so `unload()` (inherited
   * from Component) is the seam a test can call to observe teardown.
   */
  onClose(): Promise<void> {
    this.unload();
    return Promise.resolve();
  }
}

/**
 * Fake element tree — enough of Obsidian's augmented HTMLElement for the
 * wizard's render path to run headless (the wizard state machine is
 * tested by driving the REAL renders and clicking the REAL buttons,
 * because pure-function tests proved not to constrain the call sites).
 *
 * Tests assert on `allText()` — what the user would actually read —
 * rather than on private step state.
 */
export class FakeEl {
  children: FakeEl[] = [];
  /** Set by createEl, so `remove()` and adjacent-insert can find their host. */
  parent: FakeEl | null = null;
  settings: Setting[] = [];
  text = "";
  classes: string[] = [];
  attrs: Record<string, string> = {};
  href: string | null = null;
  scrollTop = 0;
  scrollHeight = 0;

  /**
   * Enough of CSSStyleDeclaration for render paths that set custom properties
   * (the planner sets per-group colors inline, which is what lets sections
   * discovered at runtime be colored at all). Records rather than applies.
   */
  style = {
    props: {} as Record<string, string>,
    setProperty(name: string, value: string): void {
      this.props[name] = value;
    },
    getPropertyValue(name: string): string {
      return this.props[name] ?? "";
    }
  };

  /** Obsidian's `setCssProps`: custom properties in bulk, recorded the
   *  same way `style.setProperty` records one (the git pane's rows carry
   *  their tree depth as `--dgit-depth`, so renderRow cannot run on a
   *  FakeEl without it — tests/open-button-render.test.ts). */
  setCssProps(props: Record<string, string>): void {
    for (const [name, value] of Object.entries(props)) {
      this.style.setProperty(name, value);
    }
  }

  /** Input value, for form elements. */
  value = "";
  private handlers: Record<string, ((event: unknown) => void)[]> = {};

  constructor(
    public tag = "div",
    opts?: {
      text?: string;
      cls?: string;
      href?: string;
      value?: string;
      attr?: Record<string, string>;
    }
  ) {
    if (opts?.text) this.text = opts.text;
    // `value` is part of Obsidian's DomElementInfo and the jobs dashboard
    // builds its sort `<option>`s with it. Without this the options carry
    // no value at all, so a test asking "what does this control offer?"
    // silently reads "" for every one.
    if (opts?.value !== undefined) this.value = opts.value;
    if (opts?.cls) this.classes.push(...opts.cls.split(" "));
    if (opts?.href) this.href = opts.href;
    if (opts?.attr) Object.assign(this.attrs, opts.attr);
  }

  createEl(
    tag: string,
    opts?: {
      text?: string;
      cls?: string;
      href?: string;
      value?: string;
      attr?: Record<string, string>;
    }
  ): FakeEl {
    const child = new FakeEl(tag, opts);
    child.parent = this;
    this.children.push(child);
    return child;
  }

  createDiv(opts?: { text?: string; cls?: string }): FakeEl {
    return this.createEl("div", opts);
  }

  createSpan(opts?: { text?: string; cls?: string }): FakeEl {
    return this.createEl("span", opts);
  }

  /** Obsidian's `createSvg`: same as createEl, in the SVG namespace. The
   *  focus pane's countdown ring is built with it, so a view-render test
   *  cannot run without it. */
  createSvg(
    tag: string,
    opts?: { cls?: string; attr?: Record<string, string | number> }
  ): FakeEl {
    const child = new FakeEl(tag, {
      cls: opts?.cls,
      attr: opts?.attr
        ? Object.fromEntries(
            Object.entries(opts.attr).map(([k, v]) => [k, String(v)])
          )
        : undefined
    });
    child.parent = this;
    this.children.push(child);
    return child;
  }

  /** `Node.appendChild`: re-parent an existing node onto this one. Render
   *  paths use it to reorder children they created earlier. */
  appendChild(child: FakeEl): FakeEl {
    child.remove();
    child.parent = this;
    this.children.push(child);
    return child;
  }

  /** Records the call; the fact that a focused input asked to be scrolled
   *  into view is the invariant, not any geometry node can't produce. */
  scrollIntoViewCalls = 0;

  scrollIntoView(_options?: unknown): void {
    this.scrollIntoViewCalls++;
    this.focusLog.push("scrollIntoView");
  }

  /** Fixed zero rect: the confetti origin math runs, nothing asserts on it. */
  getBoundingClientRect(): {
    left: number;
    top: number;
    width: number;
    height: number;
  } {
    return { left: 0, top: 0, width: 0, height: 0 };
  }

  /** Web Animations API stand-in — records that a burst was requested. */
  animations: unknown[] = [];

  animate(keyframes: unknown, options: unknown): { onfinish: (() => void) | null } {
    this.animations.push({ keyframes, options });
    return { onfinish: null };
  }

  addEventListener(type: string, handler: (event: unknown) => void): void {
    (this.handlers[type] ??= []).push(handler);
  }

  /**
   * Remove a previously registered listener, matched by identity like the DOM.
   * Present so a torn-down `registerDomEvent` listener (see the mock ItemView)
   * genuinely stops firing on `dispatch` — the lifecycle the planner's link
   * wiring depends on.
   */
  removeEventListener(type: string, handler: (event: unknown) => void): void {
    const list = this.handlers[type];
    if (!list) return;
    this.handlers[type] = list.filter((h) => h !== handler);
  }

  /** How many listeners are registered for `type` — lets a test assert a
   *  handler was bound exactly once (no duplicate click/auxclick wiring). */
  listenerCount(type: string): number {
    return (this.handlers[type] ?? []).length;
  }

  /** Test hook: fire the handlers a real DOM event would reach. */
  dispatch(
    type: string,
    // Both no-ops by default, so a handler that guards its own bubbling
    // (the filter row's unpin button) does not crash a
    // test that did not think to supply one. FakeEl does not model
    // bubbling at all — a click here reaches only THIS element's own
    // handlers — so `stopPropagation` is a shape, not a behavior, and a
    // test asserting non-propagation must assert the OUTCOME (the parent
    // filter stayed unselected) rather than that this was called.
    event: unknown = {
      preventDefault: () => undefined,
      stopPropagation: () => undefined
    }
  ): void {
    for (const handler of [...(this.handlers[type] ?? [])]) handler(event);
  }

  /**
   * `Element.closest` subset for the link resolver: walk self-then-ancestors
   * for the first node matching a `tag.class[.class]` selector (e.g.
   * `a.internal-link`). Enough for `internalLinkTextOf` to find the anchor a
   * click landed inside, so the REAL resolver runs against the fake tree.
   */
  closest(selector: string): FakeEl | null {
    const parts = selector.split(".");
    const wantTag = parts[0];
    const wantClasses = parts.slice(1).filter((s) => s.length > 0);
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    let node: FakeEl | null = this;
    while (node) {
      const tagOk = wantTag === "" || node.tag === wantTag;
      const classOk = wantClasses.every((c) => node!.classes.includes(c));
      if (tagOk && classOk) return node;
      node = node.parent;
    }
    return null;
  }

  /** `Element.textContent`: this node's own text plus every descendant's, in
   *  order. `internalLinkTextOf` falls back to it when an anchor carries no
   *  `data-href`/`href`. */
  get textContent(): string {
    return [this.text, ...this.children.map((c) => c.textContent)]
      .filter((p) => p.length > 0)
      .join("");
  }

  /** Class-selector subset (".a" or ".a.b"), descendants only — enough
   *  for tests to find rendered elements by class.
   *
   *  ⚠️ IT MATCHES CLASS NAMES ONLY, AND FAILS SILENTLY ON ANYTHING ELSE.
   *  The selector is split on "." and every token must be a class, so a
   *  pseudo-class, a comma group, or a `tag.class` form yields tokens no
   *  element can carry and returns `null` EVERY TIME — never an error.
   *
   *  That matters because production code asks real CSS questions. Both
   *  `AffirmationsView.inputFocused()` and `HabitsView`'s equivalent use
   *  `"input.dlos-…-add-input:focus"`, which is unconditionally `null` here —
   *  so a focus-deferral test written against this mock PASSES FOR THE WRONG
   *  REASON. See tests/affirmations/refresh-focus.test.ts, which installs a
   *  small real matcher on its own rootEl and self-checks that it stays
   *  effective. Widen this method rather than copying that shim if a third
   *  view needs it. */
  querySelector(selector: string): FakeEl | null {
    const wanted = selector.split(".").filter((s) => s.length > 0);
    for (const child of this.children) {
      if (wanted.every((cls) => child.classes.includes(cls))) return child;
      const hit = child.querySelector(selector);
      if (hit) return hit;
    }
    return null;
  }

  /** Depth-first: every descendant carrying the class. */
  findAllByClass(cls: string): FakeEl[] {
    const out: FakeEl[] = [];
    for (const child of this.children) {
      if (child.classes.includes(cls)) out.push(child);
      out.push(...child.findAllByClass(cls));
    }
    return out;
  }

  setAttr(name: string, value: string): void {
    this.attrs[name] = value;
    if (name === "href") this.href = value;
  }

  /**
   * Every `<a href>` in this subtree, including inside Setting rows.
   * Tests assert on this rather than on URL text: a URL the user has to
   * retype is not a link, and text-only assertions cannot tell the
   * difference.
   */
  links(): { text: string; href: string }[] {
    const out: { text: string; href: string }[] = [];
    if (this.tag === "a" && this.href) {
      out.push({ text: this.text, href: this.href });
    }
    for (const child of this.children) out.push(...child.links());
    for (const setting of this.settings) out.push(...setting.links());
    return out;
  }

  empty(): void {
    this.children = [];
    this.settings = [];
    this.text = "";
  }

  setText(text: string): void {
    this.text = text;
  }

  appendText(text: string): void {
    this.text += text;
  }

  /** Obsidian's HTMLElement extensions. The voice step hides its output
   *  pane until an install starts;
   *  without these the real render path throws instead of rendering. */
  hidden = false;

  hide(): void {
    this.hidden = true;
  }

  show(): void {
    this.hidden = false;
  }

  /** Obsidian's `isShown()`. The chat composer's deferred focus is gated
   *  on it, so a render-driving test needs it to answer honestly. */
  isShown(): boolean {
    return !this.hidden;
  }

  addClass(cls: string): void {
    if (!this.classes.includes(cls)) this.classes.push(cls);
  }

  /** Obsidian's `setCssProps`: custom properties on the element's own
   *  style. The git pane's tree rows carry their indent depth this way
   *  (`--dgit-depth`), so a test that RENDERS a folder row needs it to
   *  exist at all — without it the render throws before any assertion
   *  about the row's button can run. Recorded rather than ignored, since
   *  the depth is the row's only visual indentation. */
  cssProps: Record<string, string> = {};

  setCssProps(props: Record<string, string>): void {
    Object.assign(this.cssProps, props);
  }

  removeClass(cls: string): void {
    this.classes = this.classes.filter((c) => c !== cls);
  }

  /** Obsidian's `toggleClass(cls, on)`: add when `on`, remove otherwise.
   *  Idempotent like the real one — a class list is a set, so repeated
   *  toggles must not accumulate duplicates. */
  toggleClass(cls: string, on: boolean): void {
    if (on) this.addClass(cls);
    else this.removeClass(cls);
  }

  /** The DOM's own `classList`, delegating to the same array `classes`
   *  exposes — view code reaches for both idioms (`addClass` is
   *  Obsidian's extension, `classList.toggle` is the platform's), and a
   *  mock carrying only one silently no-ops the other. */
  get classList(): {
    add(cls: string): void;
    remove(cls: string): void;
    contains(cls: string): boolean;
    toggle(cls: string, on?: boolean): void;
  } {
    return {
      add: (cls: string) => this.addClass(cls),
      remove: (cls: string) => this.removeClass(cls),
      contains: (cls: string) => this.classes.includes(cls),
      toggle: (cls: string, on?: boolean) => {
        this.toggleClass(cls, on ?? !this.classes.includes(cls));
      }
    };
  }

  /** Focus count, so tests can assert focus was restored. Real focus has
   *  no observable state here; the call itself is the fact under test. */
  focusCalls = 0;

  /**
   * Every `focus()` and `setSelectionRange()` on this element, in call
   * order. Position alone is not enough to test caret behavior: this mock
   * records whatever `setSelectionRange` is given, while a real browser
   * DISCARDS a selection written to a blurred element. The ORDER is the
   * invariant a browser actually enforces, and it is the one thing about
   * this that jsdom/node can check.
   */
  focusLog: string[] = [];

  focus(): void {
    this.focusCalls++;
    this.focusLog.push("focus");
  }

  hasClass(cls: string): boolean {
    return this.classes.includes(cls);
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }

  /** Insert `child` at the front, as Obsidian's render paths do for chevrons. */
  prepend(child: FakeEl): void {
    this.children.unshift(child);
  }

  /** Detach from the parent that holds this node, if any. */
  remove(): void {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }

  /**
   * Only the two positions the planner uses: `afterbegin` (top of the add
   * row's group body) and `afterend` (just past the group head).
   */
  insertAdjacentElement(position: string, el: FakeEl): void {
    if (position === "afterbegin") {
      this.children.unshift(el);
      el.parent = this;
      return;
    }
    if (position === "afterend" && this.parent) {
      const at = this.parent.children.indexOf(this);
      this.parent.children.splice(at + 1, 0, el);
      el.parent = this.parent;
    }
  }

  select(): void {
    /* no-op: selection has no observable effect on the fake tree */
  }

  /** Caret/selection offsets, as a real form element carries them. A
   *  browser textarea reports 0/0 until something moves the caret, and so
   *  does this — which is exactly the buggy state the seeding paths used
   *  to leave behind, so a test asserting `value.length` is falsifiable. */
  selectionStart = 0;
  selectionEnd = 0;

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
    this.focusLog.push(`setSelectionRange(${start},${end})`);
  }

  /** Every visible string in this subtree, including Setting rows. */
  allText(): string {
    const parts = [this.text];
    for (const child of this.children) parts.push(child.allText());
    for (const setting of this.settings) parts.push(setting.allText());
    return parts.filter((p) => p.length > 0).join("\n");
  }

  /** Depth-first search for a clickable button by its visible label. */
  findButton(label: string): FakeButton | null {
    for (const setting of this.settings) {
      const hit = setting.buttons.find((b) => b.label === label);
      if (hit) return hit;
    }
    for (const child of this.children) {
      const hit = child.findButton(label);
      if (hit) return hit;
    }
    return null;
  }
}

export class FakeButton {
  label = "";
  cta = false;
  disabled = false;
  private handler: (() => void) | null = null;

  setButtonText(label: string): this {
    this.label = label;
    return this;
  }

  setCta(): this {
    this.cta = true;
    return this;
  }

  /** Destructive styling (the key's Clear button wears it). */
  warning = false;

  setWarning(): this {
    this.warning = true;
    return this;
  }

  setDisabled(disabled: boolean): this {
    this.disabled = disabled;
    return this;
  }

  onClick(handler: () => void): this {
    this.handler = handler;
    return this;
  }

  /** Simulate the user's click. Throws on a disabled button — a test
   * clicking one is asserting an interaction the user cannot perform. */
  click(): void {
    if (this.disabled) throw new Error(`button "${this.label}" is disabled`);
    this.handler?.();
  }
}

export class Modal {
  contentEl = new FakeEl();
  titleEl = new FakeEl();
  modalEl = new FakeEl();
  closed = false;

  constructor(public app: unknown) {}

  /**
   * Present because subclasses call `super.onOpen()` / `super.onClose()`;
   * the real `Modal` defines both as no-ops. Omitting them made a subclass
   * that chains to super throw the moment `close()` actually invoked the
   * hook (found when this mock's `close()` was made faithful).
   */
  onOpen(): void {}
  onClose(): void {}

  open(): void {
    (this as { onOpen?: () => void }).onOpen?.();
  }

  /**
   * Calls `onClose()`, like the real one does — and like the real one, it is
   * NOT idempotent: a second `close()` fires `onClose()` again. Both
   * properties matter. A stub that merely set a flag made every
   * modal-lifecycle path untestable, which is how a re-entrancy defect
   * in `divergent-affirmations/seed-picker.ts` got as far as code
   * review.
   *
   * Verified against Obsidian 1.13.7's own `close()`, which pops the scope,
   * detaches, then calls `onClose()` with no already-closed guard.
   */
  close(): void {
    this.closed = true;
    (this as { onClose?: () => void }).onClose?.();
  }
}

/** Base for the vault-file pickers; tests never open one, they only need
 *  the class to exist so modules that subclass it can be imported. */
export class FuzzySuggestModal<T> extends Modal {
  /** Items the subclass would offer; unused, but keeps `T` load-bearing. */
  items: T[] = [];
  setPlaceholder(_placeholder: string): void {}
}

/** Mirrors the sliver of `Keymap` the link handlers use: `isModEvent` reports
 *  whether a modifier is held (cmd/ctrl → new tab, etc.). The mock reads the
 *  standard modifier flags off the event so wiring tests can drive it. */
export const Keymap = {
  isModEvent(evt?: { ctrlKey?: boolean; metaKey?: boolean }): boolean | string {
    return Boolean(evt && (evt.ctrlKey || evt.metaKey));
  }
};

export class Notice {
  /** Messages raised since the last `Notice.clear()`. Recorded so tests can
   *  assert on user-facing text (unresolved chat links). */
  static messages: string[] = [];
  static clear(): void {
    Notice.messages = [];
  }
  constructor(message?: string) {
    if (typeof message === "string") Notice.messages.push(message);
  }
  /** A sticky progress Notice is hidden when its work ends. */
  hide(): void {}
}

/** Mirrors Obsidian's `parseLinktext`: splits `path#subpath` / `path^block`.
 *  Real Obsidian keeps the `#`/`^` marker in `subpath`; only `path` matters to
 *  the code under test, but the shape is preserved so it stays faithful. */
export function parseLinktext(linktext: string): {
  path: string;
  subpath: string;
} {
  const index = linktext.search(/[#^]/);
  if (index === -1) return { path: linktext, subpath: "" };
  return {
    path: linktext.slice(0, index),
    subpath: linktext.slice(index)
  };
}

export class Setting {
  name = "";
  desc = "";
  descEl: FakeEl | null = null;
  /** The row's own element, for callers that style it (`mod-warning`). */
  settingEl = new FakeEl();
  buttons: FakeButton[] = [];

  constructor(el: unknown) {
    if (el instanceof FakeEl) el.settings.push(this);
  }

  setName(name: string): this {
    this.name = name;
    return this;
  }

  /** Records that this row is a section heading rather than a control. */
  heading = false;

  setHeading(): this {
    this.heading = true;
    return this;
  }

  /** Obsidian accepts a string or a DocumentFragment here; the wizard
   *  passes a fragment when the description contains a real link. */
  setDesc(desc: string | FakeEl): this {
    if (typeof desc === "string") {
      this.desc = desc;
      this.descEl = null;
    } else {
      this.descEl = desc;
      this.desc = desc.allText();
    }
    return this;
  }

  /** Links inside a fragment description. */
  links(): { text: string; href: string }[] {
    return this.descEl ? this.descEl.links() : [];
  }

  addButton(cb: (b: FakeButton) => void): this {
    const button = new FakeButton();
    cb(button);
    this.buttons.push(button);
    return this;
  }

  addText(cb: (t: unknown) => void): this {
    this.textCount += 1;
    const input = new FakeEl("input");
    cb({
      inputEl: input,
      setValue: () => ({ onChange: () => undefined }),
      setPlaceholder: () => ({
        setValue: () => ({ onChange: () => undefined })
      }),
      onChange: () => undefined
    });
    return this;
  }

  /** How many text inputs this Setting rendered — 0 means the control was
   *  not offered at all, which is a different thing from a disabled one. */
  textCount = 0;
  toggles: { value: boolean; onChange?: (v: boolean) => void }[] = [];
  dropdowns: {
    options: { id: string; label: string }[];
    value: string;
    onChange?: (v: string) => void;
  }[] = [];

  addToggle(cb: (t: unknown) => void): this {
    const record: { value: boolean; onChange?: (v: boolean) => void } = {
      value: false
    };
    const api = {
      setValue: (v: boolean) => {
        record.value = v;
        return api;
      },
      onChange: (fn: (v: boolean) => void) => {
        record.onChange = fn;
        return api;
      },
      setDisabled: () => api
    };
    cb(api);
    this.toggles.push(record);
    return this;
  }

  addDropdown(cb: (d: unknown) => void): this {
    const record: {
      options: { id: string; label: string }[];
      value: string;
      onChange?: (v: string) => void;
    } = { options: [], value: "" };
    const api = {
      addOption: (id: string, label: string) => {
        record.options.push({ id, label });
        return api;
      },
      setValue: (v: string) => {
        record.value = v;
        return api;
      },
      onChange: (fn: (v: string) => void) => {
        record.onChange = fn;
        return api;
      },
      setDisabled: () => api
    };
    cb(api);
    this.dropdowns.push(record);
    return this;
  }

  allText(): string {
    return [this.name, this.desc].filter((p) => p.length > 0).join("\n");
  }
}
export class WorkspaceLeaf {}

/**
 * Vault file stand-in. The jobs view's write path gates on
 * `file instanceof TFile` before touching `processFrontMatter`, so a
 * production-shaped write test (tests/divergent-jobs/view-write.test.ts)
 * needs a real class here — a plain object literal would be refused by
 * the very guard under test.
 */
export class TFile {
  constructor(public path = "") {}
}

/** Desktop vault adapter stand-in: real code branches on
 *  `adapter instanceof FileSystemAdapter` before calling getBasePath(),
 *  so integration tests hand one of THESE to point code at a real
 *  directory (the git review-seam tests point it at a temp repo). */
export class FileSystemAdapter {
  constructor(private basePath = "") {}
  getBasePath(): string {
    return this.basePath;
  }
}

/**
 * Minimal Plugin base so a composition root can be instantiated in
 * tests. Added for the affirmations plugin's reminder scheduling: the
 * tick/manual-pick serialization and the persist-before-fallible-read
 * policy live on the Plugin subclass, so they cannot be exercised
 * through the pure modules alone.
 *
 * `data` stands in for data.json — `saveData` records every write so a test
 * can assert what would have reached disk at the moment a read rejected.
 * Lifecycle registration methods are inert: tests drive the plugin's own
 * methods directly rather than relying on Obsidian's callbacks.
 */
export class Plugin {
  /** The persisted blob, i.e. data.json. */
  data: unknown = null;
  /** Every value handed to saveData, oldest first. */
  saves: unknown[] = [];
  registeredIntervals: number[] = [];

  constructor(
    public app: unknown = {},
    public manifest: unknown = {}
  ) {}

  async loadData(): Promise<unknown> {
    return this.data;
  }

  async saveData(data: unknown): Promise<void> {
    // Structured-clone the snapshot so later in-memory mutation of the same
    // object cannot retroactively rewrite what a test observed being saved.
    this.data = JSON.parse(JSON.stringify(data)) as unknown;
    this.saves.push(this.data);
  }

  registerInterval(id: number): number {
    this.registeredIntervals.push(id);
    return id;
  }

  registerView(): void {
    // no-op in tests
  }
  addRibbonIcon(): unknown {
    return {};
  }
  addCommand(): unknown {
    return {};
  }
  addSettingTab(): void {
    // no-op in tests
  }
  register(): void {
    // no-op in tests
  }
  registerEvent(): void {
    // no-op in tests
  }
}

/** Settings-tab base. The declarative half (getSettingDefinitions and the
 *  control value hooks) is tested; display() only by the manual smoke pass. */
export class PluginSettingTab {
  containerEl: FakeEl = new FakeEl("div");
  constructor(
    public app: unknown,
    public plugin: unknown
  ) {}
  /** How many times a setter asked Obsidian to re-check `disabled`. */
  domStateRefreshes = 0;
  display(): void {
    // no-op in tests
  }
  refreshDomState(): void {
    this.domStateRefreshes++;
  }
}
/** `isWin` is stated FALSE rather than left undefined: the vault-root
 *  prompt fragment branches on it (its Windows syntax), and a missing
 *  field would make the POSIX default an accident of falsiness instead
 *  of a modelled platform. */
export const Platform = { isDesktopApp: true, isWin: false };

/** The Obsidian version `requireApiVersion` answers for; tests may lower it. */
export const apiVersion = { current: "1.16.0" };
export function requireApiVersion(version: string): boolean {
  const parts = (v: string) => v.split(".").map(Number);
  const [have, want] = [parts(apiVersion.current), parts(version)];
  for (let i = 0; i < 3; i++) {
    if ((have[i] ?? 0) !== (want[i] ?? 0)) return (have[i] ?? 0) > (want[i] ?? 0);
  }
  return true;
}
/**
 * The real renderer parses `markdown` and appends the result into `el`. The
 * stub does the one part tests depend on: the text ends up in the element, so
 * a rendered task row can be identified by what it says. Without this every
 * `.dlos-text` is empty and view tests have to reach for the row's action
 * handlers to work out which task they are looking at — which stops working
 * the moment a row legitimately has no actions.
 *
 * No Markdown is interpreted; the raw source is the text. Tests that care
 * about formatting belong against the real renderer, which is manual-smoke.
 */
export const MarkdownRenderer = {
  render: (
    _app: unknown,
    markdown: string,
    el: unknown,
    _sourcePath?: string,
    _component?: unknown
  ): Promise<void> => {
    if (el instanceof FakeEl) el.createEl("p", { text: markdown });
    return Promise.resolve();
  }
};

/**
 * Obsidian augments `globalThis` with `createFragment`. Returns a bare
 * FakeEl acting as a fragment root: `appendText` and `createEl` behave
 * as they do on any element, which is all the code under test uses.
 */
export function createFragment(): FakeEl {
  return new FakeEl("fragment");
}
(globalThis as unknown as { createFragment: () => FakeEl }).createFragment =
  createFragment;

/**
 * `requestUrl` — Obsidian's CORS-free HTTP, and the only way the
 * Telegram file host can be reached from the renderer. Tests script it
 * with `setRequestUrlHandler` so the PRODUCTION binary transport can be
 * driven for real instead of only through its injected fake — which is
 * exactly the gap that let a CORS-blocked `fetch` ship through repeated
 * review.
 *
 * Unhandled by default: a test that reaches the network without saying so
 * should fail loudly rather than silently get an empty 200.
 */
export interface RequestUrlParam {
  url: string;
  method?: string;
  contentType?: string;
  body?: string | ArrayBuffer;
  headers?: Record<string, string>;
  throw?: boolean;
}

export interface RequestUrlResponse {
  status: number;
  headers: Record<string, string>;
  arrayBuffer: ArrayBuffer;
  json: unknown;
  text: string;
}

type RequestUrlHandler = (
  param: RequestUrlParam
) => RequestUrlResponse | Promise<RequestUrlResponse>;

let requestUrlHandler: RequestUrlHandler | null = null;

/** Install a scripted responder; returns a restore function. */
export function setRequestUrlHandler(
  handler: RequestUrlHandler | null
): () => void {
  const previous = requestUrlHandler;
  requestUrlHandler = handler;
  return () => {
    requestUrlHandler = previous;
  };
}

export function requestUrl(
  request: RequestUrlParam | string
): Promise<RequestUrlResponse> {
  const param = typeof request === "string" ? { url: request } : request;
  if (!requestUrlHandler) {
    return Promise.reject(
      new Error(
        `requestUrl was called with no scripted handler: ${param.url}`
      )
    );
  }
  return Promise.resolve(requestUrlHandler(param));
}

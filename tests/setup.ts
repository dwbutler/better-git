/**
 * The plugin runs in Obsidian's renderer, where `window` is the global
 * object, and its timers go through `window.setTimeout` for popout-window
 * compatibility. The tests run in Node, which has no `window`: alias it to
 * the global so those calls resolve to Node's timers (and to Vitest's fake
 * timers when a test installs them, since those replace the globals).
 */
const g = globalThis as { window?: unknown };
if (g.window === undefined) g.window = globalThis;

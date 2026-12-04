/**
 * Runtime seam onto the chat plugin (CR-2026-08-13-session-commit-walk):
 * the git plugin NEVER imports chat code — cross-plugin contact is
 * `app.plugins.plugins["divergent-agent"]` behind this locally
 * declared interface, presence- and shape-checked, degrading to null
 * (the "Catch up on review" button simply hides) when the plugin is
 * absent, disabled, or older than the method. The mirror image, in the
 * opposite direction, of the chat plugin's `src/chat/git-seam.ts`
 * (ADR-2026-07-18-suite-plugin-interop #3).
 */

/** The public runtime method this CR adds to the chat plugin's class
 *  (`startCatchupReview` in the chat main.ts). Declared HERE (git-side)
 *  as a structural mirror, never imported. */
export interface ChatCatchupSeam {
  startCatchupReview(): Promise<{ ok: true } | { ok: false; reason: string }>;
}

/** The `apiVersions.startCatchupReview` this seam needs the chat plugin
 *  to be at (CR-2026-09-07-plugin-rename-divergent-agent, DP1). It sits
 *  beside the interface it guards, because the two change together: a
 *  chat-side signature change bumps the number there and here. */
export const REQUIRED_START_CATCHUP_REVIEW = 1;

/** The slice of `App` the accessor reads. Structural so tests can hand
 *  in plain objects. */
export interface AppWithPlugins {
  plugins?: {
    plugins?: Record<string, unknown>;
  };
}

const CHAT_PLUGIN_ID = "divergent-agent";

/**
 * Resolve the seam, or null when it cannot serve: plugin missing (not
 * installed OR disabled — Obsidian only lists enabled plugins here) or
 * missing the method (an older build). Takes `unknown` because `App`'s
 * typings don't declare `plugins` — this accessor is the git plugin's
 * one sanctioned undeclared-surface read (same ADR pattern as
 * `gitReviewSeam`).
 */
export function chatCatchupSeam(app: unknown): ChatCatchupSeam | null {
  const plugin = (app as AppWithPlugins).plugins?.plugins?.[CHAT_PLUGIN_ID];
  if (typeof plugin !== "object" || plugin === null) return null;
  const candidate = plugin as Partial<Record<keyof ChatCatchupSeam, unknown>>;
  if (typeof candidate.startCatchupReview !== "function") return null;
  if (
    !satisfiesApiVersion(
      plugin,
      "startCatchupReview",
      REQUIRED_START_CATCHUP_REVIEW
    )
  ) {
    return null;
  }
  return plugin as ChatCatchupSeam;
}

/**
 * Is the chat plugin's `apiVersions[method]` at least `required`?
 *
 * Declared HERE rather than imported, like every other cross-plugin
 * shape in this file — the extractability boundary forbids the import
 * (ADR-2026-07-18-suite-plugin-interop), so each sibling carries its own
 * copy. Deliberate duplication, same as the interface above.
 *
 * Total over `unknown` and it NEVER THROWS: an absent `apiVersions` (a
 * chat plugin predating the map), an absent key, a non-numeric value,
 * and `NaN` all read as "too old" and degrade. Fail-closed is the whole
 * point — a version check that threw would turn a hidden button into a
 * crashed pane (the chat-api.ts `coerceResult` discipline).
 */
function satisfiesApiVersion(
  plugin: unknown,
  method: string,
  required: number
): boolean {
  if (typeof plugin !== "object" || plugin === null) return false;
  const versions = (plugin as Record<string, unknown>).apiVersions;
  if (typeof versions !== "object" || versions === null) return false;
  const actual = (versions as Record<string, unknown>)[method];
  // EXACT equality, not `>=` (code review round 1, P1 — and a defect in
  // the CR's own DP1 as first written). The integer counts BREAKING
  // changes: it is bumped when a method's signature or semantics change
  // incompatibly. So a HIGHER number does not mean "newer, therefore
  // fine" — it means "a contract this caller was not written against".
  // Accepting it would invoke the changed method with the old call
  // shape, which is precisely the skew this gate exists to prevent, and
  // it is the likely ordering in the store: the chat plugin updates
  // first, siblings follow.
  //
  // `typeof NaN === "number"`, and `NaN === required` is false, so NaN
  // still degrades by the comparison rather than needing its own branch.
  return typeof actual === "number" && actual === required;
}

/**
 * Failure reason of a start result, or null when the start succeeded.
 * Total over `unknown` — the seam call crosses a version boundary, so a
 * skewed shape must read as a failure with a reason, never a throw
 * (the chat-api.ts coercion discipline, on this side of the fence).
 */
export function startFailureReason(result: unknown): string | null {
  if (typeof result === "object" && result !== null) {
    const r = result as Record<string, unknown>;
    if (r.ok === true) return null;
    if (r.ok === false) {
      return typeof r.reason === "string" ? r.reason : "no reason given";
    }
  }
  return "chat plugin returned an unrecognized result (version skew?)";
}

export interface CatchupButtonInput {
  /** Anything to walk: staged + unstaged + untracked + conflicted.
   *  Staged-only still counts — a paused earlier walk leaves staged
   *  paths, and the walk's own prompt handles that state. */
  dirtyCount: number;
  /** The chat runtime seam resolved (plugin present with the method). */
  seamPresent: boolean;
  /** A start is already in flight from this pane. */
  starting: boolean;
}

/**
 * Derived button state (D-button): visible only when the tree is dirty
 * — nothing to walk on a clean tree — AND the chat seam can serve the
 * click (mirrors the chat Review button hiding when the git seam is
 * absent). Disabled while a start is in flight, so a double-click
 * cannot open two walk sessions.
 */
export function catchupButtonState(input: CatchupButtonInput): {
  visible: boolean;
  disabled: boolean;
  label: string;
} {
  return {
    visible: input.seamPresent && input.dirtyCount > 0,
    disabled: input.starting,
    label: input.starting ? "Starting…" : "Catch up on review"
  };
}

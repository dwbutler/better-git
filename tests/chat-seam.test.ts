/**
 * The git→chat runtime seam and the "Catch up on review" button state
 * (CR-2026-08-13-session-commit-walk). The seam tests mirror
 * `gitReviewSeam`'s degradation suite (tests/chat/review.test.ts) in
 * the opposite direction; `startFailureReason` gets the chat-api.ts
 * coercion discipline — a skewed cross-version shape reads as a failure
 * with a reason, never a throw.
 */
import { describe, expect, it } from "vitest";
import {
  REQUIRED_START_CATCHUP_REVIEW,
  catchupButtonState,
  chatCatchupSeam,
  startFailureReason
} from "../src/chat-seam";

describe("chatCatchupSeam (runtime seam degradation)", () => {
  /** A chat plugin at the CURRENT contract version — the version gate is
   *  exercised on its own below, so these cases stay about presence. */
  const methods = {
    startCatchupReview: () => Promise.resolve({ ok: true as const }),
    apiVersions: { startCatchupReview: REQUIRED_START_CATCHUP_REVIEW }
  };

  it("resolves when the chat plugin has the method", () => {
    const app = { plugins: { plugins: { "divergent-agent": methods } } };
    expect(chatCatchupSeam(app)).not.toBeNull();
  });

  it("null when the plugin is absent or disabled", () => {
    expect(chatCatchupSeam({})).toBeNull();
    expect(chatCatchupSeam({ plugins: {} })).toBeNull();
    expect(chatCatchupSeam({ plugins: { plugins: {} } })).toBeNull();
  });

  it("null when the method is missing (older build) — no half-working seam", () => {
    const app = {
      plugins: { plugins: { "divergent-agent": { somethingElse: 1 } } }
    };
    expect(chatCatchupSeam(app)).toBeNull();
  });

  it("null when the registry entry is not an object", () => {
    const app = { plugins: { plugins: { "divergent-agent": "weird" } } };
    expect(chatCatchupSeam(app)).toBeNull();
  });

  it("resolves against the OTHER plugin id than gitReviewSeam — the seams point in opposite directions", () => {
    // A copy-paste of the chat→git seam would resolve "divergent-git"
    // here, i.e. the git plugin finding itself and calling a method it
    // does not have.
    const app = {
      plugins: {
        plugins: { "divergent-git": methods, "divergent-agent": {} }
      }
    };
    expect(chatCatchupSeam(app)).toBeNull();
  });
});

/**
 * The seam's required-version gate (CR-2026-09-07, DP1). The chat plugin
 * publishes a per-method `apiVersions` map; this seam refuses a plugin
 * whose `startCatchupReview` is below what it mirrors. Degrade behavior
 * is UNCHANGED — null, so the "Catch up on review" button hides — which
 * is why every case here asserts the same null the presence checks
 * above do.
 *
 * `satisfiesApiVersion` is declared locally in chat-seam.ts, never
 * imported across the plugin fence (ADR-2026-07-18-suite-plugin-interop),
 * so this suite is testing the git plugin's own copy.
 */
describe("chatCatchupSeam version gate", () => {
  const start = () => Promise.resolve({ ok: true as const });
  const appWith = (chat: unknown): unknown => ({
    plugins: { plugins: { "divergent-agent": chat } }
  });

  it("does NOT resolve a plugin registered under the OLD id", () => {
    // Proves the CONSTANT moved, not merely that some string works
    // (CR-2026-09-07-plugin-rename-divergent-agent, slice 3). A seam
    // still keyed to `divergent-life-os` would pass every other test in
    // this file — they all build the app object from the same helper —
    // and then silently resolve nothing in a real vault, hiding the
    // "Catch up on review" button with no error anywhere.
    const oldIdApp = {
      plugins: {
        plugins: {
          "divergent-life-os": {
            startCatchupReview: start,
            apiVersions: {
              startCatchupReview: REQUIRED_START_CATCHUP_REVIEW
            }
          }
        }
      }
    };
    expect(chatCatchupSeam(oldIdApp)).toBeNull();
  });

  it("resolves when the version equals the required one", () => {
    expect(
      chatCatchupSeam(
        appWith({
          startCatchupReview: start,
          apiVersions: { startCatchupReview: REQUIRED_START_CATCHUP_REVIEW }
        })
      )
    ).not.toBeNull();
  });

  it("DEGRADES when the version is ahead of the required one", () => {
    // Round-1 P1, and a defect in DP1 as first written. The integer
    // counts BREAKING changes, so a higher number is not "newer,
    // therefore fine" — it is a contract this caller was never written
    // against, and calling through would use the old call shape against
    // a changed method. Too old and too new both degrade.
    //
    // This is the likely store ordering, not an exotic case: the chat
    // plugin updates first and siblings follow.
    expect(
      chatCatchupSeam(
        appWith({
          startCatchupReview: start,
          apiVersions: {
            startCatchupReview: REQUIRED_START_CATCHUP_REVIEW + 5
          }
        })
      )
    ).toBeNull();
  });

  it("degrades when the version is BELOW the required one", () => {
    expect(
      chatCatchupSeam(
        appWith({
          startCatchupReview: start,
          apiVersions: {
            startCatchupReview: REQUIRED_START_CATCHUP_REVIEW - 1
          }
        })
      )
    ).toBeNull();
  });

  it("degrades when this method's key is absent from the map", () => {
    // A map that documents other methods but not this one: the method is
    // present and callable, and we still refuse — an undeclared version
    // is not a version.
    expect(
      chatCatchupSeam(
        appWith({
          startCatchupReview: start,
          apiVersions: { somethingElse: 99 }
        })
      )
    ).toBeNull();
  });

  it("degrades when apiVersions is absent entirely (a chat plugin predating the map)", () => {
    // The real state during a partial store update, and the reason the
    // helper must be total over `unknown` rather than assuming the map.
    expect(chatCatchupSeam(appWith({ startCatchupReview: start }))).toBeNull();
  });

  it("degrades, never throws, on a non-numeric or malformed map", () => {
    for (const versions of [
      { startCatchupReview: "1" },
      { startCatchupReview: null },
      { startCatchupReview: NaN },
      { startCatchupReview: undefined },
      "not an object",
      null,
      42
    ]) {
      expect(
        chatCatchupSeam(
          appWith({ startCatchupReview: start, apiVersions: versions })
        )
      ).toBeNull();
    }
  });
});

describe("startFailureReason (cross-version result coercion)", () => {
  it("null on success", () => {
    expect(startFailureReason({ ok: true })).toBeNull();
  });

  it("the reason on a failure", () => {
    expect(startFailureReason({ ok: false, reason: "chat is disabled" })).toBe(
      "chat is disabled"
    );
  });

  it("a failure with a non-string reason still reads as a failure", () => {
    expect(startFailureReason({ ok: false })).toBe("no reason given");
    expect(startFailureReason({ ok: false, reason: 42 })).toBe(
      "no reason given"
    );
  });

  it("an unrecognized shape (version skew) is a failure, never a throw", () => {
    expect(startFailureReason(undefined)).toContain("unrecognized");
    expect(startFailureReason(null)).toContain("unrecognized");
    expect(startFailureReason("done")).toContain("unrecognized");
    expect(startFailureReason({ status: "ok" })).toContain("unrecognized");
  });
});

describe("catchupButtonState (D-button)", () => {
  it("visible only when the tree is dirty AND the seam resolves", () => {
    expect(
      catchupButtonState({ dirtyCount: 3, seamPresent: true, starting: false })
    ).toEqual({
      visible: true,
      disabled: false,
      label: "Catch up on review"
    });
  });

  it("hidden on a clean tree — nothing to walk", () => {
    expect(
      catchupButtonState({ dirtyCount: 0, seamPresent: true, starting: false })
        .visible
    ).toBe(false);
  });

  it("hidden when the chat seam is absent (plugin missing/disabled/old)", () => {
    expect(
      catchupButtonState({ dirtyCount: 3, seamPresent: false, starting: false })
        .visible
    ).toBe(false);
  });

  it("disabled with a Starting… label while a start is in flight", () => {
    expect(
      catchupButtonState({ dirtyCount: 3, seamPresent: true, starting: true })
    ).toEqual({ visible: true, disabled: true, label: "Starting…" });
  });
});

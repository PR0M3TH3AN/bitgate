import { describe, expect, it } from "vitest";

import { composeDecisions, createNeutralDecision, createReason, explain, mergeReasons } from "../src/index.js";

/** @param {Record<string, any>} parts */
const decision = (parts) => ({ ...createNeutralDecision(), ...parts });

describe("reasons carry the effects they asked for", () => {
  it("merges a reason seen twice by the ladder maximum per axis", () => {
    const merged = mergeReasons([
      { ...createReason("trusted-report-threshold", { category: "spam", threshold: 1, count: 1 }), effects: { visibility: "warn" } },
      { ...createReason("trusted-report-threshold", { category: "spam", threshold: 1, count: 3 }), effects: { visibility: "hide", ranking: "downrank" } },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ count: 3, effects: { visibility: "hide", ranking: "downrank" } });
  });

  it("keeps them through composeDecisions", () => {
    const a = decision({ visibility: { effect: "hide", overridable: true }, reasons: [{ ...createReason("admin-user-deny"), effects: { visibility: "hide" } }] });
    const b = decision({ reasons: [createReason("viewer-mute")] });
    const composed = composeDecisions([a, b]);
    expect(explain(composed).causes.map((reason) => reason.id)).toEqual(["admin-user-deny"]);
  });
});

describe("default wording", () => {
  it("drops a bracketed part whose field is missing, and says person for one", () => {
    const why = explain(
      decision({
        visibility: { effect: "restrict", overridable: true },
        reasons: [{ ...createReason("trusted-mute-threshold", { count: 1, threshold: 1 }), effects: { visibility: "restrict" } }],
      }),
    );
    expect(why.text).toBe("Shown blurred because 1 person you trust muted this person.");
  });
});

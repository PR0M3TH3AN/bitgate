import { describe, expect, it } from "vitest";

import { ACTION_AXES, DECISION_AXES, axisForAction, createPolicyDefinition, normalizeActionAxes } from "../src/index.js";

describe("the action-to-axis map", () => {
  it("is frozen and names only the four axes", () => {
    expect(Object.isFrozen(ACTION_AXES)).toBe(true);
    expect(Object.isFrozen(DECISION_AXES)).toBe(true);
    for (const axis of Object.values(ACTION_AXES)) {
      expect(DECISION_AXES).toContain(axis);
    }
  });

  it("reads view as visibility, replies as interaction and payments as transaction", () => {
    expect(axisForAction("view")).toBe("visibility");
    for (const action of ["reply", "react", "repost", "quote"]) expect(axisForAction(action)).toBe("interaction");
    for (const action of ["buy", "zap", "tip"]) expect(axisForAction(action)).toBe("transaction");
    expect(axisForAction("anything-else")).toBe("visibility");
    expect(axisForAction("toString")).toBe("visibility");
  });

  it("lets a profile override it per action", () => {
    const profile = { actionAxes: { view: /** @type {const} */ ("ranking") } };
    expect(axisForAction("view", profile)).toBe("ranking");
    expect(axisForAction("reply", profile)).toBe("interaction");
  });

  it("keeps a profile's override through createPolicyDefinition, and refuses a bad one", () => {
    const policy = createPolicyDefinition({
      id: "p",
      version: "1",
      profiles: { feed: { name: "feed", actionAxes: { tip: "interaction" } } },
    });
    expect(policy.profiles.feed.actionAxes).toEqual({ tip: "interaction" });
    expect(() => normalizeActionAxes({ tip: "money" }, "here")).toThrow(/actionAxes\.tip/);
    expect(() => normalizeActionAxes([], "here")).toThrow(/must be an object/);
    expect(normalizeActionAxes(undefined, "here")).toBeUndefined();
  });
});

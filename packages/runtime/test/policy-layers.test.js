// Precedence across policies (ADR 0001, "Across policies"): per profile, the
// first layer that has it (pinned, then root, then default), taken whole.

import { describe, expect, it, vi } from "vitest";

import { createPolicyDefinition } from "@bitgate/core";

import { createBitGate } from "../src/runtime.js";
import { createMemoryTransport } from "../src/interfaces.js";

const ROOT = "a1".repeat(32);
const BLOCKED = "b0".repeat(32);

/** @param {string} id @param {Record<string, any>} profiles @param {string} [defaultProfile] */
const policy = (id, profiles, defaultProfile) =>
  createPolicyDefinition({
    id,
    version: "1",
    ...(defaultProfile ? { defaultProfile } : {}),
    profiles: Object.fromEntries(Object.entries(profiles).map(([name, profile]) => [name, { name, reports: {}, mutes: {}, ...profile }])),
  });

const APP_DEFAULT = policy(
  "app",
  {
    feed: { administrativeDeny: { visibility: "hide", interaction: "deny" } },
    checkout: { administrativeDeny: { visibility: "hide", transaction: "deny" }, actionAxes: { checkout: "transaction" } },
  },
  "feed",
);
const OPERATOR = policy("operator", { feed: { administrativeDeny: { visibility: "restrict" } } }, "feed");

const make = () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const runtime = createBitGate({
    applicationId: "app",
    namespace: "app",
    root: ROOT,
    transport: createMemoryTransport(),
    policy: APP_DEFAULT,
    trustUnsignedEvents: true,
    holdWhileUnread: false,
    logger,
  });
  runtime.admin.setContributions([{ actor: ROOT, kind: "user-deny", targets: [{ type: "user", pubkey: BLOCKED }] }]);
  return { runtime, logger };
};

describe("per profile: pinned, then root, then default", () => {
  it("a root policy without a profile leaves the application's own in force", () => {
    const { runtime } = make();
    runtime.policies.setRootPolicy(OPERATOR);
    const checkout = runtime.evaluate({ item: BLOCKED, action: "checkout" });
    expect(checkout.axis).toBe("transaction");
    expect(checkout.transaction?.effect).toBe("deny");
    expect(checkout.policyLayer).toBe("default");
    expect(runtime.evaluate({ item: BLOCKED, profile: "checkout", action: "buy" }).transaction?.effect).toBe("deny");
  });

  it("the root's profile replaces the default's of the same name", () => {
    const { runtime } = make();
    runtime.policies.setRootPolicy(OPERATOR);
    const feed = runtime.evaluate({ item: BLOCKED });
    expect(feed.visibility.effect).toBe("restrict");
    expect(feed.policyLayer).toBe("root");
  });

  it("a profile is taken whole, never merged field by field", () => {
    const { runtime } = make();
    runtime.policies.setRootPolicy(OPERATOR);
    // The default's feed denies replies; the root's feed says nothing about them.
    expect(runtime.evaluate({ item: BLOCKED, action: "reply" }).interaction.effect).toBe("allow");
  });

  it("a pinned policy wins over the root's, and the root fills what it leaves out", () => {
    const { runtime } = make();
    runtime.policies.setRootPolicy(policy("operator", { feed: { administrativeDeny: { visibility: "restrict" } }, home: { administrativeDeny: { visibility: "warn" } } }));
    runtime.policies.setLocalPolicy(policy("pinned", { feed: { administrativeDeny: { visibility: "deny" } } }, "feed"));
    expect(runtime.evaluate({ item: BLOCKED }).visibility.effect).toBe("deny");
    expect(runtime.evaluate({ item: BLOCKED }).policyLayer).toBe("pinned");
    expect(runtime.evaluate({ item: BLOCKED, profile: "home" }).visibility.effect).toBe("warn");
    expect(runtime.evaluate({ item: BLOCKED, profile: "home" }).policyLayer).toBe("root");
    expect(runtime.evaluate({ item: BLOCKED, profile: "checkout" }).policyLayer).toBe("default");
    expect(runtime.describe().policyLayers).toEqual({ feed: "pinned", home: "root", checkout: "default" });
  });

  it("the default profile, id and version are the top layer's", () => {
    const { runtime } = make();
    runtime.policies.setRootPolicy(policy("operator", { home: { administrativeDeny: { visibility: "warn" } } }, "home"));
    expect(runtime.evaluate({ item: BLOCKED }).visibility.effect).toBe("warn");
    expect(runtime.describe()).toMatchObject({ policyId: "operator", policyVersion: "1" });
  });

  it("explain() says which layer decided", () => {
    const { runtime } = make();
    runtime.policies.setRootPolicy(OPERATOR);
    expect(runtime.explain({ item: BLOCKED }).policyLayer).toBe("root");
    expect(runtime.explain({ item: BLOCKED, action: "checkout" }).policyLayer).toBe("default");
  });

  it("the older call form carries the layer too", () => {
    const { runtime } = make();
    runtime.policies.setRootPolicy(OPERATOR);
    expect(runtime.evaluate({ type: "user", pubkey: BLOCKED }, { profile: "checkout" }).policyLayer).toBe("default");
  });

  it("a profile no layer has, named outright, still throws", () => {
    const { runtime } = make();
    expect(() => runtime.evaluate({ item: BLOCKED, profile: "nowhere" })).toThrow(/Unknown policy profile: nowhere/);
  });

  it("the policy given is used as is when its layer has every profile", () => {
    const { runtime } = make();
    expect(runtime.policies.policy).toBe(APP_DEFAULT);
    const full = policy("operator", { feed: {}, checkout: {} }, "feed");
    runtime.policies.setRootPolicy(full);
    expect(runtime.policies.policy).toBe(full);
  });

  it("a change in any layer changes the fingerprint and the decisions", () => {
    const { runtime } = make();
    runtime.policies.setLocalPolicy(policy("pinned", { feed: {} }, "feed"));
    const before = runtime.snapshotFingerprint();
    const checkoutBefore = runtime.evaluate({ item: BLOCKED, action: "checkout" });
    runtime.policies.setRootPolicy(policy("operator", { checkout: { administrativeDeny: { visibility: "warn" } } }));
    expect(runtime.snapshotFingerprint()).not.toBe(before);
    const checkoutAfter = runtime.evaluate({ item: BLOCKED, action: "checkout" });
    expect(checkoutBefore.policyLayer).toBe("default");
    expect(checkoutAfter.policyLayer).toBe("root");
    expect(checkoutAfter.transaction?.effect ?? "allow").not.toBe(checkoutBefore.transaction?.effect);
  });
});

describe("an action no profile names", () => {
  it("logs one warning naming it, then the default profile decides", () => {
    const { runtime, logger } = make();
    const decision = runtime.evaluate({ item: BLOCKED, action: "subscribe" });
    runtime.evaluate({ item: BLOCKED, action: "subscribe" });
    runtime.evaluate({ item: "c4".repeat(32), action: "subscribe" });
    expect(decision.policyProfile).toBe("feed");
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'BitGate: no policy profile is named "subscribe" in any layer (pinned, root or default), so the default profile "feed" decides it.',
    );
  });

  it("says nothing for a known action, an action the profile maps, a profile's own name, or a profile named outright", () => {
    const { runtime, logger } = make();
    runtime.evaluate({ item: BLOCKED, action: "reply" });
    runtime.evaluate({ item: BLOCKED, action: "zap" });
    runtime.evaluate({ item: BLOCKED, action: "checkout" });
    runtime.evaluate({ item: BLOCKED, profile: "checkout", action: "subscribe" });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("goes to info when the logger has no warn", () => {
    const info = vi.fn();
    const runtime = createBitGate({
      applicationId: "app",
      namespace: "app",
      root: ROOT,
      transport: createMemoryTransport(),
      policy: APP_DEFAULT,
      trustUnsignedEvents: true,
      holdWhileUnread: false,
      logger: { info, error: vi.fn() },
    });
    runtime.evaluate({ item: BLOCKED, action: "subscribe" });
    expect(info).toHaveBeenCalledWith(expect.stringContaining('"subscribe"'));
  });
});

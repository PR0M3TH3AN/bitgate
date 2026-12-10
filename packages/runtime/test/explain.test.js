// explain: why a decision came out as it did, for the axis an action reads.

import { describe, expect, it } from "vitest";

import { EXPLANATION_WORDS, REASON_IDS, createPolicyDefinition, explain } from "@bitgate/core";

import { createBitGate } from "../src/runtime.js";
import { createMemoryTransport } from "../src/interfaces.js";

const ROOT = "a1".repeat(32);
const VIEWER = "e5".repeat(32);
const FRIEND = "01".repeat(32);
const FRIEND_2 = "02".repeat(32);
const AUTHOR = "d4".repeat(32);
const NOTE = "1b".repeat(32);
const NOW = 1_750_000_000;

const POLICY = createPolicyDefinition({
  id: "app",
  version: "1.0.0",
  defaultProfile: "feed",
  profiles: {
    feed: {
      name: "feed",
      administrativeDeny: { visibility: "hide", interaction: "deny" },
      reports: { default: { downrank: 1, restrict: 2 } },
      mutes: {},
    },
    buy: {
      name: "buy",
      administrativeDeny: { visibility: "hide", transaction: "deny" },
      reports: { spam: { transactionDeny: 1 } },
      mutes: {},
    },
    discovery: {
      name: "discovery",
      administrativeDeny: { visibility: "hide" },
      bypassHide: true,
      reports: {},
      mutes: {},
      actionAxes: { view: "ranking" },
    },
  },
});

const makeRuntime = () => {
  const runtime = createBitGate({
    // These tests are about other things; waiting for unread lists is tested
    // in packages/runtime/test/hold.test.js.
    holdWhileUnread: false,
    applicationId: "app",
    namespace: "app",
    root: ROOT,
    transport: createMemoryTransport(),
    policy: POLICY,
    now: () => NOW,
  });
  runtime.admin.setRoles({ root: ROOT, actors: { [ROOT]: ["super_admin"] } });
  runtime.setViewer({ pubkey: VIEWER, follows: [FRIEND, FRIEND_2] });
  return runtime;
};

/** @param {any} runtime */
const blockAuthor = (runtime) =>
  runtime.admin.setContributions([{ actor: ROOT, kind: "user-deny", targets: [{ type: "user", pubkey: AUTHOR }], createdAt: NOW }]);

/** @param {any} runtime @param {string} reporter */
const report = (runtime, reporter, category = "spam") =>
  runtime.reports.ingest({ reporter, category, createdAt: NOW }, `user:${AUTHOR}`);

const ids = (/** @type {readonly { id: string }[]} */ list) => list.map((reason) => reason.id);

describe("the three questions", () => {
  it("why was this hidden?", () => {
    const runtime = makeRuntime();
    blockAuthor(runtime);
    const why = runtime.explain({ item: AUTHOR, action: "view" });
    expect(why.axis).toBe("visibility");
    expect(why.effect).toBe("hide");
    expect(ids(why.causes)).toEqual(["admin-user-deny"]);
    expect(why.text).toBe("Hidden because the operator blocked this person.");
  });

  it("why can't I reply?", () => {
    const runtime = makeRuntime();
    blockAuthor(runtime);
    const why = runtime.explain({ item: AUTHOR, action: "reply" });
    expect(why.axis).toBe("interaction");
    expect(why.effect).toBe("deny");
    expect(why.text).toBe("Replies and reactions are off because the operator blocked this person.");
  });

  it("why is checkout disabled?", () => {
    const runtime = makeRuntime();
    report(runtime, FRIEND);
    const why = runtime.explain({ item: AUTHOR, action: "buy" });
    expect(why.axis).toBe("transaction");
    expect(why.effect).toBe("deny");
    expect(ids(why.causes)).toEqual(["trusted-report-threshold"]);
    expect(why.causes[0]).toMatchObject({ category: "spam", count: 1, threshold: 1 });
    expect(why.text).toBe("Payment is off because 1 person you trust reported this for spam.");
  });
});

describe("what counts as a cause", () => {
  it("names only the reasons that reached the effect on this axis", () => {
    const runtime = makeRuntime();
    report(runtime, FRIEND);
    report(runtime, FRIEND_2);
    const decision = runtime.evaluate({ item: AUTHOR });
    expect(decision.visibility.effect).toBe("restrict");

    const why = explain(decision);
    expect(ids(why.causes)).toEqual(["trusted-report-threshold"]);
    expect(ids(why.notes)).toContain("trusted-report");
    expect(why.text).toBe("Shown blurred because 2 people you trust reported this for spam.");

    const ranking = explain(decision, { axis: "ranking" });
    expect(ranking.effect).toBe("downrank");
    expect(ids(ranking.causes)).toEqual(["trusted-report-threshold"]);
  });

  it("says nothing stops it when nothing does, and keeps informational reasons as notes", () => {
    const runtime = makeRuntime();
    runtime.setViewer({ pubkey: VIEWER, follows: [FRIEND], mutes: { pubkeys: [AUTHOR] } });
    const why = runtime.explain({ item: AUTHOR });
    expect(why.effect).toBe("allow");
    expect(why.causes).toEqual([]);
    expect(ids(why.notes)).toEqual(["viewer-mute"]);
    expect(why.text).toBe("Shown.");
  });

  it("says when an axis is not governed at all", () => {
    const runtime = makeRuntime();
    const why = explain(runtime.evaluate({ item: AUTHOR }), { axis: "transaction" });
    expect(why.governed).toBe(false);
    expect(why.text).toBe("Nothing here governs payment.");
  });

  it("names what softened the effect: a surface that blurs rather than hides", () => {
    const runtime = makeRuntime();
    blockAuthor(runtime);
    const why = runtime.explain({ item: AUTHOR, profile: "discovery" }, { axis: "visibility" });
    expect(why.effect).toBe("restrict");
    expect(ids(why.causes)).toEqual(["admin-user-deny"]);
    expect(ids(why.softened)).toEqual(["surface-policy-bypass"]);
    expect(why.text).toBe("Shown blurred because the operator blocked this person; this page blurs rather than hides.");
  });

  it("names a viewer's own override", () => {
    const runtime = makeRuntime();
    blockAuthor(runtime);
    runtime.overrides.set(`user:${AUTHOR}`, { visibility: "warn" });
    const why = runtime.explain({ item: AUTHOR });
    expect(why.effect).toBe("warn");
    expect(ids(why.softened)).toEqual(["viewer-override"]);
    expect(ids(why.causes)).toEqual(["admin-user-deny"]);
  });

  it("explains a note by its author's block, its own block, or both", () => {
    const runtime = makeRuntime();
    blockAuthor(runtime);
    const note = { id: NOTE, pubkey: AUTHOR, kind: 1, created_at: NOW, tags: [], content: "", sig: "00".repeat(64) };
    expect(ids(runtime.explain({ item: note }).causes)).toEqual(["admin-user-deny"]);

    runtime.admin.setContributions([
      { actor: ROOT, kind: "user-deny", targets: [{ type: "user", pubkey: AUTHOR }], createdAt: NOW },
      { actor: ROOT, kind: "event-deny", targets: [{ type: "event", id: NOTE }], createdAt: NOW },
    ]);
    expect(ids(runtime.explain({ item: note }).causes).sort()).toEqual(["admin-event-deny", "admin-user-deny"]);
  });
});

describe("actions and axes", () => {
  it("uses the profile's own action map when an action is named", () => {
    const runtime = makeRuntime();
    const decision = runtime.evaluate({ item: AUTHOR, profile: "discovery" });
    expect(runtime.explain(decision, { action: "view" }).axis).toBe("ranking");
    expect(explain(decision, { action: "view" }).axis).toBe("visibility");
  });

  it("follows the decision's own action and axis by default", () => {
    const runtime = makeRuntime();
    const decision = runtime.evaluate({ item: AUTHOR, action: "zap" });
    expect(explain(decision).action).toBe("zap");
    expect(explain(decision).axis).toBe("transaction");
  });
});

describe("wording", () => {
  it("lets an application replace any phrase", () => {
    const runtime = makeRuntime();
    blockAuthor(runtime);
    const why = runtime.explain(
      { item: AUTHOR },
      { words: { effects: { visibility: { hide: "Verborgen" } }, reasons: { "admin-user-deny": "vom Betreiber gesperrt" } } },
    );
    expect(why.text).toBe("Verborgen because vom Betreiber gesperrt.");
    expect(why.causes[0].text).toBe("vom Betreiber gesperrt");
  });

  it("has a default phrase for every reason id, and keeps it frozen", () => {
    for (const id of REASON_IDS) {
      expect(Object.hasOwn(EXPLANATION_WORDS.reasons, id)).toBe(true);
    }
    expect(Object.isFrozen(EXPLANATION_WORDS)).toBe(true);
    expect(Object.isFrozen(EXPLANATION_WORDS.reasons)).toBe(true);
  });
});

describe("staleness and refusals", () => {
  it("says when the lists may be out of date", () => {
    const runtime = makeRuntime();
    expect(runtime.explain({ item: AUTHOR }).stale).toBe(false);
    runtime.stale = true;
    expect(runtime.explain({ item: AUTHOR }).stale).toBe(true);
  });

  it("refuses something that is not a decision", () => {
    expect(() => explain(/** @type {any} */ ({}))).toThrow(TypeError);
    expect(() => explain(/** @type {any} */ (null))).toThrow(TypeError);
  });
});

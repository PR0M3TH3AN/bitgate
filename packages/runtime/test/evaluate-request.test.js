// The one entry point: evaluate({ item, action?, viewer?, profile? }).
// Today's evaluate(target, { profile }) keeps working; the forms are told
// apart by shape.

import { describe, expect, it } from "vitest";

import { ACTION_AXES, createPolicyDefinition } from "@bitgate/core";
import { bech32Encode, convertBits, encodeNpub } from "@bitgate/nostr";

import { createBitGate } from "../src/runtime.js";
import { createMemoryTransport } from "../src/interfaces.js";

const ROOT = "a1".repeat(32);
const VIEWER = "e5".repeat(32);
const OTHER = "f6".repeat(32);
const FRIEND = "01".repeat(32);
const STRANGER = "03".repeat(32);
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
      viewerBlock: { visibility: "hide", interaction: "deny" },
      reports: { default: { restrict: 1 } },
      mutes: {},
    },
    buy: {
      name: "buy",
      administrativeDeny: { visibility: "hide", transaction: "deny" },
      reports: { default: { transactionDeny: 1 } },
      mutes: {},
    },
    comments: {
      name: "comments",
      reports: {},
      mutes: {},
      actionAxes: { view: "ranking", tip: "interaction" },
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
  return runtime;
};

/** @param {any} runtime @param {string} kind @param {any} target */
const deny = (runtime, kind, target) =>
  runtime.admin.setContributions([{ actor: ROOT, kind, targets: [target], createdAt: NOW }]);

/** @param {any} runtime @param {string} reporter @param {string} targetKey */
const report = (runtime, reporter, targetKey) =>
  runtime.reports.ingest({ reporter, category: "spam", createdAt: NOW }, targetKey);

const hexBytes = (/** @type {string} */ hex) => (hex.match(/../g) ?? []).map((byte) => parseInt(byte, 16));
const note1 = (/** @type {string} */ id) => bech32Encode("note", /** @type {number[]} */ (convertBits(hexBytes(id), 8, 5)));
const naddr = (/** @type {number} */ kind, /** @type {string} */ pubkey, /** @type {string} */ d) => {
  const identifier = [...new TextEncoder().encode(d)];
  const tlv = [0, identifier.length, ...identifier, 2, 32, ...hexBytes(pubkey), 3, 4, (kind >>> 24) & 255, (kind >>> 16) & 255, (kind >>> 8) & 255, kind & 255];
  return bech32Encode("naddr", /** @type {number[]} */ (convertBits(tlv, 8, 5)));
};

const signedish = (/** @type {Record<string, any>} */ parts = {}) => ({
  id: NOTE,
  pubkey: AUTHOR,
  kind: 1,
  created_at: NOW,
  tags: [],
  content: "hello",
  sig: "00".repeat(64),
  ...parts,
});

describe("the two forms", () => {
  it("keeps today's form: a target and options", () => {
    const runtime = makeRuntime();
    const first = runtime.evaluate({ type: "user", pubkey: AUTHOR }, { profile: "feed" });
    expect(first.visibility.effect).toBe("allow");
    expect(runtime.evaluate({ type: "user", pubkey: AUTHOR }, { profile: "feed" })).toBe(first);
    expect(/** @type {any} */ (first).action).toBeUndefined();
  });

  it("takes the new form, and adds the action and its axis", () => {
    const runtime = makeRuntime();
    const decision = runtime.evaluate({ item: { type: "user", pubkey: AUTHOR } });
    expect(decision.action).toBe("view");
    expect(decision.axis).toBe("visibility");
    expect(Object.keys(decision)).toEqual(expect.arrayContaining(["visibility", "ranking", "interaction", "reasons"]));
    expect(Object.isFrozen(decision)).toBe(true);
  });

  it("refuses anything else with a TypeError naming both forms", () => {
    const runtime = makeRuntime();
    for (const bad of [undefined, null, "npub1x", [], {}, { pubkey: AUTHOR }]) {
      expect(() => runtime.evaluate(/** @type {any} */ (bad))).toThrow(/\{ item, action\?, viewer\?, profile\? \} or a target \{ type/);
    }
    try {
      runtime.evaluate(/** @type {any} */ ({}));
    } catch (error) {
      expect(error).toBeInstanceOf(TypeError);
    }
  });
});

describe("items", () => {
  it("judges a Nostr event as its note, its author, and its address", () => {
    const runtime = makeRuntime();
    const listing = signedish({ kind: 30402, tags: [["d", "sku-1"]] });
    expect(runtime.evaluate({ item: listing }).visibility.effect).toBe("allow");

    deny(runtime, "address-deny", { type: "address", kind: "30402", pubkey: AUTHOR, identifier: "sku-1" });
    expect(runtime.evaluate({ item: listing }).visibility.effect).toBe("hide");

    deny(runtime, "user-deny", { type: "user", pubkey: AUTHOR });
    expect(runtime.evaluate({ item: signedish() }).visibility.effect).toBe("hide");

    deny(runtime, "event-deny", { type: "event", id: NOTE });
    const decision = runtime.evaluate({ item: signedish() });
    expect(decision.visibility.effect).toBe("hide");
    expect(decision.reasons.map((reason) => reason.id)).toContain("admin-event-deny");
  });

  it("counts reports against the author on the author's note", () => {
    const runtime = makeRuntime();
    runtime.setViewer({ pubkey: VIEWER, follows: [FRIEND] });
    report(runtime, FRIEND, `user:${AUTHOR}`);
    expect(runtime.evaluate({ item: signedish() }).visibility.effect).toBe("restrict");
  });

  it("takes a hex key, an npub, a note1 and an naddr", () => {
    const runtime = makeRuntime();
    deny(runtime, "user-deny", { type: "user", pubkey: AUTHOR });
    expect(runtime.evaluate({ item: AUTHOR }).visibility.effect).toBe("hide");
    expect(runtime.evaluate({ item: encodeNpub(AUTHOR) }).visibility.effect).toBe("hide");
    expect(runtime.evaluate({ item: STRANGER }).visibility.effect).toBe("allow");

    deny(runtime, "event-deny", { type: "event", id: NOTE });
    expect(runtime.evaluate({ item: note1(NOTE) }).visibility.effect).toBe("hide");
    deny(runtime, "address-deny", { type: "address", kind: "30402", pubkey: STRANGER, identifier: "sku-1" });
    expect(runtime.evaluate({ item: naddr(30402, STRANGER, "sku-1") }).visibility.effect).toBe("hide");
    expect(runtime.evaluate({ item: naddr(30402, STRANGER, "sku-2") }).visibility.effect).toBe("allow");
  });

  it("refuses an item it cannot read", () => {
    const runtime = makeRuntime();
    for (const bad of ["hello", "npub1notakey", 7, null, { type: "user", pubkey: "bad" }, { id: NOTE }]) {
      expect(() => runtime.evaluate({ item: bad })).toThrow(TypeError);
    }
  });
});

describe("actions", () => {
  it("maps every listed action to its axis, and anything else to visibility", () => {
    const runtime = makeRuntime();
    for (const [action, axis] of Object.entries(ACTION_AXES)) {
      expect(runtime.evaluate({ item: AUTHOR, action }).axis).toBe(axis);
    }
    expect(runtime.evaluate({ item: AUTHOR, action: "bookmark" }).axis).toBe("visibility");
    expect(Object.isFrozen(ACTION_AXES)).toBe(true);
  });

  it("picks the profile named like the action, or the one named outright", () => {
    const runtime = makeRuntime();
    runtime.setViewer({ pubkey: VIEWER, follows: [FRIEND] });
    report(runtime, FRIEND, `user:${AUTHOR}`);

    const buying = runtime.evaluate({ item: AUTHOR, action: "buy" });
    expect(buying.policyProfile).toBe("buy");
    expect(buying.transaction?.effect).toBe("deny");
    expect(buying.axis).toBe("transaction");

    expect(runtime.evaluate({ item: AUTHOR, action: "reply" }).policyProfile).toBe("feed");
    expect(runtime.evaluate({ item: AUTHOR, action: "zap", profile: "buy" }).transaction?.effect).toBe("deny");
  });

  it("lets a profile override the map per action", () => {
    const runtime = makeRuntime();
    expect(runtime.evaluate({ item: AUTHOR, action: "view", profile: "comments" }).axis).toBe("ranking");
    expect(runtime.evaluate({ item: AUTHOR, action: "tip", profile: "comments" }).axis).toBe("interaction");
    expect(runtime.evaluate({ item: AUTHOR, action: "reply", profile: "comments" }).axis).toBe("interaction");
  });

  it("refuses a profile override that names no axis", () => {
    expect(() =>
      createPolicyDefinition({
        id: "x",
        version: "1",
        profiles: { feed: { name: "feed", actionAxes: /** @type {any} */ ({ view: "everything" }) } },
      }),
    ).toThrow(/actionAxes\.view/);
  });
});

describe("a viewer per call", () => {
  it("counts its follows for that call only, and changes nothing in the runtime", () => {
    const runtime = makeRuntime();
    report(runtime, FRIEND, `user:${AUTHOR}`);

    expect(runtime.evaluate({ item: AUTHOR, viewer: { pubkey: OTHER, follows: [FRIEND] } }).visibility.effect).toBe(
      "restrict",
    );
    expect(runtime.evaluate({ item: AUTHOR, viewer: { pubkey: OTHER, follows: [STRANGER] } }).visibility.effect).toBe(
      "allow",
    );
    expect(runtime.viewerPubkey).toBe("");
    expect(runtime.trust.contacts.size).toBe(0);
    expect(runtime.evaluate({ item: AUTHOR }).visibility.effect).toBe("allow");
  });

  it("applies its mutes, and leaks them into no other viewer", () => {
    const runtime = makeRuntime();
    const muting = { pubkey: OTHER, mutes: { pubkeys: [AUTHOR], events: [NOTE] } };
    const ids = (/** @type {any} */ decision) => decision.reasons.map((/** @type {any} */ reason) => reason.id);
    expect(ids(runtime.evaluate({ item: signedish(), viewer: muting }))).toContain("viewer-mute");
    expect(ids(runtime.evaluate({ item: signedish(), viewer: { pubkey: OTHER } }))).not.toContain("viewer-mute");
    expect(ids(runtime.evaluate({ item: signedish() }))).not.toContain("viewer-mute");
  });

  it("applies blocks and overrides only when it is the current viewer", () => {
    const runtime = makeRuntime();
    runtime.setViewer(VIEWER);
    runtime.trust.setBlocks([AUTHOR]);

    expect(runtime.evaluate({ item: AUTHOR, viewer: { pubkey: VIEWER } }).visibility.effect).toBe("hide");
    expect(runtime.evaluate({ item: AUTHOR, viewer: VIEWER }).visibility.effect).toBe("hide");
    expect(runtime.evaluate({ item: AUTHOR, viewer: { pubkey: OTHER } }).visibility.effect).toBe("allow");
    expect(runtime.evaluate({ item: AUTHOR, viewer: {} }).visibility.effect).toBe("allow");
  });

  it("uses the current viewer's follows when it is the current viewer and gives none", () => {
    const runtime = makeRuntime();
    runtime.setViewer({ pubkey: VIEWER, follows: [FRIEND] });
    report(runtime, FRIEND, `user:${AUTHOR}`);
    expect(runtime.evaluate({ item: AUTHOR, viewer: { pubkey: VIEWER } }).visibility.effect).toBe("restrict");
    expect(runtime.evaluate({ item: AUTHOR, viewer: { pubkey: VIEWER, follows: [] } }).visibility.effect).toBe("allow");
  });

  it("refuses a viewer of the wrong type", () => {
    const runtime = makeRuntime();
    expect(() => runtime.evaluate({ item: AUTHOR, viewer: /** @type {any} */ (7) })).toThrow(TypeError);
    expect(() => runtime.evaluate({ item: AUTHOR, viewer: { pubkey: "nope" } })).toThrow(TypeError);
  });
});

describe("caching per viewer object", () => {
  it("reuses decisions for one object, and starts fresh for a new one", () => {
    const runtime = makeRuntime();
    const viewer = { pubkey: OTHER, follows: [FRIEND] };
    const first = runtime.evaluate({ item: AUTHOR, viewer });
    expect(runtime.evaluate({ item: AUTHOR, viewer })).toBe(first);

    const same = { pubkey: OTHER, follows: [FRIEND] };
    const fresh = runtime.evaluate({ item: AUTHOR, viewer: same });
    expect(fresh).not.toBe(first);
    expect(fresh).toEqual(first);
  });

  it("drops a viewer's decisions when anything changes", () => {
    const runtime = makeRuntime();
    const viewer = { pubkey: OTHER, follows: [FRIEND] };
    expect(runtime.evaluate({ item: AUTHOR, viewer }).visibility.effect).toBe("allow");

    report(runtime, FRIEND, `user:${AUTHOR}`);
    expect(runtime.evaluate({ item: AUTHOR, viewer }).visibility.effect).toBe("restrict");

    deny(runtime, "user-deny", { type: "user", pubkey: AUTHOR });
    expect(runtime.evaluate({ item: AUTHOR, viewer }).visibility.effect).toBe("hide");
  });

  it("keeps a separate decision per action and profile", () => {
    const runtime = makeRuntime();
    const viewer = { pubkey: OTHER };
    expect(runtime.evaluate({ item: AUTHOR, viewer, action: "view" }).axis).toBe("visibility");
    expect(runtime.evaluate({ item: AUTHOR, viewer, action: "buy" }).axis).toBe("transaction");
    expect(runtime.evaluate({ item: AUTHOR, viewer, action: "view", profile: "comments" }).axis).toBe("ranking");
  });

  it("reuses decisions without a viewer too, until anything changes", () => {
    const runtime = makeRuntime();
    runtime.setViewer({ pubkey: VIEWER, follows: [FRIEND] });
    const first = runtime.evaluate({ item: signedish() });
    expect(runtime.evaluate({ item: signedish() })).toBe(first);

    report(runtime, FRIEND, `user:${AUTHOR}`);
    const after = runtime.evaluate({ item: signedish() });
    expect(after).not.toBe(first);
    expect(after.visibility.effect).toBe("restrict");

    runtime.setViewer(OTHER);
    expect(runtime.evaluate({ item: signedish() }).visibility.effect).toBe("allow");
  });

  it("computes a key-string viewer fresh each call", () => {
    const runtime = makeRuntime();
    const first = runtime.evaluate({ item: AUTHOR, viewer: OTHER });
    expect(runtime.evaluate({ item: AUTHOR, viewer: OTHER })).not.toBe(first);
  });
});

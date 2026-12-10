// Ambiguous evidence: signed signals about one target that disagree, or that
// arrive more than once (the orchestrator's definition, 2026-12-10).

import { describe, expect, it } from "vitest";

import { createPolicyDefinition, explain } from "@bitgate/core";
import { encodeContribution, encodeReport } from "@bitgate/nostr";

import { createBitGate } from "../src/runtime.js";
import { createMemoryStorage, createMemoryTransport } from "../src/interfaces.js";

const ROOT = "a1".repeat(32);
const MODERATOR = "b2".repeat(32);
const REPORTER = "c3".repeat(32);
const TARGET = "d4".repeat(32);
const NOW = 1_700_000_000;
const GOOD_SIG = "00".repeat(64);

const POLICY = createPolicyDefinition({
  id: "app",
  version: "1",
  profiles: {
    feed: {
      name: "feed",
      administrativeDeny: { visibility: "hide", interaction: "deny" },
      reports: { spam: { warn: 1, restrict: 2 } },
      mutes: {},
    },
    audit: {
      name: "audit",
      administrativeDeny: { visibility: "hide", interaction: "deny" },
      exposeEvidence: true,
      reports: {},
      mutes: {},
    },
  },
});

/** @param {any} template @param {string} pubkey @param {number} createdAt @param {string} id */
const signed = (template, pubkey, createdAt, id) => ({ ...template, id, pubkey, created_at: createdAt, sig: GOOD_SIG });
const hexId = (/** @type {number} */ n) => n.toString(16).padStart(64, "0");

/** @param {any[]} [events] @param {any} [storage] */
const make = (events = [], storage = undefined) =>
  createBitGate({
    applicationId: "app",
    namespace: "app",
    root: ROOT,
    transport: createMemoryTransport(events),
    storage,
    policy: POLICY,
    now: () => NOW,
    verifySignature: (event) => event.sig === GOOD_SIG,
    logger: { info() {}, error() {} },
    loadRetryDelays: [],
    holdWhileUnread: false,
  });

describe("ambiguous evidence", () => {
  describe("(a) two honoured lists disagree", () => {
    const setup = () => {
      const runtime = make();
      runtime.admin.setRoles({ root: ROOT, actors: { [ROOT]: ["super_admin"], [MODERATOR]: ["moderator"] } });
      return runtime;
    };

    /** @param {any} runtime */
    const blockAndAllow = (runtime) => {
      runtime.admin.upsertContribution({ actor: MODERATOR, kind: "user-deny", targets: [{ type: "user", pubkey: TARGET }], createdAt: NOW });
      runtime.admin.upsertContribution({ actor: ROOT, kind: "user-allow", targets: [{ type: "user", pubkey: TARGET }], createdAt: NOW });
    };

    it("one blocks and one allows: the block wins, and explain() names both", () => {
      const runtime = setup();
      blockAndAllow(runtime);
      const decision = runtime.evaluate({ item: TARGET });
      expect(decision.visibility.effect).toBe("hide");
      expect(decision.evidence?.userAllowed).toBe(true);
      const why = explain(decision);
      expect(why.causes.map((reason) => reason.id)).toEqual(["admin-user-deny"]);
      expect(why.notes.map((reason) => reason.id)).toContain("allow-overruled");
      expect(why.text).toBe(
        "Hidden because the operator blocked this person; an allow list also names it, and the block wins.",
      );
    });

    it("whose lists they are is named only where the profile exposes evidence", () => {
      const runtime = setup();
      blockAndAllow(runtime);
      const hidden = runtime.evaluate({ item: TARGET });
      expect(hidden.evidence?.blockedBy).toEqual([]);
      expect(hidden.evidence?.allowedBy).toEqual([]);
      const exposed = runtime.evaluate({ item: TARGET, profile: "audit" });
      expect(exposed.evidence?.blockedBy).toEqual([MODERATOR]);
      expect(exposed.evidence?.allowedBy).toEqual([ROOT]);
    });

    it("one blocks and one is silent: the block wins, with no note", () => {
      const runtime = setup();
      runtime.admin.upsertContribution({ actor: MODERATOR, kind: "user-deny", targets: [{ type: "user", pubkey: TARGET }], createdAt: NOW });
      runtime.admin.upsertContribution({ actor: ROOT, kind: "user-deny", targets: [], createdAt: NOW });
      const decision = runtime.evaluate({ item: TARGET });
      expect(decision.visibility.effect).toBe("hide");
      expect(decision.reasons.map((reason) => reason.id)).not.toContain("allow-overruled");
      expect(decision.evidence?.blockedBy).toBeUndefined();
    });

    it("an allow with no block adds nothing", () => {
      const runtime = setup();
      runtime.admin.upsertContribution({ actor: ROOT, kind: "user-allow", targets: [{ type: "user", pubkey: TARGET }], createdAt: NOW });
      const decision = runtime.evaluate({ item: TARGET });
      expect(decision.visibility.effect).toBe("allow");
      expect(decision.reasons).toEqual([]);
    });
  });

  describe("(b) one report seen through two relays", () => {
    const report = signed(encodeReport({ type: "user", pubkey: TARGET }, "spam"), REPORTER, NOW - 60, hexId(1));

    it("counts once", () => {
      const runtime = make();
      runtime.trust.setContacts([REPORTER]);
      runtime.ingestEvent(report);
      runtime.ingestEvent({ ...report });
      const decision = runtime.evaluate({ item: TARGET });
      expect(decision.visibility.effect).toBe("warn");
      expect(decision.reasons.find((reason) => reason.id === "trusted-report")?.count).toBe(1);
    });

    it("and so does the same reporter publishing it again", () => {
      const runtime = make();
      runtime.trust.setContacts([REPORTER]);
      runtime.ingestEvent(report);
      runtime.ingestEvent({ ...report, id: hexId(2), created_at: NOW - 30 });
      expect(runtime.evaluate({ item: TARGET }).visibility.effect).toBe("warn");
    });
  });

  describe("(c) two copies of one list, same created_at, different content", () => {
    const blocks = encodeContribution({ actor: ROOT, kind: "user-deny", targets: [{ type: "user", pubkey: TARGET }] }, "app");
    const empty = encodeContribution({ actor: ROOT, kind: "user-deny", targets: [] }, "app");
    // The copy with the lower id blocks; the other is empty.
    const lower = signed(blocks, ROOT, NOW - 60, hexId(1));
    const higher = signed(empty, ROOT, NOW - 60, hexId(2));

    it("a load takes the lowest id, whatever order the relays answer in", async () => {
      for (const order of [[lower, higher], [higher, lower]]) {
        const runtime = make(order);
        await runtime.loadAdministrativeState({ hydrateFirst: false, persistAfter: false });
        expect(runtime.evaluate({ item: TARGET }).visibility.effect).toBe("hide");
      }
    });

    it("so does the live path, whatever order the copies arrive in", () => {
      for (const order of [[lower, higher], [higher, lower]]) {
        const runtime = make();
        for (const event of order) runtime.ingestEvent(event);
        expect(runtime.evaluate({ item: TARGET }).visibility.effect).toBe("hide");
      }
    });

    it("a live copy arriving after a load, or after a reload from a saved copy, doesn't undo it", async () => {
      const storage = createMemoryStorage();
      const loaded = make([lower], storage);
      await loaded.loadAdministrativeState({ hydrateFirst: false });
      loaded.ingestEvent(higher);
      expect(loaded.evaluate({ item: TARGET }).visibility.effect).toBe("hide");
      loaded.destroy();

      const reloaded = make([], storage);
      await reloaded.hydrate();
      reloaded.ingestEvent(higher);
      expect(reloaded.evaluate({ item: TARGET }).visibility.effect).toBe("hide");
    });

    it("a newer copy still replaces it", () => {
      const runtime = make();
      runtime.ingestEvent(lower);
      runtime.ingestEvent(signed(empty, ROOT, NOW - 30, hexId(9)));
      expect(runtime.evaluate({ item: TARGET }).visibility.effect).toBe("allow");
    });
  });

  describe("(d) a report about an id that no longer resolves", () => {
    const GONE = "e5".repeat(32);
    const report = signed(encodeReport({ type: "event", id: GONE }, "spam"), REPORTER, NOW - 60, hexId(3));

    it("stands on the id alone", () => {
      const runtime = make();
      runtime.trust.setContacts([REPORTER]);
      runtime.ingestEvent(report);
      expect(runtime.evaluate({ item: { type: "event", id: GONE } }).visibility.effect).toBe("warn");
      // The same holds when the app does know an author for it.
      expect(runtime.evaluate({ item: { type: "event", id: GONE, author: TARGET } }).visibility.effect).toBe("warn");
    });
  });
});

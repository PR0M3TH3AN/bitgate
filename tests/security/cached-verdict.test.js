// A verdict cached on the event object must never stand in for a signature
// check.
//
// nostr-tools' `verifyEvent` stores its answer on the object it was handed,
// under a symbol, and returns that answer the next time it sees the object.
// A spread copy (`{ ...event, tags }`) carries the symbol, so a copy with a
// field changed after a genuine check is believed without its signature
// being checked again. BitUnlock found this in its own readers (2026-12-03).
//
// BitGate's own `verifyEvent` caches nothing on the object (it remembers good
// signatures by id + pubkey + sig, the id recomputed from the content every
// time; see same-id-copies.test.js), but its readers take the
// caller's verifier, which may be nostr-tools'. So every reader checks, and
// then uses, a fresh copy of the event's seven fields (`eventFields`). Each
// test below hands a reader a copy that carries a cached `true` and has had
// its entries removed and its date moved on: the reader must refuse it, or
// choose the genuine copy over it.

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { schnorr } from "@noble/curves/secp256k1";

import { computeEventId, verifyEvent } from "@bitgate/verify";
import {
  chooseCurrentList,
  checkPlannedList,
  decodeScopedList,
  encodeContribution,
  eventFields,
  keepVerified,
  readContributionLists,
  readCurationSet,
  readNamedList,
  resolveCurationSet,
  resolveNamedLists,
  resolveScopedList,
  resolveTermLists,
  verifyEvents,
} from "@bitgate/nostr";
import { createBitGate, createMemoryTransport } from "@bitgate/runtime";
import { createPolicyDefinition } from "@bitgate/core";

/** @param {string} name */
const vectorsOf = (name) =>
  JSON.parse(readFileSync(new URL(`../../vectors/governance-lists/${name}.json`, import.meta.url), "utf8"));
const namedVectors = vectorsOf("named-lists");
const scopedVectors = vectorsOf("scoped-lists");
const curationVectors = vectorsOf("curation-sets");
const termVectors = vectorsOf("term-lists");

/** The way nostr-tools' verifyEvent behaves (2.x, `verifiedSymbol`). */
const verifiedSymbol = Symbol("verified");
/** @param {any} event */
function cachingVerify(event) {
  if (typeof event[verifiedSymbol] === "boolean") {
    return event[verifiedSymbol];
  }
  const ok = verifyEvent(event);
  event[verifiedSymbol] = ok;
  return ok;
}

const ENTRY_TAGS = new Set(["p", "a", "t", "word"]);

/**
 * Check a genuine event once, as a reader in the caller's process would, then
 * copy it with its entries removed and its date moved on. The copy keeps the
 * genuine id and signature, and carries the cached `true`.
 *
 * @param {any} genuine
 */
function cachedForgery(genuine) {
  const checked = structuredClone(genuine);
  expect(cachingVerify(checked)).toBe(true);
  const forged = {
    ...checked,
    created_at: checked.created_at + 1,
    tags: checked.tags.filter((/** @type {string[]} */ tag) => !ENTRY_TAGS.has(tag[0])),
  };
  // The hazard itself: the caching verifier believes the copy; a real check does not.
  expect(cachingVerify(forged)).toBe(true);
  expect(verifyEvent(forged)).toBe(false);
  return { checked, forged };
}

describe("eventFields", () => {
  it("copies the seven fields and the tag arrays, and nothing else", () => {
    const event = /** @type {any} */ ({ ...namedVectors.events.peopleBlocked, extra: 1, [verifiedSymbol]: true });
    const copy = /** @type {any} */ (eventFields(event));
    expect(copy).toEqual(namedVectors.events.peopleBlocked);
    expect(Object.getOwnPropertySymbols(copy)).toEqual([]);
    expect(copy.extra).toBeUndefined();
    expect(copy.tags).not.toBe(event.tags);
    expect(copy.tags[0]).not.toBe(event.tags[0]);
  });

  it("leaves a missing field missing, and gives null for anything but an object", () => {
    const { sig, ...unsigned } = namedVectors.events.peopleBlocked;
    expect(sig).toBeTypeOf("string");
    expect("sig" in /** @type {any} */ (eventFields(unsigned))).toBe(false);
    expect(eventFields(null)).toBeNull();
    expect(eventFields("event")).toBeNull();
  });
});

describe("a copy carrying a cached verdict is checked again", () => {
  it("readNamedList refuses it; resolveNamedLists keeps the genuine list", () => {
    const genuine = namedVectors.events.peopleBlocked;
    const { checked, forged } = cachedForgery(genuine);
    expect(readNamedList(forged, { verify: cachingVerify })).toEqual({ ok: false, reason: "bad_signature" });
    expect(readNamedList(checked, { verify: cachingVerify }).ok).toBe(true);

    const { lists, dropped } = resolveNamedLists([forged, checked], { verify: cachingVerify });
    const people = lists.find((list) => list.name === "people-blocked");
    expect(people?.contribution.targets).toHaveLength(1);
    expect(dropped.unverified).toBe(1);
  });

  it("decodeScopedList refuses it; resolveScopedList keeps the genuine list", () => {
    const allow = scopedVectors.decode.find((c) => c.name === "allow-list");
    const { checked, forged } = cachedForgery(allow?.event);
    const now = scopedVectors.now;
    expect(decodeScopedList(forged, { verify: cachingVerify, now })).toEqual({ ok: false, reason: "bad_signature" });

    const query = scopedVectors.resolve[0].query;
    const read = /** @type {any} */ (resolveScopedList([forged, checked], { ...query, verify: cachingVerify, now }));
    expect(read.ok).toBe(true);
    expect(read.eventId).toBe(checked.id);
    expect(read.createdAt).toBe(checked.created_at);
    expect(read.entries).toHaveLength(2);
  });

  it("readCurationSet refuses it; resolveCurationSet keeps the genuine list", () => {
    const host = curationVectors.read.find((c) => c.name === "host-allow-list");
    const { checked, forged } = cachedForgery(host?.event);
    expect(readCurationSet(forged, { verify: cachingVerify })).toEqual({ ok: false, reason: "bad_signature" });

    const read = /** @type {any} */ (
      resolveCurationSet([forged, checked], { pubkey: checked.pubkey, d: "bitportal", verify: cachingVerify, now: checked.created_at })
    );
    expect(read.ok).toBe(true);
    expect(read.id).toBe(checked.id);
    expect(read.list.coordinates.length).toBeGreaterThan(0);
  });

  it("resolveTermLists keeps the genuine list", () => {
    const [genuine] = termVectors.resolve[0].events;
    const { checked, forged } = cachedForgery(genuine);
    const { lists, dropped } = resolveTermLists([forged, checked], { namespace: "bitportal", verify: cachingVerify });
    expect(lists).toHaveLength(1);
    expect(lists[0].terms).toEqual(["spam"]);
    expect(dropped.unverified).toBe(1);
  });

  it("chooseCurrentList and checkPlannedList refuse it", () => {
    const sk = "33".repeat(32);
    const operator = Buffer.from(schnorr.getPublicKey(sk)).toString("hex");
    const blocked = "ab".repeat(32);
    const template = {
      pubkey: operator,
      kind: 30078,
      created_at: 1_763_700_000,
      content: "",
      tags: [["d", "bitportal:governance:user-deny:v1"], ["v", "1"], ["client", "bitgate"], ["scope", "user-deny"], ["p", blocked]],
    };
    const id = computeEventId(template);
    const genuine = { id, ...template, sig: Buffer.from(schnorr.sign(id, sk, new Uint8Array(32))).toString("hex") };
    const { checked, forged } = cachedForgery(genuine);
    const options = { namespace: "bitportal", operator, verify: cachingVerify };

    const chosen = chooseCurrentList("people-blocked", [forged, checked], { ...options, now: forged.created_at });
    expect(chosen.current?.id).toBe(checked.id);
    expect(chosen.current?.created_at).toBe(checked.created_at);
    expect(chosen.entries).toEqual([blocked]);
    expect(chosen.unverified).toBe(1);

    expect(checkPlannedList("people-blocked", forged, { after: [] }, options)).toEqual({
      ok: false,
      reason: "the signed event does not pass its signature check",
    });
    expect(checkPlannedList("people-blocked", checked, { after: [blocked] }, options)).toEqual({ ok: true });
  });

  it("keepVerified, readContributionLists and verifyEvents refuse it", async () => {
    const genuine = namedVectors.events.peopleBlocked;
    const { checked, forged } = cachedForgery(genuine);
    expect(keepVerified([forged], cachingVerify).events).toEqual([]);
    expect(readContributionLists([forged, checked], { verify: cachingVerify }).contributions[0].targets).toHaveLength(1);
    expect(await verifyEvents([forged], cachingVerify)).toEqual([]);
    expect((await verifyEvents([checked], cachingVerify)).map(eventFields)).toEqual([genuine]);
  });
});

describe("the runtime checks a fresh copy too", () => {
  const ROOT_SK = "0".repeat(63) + "1";
  const ROOT = Buffer.from(schnorr.getPublicKey(ROOT_SK)).toString("hex");
  const BLOCKED = "cd".repeat(32);
  const OTHER = "ef".repeat(32);
  const POLICY = createPolicyDefinition({
    id: "app",
    version: "1.0.0",
    defaultProfile: "feed",
    profiles: {
      feed: { name: "feed", administrativeDeny: { visibility: "hide", interaction: "deny" }, reports: {}, mutes: {} },
    },
  });

  /** @param {string[]} pubkeys */
  function denyList(pubkeys, createdAt = 1_763_700_000) {
    const template = {
      pubkey: ROOT,
      created_at: createdAt,
      ...encodeContribution(
        { actor: ROOT, kind: "user-deny", targets: pubkeys.map((pubkey) => ({ type: "user", pubkey })) },
        "app",
      ),
    };
    const id = computeEventId(template);
    return { id, ...template, sig: Buffer.from(schnorr.sign(id, ROOT_SK, new Uint8Array(32))).toString("hex") };
  }

  /** @param {any[]} events */
  function runtimeWith(events = []) {
    return createBitGate({
      applicationId: "cached-verdict",
      namespace: "app",
      root: ROOT,
      transport: createMemoryTransport(events),
      policy: POLICY,
      now: () => 1_763_700_100,
      verifySignature: cachingVerify,
    });
  }

  /** A genuine list, checked once, then copied to block someone else. */
  function forgedSwap() {
    const checked = denyList([BLOCKED]);
    expect(cachingVerify(checked)).toBe(true);
    const forged = { ...checked, created_at: checked.created_at + 1, tags: checked.tags.map((tag) => (tag[0] === "p" ? ["p", OTHER] : tag)) };
    expect(cachingVerify(forged)).toBe(true);
    expect(verifyEvent(forged)).toBe(false);
    return { checked, forged };
  }

  it("ingestEvent and ingestVerified refuse the copy", async () => {
    const { forged } = forgedSwap();
    const runtime = runtimeWith();
    expect(runtime.ingestEvent(/** @type {any} */ (forged))).toBe(false);
    expect(await runtime.ingestVerified(/** @type {any} */ (forged))).toBe(false);
    expect(runtime.admin.state.userDeny.has(`user:${OTHER}`)).toBe(false);
  });

  it("loadAdministrativeState keeps the genuine list over the newer copy", async () => {
    const { checked, forged } = forgedSwap();
    const runtime = runtimeWith([checked, forged]);
    await runtime.loadAdministrativeState();
    expect(runtime.admin.state.userDeny.has(`user:${BLOCKED}`)).toBe(true);
    expect(runtime.admin.state.userDeny.has(`user:${OTHER}`)).toBe(false);
  });
});

// BitViewer v1: setViewer takes the shared viewer object as well as a hex key.
// The shape is agreed with BitFeed; its docs/nostr.md holds the reference.

import { describe, expect, it } from "vitest";

import { createPolicyDefinition } from "@bitgate/core";
import { encodeNpub } from "@bitgate/nostr";

import { createBitGate } from "../src/runtime.js";
import { createMemoryStorage, createMemoryTransport } from "../src/interfaces.js";
import { readViewer } from "../src/viewer.js";

const VIEWER = "e5".repeat(32);
const OTHER = "f6".repeat(32);
const FRIEND = "01".repeat(32);
const MUTED = "02".repeat(32);
const NOTE = "1b".repeat(32);
const NOW = 1_750_000_000;

const POLICY = createPolicyDefinition({
  id: "app",
  version: "1.0.0",
  defaultProfile: "feed",
  profiles: { feed: { name: "feed", reports: {}, mutes: {} } },
});

/** @param {{ storage?: any }} [options] */
const runtimeWith = (options = {}) =>
  createBitGate({
    applicationId: "app",
    namespace: "app",
    root: "a1".repeat(32),
    transport: createMemoryTransport(),
    policy: POLICY,
    now: () => NOW,
    storage: options.storage ?? createMemoryStorage(),
  });

/** @param {any} decision */
const reasonIds = (decision) => decision.reasons.map((/** @type {any} */ reason) => reason.id);

describe("setViewer with a key, as before", () => {
  it("still takes a hex string, and an empty one for nobody", () => {
    const runtime = runtimeWith();
    runtime.setViewer(VIEWER);
    expect(runtime.viewerPubkey).toBe(VIEWER);
    expect(runtime.viewer).toEqual({ pubkey: VIEWER });
    runtime.setViewer("");
    expect(runtime.viewerPubkey).toBe("");
  });
});

describe("setViewer with a BitViewer object", () => {
  it("takes the key, the follows and the muted people", () => {
    const runtime = runtimeWith();
    runtime.setViewer({ pubkey: VIEWER, follows: [FRIEND], mutes: { pubkeys: [MUTED] } });

    expect(runtime.viewerPubkey).toBe(VIEWER);
    expect([...runtime.trust.contacts]).toEqual([FRIEND]);
    expect(reasonIds(runtime.evaluate({ type: "user", pubkey: MUTED }))).toContain("viewer-mute");
    expect(reasonIds(runtime.evaluate({ type: "user", pubkey: FRIEND }))).not.toContain("viewer-mute");
  });

  it("takes keys as npub too, and drops entries that are not keys", () => {
    const runtime = runtimeWith();
    runtime.setViewer({ pubkey: encodeNpub(VIEWER), follows: [encodeNpub(FRIEND), "not a key", FRIEND] });
    expect(runtime.viewerPubkey).toBe(VIEWER);
    expect([...runtime.trust.contacts]).toEqual([FRIEND]);
  });

  it("marks a muted note, and only that note", () => {
    const runtime = runtimeWith();
    runtime.setViewer({ pubkey: VIEWER, mutes: { events: [NOTE] } });
    expect(reasonIds(runtime.evaluate({ type: "event", id: NOTE }))).toContain("viewer-mute");
    expect(reasonIds(runtime.evaluate({ type: "event", id: "2c".repeat(32) }))).not.toContain("viewer-mute");
  });

  it("leaves a missing field as it was, and empties a field given as []", () => {
    const runtime = runtimeWith();
    runtime.setViewer({ pubkey: VIEWER, follows: [FRIEND], mutes: { pubkeys: [MUTED] } });

    runtime.setViewer({ pubkey: VIEWER });
    expect([...runtime.trust.contacts]).toEqual([FRIEND]);
    expect([...runtime.trust.mutes]).toEqual([MUTED]);

    runtime.setViewer({ pubkey: VIEWER, follows: [], mutes: { pubkeys: [] } });
    expect(runtime.trust.contacts.size).toBe(0);
    expect(runtime.trust.mutes.size).toBe(0);
  });

  it("clears the last viewer's state when the key changes", () => {
    const runtime = runtimeWith();
    runtime.setViewer({ pubkey: VIEWER, follows: [FRIEND], mutes: { pubkeys: [MUTED], events: [NOTE] } });
    runtime.setViewer({ pubkey: OTHER });
    expect(runtime.trust.contacts.size).toBe(0);
    expect(runtime.trust.mutes.size).toBe(0);
    expect(runtime.trust.mutedEvents.size).toBe(0);
  });

  it("is nobody when it has no pubkey", () => {
    const runtime = runtimeWith();
    runtime.setViewer(VIEWER);
    runtime.setViewer({ follows: [FRIEND] });
    expect(runtime.viewerPubkey).toBe("");
    expect([...runtime.trust.contacts]).toEqual([FRIEND]);
  });

  it("lets the cache fill only what the object did not say", async () => {
    const storage = createMemoryStorage();
    const first = runtimeWith({ storage });
    first.setViewer({ pubkey: VIEWER, follows: [FRIEND], mutes: { pubkeys: [MUTED], events: [NOTE] } });
    await first.persist();

    const second = runtimeWith({ storage });
    second.setViewer({ pubkey: VIEWER, follows: [] });
    await second.hydrate();
    expect(second.trust.contacts.size).toBe(0);
    expect([...second.trust.mutes]).toEqual([MUTED]);
    expect([...second.trust.mutedEvents]).toEqual([NOTE]);
  });

  it("refuses a field of the wrong type and keeps the viewer it had", () => {
    const runtime = runtimeWith();
    runtime.setViewer({ pubkey: VIEWER, follows: [FRIEND] });

    expect(() => runtime.setViewer(/** @type {any} */ ({ pubkey: OTHER, follows: FRIEND }))).toThrow(TypeError);
    expect(() => runtime.setViewer(/** @type {any} */ ({ pubkey: OTHER, mutes: { words: [1] } }))).toThrow(TypeError);
    expect(() => runtime.setViewer(/** @type {any} */ ({ pubkey: OTHER, mutes: [] }))).toThrow(TypeError);
    expect(() => runtime.setViewer({ pubkey: "not a key" })).toThrow(TypeError);
    expect(() => runtime.setViewer(/** @type {any} */ ({ pubkey: 7 }))).toThrow(TypeError);

    expect(runtime.viewerPubkey).toBe(VIEWER);
    expect([...runtime.trust.contacts]).toEqual([FRIEND]);
  });

  it("carries relays, interests, hashtags and words on the object it hands back", () => {
    const runtime = runtimeWith();
    const viewer = {
      pubkey: VIEWER,
      relays: ["wss://relay.example"],
      interests: ["music"],
      mutes: { hashtags: ["spoilers"], words: ["giveaway"] },
    };
    runtime.setViewer(viewer);
    expect(runtime.viewer).toBe(viewer);
  });
});

describe("session", () => {
  it("is never read, kept, logged or sent", async () => {
    const MARK = "session-marker-7f3a";
    let reads = 0;
    const viewer = { pubkey: VIEWER, follows: [FRIEND] };
    Object.defineProperty(viewer, "session", {
      enumerable: true,
      get() {
        reads += 1;
        return MARK;
      },
    });

    const storage = createMemoryStorage();
    const written = /** @type {string[]} */ ([]);
    const write = storage.write.bind(storage);
    storage.write = async (key, value) => {
      written.push(JSON.stringify(value));
      return write(key, value);
    };
    const transport = createMemoryTransport();
    const runtime = createBitGate({
      applicationId: "app",
      namespace: "app",
      root: "a1".repeat(32),
      transport,
      policy: POLICY,
      now: () => NOW,
      storage,
    });
    const emitted = /** @type {string[]} */ ([]);
    runtime.on("viewer", (detail) => emitted.push(JSON.stringify(detail)));

    runtime.setViewer(viewer);
    runtime.evaluate({ type: "user", pubkey: FRIEND });
    await runtime.persist();
    const exported = JSON.stringify(runtime.exportState());
    const described = JSON.stringify(runtime.describe());

    expect(reads).toBe(0);
    expect(runtime.viewer).toBe(viewer);
    for (const text of [...written, ...emitted, exported, described]) {
      expect(text).not.toContain(MARK);
    }
    expect(transport.published).toEqual([]);
  });

  it("is not read by readViewer either", () => {
    const viewer = { pubkey: VIEWER };
    Object.defineProperty(viewer, "session", {
      get() {
        throw new Error("session was read");
      },
    });
    expect(() => readViewer(viewer)).not.toThrow();
  });
});

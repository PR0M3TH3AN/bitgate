// Stale context: a saved copy is used at any age, and BitGate says how old it
// is. When a load fails while the operator's lists come from a saved copy,
// the load is retried quietly in the background.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPolicyDefinition } from "@bitgate/core";
import { encodeContribution } from "@bitgate/nostr";

import { createBitGate } from "../src/runtime.js";
import { createMemoryStorage, createMemoryTransport } from "../src/interfaces.js";

const ROOT = "a1".repeat(32);
const VIEWER = "c3".repeat(32);
const BLOCKED = "b0".repeat(32);
const LATER = "b1".repeat(32);
const SAVED_AT = 1_700_000_000;
const A_YEAR_LATER = SAVED_AT + 365 * 86_400;
const GOOD_SIG = "00".repeat(64);

const POLICY = createPolicyDefinition({
  id: "app",
  version: "1",
  profiles: { feed: { name: "feed", administrativeDeny: { visibility: "hide" }, reports: {}, mutes: {} } },
});

let counter = 0;
/** @param {string[]} pubkeys @param {number} createdAt */
const blocks = (pubkeys, createdAt) => ({
  ...encodeContribution({ actor: ROOT, kind: "user-deny", targets: pubkeys.map((pubkey) => ({ type: "user", pubkey })) }, "app"),
  id: (counter += 1).toString(16).padStart(64, "0"),
  pubkey: ROOT,
  created_at: createdAt,
  sig: GOOD_SIG,
});

/**
 * A transport that fails until `up` is set, counting each request.
 * @param {any[]} events
 */
const flaky = (events) => {
  const inner = createMemoryTransport(events);
  const state = { up: false, calls: 0 };
  return {
    state,
    transport: {
      ...inner,
      /** @param {any[]} filters @param {any} [options] */
      async list(filters, options) {
        state.calls += 1;
        if (!state.up) throw new Error("no relay answered");
        return inner.list(filters, options);
      },
    },
  };
};

/** @param {{ transport: any, storage: any, now: number, loadRetryDelays?: number[] }} options */
const make = ({ transport, storage, now, loadRetryDelays }) =>
  createBitGate({
    applicationId: "app",
    namespace: "app",
    root: ROOT,
    transport,
    storage,
    policy: POLICY,
    now: () => now,
    verifySignature: (event) => event.sig === GOOD_SIG,
    logger: { info() {}, error() {} },
    ...(loadRetryDelays ? { loadRetryDelays } : {}),
  });

/** A storage holding the copy a successful load saved at SAVED_AT. */
const savedCopy = async () => {
  const storage = createMemoryStorage();
  const first = make({ transport: createMemoryTransport([blocks([BLOCKED], SAVED_AT - 60)]), storage, now: SAVED_AT });
  first.setViewer({ pubkey: VIEWER, follows: [ROOT], mutes: { pubkeys: [LATER] } });
  await first.loadAdministrativeState();
  first.destroy();
  return storage;
};

/** Let the retry's promise chain settle under fake timers. */
const settle = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

describe("a saved copy is used at any age, with its age shown", () => {
  it("a year-old copy still blocks, and explain() says when it was saved", async () => {
    const storage = await savedCopy();
    const { transport } = flaky([]);
    const runtime = make({ transport, storage, now: A_YEAR_LATER, loadRetryDelays: [] });
    await expect(runtime.loadAdministrativeState()).rejects.toThrow();
    const decision = runtime.evaluate({ item: BLOCKED });
    expect(decision.visibility.effect).toBe("hide");
    const why = runtime.explain(decision);
    expect(why.asOf).toBe(SAVED_AT);
    expect(why.stale).toBe(true);
    expect(runtime.describe().savedAt.lists).toBe(SAVED_AT);
    expect(runtime.describe().listsAsOf).toBe(SAVED_AT);
  });

  it("the viewer's saved copy is used too, and describe() says when it was saved", async () => {
    const storage = await savedCopy();
    const runtime = make({ transport: flaky([]).transport, storage, now: A_YEAR_LATER, loadRetryDelays: [] });
    runtime.setViewer({ pubkey: VIEWER });
    await runtime.hydrate();
    expect(runtime.describe().savedAt.viewer).toBe(SAVED_AT);
    expect(runtime.evaluate({ item: LATER }).reasons.map((reason) => reason.id)).toContain("viewer-mute");
  });

  it("decisions don't change with the copy's age", async () => {
    const storage = await savedCopy();
    const young = make({ transport: flaky([]).transport, storage, now: SAVED_AT + 1, loadRetryDelays: [] });
    const old = make({ transport: flaky([]).transport, storage, now: A_YEAR_LATER, loadRetryDelays: [] });
    await Promise.allSettled([young.loadAdministrativeState(), old.loadAdministrativeState()]);
    for (const pubkey of [BLOCKED, LATER, ROOT]) {
      const { asOf: _a, ...a } = young.explain({ item: pubkey });
      const { asOf: _b, ...b } = old.explain({ item: pubkey });
      expect(a).toEqual(b);
    }
  });

  it("a load that succeeds replaces the copy: no asOf", async () => {
    const storage = await savedCopy();
    const runtime = make({ transport: createMemoryTransport([blocks([LATER], SAVED_AT + 60)]), storage, now: A_YEAR_LATER });
    await runtime.loadAdministrativeState();
    expect(runtime.explain({ item: BLOCKED }).asOf).toBeUndefined();
    expect(runtime.describe().listsAsOf).toBeUndefined();
    expect(runtime.describe().savedAt.lists).toBe(SAVED_AT);
  });

  it("with no saved copy there is nothing to date", async () => {
    const runtime = make({ transport: flaky([]).transport, storage: createMemoryStorage(), now: A_YEAR_LATER });
    await expect(runtime.loadAdministrativeState()).rejects.toThrow();
    expect(runtime.describe().savedAt).toEqual({ lists: null, viewer: null });
    expect(runtime.explain({ item: BLOCKED }).asOf).toBeUndefined();
  });
});

describe("a failed load is retried quietly while a saved copy is in use", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("retries at 5 s, 30 s and 2 min, then every 5 min", async () => {
    const storage = await savedCopy();
    const { transport, state } = flaky([]);
    const runtime = make({ transport, storage, now: A_YEAR_LATER });
    await expect(runtime.loadAdministrativeState()).rejects.toThrow();
    expect(state.calls).toBe(1);
    for (const [wait, calls] of [[4_999, 1], [1, 2], [29_999, 2], [1, 3], [119_999, 3], [1, 4], [299_999, 4], [1, 5], [300_000, 6], [300_000, 7]]) {
      await vi.advanceTimersByTimeAsync(wait);
      await settle();
      expect(state.calls).toBe(calls);
    }
    runtime.destroy();
  });

  it("stops once relays answer, and the fresh lists replace the copy", async () => {
    const storage = await savedCopy();
    const { transport, state } = flaky([blocks([LATER], SAVED_AT + 60)]);
    const runtime = make({ transport, storage, now: A_YEAR_LATER });
    /** @type {any[]} */
    const retried = [];
    runtime.on("load-retried", (/** @type {any} */ event) => retried.push(event));
    await expect(runtime.loadAdministrativeState()).rejects.toThrow();
    expect(runtime.evaluate({ item: BLOCKED }).visibility.effect).toBe("hide");
    state.up = true;
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    expect(retried).toEqual([{ attempt: 1, ok: true }]);
    expect(runtime.evaluate({ item: LATER }).visibility.effect).toBe("hide");
    expect(runtime.evaluate({ item: BLOCKED }).visibility.effect).toBe("allow");
    expect(runtime.explain({ item: LATER }).asOf).toBeUndefined();
    expect(runtime.stale).toBe(false);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(state.calls).toBe(2);
  });

  it("throws nothing from a failed retry", async () => {
    const storage = await savedCopy();
    const { transport } = flaky([]);
    const runtime = make({ transport, storage, now: A_YEAR_LATER });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    await expect(runtime.loadAdministrativeState()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(40_000);
    await settle();
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    runtime.destroy();
  });

  it("a load the application asks for replaces the pending retry, and the backoff goes on", async () => {
    const storage = await savedCopy();
    const { transport, state } = flaky([]);
    const runtime = make({ transport, storage, now: A_YEAR_LATER });
    await expect(runtime.loadAdministrativeState()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(runtime.loadAdministrativeState()).rejects.toThrow();
    expect(state.calls).toBe(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(state.calls).toBe(2);
    await vi.advanceTimersByTimeAsync(25_000);
    await settle();
    expect(state.calls).toBe(3);
    runtime.destroy();
  });

  it("destroy() cancels the retry", async () => {
    const storage = await savedCopy();
    const { transport, state } = flaky([]);
    const runtime = make({ transport, storage, now: A_YEAR_LATER });
    await expect(runtime.loadAdministrativeState()).rejects.toThrow();
    expect(vi.getTimerCount()).toBe(1);
    runtime.destroy();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(state.calls).toBe(1);
  });

  it("retries without a saved copy too: a first visit recovers by itself", async () => {
    const { transport, state } = flaky([blocks([BLOCKED], SAVED_AT)]);
    const runtime = make({ transport, storage: createMemoryStorage(), now: A_YEAR_LATER });
    await expect(runtime.loadAdministrativeState()).rejects.toThrow();
    expect(runtime.listsState).toBe("unreachable");
    state.up = true;
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    expect(runtime.listsState).toBe("read");
    expect(runtime.evaluate({ item: BLOCKED }).visibility.effect).toBe("hide");
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(state.calls).toBe(2);
  });

  it("retries a load that finished with a list unread (relays timed out), until it is read", async () => {
    let answers = 0;
    const inner = createMemoryTransport([]);
    let calls = 0;
    const transport = {
      ...inner,
      /** @param {any[]} filters @param {any} [options] */
      async list(filters, options = {}) {
        calls += 1;
        for (let i = 0; i < answers; i += 1) options.onAnswer?.(`wss://relay-${i}`);
        return [];
      },
    };
    const runtime = make({ transport, storage: createMemoryStorage(), now: A_YEAR_LATER });
    /** @type {string[]} */
    const states = [];
    runtime.on("change", () => states.push(runtime.listsState));
    await runtime.loadAdministrativeState();
    expect(runtime.listsState).toBe("unreachable");
    answers = 1;
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    expect(runtime.listsState).toBe("unreachable");
    answers = 2;
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    expect(runtime.listsState).toBe("read");
    expect(states).toContain("read");
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(calls).toBe(3);
  });

  it("loadRetryDelays: [] turns it off", async () => {
    const storage = await savedCopy();
    const { transport, state } = flaky([]);
    const runtime = make({ transport, storage, now: A_YEAR_LATER, loadRetryDelays: [] });
    await expect(runtime.loadAdministrativeState()).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(state.calls).toBe(1);
  });
});

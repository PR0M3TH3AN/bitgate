// The root's policy is saved with its lists: an offline visit decides with
// the operator's rules as well as the operator's lists. Only the configured
// root's copy is restored, at any age, and a newer load replaces it.

import { describe, expect, it } from "vitest";

import { createPolicyDefinition } from "@bitgate/core";
import { encodeContribution } from "@bitgate/nostr";

import { createBitGate } from "../src/runtime.js";
import { createMemoryStorage, createMemoryTransport } from "../src/interfaces.js";

const ROOT = "a1".repeat(32);
const OTHER = "e5".repeat(32);
const BLOCKED = "b0".repeat(32);
const NOW = 1_700_000_000;
const GOOD_SIG = "00".repeat(64);

const APP_DEFAULT = createPolicyDefinition({
  id: "app",
  version: "1",
  profiles: { feed: { name: "feed", administrativeDeny: { visibility: "hide" }, reports: {}, mutes: {} } },
});

let counter = 0;
/** @param {any} template @param {number} createdAt */
const signed = (template, createdAt) => ({
  ...template,
  id: (counter += 1).toString(16).padStart(64, "0"),
  pubkey: ROOT,
  created_at: createdAt,
  sig: GOOD_SIG,
});
const blocks = signed(encodeContribution({ actor: ROOT, kind: "user-deny", targets: [{ type: "user", pubkey: BLOCKED }] }, "app"), NOW - 60);
/** @param {string} version @param {string} effect @param {number} createdAt */
const operatorPolicy = (version, effect, createdAt) =>
  signed(
    {
      kind: 30078,
      tags: [["d", "app:governance:policy:v1"], ["v", "1"], ["scope", "policy"]],
      content: JSON.stringify({ id: "operator", version, profiles: { feed: { administrativeDeny: { visibility: effect } } } }),
    },
    createdAt,
  );

/** @param {{ events?: any[], storage: any, down?: boolean }} options */
const make = ({ events = [], storage, down = false }) => {
  const transport = createMemoryTransport(events);
  return createBitGate({
    applicationId: "app",
    namespace: "app",
    root: ROOT,
    transport: down
      ? {
          ...transport,
          async list() {
            throw new Error("no relay answered");
          },
        }
      : transport,
    storage,
    policy: APP_DEFAULT,
    now: () => NOW,
    verifySignature: (event) => event.sig === GOOD_SIG,
    logger: { info() {}, error() {} },
    loadRetryDelays: [],
  });
};

/** A storage holding what a successful load saved: lists and the operator's policy. */
const saved = async (policyEvent = operatorPolicy("1", "restrict", NOW - 30)) => {
  const storage = createMemoryStorage();
  const first = make({ events: [blocks, policyEvent], storage });
  await first.loadAdministrativeState();
  expect(first.evaluate({ item: BLOCKED }).visibility.effect).toBe("restrict");
  first.destroy();
  return storage;
};

/** @param {any} storage @param {(copy: any) => void} change */
const tamper = async (storage, change) => {
  const key = make({ storage }).storageKeyFor("admin");
  const copy = await storage.read(key);
  change(copy);
  await storage.write(key, copy);
};

describe("the root's policy, saved with its lists", () => {
  it("an offline visit decides with the operator's rules, not the application's default", async () => {
    const storage = await saved();
    const offline = make({ storage, down: true });
    await expect(offline.loadAdministrativeState()).rejects.toThrow();
    const decision = offline.evaluate({ item: BLOCKED });
    expect(decision.visibility.effect).toBe("restrict");
    expect(decision.policyLayer).toBe("root");
    expect(offline.describe().policyId).toBe("operator");
  });

  it("a newer copy from a load replaces the saved one", async () => {
    const storage = await saved();
    const online = make({ events: [blocks, operatorPolicy("2", "warn", NOW)], storage });
    await online.loadAdministrativeState();
    expect(online.evaluate({ item: BLOCKED }).visibility.effect).toBe("warn");
    expect(online.describe().policyVersion).toBe("2");
  });

  it("a saved copy never replaces a newer one already seen this session", async () => {
    const storage = await saved();
    const runtime = make({ events: [blocks, operatorPolicy("2", "warn", NOW)], storage });
    await runtime.loadAdministrativeState({ hydrateFirst: false, persistAfter: false });
    await runtime.hydrate();
    expect(runtime.evaluate({ item: BLOCKED }).visibility.effect).toBe("warn");
  });

  it("only the configured root's copy is restored", async () => {
    const storage = await saved();
    await tamper(storage, (copy) => {
      copy.rootPolicy.publisher = OTHER;
    });
    const offline = make({ storage, down: true });
    await expect(offline.loadAdministrativeState()).rejects.toThrow();
    expect(offline.evaluate({ item: BLOCKED }).visibility.effect).toBe("hide");
    expect(offline.evaluate({ item: BLOCKED }).policyLayer).toBe("default");
  });

  it("a saved policy that isn't a valid policy is ignored, and the default stays", async () => {
    const storage = await saved();
    await tamper(storage, (copy) => {
      copy.rootPolicy.document.profiles.feed.administrativeDeny.visibility = "vanish";
    });
    const offline = make({ storage, down: true });
    await expect(offline.loadAdministrativeState()).rejects.toThrow();
    expect(offline.evaluate({ item: BLOCKED }).policyLayer).toBe("default");
    // The lists in the same copy still apply.
    expect(offline.evaluate({ item: BLOCKED }).visibility.effect).toBe("hide");
  });

  it("a newest copy that couldn't be read still keeps an older one out after a reload", async () => {
    const storage = createMemoryStorage();
    const good = operatorPolicy("1", "restrict", NOW - 30);
    const unreadable = signed({ ...operatorPolicy("x", "warn", 0), content: "{not json" }, NOW);
    const first = make({ events: [blocks, unreadable], storage });
    first.ingestEvent(good);
    await first.loadAdministrativeState({ hydrateFirst: false });
    expect(first.evaluate({ item: BLOCKED }).visibility.effect).toBe("restrict");
    first.destroy();
    // Relays now hand back a copy newer than `good` but older than the
    // unreadable one: the saved copy remembers the unreadable one, so it loses.
    const olderThanUnreadable = operatorPolicy("2", "warn", NOW - 10);
    const next = make({ events: [blocks, olderThanUnreadable], storage });
    await next.loadAdministrativeState();
    expect(next.evaluate({ item: BLOCKED }).visibility.effect).toBe("restrict");
    expect(next.describe().policyVersion).toBe("1");
  });

  it("with no root policy saved, nothing changes", async () => {
    const storage = createMemoryStorage();
    const first = make({ events: [blocks], storage });
    await first.loadAdministrativeState();
    first.destroy();
    const offline = make({ storage, down: true });
    await expect(offline.loadAdministrativeState()).rejects.toThrow();
    expect(offline.evaluate({ item: BLOCKED }).policyLayer).toBe("default");
  });
});

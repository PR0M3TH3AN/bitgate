// ingestEvent follows the loader's rules for roles and lists: only this
// deployment's namespace, only v1, and for the role document the newest copy.
// See docs/governance-lists.md, "Telling a list from other kind-30078 events".

import { describe, expect, it } from "vitest";

import { createPolicyDefinition } from "@bitgate/core";
import { encodeContribution, encodeRoles } from "@bitgate/nostr";

import { createBitGate } from "../src/runtime.js";
import { createMemoryTransport } from "../src/interfaces.js";

const ROOT = "a1".repeat(32);
const CURATOR = "c2".repeat(32);
const BLOCKED = "b0".repeat(32);
const OTHER = "b1".repeat(32);
const NOW = 1_750_000_000;
const GOOD_SIG = "00".repeat(64);

const POLICY = createPolicyDefinition({
  id: "app",
  version: "1",
  profiles: { feed: { name: "feed", administrativeDeny: { visibility: "hide" }, reports: {}, mutes: {} } },
});

let counter = 0;
/** @param {{ kind: number, content: string, tags: string[][] }} template @param {{ pubkey?: string, createdAt?: number }} [options] */
const signed = (template, { pubkey = ROOT, createdAt = NOW } = {}) => ({
  ...template,
  id: (counter += 1).toString(16).padStart(64, "0"),
  pubkey,
  created_at: createdAt,
  sig: GOOD_SIG,
});
/** @param {string[]} pubkeys @param {{ namespace?: string, pubkey?: string, createdAt?: number }} [options] */
const blocks = (pubkeys, { namespace = "app", ...options } = {}) =>
  signed(encodeContribution({ actor: options.pubkey ?? ROOT, kind: "user-deny", targets: pubkeys.map((pubkey) => ({ type: "user", pubkey })) }, namespace), options);
/** @param {Record<string, string[]>} actors @param {{ namespace?: string, createdAt?: number }} [options] */
const roles = (actors, { namespace = "app", ...options } = {}) => signed(encodeRoles({ actors }, namespace), options);
/** @param {any} event @param {string} d */
const withD = (event, d) => ({ ...event, tags: event.tags.map((tag) => (tag[0] === "d" ? ["d", d] : tag)) });

/** @param {any[]} [events] */
const reader = (events = []) => {
  const runtime = createBitGate({
    applicationId: "app",
    namespace: "app",
    root: ROOT,
    transport: createMemoryTransport(events),
    policy: POLICY,
    now: () => NOW,
    verifySignature: (event) => event.sig === GOOD_SIG,
    holdWhileUnread: false,
  });
  /** @type {string[]} */
  const rejected = [];
  runtime.on("rejected", (/** @type {any} */ event) => rejected.push(event.reason));
  return { runtime, rejected };
};
const shown = (/** @type {any} */ runtime, /** @type {string} */ pubkey) => runtime.evaluate({ item: pubkey }).visibility.effect;

describe("ingestEvent reads lists by the loader's rules", () => {
  it("a list under another namespace is not read", () => {
    const { runtime, rejected } = reader();
    expect(runtime.ingestEvent(blocks([BLOCKED], { namespace: "otherapp" }))).toBe(false);
    expect(shown(runtime, BLOCKED)).toBe("allow");
    expect(rejected).toEqual(["other-namespace"]);
  });

  it("a newer list under another namespace leaves this application's list in force", () => {
    const { runtime } = reader();
    runtime.ingestEvent(blocks([BLOCKED]));
    runtime.ingestEvent(blocks([OTHER], { namespace: "otherapp", createdAt: NOW + 60 }));
    expect(shown(runtime, BLOCKED)).toBe("hide");
    expect(shown(runtime, OTHER)).toBe("allow");
  });

  it("a list under another schema version is not read", () => {
    const { runtime, rejected } = reader();
    expect(runtime.ingestEvent(withD(blocks([BLOCKED]), "app:governance:user-deny:v2"))).toBe(false);
    expect(shown(runtime, BLOCKED)).toBe("allow");
    expect(rejected).toEqual(["unknown-version"]);
  });

  it("this application's v1 list is read as before", () => {
    const { runtime, rejected } = reader();
    expect(runtime.ingestEvent(blocks([BLOCKED]))).toBe(true);
    expect(shown(runtime, BLOCKED)).toBe("hide");
    expect(rejected).toEqual([]);
  });

  it("gives the same result as the loader for the same events", async () => {
    const events = [blocks([BLOCKED]), blocks([OTHER], { namespace: "otherapp", createdAt: NOW + 60 })];
    const fed = reader();
    for (const event of events) fed.runtime.ingestEvent(event);
    const loaded = reader(events);
    await loaded.runtime.loadAdministrativeState();
    for (const pubkey of [BLOCKED, OTHER]) {
      expect(shown(fed.runtime, pubkey)).toBe(shown(loaded.runtime, pubkey));
    }
  });
});

describe("ingestEvent reads the role document by the loader's rules", () => {
  it("a role document under another namespace is not read", () => {
    const { runtime, rejected } = reader();
    expect(runtime.ingestEvent(roles({ [CURATOR]: ["curator"] }, { namespace: "otherapp" }))).toBe(false);
    expect(runtime.ingestEvent(blocks([BLOCKED], { pubkey: CURATOR }))).toBe(true);
    expect(shown(runtime, BLOCKED)).toBe("allow");
    expect(rejected).toEqual(["other-namespace"]);
  });

  it("an older role document fed after a newer one leaves the newer in force", () => {
    const { runtime, rejected } = reader();
    const newer = roles({}, { createdAt: NOW + 60 });
    const older = roles({ [CURATOR]: ["curator"] });
    expect(runtime.ingestEvent(newer)).toBe(true);
    expect(runtime.ingestEvent(newer)).toBe(true);
    expect(runtime.ingestEvent(older)).toBe(false);
    runtime.ingestEvent(blocks([BLOCKED], { pubkey: CURATOR }));
    expect(shown(runtime, BLOCKED)).toBe("allow");
    expect(rejected).toEqual(["older"]);
  });

  it("a newer role document replaces an older one, as before", () => {
    const { runtime } = reader();
    runtime.ingestEvent(roles({}));
    expect(runtime.ingestEvent(roles({ [CURATOR]: ["curator"] }, { createdAt: NOW + 60 }))).toBe(true);
    runtime.ingestEvent(blocks([BLOCKED], { pubkey: CURATOR }));
    expect(shown(runtime, BLOCKED)).toBe("hide");
  });
});

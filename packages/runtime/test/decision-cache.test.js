// Request caches drop only what a change touches. A report, a mute list or an
// override names its targets, so a viewer's cached decisions about other items
// stay; anything else drops them all. Every cached answer must equal a fresh
// one.

import { describe, expect, it } from "vitest";

import { createPolicyDefinition } from "@bitgate/core";

import { RequestDecisions, SharedParts, requestKey } from "../src/decisionCache.js";
import { createMemoryTransport } from "../src/interfaces.js";
import { createBitGate } from "../src/runtime.js";

const ROOT = "a1".repeat(32);
const NOW = 1_750_000_000;
const key = (/** @type {number} */ n, /** @type {number} */ salt) => (salt * 1_000_003 + n).toString(16).padStart(64, "0");
const AUTHORS = Array.from({ length: 6 }, (_, i) => key(i, 5));
const PEOPLE = Array.from({ length: 8 }, (_, i) => key(i, 7));
const CURRENT = key(1, 9);
const ITEMS = Array.from({ length: 12 }, (_, i) => ({
  id: key(i, 11),
  pubkey: AUTHORS[i % AUTHORS.length],
  kind: 1,
  created_at: NOW,
  tags: [],
  content: "",
  sig: "00".repeat(64),
}));

const POLICY = createPolicyDefinition({
  id: "cache",
  version: "1",
  defaultProfile: "feed",
  profiles: {
    feed: {
      name: "feed",
      administrativeDeny: { visibility: "hide", interaction: "deny" },
      reports: { default: { downrank: 1, restrict: 2 } },
      mutes: { default: { downrank: 1, hide: 2 } },
    },
  },
});

function makeRuntime() {
  const runtime = createBitGate({
    holdWhileUnread: false,
    applicationId: "cache",
    namespace: "cache",
    root: ROOT,
    transport: createMemoryTransport(),
    policy: POLICY,
    now: () => NOW,
    logger: { info() {}, warn() {}, error() {} },
  });
  runtime.admin.setRoles({ root: ROOT, actors: { [ROOT]: ["super_admin"] } });
  runtime.admin.setContributions([]);
  runtime.setViewer({ pubkey: CURRENT, follows: PEOPLE.slice(0, 4) });
  return runtime;
}

/** What a decision says, without when it was made or the snapshot it names. */
const said = (/** @type {any} */ decision) => {
  const { snapshotFingerprint, evaluatedAt, ...rest } = decision;
  void snapshotFingerprint;
  void evaluatedAt;
  return rest;
};

describe("RequestDecisions", () => {
  // An address whose d tag holds the separators a joined key would use.
  const ODD = 'address:30023:ab:a,b|"user:x"';
  const fill = () => {
    const cache = new RequestDecisions(100);
    cache.set(requestKey("", "view", ["event:1", "user:x"]), 1);
    cache.set(requestKey("feed", "reply", ["event:2", "user:x"]), 2);
    cache.set(requestKey("", "view", ["event:3", "user:y"]), 3);
    cache.set(requestKey("", "view", ["user:xy"]), 4);
    cache.set(requestKey("a|b", "view,", ["event:5", ODD]), 5);
    return cache;
  };
  const left = (/** @type {RequestDecisions} */ cache) => [...cache.decisions.values()];

  it("drops the decisions that read a target, and only those, a few targets or many", () => {
    for (const extra of [[], ["a", "b", "c", "d"]]) {
      const cache = fill();
      cache.drop(new Set(["user:x", ...extra]));
      expect(left(cache)).toEqual([3, 4, 5]);
      const odd = fill();
      odd.drop(new Set([ODD, ...extra]));
      expect(left(odd)).toEqual([1, 2, 3, 4]);
    }
    const none = fill();
    none.drop(new Set());
    expect(left(none)).toEqual([1, 2, 3, 4, 5]);
  });

  it("evicts the oldest past its limit", () => {
    const cache = new RequestDecisions(2);
    cache.set(requestKey("", "view", ["user:x"]), 1);
    cache.set(requestKey("", "view", ["user:y"]), 2);
    cache.set(requestKey("", "view", ["user:z"]), 3);
    expect(left(cache)).toEqual([2, 3]);
  });
});

describe("request caches after a change", () => {
  it("a report about one author recomputes that author's items, for every viewer, and keeps the rest", () => {
    const runtime = makeRuntime();
    const viewers = [{ pubkey: key(2, 9), follows: PEOPLE }, { pubkey: key(3, 9), follows: PEOPLE.slice(4) }];
    const before = viewers.map((viewer) => ITEMS.map((item) => runtime.evaluate({ item, viewer })));
    const misses = runtime.diagnostics.cacheMisses;

    runtime.reports.ingest({ reporter: PEOPLE[0], category: "spam", createdAt: NOW }, `user:${AUTHORS[0]}`);
    const after = viewers.map((viewer) => ITEMS.map((item) => runtime.evaluate({ item, viewer })));

    const byAuthor0 = ITEMS.map((item, i) => (item.pubkey === AUTHORS[0] ? i : -1)).filter((i) => i >= 0);
    expect(runtime.diagnostics.cacheMisses - misses).toBe(byAuthor0.length * viewers.length);
    for (let v = 0; v < viewers.length; v += 1) {
      for (let i = 0; i < ITEMS.length; i += 1) {
        if (byAuthor0.includes(i)) expect(after[v][i]).not.toBe(before[v][i]);
        else expect(after[v][i]).toBe(before[v][i]);
      }
    }
    // The first viewer follows the reporter, the second doesn't.
    expect(after[0][byAuthor0[0]].ranking.effect).toBe("downrank");
    expect(after[1][byAuthor0[0]].ranking.effect).toBe("normal");
  });

  it("an override reaches a viewer object for the current viewer", () => {
    const runtime = makeRuntime();
    runtime.reports.ingest({ reporter: PEOPLE[0], category: "spam", createdAt: NOW }, `user:${AUTHORS[1]}`);
    runtime.reports.ingest({ reporter: PEOPLE[1], category: "spam", createdAt: NOW }, `user:${AUTHORS[1]}`);
    const viewer = { pubkey: CURRENT };
    const item = ITEMS[1];
    expect(runtime.evaluate({ item, viewer }).visibility.effect).toBe("restrict");
    runtime.overrides.set(`user:${AUTHORS[1]}`, { visibility: "allow" });
    expect(said(runtime.evaluate({ item, viewer }))).toEqual(said(runtime.evaluate({ item, viewer: { pubkey: CURRENT } })));
    expect(runtime.evaluate({ item, viewer }).reasons.map((reason) => reason.id)).toContain("viewer-override");
  });

  it("a change to the operator's lists recomputes everything", () => {
    const runtime = makeRuntime();
    const viewer = { pubkey: key(2, 9) };
    for (const item of ITEMS) runtime.evaluate({ item, viewer });
    const misses = runtime.diagnostics.cacheMisses;
    runtime.admin.upsertContribution({ actor: ROOT, kind: "user-deny", targets: [{ type: "user", pubkey: AUTHORS[2] }], createdAt: NOW });
    for (const item of ITEMS) runtime.evaluate({ item, viewer });
    expect(runtime.diagnostics.cacheMisses - misses).toBe(ITEMS.length);
  });

  it("a cache that missed changes about many targets catches up on all of them", () => {
    const runtime = makeRuntime();
    const viewer = { pubkey: key(2, 9), follows: PEOPLE };
    const before = ITEMS.map((item) => runtime.evaluate({ item, viewer }));
    for (const author of AUTHORS) runtime.reports.ingest({ reporter: PEOPLE[0], category: "spam", createdAt: NOW }, `user:${author}`);
    const after = ITEMS.map((item) => runtime.evaluate({ item, viewer }));
    for (let i = 0; i < ITEMS.length; i += 1) {
      expect(before[i].ranking.effect).toBe("normal");
      expect(after[i].ranking.effect).toBe("downrank");
      expect(said(after[i])).toEqual(said(runtime.evaluate({ item: ITEMS[i], viewer: { ...viewer } })));
    }
  });

  it("a cache further behind than the kept changes is rebuilt, and still right", () => {
    const runtime = makeRuntime();
    const viewer = { pubkey: key(2, 9), follows: PEOPLE };
    for (const item of ITEMS) runtime.evaluate({ item, viewer });
    // The change that matters comes first, so it's the one no longer kept.
    runtime.reports.ingest({ reporter: PEOPLE[0], category: "spam", createdAt: NOW }, `user:${AUTHORS[3]}`);
    for (let n = 0; n < 1_100; n += 1) {
      runtime.reports.ingest({ reporter: PEOPLE[n % PEOPLE.length], category: `c${n}`, createdAt: NOW }, `event:${key(1_000 + n, 11)}`);
    }
    expect(runtime.evaluate({ item: ITEMS[3], viewer }).ranking.effect).toBe("downrank");
    for (const item of ITEMS) expect(said(runtime.evaluate({ item, viewer }))).toEqual(said(runtime.evaluate({ item, viewer: { ...viewer } })));
  });

  it("over a long run of changes, every cached answer equals a fresh one", () => {
    const runtime = makeRuntime();
    let seed = 7;
    const random = (/** @type {number} */ n) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    const viewers = [
      { pubkey: CURRENT },
      { pubkey: key(2, 9), follows: PEOPLE.slice(0, 5), mutes: { pubkeys: [AUTHORS[4]] } },
      { pubkey: key(3, 9), follows: PEOPLE.slice(3) },
    ];
    const target = () => (random(2) ? `user:${AUTHORS[random(AUTHORS.length)]}` : `event:${ITEMS[random(ITEMS.length)].id}`);
    const changes = [
      () => runtime.reports.ingest({ reporter: PEOPLE[random(PEOPLE.length)], category: ["spam", "nsfw"][random(2)], createdAt: NOW }, target()),
      () => runtime.mutes.replaceList({ owner: PEOPLE[random(PEOPLE.length)], updatedAt: NOW + random(1_000), entries: [{ pubkey: AUTHORS[random(AUTHORS.length)] }], hasEncryptedEntries: false }),
      () => runtime.overrides.set(target(), { visibility: "allow" }),
      () => runtime.overrides.remove(target()),
    ];
    // Rare, as it drops everything and would hide the named-target path.
    const listChange = () =>
      runtime.admin.upsertContribution({ actor: ROOT, kind: random(2) ? "user-deny" : "user-allow", targets: [{ type: "user", pubkey: AUTHORS[random(AUTHORS.length)] }], createdAt: NOW + random(1_000) });
    for (let step = 0; step < 300; step += 1) {
      // Up to eight changes between reads, so a cache catches up on many targets at once.
      for (let n = random(8); n >= 0; n -= 1) changes[random(changes.length)]();
      if (random(25) === 0) listChange();
      for (let n = 0; n < 6; n += 1) {
        const item = ITEMS[random(ITEMS.length)];
        const viewer = random(4) === 3 ? undefined : viewers[random(viewers.length)];
        const got = runtime.evaluate(viewer ? { item, viewer } : { item });
        const fresh = runtime.evaluate({ item, viewer: viewer ? { ...viewer } : { pubkey: CURRENT } });
        expect(said(got), `step ${step}`).toEqual(said(fresh));
      }
    }
  });
});

describe("SharedParts", () => {
  const decision = (/** @type {Record<string, any>} */ extra = {}) => ({
    key: "user:x",
    ranking: { effect: "normal", weight: 0 },
    visibility: { effect: "allow", overridable: true },
    interaction: { effect: "allow" },
    reasons: [],
    evidence: { trustedReporterPubkeys: [], trustedReportsByCategory: Object.create(null), thresholds: {} },
    ...extra,
  });

  it("decisions that say the same thing share one frozen copy of each part", () => {
    const parts = new SharedParts();
    const a = parts.freeze(decision());
    const b = parts.freeze(decision({ key: "user:y" }));
    expect(a).not.toBe(b);
    for (const field of ["ranking", "visibility", "interaction", "reasons", "evidence"]) {
      expect(b[field]).toBe(a[field]);
      expect(Object.isFrozen(a[field])).toBe(true);
    }
    expect(Object.isFrozen(a)).toBe(true);
    expect(Object.isFrozen(a.evidence.trustedReporterPubkeys)).toBe(true);
    expect(b.key).toBe("user:y");
  });

  it("parts that differ, or differ only in their maps' prototype, stay apart", () => {
    const parts = new SharedParts();
    const a = parts.freeze(decision());
    const b = parts.freeze(decision({ ranking: { effect: "downrank", weight: 1 } }));
    expect(b.ranking).not.toBe(a.ranking);
    expect(b.ranking).toEqual({ effect: "downrank", weight: 1 });
    const plain = parts.freeze(decision({ evidence: { trustedReporterPubkeys: [], trustedReportsByCategory: {}, thresholds: {} } }));
    expect(plain.evidence).not.toBe(a.evidence);
    expect(Object.getPrototypeOf(plain.evidence.trustedReportsByCategory)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(a.evidence.trustedReportsByCategory)).toBe(null);
  });

  it("keeps no part longer than its length limit, and still freezes it", () => {
    const parts = new SharedParts(100, 40);
    const long = () => decision({ evidence: { trustedReporterPubkeys: ["ab".repeat(32)] } });
    const a = parts.freeze(long());
    const b = parts.freeze(long());
    expect(b.evidence).not.toBe(a.evidence);
    expect(b.ranking).toBe(a.ranking);
    expect(Object.isFrozen(b.evidence)).toBe(true);
  });

  it("keeps no more parts than its count limit", () => {
    const parts = new SharedParts(2);
    const a = parts.freeze(decision());
    const b = parts.freeze(decision());
    expect(parts.parts.size).toBe(2);
    expect(b.ranking).toBe(a.ranking);
    expect(b.visibility).toBe(a.visibility);
    expect(b.interaction).not.toBe(a.interaction);
    expect(Object.isFrozen(b.interaction)).toBe(true);
  });

  it("in the runtime, a room's decisions share their common parts and keep their own evidence", () => {
    const runtime = makeRuntime();
    runtime.reports.ingest({ reporter: PEOPLE[0], category: "spam", createdAt: NOW }, `user:${AUTHORS[0]}`);
    const viewer = { pubkey: key(2, 9), follows: PEOPLE };
    const [reported, quiet, alsoQuiet] = [ITEMS[0], ITEMS[1], ITEMS[2]].map((item) => runtime.evaluate({ item, viewer }));
    expect(alsoQuiet.visibility).toBe(quiet.visibility);
    expect(alsoQuiet.evidence).toBe(quiet.evidence);
    expect(reported.evidence).not.toBe(quiet.evidence);
    expect(reported.evidence?.trustedReportTotal).toBe(1);
    expect(reported.ranking.effect).toBe("downrank");
    expect(() => {
      "use strict";
      /** @type {any} */ (quiet.visibility).effect = "hide";
    }).toThrow(TypeError);
    expect(alsoQuiet.visibility.effect).toBe("allow");
  });
});

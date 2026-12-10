#!/usr/bin/env node
// What evaluate() costs a big room, measured four ways. Throwaway keys only;
// nothing leaves this process.
//
//   1. rooms:   I items judged for V viewers, each its own BitViewer object
//               (following F people, muting some), first pass and again.
//   2. lists:   the same with an operator block list of L entries: loading it,
//               and what a decision costs with it.
//   3. memory:  a long session where viewers come and go (new objects every
//               round); the heap after each round, collected, should level off.
//   4. updates: after one report about one item, and after one list change,
//               the first decision (which pays for the new snapshot), then
//               re-judging the whole room: how many decisions are recomputed,
//               against how many actually changed, and how long it takes.
//
// Work is counted (decisions computed) as well as timed: a busy machine's
// clock is noisy, the counts are not.
//
//   node --expose-gc scripts/scale-cost.mjs [--items 1000] [--viewers 200] [--follows 200] [--list 20000] [--rounds 30] [--only rooms,lists,memory,updates]
//
// --expose-gc lets the memory figures collect garbage first; without it they
// are rougher.

import { parseArgs } from "node:util";
import { performance } from "node:perf_hooks";

import { createPolicyDefinition } from "@bitgate/core";
import { createBitGate, createMemoryTransport } from "@bitgate/runtime";

const { values } = parseArgs({
  options: {
    items: { type: "string", default: "1000" },
    viewers: { type: "string", default: "200" },
    follows: { type: "string", default: "200" },
    list: { type: "string", default: "20000" },
    rounds: { type: "string", default: "30" },
    only: { type: "string" },
  },
});
const ITEMS = Number(values.items);
const VIEWERS = Number(values.viewers);
const FOLLOWS = Number(values.follows);
const LIST = Number(values.list);
const ROUNDS = Number(values.rounds);
const NOW = 1_750_000_000;
const ROOT = "a1".repeat(32);
const gc = /** @type {any} */ (globalThis).gc;
if (!gc) console.warn("(run with node --expose-gc for the memory figures)");

const hex = (/** @type {number} */ n, /** @type {number} */ salt) => (salt * 1_000_003 + n).toString(16).padStart(64, "0");
const POLICY = createPolicyDefinition({
  id: "scale",
  version: "1",
  defaultProfile: "feed",
  profiles: {
    feed: {
      name: "feed",
      administrativeDeny: { visibility: "hide", interaction: "deny" },
      reports: { default: { downrank: 1, restrict: 3 } },
      mutes: {},
    },
  },
});

// Authors: one per item. Every 50th author is on the operator's list.
const authors = Array.from({ length: ITEMS }, (_, i) => hex(i, 5));
const items = authors.map((pubkey, i) => ({ id: hex(i, 11), pubkey, kind: 1, created_at: NOW, tags: [], content: "", sig: "00".repeat(64) }));
const people = Array.from({ length: 2000 }, (_, i) => hex(i, 7));
const makeViewer = (/** @type {number} */ v, /** @type {number} */ round = 0) => ({
  pubkey: hex(v + round * 100_000, 9),
  follows: Array.from({ length: FOLLOWS }, (_, i) => people[(v * 37 + i) % people.length]),
  mutes: { pubkeys: [authors[(v * 13) % ITEMS], authors[(v * 29) % ITEMS]] },
});

/** @param {number} listSize */
function makeRuntime(listSize) {
  const runtime = createBitGate({
    applicationId: "scale",
    namespace: "scale",
    root: ROOT,
    transport: createMemoryTransport(),
    policy: POLICY,
    now: () => NOW,
    logger: { info() {}, warn() {}, error() {} },
    loadRetryDelays: [],
  });
  runtime.admin.setRoles({ root: ROOT, actors: { [ROOT]: ["super_admin"] } });
  const blocked = [];
  for (let i = 0; i < ITEMS; i += 50) blocked.push({ type: "user", pubkey: authors[i] });
  for (let i = 0; blocked.length < listSize; i += 1) blocked.push({ type: "user", pubkey: hex(i, 13) });
  const t = performance.now();
  const targets = blocked.slice(0, Math.max(listSize, 0));
  runtime.admin.setContributions([{ actor: ROOT, kind: "user-deny", targets, createdAt: NOW - 100 }]);
  const loadMs = performance.now() - t;
  // Reports from followed people about every 7th item.
  for (let i = 0; i < ITEMS; i += 7) {
    for (let r = 0; r < 3; r += 1) runtime.reports.ingest({ reporter: people[(i + r * 11) % people.length], category: "spam", createdAt: NOW }, `user:${authors[i]}`);
  }
  return { runtime, loadMs, targets };
}

/** @param {any} runtime @param {any[]} viewers */
function judgeRoom(runtime, viewers) {
  const before = runtime.diagnostics.cacheMisses;
  const t = performance.now();
  /** @type {string[]} */
  const effects = [];
  for (const viewer of viewers) {
    for (const item of items) effects.push(runtime.evaluate({ item, viewer }).visibility.effect);
  }
  return { ms: performance.now() - t, computed: runtime.diagnostics.cacheMisses - before, effects };
}

const mb = (/** @type {number} */ bytes) => `${(bytes / 1048576).toFixed(1)} MB`;
const heap = () => {
  gc?.();
  gc?.();
  return process.memoryUsage().heapUsed;
};
const fmt = (/** @type {number} */ ms) => `${ms.toFixed(0).padStart(6)} ms`;
const perDecision = (/** @type {number} */ ms, /** @type {number} */ n) => `${((ms * 1000) / Math.max(n, 1)).toFixed(1)} µs each`;
const run = (/** @type {string} */ name) => !values.only || values.only.split(",").includes(name);

console.log(`BitGate scale: ${ITEMS} items × ${VIEWERS} viewers (each following ${FOLLOWS}), Node ${process.version}`);

if (run("rooms") || run("lists")) {
  for (const size of [...(run("rooms") ? [0] : []), ...(run("lists") ? [LIST] : [])]) {
    const { runtime, loadMs } = makeRuntime(size);
    const viewers = Array.from({ length: VIEWERS }, (_, v) => makeViewer(v));
    const h0 = heap();
    const first = judgeRoom(runtime, viewers);
    const h1 = heap();
    const again = judgeRoom(runtime, viewers);
    const n = ITEMS * VIEWERS;
    console.log(`\n${size ? `lists: an operator block list of ${size} entries (loaded in ${loadMs.toFixed(0)} ms)` : "rooms: no operator list"}`);
    console.log(`  first pass ${fmt(first.ms)}  ${perDecision(first.ms, n)}  computed ${first.computed}`);
    console.log(`  again      ${fmt(again.ms)}  ${perDecision(again.ms, n)}  computed ${again.computed}`);
    console.log(`  cached decisions held: ${mb(h1 - h0)} for ${n} decisions (${((h1 - h0) / n).toFixed(0)} bytes each)`);
  }
}

if (run("memory")) {
  const { runtime } = makeRuntime(LIST);
  const roomItems = items.slice(0, 50);
  console.log(`\nmemory: ${ROUNDS} rounds, ${VIEWERS} new viewer objects × ${roomItems.length} items each round, the old ones let go`);
  const start = heap();
  const marks = [];
  for (let round = 1; round <= ROUNDS; round += 1) {
    let viewers = Array.from({ length: VIEWERS }, (_, v) => makeViewer(v, round));
    for (const viewer of viewers) for (const item of roomItems) runtime.evaluate({ item, viewer });
    viewers = [];
    if (round === 1 || round % Math.max(1, Math.floor(ROUNDS / 5)) === 0 || round === ROUNDS) marks.push(`${round}: ${mb(heap() - start)}`);
  }
  console.log(`  heap above the start, after collection: ${marks.join(", ")}`);
}

if (run("updates")) {
  const { runtime, targets } = makeRuntime(LIST);
  const viewers = Array.from({ length: VIEWERS }, (_, v) => makeViewer(v));
  judgeRoom(runtime, viewers); // fill the caches
  const n = ITEMS * VIEWERS;
  console.log(`\nupdates: re-judging the room (${n} decisions) after one change, with a ${LIST}-entry list`);
  /** @param {string} label @param {() => void} change */
  const after = (label, change) => {
    const prior = judgeRoom(runtime, viewers).effects;
    let t = performance.now();
    change();
    const changeMs = performance.now() - t;
    // The first decision after a change pays for what the change made stale
    // across the board (the snapshot, its fingerprint); time it alone.
    t = performance.now();
    runtime.evaluate({ item: items[items.length - 1], viewer: { pubkey: viewers[0].pubkey } });
    const firstMs = performance.now() - t;
    const result = judgeRoom(runtime, viewers);
    const changed = result.effects.filter((effect, i) => effect !== prior[i]).length;
    console.log(
      `  ${label.padEnd(40)} change ${changeMs.toFixed(1).padStart(6)} ms  first decision ${firstMs.toFixed(1).padStart(6)} ms  re-judge ${fmt(result.ms)}  computed ${String(result.computed).padStart(7)}  changed ${changed}`,
    );
  };
  after("one report about one item", () => runtime.reports.ingest({ reporter: people[999], category: "spam", createdAt: NOW + 1 }, `user:${authors[3]}`));
  // A list is replaced whole by its newer copy, so the new copy is the old
  // entries plus one.
  after("one more entry on the operator's list", () =>
    runtime.admin.upsertContribution({ actor: ROOT, kind: "user-deny", targets: [...targets, { type: "user", pubkey: authors[5] }], createdAt: NOW - 50 }));
  after("nothing (a re-render)", () => {});
}

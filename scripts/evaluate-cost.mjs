#!/usr/bin/env node
// What evaluate({ item, viewer }) costs a feed.
//
// One page of N items (notes by N authors, some reported by people the viewer
// follows), judged once and then again (a re-render), three ways:
//   - no viewer: the runtime's current viewer, through its decision cache;
//   - one viewer object reused for the page: cached per object;
//   - a new viewer object per item: no reuse, the worst case.
// Throwaway keys only; nothing leaves this process.
//
//   node scripts/evaluate-cost.mjs [--items 500] [--runs 7]

import { parseArgs } from "node:util";
import { performance } from "node:perf_hooks";

import { createPolicyDefinition } from "@bitgate/core";
import { createBitGate, createMemoryTransport } from "@bitgate/runtime";

const { values } = parseArgs({
  options: { items: { type: "string", default: "500" }, runs: { type: "string", default: "7" } },
});
const ITEMS = Number(values.items);
const RUNS = Number(values.runs);
const NOW = 1_750_000_000;
const hex = (/** @type {number} */ n, /** @type {number} */ salt) => (salt * 1_000_003 + n).toString(16).padStart(64, "0");

const POLICY = createPolicyDefinition({
  id: "cost",
  version: "1.0.0",
  defaultProfile: "feed",
  profiles: { feed: { name: "feed", reports: { default: { downrank: 1, restrict: 2 } }, mutes: {} } },
});
const FOLLOWS = Array.from({ length: 200 }, (_, i) => hex(i, 7));
const VIEWER = hex(1, 9);

function makeRuntime() {
  const runtime = createBitGate({
    applicationId: "cost",
    namespace: "cost",
    root: hex(1, 3),
    transport: createMemoryTransport(),
    policy: POLICY,
    now: () => NOW,
  });
  // The operator's lists as read (here, handed in empty), as on a page after
  // its first load; a held page would measure the hold instead.
  runtime.admin.setContributions([]);
  runtime.setViewer({ pubkey: VIEWER, follows: FOLLOWS });
  for (let i = 0; i < ITEMS; i += 3) {
    runtime.reports.ingest({ reporter: FOLLOWS[i % FOLLOWS.length], category: "spam", createdAt: NOW }, `user:${hex(i, 5)}`);
  }
  return runtime;
}

const page = Array.from({ length: ITEMS }, (_, i) => ({
  id: hex(i, 11),
  pubkey: hex(i, 5),
  kind: 1,
  created_at: NOW,
  tags: [],
  content: "",
  sig: "00".repeat(64),
}));

const cases = {
  "no viewer (the runtime's own)": (/** @type {any} */ runtime) => () => {
    for (const item of page) runtime.evaluate({ item });
  },
  "one viewer object for the page": (/** @type {any} */ runtime) => {
    const viewer = { pubkey: VIEWER, follows: FOLLOWS };
    return () => {
      for (const item of page) runtime.evaluate({ item, viewer });
    };
  },
  "a new viewer object per item": (/** @type {any} */ runtime) => () => {
    for (const item of page) runtime.evaluate({ item, viewer: { pubkey: VIEWER, follows: FOLLOWS } });
  },
};

const median = (/** @type {number[]} */ samples) => [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)];
console.log(`${ITEMS} notes, a viewer following ${FOLLOWS.length}, ${RUNS} runs each (median ms)`);
for (const [name, setup] of Object.entries(cases)) {
  const first = [];
  const again = [];
  for (let run = 0; run < RUNS; run += 1) {
    const pass = setup(makeRuntime());
    let t = performance.now();
    pass();
    first.push(performance.now() - t);
    t = performance.now();
    pass();
    again.push(performance.now() - t);
  }
  console.log(`  ${name.padEnd(32)} first ${median(first).toFixed(1).padStart(7)}   again ${median(again).toFixed(1).padStart(7)}`);
}

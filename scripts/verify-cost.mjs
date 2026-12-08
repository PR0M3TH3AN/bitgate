#!/usr/bin/env node
// What signature checks cost a read of the operator's lists.
//
// Four stand-in relays each serve the same N signed lists. The runtime reads
// them once, then again (a re-read, as a page does on reconnect or refresh),
// over BitGate's own relay transport and over a transport that hands every
// relay's copy through (as a caller's own transport may). Every key is a
// throwaway; nothing leaves this process.
//
//   node scripts/verify-cost.mjs [--events 300] [--relays 4] [--runs 5]
//
// Prints the median and the spread of each case, in milliseconds, and the
// number of schnorr checks each read cost.

import { parseArgs } from "node:util";
import { performance } from "node:perf_hooks";

import { schnorr } from "@noble/curves/secp256k1";

import * as bitgateVerify from "@bitgate/verify";

const { computeEventId, createVerifier } = bitgateVerify;
import { createBitGate, createMemoryTransport, createRelayTransport } from "@bitgate/runtime";
import { createPolicyDefinition } from "@bitgate/core";

const { values } = parseArgs({
  options: {
    events: { type: "string", default: "300" },
    relays: { type: "string", default: "4" },
    runs: { type: "string", default: "5" },
  },
});
const EVENTS = Number(values.events);
const RELAYS = Number(values.relays);
const RUNS = Number(values.runs);

const NOW = 1_763_700_000;
const ROOT_SK = "0".repeat(63) + "1";
const ROOT = Buffer.from(schnorr.getPublicKey(ROOT_SK)).toString("hex");
const POLICY = createPolicyDefinition({
  id: "trial",
  version: "1.0.0",
  defaultProfile: "feed",
  profiles: { feed: { name: "feed", administrativeDeny: { visibility: "hide", interaction: "deny" }, reports: {}, mutes: {} } },
});

/** N signed copies of the root's blocked-people list, one per second. */
function signedLists(count) {
  const events = [];
  for (let i = 0; i < count; i += 1) {
    const template = {
      pubkey: ROOT,
      kind: 30078,
      created_at: NOW - count + i,
      content: "",
      tags: [
        ["d", "trial:governance:user-deny:v1"],
        ["v", "1"],
        ["client", "bitgate"],
        ["scope", "user-deny"],
        ["p", i.toString(16).padStart(64, "0")],
      ],
    };
    const id = computeEventId(template);
    events.push({ id, ...template, sig: Buffer.from(schnorr.sign(id, ROOT_SK, new Uint8Array(32))).toString("hex") });
  }
  return events;
}

/** A relay that answers every REQ with its stored events, then EOSE. */
function standInRelays(stored) {
  return class StandInRelay {
    constructor(url) {
      this.url = url;
      this.onopen = null;
      this.onmessage = null;
      queueMicrotask(() => this.onopen?.());
    }
    send(payload) {
      const [verb, id] = JSON.parse(payload);
      if (verb !== "REQ") return;
      setTimeout(() => {
        for (const event of stored) {
          this.onmessage?.({ data: JSON.stringify(["EVENT", id, event]) });
        }
        this.onmessage?.({ data: JSON.stringify(["EOSE", id]) });
      }, 0);
    }
    close() {}
  };
}

/** Counts the schnorr checks a read costs, without changing any answer. */
let checks = 0;
const realVerify = schnorr.verify;
schnorr.verify = (...args) => {
  checks += 1;
  return realVerify(...args);
};

function runtimeOver(transport) {
  return createBitGate({
    applicationId: "verify-cost",
    namespace: "trial",
    root: ROOT,
    transport,
    policy: POLICY,
    now: () => NOW,
    verifySignature: createVerifier({ now: () => NOW }),
  });
}

async function timedRead(runtime) {
  checks = 0;
  const start = performance.now();
  await runtime.loadAdministrativeState({ hydrateFirst: false, persistAfter: false });
  return { ms: performance.now() - start, checks };
}

const summary = (samples) => {
  const sorted = [...samples].sort((a, b) => a - b);
  return `${sorted[Math.floor(sorted.length / 2)].toFixed(0)} ms (${sorted[0].toFixed(0)}–${sorted.at(-1).toFixed(0)})`;
};

const stored = signedLists(EVENTS);
const urls = Array.from({ length: RELAYS }, (_, i) => `wss://stand-in-${i}.invalid`);
const cases = {
  "relay transport": () => createRelayTransport(urls, { WebSocketImpl: /** @type {any} */ (standInRelays(stored)) }),
  "every relay's copy handed through": () =>
    createMemoryTransport(Array.from({ length: RELAYS }, () => stored.map((event) => structuredClone(event))).flat()),
};

console.log(`${EVENTS} lists from ${RELAYS} stand-in relays, ${RUNS} runs each`);
for (const [name, makeTransport] of Object.entries(cases)) {
  const first = [];
  const again = [];
  let firstChecks = 0;
  let againChecks = 0;
  for (let run = 0; run < RUNS; run += 1) {
    // A fresh process stands in for a fresh page: forget what was checked.
    /** @type {any} */ (bitgateVerify).forgetVerifiedSignatures?.();
    const transport = makeTransport();
    const runtime = runtimeOver(transport);
    const a = await timedRead(runtime);
    const b = await timedRead(runtime);
    first.push(a.ms);
    again.push(b.ms);
    firstChecks = a.checks;
    againChecks = b.checks;
    transport.close?.();
  }
  console.log(`${name}:`);
  console.log(`  first read  ${summary(first)}, ${firstChecks} checks`);
  console.log(`  re-read     ${summary(again)}, ${againChecks} checks`);
}

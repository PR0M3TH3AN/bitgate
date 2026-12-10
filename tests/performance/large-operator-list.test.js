// Application-wide lists have no entry cap (decided 2026-12-10). Refusing a
// long block list would unblock everyone on it, and only the deployment's
// root and the roles it grants can sign one. This pins that a very long list
// is read in full and every entry on it decides. Structural, not timed: see
// large-feed.test.js on why there is no wall-clock assertion.

import { describe, expect, it } from "vitest";

import { createPolicyDefinition } from "@bitgate/core";
import { encodeContribution } from "@bitgate/nostr";
import { createBitGate, createMemoryTransport } from "@bitgate/runtime";

const TIMEOUT_MS = 120_000;
const ENTRIES = 20_000;
const ROOT = "a1".repeat(32);
const NOW = 1_750_000_000;
const GOOD_SIG = "00".repeat(64);
const person = (/** @type {number} */ i) => `b${i.toString(16).padStart(63, "0")}`;

describe("a very long operator block list", () => {
  it(`is read in full: all ${ENTRIES.toLocaleString("en")} entries decide`, { timeout: TIMEOUT_MS }, async () => {
    const template = encodeContribution(
      { actor: ROOT, kind: "user-deny", targets: Array.from({ length: ENTRIES }, (_, i) => ({ type: "user", pubkey: person(i) })) },
      "app",
    );
    const event = { ...template, id: "1".repeat(64), pubkey: ROOT, created_at: NOW - 60, sig: GOOD_SIG };
    const runtime = createBitGate({
      applicationId: "app",
      namespace: "app",
      root: ROOT,
      transport: createMemoryTransport([event]),
      policy: createPolicyDefinition({
        id: "app",
        version: "1",
        profiles: { feed: { name: "feed", administrativeDeny: { visibility: "hide" }, reports: {}, mutes: {} } },
      }),
      now: () => NOW,
      verifySignature: (candidate) => candidate.sig === GOOD_SIG,
      logger: { info() {}, error() {} },
      loadRetryDelays: [],
    });
    await runtime.loadAdministrativeState({ hydrateFirst: false, persistAfter: false });

    expect(runtime.listsState).toBe("read");
    let hidden = 0;
    for (let i = 0; i < ENTRIES; i += 1) {
      if (runtime.evaluate({ item: person(i) }).visibility.effect === "hide") hidden += 1;
    }
    expect(hidden).toBe(ENTRIES);
    expect(runtime.evaluate({ item: "c".repeat(64) }).visibility.effect).toBe("allow");
    runtime.destroy();
  });
});

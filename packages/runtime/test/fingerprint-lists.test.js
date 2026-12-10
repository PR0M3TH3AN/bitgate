// The runtime keeps the hash of the operator's lists between changes that
// don't touch them; the fingerprint must still be exactly core's.

import { describe, expect, it } from "vitest";

import { createPolicyDefinition, snapshotFingerprint } from "@bitgate/core";

import { createMemoryTransport } from "../src/interfaces.js";
import { createBitGate } from "../src/runtime.js";

const ROOT = "a1".repeat(32);
const NOW = 1_750_000_000;
const key = (/** @type {number} */ n, /** @type {number} */ salt) => (salt * 1_000_003 + n).toString(16).padStart(64, "0");

/** @param {any} runtime */
const expected = (runtime) => {
  const snapshot = runtime.snapshot();
  const policy = runtime.policies.policy;
  return snapshotFingerprint({
    authority: snapshot.authority,
    admin: snapshot.admin,
    reports: snapshot.reports,
    trustedMutes: snapshot.trustedMutes,
    policy: { id: policy.id, version: policy.version, layers: runtime.policies.layersKey },
  });
};

describe("snapshot fingerprints with the lists' hash kept", () => {
  it("equal core's snapshotFingerprint through reports, mutes, list and role changes", () => {
    const runtime = createBitGate({
      applicationId: "fp",
      namespace: "fp",
      root: ROOT,
      transport: createMemoryTransport(),
      policy: createPolicyDefinition({ id: "fp", version: "1", profiles: { feed: { name: "feed", reports: {}, mutes: {} } } }),
      now: () => NOW,
      logger: { info() {}, warn() {}, error() {} },
    });
    const seen = new Set();
    const check = () => {
      const value = runtime.snapshotFingerprint();
      expect(value).toBe(expected(runtime));
      seen.add(value);
    };
    check();
    runtime.admin.setRoles({ root: ROOT, actors: { [ROOT]: ["super_admin"] } });
    check();
    runtime.admin.setContributions([{ actor: ROOT, kind: "user-deny", targets: Array.from({ length: 50 }, (_, i) => ({ type: "user", pubkey: key(i, 3) })), createdAt: NOW }]);
    check();
    for (let i = 0; i < 5; i += 1) {
      runtime.reports.ingest({ reporter: key(i, 7), category: "spam", createdAt: NOW }, `user:${key(i, 5)}`);
      check();
    }
    runtime.mutes.replaceList({ owner: key(1, 7), updatedAt: NOW, entries: [{ pubkey: key(2, 5) }], hasEncryptedEntries: false });
    check();
    runtime.admin.upsertContribution({ actor: ROOT, kind: "user-deny", targets: [{ type: "user", pubkey: key(99, 3) }], createdAt: NOW + 1 });
    check();
    runtime.reports.ingest({ reporter: key(9, 7), category: "spam", createdAt: NOW }, `user:${key(9, 5)}`);
    check();
    expect(seen.size).toBe(11);
  });
});

// The runtime's snapshot fingerprint takes the operator's lists and roles as
// the fingerprints their store keeps, so neither a report nor a list change
// re-hashes a long list. It must still change with every change a decision
// can see, and hold still otherwise.

import { describe, expect, it } from "vitest";

import { createPolicyDefinition } from "@bitgate/core";

import { createMemoryTransport } from "../src/interfaces.js";
import { createBitGate } from "../src/runtime.js";
import { GovernanceAdminStore } from "../src/stores.js";

const ROOT = "a1".repeat(32);
const MODERATOR = "b2".repeat(32);
const NOW = 1_750_000_000;
const key = (/** @type {number} */ n, /** @type {number} */ salt) => (salt * 1_000_003 + n).toString(16).padStart(64, "0");

const makeRuntime = () =>
  createBitGate({
    holdWhileUnread: false,
    applicationId: "fp",
    namespace: "fp",
    root: ROOT,
    transport: createMemoryTransport(),
    policy: createPolicyDefinition({
      id: "fp",
      version: "1",
      profiles: { feed: { name: "feed", administrativeDeny: { visibility: "hide" }, exposeEvidence: true, reports: {}, mutes: {} } },
    }),
    now: () => NOW,
    logger: { info() {}, warn() {}, error() {} },
  });

describe("snapshot fingerprints from the stores' fingerprints", () => {
  it("change with every role, list, report and mute change, and hold still otherwise", () => {
    const runtime = makeRuntime();
    const seen = new Set();
    const step = () => {
      const value = runtime.snapshotFingerprint();
      expect(value).toMatch(/^[0-9a-f]{16}$/);
      expect(runtime.snapshotFingerprint()).toBe(value);
      expect(seen.has(value)).toBe(false);
      seen.add(value);
    };
    step();
    runtime.admin.setRoles({ root: ROOT, actors: { [ROOT]: ["super_admin"], [MODERATOR]: ["moderator"] } });
    step();
    runtime.admin.setContributions([{ actor: ROOT, kind: "user-deny", targets: Array.from({ length: 50 }, (_, i) => ({ type: "user", pubkey: key(i, 3) })), createdAt: NOW }]);
    step();
    for (let i = 0; i < 5; i += 1) {
      runtime.reports.ingest({ reporter: key(i, 7), category: "spam", createdAt: NOW }, `user:${key(i, 5)}`);
      step();
    }
    runtime.mutes.replaceList({ owner: key(1, 7), updatedAt: NOW, entries: [{ pubkey: key(2, 5) }], hasEncryptedEntries: false });
    step();
    runtime.admin.upsertContribution({ actor: ROOT, kind: "user-deny", targets: [{ type: "user", pubkey: key(99, 3) }], createdAt: NOW + 1 });
    step();
    // The same list again: nothing a decision sees changes.
    const before = runtime.snapshotFingerprint();
    runtime.admin.upsertContribution({ actor: ROOT, kind: "user-deny", targets: [{ type: "user", pubkey: key(99, 3) }], createdAt: NOW + 1 });
    expect(runtime.snapshotFingerprint()).toBe(before);
  });

  it("a second admin denying, then allowing, the same account is a change: blockedBy and allowedBy are not left stale", () => {
    const runtime = makeRuntime();
    const blocked = key(1, 5);
    // A second super admin, so its allow counts too (a moderator can't allow).
    runtime.admin.setRoles({ root: ROOT, actors: { [ROOT]: ["super_admin"], [MODERATOR]: ["super_admin"] } });
    // An allow and a block both reach the account, so evidence names whose lists block it.
    runtime.admin.setContributions([
      { actor: ROOT, kind: "user-deny", targets: [{ type: "user", pubkey: blocked }], createdAt: NOW },
      { actor: ROOT, kind: "user-allow", targets: [{ type: "user", pubkey: blocked }], createdAt: NOW },
    ]);
    const first = runtime.evaluate({ item: blocked });
    expect(first.evidence?.blockedBy).toEqual([ROOT]);
    let changes = 0;
    runtime.admin.on("change", () => (changes += 1));

    runtime.admin.upsertContribution({ actor: MODERATOR, kind: "user-deny", targets: [{ type: "user", pubkey: blocked }], createdAt: NOW });
    const second = runtime.evaluate({ item: blocked });
    expect(changes).toBe(1);
    expect(second.snapshotFingerprint).not.toBe(first.snapshotFingerprint);
    expect([...(second.evidence?.blockedBy ?? [])].sort()).toEqual([ROOT, MODERATOR].sort());
    expect(second.visibility.effect).toBe("hide");

    // And the allow side.
    runtime.admin.upsertContribution({ actor: MODERATOR, kind: "user-allow", targets: [{ type: "user", pubkey: blocked }], createdAt: NOW });
    const third = runtime.evaluate({ item: blocked });
    expect(changes).toBe(2);
    expect([...(third.evidence?.allowedBy ?? [])].sort()).toEqual([ROOT, MODERATOR].sort());
  });

  it("the admin store's fingerprint tells apart who denied, and keys that would run together", () => {
    const store = (/** @type {any[]} */ contributions) => {
      const admin = new GovernanceAdminStore();
      admin.setRoles({ root: ROOT, actors: { [ROOT]: ["super_admin"], [MODERATOR]: ["super_admin"] } });
      admin.setContributions(contributions);
      return admin.fingerprint;
    };
    const deny = (/** @type {string} */ actor, /** @type {string[]} */ pubkeys) => ({ actor, kind: "user-deny", targets: pubkeys.map((pubkey) => ({ type: "user", pubkey })), createdAt: NOW });
    const [a, b] = [key(1, 5), key(2, 5)];
    expect(store([deny(ROOT, [a])])).not.toBe(store([deny(MODERATOR, [a])]));
    expect(store([deny(ROOT, [a]), deny(MODERATOR, [b])])).not.toBe(store([deny(MODERATOR, [a]), deny(ROOT, [b])]));
    expect(store([deny(ROOT, [a]), deny(MODERATOR, [a])])).not.toBe(store([deny(MODERATOR, [a]), deny(ROOT, [a])]));
    expect(store([deny(ROOT, [a])])).toBe(store([deny(ROOT, [a])]));
  });
});

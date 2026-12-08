// A copy that kept the genuine id must not push the genuine copy out.
//
// The relay transport used to set repeats aside by id, before any signature
// check. A hostile relay that answered first with a tampered copy under the
// genuine id (its entries removed) had the genuine list from every honest
// relay thrown away: the check then refused the tampered copy, and nothing was
// left. The operator's blocked person was no longer blocked. Found 2026-12-08
// while making re-reads cheaper.
//
// Repeats are now set aside only when all seven fields match (eventCopyKey),
// and a signature found good is remembered by id + pubkey + sig with the id
// recomputed every time, so a re-read costs no schnorr checks and a tampered
// copy is still refused. Throwaway keys and stand-in relays only.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { schnorr } from "@noble/curves/secp256k1";

import { computeEventId, createVerifier, forgetVerifiedSignatures } from "@bitgate/verify";
import { createBitGate, createMemoryTransport, createRelayTransport } from "@bitgate/runtime";
import { createPolicyDefinition } from "@bitgate/core";

const NOW = 1_763_700_000;
const ROOT_SK = "0".repeat(63) + "1";
const ROOT = Buffer.from(schnorr.getPublicKey(ROOT_SK)).toString("hex");
const BLOCKED = "cd".repeat(32);
const POLICY = createPolicyDefinition({
  id: "app",
  version: "1.0.0",
  defaultProfile: "feed",
  profiles: { feed: { name: "feed", administrativeDeny: { visibility: "hide", interaction: "deny" }, reports: {}, mutes: {} } },
});

function genuineList() {
  const template = {
    pubkey: ROOT,
    kind: 30078,
    created_at: NOW - 10,
    content: "",
    tags: [["d", "app:governance:user-deny:v1"], ["v", "1"], ["client", "bitgate"], ["scope", "user-deny"], ["p", BLOCKED]],
  };
  const id = computeEventId(template);
  return { id, ...template, sig: Buffer.from(schnorr.sign(id, ROOT_SK, new Uint8Array(32))).toString("hex") };
}

/** Relays that answer every REQ with their one event; "first" answers before the rest. */
function standInRelays(/** @type {Record<string, object>} */ served) {
  return class StandInRelay {
    /** @param {string} url */
    constructor(url) {
      this.url = url;
      /** @type {any} */ this.onopen = null;
      /** @type {any} */ this.onmessage = null;
      queueMicrotask(() => this.onopen?.());
    }
    /** @param {string} payload */
    send(payload) {
      const [verb, id] = JSON.parse(payload);
      if (verb !== "REQ") return;
      const delay = this.url.includes("first") ? 0 : 5;
      setTimeout(() => {
        this.onmessage?.({ data: JSON.stringify(["EVENT", id, served[this.url]]) });
        this.onmessage?.({ data: JSON.stringify(["EOSE", id]) });
      }, delay);
    }
    close() {}
  };
}

/** @param {any} transport */
function runtimeOver(transport) {
  return createBitGate({
    applicationId: "same-id-copies",
    namespace: "app",
    root: ROOT,
    transport,
    policy: POLICY,
    now: () => NOW,
    verifySignature: createVerifier({ now: () => NOW }),
  });
}

/** @param {any} runtime */
const load = (runtime) => runtime.loadAdministrativeState({ hydrateFirst: false, persistAfter: false });

/** @type {import('vitest').MockInstance} */
let schnorrChecks;
beforeEach(() => {
  forgetVerifiedSignatures();
  schnorrChecks = vi.spyOn(schnorr, "verify");
});
afterEach(() => {
  schnorrChecks.mockRestore();
  forgetVerifiedSignatures();
});

describe("a hostile relay answering first", () => {
  it("cannot hide the operator's list with a tampered copy under the genuine id", async () => {
    const genuine = genuineList();
    const tampered = { ...genuine, tags: genuine.tags.filter((tag) => tag[0] !== "p") };
    const urls = ["wss://first-hostile.invalid", "wss://honest-a.invalid", "wss://honest-b.invalid"];
    const transport = createRelayTransport(urls, {
      WebSocketImpl: /** @type {any} */ (standInRelays({ [urls[0]]: tampered, [urls[1]]: genuine, [urls[2]]: genuine })),
    });
    const runtime = runtimeOver(transport);

    await load(runtime);
    expect(runtime.admin.state.userDeny.has(`user:${BLOCKED}`)).toBe(true);
    expect(runtime.diagnostics.rejectedSignatures).toBe(1);
    transport.close();
  });

  it("cannot unblock someone with a tampered copy dated later, either", async () => {
    const genuine = genuineList();
    const tampered = { ...genuine, created_at: genuine.created_at + 1, tags: genuine.tags.filter((tag) => tag[0] !== "p") };
    const runtime = runtimeOver(createMemoryTransport([tampered, genuine, structuredClone(genuine)]));

    await load(runtime);
    expect(runtime.admin.state.userDeny.has(`user:${BLOCKED}`)).toBe(true);
  });
});

describe("what a read costs", () => {
  it("checks each signature once across relays, and not again on a re-read", async () => {
    const genuine = genuineList();
    const runtime = runtimeOver(createMemoryTransport([genuine, structuredClone(genuine), structuredClone(genuine)]));

    await load(runtime);
    expect(schnorrChecks).toHaveBeenCalledTimes(1);
    await load(runtime);
    expect(schnorrChecks).toHaveBeenCalledTimes(1);
    expect(runtime.admin.state.userDeny.has(`user:${BLOCKED}`)).toBe(true);
  });

  it("still checks in full, and refuses, a tampered copy read after the genuine one was remembered", async () => {
    const genuine = genuineList();
    const first = runtimeOver(createMemoryTransport([genuine]));
    await load(first);
    expect(first.admin.state.userDeny.has(`user:${BLOCKED}`)).toBe(true);

    const tampered = { ...genuine, created_at: genuine.created_at + 1, tags: genuine.tags.filter((tag) => tag[0] !== "p") };
    const later = runtimeOver(createMemoryTransport([tampered]));
    await load(later);
    expect(later.admin.state.userDeny.has(`user:${BLOCKED}`)).toBe(false);
    expect(later.diagnostics.rejectedSignatures).toBe(1);
  });
});

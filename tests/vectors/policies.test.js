// bitgate/1 policy documents, held to their vectors: the decoder and the
// runtime, through both the loader and ingestEvent.

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { createBitGate, createMemoryTransport } from "@bitgate/runtime";
import { verifyEvent } from "@bitgate/verify";

import { POLICY_VECTORS_PATH, readPolicyEvent, serializePolicyVectors } from "../../scripts/build-policy-vectors.mjs";

const vectors = JSON.parse(readFileSync(POLICY_VECTORS_PATH, "utf8"));

/** @param {any[]} [events] */
const reader = (events = []) =>
  createBitGate({
    applicationId: vectors.namespace,
    namespace: vectors.namespace,
    root: vectors.keys.root,
    transport: createMemoryTransport(events),
    now: () => 1_764_600_000,
    verifySignature: verifyEvent,
    holdWhileUnread: false,
  });

/** @param {any} runtime */
const inForce = (runtime) => {
  const policy = runtime.policies.rootPolicy;
  return policy ? { id: policy.id, version: policy.version } : null;
};

describe("policy vectors", () => {
  it("are current with their generator", () => {
    expect(readFileSync(POLICY_VECTORS_PATH, "utf8")).toBe(serializePolicyVectors());
  });

  for (const testCase of vectors.decode) {
    it(`decode: ${testCase.name}`, () => {
      expect(readPolicyEvent(testCase.event)).toEqual(testCase.expect);
    });

    it(`decode, through the runtime: ${testCase.name}`, () => {
      const runtime = reader();
      runtime.ingestEvent(testCase.event);
      expect(runtime.policies.rootPolicy === null ? { ok: false } : { ok: true, policy: JSON.parse(JSON.stringify(runtime.policies.rootPolicy)) }).toEqual(
        testCase.expect,
      );
    });
  }

  for (const testCase of vectors.resolve) {
    it(`resolve, loaded from relays: ${testCase.name}`, async () => {
      const runtime = reader(testCase.events);
      await runtime.loadAdministrativeState();
      expect(inForce(runtime)).toEqual(testCase.expect);
    });

    it(`resolve, fed to ingestEvent in order: ${testCase.name}`, () => {
      const runtime = reader();
      for (const event of testCase.events) runtime.ingestEvent(event);
      expect(inForce(runtime)).toEqual(testCase.expect);
    });
  }
});

describe("policy documents", () => {
  it("an older copy fed after a newer one is rejected, and says why", () => {
    const [v1, v2] = vectors.resolve.find((/** @type {any} */ c) => c.name === "newest-copy-wins").events;
    const runtime = reader();
    /** @type {any[]} */
    const rejected = [];
    runtime.on("policy-rejected", (/** @type {any} */ event) => rejected.push(event.reason));
    expect(runtime.ingestEvent(v2)).toBe(true);
    expect(runtime.ingestEvent(v2)).toBe(true);
    expect(runtime.ingestEvent(v1)).toBe(false);
    expect(rejected).toEqual(["older"]);
  });

  it("a malformed newer copy leaves a policy already taken in place", () => {
    const [broken, v1] = vectors.resolve.find((/** @type {any} */ c) => c.name === "malformed-newest-keeps-the-working-policy").events;
    const runtime = reader();
    runtime.ingestEvent(v1);
    expect(runtime.ingestEvent(broken)).toBe(false);
    expect(inForce(runtime)).toEqual({ id: "bitportal-default", version: "1" });
  });

  it("another namespace or schema version is rejected, and says why", () => {
    const events = Object.fromEntries(vectors.resolve.map((/** @type {any} */ c) => [c.name, c.events[1]]));
    const runtime = reader();
    /** @type {any[]} */
    const rejected = [];
    runtime.on("policy-rejected", (/** @type {any} */ event) => rejected.push(event.reason));
    runtime.ingestEvent(events["only-this-namespace"]);
    runtime.ingestEvent(events["only-v1"]);
    expect(rejected).toEqual(["other-namespace", "unknown-version"]);
  });
});

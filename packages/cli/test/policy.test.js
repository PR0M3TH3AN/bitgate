// `bitgate policy show`, end to end, with throwaway keys and in-memory relays.
// Nothing here touches a network or a real key.

import { describe, expect, it } from "vitest";
import { schnorr } from "@noble/curves/secp256k1";

import { encodeNpub } from "@bitgate/nostr";
import { createMemoryTransport } from "@bitgate/runtime";
import { computeEventId } from "@bitgate/verify";

import { main } from "../src/main.js";

const hex = (/** @type {Uint8Array} */ bytes) => Buffer.from(bytes).toString("hex");
// Throwaway keys: public test numbers, never real.
const PUBLISHER_SECRET = "11".repeat(32);
const OTHER_SECRET = "22".repeat(32);
const PUBLISHER = hex(schnorr.getPublicKey(PUBLISHER_SECRET));
const NOW = 1_764_700_000;
const RELAYS = ["wss://one.test", "wss://two.test"];
const D = "bitportal:governance:policy:v1";

/** @param {string} secret @param {{ created_at: number, content: string, d?: string }} fields */
function policyEvent(secret, { created_at, content, d = D }) {
  const event = {
    kind: 30078,
    pubkey: hex(schnorr.getPublicKey(secret)),
    created_at,
    tags: [["d", d], ["v", "1"], ["scope", "policy"]],
    content,
  };
  const id = computeEventId(event);
  return { ...event, id, sig: hex(schnorr.sign(id, secret, new Uint8Array(32))) };
}
/** @param {string} version @param {string} effect */
const policyJson = (version, effect) =>
  JSON.stringify({ id: "shop", version, profiles: { browse: { administrativeDeny: { visibility: effect } } } });

/** @param {string[]} argv @param {{ events?: object[], silent?: boolean, careless?: boolean }} [setup] */
async function run(argv, { events = [], silent = false, careless = false } = {}) {
  const quiet = { subscribe: () => ({ close() {} }), close() {} };
  // A relay that ignores the filter and hands back everything it holds.
  const loose = {
    subscribe: (/** @type {any} */ _filters, /** @type {any} */ handlers) => {
      for (const event of events) handlers.onEvent(event);
      handlers.onEose();
      return { close() {} };
    },
    close() {},
  };
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const code = await main([...argv, "--relays", RELAYS.join(",")], {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    connect: () =>
      silent ? /** @type {any} */ (quiet) : careless ? /** @type {any} */ (loose) : createMemoryTransport(/** @type {any} */ (events)),
    now: () => NOW,
    timeoutMs: 50,
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const show = (/** @type {string[]} */ extra = []) => ["policy", "show", "--operator", encodeNpub(PUBLISHER), ...extra];

describe("bitgate policy show", () => {
  it("prints the publisher's policy, to read or copy", async () => {
    const event = policyEvent(PUBLISHER_SECRET, { created_at: NOW - 100, content: policyJson("1", "hide") });
    const { code, out } = await run(show(), { events: [event] });
    expect(code).toBe(0);
    expect(out).toContain(`d ${D}`);
    expect(out).toContain("shop 1");
    expect(out).toContain("profiles: browse (default browse)");
    expect(out).toContain('"visibility": "hide"');
  });

  it("--json gives the whole report, with the policy normalized", async () => {
    const event = policyEvent(PUBLISHER_SECRET, { created_at: NOW - 100, content: policyJson("1", "hide") });
    const { code, out } = await run(show(["--json"]), { events: [event] });
    expect(code).toBe(0);
    const report = JSON.parse(out);
    expect(report).toMatchObject({ operator: PUBLISHER, d: D, found: true, readable: true, eventId: event.id });
    expect(report.policy.profiles.browse.administrativeDeny.visibility).toBe("hide");
  });

  it("the newest copy wins, and a same-second tie goes to the smallest id", async () => {
    const older = policyEvent(PUBLISHER_SECRET, { created_at: NOW - 200, content: policyJson("1", "hide") });
    const a = policyEvent(PUBLISHER_SECRET, { created_at: NOW - 100, content: policyJson("2", "warn") });
    const b = policyEvent(PUBLISHER_SECRET, { created_at: NOW - 100, content: policyJson("3", "restrict") });
    const [low] = [a, b].sort((x, y) => x.id.localeCompare(y.id));
    for (const events of [[older, a, b], [b, a, older]]) {
      const report = JSON.parse((await run(show(["--json"]), { events })).out);
      expect(report.eventId).toBe(low.id);
    }
  });

  it("ignores another key's copy (even from a relay that ignores the filter), a forged one and one dated far ahead", async () => {
    const good = policyEvent(PUBLISHER_SECRET, { created_at: NOW - 100, content: policyJson("1", "hide") });
    const other = { ...policyEvent(OTHER_SECRET, { created_at: NOW, content: policyJson("9", "allow") }) };
    const forged = { ...policyEvent(PUBLISHER_SECRET, { created_at: NOW - 10, content: policyJson("8", "allow") }), sig: "00".repeat(64) };
    const ahead = policyEvent(PUBLISHER_SECRET, { created_at: NOW + 3600, content: policyJson("7", "allow") });
    const { out } = await run(show(["--json"]), { events: [good, other, forged, ahead], careless: true });
    const report = JSON.parse(out);
    expect(report.eventId).toBe(good.id);
    expect(report.unverified).toBe(1);
    expect(report.futureDated).toEqual([ahead.id]);
  });

  it("says a newest copy that isn't a valid policy is unreadable, and doesn't fall back to an older one", async () => {
    const older = policyEvent(PUBLISHER_SECRET, { created_at: NOW - 200, content: policyJson("1", "hide") });
    const broken = policyEvent(PUBLISHER_SECRET, { created_at: NOW - 100, content: policyJson("2", "vanish") });
    const { code, out } = await run(show(), { events: [older, broken] });
    expect(code).toBe(0);
    expect(out).toContain(`UNREADABLE: the newest copy ${broken.id}`);
    expect(out).not.toContain('"visibility": "hide"');
  });

  it("another namespace's policy is a different document", async () => {
    const event = policyEvent(PUBLISHER_SECRET, { created_at: NOW - 100, content: policyJson("1", "hide"), d: "other:governance:policy:v1" });
    const { out } = await run(show(), { events: [event] });
    expect(out).toContain("none published");
  });

  it("fails when no relay answers", async () => {
    const { code, err } = await run(show(), { silent: true });
    expect(code).toBe(1);
    expect(err).toContain("No relay answered.");
  });

  it("is read-only", async () => {
    const { code, err } = await run([...show(), "--yes"]);
    expect(code).toBe(2);
    expect(err).toContain("policy show is read-only");
  });
});

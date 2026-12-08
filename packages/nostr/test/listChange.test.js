// The list-change core shared by the `bitgate lists` command and, later, the
// portal's admin panel, and the NIP-19 helpers it needs.

import { describe, expect, it } from "vitest";
import { schnorr } from "@noble/curves/secp256k1";

import { computeEventId, verifyEvent } from "@bitgate/verify";

import {
  OPERATOR_LISTS,
  checkPlannedList,
  chooseCurrentList,
  normalizeListEntry,
  operatorListAddress,
  planListChange,
  planNewList,
} from "../src/listChange.js";
import { bech32Encode, convertBits, decodeNaddr, decodeNpub, encodeNpub } from "../src/nip19.js";

const hex = (/** @type {Uint8Array} */ bytes) => Buffer.from(bytes).toString("hex");
const SECRET = "33".repeat(32);
const OPERATOR = hex(schnorr.getPublicKey(SECRET));
const MAKER = "ab".repeat(32);
const NS = "bitportal";

/** @param {{ kind: number, tags: string[][], created_at: number, content: string }} template */
function sign(template) {
  const event = { pubkey: OPERATOR, ...template };
  const id = computeEventId(event);
  return { id, ...event, sig: hex(schnorr.sign(id, SECRET, new Uint8Array(32))) };
}

/** @param {number[]} tlv */
const naddrOf = (tlv) => bech32Encode("naddr", /** @type {number[]} */ (convertBits(tlv, 8, 5, true)));

describe("NIP-19 helpers", () => {
  it("encodes the npub of secret key 1 as NIP-19 says", () => {
    const g = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
    expect(encodeNpub(g)).toBe("npub10xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqpkge6d");
    expect(decodeNpub(encodeNpub(OPERATOR))).toBe(OPERATOR);
    expect(encodeNpub("XYZ")).toBe("");
  });

  it("decodes an naddr exactly, colons, spaces and accents included", () => {
    const name = [...new TextEncoder().encode("home:é garden")];
    const naddr = naddrOf([0, name.length, ...name, 1, 3, 119, 115, 115, 2, 32, ...Buffer.from(MAKER, "hex"), 3, 4, 0, 0, 0x91, 0xb4]);
    expect(decodeNaddr(naddr)).toEqual({ kind: 37300, pubkey: MAKER, identifier: "home:é garden" });
  });

  it("refuses an naddr with no author, no kind, or bad UTF-8", () => {
    const pk = [...Buffer.from(MAKER, "hex")];
    expect(decodeNaddr(naddrOf([0, 1, 97, 3, 4, 0, 0, 0x91, 0xb4]))).toBeNull();
    expect(decodeNaddr(naddrOf([0, 1, 97, 2, 32, ...pk]))).toBeNull();
    expect(decodeNaddr(naddrOf([0, 2, 0xc3, 0x28, 2, 32, ...pk, 3, 4, 0, 0, 0x91, 0xb4]))).toBeNull();
    expect(decodeNaddr(encodeNpub(MAKER))).toBeNull();
  });
});

describe("normalizeListEntry", () => {
  it("stores worlds as 37300 coordinates, names kept exactly", () => {
    expect(normalizeListEntry("worlds-blocked", `37300:${MAKER}:home: garden `)).toBe(`37300:${MAKER}:home: garden `);
    expect(() => normalizeListEntry("worlds-blocked", `30023:${MAKER}:x`)).toThrow(TypeError);
    expect(() => normalizeListEntry("worlds-blocked", `37300:${MAKER.toUpperCase()}:x`)).toThrow(TypeError);
    expect(() => normalizeListEntry("worlds-allowed", `37300:${MAKER}:${"x".repeat(129)}`)).toThrow(TypeError);
  });

  it("stores people as hex, from an npub or hex", () => {
    expect(normalizeListEntry("people-allowed", encodeNpub(MAKER))).toBe(MAKER);
    expect(normalizeListEntry("people-blocked", MAKER.toUpperCase())).toBe(MAKER);
    expect(() => normalizeListEntry("people-blocked", "bob")).toThrow(TypeError);
  });

  it("stores hashtags and words by the term rules", () => {
    expect(normalizeListEntry("topics-blocked", "Nostr")).toBe("nostr");
    expect(normalizeListEntry("words-blocked", "Free Money")).toBe("free money");
    expect(() => normalizeListEntry("topics-allowed", "#nostr")).toThrow(TypeError);
  });

  it("knows every list the command names, and no others", () => {
    expect(Object.keys(OPERATOR_LISTS)).toEqual([
      "worlds-allowed",
      "worlds-blocked",
      "people-allowed",
      "people-blocked",
      "topics-allowed",
      "topics-blocked",
      "words-blocked",
      "items-allowed",
      "items-blocked",
      "item-makers-allowed",
      "item-makers-blocked",
      "shops",
    ]);
    expect(() => normalizeListEntry("everything", "x")).toThrow(TypeError);
    expect(operatorListAddress("worlds-allowed", { namespace: NS, operator: OPERATOR }).d).toBe("bitportal");
    expect(operatorListAddress("words-blocked", { namespace: NS, operator: OPERATOR }).d).toBe("bitportal:governance:word-deny:v1");
  });
});

describe("planListChange and checkPlannedList", () => {
  const base = { namespace: NS, operator: OPERATOR, now: 1_764_700_000 };
  const entry = `37300:${MAKER}:grove`;

  it("adds one entry and keeps every other tag as it was", () => {
    const current = sign({ kind: 30078, created_at: 1, content: "", tags: [["d", "bitportal:governance:address-deny:v1"], ["source", "x"], ["a", `37300:${MAKER}:a`]] });
    const plan = planListChange(current, { ...base, word: "worlds-blocked", op: "add", entry });
    if (plan.status !== "changed") throw new Error("expected a change");
    expect(plan.template.tags).toEqual([...current.tags, ["a", entry]]);
    expect(plan.before).toEqual([`37300:${MAKER}:a`]);
    expect(plan.after).toEqual([`37300:${MAKER}:a`, entry]);
  });

  it("removes every tag holding a term, whatever case it was written in", () => {
    const current = sign({ kind: 30078, created_at: 1, content: "", tags: [["d", "bitportal:governance:topic-deny:v1"], ["scope", "topic-deny"], ["t", "Spam"], ["t", "spam"], ["t", "scam"]] });
    const plan = planListChange(current, { ...base, word: "topics-blocked", op: "remove", entry: "spam" });
    if (plan.status !== "changed") throw new Error("expected a change");
    expect(plan.template.tags.filter((t) => t[0] === "t")).toEqual([["t", "scam"]]);
  });

  it("refuses an entry not in its stored form, and another operator's copy", () => {
    expect(() => planListChange(null, { ...base, word: "topics-blocked", op: "add", entry: "Spam" })).toThrow(TypeError);
    const theirs = { ...sign({ kind: 30078, created_at: 1, content: "", tags: [["d", "bitportal:governance:topic-deny:v1"]] }), pubkey: MAKER };
    expect(() => planListChange(theirs, { ...base, word: "topics-blocked", op: "add", entry: "spam" })).toThrow(TypeError);
  });

  it("catches a signed event that doesn't read back as the planned list", () => {
    const plan = planListChange(null, { ...base, word: "worlds-blocked", op: "add", entry });
    if (plan.status !== "changed") throw new Error("expected a change");
    const good = sign(plan.template);
    expect(checkPlannedList("worlds-blocked", good, plan, { namespace: NS, operator: OPERATOR, verify: verifyEvent })).toEqual({ ok: true });

    const extra = sign({ ...plan.template, tags: [...plan.template.tags, ["a", `37300:${MAKER}:smuggled`]] });
    expect(checkPlannedList("worlds-blocked", extra, plan, { namespace: NS, operator: OPERATOR, verify: verifyEvent }).ok).toBe(false);

    const tampered = { ...good, tags: [...good.tags, ["a", `37300:${MAKER}:smuggled`]] };
    expect(checkPlannedList("worlds-blocked", tampered, plan, { namespace: NS, operator: OPERATOR, verify: verifyEvent }).ok).toBe(false);
  });

  it("plans a list started empty: the tags a list starts with, and no entry", () => {
    const plan = planNewList({ word: "people-blocked", namespace: NS, operator: OPERATOR, now: 1_764_700_000 });
    expect(plan).toMatchObject({ status: "changed", before: [], after: [], added: [], removed: [], created: true });
    expect(plan.template).toEqual({
      kind: 30078,
      content: "",
      created_at: 1_764_700_000,
      tags: [["d", "bitportal:governance:user-deny:v1"], ["v", "1"], ["client", "bitgate"], ["scope", "user-deny"]],
    });
    // The same start add --new makes, minus its entry.
    const started = planListChange(null, { word: "people-blocked", op: "add", entry: MAKER, namespace: NS, operator: OPERATOR, now: 1_764_700_000 });
    if (started.status !== "changed") throw new Error("expected a change");
    expect(started.template.tags.slice(0, -1)).toEqual(plan.template.tags);

    const options = { namespace: NS, operator: OPERATOR, verify: verifyEvent };
    expect(checkPlannedList("people-blocked", sign(plan.template), plan, options)).toEqual({ ok: true });
    const smuggled = sign({ ...plan.template, tags: [...plan.template.tags, ["p", MAKER]] });
    expect(checkPlannedList("people-blocked", smuggled, plan, options)).toEqual({
      ok: false,
      reason: "the signed event's entries differ from the planned list",
    });
    expect(() => planNewList({ word: "people-blocked", namespace: NS, operator: OPERATOR, now: 1.5 })).toThrow(TypeError);
    expect(() => planNewList({ word: "everything", namespace: NS, operator: OPERATOR, now: 1 })).toThrow();
  });

  it("chooses the newest genuine copy and sets future-dated ones aside", () => {
    const now = 1_764_700_000;
    const older = sign({ kind: 30078, created_at: now - 100, content: "", tags: [["d", "bitportal:governance:address-deny:v1"], ["a", entry]] });
    const future = sign({ kind: 30078, created_at: now + 601, content: "", tags: [["d", "bitportal:governance:address-deny:v1"]] });
    const chosen = chooseCurrentList("worlds-blocked", [older, future], { namespace: NS, operator: OPERATOR, verify: verifyEvent, now });
    expect(chosen.current?.id).toBe(older.id);
    expect(chosen.futureDated).toEqual([future.id]);
    expect(chosen.entries).toEqual([entry]);
  });
});

describe("item lists", () => {
  const base = { namespace: NS, operator: OPERATOR, now: 1_764_700_000 };
  const item = `37303:${MAKER}:brass-lantern`;

  it("live under the namespace's .items suffix, with the given d strings", () => {
    const d = (/** @type {string} */ word) => operatorListAddress(word, { namespace: NS, operator: OPERATOR }).d;
    expect(d("items-allowed")).toBe("bitportal.items:governance:address-allow:v1");
    expect(d("items-blocked")).toBe("bitportal.items:governance:address-deny:v1");
    expect(d("item-makers-allowed")).toBe("bitportal.items:governance:user-allow:v1");
    expect(d("item-makers-blocked")).toBe("bitportal.items:governance:user-deny:v1");
    expect(operatorListAddress("items-blocked", { namespace: "otherportal", operator: OPERATOR }).d).toBe(
      "otherportal.items:governance:address-deny:v1",
    );
    // people-blocked stays the portal's own list; it also blocks a person's items.
    expect(d("people-blocked")).toBe("bitportal:governance:user-deny:v1");
  });

  it("take items of kind 37303 only, and makers as people", () => {
    expect(normalizeListEntry("items-blocked", item)).toBe(item);
    expect(normalizeListEntry("item-makers-blocked", encodeNpub(MAKER))).toBe(MAKER);
    expect(() => normalizeListEntry("items-allowed", `37300:${MAKER}:home`)).toThrow(TypeError);
    expect(() => normalizeListEntry("items-blocked", `37303:${MAKER}:${"x".repeat(129)}`)).toThrow(TypeError);
    expect(() => normalizeListEntry("worlds-blocked", item)).toThrow(TypeError);
  });

  it("skip an address of another kind when read, and keep its tag when writing", () => {
    const current = sign({
      kind: 30078,
      created_at: 1,
      content: "",
      tags: [["d", "bitportal.items:governance:address-deny:v1"], ["a", `37300:${MAKER}:home`], ["a", `37303:${MAKER}:old-book`]],
    });
    const plan = planListChange(current, { ...base, word: "items-blocked", op: "add", entry: item });
    if (plan.status !== "changed") throw new Error("expected a change");
    expect(plan.before).toEqual([`37303:${MAKER}:old-book`]);
    expect(plan.after).toEqual([`37303:${MAKER}:old-book`, item]);
    expect(plan.template.tags).toEqual([...current.tags, ["a", item]]);
  });
});

describe("shops", () => {
  it("is always bitunlock.shops, the list BitUnlock reads, whatever the namespace", () => {
    for (const namespace of ["bitportal", "otherportal"]) {
      expect(operatorListAddress("shops", { namespace, operator: OPERATOR }).d).toBe("bitunlock.shops:governance:address-allow:v1");
    }
  });

  it("takes worlds only", () => {
    expect(normalizeListEntry("shops", `37300:${MAKER}:market`)).toBe(`37300:${MAKER}:market`);
    expect(() => normalizeListEntry("shops", `37303:${MAKER}:hat`)).toThrow(TypeError);
    expect(() => normalizeListEntry("shops", `30078:${MAKER}:song`)).toThrow(TypeError);
  });
});


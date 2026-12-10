import { describe, expect, it } from "vitest";

import { encodeContribution, encodeNpub, knownEmptyNotices, resolveListsRead } from "../src/index.js";

const ROOT = "a1".repeat(32);
const OTHER = "b2".repeat(32);
const NOW = 1_750_000_000;
const D = (/** @type {string} */ kind) => `app:governance:${kind}:v1`;

let counter = 0;
/** @param {any} kind @param {any[]} [targets] @param {{ pubkey?: string, createdAt?: number }} [o] */
const copy = (kind, targets = [], { pubkey = ROOT, createdAt = NOW } = {}) => ({
  ...encodeContribution({ actor: pubkey, kind, targets }, "app"),
  id: (counter += 1).toString(16).padStart(64, "0"),
  pubkey,
  created_at: createdAt,
  sig: "00".repeat(64),
});

/** @param {any[]} events @param {Record<string, any>} [options] */
const read = (events, options = {}) =>
  resolveListsRead(events, { signer: ROOT, namespace: "app", now: NOW, isVerified: () => true, ...options });
/** @param {any} result @param {string} kind */
const status = (result, kind) => result.lists.find((/** @type {any} */ row) => row.list === kind).status;

describe("resolveListsRead", () => {
  it("reads a copy with entries as ok, and one with none as empty", () => {
    const result = read([copy("user-deny", [{ type: "user", pubkey: OTHER }]), copy("address-deny")], { relaysAnswered: 1 });
    expect(status(result, "user-deny")).toBe("ok");
    expect(status(result, "address-deny")).toBe("empty");
    expect(result.unread.has("user-deny")).toBe(false);
    expect(result.unread.has("event-deny")).toBe(true);
  });

  it("calls a list no relay had known empty once two relays answered, not one", () => {
    expect(status(read([], { relaysAnswered: 2 }), "user-deny")).toBe("known_empty");
    expect(status(read([], { relaysAnswered: 1 }), "user-deny")).toBe("not_found");
    expect(status(read([], { relaysAnswered: 0 }), "user-deny")).toBe("not_found");
  });

  it("returns the known-empty pairs to save, and takes them back however many relays answer", () => {
    const first = read([], { relaysAnswered: 2 });
    expect(first.knownEmpty).toContain(`${ROOT}:${D("user-deny")}`);
    expect(first.relaysAnswered).toBe(2);

    const next = read([], { relaysAnswered: 0, knownEmpty: first.knownEmpty });
    expect(status(next, "user-deny")).toBe("known_empty");
    expect(next.unread.size).toBe(0);
  });

  it("lets a real copy replace a saved known-empty pair", () => {
    const result = read([copy("user-deny", [{ type: "user", pubkey: OTHER }])], { relaysAnswered: 0, knownEmpty: [`${ROOT}:${D("user-deny")}`] });
    expect(status(result, "user-deny")).toBe("ok");
    expect(result.knownEmpty).not.toContain(`${ROOT}:${D("user-deny")}`);
  });

  it("holds on a copy dated ahead, even over a saved known-empty pair", () => {
    const ahead = copy("user-deny", [], { createdAt: NOW + 3_600 });
    const result = read([ahead], { relaysAnswered: 2, knownEmpty: [`${ROOT}:${D("user-deny")}`] });
    expect(status(result, "user-deny")).toBe("not_found");
    expect(result.lists.find((row) => row.list === "user-deny")?.futureDated).toEqual([ahead.id]);
    expect(result.unread.has("user-deny")).toBe(true);
  });

  it("holds on a signed newest copy that can't be parsed, without falling back to an older one", () => {
    const older = copy("user-deny", [], { createdAt: NOW - 100 });
    const newer = copy("user-deny", [], { createdAt: NOW });
    // Its scope tag contradicts its d: signed by the operator, but no list.
    newer.tags = newer.tags.map((tag) => (tag[0] === "scope" ? ["scope", "user-allow"] : tag));
    const result = read([older, newer], { relaysAnswered: 2 });
    expect(status(result, "user-deny")).toBe("unreadable");
  });
});

describe("a copy the operator didn't sign isn't a copy", () => {
  /** @param {any[]} forged */
  const signedBut = (forged) => (/** @type {any} */ event) => !forged.includes(event);

  it("a forged copy newer than the real list: the real list reads ok", () => {
    const real = copy("user-deny", [{ type: "user", pubkey: OTHER }], { createdAt: NOW - 100 });
    const forged = copy("user-deny", [], { createdAt: NOW });
    const result = read([real, forged], { relaysAnswered: 1, isVerified: signedBut([forged]) });
    expect(status(result, "user-deny")).toBe("ok");
    expect(result.unread.has("user-deny")).toBe(false);
  });

  it("a forged copy dated ahead is ignored", () => {
    const real = copy("user-deny");
    const forged = copy("user-deny", [], { createdAt: NOW + 365 * 86_400 });
    const result = read([real, forged], { relaysAnswered: 1, isVerified: signedBut([forged]) });
    expect(status(result, "user-deny")).toBe("empty");
    expect(result.lists.find((row) => row.list === "user-deny")?.futureDated).toEqual([]);
    expect(result.unread.has("user-deny")).toBe(false);
  });

  it("only forged copies, with two relays answering: known empty", () => {
    const forged = [copy("user-deny", [], { createdAt: NOW + 365 * 86_400 }), copy("address-deny")];
    const result = read(forged, { relaysAnswered: 2, isVerified: signedBut(forged) });
    expect(status(result, "user-deny")).toBe("known_empty");
    expect(status(result, "address-deny")).toBe("known_empty");
  });

  it("only forged copies, with one relay answering: still waiting, as with none", () => {
    const forged = [copy("user-deny")];
    expect(status(read(forged, { relaysAnswered: 1, isVerified: signedBut(forged) }), "user-deny")).toBe("not_found");
  });

  it("ignores someone else's list under the same name", () => {
    const result = read([copy("user-deny", [], { pubkey: OTHER })], { relaysAnswered: 1 });
    expect(status(result, "user-deny")).toBe("not_found");
  });

  it("keeps its earlier shape when given neither relaysAnswered nor knownEmpty", () => {
    const result = read([]);
    expect(result.knownEmpty).toBeUndefined();
    expect(result.relaysAnswered).toBeUndefined();
    expect(result.unread.size).toBe(6);
  });

  it("refuses bad input rather than guessing", () => {
    expect(() => read([], { isVerified: undefined })).toThrow(TypeError);
    expect(() => read([], { relaysAnswered: -1 })).toThrow(TypeError);
    expect(() => read([], { relaysAnswered: 1.5 })).toThrow(TypeError);
    expect(() => read([], { knownEmpty: "nope" })).toThrow(TypeError);
    expect(() => read([], { signer: "npub1…" })).toThrow(TypeError);
  });
});

describe("knownEmptyNotices", () => {
  it("returns the console line for a block list known empty, and logs nothing itself", () => {
    expect(knownEmptyNotices(read([], { relaysAnswered: 2 }))).toEqual([
      `No block list published for ${encodeNpub(ROOT)} (2 relays answered); showing everyone. Publish one with \`bitgate lists new\`.`,
    ]);
  });

  it("says a saved answer is from an earlier load, however many relays answered now", () => {
    const saved = read([], { relaysAnswered: 2 }).knownEmpty;
    for (const relaysAnswered of [0, 1, undefined]) {
      expect(knownEmptyNotices(read([], { relaysAnswered, knownEmpty: saved }))).toEqual([
        `No block list published for ${encodeNpub(ROOT)} (known from an earlier load); showing everyone. Publish one with \`bitgate lists new\`.`,
      ]);
    }
  });

  it("counts the relays as it should for more than two", () => {
    expect(knownEmptyNotices(read([], { relaysAnswered: 5 }))[0]).toContain("(5 relays answered)");
  });

  it("says nothing when every block list was found", () => {
    const events = ["user-deny", "event-deny", "address-deny"].map((kind) => copy(kind));
    expect(knownEmptyNotices(read(events, { relaysAnswered: 1 }))).toEqual([]);
  });

  it("says why strangers stay held when given neither input", () => {
    const [line] = knownEmptyNotices(read([]));
    expect(line).toContain("neither relaysAnswered nor knownEmpty");
  });
});

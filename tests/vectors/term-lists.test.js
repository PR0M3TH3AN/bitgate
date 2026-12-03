// Term lists (topic-deny, topic-allow, word-deny), held to their vectors.

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { decodeContribution, decodeTermList, encodeTermList, resolveTermLists } from "@bitgate/nostr";
import { verifyEvent } from "@bitgate/verify";

import { TERM_VECTORS_PATH, serializeTermVectors } from "../../scripts/build-term-list-vectors.mjs";

const vectors = JSON.parse(readFileSync(TERM_VECTORS_PATH, "utf8"));

/** @param {any} list */
const view = (list) =>
  list
    ? { ok: true, actor: list.actor, namespace: list.namespace, scope: list.scope, terms: list.terms, skipped: list.skipped }
    : { ok: false };

describe("term-list vectors", () => {
  it("are current with their generator", () => {
    expect(readFileSync(TERM_VECTORS_PATH, "utf8")).toBe(serializeTermVectors());
  });

  for (const testCase of vectors.decode) {
    it(`decode: ${testCase.name}`, () => {
      expect(view(decodeTermList(testCase.event))).toEqual(testCase.expect);
    });
  }

  for (const testCase of vectors.resolve) {
    it(`resolve: ${testCase.name}`, () => {
      const { lists, dropped } = resolveTermLists(testCase.events, { ...testCase.query, verify: verifyEvent });
      const ordered = lists.map(view).sort((a, b) => (a.actor + a.scope < b.actor + b.scope ? -1 : 1));
      expect({ lists: ordered, unverified: dropped.unverified }).toEqual({
        lists: [...testCase.expect.lists].sort((a, b) => (a.actor + a.scope < b.actor + b.scope ? -1 : 1)),
        unverified: testCase.expect.unverified,
      });
    });
  }
});

describe("term lists", () => {
  it("are ignored by the application-wide reader, so no older reader applies them as anything", () => {
    for (const testCase of vectors.decode.filter((/** @type {any} */ c) => c.expect.ok)) {
      expect(decodeContribution(testCase.event)).toBeNull();
    }
  });

  it("encode exactly the tags the vectors read", () => {
    const template = encodeTermList({ namespace: "bitportal", scope: "topic-deny", terms: ["Spam", "scam", "SCAM", "nsfw"] });
    expect(template.tags).toEqual([
      ["d", "bitportal:governance:topic-deny:v1"],
      ["v", "1"],
      ["client", "bitgate"],
      ["scope", "topic-deny"],
      ["t", "nsfw"],
      ["t", "scam"],
      ["t", "spam"],
    ]);
  });

  it("refuse to encode what a reader would skip", () => {
    expect(() => encodeTermList({ namespace: "bitportal", scope: "topic-deny", terms: ["#hash"] })).toThrow(TypeError);
    expect(() => encodeTermList({ namespace: "bitportal", scope: "word-deny", terms: [" lead"] })).toThrow(TypeError);
    expect(() => encodeTermList({ namespace: "bit:portal", scope: "word-deny", terms: [] })).toThrow(TypeError);
    expect(() => encodeTermList({ namespace: "bitportal", scope: /** @type {any} */ ("word-allow"), terms: [] })).toThrow(TypeError);
  });

  it("read nothing without a signature check", () => {
    expect(() => resolveTermLists([], /** @type {any} */ ({}))).toThrow(TypeError);
  });
});

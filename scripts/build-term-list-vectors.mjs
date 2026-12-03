#!/usr/bin/env node
// Build vectors/governance-lists/term-lists.json: hashtags and words an
// operator blocks or allows (topic-deny, topic-allow, word-deny), for BitFeed.
//
//   node scripts/build-term-list-vectors.mjs          write the file
//   node scripts/build-term-list-vectors.mjs --check  exit 1 if it is stale
//
// Events are really signed, deterministically (BIP-340, zero auxiliary
// randomness), with secret keys 1 and 2: public test keys.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { schnorr } from "@noble/curves/secp256k1";

import { computeEventId } from "../packages/verify/src/index.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const TERM_VECTORS_PATH = join(ROOT, "vectors", "governance-lists", "term-lists.json");

const hex = (/** @type {Uint8Array} */ bytes) => Buffer.from(bytes).toString("hex");
const secret = (/** @type {number} */ n) => n.toString(16).padStart(64, "0");
const AUX = new Uint8Array(32);
const OPERATOR_SK = secret(1);
const OTHER_SK = secret(2);
const OPERATOR = hex(schnorr.getPublicKey(OPERATOR_SK));
const OTHER = hex(schnorr.getPublicKey(OTHER_SK));
const CREATED_AT = 1_764_600_000;
const NS = "bitportal";

/**
 * @param {string} scope
 * @param {string[][]} entries - Tags as written, valid or not
 * @param {{ createdAt?: number, sk?: string, d?: string, extra?: string[][] }} [options]
 */
function list(scope, entries, { createdAt = CREATED_AT, sk = OPERATOR_SK, d, extra = [] } = {}) {
  return sign([["d", d ?? `${NS}:governance:${scope}:v1`], ["v", "1"], ["client", "bitgate"], ["scope", scope], ...entries, ...extra], { createdAt, sk });
}

/** Sign tags exactly as given. @param {string[][]} tags @param {{ createdAt?: number, sk?: string }} [options] */
function sign(tags, { createdAt = CREATED_AT, sk = OPERATOR_SK } = {}) {
  const event = { pubkey: hex(schnorr.getPublicKey(sk)), created_at: createdAt, kind: 30078, tags, content: "" };
  const id = computeEventId(event);
  return { id, ...event, sig: hex(schnorr.sign(id, sk, AUX)) };
}
const t = (/** @type {string[]} */ ...values) => values.map((value) => ["t", value]);
const word = (/** @type {string[]} */ ...values) => values.map((value) => ["word", value]);

export function buildTermVectors() {
  const decode = [];
  /** @param {string} name @param {string} note @param {any} event @param {any} expect */
  const add = (name, note, event, expect) => decode.push({ name, note, event, expect });
  const read = (/** @type {string} */ scope, /** @type {string[]} */ terms, skipped = 0, actor = OPERATOR) => ({
    ok: true, actor, namespace: NS, scope, terms: [...terms].sort(), skipped,
  });
  const none = { ok: false };

  add("topic-deny", "Hashtags, lowercased, each once, sorted.",
    list("topic-deny", t("Spam", "scam", "SCAM", "nsfw")), read("topic-deny", ["nsfw", "scam", "spam"]));
  add("topic-allow", "The optional allow list: a strict feed shows only these hashtags.",
    list("topic-allow", t("Nostr", "bitcoin")), read("topic-allow", ["bitcoin", "nostr"]));
  add("word-deny", "Words and phrases, lowercased; one space inside a phrase is kept.",
    list("word-deny", word("Free Money", "giveaway", "ÉCOLE")), read("word-deny", ["école", "free money", "giveaway"]));
  add("malformed-hashtags-skipped",
    "Skipped and counted: empty, a leading #, whitespace inside, a control character, over 64 characters.",
    list("topic-deny", t("ok", "", "#hash", "two words", "bad\u0007", "x".repeat(65), "x".repeat(64))),
    read("topic-deny", ["ok", "x".repeat(64)], 5));
  add("malformed-words-skipped",
    "Skipped and counted: empty, space at either end, a double space, a tab, a newline, over 100 characters.",
    list("word-deny", word("fine phrase", "", " lead", "trail ", "a  b", "tab\there", "new\nline", "y".repeat(101), "y".repeat(100))),
    read("word-deny", ["fine phrase", "y".repeat(100)], 7));
  add("other-tags-ignored", "Only the scope's own tag is read: a p tag in a topic list, or a t tag in a word list, is not an entry.",
    list("topic-deny", t("spam"), { extra: [["p", "ab".repeat(32)], ["word", "money"]] }), read("topic-deny", ["spam"]));
  add("empty-list", "A list naming nothing is still a list.", list("word-deny", []), read("word-deny", []));
  add("scope-tag-disagrees", "As for every governance list, a scope tag that disagrees with the d is refused.",
    sign([["d", `${NS}:governance:topic-deny:v1`], ["v", "1"], ["scope", "topic-allow"], ["t", "spam"]]), none);
  add("not-a-term-scope", "user-deny is an application-wide list of people, not a term list.",
    list("user-deny", [["p", "ab".repeat(32)]]), none);
  add("word-allow-does-not-exist", "There is no word-allow scope.", list("word-allow", word("hello")), none);

  const query = { namespace: NS };
  const older = list("topic-deny", t("spam"));
  const newer = list("topic-deny", t("spam", "scam"), { createdAt: CREATED_AT + 60 });
  const forged = { ...list("topic-deny", t("spam"), { createdAt: CREATED_AT + 120 }), tags: [...older.tags.slice(0, 4)], id: older.id };
  const elsewhere = list("topic-deny", t("music"), { d: "otherapp:governance:topic-deny:v1", createdAt: CREATED_AT + 60 });
  const otherSigner = list("topic-deny", t("art"), { sk: OTHER_SK });
  const resolve = [
    { name: "newest-copy-wins", note: "Per signer and d, the newest copy that passes its signature check is the list.",
      query, events: [older, newer], expect: { lists: [read("topic-deny", ["scam", "spam"])], unverified: 0 } },
    { name: "forged-newer-copy-is-passed-over",
      note: "A copy that keeps the genuine id and claims to be newer fails its check before choosing, so the genuine list stands.",
      query, events: [older, forged], expect: { lists: [read("topic-deny", ["spam"])], unverified: 1 } },
    { name: "only-the-namespace-asked-for", note: "Another application's list is not read.",
      query, events: [older, elsewhere], expect: { lists: [read("topic-deny", ["spam"])], unverified: 0 } },
    { name: "each-signer-has-its-own-list",
      note: "Two signers' lists are two lists; whose count (the operator's key) is the reader's decision.",
      query, events: [older, otherSigner], expect: { lists: [read("topic-deny", ["spam"]), read("topic-deny", ["art"], 0, OTHER)], unverified: 0 } },
  ];

  return {
    description:
      "Term lists (docs/governance-lists.md, \"Hashtags and words\"): topic-deny, topic-allow, word-deny. `decode` cases read one event's structure (no signature check); `resolve` cases check signatures first, then keep the newest copy per signer and d. Lists in `resolve` results are ordered by signer, then d. Secret keys 1 and 2 are public test keys.",
    format: "bitgate-term-lists-vectors/1",
    keys: { operator: OPERATOR, other: OTHER },
    decode,
    resolve,
  };
}

/** JSON with two-space indentation; arrays of strings (tags) stay on one line. */
function pretty(/** @type {any} */ value, indent = "") {
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === "string")) return JSON.stringify(value);
    if (value.length === 0) return "[]";
    const inner = indent + "  ";
    return `[\n${value.map((item) => inner + pretty(item, inner)).join(",\n")}\n${indent}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) return "{}";
    const inner = indent + "  ";
    return `{\n${entries.map(([key, item]) => `${inner}${JSON.stringify(key)}: ${pretty(item, inner)}`).join(",\n")}\n${indent}}`;
  }
  return JSON.stringify(value);
}

export function serializeTermVectors(vectors = buildTermVectors()) {
  return `${pretty(vectors)}\n`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const text = serializeTermVectors();
  if (process.argv.includes("--check")) {
    let current = "";
    try {
      current = readFileSync(TERM_VECTORS_PATH, "utf8");
    } catch {}
    if (current !== text) {
      console.error(`✗ ${TERM_VECTORS_PATH} is stale: run node scripts/build-term-list-vectors.mjs`);
      process.exit(1);
    }
    console.log("✓ term-list vectors are current");
  } else {
    writeFileSync(TERM_VECTORS_PATH, text);
    console.log(`✓ wrote ${TERM_VECTORS_PATH}`);
  }
}

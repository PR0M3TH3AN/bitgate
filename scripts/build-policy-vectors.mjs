#!/usr/bin/env node
// Build vectors/governance-lists/policies.json: the bitgate/1 policy document
// (docs/governance-lists.md, "Policy documents").
//
//   node scripts/build-policy-vectors.mjs          write the file
//   node scripts/build-policy-vectors.mjs --check  exit 1 if it is stale
//
// Events are really signed, deterministically (BIP-340, zero auxiliary
// randomness), with secret keys 1 and 2: public test keys.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { schnorr } from "@noble/curves/secp256k1";

import { normalizePolicyDefinition } from "../packages/core/src/index.js";
import { decodePolicy } from "../packages/nostr/src/index.js";
import { computeEventId } from "../packages/verify/src/index.js";

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
export const POLICY_VECTORS_PATH = join(ROOT_DIR, "vectors", "governance-lists", "policies.json");

const hex = (/** @type {Uint8Array} */ bytes) => Buffer.from(bytes).toString("hex");
const secret = (/** @type {number} */ n) => n.toString(16).padStart(64, "0");
const AUX = new Uint8Array(32);
const ROOT_SK = secret(1);
const OTHER_SK = secret(2);
const ROOT = hex(schnorr.getPublicKey(ROOT_SK));
const OTHER = hex(schnorr.getPublicKey(OTHER_SK));
const CREATED_AT = 1_764_600_000;
const NS = "bitportal";
const D = `${NS}:governance:policy:v1`;

/**
 * A policy event. `content` is JSON-encoded unless it is already a string.
 * @param {unknown} content
 * @param {{ createdAt?: number, sk?: string, d?: string, tags?: string[][] }} [options]
 */
function policy(content, { createdAt = CREATED_AT, sk = ROOT_SK, d = D, tags } = {}) {
  const event = {
    pubkey: hex(schnorr.getPublicKey(sk)),
    created_at: createdAt,
    kind: 30078,
    tags: tags ?? [["d", d], ["v", "1"], ["client", "bitgate"], ["scope", "policy"]],
    content: typeof content === "string" ? content : JSON.stringify(content),
  };
  const id = computeEventId(event);
  return { id, ...event, sig: hex(schnorr.sign(id, sk, AUX)) };
}

/**
 * What a reader takes from one event's structure: the normalized policy, or
 * nothing. This is BitGate's own reader, so the vectors cannot drift from it.
 * @param {any} event
 */
export function readPolicyEvent(event) {
  const document = decodePolicy(event);
  if (!document) return { ok: false };
  try {
    return { ok: true, policy: JSON.parse(JSON.stringify(normalizePolicyDefinition(/** @type {any} */ (document)))) };
  } catch {
    return { ok: false };
  }
}

const FEED = { name: "feed", administrativeDeny: { visibility: "hide" } };

export function buildPolicyVectors() {
  const decode = [];
  /** @param {string} name @param {string} note @param {any} event */
  const add = (name, note, event) => decode.push({ name, note, event, expect: readPolicyEvent(event) });

  add("minimal", "id, version and one profile. Every other profile field takes its default; name defaults to id and defaultProfile to the first profile.",
    policy({ id: "bitportal-default", version: "1", profiles: { feed: {} } }));
  add("full-profile", "Every profile field a reader takes.",
    policy({
      id: "bitportal-default",
      name: "BitPortal",
      description: "Hides what the operator blocks; reports blur at 3 and hide spam at 5.",
      version: "2026.12.10",
      defaultProfile: "feed",
      profiles: {
        feed: {
          administrativeDeny: { visibility: "hide", interaction: "deny" },
          viewerBlock: { visibility: "hide" },
          allowlistMiss: { visibility: "restrict" },
          unreadLists: { visibility: "hide", interaction: "deny", transaction: "deny" },
          requireAllowlist: false,
          allowViewerOverride: true,
          exposeEvidence: false,
          bypassHide: false,
          reports: { default: { restrict: 3, requireExplicitAction: 3 }, spam: { hide: 5 } },
          mutes: { default: { downrank: 1, hide: 20 } },
          muteWindowSeconds: 2_592_000,
          actionAxes: { zap: "transaction", reply: "interaction" },
        },
        checkout: {
          administrativeDeny: { visibility: "hide", transaction: "deny" },
          reports: { spam: { transactionDeny: 1 } },
        },
      },
    }));
  add("profile-key-names-it", "A profile with no name takes its key's.", policy({ id: "p", version: "1", profiles: { members: { requireAllowlist: true } } }));
  add("bypass-hide-ceiling", "bypassHide with no ceiling shows a hidden item no more than restricted.",
    policy({ id: "p", version: "1", profiles: { home: { bypassHide: true } } }));
  add("thresholds-lowercased-non-numbers-dropped",
    "Category names are trimmed and lowercased; a threshold that is not a finite number is dropped; fractions round down.",
    policy({ id: "p", version: "1", profiles: { feed: { reports: { " Spam ": { hide: 5.9, restrict: "3", blur: null } } } } }));
  add("unknown-fields-ignored", "Fields a reader doesn't know are ignored, at the top and in a profile, so a later minor addition doesn't refuse the document.",
    policy({ id: "p", version: "1", future: true, profiles: { feed: { ...FEED, future: { x: 1 } } } }));

  add("invalid-effect-refuses-all", "An effect off its axis's ladder refuses the whole document: a policy is never half-read.",
    policy({ id: "p", version: "1", profiles: { feed: { administrativeDeny: { visibility: "vanish" } } } }));
  add("negative-threshold-refuses-all", "A negative threshold refuses the whole document.",
    policy({ id: "p", version: "1", profiles: { feed: { reports: { spam: { hide: -1 } } } } }));
  add("unknown-default-profile", "defaultProfile must name a profile.", policy({ id: "p", version: "1", defaultProfile: "home", profiles: { feed: FEED } }));
  add("no-profiles", "At least one profile.", policy({ id: "p", version: "1", profiles: {} }));
  add("no-id", "id is required.", policy({ version: "1", profiles: { feed: FEED } }));
  add("no-version", "version is required, as a string.", policy({ id: "p", version: 1, profiles: { feed: FEED } }));
  add("bad-action-axis", "actionAxes maps an action to ranking, visibility, interaction or transaction.",
    policy({ id: "p", version: "1", profiles: { feed: { actionAxes: { zap: "wallet" } } } }));
  add("not-json", "Content that doesn't parse is not a policy.", policy("{id:"));
  add("not-an-object", "An array is not a policy.", policy("[1]"));
  add("too-large", "Content over 65,536 characters is refused before parsing.",
    policy({ id: "p", version: "1", description: "x".repeat(65_536), profiles: { feed: FEED } }));
  add("scope-tag-disagrees", "As for every governance document, a scope tag that disagrees with the d refuses the event.",
    policy({ id: "p", version: "1", profiles: { feed: FEED } }, { tags: [["d", D], ["v", "1"], ["scope", "user-deny"]] }));
  add("scope-tag-optional", "The scope, v and client tags may be left out; the d is what names the document.",
    policy({ id: "p", version: "1", profiles: { feed: FEED } }, { tags: [["d", D]] }));

  const at = (/** @type {number} */ seconds) => ({ createdAt: CREATED_AT + seconds });
  const doc = (/** @type {string} */ version) => ({ id: "bitportal-default", version, profiles: { feed: FEED } });
  const v1 = policy(doc("1"));
  const v2 = policy(doc("2"), at(60));
  const brokenNewer = policy("{id:", at(120));
  const forged = { ...policy(doc("forged"), at(300)), sig: "ff".repeat(64) };
  const notRoot = policy(doc("not-root"), { ...at(300), sk: OTHER_SK });
  const otherApp = policy(doc("other-app"), { ...at(300), d: "otherapp:governance:policy:v1" });
  const nextSchema = policy(doc("schema-2"), { ...at(300), d: `${NS}:governance:policy:v2` });
  const tieA = policy(doc("tie-a"), at(60));
  const [low, high] = [v2, tieA].sort((a, b) => (a.id < b.id ? -1 : 1));
  const inForce = (/** @type {any} */ event) => ({ id: "bitportal-default", version: JSON.parse(event.content).version });

  const resolve = [
    { name: "newest-copy-wins", note: "Per d, the root's newest copy is the policy.", events: [v1, v2], expect: inForce(v2) },
    { name: "an-older-copy-never-replaces-a-newer", note: "Read in either order, the newer copy stands.", events: [v2, v1], expect: inForce(v2) },
    { name: "tie-goes-to-the-smaller-id", note: "Same created_at: the lexicographically smaller id wins.", events: [high, low], expect: inForce(low) },
    { name: "malformed-newest-keeps-the-working-policy",
      note: "The newest copy is the policy even when it can't be read: an older copy is not used in its place, and the working policy stays (here none, so the application's own default applies). A reader that had already taken an older copy keeps it.",
      events: [brokenNewer, v1], expect: null },
    { name: "forged-copy-ignored", note: "A copy that fails its signature check is ignored.", events: [v1, forged], expect: inForce(v1) },
    { name: "only-the-root", note: "Another key's policy is not read, however new.", events: [v1, notRoot], expect: inForce(v1) },
    { name: "only-this-namespace", note: "Another application's policy is not read.", events: [v1, otherApp], expect: inForce(v1) },
    { name: "only-v1", note: "A later schema version is not read by a v1 reader.", events: [v1, nextSchema], expect: inForce(v1) },
  ];

  return {
    description:
      "bitgate/1 policy documents (docs/governance-lists.md, \"Policy documents\"). `decode` cases read one event's content (no signature check): `expect.policy` is the normalized policy a reader uses, or `ok: false` when the event is not taken. `resolve` cases give a reader `root` and `namespace`; `expect` is the policy in force ({ id, version }), or null when none is (the application's own default applies). Secret keys 1 and 2 are public test keys.",
    format: "bitgate-policy-vectors/1",
    keys: { root: ROOT, other: OTHER },
    namespace: NS,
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

export function serializePolicyVectors(vectors = buildPolicyVectors()) {
  return `${pretty(vectors)}\n`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const text = serializePolicyVectors();
  if (process.argv.includes("--check")) {
    let current = "";
    try {
      current = readFileSync(POLICY_VECTORS_PATH, "utf8");
    } catch {}
    if (current !== text) {
      console.error(`✗ ${POLICY_VECTORS_PATH} is stale: run node scripts/build-policy-vectors.mjs`);
      process.exit(1);
    }
    console.log("✓ policy vectors are current");
  } else {
    writeFileSync(POLICY_VECTORS_PATH, text);
    console.log(`✓ wrote ${POLICY_VECTORS_PATH}`);
  }
}

// Term lists: hashtags and words an operator blocks (or, for hashtags,
// allows) in the feeds they run.
//
// Asked for BitFeed, which applies an operator's signed lists in every feed.
// The format is the application-wide governance list (canonical.js) with
// three more scopes, carrying the tags NIP-51 mute lists already use:
//
//   topic-deny   `t`     hashtags not shown
//   topic-allow  `t`     hashtags a strict feed is limited to (optional)
//   word-deny    `word`  words or phrases not shown
//
// These are content filters, not targets: they say nothing about a person,
// an event or an address on their own, so BitGate's engine does not evaluate
// them, and the application-wide reader (`decodeContribution`) ignores them.
// The application that matches them against content (BitFeed) owns the
// matching rule. This file owns the wire format and its normalization, held to
// vectors/governance-lists/term-lists.json.

import { CANONICAL_KIND, parseIdentifier } from "./canonical.js";
import { eventFields, getTagValue, getTags, selectReplaceable } from "./replaceable.js";

/**
 * @typedef {import('./replaceable.js').NostrEvent} NostrEvent
 */

/** Each term scope and the tag its entries are carried in. */
export const TERM_SCOPES = Object.freeze({
  "topic-deny": "t",
  "topic-allow": "t",
  "word-deny": "word",
});

/** Longest entry kept, in characters (JavaScript string length), per tag. */
export const TERM_MAX_LENGTH = Object.freeze({ t: 64, word: 100 });

/**
 * Normalize one entry, or return null when it is not one.
 *
 * Both kinds are lowercased with `String.prototype.toLowerCase` (Unicode,
 * locale-independent), never trimmed and never otherwise rewritten. An entry
 * is refused when it is empty, longer than its ceiling, or holds a control
 * character (U+0000–U+001F, U+007F). A hashtag (`t`) is one token: it holds no
 * whitespace and does not start with `#` (NIP-24 writes hashtags without it).
 * A word may be a phrase, with single spaces inside it, but not at either end.
 *
 * @param {"t"|"word"} tag
 * @param {unknown} value
 * @returns {string|null}
 */
export function normalizeTerm(tag, value) {
  if (typeof value !== "string" || value.length === 0 || value.length > TERM_MAX_LENGTH[tag]) {
    return null;
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return null;
  }
  if (tag === "t" && (/\s/.test(value) || value.startsWith("#"))) {
    return null;
  }
  if (tag === "word" && (/^\s|\s$/.test(value) || /\s\s/.test(value) || /[^\S ]/.test(value))) {
    return null;
  }
  return value.toLowerCase();
}

/**
 * @typedef {Object} TermList
 * @property {string} actor - The signer
 * @property {string} namespace
 * @property {"topic-deny"|"topic-allow"|"word-deny"} scope
 * @property {string[]} terms - Normalized, distinct, sorted
 * @property {number} skipped - Entries in the scope's tag that were not terms
 * @property {number} createdAt
 */

/**
 * Read one term list's structure. Signatures are not checked here; use
 * {@link resolveTermLists} for anything that decides what is shown.
 *
 * Returns null for anything that is not a term list: another kind, a `d`
 * outside the application-wide grammar, a scope that is not a term scope, or
 * a `scope` tag that disagrees with the `d` (as for every governance list).
 * Tags other than the scope's own are ignored: a `p` tag in a topic list is
 * not read as anything.
 *
 * @param {unknown} event
 * @returns {TermList|null}
 */
export function decodeTermList(event) {
  const e = /** @type {any} */ (event);
  if (!e || typeof e !== "object" || e.kind !== CANONICAL_KIND || !Array.isArray(e.tags)) {
    return null;
  }
  if (typeof e.pubkey !== "string" || !/^[0-9a-f]{64}$/.test(e.pubkey)) {
    return null;
  }
  const ds = getTags(e, "d");
  if (ds.length !== 1) {
    return null;
  }
  const parsed = parseIdentifier(ds[0][1]);
  if (!parsed || !Object.hasOwn(TERM_SCOPES, parsed.scope) || parsed.version !== "1") {
    return null;
  }
  const scopeTag = getTagValue(e, "scope");
  if (scopeTag && scopeTag !== parsed.scope) {
    return null;
  }
  const scope = /** @type {"topic-deny"|"topic-allow"|"word-deny"} */ (parsed.scope);
  const tag = /** @type {"t"|"word"} */ (TERM_SCOPES[scope]);

  /** @type {Set<string>} */
  const terms = new Set();
  let skipped = 0;
  for (const entry of getTags(e, tag)) {
    const term = normalizeTerm(tag, entry[1]);
    if (term === null) {
      skipped += 1;
    } else {
      terms.add(term);
    }
  }
  return {
    actor: e.pubkey,
    namespace: parsed.namespace,
    scope,
    terms: Array.from(terms).sort(),
    skipped,
    createdAt: Number.isInteger(e.created_at) ? e.created_at : 0,
  };
}

/**
 * Encode a term list as an unsigned event template. Terms are normalized,
 * deduplicated and sorted; one that is not a term throws.
 *
 * @param {Object} list
 * @param {string} list.namespace - No ":"
 * @param {"topic-deny"|"topic-allow"|"word-deny"} list.scope
 * @param {string[]} list.terms
 * @returns {{ kind: number, content: string, tags: string[][] }}
 */
export function encodeTermList({ namespace, scope, terms }) {
  if (typeof namespace !== "string" || !namespace || namespace.includes(":")) {
    throw new TypeError(`Invalid namespace: ${JSON.stringify(namespace)}`);
  }
  if (!Object.hasOwn(TERM_SCOPES, scope)) {
    throw new TypeError(`Not a term scope: ${JSON.stringify(scope)}`);
  }
  const tag = /** @type {"t"|"word"} */ (TERM_SCOPES[scope]);
  const normalized = new Set();
  for (const term of terms ?? []) {
    const value = normalizeTerm(tag, term);
    if (value === null) {
      throw new TypeError(`Not a ${tag === "t" ? "hashtag" : "word"}: ${JSON.stringify(term)}`);
    }
    normalized.add(value);
  }
  return {
    kind: CANONICAL_KIND,
    content: "",
    tags: [
      ["d", `${namespace}:governance:${scope}:v1`],
      ["v", "1"],
      ["client", "bitgate"],
      ["scope", scope],
      ...Array.from(normalized)
        .sort()
        .map((value) => [tag, value]),
    ],
  };
}

/**
 * Read every term list from whatever relays returned, choosing the current
 * copy of each.
 *
 * Signatures are checked before choosing: only copies that pass are
 * candidates, and the newest per signer and `d` is the list (ties to the
 * smallest id). A forged copy that keeps a genuine id and claims to be newer
 * cannot push the genuine list out, and a replaced copy no longer counts.
 * Whose lists count (the operator's key) is the caller's decision.
 *
 * @param {unknown[]} events
 * @param {Object} options
 * @param {(event: NostrEvent) => boolean} options.verify - Required; anything but `true` fails
 * @param {string} [options.namespace] - Read only this application's lists
 * @returns {{ lists: TermList[], dropped: { unverified: number } }}
 * @throws {TypeError} Without a verifier
 */
export function resolveTermLists(events, { verify, namespace } = /** @type {any} */ ({})) {
  if (typeof verify !== "function") {
    throw new TypeError("resolveTermLists needs a signature check: pass { verify }. There is no unverified mode.");
  }
  /** @type {NostrEvent[]} */
  const candidates = [];
  let unverified = 0;
  for (const handed of Array.isArray(events) ? events : []) {
    // A fresh copy, checked and then used: see eventFields.
    const event = eventFields(handed);
    const list = event && decodeTermList(event);
    if (!list || (namespace !== undefined && list.namespace !== namespace)) {
      continue;
    }
    let ok = false;
    try {
      ok = verify(/** @type {NostrEvent} */ (event)) === true;
    } catch {
      ok = false;
    }
    if (ok) {
      candidates.push(/** @type {NostrEvent} */ (event));
    } else {
      unverified += 1;
    }
  }
  const lists = [];
  for (const event of selectReplaceable(candidates).values()) {
    const list = decodeTermList(event);
    if (list) {
      lists.push(list);
    }
  }
  return { lists, dropped: { unverified } };
}

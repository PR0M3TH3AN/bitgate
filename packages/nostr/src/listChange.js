// Changing an operator's list by one entry: the pure core shared by the
// `bitgate lists` command and, later, the portal's admin panel, so both
// produce byte-identical events.
//
// Nothing here signs, fetches or publishes. It names each list, reads the
// entries an event holds by BitGate's own rules, chooses the current copy
// from what relays returned (signatures first), and turns "add this" or
// "remove that" into the next unsigned event, keeping every other tag of the
// current copy as it was.

import { decodeContribution, CANONICAL_KIND } from "./canonical.js";
import { CURATION_SET_KIND, parseCurationSet } from "./curationSets.js";
import { decodeNaddr, normalizePubkeyInput } from "./nip19.js";
import { eventFields, selectLatest } from "./replaceable.js";
import { decodeTermList, normalizeTerm } from "./termLists.js";

/**
 * @typedef {import('./replaceable.js').NostrEvent} NostrEvent
 * @typedef {{ kind: number, content: string, tags: string[][], created_at: number }} ListTemplate
 */

/** An NSWP world announcement's kind. */
const WORLD_KIND = 37300;

/** An NSWP item's kind (NSWP-17). */
const ITEM_KIND = 37303;

/** How far ahead of the reader's clock a copy may be dated and still be chosen. */
export const LIST_MAX_FUTURE_SECONDS = 600;

/**
 * The operator's lists, by the words the command uses.
 *
 * `worlds-allowed` is the host's NSWP-08 curation set (kind 30004, `d` = the
 * namespace, e.g. `bitportal`); every other list is an application-wide
 * governance list, `<namespace><suffix>:governance:<scope>:v1`. The item
 * lists live under the `.items` suffix (`bitportal.items`), one namespace per
 * kind of thing, as BitUnlock's listings do. An address list takes entries of
 * one kind only: worlds 37300, items 37303.
 *
 * `shops` lives in a fixed namespace, `bitunlock.shops`, the one BitUnlock
 * reads, whatever --namespace says.
 *
 * @typedef {{ kind: number, scope: string|null, tag: string, what: string, suffix: string, fixedNamespace?: string, addressKind?: number, noun?: string }} OperatorList
 * @type {Readonly<Record<string, Readonly<OperatorList>>>}
 */
export const OPERATOR_LISTS = Object.freeze({
  "worlds-allowed": Object.freeze({ kind: CURATION_SET_KIND, scope: null, tag: "a", what: "worlds shown", suffix: "", addressKind: WORLD_KIND, noun: "world" }),
  "worlds-blocked": Object.freeze({ kind: CANONICAL_KIND, scope: "address-deny", tag: "a", what: "worlds blocked", suffix: "", addressKind: WORLD_KIND, noun: "world" }),
  "people-allowed": Object.freeze({ kind: CANONICAL_KIND, scope: "user-allow", tag: "p", what: "people allowed", suffix: "" }),
  "people-blocked": Object.freeze({ kind: CANONICAL_KIND, scope: "user-deny", tag: "p", what: "people blocked (their items too)", suffix: "" }),
  "topics-allowed": Object.freeze({ kind: CANONICAL_KIND, scope: "topic-allow", tag: "t", what: "hashtags allowed", suffix: "" }),
  "topics-blocked": Object.freeze({ kind: CANONICAL_KIND, scope: "topic-deny", tag: "t", what: "hashtags blocked", suffix: "" }),
  "words-blocked": Object.freeze({ kind: CANONICAL_KIND, scope: "word-deny", tag: "word", what: "words blocked", suffix: "" }),
  "items-allowed": Object.freeze({ kind: CANONICAL_KIND, scope: "address-allow", tag: "a", what: "items allowed (read only where items are curated)", suffix: ".items", addressKind: ITEM_KIND, noun: "item" }),
  "items-blocked": Object.freeze({ kind: CANONICAL_KIND, scope: "address-deny", tag: "a", what: "items blocked", suffix: ".items", addressKind: ITEM_KIND, noun: "item" }),
  "item-makers-allowed": Object.freeze({ kind: CANONICAL_KIND, scope: "user-allow", tag: "p", what: "item makers allowed (read only where items are curated)", suffix: ".items" }),
  "item-makers-blocked": Object.freeze({ kind: CANONICAL_KIND, scope: "user-deny", tag: "p", what: "item makers blocked", suffix: ".items" }),
  shops: Object.freeze({
    kind: CANONICAL_KIND,
    scope: "address-allow",
    tag: "a",
    what: "worlds that may be shops (paid a share for what is sold in them); it sells and shows nothing by itself",
    suffix: "",
    fixedNamespace: "bitunlock.shops",
    addressKind: WORLD_KIND,
    noun: "world",
  }),
});

/**
 * @param {string} word
 * @returns {Readonly<OperatorList>}
 */
function listOf(word) {
  const list = Object.hasOwn(OPERATOR_LISTS, word) ? OPERATOR_LISTS[word] : undefined;
  if (!list) {
    throw new TypeError(`Not a list: ${JSON.stringify(word)}. Lists: ${Object.keys(OPERATOR_LISTS).join(", ")}`);
  }
  return list;
}

/**
 * Where a list lives: its kind, its exact `d`, and the relay filter for it.
 * @param {string} word
 * @param {{ namespace: string, operator: string }} where
 * @returns {{ kind: number, d: string, filter: { kinds: number[], authors: string[], "#d": string[] } }}
 */
export function operatorListAddress(word, { namespace, operator }) {
  const list = listOf(word);
  if (typeof namespace !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(namespace)) {
    throw new TypeError(`Invalid namespace: ${JSON.stringify(namespace)}`);
  }
  if (typeof operator !== "string" || !/^[0-9a-f]{64}$/.test(operator)) {
    throw new TypeError("The operator must be a 64-character lowercase hex pubkey");
  }
  const d = list.scope ? `${list.fixedNamespace ?? namespace + list.suffix}:governance:${list.scope}:v1` : namespace;
  return { kind: list.kind, d, filter: { kinds: [list.kind], authors: [operator], "#d": [d] } };
}

/**
 * Turn what a person typed into the entry exactly as the list stores it.
 *
 * Worlds and items: a coordinate `<kind>:<hex>:<name>` or an `naddr`, of the
 * list's own kind only (worlds 37300, items 37303); the name is 1 to 128
 * characters with no control characters, kept exactly. People: an npub or
 * hex key. Hashtags and words: BitGate's term rules (`normalizeTerm`).
 *
 * @param {string} word
 * @param {unknown} input
 * @returns {string}
 * @throws {TypeError} When the input is not an entry of that list
 */
export function normalizeListEntry(word, input) {
  const list = listOf(word);
  if (typeof input !== "string" || input.length === 0) {
    throw new TypeError("An entry is needed");
  }
  if (list.tag === "a") {
    let kind;
    let pubkey;
    let identifier;
    if (input.startsWith("naddr1")) {
      const decoded = decodeNaddr(input);
      if (!decoded) {
        throw new TypeError("Not a valid naddr");
      }
      ({ kind, pubkey, identifier } = decoded);
    } else {
      const match = /^(\d+):([0-9a-f]{64}):(.+)$/s.exec(input);
      if (!match) {
        throw new TypeError(`A${list.noun === "item" ? "n item" : " world"} is a coordinate ${list.addressKind}:<64 lowercase hex>:<name>, or an naddr`);
      }
      kind = Number(match[1]);
      pubkey = match[2];
      identifier = match[3];
    }
    if (kind !== list.addressKind) {
      throw new TypeError(`A${list.noun === "item" ? "n item" : " world"} is kind ${list.addressKind}, not ${kind}`);
    }
    if (!isAddressName(identifier)) {
      throw new TypeError(`A${list.noun === "item" ? "n item" : " world"}'s name is 1 to 128 characters with no control characters`);
    }
    return `${list.addressKind}:${pubkey}:${identifier}`;
  }
  if (list.tag === "p") {
    const hex = normalizePubkeyInput(input);
    if (!hex) {
      throw new TypeError("A person is an npub or a 64-character hex key");
    }
    return hex;
  }
  const term = normalizeTerm(/** @type {"t"|"word"} */ (list.tag), input);
  if (term === null) {
    throw new TypeError(
      list.tag === "t"
        ? "A hashtag is one word, up to 64 characters, without # or control characters"
        : "A word or phrase is up to 100 characters, single spaces inside, none at either end",
    );
  }
  return term;
}

/**
 * Whether a world's or item's `d` is one a list holds: 1 to 128 characters
 * (JavaScript string length), no control characters, never trimmed.
 * @param {unknown} identifier
 * @returns {identifier is string}
 */
function isAddressName(identifier) {
  // eslint-disable-next-line no-control-regex
  return typeof identifier === "string" && identifier.length > 0 && identifier.length <= 128 && !/[\u0000-\u001f\u007f]/.test(identifier);
}

/**
 * Whether an event is a readable copy of this list, by BitGate's own readers.
 * @param {string} word
 * @param {unknown} event
 * @returns {boolean}
 */
function isReadable(word, event) {
  const list = listOf(word);
  if (list.kind === CURATION_SET_KIND) {
    return parseCurationSet(event, { requireSigned: true }).valid;
  }
  if (list.tag === "t" || list.tag === "word") {
    return decodeTermList(event) !== null;
  }
  const contribution = decodeContribution(/** @type {NostrEvent} */ (event));
  return contribution !== null && contribution.kind === list.scope;
}

/**
 * The entries an event holds, as stored, each once, in the order written.
 * Values that are not entries of this list are not counted.
 * @param {string} word
 * @param {NostrEvent} event
 * @returns {string[]}
 */
export function readListEntries(word, event) {
  const list = listOf(word);
  /** @type {string[]} */
  const entries = [];
  for (const tag of event.tags ?? []) {
    if (tag[0] !== list.tag) {
      continue;
    }
    const value = entryValue(word, tag[1]);
    if (value !== null && !entries.includes(value)) {
      entries.push(value);
    }
  }
  return entries;
}

/**
 * One stored value, as the list's readers count it, or null.
 * @param {string} word
 * @param {unknown} value
 * @returns {string|null}
 */
function entryValue(word, value) {
  const list = listOf(word);
  if (typeof value !== "string") {
    return null;
  }
  if (list.tag === "a") {
    // Only addresses of the list's own kind count, written back in one form.
    const match = /^(\d+):([0-9a-f]{64}):(.+)$/s.exec(value);
    if (!match || Number(match[1]) !== list.addressKind || !isAddressName(match[3])) {
      return null;
    }
    return `${list.addressKind}:${match[2]}:${match[3]}`;
  }
  if (list.tag === "p") {
    return /^[0-9a-f]{64}$/.test(value) ? value : null;
  }
  return normalizeTerm(/** @type {"t"|"word"} */ (list.tag), value);
}

/**
 * Choose the current copy of a list from whatever relays returned.
 *
 * Candidates are copies of the list's kind, by the operator, with exactly one
 * `d` equal to the list's, whose signature passes. Copies dated more than
 * {@link LIST_MAX_FUTURE_SECONDS} ahead of `now` are set aside and named. The
 * newest of the rest is the current copy (ties to the smallest id); whether
 * it can be read is reported, never guessed.
 *
 * @param {string} word
 * @param {unknown[]} events
 * @param {{ namespace: string, operator: string, verify: (event: NostrEvent) => boolean, now: number }} options
 * @returns {{ current: NostrEvent|null, readable: boolean, entries: string[], futureDated: string[], unverified: number }}
 */
export function chooseCurrentList(word, events, { namespace, operator, verify, now }) {
  if (typeof verify !== "function") {
    throw new TypeError("chooseCurrentList needs a signature check: pass { verify }");
  }
  if (!Number.isInteger(now)) {
    throw new TypeError("now must be an integer number of unix seconds");
  }
  const { kind, d } = operatorListAddress(word, { namespace, operator });
  /** @type {NostrEvent[]} */
  const candidates = [];
  /** @type {string[]} */
  const futureDated = [];
  let unverified = 0;
  const seen = new Set();
  for (const event of Array.isArray(events) ? events : []) {
    // A fresh copy, checked and then used: see eventFields.
    const e = /** @type {any} */ (eventFields(event));
    if (!e || typeof e !== "object" || e.kind !== kind || e.pubkey !== operator || !Array.isArray(e.tags)) {
      continue;
    }
    if (typeof e.id !== "string" || seen.has(e.id) || !Number.isInteger(e.created_at)) {
      continue;
    }
    const ds = e.tags.filter((/** @type {unknown} */ tag) => Array.isArray(tag) && tag[0] === "d");
    if (ds.length !== 1 || ds[0][1] !== d) {
      continue;
    }
    let ok = false;
    try {
      ok = verify(e) === true;
    } catch {
      ok = false;
    }
    if (!ok) {
      unverified += 1;
      continue;
    }
    seen.add(e.id);
    if (e.created_at > now + LIST_MAX_FUTURE_SECONDS) {
      futureDated.push(e.id);
    } else {
      candidates.push(e);
    }
  }
  const current = selectLatest(candidates);
  if (!current) {
    return { current: null, readable: true, entries: [], futureDated, unverified };
  }
  const readable = isReadable(word, current);
  return { current, readable, entries: readable ? readListEntries(word, current) : [], futureDated, unverified };
}

/**
 * Plan one change to a list.
 *
 * With a current copy, the next event keeps every tag of it as it was and
 * adds one entry at the end, or drops every tag holding the entry; its
 * `created_at` is `max(now, current + 1)`, so it replaces the current copy.
 * With none, a new list is started (`d`, and for a governance list its `v`,
 * `client` and `scope` tags; for the curation set a title). The caller
 * decides whether starting one is allowed.
 *
 * @param {NostrEvent|null} current - The current copy, already chosen and readable
 * @param {{ word: string, op: "add"|"remove", entry: string, namespace: string, operator: string, now: number }} change
 * @returns {{ status: "unchanged", before: string[] }
 *   | { status: "changed", template: ListTemplate, before: string[], after: string[], added: string[], removed: string[], created: boolean }}
 */
export function planListChange(current, { word, op, entry, namespace, operator, now }) {
  const list = listOf(word);
  const { kind, d } = operatorListAddress(word, { namespace, operator });
  if (op !== "add" && op !== "remove") {
    throw new TypeError(`op must be "add" or "remove", not ${JSON.stringify(op)}`);
  }
  if (normalizeListEntry(word, entry) !== entry) {
    throw new TypeError("Pass the entry as normalizeListEntry returns it");
  }
  if (!Number.isInteger(now)) {
    throw new TypeError("now must be an integer number of unix seconds");
  }
  if (current && (current.kind !== kind || current.pubkey !== operator)) {
    throw new TypeError("The current copy is not this operator's list");
  }

  const before = current ? readListEntries(word, current) : [];
  const has = before.includes(entry);
  if ((op === "add" && has) || (op === "remove" && !has)) {
    return { status: "unchanged", before };
  }

  /** @type {string[][]} */
  let tags = current ? current.tags.map((tag) => [...tag]) : startingTags(word, { namespace, d });
  if (op === "add") {
    tags.push([list.tag, entry]);
  } else {
    tags = tags.filter((tag) => !(tag[0] === list.tag && entryValue(word, tag[1]) === entry));
  }

  const template = {
    kind,
    content: current ? current.content : "",
    tags,
    created_at: current ? Math.max(now, current.created_at + 1) : now,
  };
  const after = readListEntries(word, /** @type {NostrEvent} */ ({ ...template, id: "", pubkey: operator, sig: "" }));
  return {
    status: "changed",
    template,
    before,
    after,
    added: op === "add" ? [entry] : [],
    removed: op === "remove" ? [entry] : [],
    created: !current,
  };
}

/**
 * The tags a list starts with, before any entry: `d`, and for a governance
 * list its `v`, `client` and `scope`; for the curation set a title and alt.
 * @param {string} word
 * @param {{ namespace: string, d: string }} where
 * @returns {string[][]}
 */
function startingTags(word, { namespace, d }) {
  const list = listOf(word);
  if (list.kind === CURATION_SET_KIND) {
    return [["d", d], ["title", namespace], ["alt", `A list of spatial worlds: ${namespace}`]];
  }
  return [["d", d], ["v", "1"], ["client", "bitgate"], ["scope", /** @type {string} */ (list.scope)]];
}

/**
 * Plan a list started with no entries.
 *
 * A list never published can't be told from one not yet read: both are "not
 * found". An empty list that exists says "read, and nothing on it". So an
 * operator with nobody blocked publishes the deny lists empty, and readers
 * that hold back until the lists are read can go on.
 *
 * The event is exactly what `planListChange` would start a list with, minus
 * the entry: the same tags, empty content, `created_at` = `now`. The caller
 * decides whether starting one is allowed (only where no copy exists).
 *
 * @param {{ word: string, namespace: string, operator: string, now: number }} start
 * @returns {{ status: "changed", template: ListTemplate, before: string[], after: string[], added: string[], removed: string[], created: true }}
 */
export function planNewList({ word, namespace, operator, now }) {
  const { kind, d } = operatorListAddress(word, { namespace, operator });
  if (!Number.isInteger(now)) {
    throw new TypeError("now must be an integer number of unix seconds");
  }
  return {
    status: "changed",
    template: { kind, content: "", tags: startingTags(word, { namespace, d }), created_at: now },
    before: [],
    after: [],
    added: [],
    removed: [],
    created: true,
  };
}

/**
 * The self-check before sending: does the signed event read back, by
 * BitGate's own rules, as exactly the planned list?
 *
 * @param {string} word
 * @param {NostrEvent} handed - The signed event
 * @param {{ after: string[] }} plan
 * @param {{ namespace: string, operator: string, verify: (event: NostrEvent) => boolean }} options
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkPlannedList(word, handed, plan, { namespace, operator, verify }) {
  // A fresh copy, checked and then used: see eventFields.
  const signed = eventFields(handed);
  if (!signed) {
    return { ok: false, reason: "the signed event does not pass its signature check" };
  }
  let verified = false;
  try {
    verified = verify(signed) === true;
  } catch {
    verified = false;
  }
  if (!verified) {
    return { ok: false, reason: "the signed event does not pass its signature check" };
  }
  const chosen = chooseCurrentList(word, [signed], { namespace, operator, verify, now: signed.created_at });
  if (chosen.current?.id !== signed.id || !chosen.readable) {
    return { ok: false, reason: "the signed event does not read back as this list" };
  }
  const got = [...chosen.entries].sort();
  const want = [...plan.after].sort();
  if (got.length !== want.length || got.some((value, index) => value !== want[index])) {
    return { ok: false, reason: "the signed event's entries differ from the planned list" };
  }
  return { ok: true };
}

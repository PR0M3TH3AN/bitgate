// Replaceable-event selection.
//
// Parameterized-replaceable events (kind 30000-39999) are identified by
// (kind, pubkey, d-tag). Only the newest event per coordinate is effective.

/**
 * @typedef {Object} NostrEvent
 * @property {string} id
 * @property {string} pubkey
 * @property {number} kind
 * @property {number} created_at
 * @property {string[][]} tags
 * @property {string} content
 * @property {string} [sig]
 */

/**
 * Read the first value of a tag.
 * @param {NostrEvent} event
 * @param {string} name
 * @returns {string}
 */
export function getTagValue(event, name) {
  for (const tag of event.tags ?? []) {
    if (Array.isArray(tag) && tag[0] === name && typeof tag[1] === "string") {
      return tag[1];
    }
  }
  return "";
}

/**
 * Every value of a repeated tag.
 * @param {NostrEvent} event
 * @param {string} name
 * @returns {string[][]}
 */
export function getTags(event, name) {
  return (event.tags ?? []).filter((tag) => Array.isArray(tag) && tag[0] === name);
}

/**
 * The replaceable coordinate for an event: `kind:pubkey:d`.
 * @param {NostrEvent} event
 * @returns {string}
 */
export function coordinateOf(event) {
  return `${event.kind}:${event.pubkey}:${getTagValue(event, "d")}`;
}

/**
 * Select the effective event for each replaceable coordinate.
 *
 * Newest `created_at` wins. Ties are broken by the lexicographically smallest
 * event id, which is arbitrary but deterministic — without a tiebreak, two
 * relays returning the same two events in different orders would produce
 * different state on different clients.
 *
 * @param {NostrEvent[]} events
 * @returns {Map<string, NostrEvent>} Coordinate to winning event
 */
export function selectReplaceable(events) {
  /** @type {Map<string, NostrEvent>} */
  const winners = new Map();

  for (const event of events ?? []) {
    if (!event || typeof event.kind !== "number") {
      continue;
    }
    const coordinate = coordinateOf(event);
    const current = winners.get(coordinate);

    if (!current) {
      winners.set(coordinate, event);
      continue;
    }

    if (event.created_at > current.created_at) {
      winners.set(coordinate, event);
      continue;
    }

    if (event.created_at === current.created_at && event.id < current.id) {
      winners.set(coordinate, event);
    }
  }

  return winners;
}

/**
 * The single newest event from a list, using the same tiebreak.
 * @param {NostrEvent[]} events
 * @returns {NostrEvent|null}
 */
export function selectLatest(events) {
  let winner = null;
  for (const event of events ?? []) {
    if (!event) {
      continue;
    }
    if (
      !winner ||
      event.created_at > winner.created_at ||
      (event.created_at === winner.created_at && event.id < winner.id)
    ) {
      winner = event;
    }
  }
  return winner;
}

const EVENT_FIELDS = ["id", "pubkey", "created_at", "kind", "tags", "content", "sig"];

/**
 * A fresh plain copy of an event's seven NIP-01 fields, for a signature check.
 *
 * Some verifiers remember their verdict on the object they were handed:
 * nostr-tools' `verifyEvent` stores it under a symbol, and `finalizeEvent`
 * sets it to `true`. A spread copy (`{ ...event, tags }`) carries that symbol,
 * so a copy with a changed field would be believed without its signature
 * being checked again. Every BitGate reader therefore checks this copy, and
 * reads only it afterwards, so the object checked is the object used.
 *
 * Nothing but `id`, `pubkey`, `created_at`, `kind`, `tags`, `content` and
 * `sig` is read; the tag arrays are copied too. A missing field stays
 * missing, so a shape check still refuses it.
 *
 * @param {unknown} event
 * @returns {NostrEvent | null} `null` for anything but an object
 */
export function eventFields(event) {
  if (!event || typeof event !== "object") {
    return null;
  }
  const source = /** @type {Record<string, unknown>} */ (event);
  /** @type {Record<string, unknown>} */
  const copy = {};
  for (const field of EVENT_FIELDS) {
    const value = source[field];
    if (value === undefined) {
      continue;
    }
    copy[field] =
      field === "tags" && Array.isArray(value)
        ? value.map((tag) => (Array.isArray(tag) ? [...tag] : tag))
        : value;
  }
  return /** @type {NostrEvent} */ (/** @type {unknown} */ (copy));
}

/**
 * A key that two copies share only when all seven fields are the same.
 *
 * Copies of one event arrive from several relays. Setting repeats aside by id
 * alone would let a tampered copy that kept the genuine id, arriving first,
 * push the genuine one out before either was checked. With this key a copy
 * that differs in any field is kept, and checked on its own.
 *
 * @param {unknown} event
 * @returns {string | null} `null` for anything but an object
 */
export function eventCopyKey(event) {
  const fresh = eventFields(event);
  return fresh ? JSON.stringify(fresh) : null;
}

/**
 * @typedef {(event: NostrEvent) => boolean | Promise<boolean>} SignatureVerifier
 */

/**
 * Filter events through an injected signature verifier.
 *
 * Verification is injected rather than implemented here: signature checking
 * needs a crypto library, and forcing one into this package would make it
 * unusable in environments that already have their own.
 *
 * Each event is checked, and returned, as a fresh copy of its seven fields
 * (`eventFields`), never as the object handed in.
 *
 * @param {NostrEvent[]} events
 * @param {SignatureVerifier} [verify]
 * @returns {Promise<NostrEvent[]>}
 */
export async function verifyEvents(events, verify) {
  if (typeof verify !== "function") {
    return [...(events ?? [])];
  }

  /** @type {NostrEvent[]} */
  const verified = [];
  /** Verdicts in this call, by copy: the same copy from four relays is checked once. */
  /** @type {Map<string, boolean>} */
  const verdicts = new Map();
  for (const event of events ?? []) {
    const fresh = eventFields(event);
    if (!fresh) {
      continue;
    }
    const key = JSON.stringify(fresh);
    let ok = verdicts.get(key);
    if (ok === undefined) {
      try {
        ok = (await verify(fresh)) === true;
      } catch {
        // A verifier that throws is treated as a rejection, never as a pass.
        ok = false;
      }
      verdicts.set(key, ok);
    }
    if (ok) {
      verified.push(fresh);
    }
  }
  return verified;
}

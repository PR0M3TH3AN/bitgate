// Which of the operator's lists are read, from one lists response.
//
// Pure: nothing here fetches, logs, reads a clock or touches storage. The
// caller counts the relays that answered (`relaysAnswered`), keeps the lists
// earlier reads found known empty (`knownEmpty`), and logs the lines
// `knownEmptyNotices` returns. The input names are BitFeed's (its
// `resolveAccess`), so an application passes the same facts to both.

import { CANONICAL_KIND, canonicalIdentifier, decodeContribution } from "./canonical.js";
import { LEGACY_IDENTIFIERS, LEGACY_KIND, decodeLegacyList } from "./legacy.js";
import { LIST_MAX_FUTURE_SECONDS } from "./listChange.js";
import { encodeNpub } from "./nip19.js";

/**
 * @typedef {import('./replaceable.js').NostrEvent} NostrEvent
 */

/**
 * The operator's lists that can hold something while unread: the three deny
 * lists, and the three allow lists (which hold only in allowlist mode).
 */
export const LIST_KINDS = Object.freeze([
  "user-deny",
  "event-deny",
  "address-deny",
  "user-allow",
  "event-allow",
  "address-allow",
]);

/** The deny lists: the ones that can hide something. */
export const DENY_LIST_KINDS = Object.freeze(["user-deny", "event-deny", "address-deny"]);

/**
 * @typedef {Object} ListReadRow
 * @property {string} list - The list kind, e.g. `user-deny`
 * @property {string} signer - The operator key it is signed by (64 hex)
 * @property {string} d - Its canonical `d`
 * @property {"ok" | "empty" | "known_empty" | "not_found" | "unreadable"} status
 *   - `ok` / `empty`: the newest copy is good, with entries or none.
 *   - `known_empty`: no copy came back, and two or more relays answered
 *     (`relaysAnswered`) or an earlier read found it known empty (`knownEmpty`).
 *   - `not_found`: no copy came back and it isn't known empty, or every copy
 *     is dated ahead.
 *   - `unreadable`: the newest copy is signed by the operator but its content
 *     can't be parsed. An older copy is not used in its place.
 *
 *   A copy that fails the signature check is not a copy at all: it is dropped
 *   before anything else (choosing the newest, "dated ahead", "unreadable"),
 *   so a copy the operator didn't sign can never hold a list.
 * @property {string[]} futureDated - Ids of copies dated more than ten minutes
 *   ahead. Any one holds the list, whatever its status.
 */

/**
 * @typedef {Object} ListsRead
 * @property {string} signer
 * @property {ListReadRow[]} lists
 * @property {Set<string>} unread - The list kinds not read
 * @property {number} [relaysAnswered] - As given
 * @property {string[]} [knownEmpty] - The `"<signer-hex>:<d>"` pairs known
 *   empty now, sorted: what to save and pass back next time. Present when
 *   `relaysAnswered` or `knownEmpty` was given.
 */

/**
 * Which list an event claims to be a copy of, from its kind and `d` alone: a
 * copy that fails to verify or decode still names its list.
 * @param {any} event
 * @param {string} namespace
 * @returns {string | undefined}
 */
export function listKindOf(event, namespace) {
  const d = Array.isArray(event?.tags) ? event.tags.find((/** @type {any} */ tag) => tag?.[0] === "d")?.[1] : undefined;
  if (typeof d !== "string") return undefined;
  if (event.kind === CANONICAL_KIND) {
    return LIST_KINDS.find((kind) => canonicalIdentifier(namespace, kind) === d);
  }
  if (event.kind === LEGACY_KIND) {
    const kind = /** @type {Record<string, string>} */ (LEGACY_IDENTIFIERS)[d];
    return kind && LIST_KINDS.includes(kind) ? kind : undefined;
  }
  return undefined;
}

/**
 * Whether a row counts as read: `ok`, `empty` or `known_empty`, with no copy
 * dated ahead waiting to replace it.
 * @param {Pick<ListReadRow, "status" | "futureDated"> | undefined} row
 */
export function isListRead(row) {
  return (
    row !== undefined &&
    (row.status === "ok" || row.status === "empty" || row.status === "known_empty") &&
    row.futureDated.length === 0
  );
}

/**
 * Read the operator's lists from one lists response.
 *
 * @param {NostrEvent[]} events - Every copy the relays returned, checked or not
 * @param {Object} options
 * @param {string} options.signer - The operator key (64 lowercase hex)
 * @param {string} options.namespace - The lists' namespace
 * @param {number} options.now - Unix seconds
 * @param {(event: NostrEvent) => boolean} options.isVerified - Whether a copy's
 *   signature checked out. Required: a copy nobody checked is not the list.
 *   A copy that fails it is ignored, as if no relay had sent it. Pass
 *   `() => true` only for events you checked yourself.
 * @param {number} [options.relaysAnswered] - How many relays sent EOSE for the
 *   lists request. With 2 or more, a list no relay had is `known_empty`.
 * @param {readonly string[]} [options.knownEmpty] - `"<signer-hex>:<d>"` pairs
 *   saved from earlier reads. A list here with no copy found is `known_empty`
 *   however many relays answered; a copy, once found, is the list instead; a
 *   copy dated ahead holds even over one. Malformed entries are ignored.
 * @returns {ListsRead}
 */
export function resolveListsRead(events, options) {
  const { signer, namespace, now, isVerified, relaysAnswered, knownEmpty } = options ?? /** @type {any} */ ({});
  if (typeof signer !== "string" || !/^[0-9a-f]{64}$/.test(signer)) {
    throw new TypeError("resolveListsRead needs the operator key, 64 lowercase hex, as signer");
  }
  if (typeof isVerified !== "function") {
    throw new TypeError("resolveListsRead needs isVerified; pass () => true only for events you checked yourself");
  }
  if (relaysAnswered !== undefined && !(Number.isInteger(relaysAnswered) && relaysAnswered >= 0)) {
    throw new TypeError("relaysAnswered must be a whole number of relays, 0 or more");
  }
  if (knownEmpty !== undefined && !Array.isArray(knownEmpty)) {
    throw new TypeError('knownEmpty must be an array of "<signer-hex>:<d>" strings');
  }
  const saved = new Set(
    (knownEmpty ?? []).filter((/** @type {unknown} */ entry) => typeof entry === "string" && /^[0-9a-f]{64}:[\s\S]+$/.test(entry)),
  );

  /** @type {Map<string, NostrEvent[]>} */
  const copies = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.pubkey !== signer) continue;
    const kind = listKindOf(event, namespace);
    if (!kind) continue;
    // A copy the operator didn't sign isn't a copy. Dropped here, before the
    // newest is chosen and before "dated ahead" or "unreadable" is decided.
    if (isVerified(event) !== true) continue;
    copies.set(kind, [...(copies.get(kind) ?? []), event]);
  }

  /** @type {ListReadRow[]} */
  const lists = LIST_KINDS.map((kind) => {
    const d = canonicalIdentifier(namespace, kind);
    const all = copies.get(kind) ?? [];
    const ahead = all.filter((event) => Number(event.created_at) > now + LIST_MAX_FUTURE_SECONDS);
    const current = all
      .filter((event) => !ahead.includes(event))
      .sort((a, b) => Number(b.created_at) - Number(a.created_at) || String(a.id).localeCompare(String(b.id)));
    const futureDated = ahead.map((event) => String(event.id));
    const newest = current[0];
    if (newest) {
      const decoded = newest.kind === LEGACY_KIND ? decodeLegacyList(newest) : decodeContribution(newest);
      if (!decoded) return { list: kind, signer, d, status: "unreadable", futureDated };
      return { list: kind, signer, d, status: decoded.targets.length ? "ok" : "empty", futureDated };
    }
    // A copy dated ahead is a list the operator did publish: never known empty.
    const empty = futureDated.length === 0 && ((relaysAnswered ?? 0) >= 2 || saved.has(`${signer}:${d}`));
    return { list: kind, signer, d, status: empty ? "known_empty" : "not_found", futureDated };
  });

  /** @type {ListsRead} */
  const result = {
    signer,
    lists,
    unread: new Set(lists.filter((row) => !isListRead(row)).map((row) => row.list)),
  };
  if (relaysAnswered !== undefined) result.relaysAnswered = relaysAnswered;
  if (relaysAnswered !== undefined || knownEmpty !== undefined) {
    result.knownEmpty = lists
      .filter((row) => row.status === "known_empty")
      .map((row) => `${row.signer}:${row.d}`)
      .sort();
  }
  return result;
}

/**
 * The console lines a read calls for, for the application to log once each.
 * Pure: it returns them and logs nothing.
 *
 * - When a block list is known empty, one line for the operator, worded as
 *   BitFeed words it: "No block list published for npub… (2 relays
 *   answered); showing everyone. Publish one with `bitgate lists new`.". When
 *   it is known empty only from a saved `knownEmpty` pair
 *   (fewer than two relays answered this time), the parenthesis reads "(known
 *   from an earlier load)" instead.
 * - When the read was given neither `relaysAnswered` nor `knownEmpty` and a
 *   block list is unread: why strangers stay held.
 *
 * @param {ListsRead} read
 * @returns {string[]}
 */
export function knownEmptyNotices(read) {
  /** @type {string[]} */
  const lines = [];
  const deny = read.lists.filter((row) => DENY_LIST_KINDS.includes(row.list));
  if (deny.some((row) => row.status === "known_empty")) {
    const answered = read.relaysAnswered ?? 0;
    // A count shows only when it made the list known empty, so it is always
    // two or more: "relays". One answer never does; a saved pair is said so.
    const how = answered >= 2 ? `${answered} relays answered` : "known from an earlier load";
    lines.push(
      `No block list published for ${encodeNpub(read.signer)} (${how}); showing everyone. ` +
        "Publish one with `bitgate lists new`.",
    );
  }
  if (read.relaysAnswered === undefined && read.knownEmpty === undefined && deny.some((row) => !isListRead(row))) {
    lines.push(
      "resolveListsRead was given neither relaysAnswered nor knownEmpty, so a block list no relay had stays unread: " +
        `strangers stay held until ${encodeNpub(read.signer)} publishes one.`,
    );
  }
  return lines;
}

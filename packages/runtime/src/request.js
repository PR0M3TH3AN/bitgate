// What `evaluate({ item, action, viewer })` judges.
//
// An item is a target, a signed Nostr event, or a key or link as a string. An
// event is judged as its note and its author and, for an addressable kind, its
// address too; the decisions are combined by the ladder maximum per axis, as
// an adapter combines an object's targets.

import { createUserTarget, getTargetKey, isValidTarget, normalizeAddress } from "@bitgate/core";
import { decodeNaddr, decodeNote, decodeNpub } from "@bitgate/nostr";

/** @typedef {import('@bitgate/core').GovernanceTarget} GovernanceTarget */

const HEX64 = /^[0-9a-f]{64}$/i;

/**
 * @param {unknown} value
 * @returns {value is { id: string, pubkey: string, kind: number, tags?: unknown }}
 */
function isEventShaped(value) {
  const event = /** @type {any} */ (value);
  return (
    typeof event.id === "string" &&
    HEX64.test(event.id) &&
    typeof event.pubkey === "string" &&
    HEX64.test(event.pubkey) &&
    Number.isInteger(event.kind)
  );
}

/**
 * The targets an item stands for.
 *
 * - a target `{ type: "user" | "event" | "address", … }`: itself;
 * - a Nostr event: its note (with its author), its author, and for kinds
 *   30000–39999 with a non-empty `d` tag its address;
 * - a string: a hex key or npub (a person), a note1 (a note), or an naddr
 *   (an address).
 *
 * The event's signature is not checked here: BitGate judges the item as given.
 *
 * @param {unknown} item
 * @returns {GovernanceTarget[]}
 * @throws {TypeError} When the item is none of these
 */
export function itemTargets(item) {
  if (typeof item === "string") {
    const text = item.trim();
    if (HEX64.test(text)) {
      return [/** @type {GovernanceTarget} */ (createUserTarget(text))];
    }
    if (text.startsWith("npub1")) {
      const pubkey = decodeNpub(text);
      if (pubkey) return [{ type: "user", pubkey }];
    } else if (text.startsWith("note1")) {
      const id = decodeNote(text);
      if (id) return [{ type: "event", id }];
    } else if (text.startsWith("naddr1")) {
      const decoded = decodeNaddr(text);
      const address = decoded && normalizeAddress(decoded.kind, decoded.pubkey, decoded.identifier);
      if (address) return [address];
    }
    throw new TypeError("An item string is a hex key, an npub, a note1 or an naddr");
  }

  if (item === null || typeof item !== "object" || Array.isArray(item)) {
    throw new TypeError("An item is a target, a Nostr event, or a key or link as a string");
  }

  if ("type" in item) {
    if (!isValidTarget(item)) {
      throw new TypeError(`Not a valid target: ${JSON.stringify(item)}`);
    }
    return [/** @type {GovernanceTarget} */ (item)];
  }

  if (isEventShaped(item)) {
    const id = item.id.toLowerCase();
    const pubkey = item.pubkey.toLowerCase();
    /** @type {GovernanceTarget[]} */
    const targets = [
      { type: "event", id, author: pubkey, kind: item.kind },
      { type: "user", pubkey },
    ];
    if (item.kind >= 30000 && item.kind < 40000 && Array.isArray(item.tags)) {
      const d = item.tags.find((tag) => Array.isArray(tag) && tag[0] === "d");
      const address = typeof d?.[1] === "string" ? normalizeAddress(item.kind, pubkey, d[1]) : null;
      if (address) targets.push(address);
    }
    return targets;
  }

  throw new TypeError("An item object is a target ({ type, … }) or a Nostr event ({ id, pubkey, kind, … })");
}

/**
 * A stable key for an item's targets, for caching.
 * @param {GovernanceTarget[]} targets
 * @returns {string}
 */
export function itemKey(targets) {
  return targets.map(getTargetKey).join(",");
}

// BitViewer v1: the one viewer object BitGate and BitFeed both take.
//
// The shape is agreed with BitFeed, whose docs/nostr.md holds the reference
// (https://github.com/PR0M3TH3AN/bitfeed/blob/main/docs/nostr.md). Every field
// is a string or an array of strings. A missing field means "not known", and
// may be filled from elsewhere (a cache, a relay); an empty array means "known
// to be empty", and wins.
//
// `session` is carried with the object and never read here: not checked, not
// copied, not logged, not stored, not sent.

import { normalizeEventIdInput, normalizePubkeyInput } from "@bitgate/nostr";

/**
 * @typedef {Object} BitViewerMutes
 * @property {string[]} [pubkeys]
 * @property {string[]} [hashtags]
 * @property {string[]} [events]
 * @property {string[]} [words]
 */

/**
 * @typedef {Object} BitViewer
 * @property {string} [pubkey] - The viewer's key, hex or npub
 * @property {string[]} [relays]
 * @property {string[]} [follows] - Keys, hex or npub
 * @property {string[]} [interests]
 * @property {BitViewerMutes} [mutes]
 * @property {unknown} [session] - Carried; never read by BitGate
 */

/**
 * The fields of a BitViewer that BitGate uses, normalized. A field that was
 * missing stays `undefined`, so the caller can tell "not known" from "empty".
 *
 * @typedef {Object} ReadViewer
 * @property {string} pubkey - Lowercase hex, or "" for no viewer
 * @property {string[] | undefined} relays
 * @property {string[] | undefined} follows - Lowercase hex; entries that are not keys are dropped
 * @property {string[] | undefined} interests
 * @property {{ pubkeys: string[] | undefined, hashtags: string[] | undefined, events: string[] | undefined, words: string[] | undefined }} mutes
 */

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {string[] | undefined}
 */
function stringsOrUnknown(value, name) {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new TypeError(`viewer.${name} must be an array of strings`);
  }
  return [...value];
}

/**
 * @param {string[] | undefined} values
 * @param {(value: string) => string} normalize
 * @returns {string[] | undefined}
 */
function keep(values, normalize) {
  if (values === undefined) {
    return undefined;
  }
  return [...new Set(values.map(normalize).filter(Boolean))];
}

/**
 * Read a BitViewer v1 object.
 *
 * @param {BitViewer} viewer
 * @returns {ReadViewer}
 * @throws {TypeError} When the object or one of its fields has the wrong type,
 *   or `pubkey` is given but is not a key
 */
export function readViewer(viewer) {
  if (viewer === null || typeof viewer !== "object" || Array.isArray(viewer)) {
    throw new TypeError("A viewer is an object");
  }

  let pubkey = "";
  if (viewer.pubkey !== undefined) {
    if (typeof viewer.pubkey !== "string") {
      throw new TypeError("viewer.pubkey must be a string");
    }
    pubkey = normalizePubkeyInput(viewer.pubkey);
    if (!pubkey) {
      throw new TypeError("viewer.pubkey is not a key (hex or npub)");
    }
  }

  const mutes = viewer.mutes;
  if (mutes !== undefined && (mutes === null || typeof mutes !== "object" || Array.isArray(mutes))) {
    throw new TypeError("viewer.mutes must be an object");
  }

  return {
    pubkey,
    relays: stringsOrUnknown(viewer.relays, "relays"),
    follows: keep(stringsOrUnknown(viewer.follows, "follows"), normalizePubkeyInput),
    interests: stringsOrUnknown(viewer.interests, "interests"),
    mutes: {
      pubkeys: keep(stringsOrUnknown(mutes?.pubkeys, "mutes.pubkeys"), normalizePubkeyInput),
      hashtags: stringsOrUnknown(mutes?.hashtags, "mutes.hashtags"),
      events: keep(stringsOrUnknown(mutes?.events, "mutes.events"), normalizeEventIdInput),
      words: stringsOrUnknown(mutes?.words, "mutes.words"),
    },
  };
}

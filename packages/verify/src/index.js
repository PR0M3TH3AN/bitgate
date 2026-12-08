// NIP-01 event signature verification.
//
// Optional by design. The rest of BitGate carries no crypto dependency so it
// can run anywhere and be audited without one; this package exists so that
// "supply your own verifier" is not the only path to a secure deployment.
//
// Verification here means two things, and both matter:
//
//   1. The event id is the hash of the event's own contents. Without this an
//      attacker could sign one id and attach it to different content.
//   2. The signature is valid for that id under the claimed pubkey.
//
// Checking only the signature would let a forged event pass by reusing a real
// signature over an unrelated id.

import { schnorr } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";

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

const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_128 = /^[0-9a-f]{128}$/;

const encoder = new TextEncoder();

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function toHex(bytes) {
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Compute an event id per NIP-01.
 *
 * The id is the SHA-256 of the compact JSON serialization of
 * `[0, pubkey, created_at, kind, tags, content]`. `JSON.stringify` already
 * produces the required form: no whitespace, and the same escaping rules the
 * spec lists.
 *
 * @param {Pick<NostrEvent, "pubkey"|"created_at"|"kind"> & Partial<Pick<NostrEvent, "tags"|"content">>} event
 * @returns {string} Lowercase hex digest
 */
export function computeEventId(event) {
  const serialized = JSON.stringify([
    0,
    event.pubkey,
    event.created_at,
    event.kind,
    event.tags ?? [],
    event.content ?? "",
  ]);
  return toHex(sha256(encoder.encode(serialized)));
}

/**
 * Whether an event is structurally capable of being verified.
 *
 * Checked before any crypto so that malformed input is a cheap `false` rather
 * than an exception from deep inside a curve implementation.
 *
 * @param {unknown} event
 * @returns {event is NostrEvent}
 */
export function isVerifiable(event) {
  if (!event || typeof event !== "object") {
    return false;
  }
  const candidate = /** @type {any} */ (event);
  return (
    typeof candidate.id === "string" &&
    HEX_64.test(candidate.id) &&
    typeof candidate.pubkey === "string" &&
    HEX_64.test(candidate.pubkey) &&
    typeof candidate.sig === "string" &&
    HEX_128.test(candidate.sig) &&
    typeof candidate.kind === "number" &&
    typeof candidate.created_at === "number" &&
    typeof candidate.content === "string" &&
    Array.isArray(candidate.tags)
  );
}

/**
 * Verify one event.
 *
 * Never throws: a malformed event, a bad hex string, or a curve error are all
 * "not verified". A verifier that throws would be a denial-of-service vector,
 * since a single hostile event would break the whole ingestion batch.
 *
 * A signature found good is remembered (up to `VERIFIED_SIGNATURE_LIMIT`), so
 * the same event from another relay, or on a re-read, costs a hash rather
 * than a schnorr check. The id is still recomputed from the content every
 * time.
 *
 * @param {NostrEvent} event
 * @returns {boolean}
 */
export function verifyEvent(event) {
  if (!isVerifiable(event)) {
    return false;
  }

  try {
    // Bind the signature to the content, not merely to the claimed id.
    // Recomputed on every call, remembered or not: a copy with any field
    // changed has a different id, so it is never mistaken for one checked
    // before.
    if (computeEventId(event) !== event.id) {
      return false;
    }
    const key = event.id + event.pubkey + event.sig;
    if (goodSignatures.has(key)) {
      // Most recently used goes last, so the oldest unused is dropped first.
      goodSignatures.delete(key);
      goodSignatures.add(key);
      return true;
    }
    const ok = schnorr.verify(/** @type {string} */ (event.sig), event.id, event.pubkey);
    if (ok === true) {
      remember(key);
    }
    return ok === true;
  } catch {
    return false;
  }
}

/**
 * Signatures already found good, as id + pubkey + sig.
 *
 * The same event comes from several relays, and again on every re-read; a
 * schnorr check costs milliseconds, more on a phone. A schnorr verdict
 * depends on the id, the pubkey and the signature alone, and the id is
 * recomputed from the content before this is consulted, so a remembered
 * `true` is exactly the answer a fresh check would give. Only good results
 * are kept: a bad one is checked again, and costs the same as before.
 */
const goodSignatures = new Set();

/** How many good signatures are remembered; the oldest unused go first. */
export const VERIFIED_SIGNATURE_LIMIT = 4_096;

/** @param {string} key */
function remember(key) {
  goodSignatures.add(key);
  if (goodSignatures.size > VERIFIED_SIGNATURE_LIMIT) {
    const oldest = goodSignatures.values().next().value;
    if (oldest !== undefined) {
      goodSignatures.delete(oldest);
    }
  }
}

/**
 * Forget every signature remembered as good, so the next check of each runs
 * in full. For tests and timing trials; nothing else needs it.
 */
export function forgetVerifiedSignatures() {
  goodSignatures.clear();
}

/**
 * Build a verifier for `createBitGate({ verifySignature })`.
 *
 * @param {Object} [options]
 * @param {number} [options.maxFutureSeconds] - Reject events dated further ahead
 *   than this. A far-future `created_at` wins replaceable-event selection
 *   forever, pinning stale state in place; the signature is valid, so only a
 *   clock check catches it. Set 0 to disable.
 * @param {() => number} [options.now] - Injected clock, unix seconds
 * @returns {(event: NostrEvent) => boolean}
 */
export function createVerifier({ maxFutureSeconds = 900, now } = {}) {
  const clock = now ?? (() => Math.floor(Date.now() / 1000));

  return (event) => {
    if (!verifyEvent(event)) {
      return false;
    }
    if (maxFutureSeconds > 0 && event.created_at > clock() + maxFutureSeconds) {
      return false;
    }
    return true;
  };
}

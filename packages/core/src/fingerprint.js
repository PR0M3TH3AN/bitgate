// Snapshot fingerprints for Nostr Governance
//
// Fingerprints answer one question: "is this the same input as last time?"
// They drive cache invalidation and let a mismatch record point at which
// snapshot produced a decision. They are not a security primitive — a
// fingerprint collision misses a cache invalidation, it does not grant
// authority — so a fast pure-JS hash is used instead of WebCrypto, which would
// force the whole evaluation path to become async.

/**
 * Canonical JSON: object keys sorted at every depth, so two structurally equal
 * values always serialize to the same string.
 * @param {unknown} value
 * @param {{ has(value: object): boolean, add(value: object): unknown }} [seen] - Internal, for cycle detection across recursion
 * @returns {string}
 */
export function canonicalStringify(value, seen) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }

  // Cycle guard: a caller could hand us a snapshot fragment that references
  // itself, and unguarded recursion is a stack-overflow DoS rather than a
  // wrong answer. A repeated object serializes as a sentinel — fingerprints
  // only need to be stable and collision-resistant, not reversible.
  const visited = seen ?? new WeakSet();
  if (visited.has(value)) {
    return '"[cycle]"';
  }
  visited.add(value);

  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalStringify(entry, visited)).join(",")}]`;
  }

  if (value instanceof Set) {
    return `[${Array.from(value).map(String).sort().map((entry) => JSON.stringify(entry)).join(",")}]`;
  }

  if (value instanceof Map) {
    const entries = Array.from(value.entries())
      .map(([key, entry]) => [String(key), entry])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalStringify(entry, visited)}`).join(",")}}`;
  }

  const keys = Object.keys(/** @type {Record<string, unknown>} */ (value)).sort();
  const parts = [];
  for (const key of keys) {
    const entry = /** @type {Record<string, unknown>} */ (value)[key];
    if (entry === undefined) {
      continue;
    }
    parts.push(`${JSON.stringify(key)}:${canonicalStringify(entry, visited)}`);
  }
  return `{${parts.join(",")}}`;
}

/**
 * FNV-1a over 32 bits, run twice with different offsets to widen the digest to
 * 64 bits and keep accidental collisions unlikely for realistic snapshot counts.
 * @param {string} input
 * @returns {string} 16-character lowercase hex digest
 */
export function hashString(input) {
  return digest(hashFrom(input));
}

/**
 * The hash's running state after `input`, continuing from `from`: hashing a
 * string in two pieces gives the same state as hashing it whole.
 * @typedef {{ high: number, low: number, length: number }} HashState
 * @param {string} input
 * @param {HashState} [from]
 * @returns {HashState}
 */
function hashFrom(input, from = { high: 0x811c9dc5, low: 0x01000193, length: 0 }) {
  let { high, low } = from;
  const offset = from.length;
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    high ^= code;
    high = Math.imul(high, 0x01000193) >>> 0;
    low ^= code + offset + index;
    low = Math.imul(low, 0x85ebca6b) >>> 0;
  }
  return { high, low, length: offset + input.length };
}

/** @param {HashState} state */
const digest = (state) => state.high.toString(16).padStart(8, "0") + state.low.toString(16).padStart(8, "0");

/**
 * Fingerprint any value.
 * @param {unknown} value
 * @returns {string}
 */
export function fingerprint(value) {
  return hashString(canonicalStringify(value));
}

/**
 * Fingerprint the parts of a governance snapshot that can change a decision.
 *
 * Deliberately excludes evaluation time and viewer identity: those belong to
 * the evaluation, not the snapshot, and including them would defeat caching.
 *
 * @param {Object} snapshot
 * @param {unknown} [snapshot.authority]
 * @param {unknown} [snapshot.admin]
 * @param {unknown} [snapshot.reports]
 * @param {unknown} [snapshot.trustedMutes]
 * @param {unknown} [snapshot.overrides]
 * @param {unknown} [snapshot.policy]
 * @returns {string}
 */
export function snapshotFingerprint(snapshot) {
  return fingerprint({
    authority: snapshot.authority ?? null,
    admin: snapshot.admin ?? null,
    reports: snapshot.reports ?? null,
    trustedMutes: snapshot.trustedMutes ?? null,
    overrides: snapshot.overrides ?? null,
    policy: snapshot.policy ?? null,
  });
}

/**
 * {@link snapshotFingerprint}, for a caller that fingerprints snapshot after
 * snapshot where the operator's lists rarely change and reports often do.
 *
 * The lists (`admin`, `authority`) come first in the canonical string, so the
 * hash's state after them is kept and reused while the same two objects come
 * back: a report then costs the reports, not a 20,000-entry list. The value is
 * exactly {@link snapshotFingerprint}'s, provided an `admin` or `authority`
 * object is not changed in place once passed (pass a new object instead, as
 * the runtime's stores do).
 *
 * @returns {(snapshot: Parameters<typeof snapshotFingerprint>[0]) => string}
 */
export function createSnapshotFingerprinter() {
  /** @type {{ admin: unknown, authority: unknown, state: HashState, seen: WeakSet<object> } | null} */
  let lists = null;
  return (snapshot) => {
    const admin = snapshot.admin ?? null;
    const authority = snapshot.authority ?? null;
    if (!lists || lists.admin !== admin || lists.authority !== authority) {
      // One `seen` across the parts, as canonicalStringify of the whole
      // snapshot would have: an object shared between parts serializes the
      // same way here.
      const seen = new WeakSet();
      const head = `{"admin":${canonicalStringify(admin, seen)},"authority":${canonicalStringify(authority, seen)},`;
      lists = { admin, authority, state: hashFrom(head), seen };
    }
    const kept = lists.seen;
    const local = new WeakSet();
    const seen = { has: (/** @type {object} */ value) => kept.has(value) || local.has(value), add: (/** @type {object} */ value) => local.add(value) };
    const rest = ["overrides", "policy", "reports", "trustedMutes"]
      .map((key) => `${JSON.stringify(key)}:${canonicalStringify(/** @type {Record<string, unknown>} */ (snapshot)[key] ?? null, seen)}`)
      .join(",");
    return digest(hashFrom(`${rest}}`, lists.state));
  };
}

/**
 * Finished decisions for `evaluate({ item, … })` requests. A request's key is
 * the JSON array `[profile, action, ...targetKeys]` ({@link requestKey}), so
 * it names the targets the decision read, unambiguously whatever a d tag
 * holds, and a change that names the
 * targets it touches (a report, a mute list, an override) drops only the
 * decisions that read one of them, instead of every decision in the cache.
 *
 * No index is kept: a drop scans the keys, which costs a few microseconds per
 * thousand decisions and no memory per decision. Oldest-first eviction past
 * `limit`, as the runtime's other decision cache.
 */
/**
 * @param {string} profile - "" for the action's own or the default
 * @param {string} action
 * @param {string[]} targetKeys
 */
export const requestKey = (profile, action, targetKeys) => JSON.stringify([profile, action, ...targetKeys]);

export class RequestDecisions {
  /** @param {number} limit */
  constructor(limit) {
    this.limit = limit;
    /** @type {Map<string, any>} Request key ({@link requestKey}) to decision */
    this.decisions = new Map();
  }

  get size() {
    return this.decisions.size;
  }

  /** @param {string} key */
  get(key) {
    return this.decisions.get(key);
  }

  /**
   * @param {string} key - From {@link requestKey}
   * @param {any} decision
   */
  set(key, decision) {
    this.decisions.set(key, decision);
    if (this.decisions.size > this.limit) {
      const oldest = this.decisions.keys().next().value;
      if (oldest !== undefined) this.decisions.delete(oldest);
    }
  }

  /**
   * Drop every decision that read one of these targets.
   * @param {Set<string>} targetKeys
   */
  drop(targetKeys) {
    if (targetKeys.size === 0) return;
    // A few targets: a substring test for each one's JSON string, which a
    // key that read it always contains. It can over-match (a profile or
    // action spelled like a target key), and an over-match only drops a
    // decision that is then recomputed. Many targets: parse each key.
    const few = targetKeys.size <= 4 ? [...targetKeys].map((targetKey) => JSON.stringify(targetKey)) : null;
    for (const key of this.decisions.keys()) {
      const read = few
        ? few.some((quoted) => key.includes(quoted))
        : /** @type {string[]} */ (JSON.parse(key)).slice(2).some((targetKey) => targetKeys.has(targetKey));
      if (read) this.decisions.delete(key);
    }
  }
}

/**
 * Recursively freeze a decision so cached instances cannot be mutated.
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const entry of Object.values(value)) {
      deepFreeze(entry);
    }
  }
  return value;
}

/** The parts of a decision that are usually the same as many others' (see SharedParts). */
const SHAREABLE = /** @type {const} */ (["ranking", "visibility", "interaction", "transaction", "reasons", "evidence"]);

/**
 * One frozen copy of each common decision part. Most decisions in a feed say
 * the same thing on each axis ("allow", "normal") with empty evidence, and a
 * fresh copy of those parts per decision was over half of what a cached
 * decision holds. Equal parts (same JSON, same prototypes) share one object.
 * A part over `maxLength` characters is left alone, being unlikely to repeat;
 * past `maxParts` distinct parts, new ones are no longer kept.
 */
export class SharedParts {
  constructor(maxParts = 4_096, maxLength = 512) {
    this.maxParts = maxParts;
    this.maxLength = maxLength;
    /** @type {Map<string, object>} */
    this.parts = new Map();
  }

  /**
   * Freeze a decision, swapping each shareable part for its shared copy.
   * @template {Record<string, any>} T
   * @param {T} decision
   * @returns {T}
   */
  freeze(decision) {
    if (!Object.isFrozen(decision)) {
      for (const field of SHAREABLE) {
        const part = decision[field];
        if (part && typeof part === "object" && !Object.isFrozen(part)) {
          /** @type {Record<string, any>} */ (decision)[field] = this.#share(part);
        }
      }
    }
    return deepFreeze(decision);
  }

  /** @param {object} part */
  #share(part) {
    const json = JSON.stringify(part);
    if (json.length > this.maxLength) return part;
    // Category maps are null-prototype objects in some decisions and plain
    // in others; a part is shared only with one of the same make.
    let make = "";
    for (const value of Object.values(part)) {
      if (value && typeof value === "object" && !Array.isArray(value)) make += Object.getPrototypeOf(value) === null ? "0" : "1";
    }
    const key = `${make}${json}`;
    const kept = this.parts.get(key);
    if (kept) return kept;
    if (this.parts.size < this.maxParts) this.parts.set(key, deepFreeze(part));
    return part;
  }
}

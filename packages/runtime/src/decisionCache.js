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

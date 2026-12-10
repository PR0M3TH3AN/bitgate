// Governance stores.
//
// Each store owns one slice of state, emits only on real changes, and exposes a
// plain snapshot the pure evaluator can consume. Stores never reach for a relay
// themselves: the runtime feeds them decoded events.

import {
  createAuthorityState,
  createEmptyAdminState,
  fingerprint,
  hashString,
  normalizeEventId,
  normalizePubkey,
  reduceAdminState,
  serializeAdminState,
} from "@bitgate/core";
import { LIST_KINDS, selectReplaceable, toMuteRecords } from "@bitgate/nostr";

import { Emitter } from "./emitter.js";

/**
 * @typedef {import('@bitgate/core').PolicyDefinition} PolicyDefinition
 * @typedef {import('@bitgate/core').Contribution} Contribution
 * @typedef {import('@bitgate/core').AuthorityState} AuthorityState
 * @typedef {import('@bitgate/core').AdminState} AdminState
 * @typedef {import('@bitgate/nostr').NostrEvent} NostrEvent
 */

/**
 * Everything in the reduced lists a decision can read: the entries, who put
 * each one there (`blockedBy`, `allowedBy` in exposed evidence) and which
 * community list denied it (the `community-user-deny` reason), and which
 * lists are read. A change to any of these changes the fingerprint, so the
 * store announces it; the runtime's snapshot fingerprint is built from it.
 *
 * Plain JSON, not canonical JSON: `serializeAdminState` already sorts every
 * list and fixes the key order, and on a 20,000-entry list canonical JSON's
 * deep walk costs several times as much.
 * @param {AdminState} state
 * @param {string[]} read
 */
const adminFingerprint = (state, read) =>
  hashString(JSON.stringify({ state: serializeAdminState(state), contributors: contributorsHash(state), read }));

/**
 * The contributor maps a decision reads (`denyContributors`,
 * `allowContributors`, `communitySources`), hashed in their own order. Each
 * distinct list of actors is written once and numbered, since on a long list
 * nearly every entry has the same one; each string is prefixed with its
 * length, so no key or id can run into the next. The maps' order is the
 * contributions' order, which `blockedBy` and `allowedBy` show, so it belongs
 * in the hash.
 * @param {AdminState} state
 */
function contributorsHash(state) {
  /** @type {Map<string, number>} */
  const numbers = new Map();
  let lists = "";
  let text = "";
  for (const map of [state.denyContributors, state.allowContributors, state.communitySources]) {
    text += "|";
    for (const [targetKey, actors] of map ?? []) {
      const list = actors.map((actor) => `${actor.length}:${actor}`).join("");
      let number = numbers.get(list);
      if (number === undefined) {
        number = numbers.size;
        numbers.set(list, number);
        lists += `${actors.length}#${list}`;
      }
      text += `${targetKey.length}:${targetKey}${number},`;
    }
  }
  return hashString(`${lists}|${text}`);
}

/**
 * Roles, capabilities, contributions, and the effective merged admin state.
 */
export class GovernanceAdminStore extends Emitter {
  constructor() {
    super();
    /** @type {AuthorityState} */
    this.authority = createAuthorityState({});
    /** @type {Contribution[]} */
    this.contributions = [];
    /** @type {AdminState} */
    this.state = createEmptyAdminState();
    /** @type {string} */
    this.fingerprint = adminFingerprint(this.state, LIST_KINDS.map(() => ""));
    /** @type {string} */
    this.authorityFingerprint = this.#computeAuthorityFingerprint();
    /**
     * The operator's lists that are read, by kind: `"read"` (a copy was
     * found), `"known-empty"` (two or more relays answered and none had one)
     * or `"supplied"` (the application handed the state in itself).
     * @type {Map<string, "read" | "known-empty" | "supplied">}
     */
    this.listsRead = new Map();
  }

  /**
   * Mark operator lists as read.
   * @param {Iterable<string>} kinds
   * @param {"read" | "known-empty" | "supplied"} how
   */
  markListsRead(kinds, how) {
    let changed = false;
    for (const kind of kinds) {
      if (!LIST_KINDS.includes(kind)) continue;
      // A copy found outranks "known empty"; nothing turns a read list unread.
      if (this.listsRead.get(kind) === "read" && how !== "read") continue;
      if (this.listsRead.get(kind) !== how) {
        this.listsRead.set(kind, how);
        changed = true;
      }
    }
    if (changed) this.#recompute();
  }

  /**
   * Mark operator lists unread again: a copy that can't be read, or one dated
   * ahead, turned up.
   * @param {Iterable<string>} kinds
   */
  markListsUnread(kinds) {
    let changed = false;
    for (const kind of kinds) {
      changed = this.listsRead.delete(kind) || changed;
    }
    if (changed) this.#recompute();
  }

  /**
   * The operator's list kinds not yet read.
   * @returns {Set<string>}
   */
  unreadLists() {
    return new Set(LIST_KINDS.filter((kind) => !this.listsRead.has(kind)));
  }

  /**
   * Replace the role roster.
   * @param {Object} roster
   * @param {string} [roster.root]
   * @param {Record<string, string[]>} [roster.actors]
   * @param {Record<string, readonly any[]>} [roster.roles]
   * @param {string[]} [roster.protectedActors]
   */
  setRoles(roster) {
    this.authority = createAuthorityState(roster ?? {});
    this.#recompute();
  }

  #computeAuthorityFingerprint() {
    return fingerprint({
      root: this.authority.root ?? "",
      actors: this.authority.actors,
      roles: this.authority.roles,
      protectedActors: this.authority.protectedActors,
    });
  }

  /**
   * Replace every contribution.
   *
   * Handing in the whole state counts as having read every operator list
   * (`"supplied"`), unless `read` says which lists are read: a saved copy
   * restores exactly what was read when it was saved.
   *
   * @param {Contribution[]} contributions
   * @param {{ read?: Iterable<[string, "read" | "known-empty" | "supplied"]> }} [options]
   */
  setContributions(contributions, options = {}) {
    this.contributions = Array.isArray(contributions) ? [...contributions] : [];
    this.listsRead = new Map(
      options.read
        ? [...options.read].filter(([kind]) => LIST_KINDS.includes(kind))
        : LIST_KINDS.map((kind) => [kind, "supplied"]),
    );
    this.#recompute();
  }

  /**
   * Add or replace one actor's contribution of a given kind.
   *
   * Replacement is by (actor, kind) because a contribution list is itself a
   * replaceable document: a moderator's newest deny list supersedes their
   * previous one rather than accumulating with it. Two copies with the same
   * `createdAt` resolve to the lowest `eventId`, as NIP-01 says and as a
   * load does, so arrival order never decides.
   *
   * @param {Contribution} contribution
   */
  upsertContribution(contribution) {
    if (!contribution?.actor || !contribution?.kind) {
      return;
    }
    const index = this.contributions.findIndex(
      (entry) => entry.actor === contribution.actor && entry.kind === contribution.kind,
    );
    if (index >= 0) {
      const existing = this.contributions[index];
      const existingAt = existing.createdAt ?? 0;
      const incomingAt = contribution.createdAt ?? 0;
      if (existingAt > incomingAt) {
        return;
      }
      if (
        existingAt === incomingAt &&
        typeof existing.eventId === "string" &&
        typeof contribution.eventId === "string" &&
        contribution.eventId > existing.eventId
      ) {
        return;
      }
      this.contributions[index] = contribution;
    } else {
      this.contributions.push(contribution);
    }
    this.#recompute();
  }

  /**
   * The root-authority fingerprint, used to namespace cached state.
   *
   * Derived from the root identity alone, not the full roster: rotating the
   * root administrator must invalidate the cache, but adding a moderator must
   * not, or the cache would be discarded on every roster change.
   */
  get rootFingerprint() {
    return fingerprint({ root: this.authority.root ?? "" });
  }

  #recompute() {
    const next = reduceAdminState(this.contributions, this.authority);
    const nextFingerprint = adminFingerprint(
      next,
      LIST_KINDS.map((kind) => this.listsRead?.get(kind) ?? ""),
    );
    const nextAuthority = this.#computeAuthorityFingerprint();

    this.state = next;

    // A roster change can alter capabilities and protected actors without
    // changing a single denial entry. Emitting only on reduced state would
    // leave capability-gated UI and the decision cache stale after a
    // revocation that happened to deny nobody.
    const changed =
      nextFingerprint !== this.fingerprint || nextAuthority !== this.authorityFingerprint;

    this.fingerprint = nextFingerprint;
    this.authorityFingerprint = nextAuthority;

    if (changed) {
      this.emit("change", { fingerprint: nextFingerprint, authorityFingerprint: nextAuthority });
    }
  }
}

/**
 * Viewer follows, trust seeds, blocks, and mutes.
 */
export class TrustGraphStore extends Emitter {
  constructor() {
    super();
    /** @type {Set<string>} */
    this.contacts = new Set();
    /** @type {Set<string>} */
    this.seeds = new Set();
    /** @type {Set<string>} */
    this.blocks = new Set();
    /** @type {Set<string>} */
    this.mutes = new Set();
    /** @type {Set<string>} Event ids the viewer muted */
    this.mutedEvents = new Set();
    this.fingerprint = this.#computeFingerprint();
  }

  /** @param {Iterable<string>} pubkeys */
  setContacts(pubkeys) {
    this.contacts = this.#normalizeSet(pubkeys);
    this.#emitIfChanged();
  }

  /** @param {Iterable<string>} pubkeys */
  setSeeds(pubkeys) {
    this.seeds = this.#normalizeSet(pubkeys);
    this.#emitIfChanged();
  }

  /** @param {Iterable<string>} pubkeys */
  setBlocks(pubkeys) {
    this.blocks = this.#normalizeSet(pubkeys);
    this.#emitIfChanged();
  }

  /** @param {Iterable<string>} pubkeys */
  setMutes(pubkeys) {
    this.mutes = this.#normalizeSet(pubkeys);
    this.#emitIfChanged();
  }

  /** @param {Iterable<string>} ids - Event ids (hex) the viewer muted */
  setMutedEvents(ids) {
    /** @type {Set<string>} */
    const normalized = new Set();
    for (const id of ids ?? []) {
      const hex = normalizeEventId(id);
      if (hex) {
        normalized.add(hex);
      }
    }
    this.mutedEvents = normalized;
    this.#emitIfChanged();
  }

  /**
   * Clear viewer-specific state when the viewer changes.
   *
   * Seeds survive: they are operator configuration, not viewer data.
   */
  clearViewerState() {
    this.contacts = new Set();
    this.blocks = new Set();
    this.mutes = new Set();
    this.mutedEvents = new Set();
    this.#emitIfChanged();
  }

  /** The effective trust set: real contacts when present, seeds otherwise. */
  get trustSet() {
    return this.contacts.size > 0 ? this.contacts : this.seeds;
  }

  /**
   * @param {Iterable<string>} pubkeys
   * @returns {Set<string>}
   */
  #normalizeSet(pubkeys) {
    /** @type {Set<string>} */
    const normalized = new Set();
    for (const pubkey of pubkeys ?? []) {
      const hex = normalizePubkey(pubkey);
      if (hex) {
        normalized.add(hex);
      }
    }
    return normalized;
  }

  #computeFingerprint() {
    return fingerprint({
      contacts: this.contacts,
      seeds: this.seeds,
      blocks: this.blocks,
      mutes: this.mutes,
      mutedEvents: this.mutedEvents,
    });
  }

  #emitIfChanged() {
    const next = this.#computeFingerprint();
    if (next !== this.fingerprint) {
      this.fingerprint = next;
      this.emit("change", { fingerprint: next });
    }
  }
}

/**
 * NIP-56 reports, aggregated per target.
 */
export class ReportStore extends Emitter {
  /**
   * @param {Object} [options]
   * @param {number} [options.maxTargets] - Ceiling on distinct targets retained
   */
  constructor({ maxTargets = 0 } = {}) {
    super();
    /** @type {Map<string, Map<string, Map<string, number>>>} reports[targetKey][reporter][category] = createdAt */
    this.reports = new Map();
    // Relays push reports for targets this viewer may never look at again.
    // Without a ceiling a long-running session accumulates every target ever
    // mentioned.
    this.maxTargets = maxTargets;
    this.fingerprint = fingerprint({});
  }

  /**
   * Ingest a decoded report.
   *
   * Storage is keyed by target → reporter → category, so deduplication is
   * structural: re-ingesting the same report cannot inflate a count, which
   * matters because relays routinely deliver duplicates.
   *
   * The target is identified by `targetKey`; a decoded report's own `target`
   * field is accepted but not required, since it would be redundant.
   *
   * @param {{ reporter: string, category: string, createdAt?: number, target?: import('@bitgate/core').GovernanceTarget }} report
   * @param {string} targetKey
   */
  ingest(report, targetKey) {
    if (!report?.reporter || !report?.category || !targetKey) {
      return;
    }

    let byReporter = this.reports.get(targetKey);
    if (!byReporter) {
      byReporter = new Map();
      this.reports.set(targetKey, byReporter);
    }

    let byCategory = byReporter.get(report.reporter);
    if (!byCategory) {
      byCategory = new Map();
      byReporter.set(report.reporter, byCategory);
    }

    const existing = byCategory.get(report.category);
    const createdAt = report.createdAt ?? 0;
    if (existing !== undefined && existing >= createdAt) {
      return;
    }

    byCategory.set(report.category, createdAt);

    if (this.maxTargets > 0 && this.reports.size > this.maxTargets) {
      const oldest = this.reports.keys().next().value;
      if (oldest !== undefined && oldest !== targetKey) {
        this.reports.delete(oldest);
      }
    }

    this.#emitChange(targetKey);
  }

  /**
   * Report records for a target, in the shape the evaluator consumes.
   * @param {string} targetKey
   * @returns {Array<{ reporter: string, category: string, createdAt: number }>}
   */
  recordsFor(targetKey) {
    const byReporter = this.reports.get(targetKey);
    if (!byReporter) {
      return [];
    }

    /** @type {Array<{ reporter: string, category: string, createdAt: number }>} */
    const records = [];
    for (const [reporter, byCategory] of byReporter.entries()) {
      for (const [category, createdAt] of byCategory.entries()) {
        records.push({ reporter, category, createdAt });
      }
    }
    return records;
  }

  /** @returns {Map<string, Array<{ reporter: string, category: string, createdAt: number }>>} */
  toRecordMap() {
    /** @type {Map<string, Array<{ reporter: string, category: string, createdAt: number }>>} */
    const map = new Map();
    for (const targetKey of this.reports.keys()) {
      map.set(targetKey, this.recordsFor(targetKey));
    }
    return map;
  }

  /** @param {string} targetKey */
  clearTarget(targetKey) {
    if (this.reports.delete(targetKey)) {
      this.#emitChange(targetKey);
    }
  }

  /** @param {string} targetKey */
  #emitChange(targetKey) {
    this.fingerprint = fingerprint(
      Array.from(this.reports.keys()).sort().map((key) => [key, this.recordsFor(key).length]),
    );
    this.emit("change", { targetKey, fingerprint: this.fingerprint });
  }
}

/**
 * NIP-51 trusted mute lists.
 */
export class TrustedMuteStore extends Emitter {
  /**
   * @param {Object} [options]
   * @param {number} [options.windowSeconds] - Mutes older than this are pruned
   * @param {() => number} [options.now] - Injected clock, unix seconds
   * @param {number} [options.maxLists] - Ceiling on retained lists; 0 disables eviction
   */
  constructor({ windowSeconds = 0, now = () => 0, maxLists = 0 } = {}) {
    super();
    this.windowSeconds = windowSeconds;
    this.now = now;
    /** Ceiling on retained lists; 0 disables eviction. */
    this.maxLists = maxLists;
    /** @type {Map<string, { owner: string, updatedAt: number, entries: Array<{ pubkey: string, category?: string }> }>} */
    this.lists = new Map();
    this.fingerprint = fingerprint({});
  }

  /**
   * Replace an owner's mute list.
   *
   * A newer list fully replaces the older one; an out-of-order delivery of an
   * older list is ignored rather than resurrecting removed entries.
   *
   * @param {import('@bitgate/nostr').DecodedMuteList} list
   */
  replaceList(list) {
    if (!list?.owner) {
      return;
    }
    const existing = this.lists.get(list.owner);
    if (existing && existing.updatedAt > list.updatedAt) {
      return;
    }
    const affected = new Set();
    for (const entry of existing?.entries ?? []) {
      affected.add(`user:${entry.pubkey}`);
    }
    for (const entry of list.entries) {
      affected.add(`user:${entry.pubkey}`);
    }

    this.lists.set(list.owner, {
      owner: list.owner,
      updatedAt: list.updatedAt,
      entries: list.entries,
    });

    if (this.maxLists > 0 && this.lists.size > this.maxLists) {
      const oldest = this.lists.keys().next().value;
      if (oldest !== undefined && oldest !== list.owner) {
        this.lists.delete(oldest);
      }
    }

    this.#emitChange(Array.from(affected));
  }

  /**
   * Drop lists that have fallen outside the validity window.
   * @returns {number} Number of lists pruned
   */
  prune() {
    if (!this.windowSeconds) {
      return 0;
    }
    const cutoff = this.now() - this.windowSeconds;
    const affected = new Set();
    let pruned = 0;

    for (const [owner, list] of this.lists.entries()) {
      if (list.updatedAt < cutoff) {
        for (const entry of list.entries) {
          affected.add(`user:${entry.pubkey}`);
        }
        this.lists.delete(owner);
        pruned += 1;
      }
    }

    if (pruned) {
      this.#emitChange(Array.from(affected));
    }
    return pruned;
  }

  /** @returns {Map<string, Array<{ muter: string, category?: string, updatedAt: number }>>} */
  toRecordMap() {
    return toMuteRecords(
      Array.from(this.lists.values()).map((list) => ({
        owner: list.owner,
        updatedAt: list.updatedAt,
        entries: list.entries,
        hasEncryptedEntries: false,
      })),
    );
  }

  /**
   * Mute counts for many authors in one pass.
   *
   * Batched deliberately: per-item store lookups across a large feed were the
   * regression the extraction has to avoid.
   *
   * @param {string[]} pubkeys
   * @returns {Map<string, number>}
   */
  countsForAuthors(pubkeys) {
    const records = this.toRecordMap();
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const pubkey of pubkeys) {
      counts.set(pubkey, (records.get(`user:${pubkey}`) ?? []).length);
    }
    return counts;
  }

  /** @param {string[]} [targetKeys] - Targets whose decisions this change affects */
  #emitChange(targetKeys) {
    this.fingerprint = fingerprint(
      Array.from(this.lists.values())
        .map((list) => [list.owner, list.updatedAt, list.entries.length])
        .sort(),
    );
    this.emit("change", { fingerprint: this.fingerprint, targetKeys });
  }
}

/** @typedef {"pinned" | "root" | "default"} PolicyLayer */

/**
 * Policy definitions in three layers: one the application pins
 * (`setLocalPolicy`), the root's published one, and the application's default.
 *
 * Layered per profile (ADR 0001, "Across policies"): each profile in force is
 * the first one present in pinned, then root, then default, taken whole and
 * never merged field by field. The default profile's name, the id and the
 * version are the top layer's.
 */
export class PolicyStore extends Emitter {
  /** @type {{ policy: PolicyDefinition, layers: Record<string, PolicyLayer>, key: string } | null} */
  #composed = null;

  /**
   * @param {PolicyDefinition} defaultPolicy
   */
  constructor(defaultPolicy) {
    super();
    /** @type {PolicyDefinition} */
    this.defaultPolicy = defaultPolicy;
    /** @type {PolicyDefinition|null} */
    this.rootPolicy = null;
    /** @type {PolicyDefinition|null} */
    this.localPolicy = null;
  }

  #compose() {
    if (this.#composed) return this.#composed;
    /** @type {Array<[PolicyLayer, PolicyDefinition]>} */
    const stack = [];
    if (this.localPolicy) stack.push(["pinned", this.localPolicy]);
    if (this.rootPolicy) stack.push(["root", this.rootPolicy]);
    stack.push(["default", this.defaultPolicy]);

    /** @type {Record<string, any>} */
    const profiles = Object.create(null);
    /** @type {Record<string, PolicyLayer>} */
    const layers = Object.create(null);
    for (const [layer, policy] of stack) {
      for (const [name, profile] of Object.entries(policy.profiles ?? {})) {
        if (!Object.hasOwn(profiles, name)) {
          profiles[name] = profile;
          layers[name] = layer;
        }
      }
    }
    const [topLayer, top] = stack[0];
    // When the top layer has every profile, it is the policy as it was given.
    const whole = Object.values(layers).every((layer) => layer === topLayer);
    const policy = whole ? top : { ...top, profiles, defaultProfile: top.defaultProfile ?? Object.keys(top.profiles)[0] };
    const key = stack.map(([layer, given]) => `${layer}:${given.id}@${given.version}`).join("|");
    this.#composed = { policy, layers, key };
    return this.#composed;
  }

  /**
   * The policy in force: every profile from the layer that has it first.
   * @returns {PolicyDefinition}
   */
  get policy() {
    return this.#compose().policy;
  }

  /**
   * Which layer each profile in force came from.
   * @returns {Readonly<Record<string, PolicyLayer>>}
   */
  get layers() {
    return { ...this.#compose().layers };
  }

  /** The layers present, with each one's id and version, for fingerprints. */
  get layersKey() {
    return this.#compose().key;
  }

  /**
   * The layer a profile came from, or undefined when no layer has it.
   * @param {string | undefined} name
   * @returns {PolicyLayer | undefined}
   */
  layerOf(name) {
    const { layers } = this.#compose();
    return name !== undefined && Object.hasOwn(layers, name) ? layers[name] : undefined;
  }

  /** @param {PolicyDefinition|null} policy */
  setRootPolicy(policy) {
    if (policy === this.rootPolicy) return;
    this.rootPolicy = policy;
    this.#composed = null;
    this.emit("change", { policy: this.policy });
  }

  /** @param {PolicyDefinition|null} policy */
  setLocalPolicy(policy) {
    if (policy === this.localPolicy) return;
    this.localPolicy = policy;
    this.#composed = null;
    this.emit("change", { policy: this.policy });
  }
}

/**
 * Viewer-scoped overrides.
 */
export class OverrideStore extends Emitter {
  /**
   * @param {Object} [options]
   * @param {() => number} [options.now] - Injected clock, unix seconds
   */
  constructor({ now = () => 0 } = {}) {
    super();
    this.now = now;
    /** @type {Map<string, { visibility: string, reason?: string, expiresAt?: number }>} */
    this.overrides = new Map();
  }

  /**
   * @param {string} targetKey
   * @param {{ visibility: string, reason?: string, expiresAt?: number }} override
   */
  set(targetKey, override) {
    this.overrides.set(targetKey, override);
    this.emit("change", { targetKey });
  }

  /** @param {string} targetKey */
  remove(targetKey) {
    if (this.overrides.delete(targetKey)) {
      this.emit("change", { targetKey });
    }
  }

  /**
   * Drop every override, e.g. when the viewer changes.
   *
   * Named distinctly from the inherited listener `clear()` so that tearing down
   * overrides and tearing down subscribers stay separate operations.
   */
  clearOverrides() {
    if (this.overrides.size) {
      this.overrides.clear();
      this.emit("change", {});
    }
  }

  /**
   * Live overrides, with expired entries filtered out.
   * @returns {Map<string, { visibility: string, reason?: string }>}
   */
  toMap() {
    const now = this.now();
    /** @type {Map<string, { visibility: string, reason?: string }>} */
    const live = new Map();
    for (const [key, override] of this.overrides.entries()) {
      if (override.expiresAt !== undefined && override.expiresAt <= now) {
        continue;
      }
      live.set(key, { visibility: override.visibility, reason: override.reason });
    }
    return live;
  }
}

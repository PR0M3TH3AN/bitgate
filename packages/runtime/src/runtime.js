// GovernanceRuntime.
//
// Owns store lifecycle, transport orchestration, viewer and active-target
// changes, evaluation, and diagnostics. It is the only stateful object an
// application needs to hold.

import {
  NEUTRAL_POLICY,
  ACTION_AXES,
  axisForAction,
  composeDecisions,
  evaluateTarget,
  explain,
  getActorCapabilities,
  getTargetKey,
  hasCapability,
  isValidTarget,
  normalizePolicyDefinition,
  normalizePubkey,
  resolveProfile,
  serializeAdminState,
} from "@bitgate/core";
import {
  CANONICAL_KIND,
  CONTACT_LIST_KIND,
  LEGACY_KIND,
  MUTE_LIST_KIND,
  RELAY_LIST_KIND,
  REPORT_KIND,
  decodeContactList,
  decodeContribution,
  decodeLabels,
  decodeLegacyList,
  decodeMuteList,
  decodePolicy,
  decodePrivateMuteEntries,
  decodeRelayList,
  decodeReport,
  decodeRoles,
  canonicalIdentifier,
  eventFields,
  knownEmptyNotices,
  LIST_MAX_FUTURE_SECONDS,
  parseIdentifier,
  resolveListsRead,
  groupAuthorsByWriteRelay,
  labelsToContributions,
  selectReplaceable,
  verifyEvents,
  LABEL_KIND,
} from "@bitgate/nostr";

import { fingerprint } from "@bitgate/core";

import { Emitter } from "./emitter.js";

/** Governance document scopes, used to build a bounded `#d` filter. */
const GOVERNANCE_SCOPES = [
  "roles",
  "policy",
  "user-allow",
  "user-deny",
  "event-allow",
  "event-deny",
  "address-allow",
  "address-deny",
  "trust-seed",
  "community-sources",
];

/** Legacy administrative list identifiers, read for migration compatibility. */
const LEGACY_IDENTIFIERS = [
  "bitvid:admin:whitelist",
  "bitvid:admin:blacklist",
  "bitvid:admin:event-blacklist",
  "bitvid:admin:editors",
  "bitvid:admin:community-sources",
];

/** Maximum administrative events accepted from one query. */
const DEFAULT_ADMIN_LIMIT = 500;
import { createMemoryStorage, createNullSigner, storageKey } from "./interfaces.js";
import { readViewer } from "./viewer.js";
import { RequestDecisions, requestKey } from "./decisionCache.js";
import { itemTargets } from "./request.js";
import {
  GovernanceAdminStore,
  OverrideStore,
  PolicyStore,
  ReportStore,
  TrustGraphStore,
  TrustedMuteStore,
} from "./stores.js";

/**
 * @typedef {import('@bitgate/nostr').NostrEvent} NostrEvent
 * @typedef {import('./interfaces.js').GovernanceTransport} GovernanceTransport
 * @typedef {import('./interfaces.js').GovernanceSigner} GovernanceSigner
 * @typedef {import('./interfaces.js').GovernanceStorage} GovernanceStorage
 * @typedef {import('@bitgate/core').PolicyDefinition} PolicyDefinition
 * @typedef {import('@bitgate/core').GovernanceTarget} GovernanceTarget
 * @typedef {import('@bitgate/core').GovernanceDecision} GovernanceDecision
 * @typedef {import('@bitgate/core').GovernanceSnapshot} GovernanceSnapshot
 * @typedef {import('@bitgate/core').ViewerState} ViewerState
 */

/** How many targets go into one relay filter chunk. */
export const DEFAULT_CHUNK_SIZE = 200;

/**
 * Split a list into bounded chunks.
 *
 * Report subscriptions are chunked rather than opened per target: one
 * subscription per feed item is what the extraction must not regress to.
 *
 * @template T
 * @param {T[]} items
 * @param {number} size
 * @returns {T[][]}
 */
export function chunk(items, size) {
  if (size <= 0) {
    return [items];
  }
  /** @type {T[][]} */
  const chunks = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

/**
 * How many named-target changes a request cache can catch up on; one further
 * behind is rebuilt. Each is a handful of keys, so this is a few kilobytes.
 */
const MAX_KEPT_CHANGES = 1_000;

/**
 * A per-call viewer's snapshot, viewer state and finished decisions.
 * @typedef {{ generation: number, revision: number, current: boolean, snapshot: GovernanceSnapshot, viewerState: ViewerState, decisions: RequestDecisions }} ViewerCache
 */

/**
 * Recursively freeze a decision so cached instances cannot be mutated.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const entry of Object.values(value)) {
      deepFreeze(entry);
    }
  }
  return value;
}

/** @param {NostrEvent} event @returns {string} The d tag's value, or "" */
const getDTag = (event) => (Array.isArray(event.tags) ? event.tags.find((tag) => Array.isArray(tag) && tag[0] === "d")?.[1] : undefined) ?? "";

/** Quiet retries of a failed load: 5 s, 30 s, 2 min, then every 5 min. */
const DEFAULT_LOAD_RETRY_DELAYS = Object.freeze([5_000, 30_000, 120_000, 300_000]);

/**
 * Whether a copy loses to one already taken: older, or the same age with the
 * larger id (the loader's selectReplaceable order).
 * @param {NostrEvent} event
 * @param {{ created_at: number, id: string }} seen
 */
const isOlderCopy = (event, seen) =>
  event.created_at < seen.created_at || (event.created_at === seen.created_at && event.id > seen.id);

export class GovernanceRuntime extends Emitter {
  /** @type {import('./viewer.js').BitViewer | { pubkey: string }} The viewer as given; see {@link GovernanceRuntime#viewer} */
  #viewer = { pubkey: "" };
  /** Which viewer fields the caller said it knows; a known field is not replaced from the cache. */
  #viewerKnows = { follows: false, mutes: false, mutedEvents: false };
  /** Bumped when any decision may change; a request cache from an older generation is dropped whole. */
  #generation = 0;
  /**
   * Bumped on every change that reaches a decision. A change that names its
   * targets (a report, a mute list, an override) goes in `#changes`, so a
   * request cache a few revisions behind drops only the decisions that read
   * those targets and keeps the rest.
   */
  #revision = 0;
  /** @type {{ revision: number, targetKeys: string[] }[]} Named-target changes since the last whole drop, oldest first */
  #changes = [];
  /** The oldest revision `#changes` can bring up to date; a cache older than this is rebuilt. */
  #changesFrom = 0;
  /**
   * Decisions for a per-call viewer, keyed by the viewer object the caller
   * passed. Nothing is shared between objects, and an object the caller lets
   * go takes its decisions with it.
   * @type {WeakMap<object, ViewerCache>}
   */
  #viewerCaches = new WeakMap();
  /** @type {Set<string>} */
  #logged;
  /**
   * The newest root policy document seen this session, valid or not: an older
   * copy never replaces it (docs/governance-lists.md, "Policy documents").
   * @type {{ created_at: number, id: string } | null}
   */
  #policyCopy = null;
  /**
   * When each saved copy read back by hydrate() was saved (unix seconds), or
   * null when none was read. `listsInUse` stays set only while the operator's
   * lists come from that copy: a load that succeeds clears it.
   */
  #savedCopies = {
    lists: /** @type {number | null} */ (null),
    viewer: /** @type {number | null} */ (null),
    listsInUse: /** @type {number | null} */ (null),
  };
  /** The pending quiet retry of a failed load, and how many have run. */
  #loadRetry = { timer: /** @type {ReturnType<typeof setTimeout> | null} */ (null), attempt: 0 };
  /**
   * The newest root role document taken this session; an older copy never
   * replaces it.
   * @type {{ created_at: number, id: string } | null}
   */
  #rolesCopy = null;
  /** @type {{ generation: number, revision: number, decisions: RequestDecisions } | null} Finished decisions for requests without a viewer */
  #requestCache = null;

  /**
   * @param {Object} options
   * @param {string} options.applicationId
   * @param {string} options.namespace
   * @param {GovernanceTransport} options.transport
   * @param {GovernanceSigner} [options.signer]
   * @param {GovernanceStorage} [options.storage]
   * @param {PolicyDefinition} [options.policy]
   * @param {() => number} [options.now] - Injected clock, unix seconds
   * @param {number} [options.chunkSize]
   * @param {number} [options.muteWindowSeconds]
   * @param {import('@bitgate/nostr').SignatureVerifier} [options.verifySignature]
   * @param {boolean} [options.trustUnsignedEvents] - Accept administrative events
   *   without a verifier. Development and tests only.
   * @param {string} [options.root] - Root administrator pubkey, from deployment config
   * @param {import('@bitgate/nostr').LabelMapping} [options.labelMapping] - Which NIP-32
   *   label namespace and values to treat as moderation
   * @param {number} [options.maxCachedDecisions] - Ceiling on cached decisions
   * @param {number} [options.maxReportTargets] - Ceiling on targets held by the report store
   * @param {number} [options.maxMuteLists] - Ceiling on mute lists held
   * @param {boolean} [options.holdWhileUnread] - Hold what an unread operator
   *   list could hide (default true). Not knowing is not allowing.
   * @param {Pick<Console, "info" | "error"> & Partial<Pick<Console, "warn">>} [options.logger] -
   *   Where BitGate's console messages go (default `console`): the two about
   *   the operator's lists, and a warning for an action no profile names
   * @param {readonly number[]} [options.loadRetryDelays] - When a load fails,
   *   or finishes with an operator list unread, how long to wait before each
   *   quiet retry, in milliseconds; the last delay repeats.
   *   Default `[5000, 30000, 120000, 300000]`; `[]` turns retrying off.
   */
  constructor({
    applicationId,
    namespace,
    transport,
    signer,
    storage,
    policy,
    now,
    chunkSize = DEFAULT_CHUNK_SIZE,
    muteWindowSeconds = 0,
    verifySignature,
    trustUnsignedEvents,
    root,
    labelMapping,
    maxCachedDecisions = 5_000,
    maxReportTargets = 20_000,
    maxMuteLists = 5_000,
    holdWhileUnread = true,
    logger = globalThis.console,
    loadRetryDelays = DEFAULT_LOAD_RETRY_DELAYS,
  }) {
    super();

    if (!applicationId || !namespace) {
      throw new Error("GovernanceRuntime requires applicationId and namespace");
    }
    if (!transport) {
      throw new Error("GovernanceRuntime requires a transport adapter");
    }

    this.applicationId = applicationId;
    this.namespace = namespace;
    this.transport = transport;
    this.signer = signer ?? createNullSigner();
    this.storage = storage ?? createMemoryStorage();
    this.now = now ?? (() => 0);
    this.chunkSize = chunkSize;
    this.schemaVersion = "v1";

    // While an operator list that could hide something is unread, that thing
    // is held: not shown, no replies, no payment. See listsState.
    this.holdWhileUnread = holdWhileUnread !== false;
    this.logger = logger;
    /** @type {readonly number[]} */
    this.loadRetryDelays = Array.isArray(loadRetryDelays)
      ? loadRetryDelays.filter((delay) => Number.isFinite(delay) && delay >= 0)
      : DEFAULT_LOAD_RETRY_DELAYS;
    /**
     * Where the operator's lists stand: `"waiting"` until a load has finished,
     * `"read"` once every list is read (found, known empty, or supplied), and
     * `"unreachable"` when a load finished, within the relay time limit, with
     * some list still unread. Held items stay held either way.
     * @type {"waiting" | "read" | "unreachable"}
     */
    this.listsState = "waiting";
    /** @type {Set<string>} Console messages already given, so each is given once. */
    this.#logged = new Set();

    // Verification is injected: signature checking needs a crypto library, and
    // forcing one into this package would make it unusable where the host
    // already has its own. When absent, the runtime says so in diagnostics
    // rather than pretending state was verified.
    this.verifySignature = verifySignature;

    // Opt-in escape hatch for local development and tests, where events are
    // constructed in-process and there is no relay to lie.
    this.trustUnsignedEvents = trustUnsignedEvents === true;

    // The deployment's own relays, used as a fallback for authors who have
    // published no NIP-65 list.
    /** @type {string[]} */
    this.defaultRelays = Array.isArray(transport.relays) ? [...transport.relays] : [];

    // Which NIP-32 label namespace and vocabulary this deployment reads as
    // moderation. Defaults to the app namespace with a plain "deny"/"allow"
    // vocabulary, so BitGate reads its own emitted labels; an application
    // consuming a third-party labeller overrides it. A label only ever denies
    // when its author holds the capability, exactly like any contribution.
    /** @type {import('@bitgate/nostr').LabelMapping} */
    this.labelMapping = labelMapping ?? {
      namespace: namespace,
      denyValues: ["deny"],
      allowValues: ["allow"],
    };

    this.admin = new GovernanceAdminStore();
    this.trust = new TrustGraphStore();
    this.reports = new ReportStore({ maxTargets: maxReportTargets });
    this.mutes = new TrustedMuteStore({
      windowSeconds: muteWindowSeconds,
      now: this.now,
      maxLists: maxMuteLists,
    });
    /** @type {PolicyStore} */
    this.policies = new PolicyStore(policy ?? NEUTRAL_POLICY);
    this.overrides = new OverrideStore({ now: this.now });

    // The root administrator is deployment configuration, not discovered state.
    // Seeding it here keeps the storage key stable from construction; without
    // it, hydration could not find its own cache, because the key is derived
    // from the root fingerprint the cache would have to supply.
    // Kept separate from admin.authority.root on purpose. The authority state
    // can be rewritten by ingested documents; this is the deployment's own
    // configuration and is what every authorship check compares against, so a
    // bad ingest cannot move the goalposts for the next one.
    /** @type {string} */
    this.configuredRoot = root ? normalizePubkey(root) : "";

    if (this.configuredRoot) {
      this.admin.setRoles({ root: this.configuredRoot });
    }

    /** @type {string} */
    this.viewerPubkey = "";
    /** @type {Map<string, GovernanceTarget>} */
    this.activeTargets = new Map();
    /** @type {Set<{ close: () => void }>} */
    this.subscriptions = new Set();
    /** @type {boolean} */
    this.destroyed = false;

    // True when the last relay load failed and the runtime is serving the
    // previous state. Surfaced in diagnostics so an application can tell a
    // viewer that moderation data may be out of date.
    /** @type {boolean} */
    this.stale = false;
    /** @type {number} */
    this.lastLoadedAt = 0;

    // NIP-65 relay lists, keyed by pubkey. Populated by loadRelayLists() and
    // consulted when fetching anything authored by a specific person.
    /** @type {Map<string, import('@bitgate/nostr').RelayList>} */
    this.relayLists = new Map();

    /** @type {Array<() => void>} */
    this.storeUnsubscribes = [
      // Administrative, trust, and policy changes can alter any decision, so
      // they drop the whole cache. Report and mute changes name the targets
      // they touch, so only those entries are invalidated.
      this.admin.on("change", () => {
        this.invalidateDecisions();
        this.emit("change", { source: "admin" });
      }),
      this.trust.on("change", () => {
        this.invalidateDecisions();
        this.emit("change", { source: "trust" });
      }),
      this.reports.on("change", (detail) => {
        this.invalidateDecisions(detail?.targetKey ? [detail.targetKey] : undefined);
        this.emit("change", { source: "reports", ...detail });
      }),
      this.mutes.on("change", (detail) => {
        this.invalidateDecisions(detail?.targetKeys);
        this.emit("change", { source: "mutes" });
      }),
      this.policies.on("change", () => {
        this.invalidateDecisions();
        this.emit("change", { source: "policy" });
      }),
      this.overrides.on("change", (detail) => {
        this.invalidateDecisions(detail?.targetKey ? [detail.targetKey] : undefined);
        this.emit("change", { source: "overrides" });
      }),
    ];

    // Decisions are cached per (profile, target). A feed re-renders far more
    // often than governance state changes, and re-deriving an unchanged verdict
    // for every card is the cost the extraction is supposed to remove.
    /** @type {Map<string, GovernanceDecision>} */
    this.decisionCache = new Map();
    // Without a ceiling this grows for the lifetime of the page: an
    // infinite-scroll feed evaluates new targets forever and never revisits
    // most of them. Insertion order gives a cheap approximation of LRU.
    this.maxCachedDecisions = maxCachedDecisions;

    // The snapshot and its fingerprint are rebuilt only when a store changes.
    // Deriving them per target walks every report and mute list, which turns a
    // large feed into quadratic work.
    /** @type {GovernanceSnapshot|null} */
    this.cachedSnapshot = null;
    /** @type {string} */
    this.cachedSnapshotFingerprint = "";

    this.diagnostics = {
      eventsIngested: 0,
      unknownEvents: 0,
      subscriptions: 0,
      cacheHits: 0,
      cacheMisses: 0,
      rejectedSignatures: 0,
      hydratedFromCache: false,
      privateMutesApplied: 0,
      rejectedUnauthorized: 0,
      rejectedUnverified: 0,
    };
  }

  /**
   * Build a namespaced storage key for this deployment.
   * @param {string} scope
   * @param {boolean} [viewerScoped]
   * @returns {string}
   */
  storageKeyFor(scope, viewerScoped = false) {
    return storageKey({
      applicationId: this.applicationId,
      namespace: this.namespace,
      rootFingerprint: this.admin.rootFingerprint,
      schemaVersion: this.schemaVersion,
      scope,
      viewerPubkey: viewerScoped ? this.viewerPubkey : undefined,
    });
  }

  /**
   * Route a raw event to the right store.
   *
   * Unrecognized events are counted rather than thrown on: relays return what
   * they like, and an unknown kind is not an error condition.
   *
   * @param {NostrEvent} handed - The event
   * @param {{ verified?: boolean }} [options] - `verified: true` claims the
   *   caller already checked this very object's signature
   * @returns {boolean} Whether the event was recognized
   */
  ingestEvent(handed, { verified = false } = {}) {
    // Unless a loader here already checked it (and handed in its own fresh
    // copy), the caller's object is checked and used as a fresh copy of its
    // seven fields: a verdict a verifier cached on that object (nostr-tools
    // does) never carries over to a changed copy. See eventFields.
    const event = verified ? handed : eventFields(handed);
    if (!event || typeof event.kind !== "number") {
      return false;
    }

    // Verification here rather than only in the loaders: ingestEvent is public,
    // and an application feeding events from its own relay pool — a documented
    // use case — would otherwise get none. Internal callers that have already
    // verified pass `verified: true` to avoid checking twice.
    if (!verified && !this.#passesVerification(event)) {
      this.diagnostics.rejectedSignatures += 1;
      this.emit("rejected", { reason: "invalid-signature", id: event.id });
      return false;
    }

    this.diagnostics.eventsIngested += 1;

    if (event.kind === REPORT_KIND) {
      const reports = decodeReport(event);
      for (const report of reports) {
        this.reports.ingest(report, getTargetKey(report.target));
      }
      return reports.length > 0;
    }

    if (event.kind === MUTE_LIST_KIND) {
      const list = decodeMuteList(event);
      if (list) {
        this.mutes.replaceList(list);
        // The viewer's own private entries are decrypted separately, since it
        // needs a signer and cannot be synchronous.
        if (list.hasEncryptedEntries && list.owner === this.viewerPubkey) {
          void this.#absorbPrivateMutes(event);
        }
        return true;
      }
      return false;
    }

    if (event.kind === RELAY_LIST_KIND) {
      const relayList = decodeRelayList(event);
      if (relayList) {
        this.relayLists.set(relayList.pubkey, relayList);
        return true;
      }
      return false;
    }

    if (event.kind === CONTACT_LIST_KIND) {
      const contactList = decodeContactList(event);
      if (contactList && contactList.owner === this.viewerPubkey) {
        this.trust.setContacts(contactList.contacts);
        return true;
      }
      return false;
    }

    if (event.kind === CANONICAL_KIND) {
      const governance = parseIdentifier(getDTag(event));
      // A policy document is known by its d, before its content is read: a
      // newest copy that can't be read still keeps an older one out.
      if (governance?.scope === "policy") {
        return this.#ingestPolicy(event);
      }
      // The loader asks relays only for this deployment's v1 documents; an
      // event handed in directly is held to the same rule.
      if (governance && (governance.namespace !== this.namespace || governance.version !== "1")) {
        this.emit("rejected", {
          reason: governance.namespace !== this.namespace ? "other-namespace" : "unknown-version",
          id: event.id,
        });
        return false;
      }

      const roles = decodeRoles(event);
      if (roles) {
        // The roster is the root of the entire trust model: it decides who may
        // deny whom, and who is protected. Accepting one from an arbitrary
        // author lets anybody declare themselves root. Only the deployment's
        // configured root may publish it.
        if (!this.#isRootAuthored(event)) {
          this.diagnostics.rejectedUnauthorized += 1;
          this.emit("rejected", { reason: "roles-not-root", pubkey: event.pubkey });
          return false;
        }
        if (!this.#adminIngestAllowed()) {
          return false;
        }
        // As the loader does: the newest copy wins, and an older one arriving
        // later never replaces it.
        const seen = this.#rolesCopy;
        if (seen?.id === event.id) {
          return true;
        }
        if (seen && isOlderCopy(event, seen)) {
          this.emit("rejected", { reason: "older", id: event.id });
          return false;
        }
        this.#rolesCopy = { created_at: event.created_at, id: event.id };
        this.admin.setRoles(roles);
        return true;
      }

      const contribution = decodeContribution(event);
      if (contribution) {
        if (!this.#adminIngestAllowed()) {
          return false;
        }
        // The event id rides along so two same-second copies of one list
        // resolve the same way however they arrive: to the lowest id.
        this.admin.upsertContribution({ ...contribution, eventId: event.id });
        this.#markRootListRead(event, contribution.kind);
        return true;
      }
    }

    if (event.kind === LEGACY_KIND) {
      const contribution = decodeLegacyList(event);
      if (contribution) {
        if (!this.#adminIngestAllowed()) {
          return false;
        }
        // The event id rides along so two same-second copies of one list
        // resolve the same way however they arrive: to the lowest id.
        this.admin.upsertContribution({ ...contribution, eventId: event.id });
        this.#markRootListRead(event, contribution.kind);
        return true;
      }
    }

    if (event.kind === LABEL_KIND) {
      // NIP-32 labels are a shared wire format for the same allow/deny model.
      // They map to contributions and are gated identically: a label denies
      // someone only if its author holds the capability at reduce time.
      const contributions = labelsToContributions(decodeLabels(event), this.labelMapping);
      if (!contributions.length) {
        return false;
      }
      if (!this.#adminIngestAllowed()) {
        return false;
      }
      for (const contribution of contributions) {
        this.admin.upsertContribution(contribution);
      }
      return true;
    }

    this.diagnostics.unknownEvents += 1;
    return false;
  }

  /**
   * A list the root published counts as read once a readable copy is in hand,
   * empty or not, unless it is dated more than ten minutes ahead.
   * @param {NostrEvent} event
   * @param {string} kind
   */
  #markRootListRead(event, kind) {
    const now = this.now();
    if (this.#isRootAuthored(event) && !(now > 0 && Number(event.created_at) > now + LIST_MAX_FUTURE_SECONDS)) {
      this.admin.markListsRead([kind], "read");
    }
  }

  /**
   * Log a console message once per runtime. A logger with no `warn` gets
   * warnings on `info`.
   * @param {"info" | "warn" | "error"} level
   * @param {string} message
   */
  #logOnce(level, message) {
    if (this.#logged.has(message)) return;
    this.#logged.add(message);
    const logger = /** @type {any} */ (this.logger);
    (typeof logger?.[level] === "function" ? logger[level] : logger?.info)?.call(logger, message);
  }

  /**
   * Whether an event was authored by the deployment's configured root.
   *
   * Falls back to the current authority root only when no root was configured,
   * which is a development convenience — a deployment with no configured root
   * has no way to distinguish its administrator from anyone else.
   *
   * @param {NostrEvent} event
   * @returns {boolean}
   */
  #isRootAuthored(event) {
    const root = this.configuredRoot || this.admin.authority.root;
    if (!root) {
      return false;
    }
    return normalizePubkey(event?.pubkey ?? "") === root;
  }

  /**
   * Whether administrative state may be ingested at all.
   *
   * Without signature verification, `event.pubkey` is an unauthenticated claim:
   * a hostile relay can put the root's key on an event the root never wrote, so
   * an authorship check alone proves nothing. Administrative documents
   * therefore fail closed unless a verifier is configured, or the application
   * explicitly opts in for local and test use.
   *
   * Trust signals — reports, mutes — are not gated here: they are bounded by
   * the viewer's own trust graph rather than by authority.
   *
   * @returns {boolean}
   */
  /**
   * Run the configured verifier synchronously.
   *
   * A verifier that returns a promise cannot be awaited on this path, so it is
   * treated as unverified: callers with an async verifier must use the loaders
   * or `ingestVerified()`, both of which await properly. Failing closed is the
   * only safe reading of "I could not check this".
   *
   * @param {NostrEvent} event
   * @returns {boolean}
   */
  #passesVerification(event) {
    if (!this.verifySignature) {
      // No verifier configured: trust signals still flow, and administrative
      // documents are refused separately by #adminIngestAllowed().
      return true;
    }
    try {
      const result = this.verifySignature(event);
      if (typeof result === "boolean") {
        return result;
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * Ingest an event, awaiting an asynchronous verifier when one is configured.
   * @param {NostrEvent} event
   * @returns {Promise<boolean>}
   */
  async ingestVerified(event) {
    if (this.verifySignature) {
      const [ok] = await this.#verified([event]);
      if (!ok) {
        this.diagnostics.rejectedSignatures += 1;
        return false;
      }
      return this.ingestEvent(ok, { verified: true });
    }
    return this.ingestEvent(event, { verified: true });
  }

  #adminIngestAllowed() {
    if (this.verifySignature || this.trustUnsignedEvents) {
      return true;
    }
    this.diagnostics.rejectedUnverified += 1;
    this.emit("rejected", { reason: "unverified-administrative-event" });
    return false;
  }

  /**
   * Apply a root-published policy document.
   *
   * Only the root administrator may set policy, and a malformed document is
   * rejected rather than replacing a working policy: a bad publish must not be
   * able to disable governance.
   *
   * @param {unknown} document
   * @param {string} publisher
   * @returns {boolean} Whether the policy was accepted
   */
  applyRootPolicy(document, publisher) {
    const root = this.configuredRoot || this.admin.authority.root;
    if (!root || normalizePubkey(publisher) !== root) {
      this.emit("policy-rejected", { reason: "not-root", publisher });
      return false;
    }

    try {
      const policy = normalizePolicyDefinition(/** @type {any} */ (document));
      this.policies.setRootPolicy(policy);
      this.emit("policy-document", { policy });
      return true;
    } catch (error) {
      this.emit("policy-rejected", { reason: "invalid", publisher, error: String(error) });
      return false;
    }
  }

  /**
   * Take a policy document from an event, by the same rules whether the
   * loader fetched it or the application fed it to {@link ingestEvent}: only
   * this deployment's namespace, only `v1`, only the root, and never an older
   * copy than one already seen. The newest copy is the policy even when it is
   * malformed: then the working policy stays, and an older copy is not used.
   *
   * @param {NostrEvent} event - A kind-30078 event whose d names a policy
   * @returns {boolean}
   */
  #ingestPolicy(event) {
    const publisher = event.pubkey;
    const parsed = parseIdentifier(getDTag(event));
    if (parsed?.namespace !== this.namespace) {
      this.emit("policy-rejected", { reason: "other-namespace", publisher });
      return false;
    }
    if (parsed.version !== "1") {
      this.emit("policy-rejected", { reason: "unknown-version", publisher });
      return false;
    }
    const root = this.configuredRoot || this.admin.authority.root;
    if (!root || normalizePubkey(publisher) !== root) {
      this.emit("policy-rejected", { reason: "not-root", publisher });
      return false;
    }
    const seen = this.#policyCopy;
    if (seen?.id === event.id) {
      return true;
    }
    if (seen && isOlderCopy(event, seen)) {
      this.emit("policy-rejected", { reason: "older", publisher });
      return false;
    }
    this.#policyCopy = { created_at: event.created_at, id: event.id };
    const document = decodePolicy(event);
    if (!document) {
      this.emit("policy-rejected", { reason: "invalid", publisher, error: "content is not a policy document" });
      return false;
    }
    return this.applyRootPolicy(document, publisher);
  }

  /**
   * Persist administrative and trust state.
   *
   * Keys are namespaced by root-authority fingerprint, so rotating the root
   * administrator cannot silently reuse the previous administration's cache.
   *
   * @returns {Promise<void>}
   */
  async persist() {
    await this.storage.write(this.storageKeyFor("admin"), {
      schemaVersion: this.schemaVersion,
      savedAt: this.now(),
      authority: {
        root: this.admin.authority.root ?? "",
        actors: this.admin.authority.actors,
        protectedActors: this.admin.authority.protectedActors,
      },
      contributions: this.admin.contributions,
      listsRead: Array.from(this.admin.listsRead.entries()),
      // The root's policy rides with its lists, so an offline visit decides
      // with the operator's rules as well as the operator's lists.
      rootPolicy: this.policies.rootPolicy
        ? {
            publisher: this.configuredRoot || this.admin.authority.root || "",
            document: JSON.parse(JSON.stringify(this.policies.rootPolicy)),
            copy: this.#policyCopy,
          }
        : null,
    });

    if (this.viewerPubkey) {
      await this.storage.write(this.storageKeyFor("viewer", true), {
        schemaVersion: this.schemaVersion,
        savedAt: this.now(),
        contacts: Array.from(this.trust.contacts),
        blocks: Array.from(this.trust.blocks),
        mutes: Array.from(this.trust.mutes),
        mutedEvents: Array.from(this.trust.mutedEvents),
        overrides: Array.from(this.overrides.overrides.entries()),
      });
    }
  }

  /**
   * Restore state written by {@link persist}.
   *
   * This is what keeps administrative state effective when relays are
   * unreachable. A cache written under a different schema version is ignored
   * rather than migrated.
   *
   * @returns {Promise<boolean>} Whether anything was restored
   */
  async hydrate() {
    let restored = false;

    const admin = /** @type {any} */ (await this.storage.read(this.storageKeyFor("admin")));
    if (admin?.schemaVersion === this.schemaVersion) {
      // Cache is a performance tier, never an authority tier. Storage is
      // writable by anything running on this origin, so a cached roster naming
      // a different root would turn any same-origin XSS into a persistent
      // moderation takeover. A mismatch means the cache is not ours.
      const cachedRoot = normalizePubkey(admin.authority?.root ?? "");
      if (this.configuredRoot && cachedRoot && cachedRoot !== this.configuredRoot) {
        this.emit("rejected", { reason: "cached-root-mismatch", pubkey: cachedRoot });
        this.diagnostics.hydratedFromCache = false;
        return false;
      }

      if (admin.authority) {
        this.admin.setRoles({ ...admin.authority, root: this.configuredRoot || cachedRoot });
      }
      if (Array.isArray(admin.contributions)) {
        // A saved copy restores exactly the lists that were read when it was
        // saved; one saved before this was recorded restores none, so they
        // wait for a load rather than being taken as read.
        this.admin.setContributions(admin.contributions, {
          read: Array.isArray(admin.listsRead) ? admin.listsRead : [],
        });
      }
      this.#hydrateRootPolicy(admin.rootPolicy, this.configuredRoot || cachedRoot);
      const savedAt = Number.isFinite(admin.savedAt) ? Number(admin.savedAt) : null;
      this.#savedCopies.lists = savedAt;
      // Until a load succeeds this session, the lists in use are this copy.
      if (this.lastLoadedAt === 0) {
        this.#savedCopies.listsInUse = savedAt;
      }
      restored = true;
    }

    if (this.viewerPubkey) {
      const viewer = /** @type {any} */ (
        await this.storage.read(this.storageKeyFor("viewer", true))
      );
      if (viewer?.schemaVersion === this.schemaVersion) {
        // A field the viewer object gave is known; the cache only fills the rest.
        if (!this.#viewerKnows.follows) {
          this.trust.setContacts(viewer.contacts ?? []);
        }
        this.trust.setBlocks(viewer.blocks ?? []);
        if (!this.#viewerKnows.mutes) {
          this.trust.setMutes(viewer.mutes ?? []);
        }
        if (!this.#viewerKnows.mutedEvents) {
          this.trust.setMutedEvents(viewer.mutedEvents ?? []);
        }
        for (const [key, override] of viewer.overrides ?? []) {
          this.overrides.set(key, override);
        }
        this.#savedCopies.viewer = Number.isFinite(viewer.savedAt) ? Number(viewer.savedAt) : null;
        restored = true;
      }
    }

    this.diagnostics.hydratedFromCache = restored;
    return restored;
  }

  /**
   * Restore the root's policy from a saved copy, at any age. Only the
   * deployment's root's copy is taken, it is checked as a fresh document
   * would be, and it never replaces a newer copy already seen this session.
   *
   * @param {any} saved - `rootPolicy` from the saved copy
   * @param {string} root - The deployment's root
   */
  #hydrateRootPolicy(saved, root) {
    if (!saved || typeof saved !== "object" || !root || normalizePubkey(saved.publisher ?? "") !== root) {
      return;
    }
    const copy =
      saved.copy && Number.isFinite(saved.copy.created_at) && typeof saved.copy.id === "string"
        ? { created_at: Number(saved.copy.created_at), id: saved.copy.id }
        : null;
    const seen = this.#policyCopy;
    if (seen && (!copy || seen.id === copy.id || isOlderCopy(/** @type {any} */ (copy), seen))) {
      return;
    }
    let policy;
    try {
      policy = normalizePolicyDefinition(saved.document);
    } catch {
      return;
    }
    if (copy) this.#policyCopy = copy;
    this.policies.setRootPolicy(policy);
  }

  /**
   * Ingest an event that arrived on a live subscription.
   *
   * Subscriptions previously called ingestEvent directly, so state fetched at
   * load was verified and the identical state arriving live was not — an
   * attacker only had to wait. Verification is async, so this wraps it.
   *
   * @param {NostrEvent} event
   * @returns {Promise<boolean>}
   */
  async #ingestFromSubscription(event) {
    if (this.verifySignature) {
      const [verified] = await this.#verified([event]);
      if (!verified) {
        return false;
      }
      return this.ingestEvent(verified, { verified: true });
    }
    return this.ingestEvent(event, { verified: true });
  }

  /**
   * Verify a batch of events when a verifier is configured.
   * @param {NostrEvent[]} events
   * @returns {Promise<NostrEvent[]>}
   */
  async #verified(events) {
    if (!this.verifySignature) {
      return events;
    }
    const verified = await verifyEvents(events, this.verifySignature);
    this.diagnostics.rejectedSignatures += events.length - verified.length;
    return verified;
  }

  /**
   * Load administrative state from relays.
   *
   * Signatures are verified before anything authoritative is accepted, and
   * replaceable selection runs before ingestion so only the newest document per
   * coordinate reaches the stores.
   *
   * On relay failure the previous state is left intact and the runtime is
   * marked stale, rather than emptying moderation state because a relay blinked.
   *
   * @param {Object} [options]
   * @param {string[]} [options.authors] - Restrict to known contributor pubkeys
   * @param {boolean} [options.hydrateFirst] - Restore cached state before querying
   * @param {boolean} [options.persistAfter] - Persist state after a successful load
   * @returns {Promise<number>} Number of events ingested
   */
  async loadAdministrativeState({ authors, hydrateFirst = true, persistAfter = true } = {}) {
    // A load the application asks for stands in for a pending quiet retry.
    this.#cancelLoadRetry();
    if (hydrateFirst) {
      await this.hydrate();
    }

    // Narrowed to the exact documents governance uses. An unfiltered query for
    // kinds 30078 and 30000 asks a relay for every application-data and
    // people-list event in existence: a self-inflicted denial of service on
    // page load, and a privacy problem since it pulls unrelated app data.
    const identifiers = GOVERNANCE_SCOPES.map(
      (scope) => `${this.namespace}:governance:${scope}:v1`,
    );

    /** @type {any} */
    const canonicalFilter = {
      kinds: [CANONICAL_KIND],
      "#d": identifiers,
      limit: DEFAULT_ADMIN_LIMIT,
    };
    /** @type {any} */
    const legacyFilter = {
      kinds: [LEGACY_KIND],
      "#d": LEGACY_IDENTIFIERS,
      limit: DEFAULT_ADMIN_LIMIT,
    };

    if (authors?.length) {
      canonicalFilter.authors = authors;
      legacyFilter.authors = authors;
    }

    const ingestAllowed = Boolean(this.verifySignature || this.trustUnsignedEvents);
    if (!ingestAllowed && this.holdWhileUnread) {
      this.#logOnce(
        "error",
        "BitGate: no signature check is set, so the operator's lists can't be read and everything from strangers waits. " +
          "Pass `verifySignature` to createBitGate (or, for local tests only, `trustUnsignedEvents: true`).",
      );
    }

    /** @type {Set<string>} Relays that answered with an end of stored results. */
    const answered = new Set();
    let events;
    try {
      events = await this.transport.list([canonicalFilter, legacyFilter], {
        onAnswer: (/** @type {string} */ relay) => answered.add(String(relay)),
      });
    } catch (error) {
      this.stale = true;
      this.#settleListsState();
      this.emit("stale", { reason: "relay-unreachable", error: String(error) });
      this.#scheduleLoadRetry({ authors, persistAfter });
      throw error;
    }

    const verified = await this.#verified(events);
    const effective = Array.from(selectReplaceable(verified).values());
    for (const event of effective) {
      this.ingestEvent(event, { verified: true });
    }

    // Which of the root's lists are read, from this response, the relays that
    // answered (relaysAnswered) and what earlier reads found known empty
    // (knownEmpty). The same inputs BitFeed's resolveAccess takes.
    const root = this.configuredRoot || this.admin.authority.root;
    if (root && ingestAllowed) {
      const checked = new Set(verified.map((event) => JSON.stringify(eventFields(event))));
      const clock = this.now();
      const read = resolveListsRead(events, {
        signer: root,
        namespace: this.namespace,
        now: clock > 0 ? clock : Number.POSITIVE_INFINITY,
        relaysAnswered: answered.size,
        knownEmpty: this.knownEmpty,
        isVerified: (event) => !this.verifySignature || checked.has(JSON.stringify(eventFields(event))),
      });
      for (const row of read.lists) {
        if (row.futureDated.length || row.status === "unreadable") {
          // A copy that can't be read, or one dated ahead, holds the list,
          // even over a saved known-empty answer.
          this.admin.markListsUnread([row.list]);
        } else if (row.status === "known_empty") {
          this.admin.markListsRead([row.list], "known-empty");
        } else if (row.status === "ok" || row.status === "empty") {
          this.admin.markListsRead([row.list], "read");
        }
        // not_found: no news. A list read earlier (a saved copy) stays read.
      }
      for (const line of knownEmptyNotices(read)) {
        this.#logOnce("info", line);
      }
    }

    this.stale = false;
    this.lastLoadedAt = this.now();
    this.#savedCopies.listsInUse = null;
    this.#settleListsState();
    // Relays that timed out finish a load without an error but with lists
    // unread: that is retried too, until every list is read.
    if (this.listsState === "unreachable") {
      this.#scheduleLoadRetry({ authors, persistAfter });
    } else {
      this.#loadRetry.attempt = 0;
    }

    if (persistAfter) {
      await this.persist();
    }

    return effective.length;
  }

  /**
   * After a load that failed, or that finished with an operator list still
   * unread (`listsState` "unreachable"), try again quietly: at each of
   * `loadRetryDelays` in turn, then every last one, until a load reads every
   * list, the application loads itself, or destroy(). A failed retry throws
   * nothing; it emits `stale` like any failed load.
   *
   * @param {{ authors?: string[], persistAfter?: boolean }} options
   */
  #scheduleLoadRetry(options) {
    const delays = this.loadRetryDelays;
    if (this.destroyed || !delays.length) {
      return;
    }
    const delay = delays[Math.min(this.#loadRetry.attempt, delays.length - 1)];
    this.#loadRetry.attempt += 1;
    const timer = setTimeout(() => {
      this.#loadRetry.timer = null;
      if (this.destroyed) return;
      const attempt = this.#loadRetry.attempt;
      this.loadAdministrativeState({ ...options, hydrateFirst: false })
        .then(() => this.emit("load-retried", { attempt, ok: true }))
        .catch(() => this.emit("load-retried", { attempt, ok: false }));
    }, delay);
    // A retry alone never keeps a Node process alive.
    /** @type {any} */ (timer)?.unref?.();
    this.#loadRetry.timer = timer;
  }

  #cancelLoadRetry() {
    if (this.#loadRetry.timer !== null) {
      clearTimeout(this.#loadRetry.timer);
      this.#loadRetry.timer = null;
    }
  }

  /**
   * When the saved copies read back were saved, unix seconds, or null when
   * none was read. `lists` is the copy of the operator's lists and roles,
   * `viewer` the viewer's follows, mutes, blocks and choices. A copy is used at
   * any age; a load, or a field the viewer object gives, replaces it.
   * @returns {{ lists: number | null, viewer: number | null }}
   */
  get savedAt() {
    return { lists: this.#savedCopies.lists, viewer: this.#savedCopies.viewer };
  }

  /**
   * When the saved copy the operator's lists come from was saved, while no
   * load has replaced it this session; otherwise undefined.
   * @returns {number | undefined}
   */
  get listsAsOf() {
    return this.#savedCopies.listsInUse ?? undefined;
  }

  /**
   * The root's lists found known empty (two or more relays answered and none
   * had a copy), as BitFeed names them: `"<signer-hex>:<d>"`, sorted. Kept in
   * the saved copy, so the next load starts from them.
   * @returns {string[]}
   */
  get knownEmpty() {
    const root = this.configuredRoot || this.admin.authority.root;
    if (!root) return [];
    return [...this.admin.listsRead.entries()]
      .filter(([, how]) => how === "known-empty")
      .map(([kind]) => `${root}:${canonicalIdentifier(this.namespace, kind)}`)
      .sort();
  }

  /** Set listsState after a load finished or failed, and say so if it moved. */
  #settleListsState() {
    const next = this.admin.unreadLists().size ? "unreachable" : "read";
    if (next !== this.listsState) {
      this.listsState = next;
      this.emit("change", { source: "lists" });
    }
  }

  /**
   * Decrypt and apply the viewer's own private mute entries.
   *
   * Requires a signer exposing NIP-44 decryption. Without one the entries stay
   * unread, which is a degradation rather than a failure — public mutes still
   * apply.
   *
   * @param {NostrEvent} event
   * @returns {Promise<number>} Number of private entries applied
   */
  async #absorbPrivateMutes(event) {
    const decrypt = this.signer?.nip44?.decrypt ?? this.signer?.decrypt;
    if (typeof decrypt !== "function") {
      return 0;
    }

    let entries;
    try {
      entries = await decodePrivateMuteEntries(event, {
        viewerPubkey: this.viewerPubkey,
        decrypt: (pubkey, ciphertext) => decrypt.call(this.signer, pubkey, ciphertext),
      });
    } catch {
      return 0;
    }

    if (!entries.length) {
      return 0;
    }

    // A viewer's own mutes are viewer state, not a trusted-mute signal: they
    // are a personal preference, not evidence about the target.
    const combined = new Set([...this.trust.mutes, ...entries.map((entry) => entry.pubkey)]);
    this.trust.setMutes(combined);
    this.diagnostics.privateMutesApplied = entries.length;
    return entries.length;
  }

  /**
   * Load NIP-65 relay lists for a set of authors.
   *
   * Fetched from the configured relays, since a relay list is the one thing
   * that cannot be fetched using itself.
   *
   * @param {string[]} authors
   * @returns {Promise<number>} Number of lists learned
   */
  async loadRelayLists(authors) {
    const pubkeys = Array.from(new Set((authors ?? []).map((key) => normalizePubkey(key)).filter(Boolean)));
    if (!pubkeys.length) {
      return 0;
    }

    let learned = 0;
    for (const chunkOfAuthors of chunk(pubkeys, this.chunkSize)) {
      let events;
      try {
        events = await this.transport.list([
          { kinds: [RELAY_LIST_KIND], authors: chunkOfAuthors },
        ]);
      } catch (error) {
        this.emit("stale", { reason: "relay-lists-unreachable", error: String(error) });
        continue;
      }

      for (const event of selectReplaceable(await this.#verified(events)).values()) {
        if (this.ingestEvent(event, { verified: true })) {
          learned += 1;
        }
      }
    }

    return learned;
  }

  /**
   * Load NIP-32 labels published by a set of labellers.
   *
   * Labels only take effect for labellers the roster grants a contribution
   * capability, so this is safe to point at any labeller: an untrusted one's
   * labels reduce to nothing. Fetched from the configured relays.
   *
   * @param {string[]} labellers - Pubkeys whose labels to read
   * @returns {Promise<number>} Number of label events ingested
   */
  async loadLabels(labellers) {
    const authors = Array.from(
      new Set((labellers ?? []).map((key) => normalizePubkey(key)).filter(Boolean)),
    );
    if (!authors.length) {
      return 0;
    }

    let ingested = 0;
    for (const chunkOfAuthors of chunk(authors, this.chunkSize)) {
      let events;
      try {
        events = await this.transport.list([{ kinds: [LABEL_KIND], authors: chunkOfAuthors }]);
      } catch (error) {
        this.emit("stale", { reason: "labels-unreachable", error: String(error) });
        continue;
      }

      for (const event of selectReplaceable(await this.#verified(events)).values()) {
        if (this.ingestEvent(event, { verified: true })) {
          ingested += 1;
        }
      }
    }

    return ingested;
  }

  /**
   * Load the viewer's follow list and adopt it as the trust graph.
   *
   * @returns {Promise<number>} Number of contacts adopted
   */
  async loadContacts() {
    if (!this.viewerPubkey) {
      return 0;
    }

    let events;
    try {
      events = await this.transport.list([
        { kinds: [CONTACT_LIST_KIND], authors: [this.viewerPubkey] },
      ]);
    } catch (error) {
      this.emit("stale", { reason: "contacts-unreachable", error: String(error) });
      return 0;
    }

    for (const event of selectReplaceable(await this.#verified(events)).values()) {
      this.ingestEvent(event, { verified: true });
    }

    return this.trust.contacts.size;
  }

  /**
   * Load trusted mute lists using the outbox model.
   *
   * Each contact publishes their mute list to their own write relays, so a
   * query against a fixed relay set finds only the subset who happen to write
   * where this deployment reads. Fetching per-author from their advertised
   * relays is the difference between a trust graph that works and one that
   * silently reports low counts.
   *
   * Falls back to the configured relays for anyone with no published relay
   * list — dropping them would be worse than querying the wrong place.
   *
   * @param {Object} [options]
   * @param {boolean} [options.discoverRelays] - Fetch relay lists first
   * @returns {Promise<number>} Number of mute lists ingested
   */
  async loadTrustedMuteLists({ discoverRelays = true } = {}) {
    const owners = Array.from(this.trust.trustSet);
    if (!owners.length) {
      return 0;
    }

    if (discoverRelays) {
      await this.loadRelayLists(owners);
    }

    const grouped = groupAuthorsByWriteRelay(owners, this.relayLists, {
      fallback: this.defaultRelays,
    });

    let ingested = 0;
    for (const [relay, authors] of grouped) {
      for (const authorChunk of chunk(authors, this.chunkSize)) {
        let events;
        try {
          events = await this.transport.list(
            [{ kinds: [MUTE_LIST_KIND], authors: authorChunk }],
            { relays: [relay] },
          );
        } catch (error) {
          this.emit("stale", { reason: "mute-lists-unreachable", relay, error: String(error) });
          continue;
        }

        for (const event of selectReplaceable(await this.#verified(events)).values()) {
          if (this.ingestEvent(event, { verified: true })) {
            ingested += 1;
          }
        }
      }
    }

    return ingested;
  }

  /**
   * Subscribe to the mute lists published by the viewer's trusted contacts.
   *
   * Without this the trusted-mute store never populates in a real deployment:
   * mute lists are published by each contact under their own key, so they have
   * to be fetched per author rather than per target.
   *
   * @returns {{ close: () => void }}
   */
  subscribeToTrustedMuteLists() {
    const owners = Array.from(this.trust.trustSet);

    /** @type {Array<{ close: () => void }>} */
    const opened = [];
    for (const authorChunk of chunk(owners, this.chunkSize)) {
      if (!authorChunk.length) continue;
      opened.push(
        this.transport.subscribe([{ kinds: [MUTE_LIST_KIND], authors: authorChunk }], {
          onEvent: (event) => void this.#ingestFromSubscription(event),
        }),
      );
    }

    const handle = {
      close: () => {
        for (const subscription of opened) {
          subscription.close();
        }
        this.subscriptions.delete(handle);
        this.diagnostics.subscriptions = this.subscriptions.size;
      },
    };

    this.subscriptions.add(handle);
    this.diagnostics.subscriptions = this.subscriptions.size;
    return handle;
  }

  /**
   * Resolve community-curated lists the root has pointed at.
   *
   * Curators publish under their own keys; the root only publishes references.
   * Each resolved list is merged with a source marker so a consumer can tell a
   * federated denial from a direct administrative one.
   *
   * @param {Array<{ curator: string, identifier: string, kind: number }>} sources
   * @returns {Promise<number>} Number of curator lists merged
   */
  async loadCommunitySources(sources) {
    let merged = 0;

    for (const source of sources ?? []) {
      let events;
      try {
        events = await this.transport.list([
          { kinds: [source.kind], authors: [source.curator], "#d": [source.identifier] },
        ]);
      } catch (error) {
        this.emit("stale", { reason: "community-source-unreachable", source, error: String(error) });
        continue;
      }

      const effective = Array.from(selectReplaceable(await this.#verified(events)).values());
      for (const event of effective) {
        const contribution = decodeContribution(event) ?? decodeLegacyList(event);
        if (!contribution) {
          continue;
        }
        this.admin.upsertContribution({
          ...contribution,
          source: `${source.curator}:${source.identifier}`,
        });
        merged += 1;
      }
    }

    return merged;
  }

  /**
   * Subscribe to reports for the currently active targets.
   *
   * Targets are chunked into bounded filters rather than one subscription per
   * target.
   *
   * @returns {{ close: () => void }}
   */
  subscribeToActiveTargetReports() {
    const eventIds = [];
    const pubkeys = [];

    for (const target of this.activeTargets.values()) {
      if (target.type === "event") {
        eventIds.push(target.id);
      } else if (target.type === "user") {
        pubkeys.push(target.pubkey);
      }
    }

    /** @type {Array<{ close: () => void }>} */
    const opened = [];

    for (const ids of chunk(eventIds, this.chunkSize)) {
      if (!ids.length) continue;
      opened.push(
        this.transport.subscribe([{ kinds: [REPORT_KIND], "#e": ids }], {
          onEvent: (event) => void this.#ingestFromSubscription(event),
        }),
      );
    }

    for (const keys of chunk(pubkeys, this.chunkSize)) {
      if (!keys.length) continue;
      opened.push(
        this.transport.subscribe([{ kinds: [REPORT_KIND], "#p": keys }], {
          onEvent: (event) => void this.#ingestFromSubscription(event),
        }),
      );
    }

    const handle = {
      close: () => {
        for (const subscription of opened) {
          subscription.close();
        }
        this.subscriptions.delete(handle);
        this.diagnostics.subscriptions = this.subscriptions.size;
      },
    };

    this.subscriptions.add(handle);
    this.diagnostics.subscriptions = this.subscriptions.size;
    return handle;
  }

  /**
   * Set the active targets whose evidence should be kept fresh.
   * @param {GovernanceTarget[]} targets
   */
  setActiveTargets(targets) {
    this.activeTargets.clear();
    for (const target of targets ?? []) {
      if (isValidTarget(target)) {
        this.activeTargets.set(getTargetKey(target), target);
      }
    }
    this.emit("active-targets", { count: this.activeTargets.size });
  }

  /**
   * Switch the viewer, or tell BitGate more about the current one.
   *
   * Takes a hex key, as it always has, or a BitViewer v1 object (see
   * `viewer.js` and BitFeed's docs/nostr.md). When the key changes,
   * viewer-specific state is cleared so one account's blocks, mutes, and
   * overrides can never leak into another's session.
   *
   * From an object, BitGate uses `follows` (the trust graph), `mutes.pubkeys`
   * and `mutes.events` (the `viewer-mute` reason). A field that is missing is
   * not known and is left as it is, so a cache or a relay may fill it; an
   * empty array is known to be empty and replaces it. `relays`, `interests`,
   * `mutes.hashtags` and `mutes.words` are carried for other blocks: BitGate
   * judges keys, notes and addresses, not text. `session` is never read.
   *
   * @param {string | import('./viewer.js').BitViewer} viewer
   * @throws {TypeError} When an object has a field of the wrong type
   */
  setViewer(viewer) {
    if (viewer !== null && typeof viewer === "object") {
      this.#setViewerObject(viewer);
      return;
    }
    const normalized = normalizePubkey(/** @type {string} */ (viewer) ?? "");
    this.#viewerKnows = { follows: false, mutes: false, mutedEvents: false };
    if (normalized === this.viewerPubkey) {
      this.#viewer = { pubkey: normalized };
      return;
    }
    this.#switchViewer(normalized);
    this.#viewer = { pubkey: normalized };
  }

  /**
   * The viewer as last given to {@link setViewer}: the BitViewer object
   * itself, unchanged and uncopied (its `session` included, which BitGate
   * never reads), or `{ pubkey }` when a key was given. Pass it on to BitFeed
   * as it is.
   *
   * @returns {import('./viewer.js').BitViewer | { pubkey: string }}
   */
  get viewer() {
    return this.#viewer;
  }

  /** @param {import('./viewer.js').BitViewer} given */
  #setViewerObject(given) {
    const read = readViewer(given);
    if (read.pubkey !== this.viewerPubkey) {
      this.#switchViewer(read.pubkey);
    }
    this.#viewer = given;
    this.#viewerKnows = {
      follows: read.follows !== undefined,
      mutes: read.mutes.pubkeys !== undefined,
      mutedEvents: read.mutes.events !== undefined,
    };
    if (read.follows !== undefined) {
      this.trust.setContacts(read.follows);
    }
    if (read.mutes.pubkeys !== undefined) {
      this.trust.setMutes(read.mutes.pubkeys);
    }
    if (read.mutes.events !== undefined) {
      this.trust.setMutedEvents(read.mutes.events);
    }
  }

  /** @param {string} pubkey - Normalized hex, or "" */
  #switchViewer(pubkey) {
    this.viewerPubkey = pubkey;
    this.#revision += 1;
    this.#dropAll();
    this.trust.clearViewerState();
    this.overrides.clearOverrides();
    this.emit("viewer", { pubkey });
  }

  /**
   * Build a snapshot for the pure evaluator.
   *
   * Memoized until a store reports a change, so repeated evaluation over one
   * feed reuses a single materialized view of state.
   *
   * @returns {GovernanceSnapshot}
   */
  snapshot() {
    if (this.cachedSnapshot) {
      return this.cachedSnapshot;
    }

    this.cachedSnapshot = {
      authority: this.admin.authority,
      admin: this.admin.state,
      trust: { contacts: this.trust.contacts, seeds: this.trust.seeds },
      reports: this.reports.toRecordMap(),
      trustedMutes: this.mutes.toRecordMap(),
    };
    // No root means no operator, so no list to wait for.
    if (this.holdWhileUnread && (this.configuredRoot || this.admin.authority.root)) {
      const unread = this.admin.unreadLists();
      if (unread.size) this.cachedSnapshot.unread = unread;
    }
    return this.cachedSnapshot;
  }

  /**
   * The current snapshot fingerprint, computed once per snapshot.
   *
   * The operator's lists and roles come in as the fingerprints their store
   * keeps (computed once per change to them), not as the lists themselves,
   * so neither a report nor a list change re-hashes a long list here.
   * @returns {string}
   */
  snapshotFingerprint() {
    if (!this.cachedSnapshotFingerprint) {
      const snapshot = this.snapshot();
      const policy = this.policies.policy;
      this.cachedSnapshotFingerprint = fingerprint({
        authority: this.admin.authorityFingerprint,
        admin: this.admin.fingerprint,
        reports: snapshot.reports,
        trustedMutes: snapshot.trustedMutes,
        policy: { id: policy.id, version: policy.version, layers: this.policies.layersKey },
      });
    }
    return this.cachedSnapshotFingerprint;
  }

  /** @returns {ViewerState} */
  viewerState() {
    return {
      blocks: this.trust.blocks,
      mutes: this.trust.mutes,
      mutedEvents: this.trust.mutedEvents,
      overrides: this.overrides.toMap(),
    };
  }

  /** Drop every cached decision: this runtime's, and every request cache's as it's next used. */
  #dropAll() {
    this.#generation += 1;
    this.#changes = [];
    this.#changesFrom = this.#revision;
    this.decisionCache.clear();
  }

  /**
   * Drop cached decisions.
   *
   * With no argument every entry is dropped; with target keys, only decisions
   * for those targets across all profiles.
   *
   * @param {string[]} [targetKeys]
   */
  invalidateDecisions(targetKeys) {
    // Any change that reaches a decision also invalidates the materialized
    // snapshot it was derived from. Request caches (per viewer, and the one
    // for the current viewer) drop what read a named target as they're next
    // used, or everything when no target is named.
    this.#revision += 1;
    this.cachedSnapshot = null;
    this.cachedSnapshotFingerprint = "";

    if (!targetKeys) {
      this.#dropAll();
      return;
    }
    this.#changes.push({ revision: this.#revision, targetKeys: [...targetKeys] });
    if (this.#changes.length > MAX_KEPT_CHANGES) {
      this.#changesFrom = /** @type {{ revision: number }} */ (this.#changes.shift()).revision;
    }
    const affected = new Set(targetKeys);
    for (const cacheKey of Array.from(this.decisionCache.keys())) {
      // Cache keys are `${profile}|${targetKey}`.
      const targetKey = cacheKey.slice(cacheKey.indexOf("|") + 1);
      if (affected.has(targetKey)) {
        this.decisionCache.delete(cacheKey);
      }
    }
  }

  /**
   * Decide about an item: the one entry point.
   *
   * Two forms, told apart by shape:
   *
   * - `evaluate({ item, action?, viewer?, profile? })`: what `viewer` may do
   *   with `item`. `item` is a target, a Nostr event, or a hex key, npub,
   *   note1 or naddr. `action` (default `"view"`) picks the profile of that
   *   name when the policy has one, else the default profile (`profile` names
   *   one outright), and says which axis to read (`axisForAction`). The
   *   decision keeps all four axes and adds `action` and `axis`.
   *   Without `viewer`, the runtime's current viewer is used, as always. With
   *   one (a BitViewer v1 object or a key), the decision is for that person
   *   and changes nothing in the runtime: its `follows` and `mutes` count for
   *   the call only, and blocks and overrides apply only when its key is the
   *   current viewer's. Decisions for a viewer object are cached per object.
   * - `evaluate(target, { profile?, surface? })`: one target, as before.
   *
   * @param {{ item: unknown, action?: string, viewer?: string | import('./viewer.js').BitViewer, profile?: string } | GovernanceTarget} request
   * @param {Object} [options] - For the target form only
   * @param {string} [options.profile]
   * @param {string} [options.surface]
   * @returns {GovernanceDecision & { action?: string, axis?: import('@bitgate/core').DecisionAxis, policyLayer?: import('./stores.js').PolicyLayer }}
   * @throws {TypeError} When the argument is neither form
   */
  evaluate(request, options = {}) {
    if (request !== null && typeof request === "object" && !Array.isArray(request)) {
      if ("item" in request) {
        return this.#evaluateRequest(/** @type {any} */ (request));
      }
      if ("type" in request) {
        return this.#evaluateTarget(/** @type {GovernanceTarget} */ (request), options);
      }
    }
    throw new TypeError(
      'evaluate takes { item, action?, viewer?, profile? } or a target { type: "user" | "event" | "address", … }',
    );
  }

  /**
   * @param {{ item: unknown, action?: unknown, viewer?: unknown, profile?: unknown }} request
   */
  #evaluateRequest({ item, action = "view", viewer, profile }) {
    if (typeof action !== "string" || !action.trim()) {
      throw new TypeError("evaluate: action must be a non-empty string");
    }
    if (profile !== undefined && (typeof profile !== "string" || !profile.trim())) {
      throw new TypeError("evaluate: profile must be a non-empty string");
    }
    const policy = this.policies.policy;
    const profileName = /** @type {string | undefined} */ (
      profile ?? (Object.hasOwn(policy.profiles, action) ? action : undefined)
    );
    const resolved = resolveProfile(policy, { surface: action, policyProfile: profileName });
    if (profileName === undefined && !Object.hasOwn(ACTION_AXES, action) && !Object.hasOwn(resolved.actionAxes ?? {}, action)) {
      // An action that is neither a profile in any layer nor an action the
      // default profile knows: said once, so the fallback isn't silent.
      this.#logOnce(
        "warn",
        `BitGate: no policy profile is named "${action}" in any layer (pinned, root or default), ` +
          `so the default profile "${policy.defaultProfile}" decides it.`,
      );
    }
    const axis = axisForAction(action, resolved);
    const policyLayer = this.policies.layerOf(profileName ?? policy.defaultProfile);
    const targets = itemTargets(item);

    const key = requestKey(profileName ?? "", action, targets.map(getTargetKey));
    if (viewer === undefined) {
      if (!this.#requestCache || !this.#catchUp(this.#requestCache)) {
        this.#requestCache = { generation: this.#generation, revision: this.#revision, decisions: new RequestDecisions(this.maxCachedDecisions) };
      }
      const kept = this.#requestCache.decisions.get(key);
      if (kept) {
        this.diagnostics.cacheHits += 1;
        return kept;
      }
      const decisions = targets.map((target) => this.#evaluateTarget(target, { profile: profileName }));
      const decision = deepFreeze({ ...(decisions.length === 1 ? decisions[0] : composeDecisions(decisions)), action, axis, policyLayer });
      this.#requestCache.decisions.set(key, decision);
      return decision;
    }

    const cache = this.#viewerCache(viewer);
    const cached = cache.decisions.get(key);
    if (cached) {
      this.diagnostics.cacheHits += 1;
      return cached;
    }
    const context = {
      surface: profileName ?? "default",
      policyProfile: profileName,
      policy,
      now: this.now(),
      snapshotFingerprint: this.snapshotFingerprint(),
    };
    const decisions = targets.map((target) => evaluateTarget(target, cache.snapshot, context, cache.viewerState));
    const decision = deepFreeze({ ...(decisions.length === 1 ? decisions[0] : composeDecisions(decisions)), action, axis, policyLayer });
    this.diagnostics.cacheMisses += 1;
    cache.decisions.set(key, decision);
    return decision;
  }

  /**
   * Bring a request cache up to date: true when it can be kept, having dropped
   * the decisions that read a target changed since, false when it must be
   * rebuilt (a whole drop since, or more changes than `#changes` keeps).
   * @param {{ generation: number, revision: number, decisions: RequestDecisions }} cache
   */
  #catchUp(cache) {
    if (cache.revision === this.#revision) return true;
    if (cache.generation !== this.#generation || cache.revision < this.#changesFrom) return false;
    /** @type {Set<string>} */
    const changed = new Set();
    for (const change of this.#changes) {
      if (change.revision > cache.revision) for (const targetKey of change.targetKeys) changed.add(targetKey);
    }
    cache.decisions.drop(changed);
    cache.revision = this.#revision;
    return true;
  }

  /**
   * Why a decision came out as it did, for the axis an action reads.
   *
   * Takes a decision, or a request as {@link evaluate} takes it (`{ item,
   * action?, viewer?, profile? }`), which is evaluated first. Pure and local:
   * nothing is fetched. A named `action` reads the axis the decision's own
   * profile gives it (`actionAxes`). `stale` is true when the last load could
   * not reach the relays, so the lists behind the decision may be out of date.
   * `asOf` (unix seconds) is there when the operator's lists come from a saved
   * copy that no load has replaced this session: when that copy was saved.
   * `policyLayer` says which policy layer the deciding profile came from:
   * `"pinned"`, `"root"` or `"default"`.
   *
   * @param {any} decisionOrRequest
   * @param {{ action?: string, axis?: import('@bitgate/core').DecisionAxis, words?: import('@bitgate/core').ExplanationWords }} [options]
   * @returns {import('@bitgate/core').Explanation & { stale: boolean, asOf?: number, policyLayer?: import('./stores.js').PolicyLayer }}
   */
  explain(decisionOrRequest, options = {}) {
    const decision =
      decisionOrRequest !== null && typeof decisionOrRequest === "object" && "item" in decisionOrRequest
        ? this.evaluate(decisionOrRequest)
        : decisionOrRequest;
    let axis = options.axis;
    if (!axis && options.action && decision?.policyProfile && Object.hasOwn(this.policies.policy.profiles, decision.policyProfile)) {
      axis = axisForAction(options.action, this.policies.policy.profiles[decision.policyProfile]);
    }
    const asOf = this.listsAsOf;
    const policyLayer = decision?.policyLayer;
    return Object.freeze({
      ...explain(decision, { ...options, axis }),
      stale: this.stale === true,
      ...(asOf === undefined ? {} : { asOf }),
      ...(policyLayer === undefined ? {} : { policyLayer }),
    });
  }

  /**
   * The snapshot and viewer state for a per-call viewer. A viewer object keeps
   * its cache until a decision may change; a key string gets a fresh one each
   * call.
   *
   * @param {unknown} viewer
   */
  #viewerCache(viewer) {
    const isObject = viewer !== null && typeof viewer === "object";
    if (isObject) {
      const kept = this.#viewerCaches.get(/** @type {object} */ (viewer));
      if (kept && kept.revision === this.#revision) {
        return kept;
      }
      if (kept && this.#catchUp(kept)) {
        // Reports, mutes or overrides changed: the snapshot (and, for the
        // current viewer, the overrides) are read again; the viewer's own
        // follows and mutes can't have changed without a whole drop.
        kept.snapshot = { ...this.snapshot(), trust: kept.snapshot.trust };
        if (kept.current) kept.viewerState = { ...kept.viewerState, overrides: this.overrides.toMap() };
        return kept;
      }
    }

    let read;
    if (isObject) {
      read = readViewer(/** @type {any} */ (viewer));
    } else if (typeof viewer === "string") {
      read = readViewer(viewer.trim() ? { pubkey: viewer } : {});
    } else {
      throw new TypeError("evaluate: viewer must be a BitViewer object or a key");
    }

    const current = read.pubkey !== "" && read.pubkey === this.viewerPubkey;
    /** @param {string[] | undefined} given @param {Set<string>} own */
    const known = (given, own) => (given !== undefined ? new Set(given) : current ? own : new Set());
    const base = this.snapshot();
    /** @type {ViewerCache} */
    const entry = {
      generation: this.#generation,
      revision: this.#revision,
      current,
      snapshot: { ...base, trust: { contacts: known(read.follows, this.trust.contacts), seeds: this.trust.seeds } },
      viewerState: {
        blocks: current ? this.trust.blocks : new Set(),
        mutes: known(read.mutes.pubkeys, this.trust.mutes),
        mutedEvents: known(read.mutes.events, this.trust.mutedEvents),
        overrides: current ? this.overrides.toMap() : new Map(),
      },
      decisions: new RequestDecisions(this.maxCachedDecisions),
    };
    if (isObject) {
      this.#viewerCaches.set(/** @type {object} */ (viewer), entry);
    }
    return entry;
  }

  /**
   * Evaluate one target for the runtime's current viewer, through the cache.
   * @param {GovernanceTarget} target
   * @param {{ profile?: string, surface?: string }} [options]
   * @returns {GovernanceDecision}
   */
  #evaluateTarget(target, { profile, surface } = {}) {
    const cacheKey = `${profile ?? ""}|${getTargetKey(target)}`;
    const cached = this.decisionCache.get(cacheKey);
    if (cached) {
      this.diagnostics.cacheHits += 1;
      return cached;
    }

    const decision = evaluateTarget(
      target,
      this.snapshot(),
      {
        surface: surface ?? profile ?? "default",
        policyProfile: profile,
        policy: this.policies.policy,
        now: this.now(),
        snapshotFingerprint: this.snapshotFingerprint(),
      },
      this.viewerState(),
    );

    const layer = this.policies.layerOf(profile ?? this.policies.policy.defaultProfile);
    if (layer) /** @type {any} */ (decision).policyLayer = layer;

    this.diagnostics.cacheMisses += 1;
    // Frozen because the cache hands out the same object to every caller; a
    // consumer mutating a decision would otherwise corrupt later reads.
    this.decisionCache.set(cacheKey, deepFreeze(decision));

    if (this.decisionCache.size > this.maxCachedDecisions) {
      // Maps iterate in insertion order, so the first key is the least
      // recently added — good enough eviction for a cache whose miss cost is
      // one pure evaluation.
      const oldest = this.decisionCache.keys().next().value;
      if (oldest !== undefined) {
        this.decisionCache.delete(oldest);
      }
    }

    return decision;
  }

  /**
   * Evaluate many targets against one snapshot.
   * @param {GovernanceTarget[]} targets
   * @param {Object} [options]
   * @param {string} [options.profile]
   * @param {string} [options.surface]
   * @returns {Map<string, GovernanceDecision>}
   */
  evaluateMany(targets, { profile, surface } = {}) {
    /** @type {Map<string, GovernanceDecision>} */
    const results = new Map();
    for (const target of targets ?? []) {
      if (!isValidTarget(target)) {
        continue;
      }
      const key = getTargetKey(target);
      if (!results.has(key)) {
        results.set(key, this.evaluate(target, { profile, surface }));
      }
    }
    return results;
  }

  /**
   * Export governance state as a portable, JSON-serializable snapshot.
   *
   * Contributions are exported as published rather than as reduced state, so an
   * import re-derives effective state against whatever roster is current. A
   * snapshot of *conclusions* would silently outlive the authority that
   * produced them.
   *
   * @returns {Object}
   */
  exportState() {
    return {
      schemaVersion: this.schemaVersion,
      applicationId: this.applicationId,
      namespace: this.namespace,
      exportedAt: this.now(),
      authority: {
        root: this.admin.authority.root ?? "",
        actors: this.admin.authority.actors,
        protectedActors: this.admin.authority.protectedActors,
      },
      contributions: this.admin.contributions,
      effectiveState: serializeAdminState(this.admin.state),
      policy: { id: this.policies.policy.id, version: this.policies.policy.version },
      fingerprints: {
        root: this.admin.rootFingerprint,
        admin: this.admin.fingerprint,
        trust: this.trust.fingerprint,
      },
    };
  }

  /**
   * Import a snapshot produced by {@link exportState}.
   *
   * Rejects a snapshot from a different schema version or namespace rather than
   * attempting a migration.
   *
   * @param {any} snapshot
   * @returns {boolean} Whether the snapshot was applied
   */
  importState(snapshot) {
    if (!snapshot || typeof snapshot !== "object") {
      return false;
    }
    if (snapshot.schemaVersion !== this.schemaVersion) {
      return false;
    }
    if (snapshot.namespace && snapshot.namespace !== this.namespace) {
      return false;
    }

    if (snapshot.authority) {
      this.admin.setRoles(snapshot.authority);
    }
    if (Array.isArray(snapshot.contributions)) {
      this.admin.setContributions(snapshot.contributions);
    }
    return true;
  }

  /**
   * Whether an actor holds a capability under the current roster.
   * @param {string} pubkey
   * @param {import('@bitgate/core').GovernanceCapability} capability
   * @returns {boolean}
   */
  can(pubkey, capability) {
    return hasCapability(pubkey, capability, this.admin.authority);
  }

  /**
   * Every capability an actor holds under the current roster.
   * @param {string} pubkey
   * @returns {import('@bitgate/core').GovernanceCapability[]}
   */
  capabilitiesOf(pubkey) {
    return getActorCapabilities(pubkey, this.admin.authority);
  }

  /**
   * What the current viewer is allowed to do.
   * @returns {import('@bitgate/core').GovernanceCapability[]}
   */
  viewerCapabilities() {
    return this.viewerPubkey ? this.capabilitiesOf(this.viewerPubkey) : [];
  }

  /** Diagnostic summary for support and debugging. */
  describe() {
    return {
      applicationId: this.applicationId,
      namespace: this.namespace,
      viewerPubkey: this.viewerPubkey,
      policyId: this.policies.policy.id,
      policyVersion: this.policies.policy.version,
      policyLayers: this.policies.layers,
      rootFingerprint: this.admin.rootFingerprint,
      adminFingerprint: this.admin.fingerprint,
      trustFingerprint: this.trust.fingerprint,
      activeTargets: this.activeTargets.size,
      stale: this.stale,
      lastLoadedAt: this.lastLoadedAt,
      savedAt: this.savedAt,
      listsAsOf: this.listsAsOf,
      signatureVerification: this.verifySignature ? "enabled" : "disabled",
      ...this.diagnostics,
      // Derived from live state, so it is computed after the counters rather
      // than stored alongside them where a stale copy could shadow it.
      relayListsKnown: this.relayLists.size,
    };
  }

  /**
   * Close every subscription and drop every listener.
   *
   * Idempotent: calling destroy twice is safe, because applications tear down
   * from more than one place.
   */
  destroy() {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.#cancelLoadRetry();

    for (const subscription of Array.from(this.subscriptions)) {
      subscription.close();
    }
    this.subscriptions.clear();

    for (const unsubscribe of this.storeUnsubscribes) {
      unsubscribe();
    }

    this.decisionCache.clear();
    this.cachedSnapshot = null;
    this.cachedSnapshotFingerprint = "";
    this.admin.clear();
    this.trust.clear();
    this.reports.clear();
    this.mutes.clear();
    this.policies.clear();
    this.overrides.clearOverrides();
    this.overrides.clear();
    this.clear();
  }
}

/**
 * Create a runtime.
 * @param {ConstructorParameters<typeof GovernanceRuntime>[0]} options
 * @returns {GovernanceRuntime}
 */
export function createBitGate(options) {
  return new GovernanceRuntime(options);
}

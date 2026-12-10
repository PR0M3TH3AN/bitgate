// @bitgate/nostr
//
// Codecs translating Nostr events into the core's vocabulary. Event formats
// live here so the core never learns which kind stores roles, which `d`
// identifier is used, or how a legacy list is shaped.

export {
  bech32Decode,
  convertBits,
  decodeNpub,
  decodeNote,
  decodeNaddr,
  encodeNpub,
  bech32Encode,
  normalizePubkeyInput,
  normalizeEventIdInput,
} from "./nip19.js";

export {
  getTagValue,
  getTags,
  coordinateOf,
  selectReplaceable,
  selectLatest,
  verifyEvents,
  eventFields,
  eventCopyKey,
} from "./replaceable.js";

export {
  CANONICAL_KIND,
  CANONICAL_VERSION,
  MAX_POLICY_BYTES,
  canonicalIdentifier,
  parseIdentifier,
  isCanonicalGovernanceEvent,
  decodeContribution,
  decodeAddressCoordinate,
  isWireHex64,
  encodeAddressCoordinate,
  decodeRoles,
  decodePolicy,
  encodeContribution,
  encodeRoles,
} from "./canonical.js";

export {
  REPORT_KIND,
  isRelayHint,
  normalizeCategory,
  extractReportType,
  decodeReport,
  encodeReport,
} from "./reports.js";

export {
  MUTE_LIST_KIND,
  extractMuteCategory,
  decodeMuteList,
  decodePrivateMuteEntries,
  toMuteRecords,
  encodeMuteList,
} from "./mutes.js";

export {
  RELAY_LIST_KIND,
  normalizeRelayUrl,
  decodeRelayList,
  groupAuthorsByWriteRelay,
  encodeRelayList,
} from "./relayList.js";

export {
  CONTACT_LIST_KIND,
  decodeContactList,
  encodeContactList,
} from "./contacts.js";

export {
  LABEL_KIND,
  labelTargets,
  decodeLabels,
  labelsToContributions,
  encodeLabel,
  contributionToLabel,
} from "./labels.js";

export {
  LEGACY_KIND,
  LEGACY_IDENTIFIERS,
  LEGACY_EDITORS_IDENTIFIER,
  LEGACY_COMMUNITY_SOURCES_IDENTIFIER,
  isLegacyAdminEvent,
  decodeLegacyList,
  decodeLegacyEditors,
  decodeLegacyCommunitySources,
  decodeMixedContributions,
} from "./legacy.js";

export { ROLE_SET_KIND, resolveAuthorityRoster } from "./roster.js";

/**
 * @typedef {import('./replaceable.js').NostrEvent} NostrEvent
 * @typedef {import('./replaceable.js').SignatureVerifier} SignatureVerifier
 * @typedef {import('./reports.js').DecodedReport} DecodedReport
 * @typedef {import('./mutes.js').DecodedMuteList} DecodedMuteList
 * @typedef {import('./relayList.js').RelayList} RelayList
 * @typedef {import('./listsRead.js').ListsRead} ListsRead
 * @typedef {import('./listsRead.js').ListReadRow} ListReadRow
 * @typedef {import('./contacts.js').ContactList} ContactList
 * @typedef {import('./labels.js').Label} Label
 * @typedef {import('./labels.js').LabelMapping} LabelMapping
 */
export {
  MAX_FUTURE_SECONDS,
  MAX_ROOT_KEYS,
  MAX_SCOPED_LIST_ENTRIES,
  MAX_SUBJECT_IDENTIFIER_BYTES,
  SCOPED_LIST_REFUSALS,
  SCOPED_LIST_SCOPES,
  SCOPED_LIST_VERSION,
  decodeScopedList,
  encodeScopedList,
  formatSubjectCoordinate,
  isSubjectIdentifier,
  parseScopedListIdentifier,
  parseSubjectCoordinate,
  resolveScopedList,
  scopedListAuthority,
  scopedListIdentifier,
  scopedListToContribution,
} from "./scopedLists.js";
export {
  CURATION_SET_KIND,
  CURATION_SET_LIMITS,
  NSWP_WORLD_KIND,
  curationSetToContribution,
  parseCurationSet,
  readCurationSet,
  resolveCurationSet,
} from "./curationSets.js";
export {
  NAMED_DECISIONS,
  NAMED_LISTS,
  LISTING_COORDINATE,
  NAMED_LIST_ROLES,
  contributionsForDecision,
  encodeNamedList,
  namedListIdentifier,
  namedListOf,
  parseListingCoordinate,
  parseItemCoordinate,
  parseWorldCoordinate,
  WORLD_COORDINATE,
  ITEM_COORDINATE,
  readNamedList,
  resolveNamedLists,
} from "./namedLists.js";
export {
  keepVerified,
  readContributionLists,
  readLabelContributions,
  resolveVerifiedRoster,
} from "./verified.js";
export {
  TERM_MAX_LENGTH,
  TERM_SCOPES,
  decodeTermList,
  encodeTermList,
  normalizeTerm,
  resolveTermLists,
} from "./termLists.js";

export {
  LIST_MAX_FUTURE_SECONDS,
  OPERATOR_LISTS,
  checkPlannedList,
  chooseCurrentList,
  normalizeListEntry,
  operatorListAddress,
  planListChange,
  planNewList,
  readListEntries,
} from "./listChange.js";

export {
  DENY_LIST_KINDS,
  LIST_KINDS,
  isListRead,
  knownEmptyNotices,
  listKindOf,
  resolveListsRead,
} from "./listsRead.js";

// BitVid's moderation verdict, mapped onto the canonical decision and back.
//
// BitVid decorates each video with `video.moderation`: booleans for what the
// card does (blur the thumbnail, block autoplay, hide), the reason for each,
// the trusted counts behind them, a viewer's "show anyway", and `original`, the
// state before that override. The fields and their meaning are characterized
// from the pinned reference commit's js/services/moderationDecorator.js (see
// docs/reference-map.md); nothing here imports BitVid.
//
// Two directions, not symmetric:
//
// - fromBitvidModeration(moderation) → { decision, rest } loses nothing:
//   toBitvidModeration(decision, { rest }) gives the same object back. What
//   the decision can say, it says (axes, reasons with the effects each asked
//   for, counts); `rest` holds only what a decision has no place for, such as
//   display names and timestamps.
// - toBitvidModeration(decision) shows a decision with BitVid's fields. BitVid
//   has fewer states than the decision: no "deny" apart from "hide", no
//   interaction deny apart from blocking autoplay, no transaction axis. Those
//   distinctions are not shown; docs/legacy-mapping.md lists them.

import { createNeutralDecision, effectSeverity, isReasonId } from "@bitgate/core";

/**
 * @typedef {import('@bitgate/core').GovernanceDecision} GovernanceDecision
 * @typedef {import('@bitgate/core').GovernanceReason} GovernanceReason
 */

/**
 * BitVid's hide reasons for the two trust signals, by canonical reason id.
 * Every other cause of a hide (an operator's block, a viewer's block, an
 * allowlist miss, an unread list) has no BitVid name: BitVid's own access
 * control drops such an item before decorating it. The mapping writes the
 * canonical id as the hide reason, so nothing is lost.
 */
export const BITVID_HIDE_REASONS = Object.freeze({
  "trusted-mute-threshold": "trusted-mute-hide",
  "trusted-report-threshold": "trusted-report-hide",
});

/**
 * BitVid's fields that carry something no decision has, so they are kept
 * aside (in `rest`) rather than mapped: display names, each reporter's latest
 * report time (`trustedReporters`), the raw report summary, and when the
 * viewer chose "show anyway" (`viewerOverride.updatedAt`; that they chose it
 * is mapped, as `viewer-override`).
 */
export const BITVID_UNMAPPED_FIELDS = Object.freeze([
  "reporterDisplayNames",
  "trustedMuterDisplayNames",
  "trustedReporters",
  "summary",
  "viewerOverride",
]);

const SOFTENING = new Set(["viewer-override", "surface-policy-bypass"]);
const COUNTS = new Set(["trusted-mute", "trusted-report"]);

/**
 * JSON with object keys sorted, so two values compare equal whatever order
 * their keys were written in.
 * @param {unknown} value
 * @returns {string}
 */
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(/** @type {any} */ (value)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

/** @param {"visibility" | "interaction" | "ranking"} axis @param {string | undefined} effect */
const severity = (axis, effect) => (effect ? effectSeverity(axis, effect) : -1);

/**
 * The strongest effect the reasons asked for on one axis, before anything
 * softened it.
 * @param {readonly GovernanceReason[]} reasons
 * @param {"visibility" | "interaction" | "ranking"} axis
 * @param {string} floor
 */
function asked(reasons, axis, floor) {
  let strongest = floor;
  for (const reason of reasons) {
    if (SOFTENING.has(reason.id)) continue;
    const effect = /** @type {Record<string, string> | undefined} */ (reason.effects)?.[axis];
    if (effect && severity(axis, effect) > severity(axis, strongest)) strongest = effect;
  }
  return strongest;
}

/** @param {unknown} value */
const count = (value) => (Number.isFinite(value) ? Math.max(0, Math.floor(/** @type {number} */ (value))) : 0);

/**
 * Show a decision with BitVid's moderation fields.
 *
 * @param {GovernanceDecision} decision
 * @param {{ rest?: { fields?: Record<string, unknown>, omit?: string[] } }} [options] -
 *   `rest` as `fromBitvidModeration` returned it, to give back what the
 *   decision had no place for
 * @returns {Record<string, any>}
 */
export function toBitvidModeration(decision, options = {}) {
  if (!decision || typeof decision !== "object" || !Array.isArray(decision.reasons)) {
    throw new TypeError("toBitvidModeration takes a decision");
  }
  const reasons = decision.reasons;
  const has = (/** @type {string} */ id) => reasons.some((reason) => reason.id === id);
  const find = (/** @type {string} */ id) => reasons.find((reason) => reason.id === id);
  const evidence = /** @type {any} */ (decision.evidence ?? {});

  // Counts: BitVid shows the reports of one type, the one with the most.
  const byCategory = /** @type {Record<string, number>} */ (evidence.trustedReportsByCategory ?? {});
  let reportType = "";
  let trustedCount = 0;
  for (const [category, total] of Object.entries(byCategory)) {
    if (count(total) > trustedCount) {
      reportType = category;
      trustedCount = count(total);
    }
  }
  if (!trustedCount) {
    const threshold = find("trusted-report-threshold");
    const report = find("trusted-report");
    reportType = threshold?.category ?? report?.category ?? "";
    trustedCount = count(threshold?.count ?? report?.count);
  }
  const trustedMuteCount = count(find("trusted-mute")?.count ?? evidence.trustedMuteTotal);
  const viewerMuted = has("viewer-mute");
  const overridden = has("viewer-override");
  const bypassed = has("surface-policy-bypass");

  // Before a viewer's "show anyway": what the reasons asked for, under the
  // surface's ceiling when it declines to hide.
  const askedVisibility = asked(reasons, "visibility", "allow");
  const before = overridden ? askedVisibility : decision.visibility.effect;
  // The evaluator tags every reason of one step with that step's effects, so
  // a count (trusted-mute) can carry the hide its threshold fired. The first
  // reason other than a count is the cause: a threshold, or a block.
  const hiding = reasons.filter(
    (reason) => !SOFTENING.has(reason.id) && severity("visibility", /** @type {any} */ (reason.effects)?.visibility) >= severity("visibility", "hide"),
  );
  const hideCause = hiding.find((reason) => !COUNTS.has(reason.id)) ?? hiding[0];
  const hideTriggered = severity("visibility", askedVisibility) >= severity("visibility", "hide");
  const hideReason = hideTriggered && hideCause ? /** @type {Record<string, string>} */ (BITVID_HIDE_REASONS)[hideCause.id] ?? hideCause.id : "";
  const hideBypass = hideTriggered && bypassed ? "feed-policy" : "";
  const hidden = hideTriggered && !hideBypass && severity("visibility", before) >= severity("visibility", "hide");

  const blurThumbnail = severity("visibility", before) >= severity("visibility", "restrict") || viewerMuted;
  const fromReports = reasons.some(
    (reason) => reason.id === "trusted-report-threshold" && severity("visibility", /** @type {any} */ (reason.effects)?.visibility) >= severity("visibility", "restrict"),
  );
  const blurReason = !blurThumbnail
    ? ""
    : hideTriggered
      ? hideReason
      : fromReports
        ? "trusted-report"
        : viewerMuted
          ? "viewer-mute"
          : reasons.find((reason) => !SOFTENING.has(reason.id) && /** @type {any} */ (reason.effects)?.visibility)?.id ?? "";

  const interactionBefore = overridden ? asked(reasons, "interaction", "allow") : decision.interaction.effect;
  const blockAutoplay = severity("interaction", interactionBefore) >= severity("interaction", "require-explicit-action") || viewerMuted;

  const original = {
    blockAutoplay,
    blurThumbnail,
    hidden,
    hideReason,
    hideCounts: hideTriggered ? { trustedMuteCount, trustedReportCount: trustedCount } : null,
    hideBypass,
    hideTriggered,
    blurReason,
  };

  /** @type {Record<string, any>} */
  const moderation = {
    reportType,
    trustedCount,
    reporterPubkeys: Array.isArray(evidence.trustedReporterPubkeys) ? [...evidence.trustedReporterPubkeys] : [],
    trustedMuted: trustedMuteCount > 0,
    trustedMuters: Array.isArray(evidence.trustedMuterPubkeys) ? [...evidence.trustedMuterPubkeys] : [],
    trustedMuteCount,
    original,
  };
  // BitVid's decorator carries viewerMuted only when something set it.
  if (viewerMuted) moderation.viewerMuted = true;
  // As BitVid's decorator does, the blur reason stays under "show anyway".
  if (blurReason) moderation.blurReason = blurReason;
  if (overridden) {
    Object.assign(moderation, { blockAutoplay: false, blurThumbnail: false, hidden: false, viewerOverride: { showAnyway: true } });
  } else {
    Object.assign(moderation, { blockAutoplay, blurThumbnail, hidden });
    if (hideReason) moderation.hideReason = hideReason;
    if (original.hideCounts) moderation.hideCounts = { ...original.hideCounts };
    if (hideBypass) moderation.hideBypass = hideBypass;
  }

  const rest = options.rest;
  for (const key of rest?.omit ?? []) delete moderation[key];
  for (const [key, value] of Object.entries(rest?.fields ?? {})) moderation[key] = structuredClone(value);
  return moderation;
}

/**
 * Read BitVid's moderation verdict as a canonical decision, losing nothing.
 *
 * @param {Record<string, any>} moderation - A video's `moderation` object
 * @param {{ key?: string }} [options]
 * @returns {{ decision: GovernanceDecision, rest: { fields: Record<string, unknown>, omit: string[] } }}
 *   `rest.fields` holds what the decision has no place for, and `rest.omit`
 *   the fields BitVid left out that the mapping would otherwise add. Pass
 *   `rest` back to `toBitvidModeration` to get the same object.
 */
export function fromBitvidModeration(moderation, options = {}) {
  if (!moderation || typeof moderation !== "object") {
    throw new TypeError("fromBitvidModeration takes a video's moderation object");
  }
  const m = moderation;
  const original = m.original && typeof m.original === "object" ? m.original : m;
  const reportType = typeof m.reportType === "string" ? m.reportType : "";
  const trustedCount = count(m.trustedCount);
  const trustedMuteCount = count(m.trustedMuteCount ?? (Array.isArray(m.trustedMuters) ? m.trustedMuters.length : 0));
  const viewerMuted = m.viewerMuted === true;
  const category = reportType || undefined;

  /** @type {GovernanceReason[]} */
  const reasons = [];
  /** @param {string} id @param {Record<string, unknown>} [detail] @param {Record<string, string>} [effects] */
  const add = (id, detail = {}, effects) => {
    /** @type {any} */
    const reason = { id };
    for (const [field, value] of Object.entries(detail)) if (value !== undefined) reason[field] = value;
    if (effects && Object.keys(effects).length) reason.effects = effects;
    reasons.push(reason);
  };

  if (viewerMuted) add("viewer-mute", {}, { visibility: "restrict", interaction: "require-explicit-action" });

  const hideReason = typeof original.hideReason === "string" ? original.hideReason : "";
  const hideTriggered = original.hideTriggered === true || original.hidden === true;
  const reportHide = hideTriggered && hideReason === "trusted-report-hide";
  const muteHide = hideTriggered && hideReason === "trusted-mute-hide";

  if (trustedCount > 0) add("trusted-report", { count: trustedCount, category });
  const blurFromReports = original.blurReason === "trusted-report" || (reportHide && original.blurThumbnail === true);
  const autoplayFromReports = original.blockAutoplay === true && !viewerMuted && trustedCount > 0;
  if (reportHide || blurFromReports || autoplayFromReports) {
    /** @type {Record<string, string>} */
    const effects = {};
    if (reportHide) effects.visibility = "hide";
    else if (blurFromReports) effects.visibility = "restrict";
    if (autoplayFromReports) effects.interaction = "require-explicit-action";
    add("trusted-report-threshold", { count: trustedCount, category }, effects);
  }

  if (trustedMuteCount > 0) add("trusted-mute", { count: trustedMuteCount }, { ranking: "downrank" });
  if (muteHide) add("trusted-mute-threshold", { count: trustedMuteCount }, { visibility: "hide" });

  // A hide reason that is itself a canonical id (written by toBitvidModeration
  // for causes BitVid has no name for) comes back as that reason.
  if (hideTriggered && !reportHide && !muteHide && isReasonId(hideReason)) {
    add(hideReason, {}, { visibility: "hide" });
  }
  if (hideTriggered && original.hideBypass === "feed-policy") add("surface-policy-bypass");
  if (m.viewerOverride?.showAnyway === true) add("viewer-override");

  const decision = createNeutralDecision({ key: options.key ?? "" });
  decision.reasons = reasons;
  decision.visibility.effect = m.hidden === true ? "hide" : m.blurThumbnail === true ? "restrict" : "allow";
  decision.interaction.effect = m.blockAutoplay === true ? "require-explicit-action" : "allow";
  if (trustedMuteCount > 0) decision.ranking = { effect: "downrank", weight: 1 };
  /** @type {any} */ (decision).evidence = {
    trustedReportsByCategory: reportType && trustedCount ? { [reportType]: trustedCount } : {},
    trustedReportTotal: trustedCount,
    trustedReporterPubkeys: Array.isArray(m.reporterPubkeys) ? [...m.reporterPubkeys] : [],
    trustedMuteTotal: trustedMuteCount,
    trustedMuterPubkeys: Array.isArray(m.trustedMuters) ? [...m.trustedMuters] : [],
    personalMute: viewerMuted,
  };

  // Whatever the decision cannot give back is kept as it was.
  const shown = toBitvidModeration(decision);
  /** @type {Record<string, unknown>} */
  const fields = {};
  for (const [key, value] of Object.entries(m)) {
    if (!(key in shown) || stable(shown[key]) !== stable(value)) {
      fields[key] = structuredClone(value);
    }
  }
  const omit = Object.keys(shown).filter((key) => !(key in m));
  return { decision, rest: { fields, omit } };
}

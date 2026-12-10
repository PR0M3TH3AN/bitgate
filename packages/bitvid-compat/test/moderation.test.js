// BitVid's moderation verdict ↔ the canonical decision.
//
// The BitVid objects below are characterized from the pinned reference
// commit's js/services/moderationDecorator.js at the reference thresholds
// (blur and autoplay at 3 trusted reports, a spam hide at 5, a mute hide at 20
// trusted muters). Nothing here imports BitVid.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { runConformanceCase } from "@bitgate/testing/conformance";

import {
  BITVID_UNMAPPED_FIELDS,
  REFERENCE_POLICY,
  fromBitvidModeration,
  toBitvidModeration,
} from "../src/index.js";

const REPORTER = "01".repeat(32);
const MUTER = "02".repeat(32);

/** The decorator's output for a video, with nothing objecting. */
const base = (/** @type {Record<string, any>} */ over = {}) => ({
  reportType: "",
  trustedCount: 0,
  trustedReporters: [],
  reporterPubkeys: [],
  reporterDisplayNames: [],
  trustedMuted: false,
  trustedMuters: [],
  trustedMuteCount: 0,
  trustedMuterDisplayNames: [],
  blockAutoplay: false,
  blurThumbnail: false,
  hidden: false,
  original: {
    blockAutoplay: false,
    blurThumbnail: false,
    hidden: false,
    hideReason: "",
    hideCounts: null,
    hideBypass: "",
    hideTriggered: false,
    blurReason: "",
  },
  ...over,
});

const reports = (/** @type {number} */ n, type = "nudity") => ({
  reportType: type,
  trustedCount: n,
  trustedReporters: [{ pubkey: REPORTER, latest: 1_749_000_000 }],
  reporterPubkeys: [REPORTER],
  reporterDisplayNames: ["alice"],
});

const mutes = (/** @type {number} */ n) => ({
  trustedMuted: true,
  trustedMuters: [MUTER],
  trustedMuteCount: n,
  trustedMuterDisplayNames: ["bob"],
});

const spamHide = {
  blockAutoplay: true,
  blurThumbnail: true,
  hidden: true,
  hideTriggered: true,
  hideReason: "trusted-report-hide",
  hideCounts: { trustedMuteCount: 0, trustedReportCount: 5 },
  hideBypass: "",
  blurReason: "trusted-report-hide",
};

const muteHide = {
  blockAutoplay: false,
  blurThumbnail: true,
  hidden: true,
  hideTriggered: true,
  hideReason: "trusted-mute-hide",
  hideCounts: { trustedMuteCount: 20, trustedReportCount: 0 },
  hideBypass: "",
  blurReason: "trusted-mute-hide",
};

// At the top level, the decorator writes hideBypass only when it is set.
const { hideTriggered: _t, hideBypass: _b, ...spamHideShown } = spamHide;
const { hideTriggered: _u, hideBypass: _c, ...muteHideShown } = muteHide;

/**
 * name → [BitVid verdict, the decision's visibility, interaction, ranking, reason ids]
 * @type {Record<string, [Record<string, any>, string, string, string, string[]]>}
 */
const CASES = {
  clean: [base(), "allow", "allow", "normal", []],
  "reports below the blur": [base(reports(2)), "allow", "allow", "normal", ["trusted-report"]],
  "blur and autoplay from reports": [
    base({
      ...reports(3),
      blockAutoplay: true,
      blurThumbnail: true,
      blurReason: "trusted-report",
      original: { ...base().original, blockAutoplay: true, blurThumbnail: true, blurReason: "trusted-report" },
    }),
    "restrict",
    "require-explicit-action",
    "normal",
    ["trusted-report", "trusted-report-threshold"],
  ],
  "spam hide": [
    base({ ...reports(5, "spam"), ...spamHideShown, original: spamHide }),
    "hide",
    "require-explicit-action",
    "normal",
    ["trusted-report", "trusted-report-threshold"],
  ],
  "mutes below the hide": [base(mutes(4)), "allow", "allow", "downrank", ["trusted-mute"]],
  "mute hide": [
    base({ ...mutes(20), ...muteHideShown, original: muteHide }),
    "hide",
    "allow",
    "downrank",
    ["trusted-mute", "trusted-mute-threshold"],
  ],
  "home declines the mute hide": [
    base({
      ...mutes(20),
      blurThumbnail: true,
      // The decorator keeps the hide reason and counts when a surface declines the hide.
      hideReason: "trusted-mute-hide",
      hideCounts: { trustedMuteCount: 20, trustedReportCount: 0 },
      hideBypass: "feed-policy",
      blurReason: "trusted-mute-hide",
      original: { ...muteHide, hidden: false, hideBypass: "feed-policy" },
    }),
    "restrict",
    "allow",
    "downrank",
    ["trusted-mute", "trusted-mute-threshold", "surface-policy-bypass"],
  ],
  "show anyway on home, over a mute hide home had declined": [
    base({
      ...mutes(20),
      blurReason: "trusted-mute-hide",
      viewerOverride: { showAnyway: true, updatedAt: 1_749_500_000_000 },
      original: { ...muteHide, hidden: false, hideBypass: "feed-policy" },
    }),
    "allow",
    "allow",
    "downrank",
    ["trusted-mute", "trusted-mute-threshold", "surface-policy-bypass", "viewer-override"],
  ],
  "viewer muted": [
    base({
      viewerMuted: true,
      blockAutoplay: true,
      blurThumbnail: true,
      blurReason: "viewer-mute",
      original: { ...base().original, blockAutoplay: true, blurThumbnail: true, blurReason: "viewer-mute" },
    }),
    "restrict",
    "require-explicit-action",
    "normal",
    ["viewer-mute"],
  ],
  "show anyway over a spam hide": [
    base({
      ...reports(5, "spam"),
      blurReason: "trusted-report-hide",
      viewerOverride: { showAnyway: true, updatedAt: 1_749_500_000_000 },
      original: spamHide,
    }),
    "allow",
    "allow",
    "normal",
    ["trusted-report", "trusted-report-threshold", "viewer-override"],
  ],
};

describe("BitVid's verdict → canonical decision, losing nothing", () => {
  it.each(Object.entries(CASES))("%s", (_name, [moderation, visibility, interaction, ranking, ids]) => {
    const { decision, rest } = fromBitvidModeration(moderation);
    expect(decision.visibility.effect).toBe(visibility);
    expect(decision.interaction.effect).toBe(interaction);
    expect(decision.ranking.effect).toBe(ranking);
    expect(decision.reasons.map((reason) => reason.id)).toEqual(ids);

    // Only what no decision carries is set aside, and nothing is added.
    for (const key of Object.keys(rest.fields)) {
      expect(BITVID_UNMAPPED_FIELDS, `${key} was not mapped`).toContain(key);
    }
    expect(rest.omit).toEqual([]);

    // And it comes back exactly.
    expect(toBitvidModeration(decision, { rest })).toEqual(moderation);
  });

  it("keeps a hide BitVid carried over from an earlier pass, which no reason explains", () => {
    const sticky = base({
      ...reports(1),
      blurThumbnail: true,
      hidden: true,
      hideReason: "trusted-hide",
      hideCounts: { trustedMuteCount: 0, trustedReportCount: 9 },
      blurReason: "trusted-hide",
      original: {
        ...base().original,
        blurThumbnail: true,
        hidden: true,
        hideReason: "trusted-hide",
        hideCounts: { trustedMuteCount: 0, trustedReportCount: 9 },
        hideTriggered: true,
        blurReason: "trusted-hide",
      },
    });
    const { decision, rest } = fromBitvidModeration(sticky);
    expect(decision.visibility.effect).toBe("hide");
    expect(toBitvidModeration(decision, { rest })).toEqual(sticky);
  });

  it("refuses what is not a moderation object", () => {
    expect(() => fromBitvidModeration(/** @type {any} */ (null))).toThrow(TypeError);
    expect(() => toBitvidModeration(/** @type {any} */ ({}))).toThrow(TypeError);
  });
});

describe("canonical decision → BitVid's fields", () => {
  const ROOT = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
  const dir = join(ROOT, "fixtures", "bitvid", "cases");
  const fixtures = Object.fromEntries(
    readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        const fixture = JSON.parse(readFileSync(join(dir, name), "utf8"));
        return [fixture.name, runConformanceCase(fixture, REFERENCE_POLICY).decision];
      }),
  );

  it("shows the characterization corpus as BitVid would", () => {
    expect(toBitvidModeration(fixtures["home-hide-bypass"])).toMatchObject({
      hidden: false,
      blurThumbnail: true,
      hideBypass: "feed-policy",
      blurReason: "trusted-mute-hide",
      original: { hideTriggered: true, hideReason: "trusted-mute-hide" },
    });
    expect(toBitvidModeration(fixtures["spam-report-hide-threshold"])).toMatchObject({
      hidden: true,
      hideReason: "trusted-report-hide",
    });
    expect(toBitvidModeration(fixtures["admin-user-deny"])).toMatchObject({ hidden: true, hideReason: "admin-user-deny" });
    expect(toBitvidModeration(fixtures["trusted-mute-below-threshold"])).toMatchObject({
      hidden: false,
      blurThumbnail: false,
      blockAutoplay: false,
      trustedMuted: true,
    });
    expect(toBitvidModeration(fixtures["clean-target-allowed"])).toMatchObject({
      hidden: false,
      blurThumbnail: false,
      blockAutoplay: false,
    });
  });

  it("shows a viewer's override as BitVid's show anyway, keeping what it overrode", () => {
    const shown = toBitvidModeration(fixtures["viewer-override-softens-hide"]);
    expect(shown).toMatchObject({ hidden: false, blurThumbnail: false, viewerOverride: { showAnyway: true } });
    expect(shown.original.hideTriggered).toBe(true);
  });

  it("never shows a fixture less strictly than its decision", () => {
    for (const [name, decision] of Object.entries(fixtures)) {
      const shown = toBitvidModeration(decision);
      if (shown.viewerOverride) continue;
      const visibility = decision.visibility.effect;
      expect(shown.hidden, name).toBe(visibility === "hide" || visibility === "deny");
      if (visibility !== "allow" && visibility !== "warn") expect(shown.blurThumbnail, name).toBe(true);
      if (decision.interaction.effect !== "allow") expect(shown.blockAutoplay, name).toBe(true);
    }
  });
});

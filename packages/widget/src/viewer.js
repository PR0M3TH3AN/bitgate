// Viewer-facing governance elements.
//
// These render a decision the engine already made. They never decide anything:
// no thresholds, no precedence, no "if reports > n". If one of these needs a
// number, the number belongs in a policy profile.

import { explain } from "@bitgate/core";

import {
  GovernanceElement,
  defineElement,
  escapeHtml,
  shortenKey,
  targetFromAttributes,
  themeVar,
} from "./base.js";

/**
 * @typedef {import('@bitgate/core').GovernanceDecision} GovernanceDecision
 * @typedef {import('@bitgate/core').GovernanceTarget} GovernanceTarget
 */

/**
 * Default wording for reason identifiers.
 *
 * Deliberately overridable: the engine emits stable identifiers precisely so
 * that applications can phrase them for their own audience. A marketplace says
 * "this seller is suspended"; a video app says "hidden by moderators".
 *
 * @type {Record<string, string>}
 */
export const DEFAULT_REASON_TEXT = {
  "viewer-block": "You blocked this account",
  "viewer-mute": "You muted this account",
  "viewer-override": "You chose to show this",
  "admin-user-deny": "Restricted by moderators",
  "admin-event-deny": "This post was restricted by moderators",
  "admin-address-deny": "This listing was restricted by moderators",
  "community-user-deny": "Restricted by a community list",
  "trusted-report": "Reported by people you follow",
  "trusted-report-threshold": "Reported by enough people you follow",
  "trusted-mute": "Muted by people you follow",
  "trusted-mute-threshold": "Muted by enough people you follow",
  "allowlist-miss": "This account is not approved here",
  "protected-target": "This account cannot be restricted",
  "allow-overruled": "Also on an allow list; the block applies",
  "surface-policy-bypass": "Shown here despite restrictions",
  "policy-disabled": "Moderation is off for this view",
  "lists-unread": "Waiting for the operator's block list",
};

/**
 * What a held item says, while the operator's lists are being read and once
 * that has failed. Overridable like the reason text.
 */
export const DEFAULT_HELD_TEXT = {
  waiting: "Waiting for the operator's block list",
  "waiting-allow-list": "Waiting for the operator's list",
  unreachable: "Couldn't reach the operator's block list",
  "unreachable-allow-list": "Couldn't reach the operator's list",
  retry: "Retry",
};

/**
 * Turn reason identifiers into display text.
 * @param {GovernanceDecision} decision
 * @param {Record<string, string>} [overrides]
 * @returns {string[]}
 */
export function describeReasons(decision, overrides = {}) {
  const table = { ...DEFAULT_REASON_TEXT, ...overrides };
  return decision.reasons.map((reason) => table[reason.id] ?? reason.id);
}

/**
 * `<bitgate-veil>` — wraps content and applies a decision to it.
 *
 * Slotted content is always in the DOM; the element controls whether it is
 * shown, blurred, or replaced. Hidden content is removed from the accessibility
 * tree rather than merely visually covered, so a screen reader does not read
 * out something the viewer was not meant to see.
 *
 * Usage:
 *   <bitgate-veil><img src="..."></bitgate-veil>
 *   veil.runtime = runtime; veil.target = { type: "event", id, author };
 */
export class GovernanceVeil extends GovernanceElement {
  static get observedAttributes() {
    return ["profile", "target-user", "target-event", "target-author", "target-kind", "target-address"];
  }

  constructor() {
    super();
    /** @type {GovernanceTarget|null} */
    this._target = null;
    /** @type {Record<string, string>} */
    this.reasonText = {};
    /** @type {Partial<typeof DEFAULT_HELD_TEXT>} Replaces any of the held wording */
    this.heldText = {};
    /** @type {import('@bitgate/core').ExplanationWords | undefined} Wording for the line shown when Show anyway is withheld */
    this.explainWords = undefined;
    this._revealed = false;
    this._retrying = false;
  }

  get target() {
    // An explicitly assigned target wins; otherwise read it from markup.
    return this._target ?? targetFromAttributes(this);
  }

  set target(target) {
    this._target = target ?? null;
    this._revealed = false;
    this.render();
  }

  get profile() {
    return this.getAttribute("profile") ?? undefined;
  }

  attributeChangedCallback() {
    this.render();
  }

  /** The decision currently applied, or null when not evaluable. */
  get decision() {
    const target = this.target;
    if (!this.runtime || !target) {
      return null;
    }
    try {
      return this.runtime.evaluate(target, { profile: this.profile });
    } catch {
      return null;
    }
  }

  render() {
    if (!this.shadowRoot) {
      return;
    }

    const decision = this.decision;
    if (!decision) {
      this.renderHtml("<slot></slot>");
      return;
    }

    const effect = decision.visibility.effect;

    // Held while the operator's lists are unread. Nothing of the item is laid
    // out, so no blank space; one line says why, and once the read has given
    // up (within the relay time limit) it offers a retry. It stays held.
    const held = decision.reasons.find((reason) => reason.id === "lists-unread");
    if (held && (effect === "hide" || effect === "deny")) {
      const runtime = /** @type {any} */ (this.runtime);
      const unreachable = runtime?.listsState === "unreachable" && !this._retrying;
      const words = { ...DEFAULT_HELD_TEXT, ...this.heldText };
      const suffix = held.category === "allow-list" ? "-allow-list" : "";
      const line = /** @type {Record<string, string>} */ (words)[`${unreachable ? "unreachable" : "waiting"}${suffix}`];
      this.renderHtml(`
        <p class="held row" part="held" role="status">
          <span>${escapeHtml(line)}</span>
          ${unreachable ? `<button type="button" id="retry">${escapeHtml(words.retry)}</button>` : ""}
        </p>
      `);
      this.$("#retry")?.addEventListener("click", () => {
        this._retrying = true;
        this.emit("retry", { target: this.target });
        this.render();
        Promise.resolve(runtime?.loadAdministrativeState?.())
          .catch(() => {})
          .finally(() => {
            this._retrying = false;
            this.render();
          });
      });
      return;
    }

    // Show anyway only where the profile lets the visitor override, and
    // never on a deny. Where it's withheld, one line still says why, from
    // explain(), so there is always a reason even with no reason ids.
    const canReveal = decision.visibility.overridable !== false && effect !== "deny";
    const reasons = describeReasons(decision, this.reasonText);
    const why = canReveal
      ? reasons[0]
      : explain(decision, { action: "view", axis: "visibility", words: this.explainWords }).text;
    const reasonLine = why ? `<p class="reason" part="reason">${escapeHtml(why)}</p>` : "";

    // A hidden decision renders a disclosure rather than nothing at all:
    // silently vanishing content is indistinguishable from a bug, and leaves
    // no way to appeal.
    const hidden = effect === "hide" || effect === "deny";
    if (hidden && !this._revealed) {
      this.renderHtml(`
        <div class="veil stack" part="veil">
          <p part="notice">Content hidden</p>
          ${reasonLine}
          ${canReveal ? '<div class="row"><button type="button" id="reveal">Show anyway</button></div>' : ""}
          <div hidden aria-hidden="true"><slot></slot></div>
        </div>
      `);
      this.$("#reveal")?.addEventListener("click", () => {
        this._revealed = true;
        this.emit("revealed", { target: this.target, decision });
        this.render();
      });
      return;
    }

    const blurred = effect === "restrict" && !this._revealed;
    const warned = effect === "warn";

    this.renderHtml(`
      <style>
        .blurred { filter: blur(18px); pointer-events: none; user-select: none; }
        .overlay { position: relative; }
        .overlay .controls {
          position: absolute; inset: 0; display: grid; place-content: center;
          gap: 0.5em; text-align: center; padding: 1em;
        }
        .warn { color: ${themeVar("warn")}; }
      </style>
      <div class="overlay" part="container">
        <div class="${blurred ? "blurred" : ""}" part="content"><slot></slot></div>
        ${
          blurred
            ? `<div class="controls">
                 ${reasonLine}
                 ${
                   canReveal
                     ? `<div class="row" style="justify-content:center">
                   <button type="button" id="reveal">Show anyway</button>
                 </div>`
                     : ""
                 }
               </div>`
            : ""
        }
      </div>
      ${warned && reasons.length ? `<p class="reason warn" part="warning">${escapeHtml(reasons[0])}</p>` : ""}
    `);

    this.$("#reveal")?.addEventListener("click", () => {
      this._revealed = true;
      this.emit("revealed", { target: this.target, decision });
      this.render();
    });
  }
}

/**
 * `<bitgate-report>` — a report dialog.
 *
 * Reporting requires no capability: anyone may report, and whether the report
 * counts is decided later by each viewer's own trust graph. The element makes
 * that explicit rather than implying a report is an enforcement action.
 */
export class GovernanceReport extends GovernanceElement {
  constructor() {
    super();
    /** @type {GovernanceTarget|null} */
    this._target = null;
    /** @type {string[]} */
    this.categories = ["spam", "nudity", "profanity", "illegal", "malware", "impersonation", "other"];
    /** @type {import('@bitgate/runtime').GovernanceCommands|null} */
    this.commands = null;
    /**
     * The in-flight submission, or null when idle.
     * @type {Promise<void>|null}
     */
    this.pending = null;
    this._status = "";
  }

  static get observedAttributes() {
    return ["target-user", "target-event", "target-author", "target-kind", "target-address"];
  }

  get target() {
    return this._target ?? targetFromAttributes(this);
  }

  set target(target) {
    this._target = target ?? null;
    this._status = "";
    this.render();
  }

  attributeChangedCallback() {
    this.render();
  }

  render() {
    if (!this.shadowRoot) {
      return;
    }

    const options = this.categories
      .map((category) => `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`)
      .join("");

    this.renderHtml(`
      <form class="stack" part="form">
        <label class="stack">
          <span>Reason</span>
          <select id="category" part="select">${options}</select>
        </label>
        <label class="stack">
          <span>Details <span class="reason">(optional, public)</span></span>
          <textarea id="details" rows="3" part="textarea"></textarea>
        </label>
        <p class="reason">
          Reports are public Nostr events. Whether a report affects what someone
          sees depends on their own trust graph.
        </p>
        <div class="row">
          <button type="submit" id="submit" ${this.target && this.commands ? "" : "disabled"}>
            Submit report
          </button>
          <span class="reason" id="status">${escapeHtml(this._status)}</span>
        </div>
      </form>
    `);

    this.$("form")?.addEventListener("submit", (fromEvent) => {
      fromEvent.preventDefault();
      this.pending = this._submit();
    });
  }

  async _submit() {
    const target = this.target;
    if (!target || !this.commands) {
      return;
    }

    const category = /** @type {HTMLSelectElement} */ (this.$("#category"))?.value ?? "";
    const details = /** @type {HTMLTextAreaElement} */ (this.$("#details"))?.value ?? "";

    this._status = "Publishing…";
    this.render();

    const result = await this.commands.report(target, category, details);

    // Partial relay acceptance is success: the event exists on the network.
    this._status = result.ok ? "Report published" : `Failed: ${result.code}`;
    this.emit(result.ok ? "reported" : "report-failed", { target, category, result });
    this.render();
    this.pending = null;
  }
}

/**
 * `<bitgate-status>` — a compact readout of why something was affected.
 *
 * Shows counts when the profile exposes evidence, and contributor identities
 * only when it does. A surface that redacts evidence gets "reported by people
 * you follow" and no names.
 */
export class GovernanceStatus extends GovernanceElement {
  constructor() {
    super();
    /** @type {GovernanceTarget|null} */
    this._target = null;
    /** @type {Record<string, string>} */
    this.reasonText = {};
  }

  static get observedAttributes() {
    return ["profile", "target-user", "target-event", "target-author", "target-kind", "target-address"];
  }

  get target() {
    return this._target ?? targetFromAttributes(this);
  }

  set target(target) {
    this._target = target ?? null;
    this.render();
  }

  get profile() {
    return this.getAttribute("profile") ?? undefined;
  }

  attributeChangedCallback() {
    this.render();
  }

  render() {
    if (!this.shadowRoot) {
      return;
    }
    const target = this.target;
    if (!this.runtime || !target) {
      this.renderHtml("");
      return;
    }

    let decision;
    try {
      decision = this.runtime.evaluate(target, { profile: this.profile });
    } catch {
      this.renderHtml("");
      return;
    }

    // A runtime that returns nothing usable must not take the page down with
    // it; rendering no status is the correct degradation.
    if (!decision?.reasons) {
      this.renderHtml("");
      return;
    }

    const reasons = describeReasons(decision, this.reasonText);
    const evidence = decision.evidence;
    const reporters = evidence?.trustedReporterPubkeys ?? [];
    const muters = evidence?.trustedMuterPubkeys ?? [];

    this.renderHtml(`
      <div class="stack" part="status">
        <div class="row">
          <strong part="effect">${escapeHtml(decision.visibility.effect)}</strong>
          ${
            decision.ranking.effect === "downrank"
              ? `<span class="reason">downranked (${escapeHtml(decision.ranking.weight)})</span>`
              : ""
          }
          ${
            decision.transaction
              ? `<span class="reason">transaction: ${escapeHtml(decision.transaction.effect)}</span>`
              : ""
          }
        </div>
        ${
          reasons.length
            ? `<ul part="reasons">${reasons.map((text) => `<li>${escapeHtml(text)}</li>`).join("")}</ul>`
            : '<p class="reason">No governance signals</p>'
        }
        ${
          evidence
            ? `<p class="reason">
                 ${escapeHtml(evidence.trustedReportTotal)} trusted report(s),
                 ${escapeHtml(evidence.trustedMuteTotal)} trusted mute(s)
               </p>`
            : ""
        }
        ${
          reporters.length
            ? `<p class="reason">Reported by: ${reporters.map((key) => escapeHtml(shortenKey(key))).join(", ")}</p>`
            : ""
        }
        ${
          muters.length
            ? `<p class="reason">Muted by: ${muters.map((key) => escapeHtml(shortenKey(key))).join(", ")}</p>`
            : ""
        }
      </div>
    `);
  }
}

/**
 * Register the viewer elements.
 * @returns {string[]} Element names newly registered
 */
export function defineViewerElements() {
  const registered = [];
  if (defineElement("bitgate-veil", GovernanceVeil)) registered.push("bitgate-veil");
  if (defineElement("bitgate-report", GovernanceReport)) registered.push("bitgate-report");
  if (defineElement("bitgate-status", GovernanceStatus)) registered.push("bitgate-status");
  return registered;
}

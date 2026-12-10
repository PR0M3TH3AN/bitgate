// Why a decision came out the way it did, for the one axis an action reads.
//
// Pure and local: it reads only the decision it is given, so it can run
// anywhere a decision can (a page, a Worker, a test) and adds nothing the
// decision did not already hold. The stable contract is the structure and the
// reason ids. The English text is a default for convenience, not part of the
// contract: an application passes its own `words` (or ignores `text` and maps
// the ids itself).

import { axisForAction } from "./actions.js";
import { effectSeverity } from "./policy.js";

/**
 * @typedef {import('./actions.js').DecisionAxis} DecisionAxis
 * @typedef {import('./reasons.js').GovernanceReason} GovernanceReason
 * @typedef {import('./policy.js').GovernanceDecision} GovernanceDecision
 */

/**
 * @typedef {Object} ExplainedReason
 * @property {string} id
 * @property {string} [category]
 * @property {number} [count]
 * @property {number} [threshold]
 * @property {string} [source]
 * @property {string} text - Default wording, from `words`
 */

/**
 * @typedef {Object} Explanation
 * @property {string} action
 * @property {DecisionAxis} axis - The axis the action reads
 * @property {string} effect - That axis's effect on the decision
 * @property {boolean} governed - False when the decision does not govern this axis (a transaction no profile gate reaches)
 * @property {readonly ExplainedReason[]} causes - The reasons that asked for this effect or a stronger one on this axis
 * @property {readonly ExplainedReason[]} softened - Reasons that lowered it: a viewer's override, a surface that does not hide
 * @property {readonly ExplainedReason[]} notes - Every other reason on the decision
 * @property {string} text - One line in the default wording
 */

/**
 * @typedef {Object} ExplanationWords
 * @property {Partial<Record<DecisionAxis | "ungoverned", Record<string, string>>>} [effects] - Per axis, per effect
 * @property {Record<string, string>} [reasons] - Per reason id. `{count}`, `{people}`, `{category}`, `{threshold}` and `{source}` are filled in; `[ … ]` is dropped when a field inside it is missing.
 */

/** The default English wording. Not part of the stable contract. */
export const EXPLANATION_WORDS = Object.freeze({
  effects: Object.freeze({
    visibility: Object.freeze({
      allow: "Shown",
      warn: "Shown with a warning",
      restrict: "Shown blurred",
      hide: "Hidden",
      deny: "Not shown",
    }),
    ranking: Object.freeze({ normal: "Ranked normally", downrank: "Ranked lower" }),
    interaction: Object.freeze({
      allow: "Replies and reactions are open",
      "require-explicit-action": "Asks you to confirm before replying or reacting",
      deny: "Replies and reactions are off",
    }),
    transaction: Object.freeze({
      allow: "Payment is open",
      "require-review": "Payment needs a review",
      deny: "Payment is off",
    }),
    ungoverned: Object.freeze({ transaction: "Nothing here governs payment" }),
  }),
  reasons: Object.freeze({
    "viewer-block": "you blocked this person",
    "viewer-mute": "you muted this",
    "viewer-override": "you chose to show it anyway",
    "admin-user-deny": "the operator blocked this person",
    "admin-event-deny": "the operator blocked this note",
    "admin-address-deny": "the operator blocked this",
    "community-user-deny": "a community list blocks this person",
    "trusted-report": "{count} {people} you trust reported this",
    "trusted-report-threshold": "{count} {people} you trust reported this[ for {category}]",
    "trusted-mute": "{count} {people} you trust muted this person",
    "trusted-mute-threshold": "{count} {people} you trust muted this person[ ({category})]",
    "allowlist-miss": "only listed people are shown here",
    "protected-target": "this person is protected here, so a block does not apply",
    "allow-overruled": "an allow list also names it, and the block wins",
    "surface-policy-bypass": "this page blurs rather than hides",
    "policy-disabled": "moderation is off here",
    "lists-unread": "the operator's {category} hasn't been read yet",
  }),
});

const SOFTENING = new Set(["viewer-override", "surface-policy-bypass"]);
// Notes said in the one-line text as well, because they change how the cause reads.
const SPOKEN_NOTES = new Set(["allow-overruled"]);
const NEUTRAL = /** @type {const} */ ({ visibility: "allow", ranking: "normal", interaction: "allow", transaction: "allow" });

/**
 * @param {string} template
 * @param {GovernanceReason} reason
 */
function fill(template, reason) {
  /** @type {Record<string, unknown>} */
  const fields = {
    count: reason.count,
    people: reason.count === 1 ? "person" : "people",
    category: reason.id === "lists-unread" ? String(reason.category ?? "list").replace("-", " ") : reason.category,
    threshold: reason.threshold,
    source: reason.source,
  };
  const present = (/** @type {string} */ name) => fields[name] !== undefined && fields[name] !== "";
  return template
    .replace(/\[([^\]]*)\]/g, (_, inner) =>
      [...inner.matchAll(/\{(\w+)\}/g)].every(([, name]) => present(name)) ? inner : "",
    )
    .replace(/\{(\w+)\}/g, (_, name) => (present(name) ? String(fields[name]) : ""))
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Explain a decision for one action.
 *
 * @param {GovernanceDecision & { action?: string, axis?: DecisionAxis }} decision
 * @param {Object} [options]
 * @param {string} [options.action] - Defaults to the decision's own `action`, then `view`
 * @param {DecisionAxis} [options.axis] - Defaults to the decision's own `axis`, then the action's (`axisForAction`)
 * @param {ExplanationWords} [options.words] - Replaces any of the default wording
 * @returns {Explanation}
 */
export function explain(decision, options = {}) {
  if (!decision || typeof decision !== "object" || !Array.isArray(decision.reasons)) {
    throw new TypeError("explain takes a decision");
  }
  const action = options.action ?? decision.action ?? "view";
  const axis = options.axis ?? (options.action ? undefined : decision.axis) ?? axisForAction(action);
  const dimension = /** @type {{ effect: string } | undefined} */ (/** @type {any} */ (decision)[axis]);
  const governed = dimension !== undefined;
  const effect = dimension?.effect ?? NEUTRAL[axis];
  const severity = effectSeverity(axis, effect);

  const reasonWords = { ...EXPLANATION_WORDS.reasons, ...options.words?.reasons };
  const effectWords = {
    ...(/** @type {Record<string, string>} */ (EXPLANATION_WORDS.effects[axis] ?? {})),
    ...options.words?.effects?.[axis],
  };
  const ungovernedWords = { ...EXPLANATION_WORDS.effects.ungoverned, ...options.words?.effects?.ungoverned };

  /** @param {GovernanceReason} reason @returns {ExplainedReason} */
  const described = (reason) => {
    /** @type {ExplainedReason} */
    const out = { id: reason.id, text: fill(reasonWords[reason.id] ?? reason.id, reason) };
    for (const field of /** @type {const} */ (["category", "count", "threshold", "source"])) {
      if (reason[field] !== undefined) /** @type {any} */ (out)[field] = reason[field];
    }
    return Object.freeze(out);
  };

  /** @type {ExplainedReason[]} */
  const causes = [];
  /** @type {ExplainedReason[]} */
  const softened = [];
  /** @type {ExplainedReason[]} */
  const notes = [];
  for (const reason of decision.reasons) {
    const asked = /** @type {Record<string, string> | undefined} */ (reason.effects)?.[axis];
    if (severity > 0 && asked !== undefined && effectSeverity(axis, asked) >= severity) {
      causes.push(described(reason));
    } else if (SOFTENING.has(reason.id)) {
      softened.push(described(reason));
    } else {
      notes.push(described(reason));
    }
  }

  let text = governed ? effectWords[effect] ?? effect : ungovernedWords[axis] ?? effectWords[effect] ?? effect;
  if (causes.length) text += ` because ${causes.map((reason) => reason.text).join("; ")}`;
  if (softened.length) text += `; ${softened.map((reason) => reason.text).join("; ")}`;
  const spoken = causes.length ? notes.filter((reason) => SPOKEN_NOTES.has(reason.id)) : [];
  if (spoken.length) text += `; ${spoken.map((reason) => reason.text).join("; ")}`;

  return Object.freeze({
    action,
    axis,
    effect,
    governed,
    causes: Object.freeze(causes),
    softened: Object.freeze(softened),
    notes: Object.freeze(notes),
    text: `${text}.`,
  });
}

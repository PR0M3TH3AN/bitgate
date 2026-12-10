// Which of a decision's four axes an action reads.
//
// A decision always carries all four axes; nothing collapses to allowed or
// blocked. The map only answers "for this action, which axis do I look at?":
// showing an item reads visibility, replying reads interaction, paying reads
// transaction. A profile may override it per action (`actionAxes`).

/** @typedef {"visibility" | "ranking" | "interaction" | "transaction"} DecisionAxis */

/** The four axes of every decision. @type {readonly DecisionAxis[]} */
export const DECISION_AXES = Object.freeze(["visibility", "ranking", "interaction", "transaction"]);

/**
 * The axis each known action reads. An action not listed reads visibility.
 * @type {Readonly<Record<string, DecisionAxis>>}
 */
export const ACTION_AXES = Object.freeze({
  view: "visibility",
  reply: "interaction",
  react: "interaction",
  repost: "interaction",
  quote: "interaction",
  buy: "transaction",
  zap: "transaction",
  tip: "transaction",
});

/**
 * @param {unknown} value
 * @returns {value is DecisionAxis}
 */
export function isDecisionAxis(value) {
  return typeof value === "string" && /** @type {readonly string[]} */ (DECISION_AXES).includes(value);
}

/**
 * The axis an action reads: the profile's own `actionAxes` entry first, then
 * {@link ACTION_AXES}, then visibility.
 *
 * @param {string} action
 * @param {{ actionAxes?: Record<string, DecisionAxis> }} [profile]
 * @returns {DecisionAxis}
 */
export function axisForAction(action, profile) {
  const own = profile?.actionAxes;
  if (own && Object.hasOwn(own, action)) {
    return own[action];
  }
  return Object.hasOwn(ACTION_AXES, action) ? ACTION_AXES[action] : "visibility";
}

/**
 * Validate a profile's `actionAxes`.
 *
 * @param {unknown} value
 * @param {string} location - Human-readable location for error messages
 * @returns {Record<string, DecisionAxis> | undefined}
 */
export function normalizeActionAxes(value, location) {
  if (value === undefined) {
    return undefined;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${location}: actionAxes must be an object`);
  }
  /** @type {Record<string, DecisionAxis>} */
  const normalized = {};
  for (const [action, axis] of Object.entries(value)) {
    if (!action.trim()) {
      throw new Error(`${location}: actionAxes has an empty action`);
    }
    if (!isDecisionAxis(axis)) {
      throw new Error(`${location}: actionAxes.${action} must be one of ${DECISION_AXES.join(", ")}`);
    }
    normalized[action] = axis;
  }
  return Object.freeze(normalized);
}

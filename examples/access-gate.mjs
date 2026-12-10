/**
 * An access gate: a members-only thread. Anyone may read it; only members may
 * reply. Nothing here is moderation. Nobody is reported or blocked; the
 * operator simply keeps a signed list of members.
 *
 *   the operator's allow list names the members         <- signed data, not code
 *        -> a profile that requires the allow list      <- the rule, as policy
 *        -> evaluate each person                        <- one call
 *        -> read the axis the action needs              <- reply reads interaction
 *
 * The profile says what missing the list means here: still visible
 * (`visibility: "allow"`), but no replying (`interaction: "deny"`). A
 * different surface could say "hidden" instead, with the same list.
 *
 *   node examples/access-gate.mjs
 */
import {
  createAuthorityState,
  createPolicyDefinition,
  createSnapshot,
  evaluateTarget,
  explain,
  reduceAdminState,
} from "@bitgate/core";

const OPERATOR = "a1".repeat(32);
const ALICE = "a2".repeat(32); // a member
const BOB = "b0".repeat(32); // not a member
const NOW = 1_750_000_000;

// The operator's signed member list, already read from relays and verified.
// In an app, the runtime does this (`createBitGate` with `verifySignature`).
const authority = createAuthorityState({ root: OPERATOR, actors: { [OPERATOR]: ["super_admin"] } });
const admin = reduceAdminState(
  [{ actor: OPERATOR, kind: "user-allow", targets: [{ type: "user", pubkey: ALICE }], createdAt: NOW }],
  authority,
);
const snapshot = createSnapshot({ authority, admin, trust: { contacts: new Set() } });

// The rule, as data: this surface requires the member list.
const policy = createPolicyDefinition({
  id: "members-thread",
  version: "1",
  profiles: {
    thread: {
      name: "thread",
      requireAllowlist: true,
      allowlistMiss: { visibility: "allow", interaction: "deny" },
      reports: {},
      mutes: {},
    },
  },
});
const context = { surface: "thread", policyProfile: "thread", policy, now: NOW };

// The default wording for a missed allow list assumes it hides; here it only
// closes replies, so the app says it its own way. Reason ids are the contract;
// the words are yours.
const words = { reasons: { "allowlist-miss": "only members can reply here" } };

for (const [name, pubkey] of [["Alice", ALICE], ["Bob", BOB]]) {
  const decision = evaluateTarget({ type: "user", pubkey }, snapshot, context);
  const read = decision.visibility.effect;
  const reply = decision.interaction.effect;
  console.log(`${name}: read ${read}, reply ${reply}. ${explain(decision, { action: "reply", words }).text}`);
}

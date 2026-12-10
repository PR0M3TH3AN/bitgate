/**
 * A transaction gate: tipping creators. Reports of scams from people a viewer
 * trusts don't hide a creator's posts here. They hold the money: two reports
 * put a tip on review, four stop it. The posts stay visible throughout.
 *
 *   trusted people's signed reports (NIP-56)             <- evidence
 *        -> a profile whose thresholds act on payment    <- the rule, as policy
 *        -> evaluate the creator                         <- one call
 *        -> read the transaction axis before a tip       <- tip reads transaction
 *
 * A single `hidden` boolean can't say "show it, but don't take the money";
 * the transaction axis can.
 *
 *   node examples/transaction-gate.mjs
 */
import { createAuthorityState, createPolicyDefinition, createSnapshot, evaluateTarget, explain } from "@bitgate/core";

const OPERATOR = "a1".repeat(32);
const NOW = 1_750_000_000;
const trusted = (i) => i.toString(16).padStart(2, "0").repeat(32);
const FOLLOWS = Array.from({ length: 8 }, (_, i) => trusted(i + 1)); // people the viewer follows

const creators = [
  { name: "Dana", pubkey: "d1".repeat(32), scamReports: 0 },
  { name: "Eli", pubkey: "e1".repeat(32), scamReports: 2 },
  { name: "Fay", pubkey: "f1".repeat(32), scamReports: 4 },
];

// Reports already read from relays and verified; each is one trusted person.
const reports = new Map(
  creators.map(({ pubkey, scamReports }) => [
    `user:${pubkey}`,
    FOLLOWS.slice(0, scamReports).map((reporter) => ({ reporter, category: "scam", createdAt: NOW - 3600 })),
  ]),
);
const snapshot = createSnapshot({
  authority: createAuthorityState({ root: OPERATOR }),
  trust: { contacts: new Set(FOLLOWS) },
  reports,
});

// The rule, as data: scam reports act on payment only.
const policy = createPolicyDefinition({
  id: "tips",
  version: "1",
  profiles: {
    tips: { name: "tips", reports: { scam: { transactionReview: 2, transactionDeny: 4 } }, mutes: {} },
  },
});
const context = { surface: "tips", policyProfile: "tips", policy, now: NOW };

for (const { name, pubkey } of creators) {
  const decision = evaluateTarget({ type: "user", pubkey }, snapshot, context);
  const tip = decision.transaction?.effect ?? "allow";
  console.log(`${name}: posts ${decision.visibility.effect}, tip ${tip}. ${explain(decision, { action: "tip" }).text}`);
}

# ADR 0001 — Four independent decision dimensions

**Status:** accepted

## Context

The reference application collapsed moderation into a small number of booleans
(`blurThumbnail`, `hideReason`, `blockAutoplay`), computed in two places that
overlapped. A commerce consumer needs a state those booleans cannot express: a
product that is visible, inspectable, downranked, and unbuyable at once.

## Decision

A decision carries four independent dimensions, each an ordered ladder:

- `ranking`: `normal` → `downrank` (with accumulated weight)
- `visibility`: `allow` → `warn` → `restrict` → `hide` → `deny`
- `interaction`: `allow` → `require-explicit-action` → `deny`
- `transaction`: `allow` → `require-review` → `deny` (present only when a
  profile can affect it)

Composition takes the ladder maximum per dimension. What each step means for a
visitor, and who carries it out, is in [docs/effects.md](../effects.md).

## Consequences

Composition is commutative and associative, so the order decisions arrive in
cannot change the result — which is what lets an object be evaluated against
several targets and merged without an ordering rule.

Consumers must map dimensions to their own UI rather than reading a boolean.
That is more work at the call site and is the point: the mapping is application
policy, and putting it in the engine is how the duplication started.

`transaction` is absent rather than `allow` when no profile gate can reach it,
so a consumer can distinguish "explicitly permitted" from "not governed here".

## Across policies (2026-12-10)

The ladder maximum combines the reasons inside one decision. Policies are
combined differently, because they are choices about the same thing, not
separate signals.

A runtime holds up to three policies, in layers:

1. **pinned:** one the application pins (`runtime.policies.setLocalPolicy`);
2. **root:** the one the root publishes (`bitgate/1`);
3. **default:** the application's own (`createBitGate({ policy })`).

**Per profile, the first layer that has it decides, and its profile is taken
whole.** Profiles are never merged field by field. An operator who writes a
profile gets what they wrote, a gate they loosen included, and an application
can still pin what it depends on. A layer that leaves a profile out leaves the
next layer's in force.

- The default profile's name, the policy id and the version are the top
  layer's. An action that is neither a profile in any layer nor an action the
  default profile knows (`ACTION_AXES`, its `actionAxes`) is decided by the
  default profile, after one console warning that names it.
- A profile named outright that no layer has is an error, as before.
- Every decision says which layer its profile came from (`policyLayer`), as do
  `explain` and `describe().policyLayers`. The snapshot fingerprint covers
  every layer, so a change in any layer changes it.

Rejected:
- **The whole document, as before.** The operator's policy had to restate
  every profile the application uses, or a surface fell back to another
  profile or failed.
- **The strictest effect per axis across policies.** The root could then only
  tighten the application's default, never loosen it, and a mix of fields from
  three documents is hard to explain.

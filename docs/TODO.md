# BitGate — open items

Updated: 2026-12-08

BitGate is the standalone governance and policy engine in this repository. The
existing `@bitgate/core`, `@bitgate/nostr`, `@bitgate/runtime`, `@bitgate/verify`,
`@bitgate/testing`, `@bitgate/widget`, and compatibility packages are existing
surfaces. The distribution and API work below must be additive and must not
break current BitGate consumers or the behavior characterized from BitVid and
BitRoad.

How to read this file: `- [ ]` is open, `- [x]` is done. An item that waits on
someone else starts with "On hold:" and says what it waits for, or sits under a
heading with "On hold" in it. The owner's own asks for BitGate are kept in
NSWP's `docs/backlog/` (`bitgate.md`, `item-allow-and-block-lists.md`); this file
holds BitGate's side of them.

## Priority 1 — Distribution

- [x] Guarantee one browser-ready standalone build: `bitgate.js`. There are two
      single files: `packages/standalone/dist/bitgate.js` (the headless engine
      and codecs) and `packages/widget/dist/bitgate.js` (the drop-in elements).
    - [x] Require no npm at runtime.
    - [x] Require no runtime dependencies.
    - [x] Work directly from vanilla HTML (`examples/dropin.html`, the site).
- [x] Publish predictable downloadable release artifacts: a version tag
      drafts a GitHub Release with both bundles packed reproducibly and
      `SHA256SUMS` (`docs/releasing.md`, 2026-12-10). There is no release yet:
      the first tag is the owner's call. Until then consumers vendor a pinned
      commit (BitUnlock does).
- [ ] Provide both an ES module and an npm package. The ES modules exist;
      nothing is published to npm.
- [x] Verify the standalone build works from ordinary static HTTPS hosts and
      localhost development without requiring a framework or bundler. The
      widget's `bitgate.js` is served by bitgate.vercel.app and by
      `npm run dev:site`.
- [x] Document `file://` limitations and the recommended local development
      server path: the README, the integration guide ("Common mistakes") and
      the site's docs page (2026-12-09).

## Priority 2 — Canonical API

- [x] Establish one obvious entry point (2026-12-09):

      const decision = runtime.evaluate({
        item,
        action: "view",
        viewer
      });

      `item` is a Nostr event, a target, or a key or link; `action` names
      the profile and the axis to read (`ACTION_AXES`); `viewer` is optional
      and cached per object. See `docs/integration-guide.md`.

- [x] Standardize decision output (`GovernanceDecision` in
      `packages/core/src/policy.js`):

      {
        visibility,
        ranking,
        interaction,
        transaction,
        reasons,
        evidence
      }

- [x] Keep the four decision axes independent (ADR 0001):
    - [x] visibility
    - [x] ranking
    - [x] interaction
    - [x] transaction
- [x] Do not collapse all policy outcomes into `allowed`/`blocked`.
- [x] Define stable machine-readable reason codes: `REASON_IDS` in
      `packages/core/src/reasons.js`, in kebab case. The examples map as
      `USER_MUTED` → `viewer-mute`, `FOLLOWED_USER_REPORTED` →
      `trusted-report`, `MALWARE_SIGNAL` and `SPAM_SIGNAL` → `trusted-report`
      or `trusted-report-threshold` with the category, and `POLICY_BLOCK` →
      `admin-user-deny`, `admin-event-deny` or `admin-address-deny`.
- [x] Define how any legacy adapter verdicts map onto the canonical four-axis
      decision without losing information: `fromBitvidModeration` and
      `toBitvidModeration` in `@bitgate/bitvid-compat`. BitVid's verdict makes
      the round trip unchanged, and `docs/legacy-mapping.md` has the table
      (2026-12-09).
- [x] Define deterministic behavior when an axis is not applicable to an
      action: `transaction` is absent, not `allow`, when no profile gate can
      reach it (ADR 0001).

## Priority 3 — Shared Context

- [x] Accept a standardized viewer context: BitViewer v1, agreed with BitFeed
      (2026-12-09), taken by `runtime.setViewer(viewer)`. The reference is
      BitFeed's `docs/nostr.md`; what BitGate does with each field is in
      `docs/integration-guide.md` ("The viewer object"):

      {
        pubkey?,
        relays?,
        follows?,
        interests?,
        mutes?: { pubkeys?, hashtags?, events?, words? },
        session?
      }

- [x] Avoid requiring BitGate-specific conversions when data already comes
      from BitLogin or Nostr: keys are hex or npub, lists are plain string
      arrays.
- [x] Define optional versus required context fields and safe defaults for
      missing, stale, or unavailable context. Every field is optional, a
      missing field is not known (the cache may fill it), and `[]` is known
      empty. Stale: the newest copy is used at any age, and its age is shown
      (`runtime.savedAt`, `explain().asOf`); a failed load, or one that left a
      list unread, is retried quietly until every list is read. The viewer object's freshness is the
      application's call (the orchestrator, 2026-12-10).
- [ ] When an application asks: an age limit on saved copies,
      `maxCacheAgeSeconds`, off by default. Older copies would count as
      missing: the operator's lists held, the viewer's fields unknown.
- [x] Keep context normalization separate from policy evaluation so applications
      can pass through native BitLogin/Nostr structures without needless copying
      (`readViewer`; `runtime.viewer` is the object as given, uncopied).
- [x] Define privacy boundaries for context: do not require raw viewer identity,
      cross-site tracking data, or unnecessary behavioral history. Every field
      is optional, `pubkey` included, and `session` is carried but never read,
      stored, logged or sent. Anything that would make BitGate show or do less
      for visitors goes to the owner first.

## Priority 4 — Policies

- [x] Formalize the `bitgate/1` policy schema: `docs/governance-lists.md`,
      "Policy documents (`bitgate/1`)", held to
      `vectors/governance-lists/policies.json` (2026-12-10).
- [x] Make policies serializable, hashable, signable, publishable, and forkable:
      a policy is JSON, `fingerprint` hashes it, and the root signs and
      publishes it as a kind-30078 document that anyone may copy under their own
      root.
- [x] Allow policies to be loaded from signed Nostr events
      (`applyRootPolicy`; root only, signature required).
- [x] Verify policy signatures, schema versions, hashes, and issuer metadata
      before using a policy; fail safely when verification is ambiguous. A
      document is taken only from the configured root with a good signature
      and a known version, and a malformed one leaves the working policy in
      place. Policies are not pinned by hash.
- [x] Support named policy profiles. Each application names its own (for
      example `feed`, `checkout`, `messaging`); the presets `social`,
      `commerce`, `admin-only` and `allowlist` ship.
- [x] Keep app-specific policy configuration outside the core engine (ADR 0003).
- [x] Define policy precedence, composition, conflict resolution, and explicit
      override rules when multiple policies apply. Within one decision,
      composition is the ladder maximum per axis; across policies, per
      profile, the first of pinned, root and default that has it decides,
      taken whole (ADR 0001, "Across policies"; the orchestrator, 2026-12-10).
- [x] Make policy evaluation deterministic and testable for the same input,
      policy set, and evaluation time (`docs/checkpoints.md`, checkpoint 2;
      the conformance suite).
- [x] Document policy expiry, revocation, cache behavior, and offline behavior:
      no expiry, revocation by replacement (NIP-09 not read), and the root's
      policy saved with its lists and restored offline at any age
      (`docs/governance-lists.md`; the orchestrator, 2026-12-10).

## Priority 5 — Explainability

- [x] Make every decision explainable: every decision carries `reasons` and
      `evidence`.
- [x] Return machine-readable reasons.
- [x] Return optional human-readable explanations without making UI copy part
      of the stable machine contract: `explain(…).text`, from
      `EXPLANATION_WORDS`, replaceable with `words`. The reason ids stay the
      contract.
- [x] Support `gate.explain(decision)`: `runtime.explain` and `explain` in
      `@bitgate/core` (2026-12-09).
- [x] Make it straightforward for applications to answer “Why was this
      hidden?”, “Why can't I reply?” and “Why is checkout disabled?”:
      `runtime.explain({ item, action })`, tested for all three.
- [x] Include enough evidence references to audit a decision without exposing
      unnecessary private viewer data (`evidence`, with contributor keys only
      where a profile sets `exposeEvidence`; the owner kept that default on
      2026-12-04).
- [x] Distinguish the policy reason, the evidence source, and the resulting
      action; do not imply that a signal is proof when it is only a heuristic.
      A reason names what was seen (`trusted-report`, with its category, count,
      threshold and source); the action is the axis effect.
- [x] Define stable explanation behavior for conflicting signals, unavailable
      evidence, expired policies, and fail-open/fail-closed choices. Settled:
      conflicting signals (`causes`, `softened`, `notes`, and a block that did
      not apply to a protected person) and unavailable evidence (`stale`).
      Fail-open/fail-closed is settled too: a held item explains as
      `lists-unread` ("the operator's block list hasn't been read yet"), and
      the veil says "Waiting…" or "Couldn't reach…". Expired policies:
      policies don't expire (`docs/governance-lists.md`), so there is
      nothing to explain.

## Priority 6 — Documentation

- [x] Add a vanilla HTML example (`examples/dropin.html`).
- [x] Add a BitLogin + BitGate example: `examples/bitlogin` (a page and a
      dependency-free `connect.js`; sign-in, restored session, sign-out),
      tested against a real runtime and in Chrome (2026-12-10).
- [x] Add a social feed example (`examples/feed-ranking.mjs`).
- [x] Add a commerce example (`examples/commerce/`).
- [x] Document the difference between hide, downrank, warn, interaction deny
      and transaction deny: `docs/effects.md`, step by step, with who carries
      each out (2026-12-10).
- [x] Document the canonical API in relation to the existing package APIs and
      how current consumers migrate without a forced rewrite: the older
      `evaluate(target, { profile })` works unchanged, and the integration
      guide says how the forms are told apart.
- [x] Document the security and privacy boundaries of local policy evaluation,
      signed Nostr policies, and remotely supplied evidence (`docs/security.md`).
- [x] Lead the README with the general policy-engine framing and add one or two
      worked examples that are not moderation (an access gate, a transaction
      gate): `examples/access-gate.mjs` and `examples/transaction-gate.mjs`,
      pinned by `tests/policy-examples.test.js` (2026-12-10). The site stays
      moderation-first (the orchestrator), with one line under the lead naming
      the access and transaction gates, linked to the two examples.

## Compatibility and testing gates

Standing rules for every change (not tasks):

- Preserve existing package APIs while introducing the canonical BitGate API.
- Preserve the behavior characterized from BitVid and BitRoad during
  extraction and future policy-engine changes (`tests/conformance/`).
- Run the existing build, typecheck, and test suite before and after changes;
  standalone work must not replace or mutate current package output.

Open:

- [x] Add unit tests for canonical decision-axis independence, stable reason
      codes, legacy verdict mapping, policy precedence, and explainability.
      Precedence across policies: `packages/runtime/test/policy-layers.test.js`.
- [x] Add tests for signed policy verification, malformed policies, unknown
      schema versions, expired policies, and ambiguous evidence. Refused and
      malformed root policies are tested (`packages/runtime/test/runtime.test.js`,
      `tests/vectors/policies.test.js`, `packages/runtime/test/saved-policy.test.js`);
      policies don't expire, so there is no expiry to test. Ambiguous evidence
      (the orchestrator, 2026-12-10) is signed signals about one target that
      disagree or repeat; pinned in `packages/runtime/test/ambiguous-evidence.test.js`.
      Both parts the orchestrator asked to change are built: `explain()`
      names an allow a block overruled (`allow-overruled`), and live copies
      of a list tie to the lowest id (2026-12-10).
- [x] Add browser integration tests for the standalone `bitgate.js` artifact
      from vanilla HTML: `npm run check:browser` (`scripts/check-browser.mjs`),
      headless Chrome, both `bitgate.js` files, in CI (2026-12-10).
- [x] Test the npm package and ES-module import paths from a clean consumer
      project: `npm run check:consumer` (`scripts/check-consumer.mjs`), in CI.
      It found runtime's types needing `@types/node`, fixed (2026-12-10).
- [x] Test the definition-of-done examples against the published artifact:
      `npm run check:release` unpacks the release files and runs every
      browser check against them, the definition of done (`dod.html`)
      included; the release workflow runs it on what it attaches
      (2026-12-10).

## Scale: big rooms (the orchestrator, 2026-12-10)

Measured with `node --expose-gc scripts/scale-cost.mjs`: 1,000 items × 200
viewers, each viewer its own object following 200; a 20,000-entry operator
list; 30 rounds of viewers coming and going; and what one change recomputes.
Each fix lands with before and after numbers in its PR.

- [x] One report (or trusted mute list, or override) recomputed every viewer's
      every decision: 200,000 for one item, none of which changed. The request
      caches now drop only the decisions that read the named targets: 200
      recomputed (2026-12-10).
- [x] Every change re-fingerprints the whole snapshot, the operator's lists
      included: about 90–300 ms with 20,000 entries, paid on the first
      decision after any report. The lists hash first, so the hash's state
      after them is kept while they're unchanged: the first decision after a
      report now takes 3–11 ms, and the fingerprint's value is unchanged
      (2026-12-10).
- [x] A change to the operator's lists re-fingerprinted the whole list for
      the snapshot (100–300 ms with 20,000 entries). The snapshot fingerprint
      is now built from the admin store's own fingerprint, which also covers
      who contributed each entry: a list change costs 72–170 ms in all, down
      from 115–228 ms, and the first decision after it 1–3 ms (2026-12-10).
- [ ] A change to the operator's lists recomputes every decision for every
      viewer (200 of 200,000 changed when one author was added to a
      20,000-entry list). Left as measured (the orchestrator, 2026-12-10):
      the recompute is lazy, about 15–40 ms per viewer at its next render,
      and list edits are rare next to reports. Narrowing it would mean
      diffing the old and new lists and dropping only what each changed
      account touches: its user target, its events and addresses (a block
      reaches them), every target it reported or muted (a denied account's
      signals stop counting), and the allowlist and unread-hold cases. A
      missed path leaves a stale allow, which is worse than the cost.
      Revisit if an app shows list edits arriving often.
- [ ] Reducing the operator's lists again on every change
      (`reduceAdminState`) is now the largest part of a list change: about
      45–100 ms with 20,000 entries.
- [x] A cached decision held about 1.4 KB, so the room's 200,000 decisions
      held about 270 MB while the viewer objects lived. Equal parts (the
      axes, reasons, evidence) now share one frozen copy: 470 bytes each,
      90 MB for the room, and about 6% less CPU (2026-12-10).
- Measured and fine: a 20,000-entry list loads in about 50 ms and doesn't slow
  a decision; the per-viewer cache's memory levels off over a long session
  once old viewer objects are let go (0.2 MB above the start after 30
  rounds).

## Definition of done

A developer can drop `bitgate.js` into a page, pass it a viewer, item, and
action, and receive a consistent, explainable policy decision without needing
to understand BitGate internals. The same canonical engine is available as an
ES module and npm package, while existing BitGate consumers continue to work
unchanged.

## Open design decisions

- [x] Choose the exact `bitgate/1` event kind and signed-policy event format:
      kind 30078, `d=<namespace>:governance:<scope>:v1`, the policy under scope
      `policy` (`docs/governance-lists.md`, `docs/nips.md`).
- [x] Choose the canonical TypeScript types and runtime validation strategy:
      JSDoc types checked by `tsc`, declarations built per package
      (`npm run build:types`), and `normalize*` functions that refuse bad input
      at run time.
- [x] Decide whether `gate.explain(decision)` is pure/local only or may resolve
      additional evidence asynchronously: pure and local.
- [x] Decide default fail-open/fail-closed behavior per axis and per action
      (2026-12-09, the orchestrator for the owner). While an operator list
      that could hide something is unread, it is held: not shown, no replies,
      no payment (a profile may open payment). Read means a copy was found, or
      two or more relays answered and none had one (known empty). An
      allow-only list unread stays closed, as `lists-unread`. A saved copy
      applies when relays are down. No signature check means unread, and the
      console says so. Reports and mutes hold nothing. See the integration
      guide, "When the operator's lists can't be read".
- [x] Decide how policy profile discovery works without creating a centralized
      authority or leaking private application context: by naming who
      published it, with no directory, registry or search. `bitgate policy
      show` reads a named publisher's policy to copy or pin
      (`docs/governance-lists.md`, "Finding a policy"; 2026-12-10).
- [x] Decide whether standalone output is generated from the canonical engine
      directly or from a separately maintained browser entry point: directly,
      `packages/standalone` bundles `@bitgate/core` and `@bitgate/nostr`.
- [x] Decide how browser builds expose version and integrity metadata:
      `VERSION` and `BUILD` exports and a banner, no `window` global, and a
      `bitgate.json` manifest with each file's sha384, checked in a real
      browser (integration guide, "Pinning a vendored copy"; 2026-12-10).

## On hold — BitBlocks App Kit compatibility layer

On hold: waits until BitLogin, BitGate, and BitFeed each have clean standalone
APIs. BitBlocks is an optional integration layer, not a replacement for any of
the three libraries. It must not merge their implementations or make an app
depend on the kit when it only needs BitGate.

- [ ] Create a tiny optional BitBlocks integration layer.
- [ ] Keep BitLogin, BitGate, and BitFeed as separate replaceable libraries;
      the App Kit must compose them rather than absorb them.
- [ ] Provide shared initialization, for example:

      const app = await BitBlocks.create({
        login: {},
        gate: {},
        feed: {},
        relays: [...]
      });

- [ ] Standardize the viewer context exchanged between the components without
      changing BitGate's policy engine, signed-policy format, or four-axis
      decision contract.
- [ ] Centralize optional common Nostr plumbing in the kit: relay connections,
      subscriptions, EOSE handling, reconnects, deduplication, timeouts,
      publishing, OK responses, profile lookup, follow-list lookup, and
      mute-list lookup.
- [ ] Expose `app.viewer`, `app.signer`, `app.relays`, `app.gate`, and
      `app.feed` through documented interfaces.
- [ ] Keep each underlying library independently usable and independently
      versioned.
- [ ] Do not make applications depend on BitBlocks when they use only
      BitGate's policy and governance capabilities.
- [ ] Add integration tests proving the kit is an adapter over the standalone
      APIs, not a second implementation of identity, policy, or feed logic.

### BitBlocks definition of done

A developer or AI agent can take `bitlogin.js`, `bitgate.js`, `bitfeed.js`, and
`bitblocks.js` and build a functional static Nostr application with almost no
infrastructure or integration boilerplate, while each individual library
remains usable without BitBlocks.

## Feedback from Tessera building a moderation layer (2026-08-11)

Tessera needed exactly what BitGate provides (moderation as policy over public
Nostr events) but ended up building a **client-side stand-in** — a kind-33604
"moderation decision" event carrying the four dimensions, ladder-max
composition, a signed root-controlled moderator set, and a browser console —
rather than integrating `@bitgate/*`. Notes on why, and what would have made
adoption the obvious choice.

### Why we didn't reach for BitGate first

- **[ADDRESSED 2026-08-11] No obvious "just the engine + events over Nostr" path
  for a static site.** The headless path existed but was buried under the widget
  on-ramp. Added a "Headless, straight from NIP-32 labels" subsection to the
  README (four pure functions: decode → contributions → reduce → evaluate, no
  runtime transport, no DOM) and a runnable `examples/headless-quickstart.mjs`.
  Pinned by `tests/headless-quickstart.test.js`.
- **[ADDRESSED 2026-08-11] The decision event format is ours, not yours.** There
  was no need to invent 33604: **NIP-32 label events (kind 1985) are the
  canonical signed decision format** — `@bitgate/nostr` already has the codec
  (`encodeLabel`/`decodeLabels`/`labelsToContributions`) and `docs/labels.md`
  documents interop. The README and the headless example now say so explicitly
  and round-trip real 1985 events into a four-dimension decision, so other
  clients interoperate instead of each inventing a shape.

### High-value asks

- **[DONE 2026-08-11] Headless quickstart**: shipped `examples/headless-quickstart.mjs`
  and a README subsection — `@bitgate/core` composing a decision from an array
  of kind-1985 label events + an honored moderator set + a policy, zero DOM. It
  shows exactly the `transaction`-dimension case the ask names: a malware plugin
  stays **visible (warn)** but **not installable (transaction deny)** — where a
  `hidden` boolean can't reach. Pinned by `tests/headless-quickstart.test.js`
  (incl. that an out-of-set labeller's deny is ignored).
- **[DONE 2026-08-11] Moderator-set as data.** Shipped `resolveAuthorityRoster`
  (`@bitgate/nostr`): resolves the honored actor→roles map from signed kind-30000
  "role set" events and spreads straight into `createAuthorityState`. It honors
  **only** root-signed sets, plus role-based delegation (`signer: "moderator"`
  lets a resolved moderator publish a further set, one ordered pass), keeps the
  latest set per publisher (replaceable), and ignores anyone unauthorized — so
  moderators change by publishing a signed set, no redeploy. Covered by
  `roster.test.js` (root-only, unauthorized-ignored, delegation, replaceable,
  and feeds `createAuthorityState`); README "headless" section shows it.
- **[DONE 2026-08-11] Allowlist / whitelist mode.** The engine already honored
  `requireAllowlist` + `allowlistMiss` (evaluator.js), and the commerce example
  configured a seller allowlist by hand — but there was no reusable named
  preset. **Shipped** `ALLOWLIST_POLICY` (registry name `allowlist`): only
  publishers with a `user-allow` contribution are shown, every unlisted one is
  hidden across all four dimensions, administrative denials still apply on top,
  and protected actors (root/mods) are never gated. Symmetric to the denylist —
  populate `userAllow` the same way (signed contributions / NIP-32 allow
  labels). Covered by presets.test.js (unlisted hidden, allowlisted shown,
  protected bypasses); surfaced in the README preset list.

### Medium

- **[DONE 2026-08-11]** Ship a standalone ESM single-file. **Shipped**
  `@bitgate/standalone` (`packages/standalone/`, `npm run build:standalone` →
  `dist/bitgate.js`, ~44 KB): the headless engine (core) + the Nostr codecs
  (nostr, incl. the kind-1985 label round-trip) esbuilt into one self-contained,
  dependency-free ESM file — `@bitgate/verify`'s @noble deps are deliberately
  not pulled in. A no-build static site vendors the single file and gets the
  whole headless path. Verified dependency-free (no bare imports in the output)
  and end-to-end (a smoke test composes a decision from the entry). Documented
  in the README Packages table and the headless section; wired into `npm run build`.
- **[DONE 2026-08-11]** A worked example of BitGate feeding a feed ranking.
  **Shipped** `examples/feed-ranking.mjs` (runnable): it reads `decision.ranking`
  (`{ effect: "normal" | "downrank", weight }`) and turns it into a score
  multiplier (`base ** weight` for a downrank), so trusted spam reports push two
  high-base authors below a clean lower-base one **without hiding them** —
  visibility stays a separate dimension, capped at `restrict` on a feed. The
  multiplier lives in the example, not the engine (core ships no such numbers).
  Pinned by `tests/feed-ranking.test.js`; the README headless section points to
  it.

## Per-world lists for NSWP (2026-11-21)

Asked by the BitPortal orchestrator for NSWP `docs/backlog/private-worlds-by-invitation.md`.
The design was agreed with it; the record is `docs/reports/2026-11-21-lists-answer.md`.

- [x] Scoped lists: a world's own allow and block lists, signed by its owner.
  Format in `docs/governance-lists.md`, vectors in `vectors/governance-lists/`.
- [x] `event-allow` / `address-allow`: an allowlist can name worlds and listings.
- [x] Application-wide lists: a disagreeing `scope` tag refuses the document,
  and entries are read only in lowercase hex.
- [x] Curation sets (kind 30004, NSWP-08) read as `address-allow` input, held to
  NSWP's own vectors (`vectors/nswp/`).
- [x] Named-lists vocabulary (sellers, payees, listings, people) with decisions, as
  vectors. The names were given by the orchestrator on 2026-11-21.
- [x] A required signature check on the application-wide headless path
  (`readLabelContributions`, `readContributionLists`, `resolveVerifiedRoster`).
- [x] The shadow-comparison plan for BitUnlock, BitPortal and BitLogin:
  `docs/shadow-comparison.md`. Building it is each project's own work.
- [x] `bitgate lists show | add | remove`: the operator keeps the portal's lists
  (`docs/operator-lists.md`).
- [ ] On hold: the portal's admin panel, signing through BitLogin. A design is
  in `docs/operator-lists.md`. It waits for the owner to ask for it, and then
  for BitLogin's narrow grant (sign kind 30078 only for the operator's own
  list `d`).
- [ ] On hold: hidden (encrypted) lists, which need a group key. That is a new
  version; it waits for NSWP's sealed kind.
- [x] Decide whether application-wide lists get an entry cap. Refusing a long
  block list unblocks everyone on it. (Scoped lists are capped at 2,000
  entries, `MAX_SCOPED_LIST_ENTRIES`.) No cap: readers read every entry, and
  `bitgate lists add` warns past 64 KiB, the size many relays refuse
  (`docs/governance-lists.md`, "Application-wide lists"; 2026-12-10).

## Requests from BitPortal / NSWP (2026-11-17)

BitPortal is a spatial-web directory built on the four blocks
(`PR0M3TH3AN/Nostr-Spatial-Web-Protocol--NSWP-`, `spec.md` v0.3 §15, §21.1).
When this section was written it was a spec only; since 2026-12-03 BitPortal
and BitUnlock read BitGate's lists. These are the gaps found while writing it.
None is approved work, and each needs the owner's go-ahead.

BitPortal maps the four dimensions directly: `visibility` on lobby shelves,
`interaction` at the portal confirmation step, `transaction` before a paid
entry, and `ranking` as a BitFeed scorer. Its targets are world announcements
(addressable events), their publishers, and the web origins the worlds are
served from.

### New ask (not tracked elsewhere in this file)

- [ ] On hold: **Web origin (or URL) as a target type.** Waits for the owner's
  go-ahead. Targets today are `user`,
  `event` and `address` (`packages/core/src`). A world is a website, and a bad
  actor can keep one domain while rotating keys and world IDs, which escapes
  both pubkey and coordinate labels. Wanted: a label or report that targets an
  origin, carried as an `r` tag in NIP-32 / NIP-56 events, evaluated like the
  other targets. To decide first: origin vs. full URL vs. registrable domain,
  and how an origin decision composes with decisions on the coordinates served
  from it. This would also serve any app that moderates links. (NSWP spec Q6.)

### Already tracked here, now with a second consumer waiting

- **[DONE 2026-11-21] Relicense to MIT** (BitBlocks convention D11). The owner
  decided it, and BitGate is MIT from that date; see `docs/license-and-provenance.md`.
  This cleared BitPortal's block on vendoring BitGate (Phase 3b).
- A released `bitgate.js` with an integrity manifest (Priority 1). The
  manifest and the release build are done (`dist/bitgate.json`,
  `docs/releasing.md`, 2026-12-10); the first release waits for the owner.
- **[DONE 2026-12-09]** The shared BitViewer v1 context, including
  `setViewer(viewer)` (Priority 3; BitBlocks convention D10), so BitPortal can
  pass one viewer to BitGate and BitFeed.

### Uses existing features as they are

- The `allowlist` preset, for the starter set shown to users with no follows.
- The rule that trust seeds are a fallback and stop counting once a viewer has
  real contacts. BitPortal's starter set relies on exactly this.
- Kebab reason IDs, mapped to BitPortal's own wording.

## Operator lists and consumers (2026-12)

The operator's lists (worlds, people, topics, words, items, item makers, shops)
are built and read by BitPortal and BitUnlock; see `docs/operator-lists.md` and
NSWP's `docs/backlog/item-allow-and-block-lists.md`.

- [x] BitFeed's hold rule and BitGate's say the same: on by default, known
      empty once two or more relays answered with no list, the same input
      names (`relaysAnswered`, `knownEmpty`, `knownEmptyNotices`; BitGate's
      are in `resolveListsRead`), copies that fail the signature check
      ignored, and one console line per operator, word for word: "No block
      list published for <npub> (2 relays answered); showing everyone.
      Publish one with `bitgate lists new`.", and "(known from an earlier
      load)" when only a saved answer says so. A count shows only at two or
      more relays, so it is never "1 relay". (The
      orchestrator's wording, 2026-12-09 and 2026-12-10.)
- [ ] On hold: **lists for agent skills** (skills allowed, skills blocked, by
  skill or by publisher), the same shape as the item lists. Waits until skills
  have addresses (a Tessera listing's signed coordinate). The owner's ask,
  2026-12-02, in NSWP's `item-allow-and-block-lists.md`.
- [ ] On hold: **how a client reads the item lists**, so worlds can be told
  which items the operator's lists block. Waits for the NSWP builder and
  BitPortal to ask; nothing to build before then.
- [ ] On hold: **BitUnlock's update to 3c8b7d6.** BitUnlock re-vendors the
  standalone file and answers a read-only question about how it reads relays;
  the answer goes to the orchestrator. Any BitGate work follows from it.
- [x] The official key's empty `people-blocked` list, published by the
  orchestrator on the owner's word (2026-12-04) with `bitgate lists new`
  (PR 30).
- [x] Who is root and who holds the curator key: decided 2026-12-08 (the
  owner's official key as root, signing only who the curators are; a separate
  curator key, both in signers). Recorded in NSWP's `docs/backlog/bitgate.md`.

## On hold — waiting on the owner

- [ ] On hold: **the curator's lists, published to public relays.** The owner's
  word, once they are built and tried (NSWP's `docs/backlog/bitgate.md`).
- [ ] On hold: **the real shadow run, then the switches** (`docs/shadow-comparison.md`):
  14 days on the real lists with no unexplained disagreement, and at least 20
  logged decisions of each kind for BitUnlock. Waits for the curator's lists;
  each switch is the owner's word, BitPortal first.
- [ ] On hold: **`may-sell-listing-curated`**, stricter than BitUnlock is today.
  Only if the owner wants curated listings.
- [ ] On hold: **a shadow in BitLogin.** Left out of the first round; only if
  wanted later, on the conditions in `docs/shadow-comparison.md`.
- [x] **BitGate's runtime relay transport against real relays.** One read-only
  run on the orchestrator's word (2026-12-08): REQ and CLOSE only, no key, to
  the four relays `bitgate lists` uses. It read the official key's two
  published lists, one schnorr check each on the first read and none on the
  re-read.
- [ ] On hold: **the standalone file in a Cloudflare Worker.** BitUnlock's Worker
  already imports it; this is ticked once BitUnlock confirms its deployed
  Worker carries it.

## Housekeeping

- [x] Finish or close draft PR 1 (`--bitgate-*` CSS tokens and a build-time
  `VERSION`). Its lockfile part was already on `main`; the other two were
  rebuilt fresh as PRs 61 and 63, and PR 1 was closed linking them
  (2026-12-10).
- [x] Move `Nostr Governance Extraction and Multi-App Integration Plan.md` from
  the repository root into `docs/`, or retire it now that `docs/checkpoints.md`
  records what was built: moved to `docs/history/extraction-plan.md`, marked as
  history (2026-12-10).
- [ ] A vitest worker RPC timeout, seen once under very heavy load (PR 20,
  load 44 on 8 cores). The rerun passed; nothing was changed.

## Design review — external critique (2026-08-11)

From an outside review of the BitBlocks stack. BitGate was called "underrated."

- **[agree — positioning, NOT new scope] Position BitGate as a general policy
  evaluation engine, not "moderation."** The primitive already answers "given
  this actor, object, context, and evidence, what is permitted?" — which spans
  permissions, marketplace-fraud controls, age/reputation gates, community
  rules, transaction policy, content warnings, and app governance, not just
  hide/allow. This is a DOCS/framing task, tracked as an open box under
  Priority 6. **Deliberately not a feature request** — the engine is already
  general; per the stack-wide "resist over-expansion" discipline, reframe
  rather than expand.
- The four-dimension decision model and the trust-vs-authority split were called
  out as the strong, differentiated ideas — lead with them.

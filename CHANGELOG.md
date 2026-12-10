# Changelog

Notable changes to this repository. The package version and the wire schema
version move independently: a breaking package release does not imply a new
event schema, and a new schema does not require a major package bump unless the
public API changes with it.

## [Unreleased]

## [0.1.0] - 2026-12-10

The first release, built from 78803ee.

### Changed: the snapshot fingerprint is built from the stores' fingerprints

- **The value of `snapshotFingerprint` in the runtime's decisions changes.**
  It now takes the operator's lists and roles as the fingerprints the admin
  store keeps (`admin.fingerprint`, `admin.authorityFingerprint`), computed
  once per change to them, instead of hashing the lists themselves. Nothing
  released holds the old value. Core's `snapshotFingerprint()` is
  unchanged, as is `createSnapshotFingerprinter()`, which the runtime no
  longer uses.
- With a 20,000-entry list, a list change costs 72–170 ms in all (the
  store's change and the first decision after it), down from 115–228 ms.
  The first decision after it takes 1–3 ms, down from 82–152 ms. A report
  costs what it did after the previous change: a few milliseconds.
- **Fixed:** the admin store's fingerprint covered the entries but not who
  contributed them, so a second admin denying or allowing an account already
  on a list announced no change. Decisions then kept stale `blockedBy` and
  `allowedBy` (in exposed evidence) and a stale `community-user-deny`
  source. Effects were never affected, as the entries themselves were
  covered. The fingerprint now covers the contributor maps the evaluator
  reads, hashed in their own order, which those fields show.
- The admin store's fingerprint is plain JSON of `serializeAdminState`
  (already sorted) rather than canonical JSON, which costs a fraction on a
  long list. Its value changes too.

### Changed: cached decisions share their common parts

- Most decisions in a feed say the same thing on each axis ("allow",
  "normal") with empty evidence, and each cached decision held its own copy
  of those parts. Equal parts (the same JSON, and the same prototypes for
  their category maps) now share one frozen object: `ranking`, `visibility`,
  `interaction`, `transaction`, `reasons` and `evidence`. Parts over 512
  characters aren't shared, and at most 4,096 distinct parts are kept per
  runtime.
- In a room of 1,000 items × 200 viewers, a cached decision went from
  1,386 to 470 bytes: 264 MB to 90 MB for the room. CPU time for the first
  pass went down about 6% (median of five, 1,514 to 1,429 ms for
  60 viewers), from freezing and collecting less.
- Decisions were already deep-frozen, so nothing a caller can do with one
  changes. The one visible difference: two decisions' equal parts may now
  be the same object (`a.visibility === b.visibility`).
### Changed: a report no longer re-fingerprints the operator's lists

- Every decision names the snapshot it was made from (`snapshotFingerprint`),
  and every change made the runtime fingerprint the whole snapshot again,
  the operator's lists included. With a 20,000-entry list that took
  90–300 ms on the first decision after any report.
- The lists come first in the fingerprint's canonical string, so the hash's
  state after them is now kept while the same lists come back. A report now
  costs the reports alone: the first decision after one went from 157–304 ms
  to 3–11 ms on the same machine. A change to the lists still costs a full
  fingerprint.
- The value is exactly what it was: tests compare it with
  `snapshotFingerprint` through reports, mute lists, list and role changes,
  and with objects shared between parts.
- New in `@bitgate/core`: `createSnapshotFingerprinter()`, which returns a
  `snapshotFingerprint` that keeps the lists' hash this way, for a caller
  fingerprinting snapshot after snapshot.
- `scripts/scale-cost.mjs`: adding a list entry now sends the old entries
  plus one, as a newer copy of a list replaces it whole. Before, the case
  replaced the 20,000-entry list with a one-entry list. Updates also time
  the first decision after the change on its own.

### Changed: a report recomputes only the decisions it touches, for every viewer

- A report, a trusted mute list or an override names the targets it touches,
  and the runtime already dropped only those from its own decision cache. The
  request caches (one per viewer object passed to `evaluate({ item, viewer })`,
  and the one for calls without a viewer) now do the same: they drop the
  decisions that read a named target as they are next used and keep the
  rest. Before, every such change dropped them whole.
- In a room of 1,000 items and 200 viewers, one report about one item now
  recomputes 200 decisions instead of 200,000. Re-judging the room after it
  went from 3.4 s to 0.6 s on the same machine.
- A change to the operator's lists, the policy, the trust graph or the
  current viewer still drops everything.
- New `scripts/scale-cost.mjs` measures a big room four ways: the room, a
  20,000-entry operator list, the cache's memory over a long session, and
  what one change recomputes. It counts decisions computed as well as timing
  them.

### Added: the definition of done, checked against the release files

- `npm run check:release` checks release files as a downloader would use them:
  `SHA256SUMS`, the unpacked archives and their manifests, a decision in Node
  from the standalone file, and every `check:browser` page in Chrome against
  the unpacked files. `--dir` checks files already there, such as a download.
  The release workflow now runs it on the files it attaches.
- A new `check:browser` page, `dod.html`, is the definition of done: the
  drop-in file, given a viewer, an item and an action, decides on the right
  axis, gives the same answer every time and for every form of the item,
  counts the viewer's own mutes for that viewer only, and explains why.
- `check:browser` takes `BITGATE_WIDGET_DIR` and `BITGATE_STANDALONE_DIR` to
  check bundles other than the ones in `packages/*/dist`.

### Fixed: the one-script page works

- The built widget `bitgate.js` now defines every element as it loads, as
  the README, the widget README and the site's docs page already said. Before,
  a page with only the script tag and the markup defined nothing, and nothing
  happened. The bundle is built from a new entry, `packages/widget/src/browser.js`.
- The npm import (`@bitgate/widget`) still defines nothing until
  `defineBitGateElements()` is called. That call stays, and is harmless after
  the bundle has loaded.
- `npm run check:browser` loads a page with only the script tag and the markup,
  and checks the elements are defined and the provider starts.

### Added: a BitLogin + BitGate example

- `examples/bitlogin`: a static page and a dependency-free `connect.js` that
  keeps `<bitgate-provider>` in step with BitLogin's `<bitlogin-auth>`.
  Sign-in and a session restored on reload make that person the viewer and
  signer; sign-out leaves nobody, and a sign-out during a slow sign-in wins.
  It signs through the element, not `window.nostr`. BitLogin's public API
  only.
- Tested against a real runtime, and in Chrome with a real
  `<bitgate-provider>` (`check:browser`, `bitlogin.html`).

### Added: downloadable release files

- `npm run build:release` packs each browser bundle with its map and
  `bitgate.json` into `bitgate-widget-<version>.tar.gz` and
  `bitgate-standalone-<version>.tar.gz`, plus `SHA256SUMS`. The same commit
  gives the same bytes: fixed archive metadata and a fixed gzip header.
- Pushing a `vX.Y.Z` tag runs the whole gate and attaches those files to a
  draft GitHub Release (`.github/workflows/release.yml`). A person publishes
  it. Nothing goes to npm.
- `docs/releasing.md`: what a release holds, how to check one, how one is made.

### Added: `--bitgate-*` theme tokens for the elements

- `--bitgate-fg`, `-muted`, `-border`, `-surface`, `-warn`, `-danger` and
  `-radius`, set anywhere above the elements (`:root` themes a whole page).
  The defaults are unchanged, so a page that sets nothing looks the same.
- The older `--gov-*` names still work, set on the element itself.
  Where both are set, `--bitgate-*` wins.
- `THEME_DEFAULTS` and `themeVar(name)` are exported from the widget.
- `npm run check:browser` checks the cascade in Chrome: the defaults,
  `--gov-*` on an element, and `--bitgate-*` on the page root.

### Added: version and integrity metadata for the browser bundles

- `VERSION` and `BUILD` are exported from `@bitgate/core`, the widget bundle
  and the standalone bundle. `BUILD` names the commit a bundle was built from
  (with `-dirty` for uncommitted changes) and is `null` from source or npm.
  Nothing is put on `window`.
- Each bundle starts with a banner such as `BitGate 0.1.0 (abc1234)`.
- Each build writes `dist/bitgate.json`: name, version, build, and each
  file's size and sha384 `integrity`. Builds are reproducible: the same
  commit gives the same hashes.
- `npm run check:browser` loads both bundles under an import map carrying
  those hashes, checks `VERSION` and `BUILD`, and checks that a changed copy
  is refused.
- Docs: "Pinning a vendored copy" in the integration guide.

### Decided: application-wide lists have no entry cap

- A reader reads every entry of an operator's or moderator's list, however
  many: refusing a long block list would unblock everyone on it, and reading
  only the first N would drop arbitrary entries. Pinned by
  `tests/performance/large-operator-list.test.js` (20,000 entries, all read).
- `bitgate lists add` warns when a list would grow past 64 KiB, the size many
  relays refuse, and `--json` reports `sizeBytes`.

### Added: `bitgate policy show`, and how a policy is found

- `bitgate policy show --operator <npub> [--namespace …]` reads a named
  publisher's policy, checked as a reader would (their signature only, none
  dated more than ten minutes ahead, the newest wins with ties to the smallest
  id, an invalid newest copy reported as unreadable), and prints it to read
  or copy. `--json` prints the whole report. Read-only, no key.
- Decided and documented: a policy is found by naming who published it. No
  directory, registry or search (`docs/governance-lists.md`, "Finding a
  policy").

### Housekeeping: the original plan moves to docs/history

- `Nostr Governance Extraction and Multi-App Integration Plan.md` moves from
  the repository root to `docs/history/extraction-plan.md`, unchanged apart
  from a note on top saying it's history and pointing at the checkpoints, the
  TODO and the integration guide.
- `docs/checkpoints.md` called the licence GPL-3.0-or-later; it has been MIT
  since 2026-11-21, and now says so.

### Site: the gates beyond moderation

- The home page keeps its moderation-first title and eyebrow, and adds one
  line under the lead naming an access gate and a transaction gate, linked to
  `examples/access-gate.mjs` and `examples/transaction-gate.mjs`.

### Docs: BitGate as a policy engine

- The README now leads with the general framing (what is permitted, given an
  actor, an object, a surface and evidence) and a "Not just moderation"
  section with two runnable examples that aren't moderation:
  `examples/access-gate.mjs` (a members-only thread) and
  `examples/transaction-gate.mjs` (tips held on scam reports), pinned by
  `tests/policy-examples.test.js`.

### Added: when lists disagree, explain() says so

- New reason `allow-overruled`: a note on a decision where a block and an
  allow both reach the target. The block still wins. `explain().text` adds
  "an allow list also names it, and the block wins", and `<bitgate-status>`
  lists it. The veil's own line is unchanged (it shows the block).
- Evidence gains `blockedBy` and `allowedBy` (the actors whose lists are on
  each side), present only in that case and empty unless the profile sets
  `exposeEvidence`.

### Changed: same-second copies of a list tie to the lowest id on live events too

- A load already took the lowest id. Live events (`ingestEvent`) now do too,
  instead of keeping whichever copy arrived last: each list carries the
  `eventId` it came from, saved copies included. Only an operator publishing
  two different copies of one list in the same second sees a difference.

### Tests: ambiguous evidence

- `packages/runtime/test/ambiguous-evidence.test.js` pins what happens when
  signed signals about one target disagree or repeat: a block beats an allow
  or silence, a report seen twice counts once, two same-second copies of a
  list load as the lowest id whatever the relay order, and a report about an
  id that no longer resolves stands on the id. Documented in the integration
  guide, "When signals disagree or repeat".

### Added: a real-browser check of both `bitgate.js` files

- `npm run check:browser` serves plain HTML pages from 127.0.0.1 and loads
  them in headless Chrome, with no bundler and no network:
  - the standalone engine decides a root's block and `explain()`s it;
  - the drop-in elements register, and `<bitgate-veil>` hides (content not
    laid out), reveals with Show anyway and fires `bitgate:revealed`, blurs a
    restrict, withholds Show anyway with a reason line where overrides are
    off, and holds while the lists are unread.
  Any page error, or any request leaving the page's origin, fails it. CI runs
  it. It adds `playwright-core` as a dev dependency (no browser download).
- `docs/effects.md` named the veil's event `revealed`; it is
  `bitgate:revealed`.

### Fixed: runtime's published types no longer need Node's typings

- `createRelayTransport`'s `WebSocketImpl` option was typed `typeof WebSocket`,
  which the published `.d.ts` spelled out through `undici-types`. A
  TypeScript application without `@types/node` failed to type-check against
  `@bitgate/runtime`. It is now a small `RelaySocketConstructor` type naming
  only what the transport uses; a browser's `WebSocket`, Node's and `ws` all
  fit.

### Added: a clean-consumer check

- `npm run check:consumer` packs every public package, installs the tarballs
  into a fresh project outside the repository, imports every `exports` path
  (each must resolve inside that project), runs a signed round trip through
  `createBitGate` and `verifyEvent`, type-checks a TypeScript file against
  the shipped `.d.ts` files, and imports the standalone `bitgate.js` by a
  relative path. CI runs it.

### Changed: Show anyway follows the profile

- `decision.visibility.overridable` is now set from the profile's
  `allowViewerOverride` and the deployment's `enforcement.allowOverrides`.
  It used to be always `true`.
- `<bitgate-veil>` offers Show anyway on a `restrict` or a `hide` only when
  `overridable` is true, and never on a `deny`. Where it's withheld, the veil
  still says why in one line from `explain()`; `veil.explainWords` words it.
  On profiles that leave overrides on (the default), nothing changes.

### Added: the root's policy is saved with its lists

- `persist()` saves the root's policy with the operator's lists, along with
  which copy it was; `hydrate()` restores it at any age. An offline visit now
  decides with the operator's rules as well as the operator's lists, instead
  of the application's default.
- Only the configured root's copy is restored, it is checked as a fresh
  document would be, and it never replaces a newer copy already seen. A newer
  copy from a load replaces it.
- Documented: a policy has no expiry, and revocation is replacement (deletion
  requests are not read). `docs/governance-lists.md`, "Expiry, revocation,
  caching and offline".

### Docs: what each effect means for a visitor

- New `docs/effects.md`: every step of the four axes (downrank; warn,
  restrict, hide, deny; require-explicit-action and deny for interaction;
  require-review and deny for transaction), what a visitor sees, and whether
  `<bitgate-veil>` or the application carries it out. Linked from ADR 0001,
  the integration guide, the README and the docs page.

### Changed: policies layer per profile

- A runtime's three policies (pinned with `setLocalPolicy`, the root's, and
  the application's default) now combine per profile: for each profile, the
  first layer that has it decides, and its profile is taken whole. Before,
  the first policy present decided for every profile. ADR 0001 has a new
  section, "Across policies".
- Decisions carry `policyLayer` (`"pinned"`, `"root"` or `"default"`), as does
  `explain()`; `describe().policyLayers` maps every profile to its layer. The
  snapshot fingerprint covers every layer.
- An action that is neither a profile in any layer nor an action the default
  profile knows logs one console warning naming it, then the default profile
  decides. A logger with no `warn` gets it on `info`.

### Added: how old a saved copy is, and a quiet retry

- **A saved copy is used at any age.** Decisions don't change with it.
  `runtime.savedAt` (also in `describe()`) gives when the saved copies read
  back were saved: `{ lists, viewer }`, unix seconds or `null`.
- **`explain().asOf`** says when the saved copy the operator's lists come from
  was saved, while no load has replaced it this session.
- **A failed load is retried quietly,** and so is one that finished with a
  list unread because too few relays answered, with or without a saved copy:
  at 5 s, 30 s and 2 min, then every 5 min, until every list is read. A first
  visit while relays are down recovers by itself; the veil's Retry button
  still tries at once. Each retry
  emits `load-retried` (`{ attempt, ok }`). A load the application starts
  replaces the pending retry, `destroy()` stops it, and `loadRetryDelays`
  sets the delays (`[]` for none).
- What a visitor sees doesn't change. How fresh the viewer object is stays the
  application's call, as in BitFeed.

### Added: the `bitgate/1` policy document, written down

- `docs/governance-lists.md` has a new section, "Policy documents
  (`bitgate/1`)": the `d`, which copy is the policy, every content field with
  its default, and what refuses the whole document.
- `vectors/governance-lists/policies.json` (generated by
  `scripts/build-policy-vectors.mjs`, checked by `npm test`) holds 18 decode
  cases and 8 cases of choosing the copy in force.

### Changed: one rule for a policy document, however it arrives

- `ingestEvent` now takes a policy document by the loader's rules: only this
  deployment's namespace, only `v1`, only the root, and never an older copy
  than one already seen. The newest copy is the policy even when it can't be
  read, so an older copy is not used in its place. `policy-rejected` says why:
  `other-namespace`, `unknown-version`, `not-root`, `older` or `invalid`.
- `decodePolicy` refuses an event whose `scope` tag says anything but
  `policy`, as the list readers already did.
- `ingestEvent` follows the loader's rules for roles and lists too: it reads
  them only under this deployment's namespace and `v1`, and an older role
  document never replaces a newer one. `rejected` says why:
  `other-namespace`, `unknown-version` or `older`.

### Added: BitVid's verdict ↔ the canonical decision

- **`fromBitvidModeration(moderation)`** in `@bitgate/bitvid-compat` reads
  BitVid's `video.moderation` as a canonical decision and returns
  `{ decision, rest }`. Nothing is lost: `toBitvidModeration(decision,
  { rest })` gives back the same object. `rest` keeps only what no decision has
  a place for (`BITVID_UNMAPPED_FIELDS`: display names, report times, the raw
  summary, when "show anyway" was chosen). BitVid's `original` state, from
  before "show anyway", is rebuilt from the effects each reason asked for.
- **`toBitvidModeration(decision)`** shows any decision with BitVid's fields.
  BitVid can't tell `deny` from `hide`, an interaction deny from blocking
  autoplay, or show a transaction. Causes it has no name for (an operator's
  block, for one) show as `hidden`, with the canonical reason id as the hide
  reason. It never shows a decision less strictly than it is.
- `docs/legacy-mapping.md` has the field-by-field table.

### Changed: held while the operator's lists are unread (on by default)

- **Not knowing is not allowing.** While an operator list that could hide
  something is unread, that thing is held: not shown, no replies, no payment
  (`UNREAD_LISTS_EFFECTS`). The reason is the new `lists-unread`, with category
  `block-list`, or `allow-list` in allowlist mode, where it replaces
  `allowlist-miss` until the allow list is read. The operator's own items
  (protected) and those explicitly allowed are not held. A known block stands
  on its own.
- **Read** means the root's copy was found and can be read, even empty, or
  known empty: two or more relays answered and none had the root's copy. That
  case logs once, in the words BitFeed uses: "No block list published for
  npub… (2 relays answered); showing everyone. Publish one with
  `bitgate lists new`." ("(known from an earlier load)" when only a saved
  answer says so. A count shows only at two or more relays, since one answer
  never makes a list known empty.) It holds when no relay answered, one
  did, a copy the root signed can't be parsed, a copy the root signed is dated
  more than ten minutes ahead, or the list is someone else's under the same
  name. A copy that fails the signature check is ignored before anything else
  is decided, as BitFeed does: only the operator's own copies count.
- **`runtime.listsState`**: `"waiting"`, `"read"` or `"unreachable"`. The last
  is set once a load ends, within the relay time limit, with a list unread.
- **`<bitgate-veil>`** shows a held item as one line, "Waiting for the
  operator's block list", with no blank space. After the time limit it shows
  "Couldn't reach the operator's block list" and a Retry button.
  `DEFAULT_HELD_TEXT` and `veil.heldText` set the wording.
- **Payment** is closed while unread. A profile's `unreadLists` sets the
  effects; leaving `transaction` out keeps payment open.
- **Saved copies** record which lists were read, a known-empty answer included,
  so the next load is instant. With relays down and a saved copy, nothing
  waits (`explain(…).stale`). A copy saved by an earlier release records none,
  so it waits for one load.
- **No signature check:** the lists can't be read, so everything waits, and the
  console names `verifySignature`.
- **Transports:** `list` takes `onAnswer(relay)`, called for each relay that
  sends EOSE. The relay transport calls it. `createMemoryTransport(events,
  { answers })` answers as that many relays (default 2).
- `admin.setContributions(list)` counts as every list read.
  `createBitGate({ holdWhileUnread: false })` turns holding off.
- Reports and mutes hold nothing: counts start at zero.
- **BitFeed's input names.** The pure `resolveListsRead(events, { signer,
  namespace, now, isVerified, relaysAnswered, knownEmpty })` and
  `knownEmptyNotices(read)` in `@bitgate/nostr` take the facts BitFeed's
  `resolveAccess` takes, under the same names. `knownEmpty` holds
  `"<signer-hex>:<d>"` pairs. A real copy replaces one, and a copy dated ahead
  holds even over one. The runtime counts EOSE itself and keeps its pairs
  (`runtime.knownEmpty`) in its saved copy.

### Added — `explain`: why a decision came out as it did

- **`explain(decision, { action?, axis?, words? })`** (`@bitgate/core`) and
  **`runtime.explain(decisionOrRequest, …)`** answer "why was this hidden?",
  "why can't I reply?" and "why is checkout disabled?" for the axis an action
  reads. The answer holds `effect`, `governed`, `causes` (the reasons that
  asked for this effect or stronger), `softened` (a viewer's override, a
  surface that blurs rather than hides), `notes` (every other reason) and a
  default English `text`. The runtime's version also says `stale` when the
  last load could not reach the relays, and uses the profile's `actionAxes`.
- Pure and local: it reads only the decision and fetches nothing.
- **Reasons carry `effects`**, the effects each asked for per axis, set where
  the evaluator applies them and merged by ladder maximum when reasons are
  combined (`mergeReasons`). Additive: no reason id changed.
- **`EXPLANATION_WORDS`**: the default wording, frozen, with a phrase for every
  reason id. It is not part of the stable contract: pass `words` to replace any
  phrase.

### Added — one entry point: `evaluate({ item, action, viewer })`

- **`runtime.evaluate({ item, action?, viewer?, profile? })`** (`@bitgate/runtime`)
  decides about an item for an action. `item` is a signed Nostr event (its
  note, its author and, for an addressable kind, its address, combined by the
  ladder maximum), a target, or a hex key, npub, note1 or naddr. `action`
  (default `view`) picks the profile of that name when the policy has one. The
  decision keeps all four axes and adds `action` and `axis`.
- **`ACTION_AXES`** (`@bitgate/core`, frozen): `view` → visibility; `reply`,
  `react`, `repost`, `quote` → interaction; `buy`, `zap`, `tip` → transaction;
  anything else → visibility. `axisForAction`, `DECISION_AXES`. A profile may
  override it per action with `actionAxes`, checked when the policy is loaded.
- **A viewer per call** (BitViewer v1 or a key) decides for that person and
  changes nothing in the runtime; blocks and overrides apply only when it is
  the current viewer.
- **Cached per viewer object** (a `WeakMap` on the object passed): a feed that
  reuses one object for a page reuses its decisions; a new object starts
  fresh. Calls without a viewer are cached too. Any change to state drops
  both. Measured with `scripts/evaluate-cost.mjs` (500 notes): see the PR.
- The forms are told apart by shape: `item` is this one, `type` is
  `evaluate(target, { profile })`, which works as before; anything else is a
  `TypeError` naming both.

### Added — `setViewer` takes the shared viewer object (BitViewer v1)

- **`runtime.setViewer(viewer)`** (`@bitgate/runtime`) takes the BitViewer v1
  object agreed with BitFeed, `{ pubkey?, relays?, follows?, interests?,
  mutes?: { pubkeys?, hashtags?, events?, words? }, session? }`, as well as a hex
  key, which works as before. BitGate uses `pubkey` (hex or npub), `follows`
  (the trust graph), and `mutes.pubkeys` and `mutes.events` (the `viewer-mute`
  reason). It carries `relays`, `interests`, `mutes.hashtags` and `mutes.words`
  without using them, and never reads `session`. A missing field is not known
  and the cache may fill it; an empty array is known empty and wins over the
  cache. A field of the wrong type is refused with a `TypeError`.
- **`runtime.viewer`** returns the object as given, so it passes on to BitFeed
  unchanged; **`readViewer`** reads one without a runtime.
- **A viewer can mute a note:** `ViewerState.mutedEvents` (`@bitgate/core`) and
  `TrustGraphStore.setMutedEvents` give an event target the `viewer-mute`
  reason, as a muted author already did. It is kept with the viewer's other
  mutes in the local cache.
- The reference for the object is BitFeed's `docs/nostr.md`.

### Docs — pages opened from disk

- The README, the integration guide ("Common mistakes") and the site's docs
  page now say that `bitgate.js` needs a served page: Chrome and Safari refuse
  ES modules on `file://`, while Firefox loads them from the page's own folder
  or below. They name a local server (`python3 -m http.server`, or
  `npm run dev:site` in this repository). Checked in Chrome 158, Firefox 161 and
  WebKit.

### Fixed — a relay answering first can no longer hide a list; each signature is checked once

- **The relay transport sets a copy aside as a repeat only when all seven
  fields match one already seen** (`eventCopyKey`, new in `@bitgate/nostr`),
  in `list` and `subscribe`. It used to set repeats aside by id, before any
  check: a relay that answered first with a tampered copy under the genuine id
  had the genuine copy from every honest relay thrown away, the check refused
  the tampered one, and nothing was left. The operator's blocked person was no
  longer blocked. The live window is now bounded by total length too
  (`maxSeenChars`, default 4,000,000); dropping an entry only lets a repeat
  through, to be checked again.
- **`verifyEvent` (`@bitgate/verify`) remembers good signatures**, up to
  `VERIFIED_SIGNATURE_LIMIT` (4,096), as id + pubkey + sig, the oldest unused
  dropped first. The id is recomputed from the content on every call before
  the memory is consulted, so a changed copy is still checked in full; bad
  answers are not kept. `forgetVerifiedSignatures()` clears it.
- **`verifyEvents` and `keepVerified` check a copy repeated across relays
  once per call**, whatever verifier is passed (nostr-tools' included).
- **Measured** (`scripts/verify-cost.mjs`, 300 lists from four stand-in relays,
  seven runs, a loaded 8-core machine): over BitGate's relay transport a re-read
  went from 300 schnorr checks (median 1.6 s) to none (14–80 ms); with every
  relay's copy handed through, a first read went from 1,200 checks (5.8 s) to
  300 (1.5 s), and a re-read from 1,200 (7.8 s) to none (14 ms).
- **Tests:** `tests/security/same-id-copies.test.js` (the hostile relay case
  fails without the transport change), plus unit tests in `@bitgate/verify`,
  `@bitgate/nostr` and the relay transport. Checking the memory before
  recomputing the id fails 11 tests.
- **Docs and site:** `security.md`, `governance-lists.md`, `nips.md`, the
  README and the site's docs page.

### Added — `bitgate lists new`: start a list with no entries

- **`bitgate lists new <list>`** publishes a list holding only its `d`, `v`,
  `client` and `scope` tags (the curation set: `d`, title, alt). A list never
  published reads as "not found", which a reader can't tell from "not read
  yet"; an empty one reads as "read, nobody on it". So an operator with nobody
  blocked can say so, and readers that hold back until the deny lists are read
  can go on.
- It is a dry run without `--yes`. It refuses wherever `add --new` refuses, and
  wherever any copy of the list exists. It self-checks before sending. It works
  for every operator list, and for the item lists under `--namespace`.
- `planNewList` (in `@bitgate/nostr`) is the plan behind it. `add` and `new`
  now share one read-and-refuse step and one show-or-send step.
- **Docs and site:** `operator-lists.md` ("Starting a list empty, so readers
  know you have none blocked", and the flags table), the README and the site's
  docs page.

### Fixed — a verdict cached on an event never stands in for a check

- **Every reader checks, and then uses, a fresh copy of the event's seven
  fields** (`eventFields`, new in `@bitgate/nostr`): `readNamedList`,
  `resolveNamedLists`, `resolveTermLists`, `decodeScopedList`,
  `resolveScopedList`, `readCurationSet`, `resolveCurationSet`,
  `chooseCurrentList`, `checkPlannedList`, `keepVerified` (so
  `readLabelContributions`, `readContributionLists` and
  `resolveVerifiedRoster`), `verifyEvents`, and the runtime's `ingestEvent`,
  `ingestVerified` and loaders. nostr-tools' `verifyEvent` caches its verdict
  on the object under a symbol, and a spread copy carries it. So an event
  checked once, then copied with a field changed and handed to a reader with
  that `verifyEvent`, used to be believed without a check. BitGate's own
  `verifyEvent` caches nothing on the object. Found by BitUnlock in its own
  readers.
- **Tests:** `tests/security/cached-verdict.test.js` hands each reader such a
  copy; all eight reader tests failed before this change.
- **Docs and site:** `governance-lists.md`, `shadow-comparison.md`, the README
  and the site's docs page.

### Changed — a listing may be any addressable kind; added `shops`

- **`parseListingCoordinate` / `LISTING_COORDINATE` take kinds 30000 to
  39999.** Under a platform the maker's own note is the listing: a hat
  `37303:<maker>:<d>`, a paid world `37300:<key>:<d>`. The name rule is
  BitUnlock's, unchanged, and every kind-30078 coordinate reads exactly as
  before.
- **`listings-blocked` and `listings-allowed` can now name one hat.** A
  `30023` or other addressable coordinate in them, skipped before, now counts.
- **`shops`:** a named list (`bitunlock.shops:governance:address-allow:v1`) of
  worlds (37300) that may be shops, paid a share for what is sold in them where
  a platform's terms say `br:shops bitgate:<root>`. It sells and shows nothing by
  itself. It is in the vocabulary, the vectors and `bitgate lists` (always
  `bitunlock.shops`).
- **Docs and site:** `governance-lists.md`, `operator-lists.md`,
  `shadow-comparison.md`, the README and the site's docs page.

### Docs — the site and README say what `next` does

- **The site (`packages/site/public`):**
  - `docs.html` gains "Lists an operator keeps": the list words, the
    `bitgate lists` command in three steps, and the shown-or-not decisions.
    Its presets table gains `allowlist`.
  - `index.html` gains a "Lists an operator keeps" card.
  - The source links on all three pages point at `PR0M3TH3AN/bitgate`; they
    still named the old repository.
- **README:** a "Lists an operator keeps" section, and `@bitgate/cli` in the
  package table.
- **`docs/operator-lists.md`:** "Trying it on a test world": look, dry run,
  `--yes`, check, undo with `remove`.

### Decided — nothing an operator authored can be blocked

- **The rule:** nothing an operator (a root key) authored can be blocked by any
  list, an address block included. The orchestrator decided it on 2026-12-03,
  and BitFeed is matching it.
- **Vectors:** an operator's own item on `items-blocked` is shown, open and
  curated, and so is an operator's own world on `worlds-blocked`.
- **`world-shown`** (a new decision, answered on visibility) and
  **`worlds-blocked`** in the named-list vocabulary. A world's entries go
  through `parseWorldCoordinate` (37300 only). A world is hidden when it, or
  its publisher (the portal's `people-blocked`), is blocked.
- **Docs:** an operator hides one of their own items or worlds by no longer
  offering or listing it. BitGate's extra `protected` keys have no equivalent
  in BitFeed's root.

### Added — item decisions

- **`item-shown`** (open: anything not blocked) and **`item-shown-curated`**
  (only what is, or whose maker is, allowed) in `NAMED_DECISIONS`. Both answer
  on visibility.
- **`portal-people-blocked`** in the named-list vocabulary, for the portal's
  own `bitportal:governance:user-deny:v1`, which also blocks a person's items.
  `people-blocked` in the vocabulary stays BitUnlock's.
- **Vectors:** 13 item decisions, including the two edges BitFeed's
  `access.lists` uses. A people-block never reaches an operator, and an
  operator's own items pass under curated.

### Added — the operator's lists for items

- **Four lists** in namespace `bitportal.items` (NSWP-17 items, kind 37303):
  `items-allowed`, `items-blocked`, `item-makers-allowed` and
  `item-makers-blocked`, as `address-allow`, `address-deny`, `user-allow` and
  `user-deny`. They are in the named-list vocabulary, with read vectors, and
  in `bitgate lists show | add | remove`.
- **Entries are items only:** `parseItemCoordinate`, `ITEM_COORDINATE`; names
  are 1 to 128 characters, kept exactly. An address of another kind is
  refused at `add` and skipped when read.
- **The command's address lists now each take one kind:** worlds 37300, items
  37303. `worlds-blocked` used to count any kind when read; every tag is still
  kept when writing.
- **Docs:** the allowed lists count only where items are curated; a block
  beats an allow; the portal's `people-blocked` also blocks that person's
  items.

### Added — `bitgate lists`: the operator keeps the portal's lists

- **`@bitgate/cli`** (`packages/cli`, run as `node packages/cli/src/bin.js` or
  `npm run bitgate --`): `bitgate lists show | add | remove`. It covers seven
  lists:
  - `worlds-allowed`, which is the `bitportal` curation set;
  - `worlds-blocked`, `people-allowed`, `people-blocked`, `topics-allowed`,
    `topics-blocked` and `words-blocked`.
- **How it writes:**
  - it reads the newest copy from the relays first, checking signatures
    before choosing;
  - it refuses rather than overwrite: when no relay answered, when the newest
    copy is unreadable, when a copy is dated ahead, or for a missing list
    without `--new`;
  - it changes one entry and keeps every other tag;
  - it checks its own signed event before sending;
  - without `--yes` it is a dry run.
- **The key** is read only from `--key-file`, by the operator's own process,
  never printed. A file other users can read is refused.
- **`planListChange`, `chooseCurrentList`, `checkPlannedList`,
  `normalizeListEntry`, `operatorListAddress` and `OPERATOR_LISTS`** in
  `@bitgate/nostr`: the pure core the later admin panel will share.
- **NIP-19:** `encodeNpub`, `decodeNaddr` and `bech32Encode`.
- **Guide:** `docs/operator-lists.md`, with the panel's design.

### Added — term lists: hashtags and words, for feeds

- **Three new scopes** in the application-wide grammar: `topic-deny` (`t`),
  `topic-allow` (`t`, optional) and `word-deny` (`word`), carrying the tags
  NIP-51 mute lists use.
- **API:** `decodeTermList`, `encodeTermList`, `normalizeTerm` and
  `resolveTermLists`. The last checks signatures before choosing.
- **Entries** are lowercased, never trimmed; malformed ones are skipped and
  counted.
- **Not evaluated by the engine:** matching against content is the
  application's (BitFeed's). The application-wide reader ignores these scopes.
- **The recommended matching rule** is in the spec, with examples:
  - hashtags match a post's own `t` tags exactly;
  - words match whole words only, on Unicode letter, mark and digit
    boundaries, in lowercased, whitespace-collapsed, NFC text. So `ass` never
    hides "class".
- **Vectors:** `vectors/governance-lists/term-lists.json`.

### Added — `resolveNamedLists`: verify, then choose

- Reads every named list from whatever relays returned. Signatures are
  checked **before** choosing, then the newest passing copy per signer and `d`
  is kept.
- A tampered copy that keeps the genuine id and claims to be newer cannot
  push out the genuine list, and a replaced copy no longer counts. This came
  from a note by BitUnlock's session after building its shadow part.
- The named-list vectors gain a replaced `sellers` copy. The spec and
  `docs/shadow-comparison.md` state the rule.

### Changed — curation sets: copies dated in the future are left out

- `resolveCurationSet` now follows NSWP-08's rule (NSWP 7c71118):
  - a copy dated more than 600 s after the reader's `now` is left out before
    choosing, and named in `futureDated`;
  - a candidate needs exactly one `d` tag equal to the list's;
  - each id counts once.
- It takes `coordinate` as well as `{ pubkey, d }`, and results carry the
  chosen `id`.
- `vectors/nswp/lists.json` is re-copied at 7c71118, with its new `choosing`
  section, and re-pinned by hash. BitGate's own curation-set vectors gain a
  two-`d` case.

### Changed — the typecheck reads sources

- `npm run lint`, `check:types` and `typecheck` now use `tsconfig.check.json`
  and `packages/widget/tsconfig.check.json`. These map every `@bitgate/*`
  import to its source.
- Stale built types (`dist/types`) can no longer fail the typecheck before
  `npm run build:types` has run.
- `scripts/check-types-read-sources.mjs`, part of `check:types`, fails if
  either typecheck reads a built file. It plants decoys where none exist, so
  it is never vacuous.
- The declaration builds (`tsconfig.types.json`) are unchanged.

### Changed — named lists read listings by BitUnlock's rule

- Listing entries in `listings-allowed` and `listings-blocked` are read from
  their `a` tags with BitUnlock's own coordinate rule, exactly:
  `30078:<64 lowercase hex>:<name>`, the name 1 to 256 characters on one line,
  not starting with a colon.
- Names are not trimmed. The general coordinate reader trims, which would have
  made a name with a trailing space a different listing from BitUnlock's.
- Entries that don't fit are skipped and counted (`skipped`).
- New exports: `parseListingCoordinate`, `LISTING_COORDINATE`.
- The spec says that switching on `may-sell-listing-curated` is the owner's
  word.

### Added — a required signature check on the headless path

- **`readLabelContributions`, `readContributionLists`, `resolveVerifiedRoster`
  and `keepVerified`** (`@bitgate/nostr`). Each takes `verify` and throws
  without it; events that fail are dropped and counted.
- The application-wide headless path now fails closed, as the runtime and
  widget already did.
- The README's headless section and `examples/headless-quickstart.mjs` use
  them. The example now signs its labels with public test keys and shows a
  forged label being dropped.
- The structure-only codecs are unchanged.

### Added — the named-lists vocabulary

- **One curator, several lists:** `sellers`, `payees`, `listings-allowed`,
  `listings-blocked` and `people-blocked`, each under a namespace of its own,
  so they replace independently.
- **The decisions each list feeds:** `may-sell`, `may-be-paid`,
  `may-sell-listing` and `may-sell-listing-curated`, each answered on the
  transaction dimension, with blocked beating allowed.
- **The `list-curator` role** (`NAMED_LIST_ROLES`): list powers only.
- **API:** `readNamedList` (a signature check is required),
  `contributionsForDecision`, `namedListIdentifier` and `encodeNamedList`.
- **Vectors:** `vectors/governance-lists/named-lists.json` gives the events,
  their reading and every decision's answer.
- The names were given by the fleet's orchestrator on 2026-11-21.

### Added — curation sets (kind 30004, NSWP-08) as input

- **`parseCurationSet`, `readCurationSet`, `resolveCurationSet` and
  `curationSetToContribution`** (`@bitgate/nostr`). BitPortal's host allow
  list, its starter set and any NSWP-08 list of worlds become `address-allow`
  input as they are, without being re-published.
- The structure matches NSWP's own reader and is held to NSWP's vectors,
  copied unchanged (CC0) and pinned by hash in `vectors/nswp/`.
- Reading for governance requires a signature check. The current copy is
  chosen by the list's own key.
- BitGate's vectors: `vectors/governance-lists/curation-sets.json`.

### Changed — relicensed to MIT

BitGate is MIT from 2026-11-21; it was GPL-3.0-or-later. The change covers
`LICENSE`, a `license` field in every package, the built-file banners, the
README and the site footers. The owner decided it so that BitGate can be
vendored into the MIT projects it serves (BitLogin, BitPortal, the NSWP kit).
Provenance, and why the owner alone could relicense, is recorded in
[docs/license-and-provenance.md](docs/license-and-provenance.md).

### Changed — scoped lists, after the NSWP kit's review

- **Who may sign:** a reader may be given the subject's root (`root`), one
  key or a list of at most four. By default it is the subject's own key. A
  given root replaces the default, and the newest copy across the root's keys
  is the list. `scopedListAuthority(subject, root)` builds the matching
  authority, in which no root key can be blocked from its own subject.
- **Future-dated lists:** a copy dated more than 600 seconds ahead of the
  reader's clock (`now`) is dropped before choosing; it is not refused as the
  newest. So a fast clock can neither pin a list nor make it unreadable.
  `resolveScopedList` reports such copies in `futureDated`. Read on its own,
  such an event is refused (`from_the_future`).
- **Spec additions:** the subject's name is everything after the pubkey's
  colon; the `client` tag never matters; the NSWP conventions are written
  down (namespace `nswp`, writers stop at 500 entries, and an empty allow list
  means nobody but the owner).
- **Vectors:** 43 decode and 12 resolve cases, read at a fixed `now`.

### Added — scoped lists, and allow for worlds and listings

- **Scoped lists:** an allow or block list about one addressable thing, signed
  by that thing's own author.
  - The first use is a world's own guest list and block list, with no roster,
    curator or service.
  - Kind 30078, `d` = `<namespace>:governance:<user-allow|user-deny>:v1:<coordinate>`,
    with required `v`, `scope` and `subject` tags.
  - `decodeScopedList`, `resolveScopedList`, `encodeScopedList` and
    `scopedListToContribution` are in `@bitgate/nostr`. A signature check is
    required; there is no unverified mode.
  - Refusals carry stable reason codes, and an event with more than 2,000
    entries is refused whole.
  - Format: [docs/governance-lists.md](docs/governance-lists.md). Signed vectors
    are in `vectors/governance-lists/`, generated by
    `scripts/build-list-vectors.mjs` and checked by `npm test`.
- **`event-allow` and `address-allow`.**
  - An allowlist can now name worlds and listings, not only people. An event or
    address passes on its own entry or its author's, and a block still beats
    an allow.
  - The new capabilities are `contribute-event-allow` and
    `contribute-address-allow`, held by `super_admin`.
  - NIP-32 allow labels on `e` and `a` targets now map to them instead of
    being dropped.

### Changed — application-wide lists read more strictly

- A `scope` tag that disagrees with the `d` now refuses the document. It used
  to override the `d`, so two readers could disagree on allow versus deny.
- Entries are read only in lowercase hex. npub and uppercase forms inside an
  event are skipped; they remain accepted as typed input elsewhere.

### Changed — renamed to BitGate

`@nostr-governance/*` is now `@bitgate/*`, `governance-*` elements are
`bitgate-*`, and `createGovernanceRuntime` / `defineGovernanceElements` are
`createBitGate` / `defineBitGateElements`. Domain types keep their names: the
product is BitGate, the subject matter is still governance. See
[ADR 0005](docs/adr/0005-rename-to-bitgate.md).

The storage key prefix changed from `nostr-governance:` to `bitgate:`.

### Added — drop-in distribution

Adopting BitGate previously meant supplying a transport, authoring a policy,
and wiring every element in JavaScript. Three pieces close that gap, plus a
build step. See [ADR 0006](docs/adr/0006-drop-in-distribution.md).

- **`createRelayTransport(urls)`** — a small WebSocket transport with
  reconnection, backoff, subscription replay, and cross-relay deduplication.
- **Policy presets** — `social`, `commerce`, `admin-only`, addressable by name.
  The engine still carries no thresholds of its own.
- **`<bitgate-provider>`** — configuration in markup; descendants find the
  runtime through a bubbling context-request event rather than DOM walking,
  which would break across shadow boundaries. Targets can be read from
  attributes (`target-user`, `target-event`, `target-address`).
- **`npm run build:widget`** — a self-contained `dist/bitgate.js` via esbuild.
  Bare specifiers do not resolve in browsers, so the unbundled source worked
  everywhere except a plain static page. Not committed: build from source.

### Added

- **Core decision model.** Four independent dimensions (`ranking`, `visibility`,
  `interaction`, `transaction`) with severity ladders and commutative
  max-merge composition.
- **Stable reason identifiers** (`REASON_IDS`) as part of the public contract.
  Renaming or removing one is a breaking change.
- **Structured evidence**, redacted by default and merged across an object's
  targets, so a multi-target object explains itself with everything that
  contributed.
- **Administrative-state reduction** with capability filtering at merge time,
  community-source marking, and protected-actor stripping.
- **Snapshot fingerprints** for cache invalidation and mismatch records.
- **Application adapter contract** (`createApplicationAdapter`,
  `evaluateObject`, `collectTargets`).
- **Codecs**: canonical v1 on `kind:30078`, NIP-56 reports, NIP-51 mute lists,
  legacy administrative lists, bech32/NIP-19, replaceable selection with a
  deterministic same-timestamp tiebreak, injected signature verification.
- **Runtime**: six stores, transport orchestration, chunked report
  subscriptions, viewer lifecycle, diagnostics, idempotent teardown.
- **Commands** with local capability checks, protected-target refusal, partial
  relay acceptance, and stable error codes.
- **Characterization corpus**: 34 generated fixtures covering the behaviors the
  migration plan's Phase 0 requires, plus a conformance suite that evaluates
  them.
- **Commerce proof-of-fit** (`examples/commerce`) demonstrating the engine
  outside a video application using only the public API.
- **Decision caching** keyed by (profile, target) with targeted invalidation:
  report and mute changes invalidate only the targets they touch, while
  administrative, trust, policy, and viewer changes drop the whole cache.
  Cached decisions are deeply frozen so a consumer cannot corrupt later reads.
- **Performance fixture** (`tests/performance/`) over 5,000 targets, 500
  authors, and 100 trusted muters per author, asserting no network access,
  bounded subscription counts, and targeted invalidation.
- **Security requirements suite** (`tests/security/`) covering the enumerated
  requirements testable at this layer.
- **`@bitgate/widget`**: framework-agnostic custom elements. Viewer
  surfaces (`bitgate-veil`, `bitgate-report`, `bitgate-status`) and
  moderator surfaces (`bitgate-capabilities`, `bitgate-action`,
  `bitgate-admin-panel`), plus a runnable demo page. Elements render
  decisions and issue commands; they compute no policy.
- **Runtime wiring**: storage persistence and hydration, signature verification
  in the load path, trusted mute-list subscriptions, community source
  resolution, root-policy application, import/export, and capability queries.
- GPL-3.0-or-later `LICENSE`, `README`, and an integration guide.

### Fixed

- `GovernanceAdminStore` announced nothing when a roster change altered
  capabilities without changing any denial, leaving capability-gated UI and the
  decision cache stale.
- The relay transport sent every subscription twice on connect: queued REQ
  frames were flushed *and* subscriptions were replayed from the map.
- The commerce preset computed a visibility verdict at checkout, a surface that
  renders nothing, and could hide a listing from its own seller — leaving no
  route to appeal. Checkout now declares only transaction gates, and the seller
  dashboard caps visibility at a warning.
- `<bitgate-status>` threw if a runtime returned an unusable decision.
- `ReportStore.ingest` required a `target` field it never read.
- Per-package `types` fields pointed at paths the build never produced, so
  consumers received no type declarations at all. Declarations now emit per
  package and resolve.
- `reduceAdminState` accepted malformed target identifiers, because
  `getTargetKey` formats anything it is given.
- `community-user-deny` fired for any contributor rather than only for
  community-curated sources, making a direct moderator action indistinguishable
  from a federated one.
- `composeDecisions` kept only the first decision's evidence, so an object
  governed by several targets lost the evidence that drove its verdict.
- `OverrideStore.clear()` shadowed the inherited listener `clear()`, leaking
  subscribers on teardown. Now `clearOverrides()`.
- `GovernanceAdminStore` emitted only when reduced denial state changed, so
  revoking a role that happened to deny nobody announced nothing — leaving
  capability-gated UI and the decision cache stale. It now also emits on
  authority changes.
- `ReportStore.ingest` required a `target` field it never read, since the
  target is identified by the key argument.
- The performance fixture was intermittently failing. Its setup repeated the
  same 100 mute-list writes 50 times with identical data, making construction
  50x more expensive than the fixture it describes and pushing individual tests
  past their timeout under load. The fixture's shape is now asserted so it
  cannot silently degrade again.
- The performance suite's wall-clock assertion was replaced with structural
  ones. A timing budget measured the machine as much as the code — it varied
  roughly 20x between idle and loaded runs here — so it now asserts that state
  is materialized once per batch, which is the actual regression that made a
  5,000-target pass take ~47 seconds.
- Evaluation was quadratic in state size: both the snapshot and its fingerprint
  were rebuilt for every target, so each call walked every report and mute
  list. A 5,000-target pass took ~47s. The runtime now memoizes the snapshot
  and its fingerprint until a store changes, and `evaluateMany` computes the
  fingerprint once for the batch. The same pass now takes ~85ms cold and ~6ms
  warm.

- `npm audit` reported 5 vulnerabilities (1 critical, 2 high, 2 moderate), all
  from `vitest@1.6.1`'s dependency tree (`vite` → `esbuild`, `postcss` →
  `nanoid`). Dev-only and never shipped, since packages publish `src` and
  `dist` alone. Upgrading to `vitest@3` clears all five with no test changes.

### Changed

- The evaluator no longer carries application thresholds. The previous invented
  defaults (5/3/10/5) are gone; applications supply category thresholds through
  a policy definition. The characterized reference values live in
  `@bitgate/bitvid-compat` as one application's profile.
- `createAuthorityState` takes an options object and always grants the root
  every capability and protection.
- Evaluation takes a `GovernanceSnapshot` and a `ViewerState` rather than a
  flat state object, and reads an injected clock instead of wall time.

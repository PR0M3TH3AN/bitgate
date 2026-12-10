# Integration guide

How to put this engine into an application that is not a video app.

Everything application-specific lives in two places you write: an **adapter**
(what is my object, in governance terms) and a **policy** (what does the
evidence mean to me). Nothing else needs to change, and nothing in the core
needs to know your application exists.

## 1. Decide what your objects are

Three target types cover the model:

| Target | Use for |
| --- | --- |
| `user` | Accounts: authors, sellers, reviewers, reporters, curators |
| `event` | One exact, immutable event that should stay denied on its own |
| `address` | A replaceable coordinate: a product across revisions, a storefront, an article |

The distinction between `event` and `address` matters more than it looks.
Denying an **address** survives the author republishing under a new event id.
Denying an **event** does not — which is exactly what you want when only one
revision was bad. Most objects want both.

## 2. Write an adapter

```js
import { createApplicationAdapter } from "@bitgate/core";

export const productAdapter = createApplicationAdapter({
  applicationId: "my-shop",

  // Every target whose status should reach this object.
  toTargets: (product) => [
    { type: "user", pubkey: product.sellerPubkey },
    { type: "event", id: product.id, author: product.sellerPubkey, kind: 30078 },
    { type: "address", kind: "30078", pubkey: product.sellerPubkey, identifier: product.sku },
  ],

  // The object's own identity, used to key its decision.
  getPrimaryTargetKey: (product) => `address:30078:${product.sellerPubkey}:${product.sku}`,

  // Optional: map the decision back into your shape.
  applyDecision: (product, decision) => ({
    ...product,
    hidden: decision.visibility.effect === "hide",
    rankPenalty: decision.ranking.weight,
    checkoutAllowed: (decision.transaction?.effect ?? "allow") === "allow",
  }),
});
```

Composition across an object's targets is ladder-maximum per dimension: the
strictest verdict reaching the object wins. That is what makes "deny the seller"
take their whole catalogue down without you writing any cascade logic.

Be deliberate about what you *don't* include. A review should answer to its
reviewer and its own event — not to the product it reviews, or a bad product
would silence honest reviews of it.

## 3. Write a policy

A policy is a set of named **profiles**, one per surface. Profiles read the same
evidence and are free to reach different conclusions.

```js
import { createPolicyDefinition } from "@bitgate/core";

export const policy = createPolicyDefinition({
  id: "my-shop",
  version: "1.0.0",
  defaultProfile: "browse",
  profiles: {
    browse: {
      name: "browse",
      administrativeDeny: { visibility: "hide", interaction: "deny", transaction: "deny" },
      requireAllowlist: true,
      allowlistMiss: { visibility: "hide", interaction: "deny" },
      allowViewerOverride: false,
      reports: {
        malware: { hide: 1, transactionDeny: 1 },
        scam: { downrank: 1, restrict: 3, transactionDeny: 3 },
        default: { downrank: 2, warn: 4 },
      },
      mutes: { default: { downrank: 1 } },
      muteWindowSeconds: 60 * 24 * 60 * 60,
    },

    checkout: {
      name: "checkout",
      administrativeDeny: { visibility: "allow", transaction: "deny" },
      allowViewerOverride: false,
      reports: { malware: { transactionDeny: 1 }, scam: { transactionDeny: 3 } },
      mutes: {},
    },
  },
});
```

### Which policy decides

A runtime can hold three policies: one you pin
(`runtime.policies.setLocalPolicy`), the root's published one, and your
default (`createBitGate({ policy })`). **Per profile, the first of those that
has it decides, and that profile is taken whole.** A root policy that leaves
out your `checkout` profile leaves yours in force; one that has its own
`feed` replaces yours.

- Each decision says where its profile came from: `decision.policyLayer` is
  `"pinned"`, `"root"` or `"default"`, also in `explain()`, and
  `describe().policyLayers` maps every profile to its layer.
- An action that is neither a profile in any layer nor an action the default
  profile knows (the built-in `view`, `reply`, `zap`… or its `actionAxes`) is
  decided by the default profile, after one console warning naming it.
- A profile you name outright (`profile: "x"`) that no layer has throws.
- To start from someone else's published policy, read it by naming its
  publisher: `bitgate policy show --operator <npub> --namespace <name>`
  prints it, and you copy or pin it. There's no directory of policies
  (`docs/governance-lists.md`, "Finding a policy").

What each effect means for a visitor (hide against deny, warn against
restrict, downrank, an interaction or transaction deny), and which of them
`<bitgate-veil>` carries out, is in [effects.md](effects.md).

### Profile options

| Option | Effect |
| --- | --- |
| `administrativeDeny` | Effects applied when the target is administratively denied |
| `viewerBlock` | Effects applied when the viewer personally blocks |
| `requireAllowlist` / `allowlistMiss` | Enforce an allowlist on this surface |
| `allowViewerOverride` | Whether a viewer may soften a decision. Sets `visibility.overridable`; `<bitgate-veil>` offers Show anyway only when it's true |
| `exposeEvidence` | Whether contributor pubkeys reach the consumer |
| `bypassHide` / `bypassHideCeiling` | Cap a hide on discovery surfaces |
| `disabled` | Turn governance off for this surface, with a reason |
| `reports` / `mutes` | Category thresholds |
| `muteWindowSeconds` | Ignore mutes older than this |
| `unreadLists` | Effects while an operator list that could hide the target is unread (default: hide, no replies, no payment). Leave `transaction` out to keep payment open |

### Threshold gates

A gate fires when `count >= threshold`. A threshold of `0` means **disabled**,
not "always on" — so you can zero a gate out without it triggering on every
target.

```
downrank → ranking      warn, restrict, hide, deny → visibility
requireExplicitAction, interactionDeny → interaction
transactionReview, transactionDeny → transaction
```

## 4. Supply a transport

The runtime depends on no relay pool. Implement three methods:

```js
const transport = {
  async list(filters, options) { /* → NostrEvent[] */ },
  subscribe(filters, handlers, options) { /* → { close() } */ },
  async publish(event, options) {
    return { ok: true, accepted: ["wss://..."], failed: [] };
  },
};
```

`publish` should report **partial** acceptance honestly: `ok: true` with a
non-empty `failed` list is a normal, successful outcome. The first acceptance
means the event exists on the network; the remaining results are diagnostics.

A signer (`getPublicKey`, `signEvent`) and storage (`read`, `write`, `remove`)
follow the same injection pattern. In-memory versions ship for testing:

```js
import { createMemoryTransport, createMemoryStorage } from "@bitgate/runtime";
```

`list` takes an `onAnswer(relay)` option: call it once for each relay that
answers with an end of stored results (EOSE). BitGate's relay transport does.
That is how BitGate tells "two relays answered and none has the list" (known
empty) from "nobody answered". A transport that never calls it leaves an
operator's unpublished lists unread, so strangers stay held (next section). The
memory transport answers as two relays; `createMemoryTransport(events,
{ answers: 1 })` answers as one, and `{ answers: 0 }` as none.

### When the operator's lists can't be read

Not knowing is not allowing. While an operator list that could hide something
is unread, that thing is **held**: not shown, no replies, no payment. Held is
not blocked; the reason is `lists-unread`, and it lifts once the list is read.

- **What is held:** anything that is neither the operator's own (protected) nor
  explicitly on the operator's allow list. A person waits for the people block
  list; a note for the notes and people block lists; anything with an address
  for the address and people block lists. A block already known stands on its
  own.
- **What "read" means:** the root's copy was found and can be read, even
  empty. Or **known empty**: two or more relays answered and none had the
  root's copy. The console then says once, in the words BitFeed uses: *"No
  block list published for npub1… (3 relays answered); showing everyone.
  Publish one with `bitgate lists new`."* When only a saved answer says so,
  the parenthesis reads *"(known from an earlier load)"*. It holds
  when no relay answered, only one did, a copy the root signed can't be
  parsed, or a copy the root signed is dated more than ten minutes ahead.
  A copy that fails the signature check isn't a copy: it is ignored, as if no
  relay had sent it, before anything else is decided. Someone else's list
  under the same name reads nothing.
- **How long:** the read uses the relay time limit (8 s by default).
  `runtime.listsState` is `"waiting"` until a load ends, then `"read"`, or
  `"unreachable"` while anything is still unread. Held items stay held either
  way.
- **What a visitor sees** in `<bitgate-veil>`: no blank space, one line,
  *"Waiting for the operator's block list"*, and after the time limit,
  *"Couldn't reach the operator's block list"* with a Retry button. BitGate
  also keeps trying by itself, and the item shows once the lists are read.
  `veil.heldText` replaces the wording (`DEFAULT_HELD_TEXT`).
- **Payment** is closed while unread. A profile opens it with
  `unreadLists: { visibility: "hide", interaction: "deny" }`.
- **Allowlist mode** (`requireAllowlist`): while the allow list is unread, the
  reason is `lists-unread` (category `allow-list`), not `allowlist-miss`. It
  stays closed either way.
- **Relays down, saved copy in hand:** the saved lists apply and nothing waits,
  however old the copy is. The root's policy is saved with them, so an
  offline visit decides with the operator's rules too. `explain` says `stale: true`, and `asOf` (unix
  seconds) says when the copy was saved, for as long as no load has replaced
  it this session. A known-empty answer is saved too, so the next load is
  instant. A copy saved before this release records nothing as read, so it
  waits for one load.
- **Tried again quietly:** when a load fails, or finishes with a list still
  unread because too few relays answered, the runtime loads again in the
  background at 5 s, 30 s and 2 min, then every 5 min, until every list is
  read. A first visit while relays are down recovers by itself: the veil's
  "Couldn't reach…" goes once a retry reads the lists, and its Retry button is
  the visitor's way to try at once. A failed retry throws nothing; it emits
  `stale` like any failed load, and each retry emits `load-retried` with
  `{ attempt, ok }`. A load the application starts takes the place of the
  pending retry, and `destroy()` stops it. `loadRetryDelays` on
  `createBitGate` sets the delays in milliseconds (the last one repeats), and
  `[]` turns retrying off.
- **No signature check:** administrative lists can't be read without
  `verifySignature` (or `trustUnsignedEvents: true`, for local tests only), so
  everything waits. The console names the missing setting.
- **Reports and mutes** don't hold anything. Counts start at zero, and an item
  may blur later when reports arrive.
- **Handing in state yourself:** `runtime.admin.setContributions(list)` counts
  as every list read. `holdWhileUnread: false` on `createBitGate` turns holding
  off.

**The same facts BitFeed takes.** Where the runtime fetches the lists itself,
it counts the relays that sent EOSE and keeps what it found known empty
(`runtime.knownEmpty`, saved with its copy). An application that fetches the
lists itself passes the same two facts, under the same names as BitFeed's
`resolveAccess`, to the pure `resolveListsRead` in `@bitgate/nostr`:

```js
import { resolveListsRead, knownEmptyNotices } from "@bitgate/nostr";

const read = resolveListsRead(events, {
  signer: operatorHex,
  namespace: "bitportal",
  now: Math.floor(Date.now() / 1000),
  isVerified,                 // required; () => true only if you checked them
  relaysAnswered: 3,          // how many relays sent EOSE for the lists request
  knownEmpty: savedPairs,     // "<signer-hex>:<d>" pairs from earlier reads
});
read.unread;                  // Set of list kinds not read: what holds
save(read.knownEmpty);        // the pairs to pass back next time
for (const line of knownEmptyNotices(read)) console.info(line);
```

- Each row's `status` is BitFeed's: `ok`, `empty`, `known_empty`, `not_found`
  or `unreadable`, plus `futureDated`.
- A real copy replaces a saved pair. A copy dated ahead holds, even over a
  saved pair.
- A copy that fails `isVerified` is dropped first, before the newest is chosen
  and before "dated ahead" or "unreadable": only the operator's own copies
  count. `unreadable` means a copy the operator signed that can't be parsed.
- `knownEmptyNotices` returns the console lines and logs nothing itself.

## 5. Wire the pipeline

```js
import { collectTargets, evaluateObject } from "@bitgate/core";

runtime.setViewer({                     // do this FIRST — a new key clears viewer state
  pubkey: viewerPubkey,
  follows: followList,
  mutes: { pubkeys: mutedKeys },
});
await runtime.loadAdministrativeState();

runtime.setActiveTargets(collectTargets(products, productAdapter));
runtime.subscribeToActiveTargetReports();

const governed = products.map((product) =>
  productAdapter.applyDecision(
    product,
    evaluateObject(product, productAdapter, (target) =>
      runtime.evaluate(target, { profile: "browse" }),
    ),
  ),
);
```

Order matters in one place: `setViewer` clears viewer-scoped state when the key
changes, so seed contacts, blocks, and overrides *after* it, never before.

### The viewer object (BitViewer v1)

`setViewer` takes a hex key, as it always has, or the BitViewer v1 object that
BitFeed takes too:
`{ pubkey?, relays?, follows?, interests?, mutes?: { pubkeys?, hashtags?, events?, words? }, session? }`.
Every field is a string or an array of strings. The reference is
[BitFeed's `docs/nostr.md`](https://github.com/PR0M3TH3AN/bitfeed/blob/main/docs/nostr.md);
this is what BitGate does with it:

| Field | BitGate |
| --- | --- |
| `pubkey` | the viewer (hex or npub); missing means nobody signed in |
| `follows` | the trust graph, as `runtime.trust.setContacts` |
| `mutes.pubkeys` | the viewer's muted people: the `viewer-mute` reason |
| `mutes.events` | the viewer's muted notes: the `viewer-mute` reason on that note |
| `relays`, `interests`, `mutes.hashtags`, `mutes.words` | carried, not used: BitGate judges keys, notes and addresses, not text |
| `session` | carried and never read, stored, logged or sent |

- **Missing is not known; `[]` is known empty.** A missing field leaves what
  BitGate had, and `hydrate()` may fill it from the cache. A field given,
  even empty, replaces it and the cache does not overwrite it.
- **A field of the wrong type is refused** with a `TypeError`, and the viewer
  BitGate had stays. Entries that are not keys are dropped.
- **`runtime.viewer` is the object as given,** uncopied, so it can be passed on
  to BitFeed unchanged. With a key it is `{ pubkey }`.
- **Old is not missing.** A saved copy is used at any age, for the operator's
  lists and for the viewer's own follows, mutes, blocks and choices: the
  newest copy BitGate has is better than none, and a mute the viewer chose
  doesn't go out of date. `runtime.savedAt` (also in `describe()`) gives when
  each copy read back was saved, `{ lists, viewer }` in unix seconds, or
  `null`. A load, or a field the viewer object gives, replaces it. How fresh
  the viewer object itself is stays the application's call, as in BitFeed:
  BitGate takes what it is given as current.
- `readViewer(viewer)` (`@bitgate/runtime`) reads one without a runtime.

### One entry point: `evaluate({ item, action, viewer })`

```js
const decision = runtime.evaluate({ item: note, action: "reply", viewer });
if (decision[decision.axis].effect !== "allow") disableReplyButton();
```

- **`item`** is a signed Nostr event, a target (`{ type, … }`), or a hex key,
  npub, note1 or naddr. An event is judged as its note, its author and, for
  kinds 30000–39999 with a `d` tag, its address; the decisions are combined by
  the ladder maximum per axis. Its signature is not checked here, so check it
  before you show it, as you would anyway.
- **`action`** (default `view`) picks the profile of the same name when the
  policy has one, otherwise the default profile; `profile` names one outright.
  It also says which axis to read, `decision.axis`:

  | Action | Axis |
  | --- | --- |
  | `view` | visibility |
  | `reply`, `react`, `repost`, `quote` | interaction |
  | `buy`, `zap`, `tip` | transaction |
  | anything else | visibility |

  The map is `ACTION_AXES` in `@bitgate/core`, frozen. A profile can override
  it per action with `actionAxes: { tip: "interaction" }`. The decision keeps
  all four axes either way, and adds `action` and `axis`.
- **`viewer`** is optional. Without it, the runtime's current viewer is used.
  With a BitViewer object or a key, the decision is for that person and
  changes nothing in the runtime: its `follows` and `mutes` count for the call
  only, and blocks and overrides apply only when its key is the current
  viewer's. A server or a feed can judge for many people with one runtime.
- **Caching.** Decisions are cached per viewer object, by identity: reuse one
  object for a page of items and the second pass costs almost nothing; a new
  object starts fresh, and nothing is shared between objects. A key string is
  computed fresh each call. A change to the operator's lists, the policy, the
  trust graph or the current viewer drops the cached decisions; a report, a
  trusted mute list or an override drops only the decisions about the
  targets it names, for every viewer object. `node scripts/evaluate-cost.mjs`
  measures a feed, and `node --expose-gc scripts/scale-cost.mjs` a big room
  (1,000 items × 200 viewers, a 20,000-entry list, a long session, and what
  one change recomputes).
- **Two forms, told apart by shape.** An argument with `item` is this form; one
  with `type` is `evaluate(target, { profile, surface })`, which works as
  before. Anything else is a `TypeError` naming both. Existing callers need no
  change.

### Explaining a decision: `explain`

```js
const why = runtime.explain({ item: listing, action: "buy", viewer });
// why.text → "Payment is off because 1 person you trust reported this for spam."
checkoutButton.title = why.text;
```

`runtime.explain(decisionOrRequest, { action?, axis?, words? })` takes a
decision or a request as `evaluate` takes it. `explain(decision, …)` in
`@bitgate/core` is the same without a runtime. It is pure and local: it reads
only the decision, fetches nothing, and shows nothing the decision did not
already hold, so `exposeEvidence` still decides whether contributor keys
appear.

| Field | Meaning |
| --- | --- |
| `action`, `axis` | the action, and the axis it reads (the decision's own, or `axisForAction`; with a runtime, the profile's `actionAxes`) |
| `effect`, `governed` | that axis's effect; `governed` is false when no profile gate reaches the axis (a transaction on a feed) |
| `causes` | the reasons that asked for this effect or a stronger one on this axis |
| `softened` | what lowered it: the viewer's override, or a surface that blurs rather than hides |
| `notes` | every other reason: counts below a threshold, a viewer's mute, a block that did not apply to a protected person |
| `text` | one line in default English |
| `stale` (runtime only) | the last load could not reach the relays, so the lists may be out of date |
| `policyLayer` (runtime only) | which policy the deciding profile came from: `pinned`, `root` or `default` |
| `asOf` (runtime only) | when the saved copy the operator's lists come from was saved (unix seconds); absent once a load has replaced it |

Each reason in a decision now carries `effects`, the effects it asked for per
axis; that is how `explain` knows which reasons reached the axis it explains.
The wording is `EXPLANATION_WORDS`. Pass `words: { effects, reasons }` to
replace any phrase; reason phrases fill `{count}`, `{people}`, `{category}`,
`{threshold}` and `{source}`, and drop a `[ … ]` part whose field is missing.

### When signals disagree or repeat

Ambiguous evidence means signed signals about one target that disagree, or
that arrive more than once. What BitGate does
(`packages/runtime/test/ambiguous-evidence.test.js`):

- **Two lists disagree.** One honoured list blocks and another allows, or
  says nothing: the block wins. An allow never lifts a block. The block is the
  cause in `explain()`. When an allow list also names the target, the
  decision carries the note `allow-overruled`, and `explain().text` says so:
  "Hidden because the operator blocked this person; an allow list also names
  it, and the block wins." `evidence.blockedBy` and `evidence.allowedBy` name
  whose lists are on each side, on a profile with `exposeEvidence`; elsewhere
  they're empty.
- **One report through two relays** counts once. A report is one entry per
  target, reporter and category, so the same reporter publishing it again
  counts once too.
- **Two copies of one list with the same `created_at`.** The copy with the
  lowest id wins, as NIP-01 says: on a load whatever order the relays answer
  in, and on live events (`ingestEvent`) whatever order they arrive in. Each
  list keeps the id of the event it came from (`eventId`), saved copies too,
  so a later copy from the same second never undoes it. A newer copy still
  replaces it.
- **A report about an id that no longer resolves** stands on the id alone:
  an event target needs no author for its reports to count.

## 6. Define your roles

Roles are application-defined bundles over a fixed capability vocabulary:

```js
import { createRoleDefinition } from "@bitgate/core";

const roles = {
  listing_moderator: createRoleDefinition("listing_moderator", [
    "contribute-event-deny",
    "contribute-address-deny",
    "review-evidence",
  ]),
  seller_moderator: createRoleDefinition("seller_moderator", [
    "contribute-user-deny",
    "review-evidence",
  ]),
};
```

If you pass a custom `roles` map to `setRoles`, it **replaces** the defaults —
include `super_admin` yourself if you still want it. The root administrator
always holds every capability regardless, so a misconfigured roster cannot lock
you out of your own instance.

Every command checks capability locally before the signer is invoked. An
unauthorized actor cannot produce a signed mutation at all, rather than
publishing one that quietly fails to take effect.

## Pinning a vendored copy

A static site copies `bitgate.js` onto its own origin (the widget's
`packages/widget/dist/`, or the headless `packages/standalone/dist/`), built
from source or taken from a release download (`docs/releasing.md`). Each
build writes `bitgate.json` next to it:

```json
{
  "name": "@bitgate/widget",
  "version": "0.1.0",
  "build": "abc1234",
  "files": {
    "bitgate.js": { "bytes": 151234, "integrity": "sha384-…" },
    "bitgate.js.map": { "bytes": 612345, "integrity": "sha384-…" }
  }
}
```

- **`version`** is BitGate's version. **`build`** is the commit it was built
  from, with `-dirty` if the tree had uncommitted changes. Building the same
  commit gives the same bytes and the same hashes, so you can rebuild from
  reviewed source and compare.
- **The file says it too.** The first line is a banner like
  `/*! BitGate 0.1.0 (abc1234) — widget — … */`, and the bundle exports
  `VERSION` and `BUILD`: `import { VERSION, BUILD } from "/vendor/bitgate/bitgate.js"`.
  Nothing is put on `window`. From source or npm, `BUILD` is `null`.
- **Pin it** so the browser refuses a copy that has changed. A plain script
  tag takes the hash directly:

  ```html
  <script type="module" src="/vendor/bitgate/bitgate.js"
          integrity="sha384-…from bitgate.json…"></script>
  ```

  When your own modules `import` from it, give the hash in an import map
  instead, before any module script. Then every import of that file is
  checked:

  ```html
  <script type="importmap">
    { "integrity": { "/vendor/bitgate/bitgate.js": "sha384-…" } }
  </script>
  ```

  `integrity` in an import map is recent (Chrome 127 and later), so check
  the browsers you support. A browser that doesn't know it loads the file
  unchecked; it doesn't break. `npm run check:browser` loads both files this
  way in Chrome and checks that a copy changed by one byte is refused.
- **Update the hash with the file.** A new build has a new hash, and a
  page that still lists the old one loads nothing.

## Common mistakes

**Recomputing policy in your view layer.** If your renderer is comparing report
counts to thresholds, the extraction has failed. Consume `decision`.

**Treating `downrank` as a filter.** Downranking is a sort input. A downranked
item still appears and can still be acted on; conflating the two is what makes
moderation feel like censorship to the people affected.

**Skipping the checkout re-check.** Evaluate transaction-critical actions
against their own profile at the moment of action. State moves between page
render and button press.

**Exposing evidence everywhere.** `exposeEvidence` is off by default for a
reason: public surfaces get counts, appeal surfaces get identities.

**Opening the page from disk.** `bitgate.js` (the widget and the standalone
file alike) is an ES module. On a page opened as `file://`, Chrome and Safari
(WebKit) refuse module scripts: the console reports that origin `null` is
blocked by CORS, nothing loads, and no BitGate element is defined. Firefox loads
modules from the page's own folder or below. Serve the page instead, even
locally: `python3 -m http.server 8000` and then `http://localhost:8000/`, or any
static server. In this repository, `npm run dev:site` serves the site at
`http://localhost:4174`. (Checked 2026-12-09 with Chrome 158, Firefox 161 and
Playwright's WebKit.)

**Never loading the operator's lists.** Strangers are held until the lists are
read. Call `loadAdministrativeState()` (the provider does), or hand the state in
with `admin.setContributions`. If nothing ever shows, check
`runtime.listsState` and the console.

**Assuming an allowlist implies trust.** Being allowed to publish grants no
trust, no moderator authority, and no immunity from personal blocks. The two
systems are deliberately separate.

## Testing your integration

The conformance harness takes JSON fixtures and asserts decisions:

```js
import { runConformanceCase } from "@bitgate/testing/conformance";

const { passed, mismatches } = runConformanceCase(fixture, policy);
```

Expectations are partial — assert the dimensions your case is about and stay
silent about the rest. See `fixtures/bitvid/cases/` for the shape and
`examples/commerce/test/proof-of-fit.test.js` for a full application suite.
`tests/policy-examples.test.js` pins two small examples by running them and
checking their output: an access gate (`examples/access-gate.mjs`) and a
transaction gate (`examples/transaction-gate.mjs`).

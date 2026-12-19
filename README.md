# BitGate

A policy engine for Nostr apps. Given who is acting, on what, where, and the
signed evidence about it, BitGate answers what is permitted: whether to show
it, rank it lower, let people reply, or let money move. You write the policy
as data; BitGate evaluates it and explains the answer.

Moderation is one use. Others are the same engine with a different policy: a
members-only thread (an access gate), holding tips to a reported creator (a
transaction gate), content warnings, age or reputation gates, community rules.
See [Not just moderation](#not-just-moderation).

Pairs with [BitLogin](https://github.com/PR0M3TH3AN/bitlogin): **BitLogin
answers "who are you." BitGate answers "what may you see, and what may you do."**

The engine carries **no thresholds of its own**. Applications supply a policy
definition; the engine supplies precedence, aggregation, composition, and
explanation. That separation is what lets one engine serve a video app and a
marketplace without either leaking into the other.

## Why it looks like this

**Four independent decision dimensions.** A governance decision is not a
`hidden` boolean. It is four answers:

| Dimension | Values |
| --- | --- |
| `ranking` | `normal` → `downrank` (with weight) |
| `visibility` | `allow` → `warn` → `restrict` → `hide` → `deny` |
| `interaction` | `allow` → `require-explicit-action` → `deny` |
| `transaction` | `allow` → `require-review` → `deny` |

A marketplace listing can be visible to its seller, downranked in discovery,
inspectable behind a warning on its detail page, and blocked at checkout — all
from one evaluation. Collapsing that into one boolean is what forces
applications to reimplement policy.

**Composition is ladder-maximum per dimension**, which makes it commutative and
associative: the order decisions arrive in cannot change the result. What each
step means for a visitor (warn, restrict, hide, deny, downrank, an interaction
or transaction deny) is in [docs/effects.md](docs/effects.md).

**Capabilities resolve at merge time, not ingest time.** Revoking a moderator's
role drops their contributions from effective state immediately, without
replaying or rewriting anything.

**Trust seeds are a fallback, not an addition.** Once a viewer has real
contacts, configured seeds stop contributing — following nobody must not be
equivalent to following the operator's seed list.

## Not just moderation

The question BitGate answers is general: given this actor, this object, this
surface and this evidence, what is permitted? Two worked examples with nobody
blocked for misbehaving. Each is a runnable file, pinned by
`tests/policy-examples.test.js`.

**An access gate: a members-only thread.** The operator keeps a signed list of
members. Anyone may read the thread; only members may reply.
[`examples/access-gate.mjs`](examples/access-gate.mjs):

```js
thread: {
  name: "thread",
  requireAllowlist: true,
  allowlistMiss: { visibility: "allow", interaction: "deny" }, // readable, not answerable
}
```

```text
Alice: read allow, reply allow. Replies and reactions are open.
Bob: read allow, reply deny. Replies and reactions are off because only members can reply here.
```

**A transaction gate: tipping creators.** Scam reports from people the viewer
trusts don't hide a creator's posts. They hold the money: two reports put a tip
on review, four stop it.
[`examples/transaction-gate.mjs`](examples/transaction-gate.mjs):

```js
tips: { name: "tips", reports: { scam: { transactionReview: 2, transactionDeny: 4 } } }
```

```text
Dana: posts allow, tip allow. Payment is open.
Eli: posts allow, tip require-review. Payment needs a review because 2 people you trust reported this for scam.
Fay: posts allow, tip deny. Payment is off because 4 people you trust reported this for scam.
```

Both read one axis of the same decision: `reply` reads `interaction`, `tip`
reads `transaction`. A marketplace (listings, checkout, a seller's own view) is
in [`examples/commerce`](examples/commerce).

## Packages

| Package | Purpose |
| --- | --- |
| `@bitgate/core` | Pure evaluation. No I/O, no browser globals, no dependencies. |
| `@bitgate/nostr` | Codecs: canonical v1, NIP-56, NIP-51, NIP-32, NIP-65, NIP-02, bech32. |
| `@bitgate/runtime` | Stores, transport orchestration, commands. |
| `@bitgate/verify` | Optional NIP-01 signature verification, so the core stays dependency-free. |
| `@bitgate/testing` | Conformance harness. |
| `@bitgate/widget` | Drop-in custom elements: viewer controls and a moderator console. |
| `@bitgate/standalone` | The headless engine + Nostr codecs bundled into one self-contained ESM file for no-build static sites. |
| `@bitgate/bitvid-compat` | Reference application profile for the characterization corpus, and BitVid's moderation verdict mapped onto the canonical decision and back (`docs/legacy-mapping.md`). |
| `@bitgate/cli` | `bitgate lists show \| add \| remove`: an operator keeps the portal's signed allow and block lists. `bitgate policy show`: read anyone's published policy by naming them. |

## Quick start — a static page

No npm install, no bundler. Build the widget once, self-host it, and configure
everything in markup:

```bash
npm install && npm run build:widget   # produces packages/widget/dist/bitgate.js
```

```html
<script type="module" src="/vendor/bitgate/bitgate.js"></script>

<bitgate-provider relays="wss://relay.example" root="<root-pubkey>" policy="social">
  <bitgate-veil profile="feed" target-user="<author-pubkey>">
    <img src="thumbnail.jpg" alt="" />
  </bitgate-veil>
</bitgate-provider>
```

That is the whole integration. The provider builds a runtime, loads
administrative state, and descendants find it themselves — no wiring code.

The build writes `bitgate.json` next to `bitgate.js`, with its version, commit
and sha384 hash, so you can pin your copy with `integrity`
([Pinning a vendored copy](docs/integration-guide.md#pinning-a-vendored-copy)).

**Serve the page; don't open it from disk.** `bitgate.js` is an ES module, and
Chrome and Safari (WebKit) refuse module scripts on a `file://` page, so
nothing loads and no element is defined. Firefox loads them from the page's
own folder or below. Any local static server works in every browser, and
`localhost` counts as a secure origin:

```bash
python3 -m http.server 8000   # then open http://localhost:8000/
```

In this repository, `npm run dev:site` builds and serves the site at
`http://localhost:4174`.

Sign in with BitLogin and BitGate knows who the viewer is:

```js
const provider = document.querySelector("bitgate-provider");
await provider.ready;
await provider.useSigner(window.nostr);   // BitLogin's NIP-07 provider
```

[`examples/bitlogin`](examples/bitlogin) is the whole page: sign-in, a session
restored on reload, and sign-out, through the `<bitlogin-auth>` element itself.

Policy presets: `social`, `commerce`, `admin-only`, and `allowlist` (only
allowlisted publishers are shown — the symmetric twin of a denylist, for
invite-only or curated surfaces). Every number in them is a starting point —
see the [integration guide](docs/integration-guide.md) to write your own.

## Quick start — JavaScript

```js
import { createPolicyDefinition, evaluateTarget } from "@bitgate/core";
import { createBitGate, createMemoryTransport } from "@bitgate/runtime";

const policy = createPolicyDefinition({
  id: "my-app",
  version: "1.0.0",
  defaultProfile: "feed",
  profiles: {
    feed: {
      name: "feed",
      administrativeDeny: { visibility: "hide", interaction: "deny" },
      reports: {
        spam: { downrank: 1, restrict: 3, hide: 8 },
        malware: { hide: 1, interactionDeny: 1 },
      },
      mutes: { default: { downrank: 1, hide: 20 } },
      muteWindowSeconds: 60 * 24 * 60 * 60,
    },
  },
});

const runtime = createBitGate({
  applicationId: "my-app",
  namespace: "myapp",
  root: ROOT_PUBKEY,
  transport: createRelayTransport(["wss://relay.example"]),
  policy,
  now: () => Math.floor(Date.now() / 1000),
});

runtime.setViewer({ pubkey: viewerPubkey, follows: followList, mutes: { pubkeys: mutedKeys } });
await runtime.loadAdministrativeState();

const decision = runtime.evaluate({ item: note, action: "view" });
if (decision.visibility.effect === "hide") return null;
```

**One entry point: `evaluate({ item, action, viewer })`.** `item` is a signed
Nostr event (judged as its note, its author and, for an addressable kind, its
address), a target, or a hex key, npub, note1 or naddr. `action` picks the
profile of that name when the policy has one, and says which axis to read
(`decision.axis`): `view` → visibility; `reply`, `react`, `repost`, `quote` →
interaction; `buy`, `zap`, `tip` → transaction; anything else → visibility
(`ACTION_AXES` in `@bitgate/core`; a profile may override it with
`actionAxes`). The decision keeps all four axes. `viewer` is optional: pass a
BitViewer object to decide for that person without changing the runtime, and
reuse one object for a page of items so its decisions are cached. The older
`runtime.evaluate(target, { profile })` still works.

**When the lists can't be read.** Not knowing is not allowing. While an
operator list that could hide something is unread, that thing is held: not
shown, no replies, no payment, with the reason `lists-unread`. The veil says
*"Waiting for the operator's block list"*, and *"Couldn't reach…"* with a Retry
after the relay time limit. A list is read when the root's copy is found, even
empty, or when two or more relays answered and none had one (known empty). See
the integration guide, "When the operator's lists can't be read". A saved copy
(the lists and the operator's policy) applies at any age, with
`explain().asOf` saying when it was saved. A load that
failed, or left a list unread, is retried quietly in the background until every
list is read, with or without a saved copy.

**Why: `explain`.** `runtime.explain({ item, action: "reply" })` (or
`explain(decision)` from `@bitgate/core`) answers "why can't I reply?" for the
axis that action reads: the effect, the reasons that caused it, what softened
it, and a line such as *"Replies and reactions are off because the operator
blocked this person."* It reads only the decision, so it fetches nothing. The
reason ids are the stable contract; the English is a default you can replace
with `words`.

`setViewer` takes the shared **BitViewer v1** object, the same one BitFeed
takes, so an app builds its viewer once and hands it to both. The reference is
in [BitFeed's `docs/nostr.md`](https://github.com/PR0M3TH3AN/bitfeed/blob/main/docs/nostr.md).
BitGate uses `pubkey`, `follows` and `mutes.pubkeys` / `mutes.events`. A missing
field means not known, so a cache may fill it; `[]` means known to be empty.
It carries the rest: `relays`, `interests`, `mutes.hashtags` and `mutes.words`
are for other blocks, and `session` is never read, stored or sent.
`runtime.viewer` hands the object back unchanged. A hex key on its own
(`runtime.setViewer(viewerPubkey)`) still works.

### Headless, straight from NIP-32 labels

If you don't want the runtime's transport orchestration either — you already
have relay events in hand and just want the engine — the whole path is a few
pure functions. **NIP-32 label events (kind 1985) are the canonical, signed
decision format**; you don't invent one. Every signature is checked on the way
in; the readers throw without a signature check, so there is no unverified mode:

```js
import { createSnapshot, evaluateTarget, reduceAdminState, createAuthorityState } from "@bitgate/core";
import { readLabelContributions } from "@bitgate/nostr";
import { verifyEvent } from "@bitgate/verify";       // or your own NIP-01 check

const authority = createAuthorityState({ root: ROOT, actors: honoredModerators }); // moderator set as data
const { contributions, dropped } = readLabelContributions(labelEvents, { // kind-1985 events off your relays
  verify: verifyEvent,                                // a forged label is dropped, and counted
  namespace: "org.bitblocks.plugins", denyValues: ["deny"], allowValues: ["allow"],
});
const snapshot = createSnapshot({ authority, admin: reduceAdminState(contributions, authority) });
const decision = evaluateTarget(target, snapshot, { policy, surface: "registry" });

if (!decision.transaction || decision.transaction.effect === "allow") install();  // gate a non-visual action
```

Don't hand-build `honoredModerators`. "Who is a moderator" is data that should
change without a redeploy, so let the root publish it as a signed kind-30000 set
and resolve it at runtime with `resolveVerifiedRoster` — it honors only
root-signed sets (and, with `signer`, one-role-delegates-another chains), checks
every signature first, and its output spreads straight into `createAuthorityState`:

```js
import { resolveVerifiedRoster } from "@bitgate/nostr";
const authority = createAuthorityState(resolveVerifiedRoster(roleSetEvents, {
  verify: verifyEvent,
  root: ROOT,
  rosters: [
    { identifier: "bitgate:moderators", role: "moderator" },                 // root names moderators
    { identifier: "bitgate:curators",   role: "curator", signer: "moderator" }, // moderators name curators
  ],
}));
```

A decision has four dimensions, so `transaction` can block an install or
checkout while `visibility` still shows the listing with a warning — something a
`hidden` boolean can't express. [`examples/headless-quickstart.mjs`](examples/headless-quickstart.mjs)
is a runnable end-to-end walkthrough (`node examples/headless-quickstart.mjs`);
[docs/labels.md](docs/labels.md) covers the NIP-32 wire format and interop.

No bundler? `npm run build:standalone` produces `packages/standalone/dist/bitgate.js`
— the engine and the Nostr codecs above in one self-contained, dependency-free
ESM file. Self-host it and `import { evaluateTarget, readLabelContributions } from "./bitgate.js"`;
everything in this section works from that single file. It carries no crypto, so
pass the signature check you already have (`verifyEvent` from nostr-tools, or
your own) as `verify`. Every reader checks a fresh copy of the event's seven
fields, so a verdict nostr-tools cached on your object never carries over to a
changed copy of it. The same copy from several relays is checked once per
call; `verifyEvent` from `@bitgate/verify` also remembers good signatures
across calls, so a re-read costs no schnorr checks.

The soft dimension, `ranking`, feeds an ordering rather than a gate:
`decision.ranking` is `{ effect: "normal" | "downrank", weight }`, which an app
turns into a multiplier on its own feed score — a reported author drops in the
feed without being hidden. [`examples/feed-ranking.mjs`](examples/feed-ranking.mjs)
is a runnable walkthrough.

## Extending to a new application

Write an adapter saying what your object is in governance terms, and a policy
saying what the evidence means to you. Nothing else.

```js
import { createApplicationAdapter, evaluateObject } from "@bitgate/core";

const productAdapter = createApplicationAdapter({
  applicationId: "my-shop",
  toTargets: (product) => [
    { type: "user", pubkey: product.sellerPubkey },
    { type: "event", id: product.id, author: product.sellerPubkey },
    { type: "address", kind: "30078", pubkey: product.sellerPubkey, identifier: product.sku },
  ],
  getPrimaryTargetKey: (product) => `address:30078:${product.sellerPubkey}:${product.sku}`,
});

const decision = evaluateObject(product, productAdapter, (target) =>
  runtime.evaluate(target, { profile: "checkout" }),
);
```

A worked example lives in [`examples/commerce`](examples/commerce) — a
marketplace built entirely on the public API, demonstrating seller allowlists,
address denial that survives republication, malware-driven checkout blocking,
capability-scoped moderator roles, community curator ingestion, and
seller-facing explanations. See [`docs/integration-guide.md`](docs/integration-guide.md).

## Plug-and-play UI

`@bitgate/widget` ships custom elements that render decisions and issue
commands — and compute no policy of their own:

```html
<bitgate-veil profile="feed"><img src="thumbnail.jpg" alt="" /></bitgate-veil>
```

From npm, define the elements yourself (the built `bitgate.js` does it as it
loads):

```js
import { defineBitGateElements } from "@bitgate/widget";
defineBitGateElements();

const veil = document.querySelector("bitgate-veil");
veil.runtime = runtime;
veil.target = { type: "event", id, author };
```

Viewer elements (`bitgate-veil`, `bitgate-report`, `bitgate-status`)
and moderator elements (`bitgate-capabilities`, `bitgate-action`,
`bitgate-admin-panel`) are separate, so a site embeds only what it needs.
See [`packages/widget/README.md`](packages/widget/README.md) and the runnable
[`examples/commerce/demo.html`](examples/commerce/demo.html).

## Authority model

Root-authorized contributors: the root publishes the role roster, each actor
publishes contributions under their own key, and a contribution is accepted only
if the signing actor holds the matching capability.

```
manage-roles            manage-policy         manage-community-sources
contribute-user-allow   contribute-user-deny  contribute-event-deny
contribute-address-deny contribute-trust-seed review-evidence
```

The root's policy is itself a signed document (`bitgate/1`: kind 30078,
`d=<namespace>:governance:policy:v1`). Its format, which copy is in force, and
test vectors are in [docs/governance-lists.md](docs/governance-lists.md),
"Policy documents".

Roles are convenience bundles over these; applications define their own
(`listing_moderator`, `seller_moderator`, …). No moderator ever needs the root
key. Protected actors cannot be denied by any contributor list, however many
curators list them.

## Lists an operator keeps

BitGate's allow and block lists are signed Nostr events that any client checks
with nothing but a signature check. The wire format, with test vectors that
other readers (BitFeed, the NSWP kit) are held to, is in
[docs/governance-lists.md](docs/governance-lists.md).

| Kind of list | Examples | Read with |
| --- | --- | --- |
| Application-wide | people, worlds and listings allowed or blocked | `readContributionLists`, `resolveNamedLists` |
| Per world | a world owner's own guest list and block list | `resolveScopedList` |
| NSWP-08 curation sets | the portal's world list, a curator's starter set | `resolveCurationSet` |
| Hashtags and words | `topic-deny`, `topic-allow`, `word-deny` | `resolveTermLists` |

**Named lists** give each list a fixed name, and a **decision** a fixed set of
lists:
- `may-sell` and `may-be-paid` for BitUnlock;
- `world-shown`, `item-shown` and `item-shown-curated` for the portal.

A block beats an allow, and nothing an operator published can be blocked by any
list.

The operator keeps the portal's lists from his own machine:

```bash
node packages/cli/src/bin.js lists show --operator <npub>
node packages/cli/src/bin.js lists add worlds-blocked 37300:<publisher>:<name> --key-file <key file>         # a dry run
node packages/cli/src/bin.js lists add worlds-blocked 37300:<publisher>:<name> --key-file <key file> --yes   # sign and send
node packages/cli/src/bin.js lists new people-blocked --key-file <key file> --yes                             # start it empty
```

`lists new` publishes a list with no entries. An unpublished list reads as
"not found", which a reader can't tell from "not read yet"; an empty one reads
as "nobody blocked". See [Starting a list empty](docs/operator-lists.md#starting-a-list-empty-so-readers-know-you-have-none-blocked).

It covers `worlds-allowed`, `worlds-blocked`, `people-allowed`,
`people-blocked`, `topics-allowed`, `topics-blocked`, `words-blocked`,
`items-allowed`, `items-blocked`, `item-makers-allowed`,
`item-makers-blocked` and `shops` (worlds that may be paid a share for what is
sold in them). It reads before it writes, refuses rather than
overwrite a list it can't read, and never prints the key. See
[docs/operator-lists.md](docs/operator-lists.md), which includes trying it on a
test world.

## Development

```bash
npm install
npm run lint          # reference guard + typecheck
npm test              # unit + conformance
npm run build         # .d.ts for every package + the widget bundle
npm run check:consumer  # after a build: install the packed packages into a clean project and use them
npm run check:browser   # after a build: load both bitgate.js files in headless Chrome from plain HTML
npm run build:release   # pack both bitgate.js files for download, the same bytes for the same commit
npm run check:release   # build them, unpack them, and run every check against the unpacked files
node --expose-gc scripts/scale-cost.mjs  # what evaluate() costs a big room: 1,000 items × 200 viewers, a 20,000-entry list
```

Releases are drafted by `.github/workflows/release.yml` when a version tag is
pushed, and published by a person: see [docs/releasing.md](docs/releasing.md).

The widget bundle is **not** committed. Build it from source and self-host the
result — a moderation widget is exactly the kind of artifact where reading the
source matters.

BitVid and BitRoad are **read-only reference repositories**, pinned by commit in
[`docs/reference-map.md`](docs/reference-map.md). Behavior is copied via fixtures
and characterization tests, never by importing their source;
`npm run check:references` fails the build if anything does.

Regenerate the characterization corpus with:

```bash
node scripts/build-characterization-corpus.mjs
```

## License

MIT. See [`LICENSE`](LICENSE) and, for where the code came from, [`docs/license-and-provenance.md`](docs/license-and-provenance.md).

## Public site usage

BitPulse counts visible visits to the official landing and documentation pages by default.
Use the switch under Privacy in the footer to turn this off in the current browser. Global Privacy Control and Do Not Track
also disable counting. Only fixed page and counter categories are sent, without account or content IDs.

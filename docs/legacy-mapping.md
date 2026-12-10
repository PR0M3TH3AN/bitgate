# Legacy verdicts and the canonical decision

BitVid is the one legacy application BitGate was extracted from. Its verdict is
the `moderation` object it decorates each video with, characterized from the
pinned reference commit's `js/services/moderationDecorator.js` (see
`reference-map.md`). `@bitgate/bitvid-compat` maps that verdict onto the
canonical decision and back:

```js
import { fromBitvidModeration, toBitvidModeration } from "@bitgate/bitvid-compat";

const { decision, rest } = fromBitvidModeration(video.moderation);
// … read decision.visibility, decision.reasons, explain(decision) …
toBitvidModeration(decision, { rest }); // the same object BitVid had
toBitvidModeration(runtime.evaluate({ item: video })); // a decision, in BitVid's fields
```

## BitVid → canonical: nothing lost

`toBitvidModeration(decision, { rest })` gives back exactly the object
`fromBitvidModeration` was handed. The decision carries what it has a place for.
`rest.fields` keeps only the fields a decision has no place for
(`BITVID_UNMAPPED_FIELDS`):

| Kept aside | Why |
| --- | --- |
| `reporterDisplayNames`, `trustedMuterDisplayNames` | names come from profiles, not from a decision |
| `trustedReporters` | each reporter's latest report time |
| `summary` | the raw report summary |
| `viewerOverride` | when the viewer chose "show anyway" (`updatedAt`). That they chose it is mapped |

A hide BitVid carried over from an earlier pass with a hide reason no rule
explains (for example `trusted-hide`) also stays in `rest`. The visibility
still reads `hide`.

| BitVid field | Canonical |
| --- | --- |
| `hidden` | `visibility: "hide"` |
| `blurThumbnail` (not hidden) | `visibility: "restrict"` |
| `blockAutoplay` | `interaction: "require-explicit-action"` |
| `trustedMuted`, `trustedMuteCount` | `ranking: "downrank"`; reason `trusted-mute` with the count |
| `trustedCount`, `reportType` | reason `trusted-report` with the count and category |
| `blurReason: "trusted-report"`, blur or autoplay from reports | reason `trusted-report-threshold`, whose `effects` are the restrict and the autoplay block |
| `hideReason: "trusted-report-hide"` | `trusted-report-threshold` asking `visibility: "hide"` |
| `hideReason: "trusted-mute-hide"` | `trusted-mute-threshold` asking `visibility: "hide"` |
| `hideBypass: "feed-policy"` | reason `surface-policy-bypass` (the surface declined the hide) |
| `viewerMuted` | reason `viewer-mute`, asking for the blur and the autoplay block BitVid gives it |
| `viewerOverride.showAnyway` | reason `viewer-override`; the axes read what is shown |
| `original` (before "show anyway") | the `effects` each reason asked for: `toBitvidModeration` rebuilds it from them |
| `hideCounts` | the two counts, while a hide was triggered |
| `reporterPubkeys`, `trustedMuters` | `evidence.trustedReporterPubkeys`, `evidence.trustedMuterPubkeys` |

## Canonical → BitVid: what BitVid can't show

BitVid has fewer states than a decision, so `toBitvidModeration(decision)` shows
some decisions alike:

- **`deny` and `hide`** are both `hidden: true`.
- **An interaction `deny` and `require-explicit-action`** are both
  `blockAutoplay: true`.
- **The transaction axis** has no field.
- **Causes BitVid has no name for:** an operator's block, a viewer's block, an
  allowlist miss, or an unread list. BitVid's own access control drops such
  an item before decorating it. The mapping shows `hidden: true` with the
  canonical reason id as `hideReason` (for example `admin-user-deny`), and
  `fromBitvidModeration` reads that id back.
- **A viewer's mute:** BitGate notes it without an effect. BitVid blurs and
  blocks autoplay for it, and the mapping does the same.
- **Under "show anyway"** BitGate keeps asking for an explicit action, and
  BitVid clears `blockAutoplay`. The mapping shows BitVid's.

It never shows a decision less strictly than it is. The tests check every
fixture in the characterization corpus.

The tests are in `packages/bitvid-compat/test/moderation.test.js`. They cover
ten BitVid verdicts, from a clean video to "show anyway" over a hide that the
page had declined. Each one makes the round trip unchanged.

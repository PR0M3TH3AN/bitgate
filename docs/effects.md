# What each effect means for a visitor

Every decision has four axes, and each axis has its own steps
([ADR 0001](adr/0001-four-decision-dimensions.md)). They are independent: a
product can be shown, open to questions, ranked lower and not for sale, all at
once. This page says what each step means for the person looking at the page,
and who carries it out: BitGate's `<bitgate-veil>`, or the application.

`<bitgate-veil>` carries out **visibility** only. Ranking, interaction and
transaction are the application's to apply: sort the list, turn a button off,
hold a payment. `<bitgate-status>` shows all four, for operators and debugging.

Read the axis an action needs: `decision[decision.axis]` after
`evaluate({ item, action })`, or `axisForAction(action)`. A button that pays
reads `transaction`, not `visibility`.

## Ranking: where it appears in a list

| Step | For the visitor | Who does it |
| --- | --- | --- |
| `normal` | In its usual place. | — |
| `downrank` | Still shown, lower in a feed or results. `ranking.weight` says how strongly; it grows with the signals behind it. Nothing on the item itself says so. | The application, when it orders the list. |

Downranking hides nothing and blocks nothing. It is the mildest signal, used
for a few trusted reports or mutes.

## Visibility: whether and how it is shown

| Step | For the visitor | `<bitgate-veil>` |
| --- | --- | --- |
| `allow` | Shown as it is. | Shows the item. |
| `warn` | Shown, with a one-line warning. | Shows the item and, below it, the first reason in words ("Reported by enough people you follow"). |
| `restrict` | Blurred; the visitor can choose to see it where the profile allows. | Blurs the item, with the reason, and **Show anyway** when `visibility.overridable` is true. |
| `hide` | Not shown; a short notice stands in its place. | "Content hidden", the reason, and **Show anyway** when `visibility.overridable` is true. The item isn't laid out. |
| `deny` | Not shown, with no way to reveal it on this page. | "Content hidden" and the reason, with no button. |

- **Held** (reason `lists-unread`) is a `hide` while the operator's block list
  hasn't been read yet. It isn't a judgement of the item. The veil says
  "Waiting for the operator's block list", then "Couldn't reach the operator's
  block list" with **Retry**, never "Content hidden", and offers no
  **Show anyway**. The item shows once the lists are read.
- **Show anyway** is offered only where `visibility.overridable` is true: the
  profile's `allowViewerOverride` and the deployment's
  `enforcement.allowOverrides` are both on (the default). Where it's withheld,
  the veil still says why in one line, from `explain()` ("Shown blurred
  because …", "Hidden because …"); set `veil.explainWords` to word it.
- **Show anyway** reveals the item on this page for this visitor, and the veil
  fires `bitgate:revealed`. A viewer's override saved with `runtime.overrides` lowers
  the decision itself (reason `viewer-override`), and only on a profile with
  `allowViewerOverride` on. It also asks for an explicit action before
  interacting (below).
- A surface with `bypassHide` (a home page, say) shows a hide no more strictly
  than `bypassHideCeiling` (`restrict` by default): blurred rather than gone.

## Interaction: replying, reacting, reposting, playing

| Step | For the visitor | Who does it |
| --- | --- | --- |
| `allow` | Can reply, react, repost and quote as usual. | — |
| `require-explicit-action` | Can, but only by choosing to: no autoplay, and a click or a confirmation before replying or reacting. | The application: turn off autoplay, and ask before acting. |
| `deny` | Can't reply, react, repost or quote. The buttons are off or absent. | The application. |

The built-in actions `reply`, `react`, `repost` and `quote` read this axis. A
profile can map its own actions to it with `actionAxes`.

## Transaction: buying, zapping, tipping

| Step | For the visitor | Who does it |
| --- | --- | --- |
| *(absent)* | Not governed on this surface: no profile gate reaches payment here. | — |
| `allow` | Can pay as usual. | — |
| `require-review` | Can start a payment, but it waits for review before it goes through. | The application or its payment flow. |
| `deny` | Can't pay: no buy, zap or tip. | The application. |

The built-in actions `buy`, `zap` and `tip` read this axis. A missing
`transaction` means "not governed here", which is not the same as `allow`;
see the integration guide, "Which policy decides", for how a checkout profile
governs it.

## Putting them together

| What the operator wants | Decision |
| --- | --- |
| A seller's listings out of a shop entirely | `visibility: deny`, `transaction: deny` |
| Shown, but not for sale | `visibility: allow`, `transaction: deny` |
| A reported post blurred, no replies until revealed | `visibility: restrict`, `interaction: require-explicit-action` |
| Fewer of someone's posts at the top of a feed | `ranking: downrank` |
| A post that can be read but not answered | `visibility: allow`, `interaction: deny` |

The decision for each comes from the profile's effects (`administrativeDeny`,
`viewerBlock`, `allowlistMiss`, `unreadLists`) and its report and mute
thresholds. See the integration guide, "Profile options" and "Threshold gates".

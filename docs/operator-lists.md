# Keeping the portal's lists: `bitgate lists`

The operator keeps the portal's signed allow and block lists from his own
machine, with his own key. BitFeed applies them in every feed, and the NSWP
kit reads the same shape for worlds. The format is in
[governance-lists.md](governance-lists.md).

**Running it is the owner's step.** Anything that signs or publishes with the
operator's key is run by him, from his own terminal. No session reads, prints
or makes his key.

## The lists

| List | What an entry means | Where it lives |
| --- | --- | --- |
| `worlds-allowed` | a world the portal shows | the curation set `30004:<operator>:bitportal`, BitPortal's existing host list |
| `worlds-blocked` | a world blocked | `bitportal:governance:address-deny:v1` |
| `people-allowed` | a person allowed | `bitportal:governance:user-allow:v1` |
| `people-blocked` | a person blocked | `bitportal:governance:user-deny:v1` |
| `topics-allowed` | a hashtag a strict feed is limited to | `bitportal:governance:topic-allow:v1` |
| `topics-blocked` | a hashtag blocked | `bitportal:governance:topic-deny:v1` |
| `words-blocked` | a word or phrase blocked | `bitportal:governance:word-deny:v1` |
| `items-allowed` | an item allowed, where items are curated | `bitportal.items:governance:address-allow:v1` |
| `items-blocked` | an item blocked | `bitportal.items:governance:address-deny:v1` |
| `item-makers-allowed` | a maker whose items are allowed, where items are curated | `bitportal.items:governance:user-allow:v1` |
| `item-makers-blocked` | a maker whose items are blocked | `bitportal.items:governance:user-deny:v1` |
| `shops` | a world that may be a shop | `bitunlock.shops:governance:address-allow:v1`, always, whatever `--namespace` says |

**`shops`:** these worlds may be shops. Where a platform's terms say
`br:shops bitgate:<root>`, a world on this list may be paid a share for what is
sold in it. Being on it sells nothing and shows nothing by itself. Its entries
are worlds (37300) only.

**Items** (NSWP-17, kind 37303) have their own namespace, `<namespace>.items`
(`bitportal.items`), one per kind of thing.
- **Allowed lists count only where items are curated.** The operator says where
  the allowed lists are read. Where items aren't curated, everything not
  blocked is allowed.
- **A block beats an allow.** An item on both lists, or allowed but made by a
  blocked maker, is blocked.
- **`people-blocked` also blocks that person's items.** There is no fifth list
  for it; readers apply it.
- **Nothing you published yourself can be blocked,** by any list. A block on
  your own item or world, or on your own key, is ignored. To stop showing one
  of your own, stop offering or listing it.
- **If a list can't be read,** an allowed list that can't be read allows
  nothing, and a blocked list that can't be read blocks nothing, as in BitFeed.

How to give each entry:

- **A world:** its coordinate `37300:<publisher's hex key>:<name>`, or its
  `naddr`.
- **An item:** its coordinate `37303:<maker's hex key>:<name>`, or its
  `naddr`. A world given to an item list, or an item to a world list, is
  refused.
- **A world's or item's name** is 1 to 128 characters, kept exactly.
- **A person, or an item's maker:** an `npub` or 64-character hex key.
- **A hashtag:** written without `#`, e.g. `nostr`.
- **A word or phrase:** in quotes if it has a space, e.g. `"free money"`.
- Hashtags and words are lowercased. Everything is stored in the wire form.

These lists are **public**: anyone can read who is allowed and who is
blocked.

## Running it

Nothing is published to npm, so run it from your BitGate checkout. Install
once, then use either form:

```bash
cd ~/Documents/GitHub/bitgate
npm ci
node packages/cli/src/bin.js lists show --operator <your npub>
npm run bitgate -- lists show --operator <your npub>
```

### See what each list holds (read-only, no key)

```bash
node packages/cli/src/bin.js lists show --operator <your npub>
node packages/cli/src/bin.js lists show worlds-blocked --operator <your npub>
```

### Read a published policy (read-only, no key)

```bash
node packages/cli/src/bin.js policy show --operator <their npub> --namespace <name>
```

It reads the newest copy of that publisher's policy for that namespace,
checked as a reader would (their own signature, none dated far ahead, ties to
the smallest id), and prints it to read or copy. A newest copy that isn't a
valid policy is reported as unreadable. `--json` prints the whole report.

### Change one entry

First without `--yes`. This is a dry run: it shows the list before and after,
and the relays it would send to. **Nothing is signed or sent.**

```bash
node packages/cli/src/bin.js lists add worlds-blocked 37300:<publisher hex>:<world name> --key-file <path to your key file>
```

If that is the change you meant, run the same line again with `--yes`. Your
key signs it, and it is sent to each relay, with each relay's answer shown:

```bash
node packages/cli/src/bin.js lists add worlds-blocked 37300:<publisher hex>:<world name> --key-file <path to your key file> --yes
```

Removing an entry works the same way:

```bash
node packages/cli/src/bin.js lists remove worlds-blocked 37300:<publisher hex>:<world name> --key-file <path to your key file> --yes
```

For example: `lists add words-blocked "free money" …`,
`lists add people-blocked npub1… …`, `lists add topics-blocked spam …`,
`lists add items-blocked 37303:<maker hex>:<item name> …`,
`lists add item-makers-blocked npub1… …`.

### Starting a list empty, so readers know you have none blocked

A list you never published can be hard to tell from one that hasn't been read
yet: a reader gets "not found" either way. A reader that holds strangers back
until your block lists have been read, as BitPortal and BitGate's runtime do,
waits for it. BitGate's runtime calls a list known empty only when two or more
relays answered and none had it; with one relay answering, or none, it keeps
waiting. An empty list that exists reads as "read, and nobody on it" from a
single relay, so readers can go on at once.

So if you have nobody blocked, publish the block lists empty. `lists new`
starts a list with no entries. As with `add`, it is a dry run first:

```bash
node packages/cli/src/bin.js lists new people-blocked --key-file <path to your key file>
```

It shows `NEW LIST`, `before: 0 entries`, `after: 0 entries`, and the relays.
Then the same line with `--yes` signs and sends a list holding only its `d`,
`v`, `client` and `scope` tags, and no entry:

```bash
node packages/cli/src/bin.js lists new people-blocked --key-file <path to your key file> --yes
```

- It works for every list here: the item lists go under `--namespace`'s
  `.items`, and `shops` is always `bitunlock.shops`.
- It refuses, and changes nothing, wherever `add --new` refuses: no relay
  answered, a copy dated more than ten minutes ahead, a newest copy it can't
  read. It also refuses if any copy of the list exists, even an empty one,
  and names that copy.
- Before sending, it reads its own signed event back and checks that it names
  nobody.
- An **allow** list started empty (`worlds-allowed`, `people-allowed`,
  `topics-allowed`, `items-allowed`, `item-makers-allowed`) allows nothing,
  wherever a reader limits itself to that list. The dry run says so. The
  block lists are the ones to start empty.

### Trying it on a test world

Block a demo "bad" world, see it work, then undo it. Each step is one line
from your BitGate checkout (on `next` until it is merged to `main`). Replace
`<world>` with the world's coordinate `37300:<publisher hex>:<name>`, or its
`naddr`.

1. **Look first.** This is read-only and needs no key:

   ```bash
   node packages/cli/src/bin.js lists show worlds-blocked --operator <your npub>
   ```

   If it says `none yet`, the list doesn't exist; add `--new` in steps 2 and 3.

2. **Dry run.** This shows the change and the relays, and signs and sends
   nothing:

   ```bash
   node packages/cli/src/bin.js lists add worlds-blocked <world> --key-file <path to your key file>
   ```

3. **Do it.** The same line with `--yes`. It signs with your key, sends, and
   shows each relay's answer:

   ```bash
   node packages/cli/src/bin.js lists add worlds-blocked <world> --key-file <path to your key file> --yes
   ```

4. **Check.** Run step 1 again: the world is listed. Readers that use the
   list (BitFeed, and BitPortal once it applies it) now hide the world. A
   world you published yourself can't be blocked, so test with one published
   by another key.

5. **Undo.** `remove`, a dry run first, then `--yes`:

   ```bash
   node packages/cli/src/bin.js lists remove worlds-blocked <world> --key-file <path to your key file>
   node packages/cli/src/bin.js lists remove worlds-blocked <world> --key-file <path to your key file> --yes
   ```

   Removing writes a new copy of the list without that world, and readers take
   the newest copy. The old copy may stay on some relays, but it no longer
   counts.

If a step refuses, it says why and changes nothing. See "What it refuses, and
why" below.

### The key file

- It holds one line: your `nsec`, or 64 hex characters.
- Make it readable by you alone with `chmod 600 <path>`. The command refuses a
  key file that other users can read.
- The command reads it in its own process and never prints it.
- With `--operator` given as well, it refuses a key file that isn't that key.

### Flags

| Flag | Meaning |
| --- | --- |
| `--key-file <path>` | your key file; needed for `--yes` |
| `--operator <npub\|hex>` | whose lists (or, for `policy show`, whose policy). `show` needs it; `add`, `remove` and `new` can take it from the key file |
| `--yes` | sign and send. Without it, only show what would change |
| `--new` | with `add`: start a list that doesn't exist yet, with that entry. (`lists new` starts one with none, and takes no `--new`) |
| `--namespace <name>` | default `bitportal`; the item lists use `<name>.items` |
| `--relays <urls>` | a comma list. The default is `wss://nos.lol`, `wss://relay.primal.net`, `wss://relay.snort.social`, `wss://nostr.mom`, always printed |
| `--json` | print one JSON object instead of text |

Exit codes: 0 means done, a dry run, or nothing to do; 1 means refused or
failed; 2 means a usage error.

### Long lists

A list has no entry limit: readers take every entry. Relays do limit event
size, and many refuse events over 64 KiB: about 890 people, or about 750
worlds with short names.
`add` warns when the list would grow past that, and `--json` gives its
`sizeBytes`. The per-relay answers after `--yes` show which relays took it.

## What it refuses, and why

It always reads the current list from the relays before writing. It refuses,
and changes nothing, when:

- **No relay answered.** The current list is unknown, so a new copy could
  overwrite entries it never saw.
- **The newest copy can't be read by BitGate's rules.** Its entries are
  unknown, and it won't write over it blind.
- **A copy is dated more than ten minutes ahead.** Readers set that copy aside
  until its time comes, and then it would replace yours.
- **The list doesn't exist yet and `--new` wasn't given.** A missing list
  should be a decision, not an accident; a silent relay can look like a
  missing list.
- **`--new` was given but the list exists,** or `lists new` was run when a
  copy of the list exists, even an empty one.

It also:

- checks every copy's signature **before** choosing the newest, so a forged
  copy can't hide the real list;
- keeps every other tag of the current copy exactly as it was, including the
  portal list's title and description, and changes the one entry only;
- dates the new copy after the current one, even if your clock is behind;
- before sending, reads its own signed event back by BitGate's rules and
  checks it holds exactly the planned list, aborting if not.

## Trying it without your key

Against NSWP's stand-in relay, with a throwaway key:

```bash
node packages/cli/src/bin.js lists show --operator <throwaway npub> --relays ws://127.0.0.1:4313
```

`packages/cli/test/` runs every case above with throwaway keys and in-memory
relays, and touches no network.

## Later: an admin panel in the portal (design only)

The same changes, made from the portal, in VR as well as on a flat screen. It
would use the same core (`planListChange` in `@bitgate/nostr`), so the panel
and the command produce identical events.

**What the panel would show:**
- each list with its entries, resolved to names (world titles, profile names),
  with a note that the lists are public;
- add and remove controls: from the people in the room, from a door, or by key
  or address;
- a preview of the pending change;
- when the list was last written, and any warnings (unreadable, dated ahead);
- each relay's answer after sending.

It would replace the portal's current operator editor for the `bitportal`
world list, so there is one writer.

**What BitLogin would need, to let the operator's key sign from the portal:**
1. **A narrow grant.** Sign kind 30078 only where the `d` starts with
   `bitportal:governance:`, and kind 30004 only with `d` = `bitportal`. Only
   for the portal's own origin, and only when the signed-in key is one of the
   portal's operators. Never a blanket kind-30078 grant: those kinds stay
   careful or reserved for every other site.
2. **Its own confirmation screen per change.** BitLogin works out the change
   itself: it reads the current copy, checks it, and compares the entries
   with BitGate's readers. It shows "Block world X", "Allow <name>", "Remove
   #tag", never the portal's own description of the change. It refuses an
   event that changes more than the screen shows.
3. **Confirm and cancel usable in a headset,** as the buy screen is.
4. **No standing permission.** Each change is confirmed. A merge in BitLogin is
   a release to bitlogin.network, so this is the owner's word in BitLogin's
   session.

# Sign in with BitLogin, decide with BitGate

One static page and one small file. Someone signs in with
[BitLogin](https://github.com/PR0M3TH3AN/bitlogin), and BitGate decides for
them: reports from people they follow count, their own mutes apply, and a
report they file is signed by them. When they sign out, BitGate decides for
nobody again.

- [`index.html`](index.html): the page. `<bitlogin-auth>` in a fixed place,
  `<bitgate-provider>` around what it governs, and four lines of script.
- [`connect.js`](connect.js): `connectBitLogin(auth, provider)`. No imports;
  copy it next to your page.

It uses only each library's public API. BitGate's code doesn't import
BitLogin, and this example doesn't change either library.

## Running it

1. Build BitGate's widget (`npm run build:widget` here) and copy
   `packages/widget/dist/bitgate.js` to `/vendor/bitgate/` on your site.
2. Copy BitLogin's files to `/vendor/bitlogin/`: `bitlogin.js`,
   `cryptoWorker.js` and the shared chunk they import, side by side (BitLogin's
   README, "Embedding BitLogin in your own static site").
3. Copy `index.html` and `connect.js` to your site, and put your relays, your
   deployment's root key and real authors in the markup.
4. Serve it (`python3 -m http.server 8000`, then `http://localhost:8000/`).
   ES modules don't load from `file://` in Chrome or Safari.

## What connect.js does

| BitLogin | BitGate |
| --- | --- |
| `bitlogin-login` (a sign-in, or a session restored on reload) | `provider.useSigner(…)`: the viewer is that person, their follows and mute lists load, and reports are signed by them |
| a session restored before the script ran (`window.bitlogin.activeSession()`) | the same, without waiting for an event |
| `bitlogin-logout` | the viewer is nobody, and the signer refuses |

- **It signs through the element,** not `window.nostr`. The element routes to
  whichever signer backs the session (BitLogin account, NIP-07 extension or
  NIP-46 remote signer), while `window.nostr` is one slot another signer may
  hold (BitLogin's README says the same).
- **A sign-out while a sign-in is still loading wins,** so a slow relay can't
  bring back the person who just left.
- `onViewer(pubkey | null)` is called after each change, to show who BitGate is
  deciding for. Errors go to `onError` (the console by default), never thrown
  into BitLogin's event.

## Three things that bite

- **Define BitGate's elements.** `bitlogin.js` defines `<bitlogin-auth>` as it
  loads; BitGate's bundle doesn't, so the page calls `defineBitGateElements()`.
- **Never move or re-render `<bitlogin-auth>`.** Removing it, or moving it in
  the DOM, ends BitLogin's session. Give it a fixed place and toggle `hidden`.
- **CSP:** if your site sends a Content-Security-Policy, BitLogin needs
  `'wasm-unsafe-eval'` in `script-src`.

## Only who's signed in, without loading BitLogin

On a page that only shows decisions, BitLogin's ~1 KB session reader is
enough. BitGate decides for that person; nothing can be signed:

```js
import { readCachedSession } from "/vendor/bitlogin/bitlogin-session.js";

const who = await readCachedSession(); // { pubkey, npub, name? } | null
const provider = document.querySelector("bitgate-provider");
await provider.ready;
if (who) provider.runtime.setViewer(who.pubkey);
```

## Checked

- `test/connect.test.js`: against a real BitGate runtime and a stand-in with
  BitLogin's public shape.
- `npm run check:browser`, page `bitlogin.html`: a real `<bitgate-provider>`
  in Chrome, with a restored session, sign-out, and sign-in as someone else.

Neither runs BitLogin itself. Its own tests cover its element.

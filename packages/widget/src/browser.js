// The entry the browser bundle (`dist/bitgate.js`) is built from.
//
// The same exports as `index.js`, and one thing more: it defines every
// element as it loads, so a page needs nothing but the script tag and the
// markup:
//
//   <script type="module" src="/vendor/bitgate/bitgate.js"></script>
//   <bitgate-provider relays="…" root="…" policy="social">…</bitgate-provider>
//
// The npm import (`@bitgate/widget`, `index.js`) defines nothing until
// `defineBitGateElements()` is called, so importing it has no side effects.
// Calling `defineBitGateElements()` after this loaded is harmless: a name
// already defined is left as it is, and so is one the page defined first.

import { defineBitGateElements } from "./index.js";

export * from "./index.js";

defineBitGateElements();

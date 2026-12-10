#!/usr/bin/env node
/**
 * Load both `bitgate.js` files into a real browser from plain HTML, with no
 * bundler and no framework, the way a static site would.
 *
 * - `headless.html` imports the standalone engine (`packages/standalone`) and
 *   decides with it: a block from the root, the decision, and `explain()`.
 * - `widget.html` imports the drop-in elements (`packages/widget`) and drives
 *   `<bitgate-veil>`: hidden and revealed with Show anyway, blurred, Show
 *   anyway withheld with a reason line, and held while the lists are unread.
 *   It also checks the theme tokens: the defaults, `--gov-*` on an element,
 *   and `--bitgate-*` set on the page root, which wins.
 * - `script-tag.html` is the page the docs promise: one script tag and the
 *   markup, with no script of its own to define anything. The elements must
 *   be defined, and the provider must start and hand its veil the runtime.
 * - `bitlogin.html` runs `examples/bitlogin/connect.js` between a real
 *   `<bitgate-provider>` and a stand-in `<bitlogin-auth>` with BitLogin's
 *   public shape: a restored session, sign-out, and sign-in as someone else.
 *
 * Both pages load the bundles the way docs/integration-guide.md says to pin
 * a vendored copy: an import map gives each file the sha384 from its
 * `bitgate.json`, and the browser refuses a file that doesn't match. A copy
 * changed by one byte is checked to be refused. Each page also checks that
 * `VERSION` and `BUILD` are the manifest's.
 *
 * Pages are served from 127.0.0.1 by a throwaway server; nothing reaches the
 * network. Every check runs in the page and reports back; any uncaught page
 * error fails the run.
 *
 * - `dod.html` is the definition of done (docs/TODO.md): the drop-in file,
 *   given a viewer, an item and an action, returns the same decision every
 *   time, in every form of the item, and explains it.
 *
 * The files checked are the two builds in packages/*\/dist, or the folders
 * named by BITGATE_WIDGET_DIR and BITGATE_STANDALONE_DIR, each holding a
 * `bitgate.js` and its `bitgate.json` (scripts/check-release.mjs points them
 * at a release's unpacked archives).
 *
 * Needs `npm run build:widget` and `npm run build:standalone` first, and
 * Chrome or Chromium: the installed Chrome by default
 * (BITGATE_BROWSER=chromium uses Playwright's own Chromium, after
 * `npx playwright-core install chromium`).
 *
 * Usage: node scripts/check-browser.mjs
 */
import { createServer } from "node:http";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "playwright-core";

import { integrityOf } from "./bundle-meta.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const dirOf = (/** @type {string|undefined} */ given, /** @type {string} */ fallback) => (given ? resolve(given) : join(ROOT, fallback));
const BUNDLES = {
  "bitgate.js": join(dirOf(process.env.BITGATE_STANDALONE_DIR, "packages/standalone/dist"), "bitgate.js"),
  "widget.js": join(dirOf(process.env.BITGATE_WIDGET_DIR, "packages/widget/dist"), "bitgate.js"),
};
const EXAMPLE_FILES = { "connect.js": "examples/bitlogin/connect.js" };

const missing = Object.values(BUNDLES).filter((path) => !existsSync(path));
if (missing.length) {
  console.error(`Missing build output: ${missing.join(", ")}.\nRun npm run build:widget && npm run build:standalone first.`);
  process.exit(1);
}

const site = mkdtempSync(join(tmpdir(), "bitgate-browser-"));
for (const [name, path] of Object.entries(BUNDLES)) copyFileSync(path, join(site, name));
for (const [name, path] of Object.entries(EXAMPLE_FILES)) copyFileSync(join(ROOT, path), join(site, name));

// Each bundle's manifest, checked against the file before the browser sees it.
// BITGATE_VERSION when checking a release of another version (check-release.mjs).
const VERSION = process.env.BITGATE_VERSION || JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
/** @type {Record<string, { version: string, build: string, integrity: string }>} */
const PINS = {};
for (const [name, path] of Object.entries(BUNDLES)) {
  const manifestPath = join(dirname(path), "bitgate.json");
  if (!existsSync(manifestPath)) {
    console.error(`Missing ${manifestPath}. Rebuild the bundles.`);
    process.exit(1);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const integrity = manifest.files?.["bitgate.js"]?.integrity;
  const actual = integrityOf(readFileSync(path));
  if (integrity !== actual || manifest.version !== VERSION) {
    console.error(`${manifestPath} doesn't describe ${path} (integrity ${integrity} against ${actual}, version ${manifest.version} against ${VERSION}). Rebuild the bundles.`);
    process.exit(1);
  }
  PINS[name] = { version: manifest.version, build: manifest.build, integrity };
}
// One byte changed, listed under the real file's hash: the browser must refuse it.
writeFileSync(join(site, "changed.js"), readFileSync(BUNDLES["bitgate.js"], "utf8") + "\n");
const IMPORT_MAP = `<script type="importmap">${JSON.stringify({
  imports: {},
  integrity: {
    "./bitgate.js": PINS["bitgate.js"].integrity,
    "./widget.js": PINS["widget.js"].integrity,
    "./changed.js": PINS["bitgate.js"].integrity,
  },
})}</script>`;

// Shared by both pages: a check list the page fills in and the runner reads.
const HARNESS = `
  window.checks = [];
  const check = (name, ok, detail = "") => window.checks.push({ name, ok: Boolean(ok), detail: String(detail) });
  const ROOT = "a1".repeat(32);
  const BLOCKED = "d4".repeat(32);
`;

writeFileSync(
  join(site, "headless.html"),
  `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>headless</title>${IMPORT_MAP}</head>
<body>
<script type="module">
  ${HARNESS}
  import * as bitgate from "./bitgate.js";
  const { createAuthorityState, createPolicyDefinition, createSnapshot, evaluateTarget, explain, reduceAdminState } = bitgate;

  const authority = createAuthorityState({ root: ROOT, actors: { [ROOT]: ["super_admin"] } });
  const admin = reduceAdminState(
    [{ actor: ROOT, kind: "user-deny", targets: [{ type: "user", pubkey: BLOCKED }], createdAt: 1 }],
    authority,
  );
  const snapshot = createSnapshot({ authority, admin, trust: { contacts: new Set() }, reports: new Map(), trustedMutes: new Map() });
  const policy = createPolicyDefinition({
    id: "page",
    version: "1",
    profiles: { feed: { name: "feed", administrativeDeny: { visibility: "hide", interaction: "deny" }, reports: {}, mutes: {} } },
  });
  const context = { surface: "feed", policyProfile: "feed", policy, now: 2 };
  const blocked = evaluateTarget({ type: "user", pubkey: BLOCKED }, snapshot, context);
  const other = evaluateTarget({ type: "user", pubkey: "e5".repeat(32) }, snapshot, context);
  check("the standalone file exports the engine", typeof evaluateTarget === "function", Object.keys(bitgate).length + " exports");
  check("a root's block hides", blocked.visibility.effect === "hide", blocked.visibility.effect);
  check("and denies interaction", blocked.interaction.effect === "deny", blocked.interaction.effect);
  check("anyone else is shown", other.visibility.effect === "allow", other.visibility.effect);
  const why = explain(blocked, { action: "view" });
  check("explain() says why", /^Hidden because /.test(why.text), why.text);
  check("VERSION is the manifest's", bitgate.VERSION === ${JSON.stringify(PINS["bitgate.js"].version)}, bitgate.VERSION);
  check("BUILD is the manifest's", bitgate.BUILD === ${JSON.stringify(PINS["bitgate.js"].build)}, bitgate.BUILD);
  const refused = await import("./changed.js").then(() => false, () => true);
  check("a copy that doesn't match its hash is refused", refused);
  window.done = true;
</script>
</body></html>`,
);

writeFileSync(
  join(site, "widget.html"),
  `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>widget</title>${IMPORT_MAP}</head>
<body>
<bitgate-veil id="hidden" profile="feed"><p class="content">hidden content</p></bitgate-veil>
<bitgate-veil id="blurred" profile="detail"><p class="content">blurred content</p></bitgate-veil>
<bitgate-veil id="sealed" profile="sealed"><p class="content">sealed content</p></bitgate-veil>
<bitgate-veil id="held" profile="feed"><p class="content">held content</p></bitgate-veil>
<script type="module">
  ${HARNESS}
  import { BUILD, VERSION, createBitGate, createMemoryTransport, createPolicyDefinition, defineBitGateElements } from "./widget.js";

  check("VERSION is the manifest's", VERSION === ${JSON.stringify(PINS["widget.js"].version)}, VERSION);
  check("BUILD is the manifest's", BUILD === ${JSON.stringify(PINS["widget.js"].build)}, BUILD);

  defineBitGateElements();
  for (const tag of ["bitgate-provider", "bitgate-veil", "bitgate-status", "bitgate-report"]) {
    check(tag + " is defined", customElements.get(tag), tag);
  }

  const policy = createPolicyDefinition({
    id: "page",
    version: "1",
    defaultProfile: "feed",
    profiles: {
      feed: { name: "feed", administrativeDeny: { visibility: "hide", interaction: "deny" }, reports: {}, mutes: {} },
      detail: { name: "detail", administrativeDeny: { visibility: "restrict", interaction: "deny" }, reports: {}, mutes: {} },
      sealed: { name: "sealed", administrativeDeny: { visibility: "hide", interaction: "deny" }, allowViewerOverride: false, reports: {}, mutes: {} },
    },
  });
  const quiet = { info() {}, warn() {}, error() {} };

  const runtime = createBitGate({
    applicationId: "page", namespace: "page", root: ROOT, policy, holdWhileUnread: false,
    transport: createMemoryTransport(), logger: quiet, loadRetryDelays: [],
  });
  runtime.admin.setRoles({ root: ROOT, actors: { [ROOT]: ["super_admin"] } });
  runtime.admin.upsertContribution({ actor: ROOT, kind: "user-deny", targets: [{ type: "user", pubkey: BLOCKED }], createdAt: 1 });

  const target = { type: "user", pubkey: BLOCKED };
  const veil = (id) => document.getElementById(id);
  const content = (id) => veil(id).querySelector(".content");
  const shadowText = (id) => veil(id).shadowRoot.textContent.replace(/\\s+/g, " ").trim();
  const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));

  for (const id of ["hidden", "blurred", "sealed"]) {
    veil(id).runtime = runtime;
    veil(id).target = target;
  }
  await frame();

  // Hidden: the notice, Show anyway, and the content not laid out.
  check("a hide says Content hidden", shadowText("hidden").includes("Content hidden"), shadowText("hidden"));
  check("a hidden item isn't visible", !content("hidden").checkVisibility());
  const button = veil("hidden").shadowRoot.querySelector("#reveal");
  check("a hide offers Show anyway", button, button?.textContent);

  // Theme tokens, on the Show anyway button and the reason line.
  const radius = () => button ? getComputedStyle(button).borderTopLeftRadius : "";
  const sealedReason = () => veil("sealed").shadowRoot.querySelector('[part="reason"]');
  const muted = () => getComputedStyle(sealedReason()).color;
  const defaultMuted = muted();
  check("the default radius is unchanged", radius() === "8px", radius());
  veil("hidden").style.setProperty("--gov-radius", "5px");
  check("--gov-* on the element still works", radius() === "5px", radius());
  document.documentElement.style.setProperty("--bitgate-radius", "3px");
  check("--bitgate-* on the page root reaches the element, and wins", radius() === "3px", radius());
  document.documentElement.style.setProperty("--bitgate-muted", "rgb(1, 2, 3)");
  check("--bitgate-* themes the reason line too", muted() === "rgb(1, 2, 3)", muted());
  veil("hidden").style.removeProperty("--gov-radius");
  document.documentElement.style.removeProperty("--bitgate-radius");
  document.documentElement.style.removeProperty("--bitgate-muted");
  check("and removing it restores the defaults", radius() === "8px" && muted() === defaultMuted, radius() + " " + muted());
  let revealed = false;
  veil("hidden").addEventListener("bitgate:revealed", () => { revealed = true; });
  button?.click();
  await frame();
  check("Show anyway shows it", content("hidden").checkVisibility());
  check("and fires bitgate:revealed", revealed);

  // Blurred: laid out, with a blur filter.
  const blurBox = veil("blurred").shadowRoot.querySelector('[part="content"]');
  const filter = blurBox ? getComputedStyle(blurBox).filter : "";
  check("a restrict blurs", /blur\\(/.test(filter), filter);
  check("a blurred item is still laid out", content("blurred").checkVisibility());

  // Overrides off: no Show anyway, and one line says why.
  check("overrides off withholds Show anyway", !veil("sealed").shadowRoot.querySelector("#reveal"));
  const reason = veil("sealed").shadowRoot.querySelector('[part="reason"]')?.textContent ?? "";
  check("and still says why", /^Hidden because /.test(reason), reason);

  // Held: the lists are never answered, so the veil waits and hides.
  const silent = { list: () => new Promise(() => {}), subscribe: () => ({ close() {} }), publish: async () => {} };
  const held = createBitGate({
    applicationId: "page", namespace: "page", root: ROOT, policy,
    transport: silent, logger: quiet, loadRetryDelays: [],
  });
  held.loadAdministrativeState().catch(() => {});
  veil("held").runtime = held;
  veil("held").target = target;
  await frame();
  const heldLine = veil("held").shadowRoot.querySelector('[part="held"]')?.textContent?.trim() ?? "";
  check("unread lists hold the item", heldLine.startsWith("Waiting for the operator"), heldLine);
  check("a held item isn't visible", !content("held").checkVisibility());

  window.done = true;
</script>
</body></html>`,
);

// The definition of done: drop the file in, pass a viewer, an item and an
// action, and get a consistent, explainable decision.
writeFileSync(
  join(site, "dod.html"),
  `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>definition of done</title>${IMPORT_MAP}</head>
<body>
<script type="module" src="./widget.js"></script>
<script type="module">
  ${HARNESS}
  import { createBitGate, createMemoryTransport, createPolicyDefinition } from "./widget.js";

  const AUTHOR = BLOCKED;
  const OTHER = "e5".repeat(32);
  const VIEWER = "f6".repeat(32);
  const quiet = { info() {}, warn() {}, error() {} };
  const runtime = createBitGate({
    applicationId: "page", namespace: "page", root: ROOT, holdWhileUnread: false,
    transport: createMemoryTransport(), logger: quiet, loadRetryDelays: [],
    policy: createPolicyDefinition({
      id: "page", version: "1", defaultProfile: "feed",
      profiles: { feed: { name: "feed", administrativeDeny: { visibility: "hide", interaction: "deny", transaction: "deny" }, reports: {}, mutes: {} } },
    }),
  });
  runtime.admin.setRoles({ root: ROOT, actors: { [ROOT]: ["super_admin"] } });
  runtime.admin.upsertContribution({ actor: ROOT, kind: "user-deny", targets: [{ type: "user", pubkey: AUTHOR }], createdAt: 1 });

  const note = { id: "ab".repeat(32), pubkey: AUTHOR, kind: 1, created_at: 1, tags: [], content: "hi", sig: "cd".repeat(64) };
  const viewer = { pubkey: VIEWER, mutes: { pubkeys: [OTHER] } };

  const view = runtime.evaluate({ item: note, action: "view", viewer });
  check("a viewer, an item and an action give a decision", view.axis === "visibility" && view.visibility.effect === "hide", view.axis + " " + view.visibility.effect);
  const reply = runtime.evaluate({ item: note, action: "reply", viewer });
  check("the action picks the axis", reply.axis === "interaction" && reply.interaction.effect === "deny", reply.axis + " " + reply.interaction.effect);
  const buy = runtime.evaluate({ item: note, action: "buy", viewer });
  check("buying reads the transaction axis", buy.axis === "transaction" && buy.transaction.effect === "deny", buy.axis + " " + buy.transaction.effect);

  const again = runtime.evaluate({ item: note, action: "view", viewer: { ...viewer } });
  check("the same question gives the same answer", JSON.stringify(again.visibility) === JSON.stringify(view.visibility));
  const byKey = runtime.evaluate({ item: AUTHOR, action: "view", viewer });
  const byTarget = runtime.evaluate({ item: { type: "user", pubkey: AUTHOR }, action: "view", viewer });
  check("the author as a key or a target, the same answer", byKey.visibility.effect === "hide" && byTarget.visibility.effect === "hide", byKey.visibility.effect + " " + byTarget.visibility.effect);

  // A viewer's mute is a reason the page acts on (integration guide, BitViewer table).
  const muted = runtime.evaluate({ item: OTHER, action: "view", viewer });
  check("the viewer's own mutes count", muted.reasons.some((r) => r.id === "viewer-mute"), muted.reasons.map((r) => r.id).join(","));
  const nobody = runtime.evaluate({ item: OTHER, action: "view" });
  check("and only for that viewer", !nobody.reasons.some((r) => r.id === "viewer-mute"), nobody.reasons.map((r) => r.id).join(","));

  const why = runtime.explain({ item: note, action: "reply", viewer });
  check("it explains why", /because/.test(why.text) && why.causes.length > 0, why.text);
  window.done = true;
</script>
</body></html>`,
);

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".map": "application/json" };
const server = createServer((request, response) => {
  const path = normalize(decodeURIComponent(new URL(request.url ?? "/", "http://x").pathname)).replace(/^\/+/, "");
  const file = join(site, path);
  if (!file.startsWith(site) || !existsSync(file)) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
  response.end(readFileSync(file));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
const address = server.address();
const origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

// The one-script page. Its relay is this server, which refuses the socket.
writeFileSync(
  join(site, "script-tag.html"),
  `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>script tag</title>${IMPORT_MAP}</head>
<body>
<script type="module" src="./widget.js"></script>
<bitgate-provider relays="${origin.replace("http", "ws")}/relay" root="${"a1".repeat(32)}" policy="social" trust="manual">
  <bitgate-veil profile="feed" target-user="${"d4".repeat(32)}"><p>content</p></bitgate-veil>
</bitgate-provider>
<script type="module">
  // Only checks: nothing on this page defines an element.
  ${HARNESS}
  for (const tag of ["bitgate-provider", "bitgate-veil", "bitgate-status", "bitgate-report", "bitgate-admin-panel"]) {
    check(tag + " is defined by the script tag alone", customElements.get(tag), tag);
  }
  const provider = document.querySelector("bitgate-provider");
  const veil = document.querySelector("bitgate-veil");
  const ready = await Promise.race([provider.ready?.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 5000))]);
  check("the provider starts", ready && provider.runtime, provider.error?.message ?? "");
  await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  check("and its veil finds the runtime", veil.runtime === provider.runtime);
  window.done = true;
</script>
</body></html>`,
);

// Written now that the server's address is known: the provider's relay is
// this server, which refuses the socket, so nothing leaves 127.0.0.1.
writeFileSync(
  join(site, "bitlogin.html"),
  `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>bitlogin</title>${IMPORT_MAP}</head>
<body>
<bitlogin-auth></bitlogin-auth>
<bitgate-provider relays="${origin.replace("http", "ws")}/relay" root="${"a1".repeat(32)}" policy="social" trust="manual"></bitgate-provider>
<script type="module">
  ${HARNESS}
  import { defineBitGateElements } from "./widget.js";
  import { connectBitLogin } from "./connect.js";

  const ALICE = "c3".repeat(32);
  const BOB = "e5".repeat(32);
  // BitLogin's public shape, nothing more: the four signing methods and the two events.
  class StandIn extends HTMLElement {
    pubkey = ALICE;
    signed = 0;
    async getPublicKey() { return this.pubkey; }
    async signEvent(event) { this.signed += 1; return { ...event, pubkey: this.pubkey }; }
    async nip44Encrypt(peer, text) { return text; }
    async nip44Decrypt(peer, payload) { return payload; }
  }
  customElements.define("bitlogin-auth", StandIn);
  defineBitGateElements();

  const auth = document.querySelector("bitlogin-auth");
  const provider = document.querySelector("bitgate-provider");
  const seen = [];
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  // As window.bitlogin reports a session restored before the page's script ran.
  connectBitLogin(auth, provider, { onViewer: (pubkey) => seen.push(pubkey), session: { activeSession: () => ({ publicKey: ALICE }) } });
  await provider.ready;
  await settle();
  check("a restored session becomes BitGate's viewer", provider.runtime.viewerPubkey === ALICE, provider.runtime.viewerPubkey);
  const signed = await provider.runtime.signer.signEvent({ kind: 1984, tags: [], content: "" });
  check("and BitGate signs through the element", signed.pubkey === ALICE && auth.signed === 1, JSON.stringify(signed));

  auth.dispatchEvent(new CustomEvent("bitlogin-logout"));
  await settle();
  check("sign-out leaves nobody", provider.runtime.viewerPubkey === "", provider.runtime.viewerPubkey);
  const refused = await provider.runtime.signer.signEvent({ kind: 1984, tags: [], content: "" }).then(() => false, () => true);
  check("and nothing is signed for them", refused && auth.signed === 1);

  auth.pubkey = BOB;
  auth.dispatchEvent(new CustomEvent("bitlogin-login", { detail: { publicKey: BOB, method: "nip07" } }));
  await settle();
  check("signing in as someone else switches the viewer", provider.runtime.viewerPubkey === BOB, provider.runtime.viewerPubkey);
  check("onViewer saw each change", JSON.stringify(seen) === JSON.stringify([ALICE, null, BOB]), JSON.stringify(seen));
  window.done = true;
</script>
</body></html>`,
);

const browser = await chromium.launch(process.env.BITGATE_BROWSER === "chromium" ? {} : { channel: "chrome" });
let failed = 0;
try {
  for (const page of ["headless.html", "widget.html", "script-tag.html", "bitlogin.html", "dod.html"]) {
    const tab = await browser.newPage();
    /** @type {string[]} */
    const errors = [];
    tab.on("pageerror", (error) => errors.push(error.message));
    // Nothing on these pages should reach past the local server.
    await tab.route((url) => !url.href.startsWith(origin), (route) => {
      errors.push(`request left the page's origin: ${route.request().url()}`);
      return route.abort();
    });
    await tab.goto(`${origin}/${page}`);
    await tab.waitForFunction(() => /** @type {any} */ (window).done === true || null, null, { timeout: 15_000 }).catch(() => {
      errors.push("the page never finished");
    });
    const checks = /** @type {{ name: string, ok: boolean, detail: string }[]} */ (
      await tab.evaluate(() => /** @type {any} */ (window).checks ?? [])
    );
    console.log(page);
    for (const { name, ok, detail } of checks) {
      if (!ok) failed += 1;
      console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail && !ok ? ` (${detail})` : ""}`);
    }
    for (const error of errors) {
      failed += 1;
      console.log(`  FAIL ${error}`);
    }
    if (checks.length === 0) failed += 1;
    await tab.close();
  }
} finally {
  await browser.close();
  server.close();
  rmSync(site, { recursive: true, force: true });
}

if (failed) {
  console.error(`browser: ${failed} failed`);
  process.exit(1);
}
console.log(`browser: ok (${browser.version()})`);

// Connect BitLogin's sign-in to BitGate, using only each one's public API.
//
// BitLogin (`<bitlogin-auth>`, https://github.com/PR0M3TH3AN/bitlogin) fires
// `bitlogin-login` when someone signs in or a saved session comes back on a
// reload, and `bitlogin-logout` when they sign out. The element itself signs,
// for whichever method backs the session (BitLogin account, NIP-07 extension
// or NIP-46 remote signer), so this uses the element rather than
// `window.nostr`, a single slot another signer may hold.
//
// BitGate (`<bitgate-provider>`) then decides for that person: their follows
// make reports from people they trust count, their mutes apply, and reports
// they file are signed by them. On sign-out it decides for nobody again.
//
// No imports: copy this file next to your page. It works with any element and
// provider that have these methods.

/**
 * The signer shape BitGate takes (NIP-07's), from a `<bitlogin-auth>` element.
 * @param {{ getPublicKey(): Promise<string>, signEvent(event: object): Promise<object>,
 *   nip44Encrypt(peer: string, text: string): Promise<string>, nip44Decrypt(peer: string, payload: string): Promise<string> }} auth
 */
export function elementSigner(auth) {
  return {
    getPublicKey: () => auth.getPublicKey(),
    signEvent: (/** @type {object} */ event) => auth.signEvent(event),
    nip44: {
      encrypt: (/** @type {string} */ peer, /** @type {string} */ text) => auth.nip44Encrypt(peer, text),
      decrypt: (/** @type {string} */ peer, /** @type {string} */ payload) => auth.nip44Decrypt(peer, payload),
    },
  };
}

/** What BitGate holds after sign-out: a signer that refuses, so nothing is signed for the last person. */
const SIGNED_OUT = Object.freeze({
  getPublicKey: () => Promise.reject(new Error("Nobody is signed in")),
  signEvent: () => Promise.reject(new Error("Nobody is signed in")),
});

/**
 * Keep a `<bitgate-provider>` in step with a `<bitlogin-auth>`.
 *
 * - Sign-in, or a session BitLogin restored before this ran: BitGate's viewer
 *   and signer become that person (`provider.useSigner`).
 * - Sign-out: the viewer becomes nobody and the signer refuses.
 * - A sign-out while a sign-in is still loading wins.
 *
 * @param {EventTarget & Parameters<typeof elementSigner>[0]} auth the `<bitlogin-auth>` element
 * @param {{ ready: Promise<unknown>, runtime?: any, useSigner(signer: object): Promise<string> }} provider the `<bitgate-provider>` element
 * @param {{ onViewer?: (pubkey: string|null) => void, onError?: (error: unknown) => void,
 *   session?: { activeSession?: () => ({ publicKey: string } | null) } }} [options]
 *   `session` defaults to `window.bitlogin`.
 * @returns {() => void} stops listening
 */
export function connectBitLogin(auth, provider, options = {}) {
  const { onViewer = () => {}, onError = (error) => console.error("BitLogin → BitGate:", error) } = options;
  const session = "session" in options ? options.session : /** @type {any} */ (globalThis).bitlogin;
  let turn = 0;

  const signOut = async () => {
    await provider.ready;
    provider.runtime.signer = SIGNED_OUT;
    provider.runtime.setViewer("");
    onViewer(null);
  };
  const signIn = async () => {
    const mine = ++turn;
    await provider.ready;
    if (mine !== turn) return;
    const pubkey = await provider.useSigner(elementSigner(auth));
    if (mine !== turn) return signOut();
    onViewer(pubkey);
  };

  const onLogin = () => signIn().catch(onError);
  const onLogout = () => {
    turn += 1;
    signOut().catch(onError);
  };
  auth.addEventListener("bitlogin-login", onLogin);
  auth.addEventListener("bitlogin-logout", onLogout);
  // A session restored before this ran has already fired its bitlogin-login.
  if (session?.activeSession?.()) onLogin();

  return () => {
    auth.removeEventListener("bitlogin-login", onLogin);
    auth.removeEventListener("bitlogin-logout", onLogout);
  };
}

// connect.js against a real BitGate runtime and a stand-in <bitlogin-auth>
// with BitLogin's public shape: getPublicKey, signEvent, nip44Encrypt,
// nip44Decrypt, and the bitlogin-login / bitlogin-logout events. The real
// <bitgate-provider> is driven in Chrome by scripts/check-browser.mjs.

import { describe, expect, it, vi } from "vitest";

import { createPolicyDefinition } from "@bitgate/core";
import { createBitGate, createMemoryTransport } from "@bitgate/runtime";

import { connectBitLogin, elementSigner } from "../connect.js";

const ALICE = "a1".repeat(32);
const BOB = "b2".repeat(32);

class StandInAuth extends EventTarget {
  constructor(pubkey = ALICE) {
    super();
    this.pubkey = pubkey;
    /** @type {object[]} */
    this.signed = [];
  }
  async getPublicKey() {
    return this.pubkey;
  }
  async signEvent(/** @type {any} */ event) {
    this.signed.push(event);
    return { ...event, pubkey: this.pubkey, id: "1".repeat(64), sig: "2".repeat(128) };
  }
  async nip44Encrypt(/** @type {string} */ peer, /** @type {string} */ text) {
    return `enc:${peer}:${text}`;
  }
  async nip44Decrypt(/** @type {string} */ peer, /** @type {string} */ payload) {
    return `dec:${peer}:${payload}`;
  }
  login() {
    this.dispatchEvent(new CustomEvent("bitlogin-login", { detail: { publicKey: this.pubkey, method: "bitlogin" } }));
  }
  logout() {
    this.dispatchEvent(new CustomEvent("bitlogin-logout"));
  }
}

/** The provider's documented surface (ready, runtime, useSigner) over a real runtime. */
function standInProvider() {
  const runtime = createBitGate({
    applicationId: "example",
    namespace: "example",
    transport: createMemoryTransport(),
    policy: createPolicyDefinition({ id: "example", version: "1", profiles: { feed: { name: "feed", reports: {}, mutes: {} } } }),
    logger: { info() {}, warn() {}, error() {} },
    loadRetryDelays: [],
  });
  return {
    ready: Promise.resolve(),
    runtime,
    /** @type {((pubkey: string) => void) | null} */
    hold: null,
    async useSigner(/** @type {any} */ signer) {
      runtime.signer = signer;
      const pubkey = await signer.getPublicKey();
      runtime.setViewer(pubkey);
      if (this.hold) await new Promise((resolve) => (this.hold = resolve));
      return pubkey;
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("connectBitLogin", () => {
  it("on sign-in, BitGate decides for that person and signs through the element", async () => {
    const auth = new StandInAuth();
    const provider = standInProvider();
    const onViewer = vi.fn();
    connectBitLogin(auth, provider, { onViewer, session: null });
    auth.login();
    await settle();
    expect(provider.runtime.viewerPubkey).toBe(ALICE);
    expect(onViewer).toHaveBeenLastCalledWith(ALICE);
    const signed = await provider.runtime.signer.signEvent({ kind: 1984, tags: [], content: "" });
    expect(signed.pubkey).toBe(ALICE);
    expect(auth.signed).toHaveLength(1);
    expect(await provider.runtime.signer.nip44.decrypt(BOB, "x")).toBe(`dec:${BOB}:x`);
  });

  it("on sign-out, it decides for nobody and signs nothing", async () => {
    const auth = new StandInAuth();
    const provider = standInProvider();
    const onViewer = vi.fn();
    connectBitLogin(auth, provider, { onViewer, session: null });
    auth.login();
    await settle();
    auth.logout();
    await settle();
    expect(provider.runtime.viewerPubkey).toBe("");
    expect(onViewer).toHaveBeenLastCalledWith(null);
    await expect(provider.runtime.signer.signEvent({ kind: 1984, tags: [], content: "" })).rejects.toThrow("Nobody is signed in");
    expect(auth.signed).toHaveLength(0);
  });

  it("picks up a session BitLogin restored before it was connected", async () => {
    const auth = new StandInAuth(BOB);
    const provider = standInProvider();
    connectBitLogin(auth, provider, { session: { activeSession: () => ({ publicKey: BOB }) } });
    await settle();
    expect(provider.runtime.viewerPubkey).toBe(BOB);
  });

  it("starts with nobody when BitLogin has no session, or isn't on the page", async () => {
    for (const session of [{ activeSession: () => null }, undefined]) {
      const provider = standInProvider();
      connectBitLogin(new StandInAuth(), provider, { session });
      await settle();
      expect(provider.runtime.viewerPubkey).toBe("");
    }
  });

  it("a sign-out while a sign-in is still loading wins", async () => {
    const auth = new StandInAuth();
    const provider = standInProvider();
    const onViewer = vi.fn();
    provider.hold = () => {};
    connectBitLogin(auth, provider, { onViewer, session: null });
    auth.login();
    await settle();
    auth.logout();
    await settle();
    /** @type {any} */ (provider.hold)();
    await settle();
    expect(provider.runtime.viewerPubkey).toBe("");
    expect(onViewer).not.toHaveBeenCalledWith(ALICE);
    expect(onViewer).toHaveBeenLastCalledWith(null);
  });

  it("stops listening when disconnected", async () => {
    const auth = new StandInAuth();
    const provider = standInProvider();
    const disconnect = connectBitLogin(auth, provider, { session: null });
    disconnect();
    auth.login();
    await settle();
    expect(provider.runtime.viewerPubkey).toBe("");
  });

  it("a failed sign-in is reported, not thrown", async () => {
    const auth = new StandInAuth();
    auth.getPublicKey = () => Promise.reject(new Error("worker gone"));
    const provider = standInProvider();
    const onError = vi.fn();
    connectBitLogin(auth, provider, { onError, session: null });
    auth.login();
    await settle();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "worker gone" }));
  });

  it("elementSigner gives the NIP-07 shape, nip44 included", async () => {
    const signer = elementSigner(new StandInAuth());
    expect(await signer.getPublicKey()).toBe(ALICE);
    expect(await signer.nip44.encrypt(BOB, "hi")).toBe(`enc:${BOB}:hi`);
  });
});

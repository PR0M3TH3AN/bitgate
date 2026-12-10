// Held while unread: what BitGate does when the operator's lists can't be read.
//
// Not knowing is not allowing. Anything that is not the operator's own and not
// explicitly allowed waits while a list that could hide it is unread. A list
// is read when a readable copy is found (even an empty one), or when two or
// more relays answered and none had one (known empty). Everything else holds.

import { describe, expect, it, vi } from "vitest";

import { createPolicyDefinition } from "@bitgate/core";
import { encodeContribution, encodeNpub } from "@bitgate/nostr";

import { createBitGate } from "../src/runtime.js";
import { createMemoryStorage, createMemoryTransport } from "../src/interfaces.js";

const ROOT = "a1".repeat(32);
const STRANGER = "d4".repeat(32);
const BLOCKED = "b0".repeat(32);
const FRIEND = "01".repeat(32);
const NOTE = "1b".repeat(32);
const NOW = 1_750_000_000;
const GOOD_SIG = "00".repeat(64);

const POLICY = createPolicyDefinition({
  id: "app",
  version: "1.0.0",
  defaultProfile: "feed",
  profiles: {
    feed: {
      name: "feed",
      administrativeDeny: { visibility: "hide", interaction: "deny" },
      reports: { default: { restrict: 1 } },
      mutes: {},
    },
    buy: {
      name: "buy",
      administrativeDeny: { visibility: "hide", transaction: "deny" },
      reports: { spam: { transactionDeny: 1 } },
      mutes: {},
    },
    "buy-open": {
      name: "buy-open",
      administrativeDeny: { visibility: "hide", transaction: "deny" },
      reports: { spam: { transactionDeny: 1 } },
      mutes: {},
      unreadLists: { visibility: "hide", interaction: "deny" },
    },
    members: {
      name: "members",
      requireAllowlist: true,
      reports: {},
      mutes: {},
    },
  },
});

let counter = 0;
/**
 * The root's list of one kind, as a relay would hand it back.
 * @param {any} kind
 * @param {Array<any>} [targets]
 * @param {{ pubkey?: string, createdAt?: number, sig?: string }} [options]
 */
const list = (kind, targets = [], { pubkey = ROOT, createdAt = NOW, sig = GOOD_SIG } = {}) => ({
  ...encodeContribution({ actor: pubkey, kind, targets }, "app"),
  id: (counter += 1).toString(16).padStart(64, "0"),
  pubkey,
  created_at: createdAt,
  sig,
});

/**
 * @param {{ events?: any[], answers?: number, transport?: any, storage?: any, verify?: boolean, holdWhileUnread?: boolean }} [options]
 */
const makeRuntime = ({ events = [], answers = 2, transport, storage, verify = true, holdWhileUnread } = {}) => {
  const logger = { info: vi.fn(), error: vi.fn() };
  const runtime = createBitGate({
    applicationId: "app",
    namespace: "app",
    root: ROOT,
    transport: transport ?? createMemoryTransport(events, { answers }),
    storage,
    policy: POLICY,
    now: () => NOW,
    // A stand-in check: a copy signed with anything but GOOD_SIG fails it.
    verifySignature: verify ? (event) => event.sig === GOOD_SIG : undefined,
    logger,
    ...(holdWhileUnread === undefined ? {} : { holdWhileUnread }),
  });
  return { runtime, logger };
};

const note = { id: NOTE, pubkey: STRANGER, kind: 1, created_at: NOW, tags: [], content: "", sig: GOOD_SIG };
const held = (/** @type {any} */ decision) => decision.reasons.find((reason) => reason.id === "lists-unread");

describe("1. block lists not read yet: held", () => {
  it("holds a stranger before any load: not shown, no replies, no payment", () => {
    const { runtime } = makeRuntime();
    expect(runtime.listsState).toBe("waiting");

    const view = runtime.evaluate({ item: STRANGER });
    expect(view.visibility.effect).toBe("hide");
    expect(view.interaction.effect).toBe("deny");
    expect(held(view)).toMatchObject({ category: "block-list" });
    expect(runtime.evaluate({ item: STRANGER, action: "reply" }).interaction.effect).toBe("deny");
    expect(runtime.evaluate({ item: STRANGER, profile: "buy" }).transaction?.effect).toBe("deny");
  });

  it("shows the operator's own at once, and what the operator explicitly allowed", async () => {
    const { runtime } = makeRuntime({ events: [list("user-allow", [{ type: "user", pubkey: FRIEND }])], answers: 1 });
    expect(runtime.evaluate({ item: ROOT }).visibility.effect).toBe("allow");

    await runtime.loadAdministrativeState();
    expect(runtime.evaluate({ item: FRIEND }).visibility.effect).toBe("allow");
    expect(runtime.evaluate({ item: STRANGER }).visibility.effect).toBe("hide");
  });

  it("explains a hold in its own words, not as a block", () => {
    const { runtime } = makeRuntime();
    expect(runtime.explain({ item: STRANGER }).text).toBe(
      "Hidden because the operator's block list hasn't been read yet.",
    );
  });

  it("lets a known block stand on its own", async () => {
    const { runtime } = makeRuntime({ events: [list("user-deny", [{ type: "user", pubkey: BLOCKED }])], answers: 1 });
    await runtime.loadAdministrativeState();
    const decision = runtime.evaluate({ item: { ...note, pubkey: BLOCKED } });
    expect(decision.reasons.map((reason) => reason.id)).toEqual(["admin-user-deny"]);
  });
});

describe("what read means", () => {
  it("two relays answered, none has a list: shown, and said once in the console", async () => {
    const { runtime, logger } = makeRuntime({ answers: 2 });
    await runtime.loadAdministrativeState();
    expect(runtime.listsState).toBe("read");
    expect(runtime.evaluate({ item: STRANGER }).visibility.effect).toBe("allow");
    expect(runtime.evaluate({ item: note }).visibility.effect).toBe("allow");
    expect(runtime.admin.listsRead.get("user-deny")).toBe("known-empty");

    await runtime.loadAdministrativeState();
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(
      `No block list published for ${encodeNpub(ROOT)} (2 relays answered); showing everyone. Publish one with \`bitgate lists new\`.`,
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("one relay answered, no list: held, and the read gave up", async () => {
    const { runtime, logger } = makeRuntime({ answers: 1 });
    await runtime.loadAdministrativeState();
    expect(runtime.listsState).toBe("unreachable");
    expect(held(runtime.evaluate({ item: STRANGER }))).toBeTruthy();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it("no relay answered: held", async () => {
    const { runtime } = makeRuntime({ answers: 0 });
    await runtime.loadAdministrativeState();
    expect(runtime.listsState).toBe("unreachable");
    expect(held(runtime.evaluate({ item: STRANGER }))).toBeTruthy();
  });

  it("a copy found is read even when empty, with one relay answering", async () => {
    const { runtime } = makeRuntime({ events: [list("user-deny")], answers: 1 });
    await runtime.loadAdministrativeState();
    expect(runtime.evaluate({ item: STRANGER }).visibility.effect).toBe("allow");
    // A note can also be hidden by the notes block list, which one answer
    // cannot call empty.
    expect(held(runtime.evaluate({ item: note }))).toBeTruthy();
  });

  it("a copy the operator signed but that can't be parsed holds, even with two relays answering", async () => {
    const broken = list("user-deny");
    broken.tags = broken.tags.map((tag) => (tag[0] === "scope" ? ["scope", "user-allow"] : tag));
    const { runtime } = makeRuntime({ events: [broken], answers: 2 });
    await runtime.loadAdministrativeState();
    expect(held(runtime.evaluate({ item: STRANGER }))).toBeTruthy();
    expect(runtime.listsState).toBe("unreachable");
  });

  it("a copy that fails the signature check is ignored, even dated a year ahead", async () => {
    const forged = list("user-deny", [], { sig: "ff".repeat(64), createdAt: NOW + 365 * 86_400 });
    const { runtime } = makeRuntime({ events: [forged], answers: 2 });
    await runtime.loadAdministrativeState();
    expect(runtime.evaluate({ item: STRANGER }).visibility.effect).toBe("allow");
    expect(runtime.listsState).toBe("read");
  });

  it("a forged copy newer than the real list leaves the real list in force", async () => {
    const real = list("user-deny", [{ type: "user", pubkey: BLOCKED }], { createdAt: NOW - 100 });
    const forged = list("user-deny", [], { sig: "ff".repeat(64) });
    const { runtime } = makeRuntime({ events: [real, forged], answers: 1 });
    await runtime.loadAdministrativeState();
    expect(runtime.evaluate({ item: BLOCKED }).visibility.effect).toBe("hide");
    expect(runtime.evaluate({ item: STRANGER }).visibility.effect).toBe("allow");
  });

  it("a copy dated more than ten minutes ahead holds", async () => {
    const { runtime } = makeRuntime({ events: [list("user-deny", [], { createdAt: NOW + 3_600 })], answers: 2 });
    await runtime.loadAdministrativeState();
    expect(held(runtime.evaluate({ item: STRANGER }))).toBeTruthy();
  });

  it("someone else's list under the same name reads nothing for the operator", async () => {
    const { runtime } = makeRuntime({ events: [list("user-deny", [], { pubkey: FRIEND })], answers: 1 });
    await runtime.loadAdministrativeState();
    expect(held(runtime.evaluate({ item: STRANGER }))).toBeTruthy();
  });

  it("a relay failure holds what was never read", async () => {
    const transport = {
      ...createMemoryTransport(),
      list: async () => {
        throw new Error("offline");
      },
    };
    const { runtime } = makeRuntime({ transport });
    await expect(runtime.loadAdministrativeState()).rejects.toThrow("offline");
    expect(runtime.listsState).toBe("unreachable");
    expect(held(runtime.evaluate({ item: STRANGER }))).toBeTruthy();
  });

  it("keeps a known-empty copy, so the next load is instant", async () => {
    const storage = createMemoryStorage();
    const first = makeRuntime({ answers: 2, storage }).runtime;
    await first.loadAdministrativeState();

    const { runtime: next, logger } = makeRuntime({ answers: 0, storage });
    await next.hydrate();
    expect(next.evaluate({ item: STRANGER }).visibility.effect).toBe("allow");

    // With no relay answering, the saved answer still stands, and still says so.
    await next.loadAdministrativeState();
    expect(next.listsState).toBe("read");
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("(known from an earlier load); showing everyone"));
  });

  it("keeps knownEmpty as BitFeed names it, and a real copy replaces it", async () => {
    const storage = createMemoryStorage();
    const first = makeRuntime({ answers: 2, storage }).runtime;
    await first.loadAdministrativeState();
    expect(first.knownEmpty).toContain(`${ROOT}:app:governance:user-deny:v1`);

    const next = makeRuntime({ events: [list("user-deny", [{ type: "user", pubkey: STRANGER }])], answers: 0, storage }).runtime;
    await next.loadAdministrativeState();
    expect(next.knownEmpty).not.toContain(`${ROOT}:app:governance:user-deny:v1`);
    expect(next.evaluate({ item: STRANGER }).visibility.effect).toBe("hide");
    expect(held(next.evaluate({ item: STRANGER }))).toBeUndefined();
  });

  it("holds on a copy dated ahead, even over a saved known-empty answer", async () => {
    const storage = createMemoryStorage();
    await makeRuntime({ answers: 2, storage }).runtime.loadAdministrativeState();

    const next = makeRuntime({ events: [list("user-deny", [], { createdAt: NOW + 3_600 })], answers: 2, storage }).runtime;
    await next.loadAdministrativeState();
    expect(held(next.evaluate({ item: STRANGER }))).toBeTruthy();
  });

  it("reads nothing from a saved copy that never recorded what was read", async () => {
    const storage = createMemoryStorage();
    const first = makeRuntime({ answers: 2, storage }).runtime;
    await first.loadAdministrativeState();
    const key = first.storageKeyFor("admin");
    const saved = /** @type {any} */ (await storage.read(key));
    delete saved.listsRead;
    await storage.write(key, saved);

    const next = makeRuntime({ answers: 0, storage }).runtime;
    await next.hydrate();
    expect(held(next.evaluate({ item: STRANGER }))).toBeTruthy();
  });
});

describe("2. payment while the lists are unread", () => {
  it("is closed by default, and a profile may open it", () => {
    const { runtime } = makeRuntime();
    expect(runtime.evaluate({ item: STRANGER, profile: "buy" }).transaction?.effect).toBe("deny");
    const open = runtime.evaluate({ item: STRANGER, profile: "buy-open" });
    expect(open.transaction?.effect).toBe("allow");
    expect(open.visibility.effect).toBe("hide");
  });
});

describe("3. relays down, a saved copy in hand", () => {
  it("applies the saved lists, holds nothing, and says they may be out of date", async () => {
    const storage = createMemoryStorage();
    const first = makeRuntime({ events: [list("user-deny", [{ type: "user", pubkey: BLOCKED }])], answers: 2, storage }).runtime;
    await first.loadAdministrativeState();

    const transport = {
      ...createMemoryTransport(),
      list: async () => {
        throw new Error("offline");
      },
    };
    const { runtime } = makeRuntime({ transport, storage });
    await expect(runtime.loadAdministrativeState()).rejects.toThrow("offline");
    expect(runtime.evaluate({ item: STRANGER }).visibility.effect).toBe("allow");
    expect(runtime.evaluate({ item: BLOCKED }).visibility.effect).toBe("hide");
    expect(runtime.explain({ item: STRANGER }).stale).toBe(true);
    expect(runtime.listsState).toBe("read");
  });
});

describe("4. allow-only lists unread", () => {
  it("stays closed, waiting for the list rather than calling it a miss", async () => {
    const { runtime } = makeRuntime({ events: [list("user-deny")], answers: 1 });
    await runtime.loadAdministrativeState();
    const waiting = runtime.evaluate({ item: STRANGER, profile: "members" });
    expect(waiting.visibility.effect).toBe("hide");
    expect(waiting.reasons.map((reason) => reason.id)).toEqual(["lists-unread"]);
    expect(held(waiting)).toMatchObject({ category: "allow-list" });
    expect(runtime.explain(waiting).text).toBe("Hidden because the operator's allow list hasn't been read yet.");
  });

  it("is a plain miss once the allow list is read", async () => {
    const { runtime } = makeRuntime({ answers: 2 });
    await runtime.loadAdministrativeState();
    const miss = runtime.evaluate({ item: STRANGER, profile: "members" });
    expect(miss.reasons.map((reason) => reason.id)).toEqual(["allowlist-miss"]);
  });
});

describe("5. no signature check set", () => {
  it("treats the lists as unread and names the missing setting in the console", async () => {
    const { runtime, logger } = makeRuntime({ answers: 2, verify: false });
    await runtime.loadAdministrativeState();
    await runtime.loadAdministrativeState();
    expect(held(runtime.evaluate({ item: STRANGER }))).toBeTruthy();
    expect(runtime.listsState).toBe("unreachable");
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0][0]).toContain("verifySignature");
    expect(logger.info).not.toHaveBeenCalled();
  });
});

describe("6. reports and mutes not loaded", () => {
  it("wait for nothing: counts start at zero, and a report blurs later", async () => {
    const { runtime } = makeRuntime({ answers: 2 });
    await runtime.loadAdministrativeState();
    expect(runtime.evaluate({ item: STRANGER }).visibility.effect).toBe("allow");

    runtime.setViewer({ pubkey: "e5".repeat(32), follows: [FRIEND] });
    runtime.reports.ingest({ reporter: FRIEND, category: "spam", createdAt: NOW }, `user:${STRANGER}`);
    expect(runtime.evaluate({ item: STRANGER }).visibility.effect).toBe("restrict");
  });
});

describe("turning it off", () => {
  it("holds nothing with holdWhileUnread: false", () => {
    const { runtime } = makeRuntime({ holdWhileUnread: false });
    expect(runtime.evaluate({ item: STRANGER }).visibility.effect).toBe("allow");
  });

  it("holds nothing when the application hands in the whole state itself", () => {
    const { runtime } = makeRuntime();
    runtime.admin.setContributions([]);
    expect(runtime.evaluate({ item: STRANGER }).visibility.effect).toBe("allow");
  });
});

// The `bitgate lists` command, end to end, with throwaway keys in temporary
// files and in-memory relays. Nothing here touches a network or a real key.

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";
import { schnorr } from "@noble/curves/secp256k1";

import {
  OPERATOR_LISTS,
  bech32Encode,
  chooseCurrentList,
  convertBits,
  encodeNpub,
  namedListOf,
  readContributionLists,
  readCurationSet,
  readNamedList,
  resolveTermLists,
} from "@bitgate/nostr";
import { createMemoryTransport } from "@bitgate/runtime";
import { computeEventId, verifyEvent } from "@bitgate/verify";

import { main } from "../src/main.js";

const hex = (/** @type {Uint8Array} */ bytes) => Buffer.from(bytes).toString("hex");
// Throwaway keys: public test numbers, never real.
const OPERATOR_SECRET = "11".repeat(32);
const OTHER_SECRET = "22".repeat(32);
const OPERATOR = hex(schnorr.getPublicKey(OPERATOR_SECRET));
const OTHER = hex(schnorr.getPublicKey(OTHER_SECRET));
const OPERATOR_NSEC = bech32Encode("nsec", /** @type {number[]} */ (convertBits([...Buffer.from(OPERATOR_SECRET, "hex")], 8, 5, true)));
const NOW = 1_764_700_000;
const MAKER = "ab".repeat(32);
const WORLD = `37300:${MAKER}:home:garden`;
const RELAYS = ["wss://one.test", "wss://two.test"];

const dir = mkdtempSync(join(tmpdir(), "bitgate-cli-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** @param {string} name @param {string} content @param {number} [mode] */
function keyFile(name, content, mode = 0o600) {
  const path = join(dir, name);
  writeFileSync(path, `${content}\n`);
  chmodSync(path, mode);
  return path;
}
const OPERATOR_KEY = keyFile("operator.key", OPERATOR_NSEC);

/** @param {string} secret @param {{ kind: number, tags: string[][], content?: string, created_at?: number }} template */
function sign(secret, { kind, tags, content = "", created_at = NOW - 1000 }) {
  const event = { pubkey: hex(schnorr.getPublicKey(secret)), created_at, kind, tags, content };
  const id = computeEventId(event);
  return { id, ...event, sig: hex(schnorr.sign(id, secret, new Uint8Array(32))) };
}

/** A transport that never answers: it sends no EOSE and accepts nothing. */
function silentTransport() {
  return {
    subscribe: () => ({ close() {} }),
    publish: async () => ({ ok: false, accepted: [], failed: [{ relay: "silent", error: "timeout" }] }),
    close() {},
  };
}

/** A transport that answers queries but refuses every publish. */
function refusingTransport(/** @type {object[]} */ events) {
  const memory = createMemoryTransport(/** @type {any} */ (events));
  return { ...memory, publish: async () => ({ ok: false, accepted: [], failed: [{ relay: "x", error: "blocked: rate limit" }] }) };
}

/**
 * Run the command against relays holding `events`.
 * @param {string[]} argv
 * @param {{ events?: object[], silent?: string[], refusing?: string[] }} [setup]
 */
async function run(argv, { events = [], silent = [], refusing = [] } = {}) {
  /** @type {Map<string, any>} */
  const relays = new Map();
  for (const url of RELAYS) {
    relays.set(
      url,
      silent.includes(url) ? silentTransport() : refusing.includes(url) ? refusingTransport(events) : createMemoryTransport(/** @type {any} */ (events)),
    );
  }
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const code = await main([...argv, "--relays", RELAYS.join(",")], {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    connect: (url) => relays.get(url),
    now: () => NOW,
    timeoutMs: 50,
  });
  const published = [...relays.values()].flatMap((transport) => transport.published ?? []);
  const text = [...out, ...err].join("\n");
  // The secret never appears, in any form, in anything the command says.
  expect(text).not.toContain(OPERATOR_SECRET);
  expect(text).not.toContain(OPERATOR_NSEC);
  return { code, out: out.join("\n"), err: err.join("\n"), published };
}

const blockedWorlds = (/** @type {string[]} */ worlds, /** @type {number} */ createdAt = NOW - 1000) =>
  sign(OPERATOR_SECRET, {
    kind: 30078,
    created_at: createdAt,
    tags: [["d", "bitportal:governance:address-deny:v1"], ["v", "1"], ["client", "bitgate"], ["scope", "address-deny"], ...worlds.map((w) => ["a", w])],
  });

describe("add and remove", () => {
  it("shows the change as a dry run without --yes, and signs and sends nothing", async () => {
    const r = await run(["lists", "add", "worlds-blocked", WORLD, "--operator", encodeNpub(OPERATOR)], { events: [blockedWorlds([])] });
    expect(r.code).toBe(0);
    expect(r.out).toContain(`+ ${WORLD}`);
    expect(r.out).toContain("Dry run: nothing was signed or sent");
    expect(r.published).toHaveLength(0);
  });

  it("warns when the list grows past what many relays accept, and still plans it", async () => {
    const worlds = Array.from({ length: 900 }, (_, i) => `37300:${MAKER}:world-${i}`);
    const big = await run(["lists", "add", "worlds-blocked", WORLD, "--operator", encodeNpub(OPERATOR)], { events: [blockedWorlds(worlds)] });
    expect(big.code).toBe(0);
    expect(big.out).toMatch(/warning: the list is now about \d+ KiB; many relays refuse events over 64 KiB/);
    expect(big.out).toContain("after:  901 entries");
    const json = JSON.parse((await run(["lists", "add", "worlds-blocked", WORLD, "--operator", encodeNpub(OPERATOR), "--json"], { events: [blockedWorlds(worlds)] })).out);
    expect(json.sizeBytes).toBeGreaterThan(64 * 1024);

    const small = await run(["lists", "add", "worlds-blocked", WORLD, "--operator", encodeNpub(OPERATOR)], { events: [blockedWorlds([])] });
    expect(small.out).not.toContain("warning: the list is now");
  });

  it("signs with the key file and sends to every relay with --yes", async () => {
    const current = blockedWorlds([]);
    const r = await run(["lists", "add", "worlds-blocked", WORLD, "--key-file", OPERATOR_KEY, "--yes"], { events: [current] });
    expect(r.code).toBe(0);
    expect(r.published).toHaveLength(2);
    const sent = /** @type {any} */ (r.published[0]);
    expect(verifyEvent(sent)).toBe(true);
    expect(sent.pubkey).toBe(OPERATOR);
    expect(sent.created_at).toBe(NOW);
    const read = chooseCurrentList("worlds-blocked", [current, sent], { namespace: "bitportal", operator: OPERATOR, verify: verifyEvent, now: NOW });
    expect(read.current?.id).toBe(sent.id);
    expect(read.entries).toEqual([WORLD]);
    expect(r.out).toContain("2 of 2 relay(s) accepted it.");
  });

  it("removes an entry, and dates the new copy after the current one even if the clock is behind", async () => {
    const current = blockedWorlds([WORLD, `37300:${MAKER}:other`], NOW + 100);
    const r = await run(["lists", "remove", "worlds-blocked", WORLD, "--key-file", OPERATOR_KEY, "--yes"], { events: [current] });
    expect(r.code).toBe(0);
    const sent = /** @type {any} */ (r.published[0]);
    expect(sent.created_at).toBe(NOW + 101);
    expect(sent.tags.filter((/** @type {string[]} */ t) => t[0] === "a").map((/** @type {string[]} */ t) => t[1])).toEqual([`37300:${MAKER}:other`]);
  });

  it("keeps every other tag of the portal's world list: title, description, non-world entries", async () => {
    const current = sign(OPERATOR_SECRET, {
      kind: 30004,
      tags: [["d", "bitportal"], ["title", "Shown here"], ["description", "Curated"], ["a", `30023:${MAKER}:an-article`], ["alt", "A list of spatial worlds: Shown here"]],
    });
    const r = await run(["lists", "add", "worlds-allowed", WORLD, "--key-file", OPERATOR_KEY, "--yes"], { events: [current] });
    expect(r.code).toBe(0);
    const sent = /** @type {any} */ (r.published[0]);
    expect(sent.kind).toBe(30004);
    expect(sent.tags).toEqual([...current.tags, ["a", WORLD]]);
  });

  it("accepts a world as an naddr and a person as an npub, and stores the wire form", async () => {
    const identifier = [...new TextEncoder().encode("home:garden")];
    const tlv = [0, identifier.length, ...identifier, 2, 32, ...Buffer.from(MAKER, "hex"), 3, 4, 0, 0, 0x91, 0xb4];
    const naddr = bech32Encode("naddr", /** @type {number[]} */ (convertBits(tlv, 8, 5, true)));
    const worlds = await run(["lists", "add", "worlds-blocked", naddr, "--operator", OPERATOR], { events: [blockedWorlds([])] });
    expect(worlds.out).toContain(`+ ${WORLD}`);

    const people = sign(OPERATOR_SECRET, {
      kind: 30078,
      tags: [["d", "bitportal:governance:user-deny:v1"], ["v", "1"], ["scope", "user-deny"]],
    });
    const r = await run(["lists", "add", "people-blocked", encodeNpub(OTHER), "--key-file", OPERATOR_KEY, "--yes"], { events: [people] });
    expect(r.code).toBe(0);
    expect(/** @type {any} */ (r.published[0]).tags).toContainEqual(["p", OTHER]);
  });

  it("lowercases hashtags and words, as the term rules say", async () => {
    const r = await run(["lists", "add", "words-blocked", "Free Money", "--operator", OPERATOR, "--new"], { events: [] });
    expect(r.code).toBe(0);
    expect(r.out).toContain("+ free money");
    expect(r.out).toContain("NEW LIST");
  });

  it("says there is nothing to do, and sends nothing, when the entry is already there", async () => {
    const r = await run(["lists", "add", "worlds-blocked", WORLD, "--key-file", OPERATOR_KEY, "--yes"], { events: [blockedWorlds([WORLD])] });
    expect(r.code).toBe(0);
    expect(r.out).toContain("Nothing to do");
    expect(r.published).toHaveLength(0);
  });

  it("changes the genuine list when a forged newer copy claims the operator's key", async () => {
    const genuine = blockedWorlds([`37300:${MAKER}:kept`]);
    // Newer, under the operator's key, with its own id but a signature borrowed from another event.
    const forged = { ...blockedWorlds([], NOW - 10), sig: genuine.sig };
    expect(verifyEvent(forged)).toBe(false);
    const r = await run(["lists", "add", "worlds-blocked", WORLD, "--key-file", OPERATOR_KEY, "--yes"], { events: [genuine, forged] });
    expect(r.code).toBe(0);
    const sent = /** @type {any} */ (r.published[0]);
    expect(sent.tags.filter((/** @type {string[]} */ t) => t[0] === "a").map((/** @type {string[]} */ t) => t[1])).toEqual([`37300:${MAKER}:kept`, WORLD]);
  });

  it("reports each relay's answer, and fails when none accepts", async () => {
    const r = await run(["lists", "add", "worlds-blocked", WORLD, "--key-file", OPERATOR_KEY, "--yes"], {
      events: [blockedWorlds([])],
      refusing: RELAYS,
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain("blocked: rate limit");
    expect(r.out).toContain("0 of 2 relay(s) accepted it.");
  });
});

describe("refusals", () => {
  it("refuses when no relay answered, rather than write over a list it could not read", async () => {
    const r = await run(["lists", "add", "worlds-blocked", WORLD, "--key-file", OPERATOR_KEY, "--yes"], { silent: RELAYS });
    expect(r.code).toBe(1);
    expect(r.err).toContain("no relay answered");
    expect(r.published).toHaveLength(0);
  });

  it("refuses when the newest copy can't be read by BitGate's rules", async () => {
    const unreadable = sign(OPERATOR_SECRET, {
      kind: 30078,
      tags: [["d", "bitportal:governance:address-deny:v1"], ["scope", "address-allow"], ["a", WORLD]],
    });
    const r = await run(["lists", "add", "worlds-blocked", `37300:${MAKER}:x`, "--key-file", OPERATOR_KEY, "--yes"], { events: [unreadable] });
    expect(r.code).toBe(1);
    expect(r.err).toContain("can't be read by BitGate's rules");
    expect(r.published).toHaveLength(0);
  });

  it("refuses while a copy dated in the future exists", async () => {
    const r = await run(["lists", "add", "worlds-blocked", WORLD, "--key-file", OPERATOR_KEY, "--yes"], {
      events: [blockedWorlds([]), blockedWorlds([], NOW + 3600)],
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("dated more than ten minutes ahead");
    expect(r.published).toHaveLength(0);
  });

  it("refuses to start a list without --new, and refuses --new when it exists", async () => {
    const missing = await run(["lists", "add", "worlds-blocked", WORLD, "--key-file", OPERATOR_KEY, "--yes"], { events: [] });
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("--new");
    const exists = await run(["lists", "add", "worlds-blocked", WORLD, "--key-file", OPERATOR_KEY, "--yes", "--new"], { events: [blockedWorlds([])] });
    expect(exists.code).toBe(1);
    expect(exists.err).toContain("already exists");
  });

  it("starts a list with --new when none exists", async () => {
    const r = await run(["lists", "add", "worlds-blocked", WORLD, "--key-file", OPERATOR_KEY, "--yes", "--new"], { events: [] });
    expect(r.code).toBe(0);
    expect(/** @type {any} */ (r.published[0]).tags).toEqual([
      ["d", "bitportal:governance:address-deny:v1"],
      ["v", "1"],
      ["client", "bitgate"],
      ["scope", "address-deny"],
      ["a", WORLD],
    ]);
  });

  it("refuses a key file other users can read, and never says what is in it", async () => {
    const loose = keyFile("loose.key", OPERATOR_NSEC, 0o644);
    const r = await run(["lists", "add", "worlds-blocked", WORLD, "--key-file", loose, "--yes"], { events: [blockedWorlds([])] });
    expect(r.code).toBe(1);
    expect(r.err).toContain("chmod 600");
  });

  it("refuses a key file that is not the --operator key", async () => {
    const other = keyFile("other.key", OTHER_SECRET);
    const r = await run(["lists", "add", "worlds-blocked", WORLD, "--key-file", other, "--operator", OPERATOR, "--yes"], { events: [blockedWorlds([])] });
    expect(r.code).toBe(1);
    expect(r.err).toContain("not the --operator key");
  });

  it("refuses a key file that holds no key, without quoting it", async () => {
    const junk = keyFile("junk.key", "not a key at all");
    const r = await run(["lists", "add", "worlds-blocked", WORLD, "--key-file", junk, "--yes"], { events: [blockedWorlds([])] });
    expect(r.code).toBe(1);
    expect(r.err).not.toContain("not a key at all");
  });

  it("needs --key-file for --yes, and rejects entries that aren't entries", async () => {
    expect((await run(["lists", "add", "worlds-blocked", WORLD, "--operator", OPERATOR, "--yes"])).code).toBe(2);
    expect((await run(["lists", "add", "worlds-blocked", `30023:${MAKER}:x`, "--operator", OPERATOR])).code).toBe(2);
    expect((await run(["lists", "add", "topics-blocked", "#nostr", "--operator", OPERATOR])).code).toBe(2);
    expect((await run(["lists", "add", "everything", "x", "--operator", OPERATOR])).code).toBe(2);
  });
});

describe("item lists", () => {
  const ITEM = `37303:${MAKER}:brass-lantern`;

  it("start items-blocked under bitportal.items, from an item's naddr", async () => {
    const name = [...new TextEncoder().encode("brass-lantern")];
    const tlv = [0, name.length, ...name, 2, 32, ...Buffer.from(MAKER, "hex"), 3, 4, 0, 0, 0x91, 0xb7];
    const naddr = bech32Encode("naddr", /** @type {number[]} */ (convertBits(tlv, 8, 5, true)));
    const r = await run(["lists", "add", "items-blocked", naddr, "--key-file", OPERATOR_KEY, "--yes", "--new"], { events: [] });
    expect(r.code).toBe(0);
    expect(/** @type {any} */ (r.published[0]).tags).toEqual([
      ["d", "bitportal.items:governance:address-deny:v1"],
      ["v", "1"],
      ["client", "bitgate"],
      ["scope", "address-deny"],
      ["a", ITEM],
    ]);
  });

  it("refuse a world in an item list, and an item in a world list", async () => {
    expect((await run(["lists", "add", "items-allowed", WORLD, "--operator", OPERATOR])).code).toBe(2);
    expect((await run(["lists", "add", "worlds-blocked", ITEM, "--operator", OPERATOR])).code).toBe(2);
  });

  it("block an item's maker by npub", async () => {
    const r = await run(["lists", "add", "item-makers-blocked", encodeNpub(MAKER), "--operator", OPERATOR, "--new"], { events: [] });
    expect(r.code).toBe(0);
    expect(r.out).toContain("bitportal.items:governance:user-deny:v1");
  });
});

describe("shops", () => {
  it("starts bitunlock.shops with a world, and refuses an item", async () => {
    const r = await run(["lists", "add", "shops", WORLD, "--key-file", OPERATOR_KEY, "--yes", "--new"], { events: [] });
    expect(r.code).toBe(0);
    expect(/** @type {any} */ (r.published[0]).tags).toEqual([
      ["d", "bitunlock.shops:governance:address-allow:v1"],
      ["v", "1"],
      ["client", "bitgate"],
      ["scope", "address-allow"],
      ["a", WORLD],
    ]);
    expect((await run(["lists", "add", "shops", `37303:${MAKER}:hat`, "--operator", OPERATOR])).code).toBe(2);
  });
});

describe("show", () => {
  it("lists what each list holds, with warnings, reading only", async () => {
    const r = await run(["lists", "show", "--operator", OPERATOR], {
      events: [blockedWorlds([WORLD]), blockedWorlds([], NOW + 3600)],
      silent: ["wss://two.test"],
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain("worlds-blocked");
    expect(r.out).toContain(`- ${WORLD}`);
    expect(r.out).toContain("dated more than ten minutes ahead");
    expect(r.out).toContain("silent: wss://two.test");
    expect(r.out).toContain("people-blocked");
    expect(r.published).toHaveLength(0);
  });

  it("refuses a key file: show is read-only", async () => {
    expect((await run(["lists", "show", "--key-file", OPERATOR_KEY])).code).toBe(2);
  });

  it("prints JSON with --json", async () => {
    const r = await run(["lists", "show", "worlds-blocked", "--operator", OPERATOR, "--json"], { events: [blockedWorlds([WORLD])] });
    const report = JSON.parse(r.out);
    expect(report.lists["worlds-blocked"].entries).toEqual([WORLD]);
  });
});

describe("new: starting a list empty", () => {
  const PEOPLE_BLOCKED_TAGS = [
    ["d", "bitportal:governance:user-deny:v1"],
    ["v", "1"],
    ["client", "bitgate"],
    ["scope", "user-deny"],
  ];

  it("shows the empty list as a dry run, and signs and sends nothing", async () => {
    for (const who of [["--operator", encodeNpub(OPERATOR)], ["--key-file", OPERATOR_KEY]]) {
      const r = await run(["lists", "new", "people-blocked", ...who], { events: [] });
      expect(r.code).toBe(0);
      expect(r.out).toContain("NEW LIST");
      expect(r.out).toContain("before: 0 entries");
      expect(r.out).toContain("after:  0 entries");
      expect(r.out).toContain("Dry run: nothing was signed or sent");
      for (const url of RELAYS) expect(r.out).toContain(url);
      expect(r.published).toHaveLength(0);
    }
  });

  it("with --yes publishes exactly the empty list: d, v, client and scope, no entry", async () => {
    const r = await run(["lists", "new", "people-blocked", "--key-file", OPERATOR_KEY, "--yes"], { events: [] });
    expect(r.code).toBe(0);
    expect(r.published).toHaveLength(2);
    const sent = /** @type {any} */ (r.published[0]);
    expect(r.published[1]).toEqual(sent);
    expect(verifyEvent(sent)).toBe(true);
    expect(sent).toMatchObject({ kind: 30078, pubkey: OPERATOR, created_at: NOW, content: "", tags: PEOPLE_BLOCKED_TAGS });
    expect(Object.keys(sent).sort()).toEqual(["content", "created_at", "id", "kind", "pubkey", "sig", "tags"]);
    expect(r.out).toContain("2 of 2 relay(s) accepted it.");
  });

  it("prints JSON with --json, the unsigned event in a dry run", async () => {
    const r = await run(["lists", "new", "people-blocked", "--operator", OPERATOR, "--json"], { events: [] });
    expect(r.code).toBe(0);
    const report = JSON.parse(r.out);
    expect(report).toMatchObject({ list: "people-blocked", op: "new", status: "dry-run", before: [], after: [] });
    expect(report.unsigned.tags).toEqual(PEOPLE_BLOCKED_TAGS);
  });

  it("starts every operator list empty, the item lists under --namespace too, and each reads as a list that exists and names nobody", async () => {
    for (const namespace of ["bitportal", "myportal"]) {
      for (const word of Object.keys(OPERATOR_LISTS)) {
        const r = await run(["lists", "new", word, "--key-file", OPERATOR_KEY, "--yes", "--namespace", namespace], { events: [] });
        expect(r.code, `${namespace} ${word}: ${r.err}`).toBe(0);
        const sent = /** @type {any} */ (r.published[0]);
        const d = sent.tags.find((/** @type {string[]} */ tag) => tag[0] === "d")[1];
        if (word.startsWith("item")) expect(d.startsWith(`${namespace}.items:`)).toBe(true);
        if (word === "shops") expect(d).toBe("bitunlock.shops:governance:address-allow:v1");

        // BitGate's list-change reader: found, readable, empty.
        const chosen = chooseCurrentList(word, [sent], { namespace, operator: OPERATOR, verify: verifyEvent, now: NOW });
        expect(chosen.current?.id).toBe(sent.id);
        expect(chosen.readable).toBe(true);
        expect(chosen.entries).toEqual([]);

        // And the reader each list is read with downstream.
        if (word === "worlds-allowed") {
          const read = /** @type {any} */ (readCurationSet(sent, { verify: verifyEvent }));
          expect(read.ok).toBe(true);
          expect(read.list.coordinates).toEqual([]);
        } else if (word.startsWith("topics") || word.startsWith("words")) {
          const { lists } = resolveTermLists([sent], { namespace, verify: verifyEvent });
          expect(lists).toHaveLength(1);
          expect(lists[0].terms).toEqual([]);
        } else {
          const { contributions } = readContributionLists([sent], { verify: verifyEvent });
          expect(contributions).toHaveLength(1);
          expect(contributions[0].targets).toEqual([]);
          if (namedListOf(sent)) {
            const named = /** @type {any} */ (readNamedList(sent, { verify: verifyEvent }));
            expect(named.ok).toBe(true);
            expect(named.contribution.targets).toEqual([]);
            expect(named.skipped).toBe(0);
          }
        }
      }
    }
  });

  it("warns that an empty allow list allows nothing where a reader limits itself to it", async () => {
    const r = await run(["lists", "new", "worlds-allowed", "--operator", OPERATOR], { events: [] });
    expect(r.out).toContain("an empty one allows nothing");
    expect((await run(["lists", "new", "people-blocked", "--operator", OPERATOR], { events: [] })).out).not.toContain("allows nothing");
  });

  it("refuses, and sends nothing, where add --new refuses", async () => {
    const silent = await run(["lists", "new", "worlds-blocked", "--key-file", OPERATOR_KEY, "--yes"], { silent: RELAYS });
    expect(silent.code).toBe(1);
    expect(silent.err).toContain("no relay answered");

    for (const existing of [blockedWorlds([WORLD]), blockedWorlds([])]) {
      const exists = await run(["lists", "new", "worlds-blocked", "--key-file", OPERATOR_KEY, "--yes"], { events: [existing] });
      expect(exists.code).toBe(1);
      expect(exists.err).toContain("already exists");
      expect(exists.err).toContain(existing.id);
      expect(exists.published).toHaveLength(0);
    }

    const ahead = await run(["lists", "new", "worlds-blocked", "--key-file", OPERATOR_KEY, "--yes"], { events: [blockedWorlds([], NOW + 3600)] });
    expect(ahead.code).toBe(1);
    expect(ahead.err).toContain("dated more than ten minutes ahead");

    const unreadable = sign(OPERATOR_SECRET, {
      kind: 30078,
      tags: [["d", "bitportal:governance:address-deny:v1"], ["scope", "address-allow"], ["a", WORLD]],
    });
    const blind = await run(["lists", "new", "worlds-blocked", "--key-file", OPERATOR_KEY, "--yes"], { events: [unreadable] });
    expect(blind.code).toBe(1);
    expect(blind.err).toContain("can't be read by BitGate's rules");

    for (const r of [silent, ahead, blind]) expect(r.published).toHaveLength(0);
  });

  it("does not count a forged copy claiming the operator's key as a list that exists", async () => {
    const forged = { ...blockedWorlds([WORLD]), sig: "00".repeat(64) };
    const r = await run(["lists", "new", "worlds-blocked", "--key-file", OPERATOR_KEY, "--yes"], { events: [forged] });
    expect(r.code).toBe(0);
    expect(/** @type {any} */ (r.published[0]).tags.some((/** @type {string[]} */ tag) => tag[0] === "a")).toBe(false);
  });

  it("takes one list and no entry, no --new, and --yes only with --key-file", async () => {
    expect((await run(["lists", "new", "people-blocked", OPERATOR, "--operator", OPERATOR])).code).toBe(2);
    expect((await run(["lists", "new", "--operator", OPERATOR])).code).toBe(2);
    expect((await run(["lists", "new", "people-blocked", "--operator", OPERATOR, "--new"])).code).toBe(2);
    expect((await run(["lists", "new", "everything", "--operator", OPERATOR])).code).toBe(2);
    expect((await run(["lists", "new", "people-blocked", "--operator", OPERATOR, "--yes"])).code).toBe(2);
  });
});

// bitgate lists show | add | remove | new
// bitgate policy show
//
// The operator keeps the portal's signed allow and block lists from his own
// machine. `show` is read-only and needs no key. `add` and `remove` change
// one entry: they read the newest copy from the relays, check it by
// BitGate's own rules, refuse rather than overwrite a copy they can't read,
// apply the one change, and show it. `new` starts a list with no entries,
// only where no copy of it exists. Nothing is signed or sent without --yes,
// and the key is read only from --key-file, in this process.
//
// `policy show` is read-only too: it reads the policy one named publisher
// has published (bitgate/1), checked as a reader would, so a builder can see
// it and copy it. A policy is found by naming who published it; there is no
// directory to search (docs/governance-lists.md, "Finding a policy").
//
// Exit codes: 0 done (or a dry run, or nothing to do); 1 refused or failed;
// 2 a usage error.

import { normalizePolicyDefinition } from "@bitgate/core";
import {
  LIST_MAX_FUTURE_SECONDS,
  OPERATOR_LISTS,
  canonicalIdentifier,
  checkPlannedList,
  chooseCurrentList,
  encodeNpub,
  normalizeListEntry,
  normalizePubkeyInput,
  decodePolicy,
  operatorListAddress,
  planListChange,
  planNewList,
} from "@bitgate/nostr";
import { verifyEvent } from "@bitgate/verify";

import { openKeyFile } from "./keys.js";
import { connectRelay, fetchFromRelays, parseRelays, publishToRelays } from "./relays.js";

/**
 * @typedef {Object} Io
 * @property {(line: string) => void} out
 * @property {(line: string) => void} err
 * @property {import('./relays.js').Connect} [connect]
 * @property {() => number} [now] - Unix seconds
 * @property {string} [platform]
 * @property {number} [timeoutMs]
 */

const USAGE = `Usage:
  bitgate lists show   [<list>] --operator <npub|hex> [--namespace bitportal] [--relays <urls>] [--json]
  bitgate lists add    <list> <entry> (--operator <npub|hex> | --key-file <path>) [--yes] [--new] [--namespace …] [--relays …] [--json]
  bitgate lists remove <list> <entry> (--operator <npub|hex> | --key-file <path>) [--yes] [--namespace …] [--relays …] [--json]
  bitgate lists new    <list> (--operator <npub|hex> | --key-file <path>) [--yes] [--namespace …] [--relays …] [--json]
  bitgate policy show  --operator <npub|hex> [--namespace bitportal] [--relays <urls>] [--json]

Lists: ${Object.keys(OPERATOR_LISTS).join(", ")}
Entries: a world as 37300:<hex>:<name> or an naddr; an item as 37303:<maker hex>:<name> or an naddr;
a person (or an item's maker) as an npub or hex; a hashtag without #; a word or phrase.
The item lists live under <namespace>.items (bitportal.items). people-blocked also blocks that person's items.
shops (worlds that may be paid a share for what is sold in them) is always bitunlock.shops, the list BitUnlock reads.

new starts a list with no entries, where none exists: a list never published reads as "not found",
which a reader can't tell from "not read yet"; an empty one reads as "nothing on it".
Without --yes, add, remove and new only show what would change: nothing is signed or sent.
--key-file is read only by this process and never printed; it must not be readable by other users (chmod 600).
policy show prints the policy that publisher has published for <namespace>, to read or copy.`;

/**
 * Many relays refuse events larger than this (strfry's default, for one).
 * Readers take a list of any length; this only warns the writer.
 */
const RELAY_EVENT_BYTES = 64 * 1024;

const BOOLEAN_FLAGS = new Set(["yes", "new", "json", "help"]);
const VALUE_FLAGS = new Set(["key-file", "operator", "namespace", "relays"]);

class UsageError extends Error {}
class Refusal extends Error {}

/**
 * @param {string[]} argv
 * @returns {{ positional: string[], flags: Record<string, string|boolean> }}
 */
function parseArgs(argv) {
  /** @type {string[]} */
  const positional = [];
  /** @type {Record<string, string|boolean>} */
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split(/=(.*)/s, 2);
    if (BOOLEAN_FLAGS.has(name)) {
      if (inline !== undefined) throw new UsageError(`--${name} takes no value`);
      flags[name] = true;
    } else if (VALUE_FLAGS.has(name)) {
      const value = inline ?? argv[++index];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`--${name} needs a value`);
      flags[name] = value;
    } else {
      throw new UsageError(`Unknown flag --${name}`);
    }
  }
  return { positional, flags };
}

/** @param {string} value */
const person = (value) => `${encodeNpub(value)} (${value.slice(0, 8)}…)`;

/**
 * How an entry is shown to a person.
 * @param {string} word
 * @param {string} value
 */
function shown(word, value) {
  return OPERATOR_LISTS[word].tag === "p" ? person(value) : value;
}

/** @param {number} seconds */
const when = (seconds) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");

/**
 * Run one command. Never throws: errors become a message and an exit code.
 * @param {string[]} argv
 * @param {Io} io
 * @returns {Promise<number>}
 */
export async function main(argv, io) {
  try {
    const { positional, flags } = parseArgs(argv);
    if (flags.help || positional.length === 0) {
      io.out(USAGE);
      return positional.length === 0 && !flags.help ? 2 : 0;
    }
    const [group, action, ...rest] = positional;
    if (group !== "lists" && group !== "policy") {
      throw new UsageError(`Unknown command ${JSON.stringify(group)}`);
    }
    const context = {
      io,
      flags,
      namespace: typeof flags.namespace === "string" ? flags.namespace : "bitportal",
      relays: parseRelays(typeof flags.relays === "string" ? flags.relays : undefined),
      connect: io.connect ?? connectRelay,
      now: io.now ?? (() => Math.floor(Date.now() / 1000)),
      timeoutMs: io.timeoutMs ?? 8000,
    };
    if (group === "policy") {
      if (action !== "show") throw new UsageError(`Unknown action ${JSON.stringify(action ?? "")}: policy has show`);
      if (rest.length) throw new UsageError("policy show takes no list or entry");
      return await showPolicy(context);
    }
    if (action === "show") {
      if (rest.length > 1) throw new UsageError("show takes at most one list");
      return await show(context, rest[0]);
    }
    if (action === "add" || action === "remove") {
      if (rest.length !== 2) throw new UsageError(`${action} takes a list and one entry`);
      return await change(context, action, rest[0], rest[1]);
    }
    if (action === "new") {
      if (rest.length !== 1) throw new UsageError("new takes one list, and no entry: it starts the list empty");
      return await start(context, rest[0]);
    }
    throw new UsageError(`Unknown action ${JSON.stringify(action ?? "")}: show, add, remove or new`);
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    io.err(`Refused: ${/** @type {Error} */ (error).message}`);
    return 1;
  }
}

/**
 * @typedef {{ io: Io, flags: Record<string, string|boolean>, namespace: string, relays: string[],
 *   connect: import('./relays.js').Connect, now: () => number, timeoutMs: number }} Context
 */

/**
 * The operator's pubkey from --operator, checked against --key-file when both are given.
 * @param {Context} context
 * @param {{ needKey: boolean }} options
 * @returns {{ operator: string, key: ReturnType<typeof openKeyFile>|null }}
 */
function whoOperates(context, { needKey }) {
  const { flags, io } = context;
  const given = typeof flags.operator === "string" ? normalizePubkeyInput(flags.operator) : "";
  if (typeof flags.operator === "string" && !given) {
    throw new UsageError("--operator is an npub or a 64-character hex key");
  }
  let key = null;
  if (typeof flags["key-file"] === "string") {
    key = openKeyFile(flags["key-file"], { platform: io.platform });
    if (given && given !== key.pubkey) {
      throw new Refusal("the key file's key is not the --operator key");
    }
  } else if (needKey) {
    throw new UsageError("--yes needs --key-file: the operator's own key signs the change");
  }
  const operator = given || key?.pubkey || "";
  if (!operator) {
    throw new UsageError("Name the operator with --operator (or --key-file)");
  }
  return { operator, key };
}

/**
 * Read the policy a named publisher has published, checked as a reader would:
 * only their own signed copies, none dated more than ten minutes ahead, the
 * newest wins (ties to the smallest id), and a newest copy that isn't a valid
 * policy is reported as unreadable rather than passed over for an older one.
 *
 * @param {Context} context
 * @returns {Promise<number>}
 */
async function showPolicy(context) {
  const { io, flags, namespace, relays } = context;
  if (typeof flags["key-file"] === "string" || flags.yes || flags.new) {
    throw new UsageError("policy show is read-only: it takes --operator, never --key-file, --yes or --new");
  }
  const { operator } = whoOperates(context, { needKey: false });
  const d = canonicalIdentifier(namespace, "policy");
  const filter = { kinds: [30078], authors: [operator], "#d": [d] };
  const fetched = await fetchFromRelays(relays, filter, { connect: context.connect, timeoutMs: context.timeoutMs });
  const now = context.now();

  /** @type {Map<string, any>} */
  const copies = new Map();
  let unverified = 0;
  /** @type {string[]} */
  const futureDated = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const event of /** @type {any[]} */ (fetched.events)) {
    // Each relay may hand back the same copy; count each copy once.
    if (!event || event.pubkey !== operator || seen.has(event.id)) continue;
    seen.add(event.id);
    if (!verifyEvent(event)) {
      unverified += 1;
      continue;
    }
    if (event.created_at > now + LIST_MAX_FUTURE_SECONDS) {
      futureDated.push(event.id);
      continue;
    }
    copies.set(event.id, event);
  }
  const newest = [...copies.values()].sort(
    (a, b) => b.created_at - a.created_at || String(a.id).localeCompare(String(b.id)),
  )[0];
  let policy = null;
  if (newest) {
    try {
      const decoded = decodePolicy(newest);
      policy = decoded ? normalizePolicyDefinition(decoded) : null;
    } catch {
      policy = null;
    }
  }
  const answered = fetched.answered.length > 0;
  const report = {
    operator,
    namespace,
    kind: 30078,
    d,
    found: Boolean(newest),
    readable: Boolean(policy),
    eventId: newest?.id ?? null,
    writtenAt: newest?.created_at ?? null,
    policy,
    answered: fetched.answered,
    silent: fetched.silent,
    futureDated,
    unverified,
  };
  if (flags.json) {
    io.out(JSON.stringify(report, null, 2));
    return answered ? 0 : 1;
  }
  io.out(`Policy of ${person(operator)} in ${namespace} (kind 30078, d ${d}), from ${relays.length} relay(s):`);
  if (!answered) {
    io.err("No relay answered.");
    return 1;
  }
  if (!newest) {
    io.out(`  none published (asked ${fetched.answered.length} relay(s) that answered)`);
  } else if (!policy) {
    io.out(`  UNREADABLE: the newest copy ${newest.id} isn't a valid policy; readers keep the policy they had`);
  } else {
    const profiles = Object.keys(policy.profiles);
    io.out(`  ${policy.id} ${policy.version} · written ${when(newest.created_at)} · event ${newest.id}`);
    io.out(`  profiles: ${profiles.join(", ")} (default ${policy.defaultProfile})`);
    io.out("");
    io.out(JSON.stringify(policy, null, 2));
  }
  if (futureDated.length) io.out(`  warning: ${futureDated.length} copy(ies) dated more than ten minutes ahead, set aside: ${futureDated.join(", ")}`);
  if (unverified) io.out(`  warning: ${unverified} copy(ies) failed their signature check and were ignored`);
  if (fetched.silent.length) io.out(`  silent: ${fetched.silent.join(", ")}`);
  return 0;
}

/**
 * @param {Context} context
 * @param {string|undefined} only
 * @returns {Promise<number>}
 */
async function show(context, only) {
  const { io, flags, namespace, relays } = context;
  if (only !== undefined && !Object.hasOwn(OPERATOR_LISTS, only)) {
    throw new UsageError(`Not a list: ${only}`);
  }
  if (typeof flags["key-file"] === "string" || flags.yes || flags.new) {
    throw new UsageError("show is read-only: it takes --operator, never --key-file, --yes or --new");
  }
  const { operator } = whoOperates(context, { needKey: false });
  const words = only ? [only] : Object.keys(OPERATOR_LISTS);
  const now = context.now();
  /** @type {Record<string, object>} */
  const report = {};
  let anyAnswered = false;
  for (const word of words) {
    const { kind, d, filter } = operatorListAddress(word, { namespace, operator });
    const fetched = await fetchFromRelays(relays, filter, { connect: context.connect, timeoutMs: context.timeoutMs });
    anyAnswered ||= fetched.answered.length > 0;
    const chosen = chooseCurrentList(word, fetched.events, { namespace, operator, verify: verifyEvent, now });
    report[word] = {
      kind,
      d,
      found: Boolean(chosen.current),
      readable: chosen.readable,
      entries: chosen.entries,
      eventId: chosen.current?.id ?? null,
      writtenAt: chosen.current?.created_at ?? null,
      answered: fetched.answered,
      silent: fetched.silent,
      futureDated: chosen.futureDated,
      unverified: chosen.unverified,
    };
  }
  if (flags.json) {
    io.out(JSON.stringify({ operator, namespace, relays, lists: report }, null, 2));
    return anyAnswered ? 0 : 1;
  }
  io.out(`Lists of ${person(operator)} in ${namespace}, from ${relays.length} relay(s):`);
  for (const word of words) {
    const r = /** @type {any} */ (report[word]);
    io.out("");
    io.out(`${word} — ${OPERATOR_LISTS[word].what} (kind ${r.kind}, d ${r.d})`);
    if (r.answered.length === 0) {
      io.out("  no relay answered");
      continue;
    }
    if (!r.found) {
      io.out(`  none yet (asked ${r.answered.length} relay(s) that answered)`);
    } else if (!r.readable) {
      io.out(`  UNREADABLE: the newest copy ${r.eventId} breaks BitGate's rules; add and remove will refuse until it is replaced`);
    } else {
      io.out(`  ${r.entries.length} entr${r.entries.length === 1 ? "y" : "ies"} · written ${when(r.writtenAt)} · event ${r.eventId}`);
      for (const entry of r.entries) io.out(`  - ${shown(word, entry)}`);
    }
    if (r.futureDated.length) io.out(`  warning: ${r.futureDated.length} copy(ies) dated more than ten minutes ahead, set aside: ${r.futureDated.join(", ")}`);
    if (r.unverified) io.out(`  warning: ${r.unverified} copy(ies) failed their signature check and were ignored`);
    if (r.silent.length) io.out(`  silent: ${r.silent.join(", ")}`);
  }
  if (!anyAnswered) {
    io.err("No relay answered.");
    return 1;
  }
  return 0;
}

/**
 * @param {Context} context
 * @param {"add"|"remove"} op
 * @param {string} word
 * @param {string} input
 * @returns {Promise<number>}
 */
async function change(context, op, word, input) {
  const { io, flags, namespace, relays } = context;
  if (!Object.hasOwn(OPERATOR_LISTS, word)) {
    throw new UsageError(`Not a list: ${word}. Lists: ${Object.keys(OPERATOR_LISTS).join(", ")}`);
  }
  if (flags.new && op === "remove") {
    throw new UsageError("--new starts a list; there is nothing to remove from a new list");
  }
  let entry;
  try {
    entry = normalizeListEntry(word, input);
  } catch (error) {
    throw new UsageError(/** @type {Error} */ (error).message);
  }
  const { operator, key } = whoOperates(context, { needKey: Boolean(flags.yes) });
  const { kind, d } = operatorListAddress(word, { namespace, operator });
  const now = context.now();
  const { fetched, chosen } = await readCurrent(context, word, operator, now);
  if (!chosen.current && !flags.new) {
    throw new Refusal(
      `no copy of ${word} was found on the ${fetched.answered.length} relay(s) that answered` +
        (fetched.silent.length ? ` (silent: ${fetched.silent.join(", ")})` : "") +
        `. If it really doesn't exist yet, run again with --new to start it (or \`lists new ${word}\` to start it empty). Nothing was changed.`,
    );
  }
  if (chosen.current && flags.new) {
    throw new Refusal(`--new was given, but ${word} already exists (${chosen.current.id}). Run again without --new.`);
  }

  const plan = planListChange(chosen.current, { word, op, entry, namespace, operator, now });
  /** @type {Record<string, unknown>} */
  const summary = { list: word, kind, d, operator, op, entry, relays, answered: fetched.answered, silent: fetched.silent };

  if (plan.status === "unchanged") {
    if (flags.json) {
      io.out(JSON.stringify({ ...summary, status: "unchanged", entries: plan.before }, null, 2));
    } else {
      io.out(`Nothing to do: ${shown(word, entry)} is ${op === "add" ? "already on" : "not on"} ${word}.`);
    }
    return 0;
  }

  // The signed event adds its id, pubkey, sig and created_at, about 250 bytes.
  const sizeBytes = Buffer.byteLength(JSON.stringify(plan.template)) + 250;
  summary.sizeBytes = sizeBytes;
  const lines = [
    `${word} — ${OPERATOR_LISTS[word].what} (kind ${kind}, d ${d})${plan.created ? ", NEW LIST" : ""}`,
    `  before: ${plan.before.length} entr${plan.before.length === 1 ? "y" : "ies"}${chosen.current ? ` (event ${chosen.current.id})` : ""}`,
    ...plan.added.map((value) => `  + ${shown(word, value)}`),
    ...plan.removed.map((value) => `  - ${shown(word, value)}`),
    `  after:  ${plan.after.length} entr${plan.after.length === 1 ? "y" : "ies"}`,
  ];
  if (sizeBytes > RELAY_EVENT_BYTES) {
    lines.push(
      `  warning: the list is now about ${Math.ceil(sizeBytes / 1024)} KiB; many relays refuse events over ${RELAY_EVENT_BYTES / 1024} KiB.` +
        " Readers take any length, but check which relays accept it below.",
    );
  }
  return await showOrSend(context, { word, plan, lines, summary, operator, key });
}

/**
 * `new`: start a list with no entries, only where no copy of it exists.
 * @param {Context} context
 * @param {string} word
 * @returns {Promise<number>}
 */
async function start(context, word) {
  const { flags, namespace, relays } = context;
  if (!Object.hasOwn(OPERATOR_LISTS, word)) {
    throw new UsageError(`Not a list: ${word}. Lists: ${Object.keys(OPERATOR_LISTS).join(", ")}`);
  }
  if (flags.new) {
    throw new UsageError("new already starts a list; it takes no --new");
  }
  const { operator, key } = whoOperates(context, { needKey: Boolean(flags.yes) });
  const { kind, d } = operatorListAddress(word, { namespace, operator });
  const now = context.now();
  const { fetched, chosen } = await readCurrent(context, word, operator, now);
  if (chosen.current) {
    throw new Refusal(
      `${word} already exists (event ${chosen.current.id}, ${chosen.entries.length} entr${chosen.entries.length === 1 ? "y" : "ies"}, ` +
        `written ${when(chosen.current.created_at)}). Starting it again would replace it. Nothing was changed.`,
    );
  }
  const plan = planNewList({ word, namespace, operator, now });
  /** @type {Record<string, unknown>} */
  const summary = { list: word, kind, d, operator, op: "new", relays, answered: fetched.answered, silent: fetched.silent };
  const isAllowList = word.endsWith("-allowed");
  const lines = [
    `${word} — ${OPERATOR_LISTS[word].what} (kind ${kind}, d ${d}), NEW LIST`,
    "  before: 0 entries (no copy found)",
    "  after:  0 entries",
    ...(isAllowList
      ? ["  note: this is an allow list. Where a reader limits itself to it, an empty one allows nothing."]
      : []),
  ];
  return await showOrSend(context, { word, plan, lines, summary, operator, key });
}

/**
 * Read the newest copy of a list, refusing where it can't be known: no relay
 * answered, a copy dated more than ten minutes ahead, or a newest copy that
 * can't be read. Shared by add, remove and new, so they refuse alike.
 * @param {Context} context
 * @param {string} word
 * @param {string} operator
 * @param {number} now
 */
async function readCurrent(context, word, operator, now) {
  const { namespace, relays } = context;
  const { filter } = operatorListAddress(word, { namespace, operator });
  const fetched = await fetchFromRelays(relays, filter, { connect: context.connect, timeoutMs: context.timeoutMs });
  if (fetched.answered.length === 0) {
    throw new Refusal(`no relay answered (${relays.join(", ")}), so the current list is unknown. Nothing was changed.`);
  }
  const chosen = chooseCurrentList(word, fetched.events, { namespace, operator, verify: verifyEvent, now });
  if (chosen.futureDated.length) {
    throw new Refusal(
      `a copy of ${word} is dated more than ten minutes ahead (${chosen.futureDated.join(", ")}). ` +
        "Readers set it aside until its time comes, and a new copy would be replaced by it then. Nothing was changed.",
    );
  }
  if (chosen.current && !chosen.readable) {
    throw new Refusal(
      `the newest copy of ${word} (${chosen.current.id}) can't be read by BitGate's rules, so its entries are unknown. ` +
        "Refusing to write over it blind. Nothing was changed.",
    );
  }
  return { fetched, chosen };
}

/**
 * Without --yes, show the change; with it, sign, self-check and send.
 * @param {Context} context
 * @param {{ word: string, plan: { template: { kind: number, content: string, tags: string[][], created_at: number }, before: string[], after: string[] },
 *   lines: string[], summary: Record<string, unknown>, operator: string, key: ReturnType<typeof openKeyFile>|null }} change
 * @returns {Promise<number>}
 */
async function showOrSend(context, { word, plan, lines, summary, operator, key }) {
  const { io, flags, namespace, relays } = context;
  if (!flags.yes) {
    if (flags.json) {
      io.out(JSON.stringify({ ...summary, status: "dry-run", before: plan.before, after: plan.after, unsigned: plan.template }, null, 2));
    } else {
      for (const line of lines) io.out(line);
      io.out("");
      io.out(`Dry run: nothing was signed or sent. With --yes this would be signed by ${person(operator)} and sent to:`);
      for (const url of relays) io.out(`  ${url}`);
    }
    return 0;
  }

  const signed = /** @type {NonNullable<typeof key>} */ (key).sign(plan.template);
  const check = checkPlannedList(word, signed, plan, { namespace, operator, verify: verifyEvent });
  if (!check.ok) {
    throw new Refusal(`the self-check failed: ${check.reason}. Nothing was sent.`);
  }
  const results = await publishToRelays(relays, signed, { connect: context.connect, timeoutMs: context.timeoutMs });
  const accepted = results.filter((result) => result.ok).length;
  if (flags.json) {
    io.out(JSON.stringify({ ...summary, status: accepted ? "published" : "not-accepted", before: plan.before, after: plan.after, event: signed, results }, null, 2));
  } else {
    for (const line of lines) io.out(line);
    io.out("");
    io.out(`Signed and sent event ${signed.id}:`);
    for (const result of results) io.out(`  ${result.ok ? "accepted" : "refused "} ${result.relay}${result.error ? ` — ${result.error}` : ""}`);
    io.out(`${accepted} of ${results.length} relay(s) accepted it.`);
  }
  return accepted ? 0 : 1;
}

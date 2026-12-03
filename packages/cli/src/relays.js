// Asking relays, one at a time so each one's answer is known: which relays
// answered (sent their stored events and EOSE), which stayed silent, and
// which accepted a published event.

import { createRelayTransport } from "@bitgate/runtime";

/**
 * @typedef {{ subscribe: Function, publish: Function, close?: () => void }} Transport
 * @typedef {(url: string) => Transport} Connect
 */

/** The NSWP kit's default relays, used when --relays is not given. */
export const DEFAULT_RELAYS = Object.freeze([
  "wss://nos.lol",
  "wss://relay.primal.net",
  "wss://relay.snort.social",
  "wss://nostr.mom",
]);

/** @type {Connect} */
export const connectRelay = (url) => createRelayTransport([url], { listTimeout: 8000, reconnectDelay: 60_000 });

/**
 * Parse --relays: a comma list of wss:// (or ws:// for a local stand-in) URLs.
 * @param {string|undefined} value
 * @returns {string[]}
 */
export function parseRelays(value) {
  if (value === undefined) {
    return [...DEFAULT_RELAYS];
  }
  const urls = value
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);
  if (urls.length === 0 || !urls.every((url) => /^wss?:\/\/[^\s]+$/.test(url))) {
    throw new Error("--relays takes a comma list of wss:// URLs");
  }
  return Array.from(new Set(urls));
}

/**
 * Fetch every event matching one filter from each relay.
 * @param {string[]} relays
 * @param {object} filter
 * @param {{ connect: Connect, timeoutMs?: number }} options
 * @returns {Promise<{ events: object[], answered: string[], silent: string[] }>}
 */
export async function fetchFromRelays(relays, filter, { connect, timeoutMs = 8000 }) {
  /** @type {object[]} */
  const events = [];
  /** @type {string[]} */
  const answered = [];
  /** @type {string[]} */
  const silent = [];
  await Promise.all(
    relays.map(
      (url) =>
        new Promise((resolve) => {
          /** @type {Transport|null} */
          let transport = null;
          /** @type {{ close: () => void }|null} */
          let subscription = null;
          let done = false;
          const finish = (/** @type {boolean} */ ok) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            (ok ? answered : silent).push(url);
            try {
              subscription?.close();
              transport?.close?.();
            } catch {}
            resolve(undefined);
          };
          const timer = setTimeout(() => finish(false), timeoutMs);
          try {
            transport = connect(url);
            subscription = transport.subscribe([filter], {
              onEvent: (/** @type {object} */ event) => {
                if (!done) events.push(event);
              },
              onEose: () => finish(true),
              onError: () => finish(false),
            });
          } catch {
            finish(false);
          }
        }),
    ),
  );
  answered.sort();
  silent.sort();
  return { events, answered, silent };
}

/**
 * Publish one event to each relay and report each one's answer.
 * @param {string[]} relays
 * @param {object} event
 * @param {{ connect: Connect, timeoutMs?: number }} options
 * @returns {Promise<Array<{ relay: string, ok: boolean, error?: string }>>}
 */
export async function publishToRelays(relays, event, { connect, timeoutMs = 10_000 }) {
  return Promise.all(
    relays.map(async (url) => {
      /** @type {Transport|null} */
      let transport = null;
      try {
        transport = connect(url);
        const result = await transport.publish(event, { timeout: timeoutMs });
        const ok = Array.isArray(result?.accepted) && result.accepted.length > 0;
        const error = ok ? undefined : String(result?.failed?.[0]?.error ?? "not accepted");
        return ok ? { relay: url, ok } : { relay: url, ok, error };
      } catch (error) {
        return { relay: url, ok: false, error: String(/** @type {any} */ (error)?.message ?? error) };
      } finally {
        try {
          transport?.close?.();
        } catch {}
      }
    }),
  );
}

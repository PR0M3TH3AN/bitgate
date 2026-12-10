// WebSocket relay transport.
//
// The runtime depends on no particular relay pool, and an application with one
// should keep using it. This exists so that nobody has to write a transport
// just to get started: it is the difference between "supply an adapter" and
// "pass some relay URLs".
//
// Deliberately small. It speaks enough of the Nostr protocol to load governance
// state, subscribe to reports and mute lists, and publish administrative
// events. It is not a general-purpose relay client and does not try to be.

import { eventCopyKey } from "@bitgate/nostr";

/**
 * @typedef {import('@bitgate/nostr').NostrEvent} NostrEvent
 * @typedef {import('./interfaces.js').GovernanceTransport} GovernanceTransport
 * @typedef {import('./interfaces.js').SubscriptionHandlers} SubscriptionHandlers
 */

/** Milliseconds to wait for a relay's stored events before resolving `list`. */
const DEFAULT_LIST_TIMEOUT = 8_000;

/** Milliseconds between reconnection attempts, before backoff. */
const DEFAULT_RECONNECT_DELAY = 1_000;

/** Ceiling for reconnect backoff. */
const MAX_RECONNECT_DELAY = 30_000;

let subscriptionCounter = 0;

/**
 * The part of a WebSocket this transport uses. A browser's `WebSocket`,
 * Node's global one and the `ws` package all fit. Spelled out here rather than
 * `typeof WebSocket`, so the published types don't depend on which DOM or
 * Node typings the application has installed.
 *
 * @typedef {Object} RelaySocket
 * @property {(data: string) => void} send
 * @property {() => void} close
 * @property {((event: any) => void) | null} onopen
 * @property {((event: { data: any }) => void) | null} onmessage
 * @property {((event: any) => void) | null} onerror
 * @property {((event: any) => void) | null} onclose
 */

/** @typedef {new (url: string) => RelaySocket} RelaySocketConstructor */

/**
 * Create a transport backed by plain WebSockets.
 *
 * @param {string[]} urls - Relay URLs (`wss://…`)
 * @param {Object} [options]
 * @param {RelaySocketConstructor} [options.WebSocketImpl] - Injected for tests or Node; defaults to `globalThis.WebSocket`
 * @param {number} [options.listTimeout] - Milliseconds to wait for stored events
 * @param {number} [options.reconnectDelay] - Initial reconnect delay
 * @param {(message: string, detail?: unknown) => void} [options.onDiagnostic]
 * @returns {GovernanceTransport & { close: () => void, relays: string[] }}
 */
export function createRelayTransport(urls, options = {}) {
  const relays = (Array.isArray(urls) ? urls : [])
    .map((url) => (typeof url === "string" ? url.trim() : ""))
    .filter(Boolean);

  if (relays.length === 0) {
    throw new Error("createRelayTransport requires at least one relay URL");
  }

  const candidate = options.WebSocketImpl ?? /** @type {any} */ (globalThis).WebSocket;
  if (typeof candidate !== "function") {
    throw new Error("No WebSocket implementation available; pass options.WebSocketImpl");
  }
  const SocketImpl = /** @type {RelaySocketConstructor} */ (candidate);

  const listTimeout = options.listTimeout ?? DEFAULT_LIST_TIMEOUT;
  const baseReconnectDelay = options.reconnectDelay ?? DEFAULT_RECONNECT_DELAY;
  const diagnostic = options.onDiagnostic ?? (() => {});

  /** @type {Map<string, { socket: any, ready: boolean, queue: string[], attempts: number, timer: any }>} */
  const connections = new Map();

  // OK frames answer a publish, not a subscription, so they are dispatched
  // through their own listener set. Keeping them here rather than rebinding a
  // socket's onmessage avoids stacking wrappers across repeated publishes.
  /** @type {Set<(url: string, frame: any[]) => void>} */
  const okListeners = new Set();

  /** @type {Map<string, { filters: object[], handlers: SubscriptionHandlers, relays: Set<string> }>} */
  const subscriptions = new Map();

  let closed = false;

  /**
   * @param {string} url
   * @param {string} payload
   */
  function send(url, payload) {
    const connection = connections.get(url);
    if (!connection) {
      return;
    }
    if (connection.ready) {
      try {
        connection.socket.send(payload);
      } catch (error) {
        diagnostic("relay send failed", { url, error: String(error) });
      }
      return;
    }
    // REQ frames are never queued: every live subscription is re-issued from
    // the subscription map when the socket opens, so queueing one too would
    // send it twice. Everything else (EVENT, CLOSE) is queued rather than
    // dropped, since nothing else would re-send it.
    if (!payload.startsWith('["REQ"')) {
      connection.queue.push(payload);
    }
  }

  /** @param {string} url */
  function connect(url) {
    if (closed) {
      return;
    }

    /** @type {any} */
    const existing = connections.get(url) ?? { socket: null, ready: false, queue: [], attempts: 0, timer: null };
    connections.set(url, existing);

    // Defence in depth: even though every internal caller pre-validates relay
    // URLs, this is the last point before the socket constructor. A URL with
    // control characters or whitespace is malformed by definition and never
    // reaches the network.
    if (typeof url !== "string" || !/^wss?:\/\//i.test(url) || /[\s\u0000-\u001f]/.test(url)) {
      diagnostic("relay url rejected", { url });
      return;
    }

    let socket;
    try {
      socket = new SocketImpl(url);
    } catch (error) {
      diagnostic("relay connect threw", { url, error: String(error) });
      scheduleReconnect(url);
      return;
    }

    existing.socket = socket;
    existing.ready = false;

    socket.onopen = () => {
      existing.ready = true;
      existing.attempts = 0;

      // Re-open every live subscription: a reconnect that dropped them would
      // leave the UI silently stale rather than visibly broken.
      for (const [id, subscription] of subscriptions) {
        subscription.relays.add(url);
        send(url, JSON.stringify(["REQ", id, ...subscription.filters]));
      }

      const queued = existing.queue.splice(0);
      for (const payload of queued) {
        send(url, payload);
      }
    };

    socket.onmessage = (message) => {
      let frame;
      try {
        frame = JSON.parse(typeof message?.data === "string" ? message.data : "");
      } catch {
        return;
      }
      if (!Array.isArray(frame)) {
        return;
      }

      const [verb, id, payload] = frame;

      if (verb === "OK") {
        for (const listener of Array.from(okListeners)) {
          listener(url, frame);
        }
        return;
      }
      if (verb === "NOTICE") {
        diagnostic("relay notice", { url, message: id });
        return;
      }

      const subscription = subscriptions.get(id);
      if (!subscription) {
        return;
      }

      if (verb === "EVENT" && payload) {
        subscription.handlers.onEvent?.(payload);
      } else if (verb === "EOSE") {
        subscription.handlers.onEose?.(url);
      } else if (verb === "CLOSED") {
        diagnostic("relay closed subscription", { url, id, reason: payload });
      }
    };

    socket.onerror = (/** @type {any} */ event) => {
      // A socket error handler receives an Event, not an Error: the useful
      // detail (if any) hangs off it rather than being the argument itself.
      diagnostic("relay socket error", { url, error: String(event?.message ?? event?.type ?? event) });
    };

    socket.onclose = () => {
      existing.ready = false;
      for (const subscription of subscriptions.values()) {
        subscription.relays.delete(url);
      }
      scheduleReconnect(url);
    };
  }

  /** @param {string} url */
  function scheduleReconnect(url) {
    if (closed) {
      return;
    }
    const connection = connections.get(url);
    if (!connection || connection.timer) {
      return;
    }

    connection.attempts += 1;
    const delay = Math.min(baseReconnectDelay * 2 ** (connection.attempts - 1), MAX_RECONNECT_DELAY);

    connection.timer = setTimeout(() => {
      connection.timer = null;
      connect(url);
    }, delay);

    // Never let a reconnect timer hold a Node process open.
    connection.timer?.unref?.();
  }

  for (const url of relays) {
    connect(url);
  }

  /**
   * Resolve the relays a call should target, connecting to any that are new.
   *
   * The outbox model routinely needs relays that were never configured — that
   * is the entire point of reading someone's relay list — so a target set is
   * connected on demand rather than silently narrowed to what we already had.
   *
   * @param {string[]} [targets]
   * @returns {string[]}
   */
  function resolveTargets(targets) {
    if (!targets?.length) {
      return relays;
    }

    const resolved = [];
    for (const candidate of targets) {
      const url = typeof candidate === "string" ? candidate.trim() : "";
      if (!url) {
        continue;
      }
      if (typeof url !== "string" || !/^wss?:\/\//i.test(url) || /[\s\u0000-\u001f]/.test(url)) {
        continue;
      }
      if (!connections.has(url)) {
        connect(url);
      }
      resolved.push(url);
    }
    return resolved.length ? resolved : relays;
  }

  return {
    relays,

    /**
     * Collect stored events matching the filters.
     *
     * Resolves on EOSE from every relay, or when the timeout elapses —
     * whichever comes first. A single slow relay must not stall a page load,
     * and results already received are returned rather than discarded.
     *
     * @param {object[]} filters
     * @param {import("./interfaces.js").ListOptions} [listOptions]
     * @returns {Promise<NostrEvent[]>}
     */
    async list(filters, listOptions = {}) {
      const id = `bg-list-${(subscriptionCounter += 1)}`;
      const targets = resolveTargets(listOptions.relays);
      /** @type {Map<string, NostrEvent>} */
      const collected = new Map();

      return new Promise((resolve) => {
        let settled = false;
        let pendingEose = targets.length;

        const finish = () => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          subscriptions.delete(id);
          for (const url of targets) {
            send(url, JSON.stringify(["CLOSE", id]));
          }
          resolve([...collected.values()]);
        };

        const timer = setTimeout(finish, listOptions.timeout ?? listTimeout);
        timer?.unref?.();

        subscriptions.set(id, {
          filters,
          relays: new Set(),
          handlers: {
            onEvent: (event) => {
              // Relays overlap heavily, so a copy seen already is set aside.
              // Only a copy the same in all seven fields: a tampered copy that
              // kept the genuine id must not push the genuine one out before
              // either is checked. See eventCopyKey.
              const key = event?.id ? eventCopyKey(event) : null;
              if (key && !collected.has(key)) {
                collected.set(key, event);
              }
            },
            onEose: (/** @type {string | undefined} */ url) => {
              if (url) listOptions.onAnswer?.(url);
              pendingEose -= 1;
              if (pendingEose <= 0) {
                finish();
              }
            },
          },
        });

        for (const url of targets) {
          send(url, JSON.stringify(["REQ", id, ...filters]));
        }
      });
    },

    /**
     * Open a live subscription across every relay.
     * @param {object[]} filters
     * @param {SubscriptionHandlers} handlers
     * @returns {{ close: () => void }}
     */
    subscribe(filters, handlers, subscribeOptions = {}) {
      const id = `bg-sub-${(subscriptionCounter += 1)}`;
      const targets = resolveTargets(subscribeOptions.relays);
      // Bounded: a long-lived subscription on a busy relay would otherwise
      // retain every event id it has ever seen for the life of the page. The
      // window only needs to be wide enough to catch the same event arriving
      // from several relays at once.
      //
      // A copy is set aside only when all seven fields match one seen already
      // (eventCopyKey), so the window holds whole copies; it is bounded by
      // their total length as well as their number. Dropping the oldest only
      // ever lets a repeat through, to be checked again; it never drops a
      // copy nobody has seen.
      const maxSeen = subscribeOptions.maxSeen ?? 10_000;
      const maxSeenChars = subscribeOptions.maxSeenChars ?? 4_000_000;
      /** @type {Set<string>} */
      const seen = new Set();
      let seenChars = 0;

      subscriptions.set(id, {
        filters,
        relays: new Set(),
        handlers: {
          onEvent: (event) => {
            const key = event?.id ? eventCopyKey(event) : null;
            if (!key || seen.has(key)) {
              return;
            }
            seen.add(key);
            seenChars += key.length;
            while (seen.size > maxSeen || (seenChars > maxSeenChars && seen.size > 1)) {
              const oldest = /** @type {string} */ (seen.values().next().value);
              seen.delete(oldest);
              seenChars -= oldest.length;
            }
            handlers.onEvent?.(event);
          },
          onEose: handlers.onEose,
          onError: handlers.onError,
        },
      });

      const payload = JSON.stringify(["REQ", id, ...filters]);
      for (const url of targets) {
        send(url, payload);
      }

      return {
        close() {
          subscriptions.delete(id);
          const closePayload = JSON.stringify(["CLOSE", id]);
          for (const url of targets) {
            send(url, closePayload);
          }
        },
      };
    },

    /**
     * Publish an event to every relay.
     *
     * Resolves once every relay has answered or the timeout elapses. Partial
     * acceptance is success: one relay accepting means the event exists on the
     * network, and the failures stay on the result for diagnostics.
     *
     * @param {NostrEvent} event
     * @param {{ timeout?: number }} [publishOptions]
     * @returns {Promise<import('./interfaces.js').PublishResult>}
     */
    async publish(event, publishOptions = {}) {
      /** @type {string[]} */
      const accepted = [];
      /** @type {Array<{ relay: string, error: string }>} */
      const failed = [];

      return new Promise((resolve) => {
        let settled = false;
        const answered = new Set();

        /** @param {string} url @param {any[]} frame */
        const listener = (url, frame) => {
          if (frame[1] !== event.id || answered.has(url)) {
            return;
          }
          answered.add(url);

          if (frame[2] === true) {
            accepted.push(url);
          } else {
            failed.push({ relay: url, error: String(frame[3] ?? "rejected") });
          }

          if (answered.size >= relays.length) {
            finish();
          }
        };

        const finish = () => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          okListeners.delete(listener);

          // Relays that never answered are reported as timed out rather than
          // silently omitted, so diagnostics show the full picture.
          for (const url of relays) {
            if (!answered.has(url)) {
              failed.push({ relay: url, error: "timeout" });
            }
          }

          resolve({ ok: accepted.length > 0, accepted, failed });
        };

        const timer = setTimeout(finish, publishOptions.timeout ?? listTimeout);
        timer?.unref?.();

        okListeners.add(listener);
        send(relays[0], JSON.stringify(["EVENT", event]));
        for (const url of relays.slice(1)) {
          send(url, JSON.stringify(["EVENT", event]));
        }
      });
    },

    /** Close every socket and stop reconnecting. */
    close() {
      closed = true;
      subscriptions.clear();
      for (const connection of connections.values()) {
        if (connection.timer) {
          clearTimeout(connection.timer);
          connection.timer = null;
        }
        try {
          connection.socket?.close?.();
        } catch {
          // Closing an already-dead socket is not an error worth surfacing.
        }
      }
      connections.clear();
    },
  };
}

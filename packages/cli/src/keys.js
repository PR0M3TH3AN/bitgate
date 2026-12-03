// The operator's key, read from the file he names and held only in this
// process.
//
// Nothing here prints, logs, returns or stores the secret. A key file that
// other users on the machine could read is refused, as ssh refuses one.

import { readFileSync, statSync } from "node:fs";

import { schnorr } from "@noble/curves/secp256k1";

import { bech32Decode, convertBits } from "@bitgate/nostr";
import { computeEventId } from "@bitgate/verify";

/**
 * @typedef {{ kind: number, content: string, tags: string[][], created_at: number }} Template
 * @typedef {Template & { id: string, pubkey: string, sig: string }} SignedEvent
 */

/**
 * Open a key file: one line, an `nsec1…` or 64 hex characters.
 *
 * @param {string} path
 * @param {{ platform?: string }} [options]
 * @returns {{ pubkey: string, sign: (template: Template) => SignedEvent }}
 * @throws {Error} With a message that never contains the key
 */
export function openKeyFile(path, { platform = process.platform } = {}) {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    throw new Error(`Cannot read the key file ${path}`);
  }
  if (!stat.isFile()) {
    throw new Error(`The key file ${path} is not a file`);
  }
  if (platform !== "win32" && (stat.mode & 0o077) !== 0) {
    throw new Error(`The key file ${path} can be read by other users. Run: chmod 600 ${path}`);
  }
  const lines = readFileSync(path, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length !== 1) {
    throw new Error(`The key file ${path} must hold exactly one line: an nsec or 64 hex characters`);
  }
  const secret = parseSecret(lines[0]);
  if (!secret) {
    throw new Error(`The key file ${path} does not hold an nsec or 64 hex characters`);
  }
  let pubkey;
  try {
    pubkey = Buffer.from(schnorr.getPublicKey(secret)).toString("hex");
  } catch {
    throw new Error(`The key file ${path} does not hold a valid secret key`);
  }
  return {
    pubkey,
    sign(template) {
      const event = { pubkey, created_at: template.created_at, kind: template.kind, tags: template.tags, content: template.content };
      const id = computeEventId(event);
      return { id, ...event, sig: Buffer.from(schnorr.sign(id, secret)).toString("hex") };
    },
  };
}

/**
 * @param {string} line
 * @returns {Uint8Array|null}
 */
function parseSecret(line) {
  if (/^[0-9a-f]{64}$/i.test(line)) {
    return Uint8Array.from(Buffer.from(line.toLowerCase(), "hex"));
  }
  const decoded = bech32Decode(line);
  if (!decoded || decoded.hrp !== "nsec") {
    return null;
  }
  const bytes = convertBits(decoded.words, 5, 8, false);
  return bytes && bytes.length === 32 ? Uint8Array.from(bytes) : null;
}

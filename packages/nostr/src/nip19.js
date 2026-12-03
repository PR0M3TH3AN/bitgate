// bech32 decoding for Nostr identifiers.
//
// Implemented here rather than pulled from a dependency so that @bitgate/core
// can stay dependency-free and hex-only: decoding happens at the edge, in the
// codecs, and the core only ever sees normalized hex.

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

/** @type {Map<string, number>} */
const CHARSET_MAP = new Map();
for (let index = 0; index < CHARSET.length; index += 1) {
  CHARSET_MAP.set(CHARSET[index], index);
}

const GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

/**
 * @param {number[]} values
 * @returns {number}
 */
function polymod(values) {
  let checksum = 1;
  for (const value of values) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    for (let bit = 0; bit < GENERATORS.length; bit += 1) {
      if ((top >>> bit) & 1) {
        checksum ^= GENERATORS[bit];
      }
    }
  }
  return checksum;
}

/**
 * @param {string} hrp
 * @returns {number[]}
 */
function hrpExpand(hrp) {
  /** @type {number[]} */
  const expanded = [];
  for (let index = 0; index < hrp.length; index += 1) {
    expanded.push(hrp.charCodeAt(index) >>> 5);
  }
  expanded.push(0);
  for (let index = 0; index < hrp.length; index += 1) {
    expanded.push(hrp.charCodeAt(index) & 31);
  }
  return expanded;
}

/**
 * Decode a bech32 string into its human-readable part and data words.
 * @param {string} value
 * @returns {{ hrp: string, words: number[] } | null}
 */
export function bech32Decode(value) {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  // Mixed case is invalid per BIP-173.
  const lower = trimmed.toLowerCase();
  if (trimmed !== lower && trimmed !== trimmed.toUpperCase()) {
    return null;
  }

  const separator = lower.lastIndexOf("1");
  if (separator < 1 || separator + 7 > lower.length) {
    return null;
  }

  const hrp = lower.slice(0, separator);
  /** @type {number[]} */
  const words = [];
  for (let index = separator + 1; index < lower.length; index += 1) {
    const word = CHARSET_MAP.get(lower[index]);
    if (word === undefined) {
      return null;
    }
    words.push(word);
  }

  if (polymod(hrpExpand(hrp).concat(words)) !== 1) {
    return null;
  }

  return { hrp, words: words.slice(0, -6) };
}

/**
 * Regroup bit-packed data, used to turn 5-bit bech32 words into bytes.
 * @param {number[]} data
 * @param {number} fromBits
 * @param {number} toBits
 * @param {boolean} [pad]
 * @returns {number[] | null}
 */
export function convertBits(data, fromBits, toBits, pad = true) {
  /** @type {number[]} */
  const result = [];
  let accumulator = 0;
  let bits = 0;
  const maxValue = (1 << toBits) - 1;
  const maxAccumulator = (1 << (fromBits + toBits - 1)) - 1;

  for (const value of data) {
    if (value < 0 || value >> fromBits) {
      return null;
    }
    accumulator = ((accumulator << fromBits) | value) & maxAccumulator;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      result.push((accumulator >>> bits) & maxValue);
    }
  }

  if (pad) {
    if (bits) {
      result.push((accumulator << (toBits - bits)) & maxValue);
    }
  } else if (bits >= fromBits || ((accumulator << (toBits - bits)) & maxValue)) {
    return null;
  }

  return result;
}

/**
 * Decode an `npub` into a 64-character hex pubkey.
 * @param {string} npub
 * @returns {string} Empty string when the input is not a valid npub
 */
export function decodeNpub(npub) {
  const decoded = bech32Decode(npub);
  if (!decoded || decoded.hrp !== "npub") {
    return "";
  }

  const bytes = convertBits(decoded.words, 5, 8, false);
  if (!bytes || bytes.length !== 32) {
    return "";
  }

  return bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Decode a `note` into a 64-character hex event id.
 * @param {string} note
 * @returns {string} Empty string when the input is not a valid note
 */
export function decodeNote(note) {
  const decoded = bech32Decode(note);
  if (!decoded || decoded.hrp !== "note") {
    return "";
  }

  const bytes = convertBits(decoded.words, 5, 8, false);
  if (!bytes || bytes.length !== 32) {
    return "";
  }

  return bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Normalize a pubkey given as hex or npub.
 * @param {string} value
 * @returns {string} Lowercase hex, or empty string when invalid
 */
export function normalizePubkeyInput(value) {
  if (typeof value !== "string") {
    return "";
  }
  const trimmed = value.trim();
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return decodeNpub(trimmed);
}

/**
 * Normalize an event id given as hex or note.
 * @param {string} value
 * @returns {string} Lowercase hex, or empty string when invalid
 */
export function normalizeEventIdInput(value) {
  if (typeof value !== "string") {
    return "";
  }
  const trimmed = value.trim();
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return decodeNote(trimmed);
}

/**
 * Encode a human-readable part and data words as bech32.
 * @param {string} hrp
 * @param {number[]} words - 5-bit values
 * @returns {string}
 */
export function bech32Encode(hrp, words) {
  const values = hrpExpand(hrp).concat(words, [0, 0, 0, 0, 0, 0]);
  const checksum = polymod(values) ^ 1;
  let out = `${hrp}1`;
  for (const word of words) {
    out += CHARSET[word];
  }
  for (let index = 0; index < 6; index += 1) {
    out += CHARSET[(checksum >>> (5 * (5 - index))) & 31];
  }
  return out;
}

/**
 * Encode a 64-character hex pubkey as an `npub`, for display.
 * @param {string} hex
 * @returns {string} Empty string when the input is not 64 lowercase hex
 */
export function encodeNpub(hex) {
  if (typeof hex !== "string" || !/^[0-9a-f]{64}$/.test(hex)) {
    return "";
  }
  const bytes = [];
  for (let index = 0; index < 64; index += 2) {
    bytes.push(parseInt(hex.slice(index, index + 2), 16));
  }
  const words = convertBits(bytes, 8, 5, true);
  return words ? bech32Encode("npub", words) : "";
}

/**
 * Decode an `naddr` (NIP-19) into its address coordinate parts.
 *
 * TLV: type 0 is the `d` identifier (UTF-8), type 2 the author's 32-byte key,
 * type 3 the kind as a 32-bit big-endian number; type 1 (relay hints) is
 * ignored. The identifier is kept exactly, never trimmed.
 *
 * @param {string} naddr
 * @returns {{ kind: number, pubkey: string, identifier: string } | null}
 */
export function decodeNaddr(naddr) {
  const decoded = bech32Decode(naddr);
  if (!decoded || decoded.hrp !== "naddr") {
    return null;
  }
  const bytes = convertBits(decoded.words, 5, 8, false);
  if (!bytes) {
    return null;
  }
  /** @type {number[]|null} */
  let identifier = null;
  let pubkey = "";
  let kind = -1;
  let index = 0;
  while (index + 2 <= bytes.length) {
    const type = bytes[index];
    const length = bytes[index + 1];
    const value = bytes.slice(index + 2, index + 2 + length);
    if (value.length !== length) {
      return null;
    }
    if (type === 0 && identifier === null) {
      identifier = value;
    } else if (type === 2 && !pubkey && length === 32) {
      pubkey = value.map((byte) => byte.toString(16).padStart(2, "0")).join("");
    } else if (type === 3 && kind < 0 && length === 4) {
      kind = ((value[0] << 24) >>> 0) + (value[1] << 16) + (value[2] << 8) + value[3];
    }
    index += 2 + length;
  }
  if (identifier === null || !pubkey || kind < 0) {
    return null;
  }
  const text = decodeUtf8(identifier);
  if (text === null) {
    return null;
  }
  return { kind, pubkey, identifier: text };
}

/**
 * Strict UTF-8 decoding, without host globals (TextDecoder), so the codecs
 * run anywhere. Overlong forms, surrogates and values past U+10FFFF are
 * refused.
 * @param {number[]} bytes
 * @returns {string|null}
 */
function decodeUtf8(bytes) {
  let out = "";
  let index = 0;
  while (index < bytes.length) {
    const first = bytes[index];
    let need = 0;
    let codePoint = 0;
    let min = 0;
    if (first < 0x80) {
      out += String.fromCharCode(first);
      index += 1;
      continue;
    } else if (first >= 0xc2 && first <= 0xdf) {
      need = 1;
      codePoint = first & 0x1f;
      min = 0x80;
    } else if (first >= 0xe0 && first <= 0xef) {
      need = 2;
      codePoint = first & 0x0f;
      min = 0x800;
    } else if (first >= 0xf0 && first <= 0xf4) {
      need = 3;
      codePoint = first & 0x07;
      min = 0x10000;
    } else {
      return null;
    }
    for (let k = 1; k <= need; k += 1) {
      const next = bytes[index + k];
      if (next === undefined || (next & 0xc0) !== 0x80) {
        return null;
      }
      codePoint = (codePoint << 6) | (next & 0x3f);
    }
    if (codePoint < min || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      return null;
    }
    out += String.fromCodePoint(codePoint);
    index += need + 1;
  }
  return out;
}

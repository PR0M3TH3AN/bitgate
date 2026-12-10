import { describe, expect, it } from "vitest";

import {
  canonicalStringify,
  createSnapshotFingerprinter,
  fingerprint,
  hashString,
  snapshotFingerprint,
} from "../src/fingerprint.js";

describe("canonicalStringify", () => {
  it("sorts object keys at every depth", () => {
    expect(canonicalStringify({ b: 1, a: { d: 2, c: 3 } })).toBe(
      canonicalStringify({ a: { c: 3, d: 2 }, b: 1 }),
    );
  });

  it("preserves array order", () => {
    expect(canonicalStringify([1, 2])).not.toBe(canonicalStringify([2, 1]));
  });

  it("serializes Sets order-independently", () => {
    expect(canonicalStringify(new Set(["b", "a"]))).toBe(canonicalStringify(new Set(["a", "b"])));
  });

  it("serializes Maps order-independently", () => {
    const a = new Map([["x", 1], ["y", 2]]);
    const b = new Map([["y", 2], ["x", 1]]);
    expect(canonicalStringify(a)).toBe(canonicalStringify(b));
  });

  it("skips undefined values", () => {
    expect(canonicalStringify({ a: 1, b: undefined })).toBe(canonicalStringify({ a: 1 }));
  });

  it("handles primitives and null", () => {
    expect(canonicalStringify(null)).toBe("null");
    expect(canonicalStringify(5)).toBe("5");
    expect(canonicalStringify("x")).toBe('"x"');
  });
});

describe("hashString", () => {
  it("returns a 16-character hex digest", () => {
    expect(hashString("anything")).toMatch(/^[0-9a-f]{16}$/);
  });

  it("is stable across calls", () => {
    expect(hashString("stable")).toBe(hashString("stable"));
  });

  it("separates similar inputs", () => {
    expect(hashString("a")).not.toBe(hashString("b"));
    expect(hashString("ab")).not.toBe(hashString("ba"));
  });

  it("handles the empty string", () => {
    expect(hashString("")).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("fingerprint", () => {
  it("matches for structurally equal values", () => {
    expect(fingerprint({ a: 1, b: 2 })).toBe(fingerprint({ b: 2, a: 1 }));
  });

  it("differs when a value changes", () => {
    expect(fingerprint({ a: 1 })).not.toBe(fingerprint({ a: 2 }));
  });
});

describe("snapshotFingerprint", () => {
  it("ignores fields outside the snapshot", () => {
    const base = { authority: { root: "x" }, admin: { userDeny: new Set(["a"]) } };
    expect(snapshotFingerprint(base)).toBe(
      snapshotFingerprint(/** @type {any} */ ({ ...base, viewer: "someone" })),
    );
  });

  it("changes when administrative state changes", () => {
    const before = snapshotFingerprint({ admin: { userDeny: new Set() } });
    const after = snapshotFingerprint({ admin: { userDeny: new Set(["user:a"]) } });
    expect(before).not.toBe(after);
  });

  it("changes when the policy changes", () => {
    expect(snapshotFingerprint({ policy: { version: "1" } })).not.toBe(
      snapshotFingerprint({ policy: { version: "2" } }),
    );
  });

  it("tolerates a fully empty snapshot", () => {
    expect(snapshotFingerprint({})).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("createSnapshotFingerprinter", () => {
  const admin = { userDeny: new Set(["user:a", "user:b"]), eventDeny: new Set(), nested: { list: [1, 2] } };
  const authority = { root: "r", actors: new Map([["r", ["super_admin"]]]) };
  const base = { admin, authority, reports: new Map([["user:a", [{ reporter: "x", category: "spam" }]]]), trustedMutes: new Map(), policy: { id: "p", version: "1" } };

  it("gives exactly snapshotFingerprint's value, snapshot after snapshot", () => {
    const fingerprintOf = createSnapshotFingerprinter();
    const snapshots = [
      base,
      { ...base, reports: new Map([["user:a", [{ reporter: "y", category: "spam" }]]]) },
      { ...base, overrides: new Map([["user:b", { visibility: "allow" }]]) },
      { ...base, admin: { ...admin, userDeny: new Set(["user:a"]) } },
      { ...base, authority: { root: "s" } },
      { reports: new Map() },
      {},
      base,
    ];
    for (const snapshot of snapshots) expect(fingerprintOf(snapshot)).toBe(snapshotFingerprint(snapshot));
  });

  it("serializes an object shared between parts as the whole snapshot would", () => {
    const shared = { same: true };
    const snapshot = { admin: { shared }, authority: { shared }, reports: new Map([["k", shared]]) };
    const fingerprintOf = createSnapshotFingerprinter();
    expect(fingerprintOf(snapshot)).toBe(snapshotFingerprint(snapshot));
    // And again, from the kept lists: the reports' copy still reads as seen before.
    expect(fingerprintOf({ ...snapshot })).toBe(snapshotFingerprint(snapshot));
  });

  it("an object repeated within the reports serializes the same on every call", () => {
    const record = { reporter: "x", category: "spam" };
    const snapshot = { ...base, reports: new Map([["user:a", [record]], ["user:b", [record]]]) };
    const fingerprintOf = createSnapshotFingerprinter();
    expect(fingerprintOf(snapshot)).toBe(snapshotFingerprint(snapshot));
    expect(fingerprintOf(snapshot)).toBe(snapshotFingerprint(snapshot));
  });
});

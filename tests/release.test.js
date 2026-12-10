// The release packer (scripts/build-release.mjs), on stand-in bundles in a
// temporary folder. Nothing is built, signed or published.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import { integrityOf, writeManifest } from "../scripts/bundle-meta.mjs";
import { RELEASE_BUNDLES, gzipFixed, packRelease, tarFiles } from "../scripts/build-release.mjs";

const INFO = { version: "1.2.3", build: "abc1234" };
/** @type {string[]} */
const made = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "bitgate-release-"));
  made.push(dir);
  return dir;
};

/** Stand-in dist folders, each with a bundle, a map and a manifest. */
function standIn(info = INFO) {
  const root = temp();
  for (const { name, dir } of RELEASE_BUNDLES) {
    const dist = join(root, dir, "dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "bitgate.js"), `export const which = ${JSON.stringify(name)};\n`);
    writeFileSync(join(dist, "bitgate.js.map"), `{"version":3,"sources":["${name}"]}`);
    writeManifest(dist, `@bitgate/${name}`, info, ["bitgate.js", "bitgate.js.map"]);
  }
  return root;
}

/** Read a ustar archive back: paths, sizes and contents, checking each checksum. */
function untar(/** @type {Buffer} */ tar) {
  const entries = [];
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const text = (/** @type {number} */ start, /** @type {number} */ length) => header.toString("utf8", start, start + length).replace(/\0.*$/s, "");
    const size = parseInt(text(124, 12), 8);
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 32 : header[i];
    expect(parseInt(text(148, 8), 8)).toBe(sum);
    expect(text(257, 6)).toBe("ustar");
    entries.push({ path: text(0, 100), mode: text(100, 8), mtime: parseInt(text(136, 12), 8), bytes: tar.subarray(offset + 512, offset + 512 + size) });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

describe("release files", () => {
  it("packs each bundle with its map and manifest, one folder per archive", () => {
    const root = standIn();
    const out = join(temp(), "release");
    const { archives } = packRelease({ outDir: out, root, ...INFO });
    expect(archives.map((a) => a.archive)).toEqual(["bitgate-widget-1.2.3.tar.gz", "bitgate-standalone-1.2.3.tar.gz"]);
    const entries = untar(gunzipSync(readFileSync(join(out, "bitgate-widget-1.2.3.tar.gz"))));
    expect(entries.map((e) => e.path)).toEqual([
      "bitgate-widget-1.2.3/bitgate.js",
      "bitgate-widget-1.2.3/bitgate.js.map",
      "bitgate-widget-1.2.3/bitgate.json",
    ]);
    expect(entries[0].bytes.toString()).toBe('export const which = "widget";\n');
    expect(entries.every((e) => e.mtime === 0 && e.mode === "0000644")).toBe(true);
    const manifest = JSON.parse(entries[2].bytes.toString());
    expect(manifest.files["bitgate.js"].integrity).toBe(integrityOf(entries[0].bytes));
  });

  it("SHA256SUMS checks the archives, and NOTES.md gives each bitgate.js's sha384", () => {
    const out = join(temp(), "release");
    packRelease({ outDir: out, root: standIn(), ...INFO });
    const lines = readFileSync(join(out, "SHA256SUMS"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      const [sum, file] = line.split("  ");
      expect(createHash("sha256").update(readFileSync(join(out, file))).digest("hex")).toBe(sum);
    }
    const notes = readFileSync(join(out, "NOTES.md"), "utf8");
    expect(notes).toContain("BitGate 1.2.3, built from abc1234.");
    expect(notes.match(/sha384-[A-Za-z0-9+/=]+/g)).toHaveLength(2);
  });

  it("packing the same bundles twice gives the same bytes", () => {
    const root = standIn();
    const a = packRelease({ outDir: join(temp(), "a"), root, ...INFO });
    const b = packRelease({ outDir: join(temp(), "b"), root, ...INFO });
    expect(b.sums).toBe(a.sums);
  });

  it("refuses bundles whose manifest is from another build", () => {
    const root = standIn({ version: "1.2.3", build: "0000000" });
    expect(() => packRelease({ outDir: join(temp(), "release"), root, ...INFO })).toThrow(/doesn't describe this build/);
  });

  it("refuses a bundle changed after its manifest was written", () => {
    const root = standIn();
    writeFileSync(join(root, "packages/widget/dist/bitgate.js"), "changed\n");
    expect(() => packRelease({ outDir: join(temp(), "release"), root, ...INFO })).toThrow(/doesn't describe this build/);
  });

  it("the gzip header has no name or time", () => {
    const bytes = gzipFixed(Buffer.from("x"));
    expect([...bytes.subarray(3, 10)]).toEqual([0, 0, 0, 0, 0, 2, 3]);
  });

  it("the system tar reads the archive too, where there is one", () => {
    let listing = "";
    try {
      listing = execFileSync("tar", ["-tzf", "-"], { input: gzipFixed(tarFiles([{ path: "a/b.txt", bytes: Buffer.from("hi") }])) }).toString();
    } catch {
      return;
    }
    expect(listing.trim()).toBe("a/b.txt");
  });
});

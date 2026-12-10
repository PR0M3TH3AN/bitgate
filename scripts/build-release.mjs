#!/usr/bin/env node
/**
 * Build the downloadable release files for one version, the same bytes on
 * any machine for the same commit.
 *
 * Writes into release/ (or --out <dir>):
 * - bitgate-widget-<version>.tar.gz: the drop-in elements, `bitgate.js`, its
 *   `.map` and `bitgate.json`, in a folder `bitgate-widget-<version>/`.
 * - bitgate-standalone-<version>.tar.gz: the headless engine, the same three
 *   files, in `bitgate-standalone-<version>/`.
 * - SHA256SUMS: for the two archives, in `sha256sum -c` form.
 * - NOTES.md: the version, the commit, and each `bitgate.js`'s sha384, for
 *   the release's description.
 *
 * It builds both bundles itself (scripts/bundle-meta.mjs gives the version and
 * commit), checks each manifest against its file, and refuses a build from a
 * tree with uncommitted changes unless --allow-dirty. With --tag vX.Y.Z it
 * refuses unless the tag is the package version.
 *
 * The archives are plain ustar, written here with fixed times, owners and
 * modes and gzipped with a fixed header, so nothing depends on the clock, the
 * user or the platform's tar.
 *
 * Usage: node scripts/build-release.mjs [--tag vX.Y.Z] [--out <dir>] [--allow-dirty]
 * Publishing is not done here: .github/workflows/release.yml attaches the
 * files to a draft GitHub Release, which a person publishes (docs/releasing.md).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";

import { bundleInfo, integrityOf } from "./bundle-meta.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The two bundles, and the folder each is built into. */
export const RELEASE_BUNDLES = Object.freeze([
  { name: "widget", dir: "packages/widget" },
  { name: "standalone", dir: "packages/standalone" },
]);
const FILES = ["bitgate.js", "bitgate.js.map", "bitgate.json"];

/**
 * One ustar archive of the given files, in the order given, with fixed
 * metadata: mode 644, owner 0, time 0.
 * @param {{ path: string, bytes: Buffer }[]} entries
 * @returns {Buffer}
 */
export function tarFiles(entries) {
  /** @type {Buffer[]} */
  const blocks = [];
  for (const { path, bytes } of entries) {
    if (Buffer.byteLength(path) > 100) throw new RangeError(`Path too long for ustar: ${path}`);
    const header = Buffer.alloc(512);
    const field = (/** @type {string} */ value, /** @type {number} */ offset, /** @type {number} */ length) =>
      header.write(value, offset, length, "utf8");
    const octal = (/** @type {number} */ value, /** @type {number} */ length) => value.toString(8).padStart(length - 1, "0") + "\0";
    field(path, 0, 100);
    field(octal(0o644, 8), 100, 8);
    field(octal(0, 8), 108, 8);
    field(octal(0, 8), 116, 8);
    field(octal(bytes.length, 12), 124, 12);
    field(octal(0, 12), 136, 12);
    field("        ", 148, 8);
    field("0", 156, 1);
    field("ustar\0", 257, 6);
    field("00", 263, 2);
    let sum = 0;
    for (const byte of header) sum += byte;
    field(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
    blocks.push(header, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

/**
 * Read a ustar archive written by {@link tarFiles} (or any plain ustar of
 * regular files): each entry's path and bytes. Refuses a bad header checksum,
 * a path that climbs out of the archive, and anything but a regular file.
 * @param {Buffer} tar
 * @returns {{ path: string, bytes: Buffer }[]}
 */
export function readTar(tar) {
  /** @type {{ path: string, bytes: Buffer }[]} */
  const entries = [];
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const text = (/** @type {number} */ start, /** @type {number} */ length) =>
      header.toString("utf8", start, start + length).replace(/\0[\s\S]*$/, "");
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 32 : header[i];
    if (parseInt(text(148, 8), 8) !== sum) throw new Error(`Bad tar header checksum at byte ${offset}`);
    const path = text(0, 100);
    const type = text(156, 1) || "0";
    if (type !== "0") throw new Error(`Not a regular file in the archive: ${path} (type ${type})`);
    if (path.startsWith("/") || path.split("/").includes("..")) throw new Error(`Unsafe path in the archive: ${path}`);
    const size = parseInt(text(124, 12), 8);
    entries.push({ path, bytes: Buffer.from(tar.subarray(offset + 512, offset + 512 + size)) });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

/**
 * Gzip with a fixed header: no name, time 0, and OS byte 3 everywhere.
 * @param {Buffer} bytes
 */
export function gzipFixed(bytes) {
  const out = gzipSync(bytes, { level: 9 });
  out[9] = 3;
  return out;
}

/** @param {Buffer} bytes */
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * Pack already-built bundles into `outDir`.
 * @param {{ outDir: string, version: string, build: string, root?: string }} options
 */
export function packRelease({ outDir, version, build, root = ROOT }) {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  /** @type {{ archive: string, sha256: string }[]} */
  const archives = [];
  /** @type {string[]} */
  const notes = [`BitGate ${version}, built from ${build}.`, "", "| File | sha384 integrity |", "| --- | --- |"];
  for (const { name, dir } of RELEASE_BUNDLES) {
    const folder = `bitgate-${name}-${version}`;
    const files = FILES.map((file) => ({ file, bytes: readFileSync(join(root, dir, "dist", file)) }));
    const manifest = JSON.parse(files[2].bytes.toString("utf8"));
    const integrity = integrityOf(files[0].bytes);
    if (manifest.version !== version || manifest.build !== build || manifest.files?.["bitgate.js"]?.integrity !== integrity) {
      throw new Error(`${dir}/dist/bitgate.json doesn't describe this build (${manifest.version} ${manifest.build}). Rebuild.`);
    }
    const archive = `${folder}.tar.gz`;
    const bytes = gzipFixed(tarFiles(files.map(({ file, bytes }) => ({ path: `${folder}/${file}`, bytes }))));
    writeFileSync(join(outDir, archive), bytes);
    archives.push({ archive, sha256: sha256(bytes) });
    notes.push(`| \`${folder}/bitgate.js\` | \`${integrity}\` |`);
  }
  const sums = archives.map(({ archive, sha256: sum }) => `${sum}  ${archive}`).join("\n") + "\n";
  writeFileSync(join(outDir, "SHA256SUMS"), sums);
  notes.push(
    "",
    "Check the downloads with `sha256sum -c SHA256SUMS`. To pin a vendored copy with",
    "`integrity`, see the integration guide, \"Pinning a vendored copy\". Changes are in",
    "CHANGELOG.md.",
    "",
  );
  writeFileSync(join(outDir, "NOTES.md"), notes.join("\n"));
  return { archives, sums };
}

/** @param {string[]} argv */
async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { tag: { type: "string" }, out: { type: "string" }, "allow-dirty": { type: "boolean" } },
  });
  const info = bundleInfo();
  if (values.tag !== undefined && values.tag !== `v${info.version}`) {
    throw new Error(`The tag ${values.tag} isn't the package version v${info.version}.`);
  }
  if (info.build.endsWith("-dirty") && !values["allow-dirty"]) {
    throw new Error(`The tree has uncommitted changes (build ${info.build}). Commit them, or pass --allow-dirty to try it out.`);
  }
  for (const { dir } of RELEASE_BUNDLES) {
    execFileSync(process.execPath, ["build.mjs"], { cwd: join(ROOT, dir), stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, BITGATE_BUILD: info.build } });
  }
  const outDir = resolve(values.out ?? join(ROOT, "release"));
  const { sums } = packRelease({ outDir, version: info.version, build: info.build });
  process.stdout.write(`BitGate ${info.version} (${info.build}) in ${outDir}:\n${sums}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`release: ${error.message}`);
    process.exit(1);
  });
}

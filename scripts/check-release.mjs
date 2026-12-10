#!/usr/bin/env node
/**
 * Check a release's files the way someone downloading them would use them.
 *
 * 1. The files: SHA256SUMS matches both archives, named
 *    bitgate-{widget,standalone}-<version>.tar.gz.
 * 2. Unpacked: each archive holds one folder with bitgate.js, its map and
 *    bitgate.json, and the manifest's version and sha384 hashes match.
 * 3. In Node: the unpacked standalone file decides and explains, and its
 *    VERSION is the release's.
 * 4. In Chrome: scripts/check-browser.mjs runs every page against the
 *    unpacked files, pinned with their manifests' hashes. That includes the
 *    definition of done (dod.html) and the one-script page.
 *
 * Usage:
 *   node scripts/check-release.mjs                 build the release from this commit, then check it
 *   node scripts/check-release.mjs --dir <folder>  check release files already there, e.g. downloaded
 *   (--allow-dirty passes through to the build, to try it with uncommitted changes)
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";

import { RELEASE_BUNDLES, readTar } from "./build-release.mjs";
import { integrityOf } from "./bundle-meta.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FILES = ["bitgate.js", "bitgate.js.map", "bitgate.json"];

const { values } = parseArgs({ options: { dir: { type: "string" }, "allow-dirty": { type: "boolean" } } });
const work = mkdtempSync(join(tmpdir(), "bitgate-release-check-"));
/** @param {string} message */
const fail = (message) => {
  rmSync(work, { recursive: true, force: true });
  console.error(`release: ${message}`);
  process.exit(1);
};

try {
  let dir = values.dir ? resolve(values.dir) : join(work, "release");
  if (!values.dir) {
    execFileSync(process.execPath, [join(ROOT, "scripts/build-release.mjs"), "--out", dir, ...(values["allow-dirty"] ? ["--allow-dirty"] : [])], {
      stdio: ["ignore", "ignore", "inherit"],
    });
  }
  if (!existsSync(join(dir, "SHA256SUMS"))) fail(`no SHA256SUMS in ${dir}`);

  // 1. The files and their sums.
  const sums = readFileSync(join(dir, "SHA256SUMS"), "utf8").trim().split("\n").map((line) => line.split(/\s+\*?/));
  const names = sums.map(([, name]) => name).sort();
  const version = names[0]?.match(/^bitgate-(?:widget|standalone)-(.+)\.tar\.gz$/)?.[1];
  const expected = RELEASE_BUNDLES.map(({ name }) => `bitgate-${name}-${version}.tar.gz`).sort();
  if (!version || JSON.stringify(names) !== JSON.stringify(expected)) fail(`SHA256SUMS lists ${names.join(", ")}; expected ${expected.join(", ")}`);
  for (const [sum, name] of sums) {
    const actual = createHash("sha256").update(readFileSync(join(dir, name))).digest("hex");
    if (actual !== sum) fail(`${name}: sha256 ${actual}, but SHA256SUMS says ${sum}`);
  }
  console.log(`release ${version}: SHA256SUMS ok`);

  // 2. Unpacked, with their manifests.
  /** @type {Record<string, string>} */
  const unpacked = {};
  let build = "";
  for (const { name } of RELEASE_BUNDLES) {
    const folder = `bitgate-${name}-${version}`;
    const entries = readTar(gunzipSync(readFileSync(join(dir, `${folder}.tar.gz`))));
    const paths = entries.map((entry) => entry.path);
    if (JSON.stringify(paths) !== JSON.stringify(FILES.map((file) => `${folder}/${file}`))) fail(`${folder}.tar.gz holds ${paths.join(", ")}`);
    mkdirSync(join(work, folder), { recursive: true });
    for (const { path, bytes } of entries) writeFileSync(join(work, path), bytes);
    const manifest = JSON.parse(readFileSync(join(work, folder, "bitgate.json"), "utf8"));
    if (manifest.version !== version) fail(`${folder}/bitgate.json says version ${manifest.version}`);
    for (const file of ["bitgate.js", "bitgate.js.map"]) {
      const actual = integrityOf(readFileSync(join(work, folder, file)));
      if (manifest.files?.[file]?.integrity !== actual) fail(`${folder}/${file} doesn't match its bitgate.json`);
    }
    if (build && manifest.build !== build) fail(`the two archives are from different builds (${build}, ${manifest.build})`);
    build = manifest.build;
    unpacked[name] = join(work, folder);
  }
  console.log(`release ${version}: both archives unpacked, manifests ok (build ${build})`);

  // 3. In Node: the headless file decides and explains.
  const engine = await import(pathToFileURL(join(unpacked.standalone, "bitgate.js")).href);
  const ROOT_KEY = "a1".repeat(32);
  const BLOCKED = "d4".repeat(32);
  const authority = engine.createAuthorityState({ root: ROOT_KEY, actors: { [ROOT_KEY]: ["super_admin"] } });
  const admin = engine.reduceAdminState([{ actor: ROOT_KEY, kind: "user-deny", targets: [{ type: "user", pubkey: BLOCKED }], createdAt: 1 }], authority);
  const snapshot = engine.createSnapshot({ authority, admin, trust: { contacts: new Set() }, reports: new Map(), trustedMutes: new Map() });
  const policy = engine.createPolicyDefinition({
    id: "release", version: "1",
    profiles: { feed: { name: "feed", administrativeDeny: { visibility: "hide" }, reports: {}, mutes: {} } },
  });
  const decision = engine.evaluateTarget({ type: "user", pubkey: BLOCKED }, snapshot, { surface: "feed", policyProfile: "feed", policy, now: 2 });
  const why = engine.explain(decision, { action: "view" });
  if (engine.VERSION !== version || engine.BUILD !== build) fail(`the standalone file says ${engine.VERSION} (${engine.BUILD})`);
  if (decision.visibility.effect !== "hide" || !/^Hidden because /.test(why.text)) fail(`the standalone file decided ${decision.visibility.effect}: ${why.text}`);
  console.log(`release ${version}: the standalone file decides and explains in Node`);

  // 4. In Chrome, every page, against the unpacked files.
  console.log(`release ${version}: in Chrome`);
  execFileSync(process.execPath, [join(ROOT, "scripts/check-browser.mjs")], {
    stdio: "inherit",
    env: { ...process.env, BITGATE_WIDGET_DIR: unpacked.widget, BITGATE_STANDALONE_DIR: unpacked.standalone, BITGATE_VERSION: version },
  });
  console.log(`release ${version} (${build}): ok`);
} catch (error) {
  fail(/** @type {Error} */ (error).message.split("\n")[0]);
} finally {
  rmSync(work, { recursive: true, force: true });
}

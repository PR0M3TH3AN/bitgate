/**
 * Shared by the two browser builds (packages/widget, packages/standalone):
 * which version and commit a bundle is, the banner that says so, and the
 * `bitgate.json` manifest written next to it with each file's size and
 * sha384 integrity hash.
 *
 * - The version is the root package.json's.
 * - The build is BITGATE_BUILD if set, else Vercel's commit, else
 *   `git rev-parse --short=7 HEAD` (with `-dirty` for uncommitted changes),
 *   else "unknown".
 *
 * Nothing in a bundle or its manifest depends on the clock, so building the
 * same commit twice gives the same bytes and the same hashes.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** @param {string[]} args */
function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

/** @returns {{ version: string, build: string }} */
export function bundleInfo() {
  const version = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  let build = process.env.BITGATE_BUILD || process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) || "";
  if (!build) {
    try {
      build = git(["rev-parse", "--short=7", "HEAD"]) + (git(["status", "--porcelain"]) ? "-dirty" : "");
    } catch {
      build = "unknown";
    }
  }
  return { version, build };
}

/**
 * The first line of a bundle: `BitGate 0.1.0 (abc1234), <what>, MIT, <repo>`.
 * @param {string} what
 * @param {{ version: string, build: string }} info
 */
export function bundleBanner(what, info) {
  return `/*! BitGate ${info.version} (${info.build}) — ${what} — MIT — https://github.com/PR0M3TH3AN/bitgate */`;
}

/**
 * Writes `VERSION` and `BUILD` into @bitgate/core's version module as the
 * bundle is built.
 * @param {{ version: string, build: string }} info
 * @returns {import("esbuild").Plugin}
 */
export function versionPlugin(info) {
  return {
    name: "bitgate-version",
    setup(build) {
      build.onLoad({ filter: /[/\\]core[/\\]src[/\\]version\.js$/ }, () => ({
        contents: `export const VERSION = ${JSON.stringify(info.version)};\nexport const BUILD = ${JSON.stringify(info.build)};\n`,
        loader: "js",
      }));
    },
  };
}

/** @param {Buffer} bytes */
export function integrityOf(bytes) {
  return `sha384-${createHash("sha384").update(bytes).digest("base64")}`;
}

/**
 * Write `bitgate.json` into `dir`: the name, version and build, and each
 * file's size and integrity, for pinning a vendored copy.
 * @param {string} dir
 * @param {string} name
 * @param {{ version: string, build: string }} info
 * @param {string[]} files
 */
export function writeManifest(dir, name, info, files) {
  /** @type {Record<string, { bytes: number, integrity: string }>} */
  const entries = {};
  for (const file of files) {
    const bytes = readFileSync(join(dir, file));
    entries[file] = { bytes: bytes.length, integrity: integrityOf(bytes) };
  }
  const manifest = { name, version: info.version, build: info.build, files: entries };
  writeFileSync(join(dir, "bitgate.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

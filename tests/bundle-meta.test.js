// The browser bundles' version, build, banner and bitgate.json manifest
// (scripts/bundle-meta.mjs). Builds into memory; nothing is written to dist.

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";

import { bundleBanner, bundleInfo, integrityOf, versionPlugin, writeManifest } from "../scripts/bundle-meta.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const INFO = { version: "9.8.7", build: "abc1234" };

/** @param {{ version: string, build: string }} info */
async function bundleStandalone(info) {
  const result = await build({
    entryPoints: [join(ROOT, "packages/standalone/src/index.js")],
    bundle: true,
    format: "esm",
    platform: "browser",
    minify: true,
    write: false,
    banner: { js: bundleBanner("headless standalone", info) },
    plugins: [versionPlugin(info)],
  });
  return result.outputFiles[0].text;
}

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

describe("bundle metadata", () => {
  it("the build is BITGATE_BUILD when set, and the version is the root package's", () => {
    process.env.BITGATE_BUILD = "test123";
    expect(bundleInfo()).toEqual({ version: JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version, build: "test123" });
  });

  it("otherwise Vercel's commit, shortened", () => {
    delete process.env.BITGATE_BUILD;
    process.env.VERCEL_GIT_COMMIT_SHA = "0123456789abcdef0123456789abcdef01234567";
    expect(bundleInfo().build).toBe("0123456");
  });

  it("otherwise the git commit, marked -dirty for uncommitted changes", () => {
    delete process.env.BITGATE_BUILD;
    delete process.env.VERCEL_GIT_COMMIT_SHA;
    expect(bundleInfo().build).toMatch(/^([0-9a-f]{7}(-dirty)?|unknown)$/);
  });

  it("a bundle starts with a banner naming the version and build, and exports both", async () => {
    const text = await bundleStandalone(INFO);
    expect(text.split("\n")[0]).toBe(
      "/*! BitGate 9.8.7 (abc1234) — headless standalone — MIT — https://github.com/PR0M3TH3AN/bitgate */",
    );
    const dir = mkdtempSync(join(tmpdir(), "bitgate-meta-"));
    try {
      writeFileSync(join(dir, "bundle.mjs"), text);
      const loaded = await import(join(dir, "bundle.mjs"));
      expect(loaded.VERSION).toBe("9.8.7");
      expect(loaded.BUILD).toBe("abc1234");
      expect(typeof loaded.evaluateTarget).toBe("function");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("building the same source twice gives the same bytes, so the same hash", async () => {
    expect(integrityOf(Buffer.from(await bundleStandalone(INFO)))).toBe(integrityOf(Buffer.from(await bundleStandalone(INFO))));
  });

  it("bitgate.json gives each file's size and sha384 integrity", () => {
    const dir = mkdtempSync(join(tmpdir(), "bitgate-meta-"));
    try {
      writeFileSync(join(dir, "bitgate.js"), "export const x = 1;\n");
      const manifest = writeManifest(dir, "@bitgate/test", INFO, ["bitgate.js"]);
      const expected = `sha384-${createHash("sha384").update("export const x = 1;\n").digest("base64")}`;
      expect(manifest).toEqual({
        name: "@bitgate/test",
        version: "9.8.7",
        build: "abc1234",
        files: { "bitgate.js": { bytes: 20, integrity: expected } },
      });
      expect(JSON.parse(readFileSync(join(dir, "bitgate.json"), "utf8"))).toEqual(manifest);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

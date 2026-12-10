import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { BUILD, VERSION } from "../src/index.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const versionOf = (/** @type {string} */ path) => JSON.parse(readFileSync(join(ROOT, path), "utf8")).version;

describe("VERSION and BUILD", () => {
  it("VERSION is the root package's version, and every package's", () => {
    expect(VERSION).toBe(versionOf("package.json"));
    for (const name of readdirSync(join(ROOT, "packages"))) {
      expect(versionOf(`packages/${name}/package.json`), name).toBe(VERSION);
    }
  });

  it("BUILD is null from source: only a browser bundle names its commit", () => {
    expect(BUILD).toBeNull();
  });
});

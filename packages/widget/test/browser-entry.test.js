// browser.js, the bundle's entry, defines every element as it loads; the npm
// entry, index.js, defines nothing until asked. Run against a stand-in
// custom-element registry; the real browser is scripts/check-browser.mjs.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** @type {Map<string, unknown>} */
let registry;
const saved = { HTMLElement: globalThis.HTMLElement, customElements: globalThis.customElements };

beforeEach(() => {
  registry = new Map();
  vi.resetModules();
  Object.assign(globalThis, {
    HTMLElement: class {},
    customElements: {
      get: (/** @type {string} */ name) => registry.get(name),
      define: (/** @type {string} */ name, /** @type {unknown} */ constructor) => {
        if (registry.has(name)) throw new Error(`${name} already defined`);
        registry.set(name, constructor);
      },
    },
  });
});
afterEach(() => {
  Object.assign(globalThis, saved);
  vi.resetModules();
});

describe("which entry defines the elements", () => {
  it("the npm entry defines nothing on import", async () => {
    await import("../src/index.js");
    expect(registry.size).toBe(0);
  });

  it("the bundle's entry defines every element as it loads", async () => {
    const entry = await import("../src/browser.js");
    for (const name of ["bitgate-provider", "bitgate-veil", "bitgate-status", "bitgate-report", "bitgate-admin-panel"]) {
      expect(registry.has(name), name).toBe(true);
    }
    expect(entry.defineBitGateElements()).toEqual([]);
  });

  it("the bundle's entry has the npm entry's exports", async () => {
    const npm = Object.keys(await import("../src/index.js")).sort();
    vi.resetModules();
    registry.clear();
    const bundle = Object.keys(await import("../src/browser.js")).sort();
    expect(bundle).toEqual(npm);
  });

  it("an element the page defined first is left alone", async () => {
    const mine = class {};
    registry.set("bitgate-veil", mine);
    await import("../src/browser.js");
    expect(registry.get("bitgate-veil")).toBe(mine);
    expect(registry.has("bitgate-provider")).toBe(true);
  });
});

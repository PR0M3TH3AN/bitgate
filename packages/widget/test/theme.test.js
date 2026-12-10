// The theme tokens: --bitgate-* set anywhere above an element, the older
// --gov-* still honoured, and the defaults unchanged. The real cascade is
// checked in a browser by scripts/check-browser.mjs; these pin the CSS text.

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { BASE_STYLES, THEME_DEFAULTS, themeVar } from "../src/index.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
// The CSS the elements ship: the shared styles, and each element's own
// <style> block as written in its source.
const sheets = [
  { name: "BASE_STYLES", text: BASE_STYLES },
  ...readdirSync(SRC)
    .filter((name) => name.endsWith(".js"))
    .flatMap((name) =>
      [...readFileSync(join(SRC, name), "utf8").matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => ({ name, text: m[1] })),
    ),
];

describe("theme tokens", () => {
  it("a token reads --bitgate-* first, then --gov-*", () => {
    expect(themeVar("warn")).toBe("var(--bitgate-warn, var(--gov-warn))");
  });

  it("the defaults are the ones the elements always had", () => {
    expect(THEME_DEFAULTS).toEqual({
      fg: "currentColor",
      muted: "color-mix(in srgb, currentColor 60%, transparent)",
      border: "color-mix(in srgb, currentColor 20%, transparent)",
      surface: "color-mix(in srgb, canvas 96%, currentColor)",
      warn: "#b45309",
      danger: "#b91c1c",
      radius: "8px",
    });
    for (const [name, value] of Object.entries(THEME_DEFAULTS)) {
      expect(BASE_STYLES).toContain(`--gov-${name}: ${value};`);
    }
  });

  it("no element sets a --bitgate-* token, so a page's value reaches every element", () => {
    expect(sheets.length).toBeGreaterThan(2);
    for (const { name, text } of sheets) {
      expect(text, name).not.toMatch(/--bitgate-[a-z]+\s*:/);
    }
  });

  it("every use of a token goes through themeVar, so both names work everywhere", () => {
    for (const { name, text } of sheets) {
      expect(text.replace(/var\(--bitgate-[a-z]+, var\(--gov-[a-z]+\)\)/g, "").match(/var\(--gov-[a-z]+\)/g), name).toBeNull();
    }
    expect(BASE_STYLES).toContain("color: var(--bitgate-fg, var(--gov-fg));");
    expect(BASE_STYLES).toContain("border-radius: var(--bitgate-radius, var(--gov-radius));");
  });
});

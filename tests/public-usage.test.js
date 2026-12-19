import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { it, expect } from "vitest";

const read = (file) => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const prefix = "packages/site/public/";
const install = read(prefix + "assets/public-usage.js");
const origin = "https://gate.bitblocks.network";

it("runs only on official public pages, never on the demo or a mirror", () => {
  for (const [page, pathname, surface] of [
    ["index", "/", "landing"], ["docs", "/docs", "docs"], ["demo", "/demo", undefined],
  ]) {
    const html = read(prefix + page + ".html");
    expect(html.includes('id="usage-sharing"')).toBe(Boolean(surface));
    expect(html.includes('src="/assets/usage.js"')).toBe(Boolean(surface));
    expect(html.includes('src="/assets/public-usage.js"')).toBe(Boolean(surface));
    const calls = [];
    const window = { BitPulseUsage: { install: (options) => calls.push(options) } };
    for (const location of [
      { pathname, origin: "https://preview.invalid" }, { pathname, origin, search: "?x" }, { pathname, origin },
    ]) runInNewContext(install, { window, location });
    expect(calls.map((call) => [call.app, call.surface])).toEqual(surface ? [["bitgate", surface]] : []);
  }
  const rules = JSON.parse(read("vercel.json")).headers;
  expect(rules.filter((rule) => JSON.stringify(rule).includes("https://collect.relay.bitblocks.network/v1/totals"))
    .map((rule) => rule.source)).toEqual(["/", "/docs"]);
});

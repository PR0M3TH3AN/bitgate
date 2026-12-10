// Pins examples/access-gate.mjs and examples/transaction-gate.mjs, the
// README's two examples that aren't moderation: each file is run as a reader
// would run it, and its output is the expected one.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const run = (/** @type {string} */ name) =>
  execFileSync(process.execPath, [fileURLToPath(new URL(`../examples/${name}`, import.meta.url))], {
    encoding: "utf8",
  })
    .trim()
    .split("\n");

describe("examples that aren't moderation", () => {
  it("access gate: anyone reads the members' thread, only members reply", () => {
    expect(run("access-gate.mjs")).toEqual([
      "Alice: read allow, reply allow. Replies and reactions are open.",
      "Bob: read allow, reply deny. Replies and reactions are off because only members can reply here.",
    ]);
  });

  it("transaction gate: scam reports hold a tip, not the posts", () => {
    expect(run("transaction-gate.mjs")).toEqual([
      "Dana: posts allow, tip allow. Payment is open.",
      "Eli: posts allow, tip require-review. Payment needs a review because 2 people you trust reported this for scam.",
      "Fay: posts allow, tip deny. Payment is off because 4 people you trust reported this for scam.",
    ]);
  });
});

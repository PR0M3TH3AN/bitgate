#!/usr/bin/env node
/**
 * Install the published packages into a clean project outside this repository
 * and use them there, the way an application would.
 *
 * 1. `npm pack` each public package (what `npm publish` would upload).
 * 2. Install the tarballs into a fresh project in a temporary directory, so
 *    nothing resolves through the workspace.
 * 3. Import every path each package's `exports` map names, check each
 *    resolves inside the consumer's node_modules, and run a signed round
 *    trip: a root's block, read by createBitGate and checked by verifyEvent.
 * 4. Type-check a TypeScript file against the shipped `.d.ts` files.
 * 5. Import the standalone `bitgate.js` by a relative path, as a static site
 *    vendoring it would.
 *
 * Needs `npm run build:types` and `npm run build:standalone` first, and the
 * registry (or npm's cache) for @bitgate/verify's two @noble dependencies.
 *
 * Usage: node scripts/check-consumer.mjs [--keep]
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES = ["core", "nostr", "verify", "runtime", "widget", "bitvid-compat"];
const keep = process.argv.includes("--keep");

const need = [
  ...PACKAGES.map((name) => `packages/${name}/dist/types/index.d.ts`),
  "packages/standalone/dist/bitgate.js",
];
const missing = need.filter((path) => !existsSync(join(ROOT, path)));
if (missing.length) {
  console.error(`Missing build output: ${missing.join(", ")}.\nRun npm run build:types && npm run build:standalone first.`);
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), "bitgate-consumer-"));
const tarballs = join(work, "tarballs");
const app = join(work, "app");
mkdirSync(tarballs);
mkdirSync(app);

/** @param {string} command @param {string[]} args @param {string} cwd */
const run = (command, args, cwd) => execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

let failed = false;
try {
  // 1. Pack.
  /** @type {Record<string, string>} */
  const dependencies = {};
  /** @type {Record<string, any>} */
  const manifests = {};
  for (const name of PACKAGES) {
    const dir = join(ROOT, "packages", name);
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    manifests[manifest.name] = manifest;
    const [packed] = JSON.parse(run("npm", ["pack", "--json", "--pack-destination", tarballs], dir));
    const files = packed.files.map((/** @type {{ path: string }} */ file) => file.path);
    const stray = files.filter((/** @type {string} */ path) => /(^|\/)(test|tests)\//.test(path));
    if (stray.length) throw new Error(`${manifest.name} would publish test files: ${stray.slice(0, 3).join(", ")}`);
    dependencies[manifest.name] = `file:${join(tarballs, packed.filename)}`;
    console.log(`packed ${manifest.name}@${manifest.version}: ${files.length} files`);
  }

  // 2. Install into a clean project.
  writeFileSync(
    join(app, "package.json"),
    JSON.stringify({ name: "bitgate-consumer", private: true, type: "module", dependencies }, null, 2),
  );
  run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", "--prefer-offline"], app);
  console.log("installed into a clean project");

  // 3. Every export path resolves inside the consumer, and the round trip runs.
  /** @type {string[]} */
  const specifiers = [];
  for (const [name, manifest] of Object.entries(manifests)) {
    for (const key of Object.keys(manifest.exports ?? { ".": null })) {
      if (key.includes("*")) continue;
      specifiers.push(key === "." ? name : `${name}/${key.slice(2)}`);
    }
  }
  writeFileSync(
    join(app, "consumer.mjs"),
    `import { schnorr } from "@noble/curves/secp256k1";
import { createPolicyDefinition } from "@bitgate/core";
import { encodeContribution } from "@bitgate/nostr";
import { computeEventId, verifyEvent } from "@bitgate/verify";
import { createBitGate, createMemoryTransport } from "@bitgate/runtime";

const specifiers = ${JSON.stringify(specifiers)};
const here = new URL("./node_modules/", import.meta.url).href;
for (const specifier of specifiers) {
  const resolved = import.meta.resolve(specifier);
  if (!resolved.startsWith(here)) throw new Error(specifier + " resolved outside the consumer: " + resolved);
  const module = await import(specifier);
  if (Object.keys(module).length === 0) throw new Error(specifier + " exports nothing");
}

// A root's signed block, read the way a page would.
const hex = (bytes) => Buffer.from(bytes).toString("hex");
const secret = "01".padStart(64, "0");
const root = hex(schnorr.getPublicKey(secret));
const blocked = "b0".repeat(32);
const now = 1_750_000_000;
const template = encodeContribution({ actor: root, kind: "user-deny", targets: [{ type: "user", pubkey: blocked }] }, "consumer");
const unsigned = { ...template, pubkey: root, created_at: now };
const id = computeEventId(unsigned);
const event = { ...unsigned, id, sig: hex(schnorr.sign(id, secret, new Uint8Array(32))) };

const gate = createBitGate({
  applicationId: "consumer",
  namespace: "consumer",
  root,
  transport: createMemoryTransport([event]),
  verifySignature: verifyEvent,
  policy: createPolicyDefinition({
    id: "consumer",
    version: "1",
    profiles: { feed: { name: "feed", administrativeDeny: { visibility: "hide" }, reports: {}, mutes: {} } },
  }),
  now: () => now,
  logger: { info() {}, error() {} },
  loadRetryDelays: [],
});
await gate.loadAdministrativeState();
const decision = gate.evaluate({ item: blocked });
gate.destroy();
if (decision.visibility.effect !== "hide") throw new Error("expected hide, got " + decision.visibility.effect);
console.log("imported " + specifiers.length + " export paths; signed round trip: " + decision.visibility.effect);
`,
  );
  process.stdout.write(run("node", ["consumer.mjs"], app));

  // 4. Types from the shipped .d.ts files.
  writeFileSync(
    join(app, "consumer.ts"),
    `import { createBitGate, createMemoryTransport } from "@bitgate/runtime";
import type { GovernanceDecision, PolicyDefinition } from "@bitgate/core";
import { decodeContribution } from "@bitgate/nostr";
import { verifyEvent } from "@bitgate/verify";
import { defineBitGateElements } from "@bitgate/widget";

declare const policy: PolicyDefinition;
const gate = createBitGate({ applicationId: "a", namespace: "a", transport: createMemoryTransport(), verifySignature: verifyEvent, policy });
const decision: GovernanceDecision = gate.evaluate({ item: "b0".repeat(32) });
const effect: string = decision.visibility.effect;
void effect;
void decodeContribution;
void defineBitGateElements;
`,
  );
  writeFileSync(
    join(app, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { module: "nodenext", moduleResolution: "nodenext", target: "es2022", strict: true, noEmit: true, skipLibCheck: false, types: [] },
      files: ["consumer.ts"],
    }),
  );
  run("node", [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.json"], app);
  console.log("type-checked against the shipped .d.ts files");

  // 5. The standalone file, vendored and imported by a relative path.
  copyFileSync(join(ROOT, "packages/standalone/dist/bitgate.js"), join(app, "bitgate.js"));
  writeFileSync(
    join(app, "standalone.mjs"),
    `const bitgate = await import("./bitgate.js");
for (const name of ["createPolicyDefinition", "evaluateTarget", "explain", "encodeContribution"]) {
  if (typeof bitgate[name] !== "function") throw new Error("standalone bitgate.js lacks " + name);
}
console.log("standalone bitgate.js: " + Object.keys(bitgate).length + " exports");
`,
  );
  process.stdout.write(run("node", ["standalone.mjs"], app));
} catch (error) {
  failed = true;
  const detail = /** @type {any} */ (error);
  console.error(detail.stderr || detail.stdout || detail.message);
} finally {
  if (keep) console.log(`kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}

if (failed) process.exit(1);
console.log("clean consumer: ok");

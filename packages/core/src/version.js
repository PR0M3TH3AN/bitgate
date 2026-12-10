/**
 * Which BitGate this is.
 *
 * `VERSION` is the library version, kept equal to the root and `@bitgate/core`
 * `package.json` versions (`packages/core/test/version.test.js` checks it).
 *
 * `BUILD` names the commit a browser bundle was built from, such as
 * `"abc1234"`, with `-dirty` when the tree had uncommitted changes. It is
 * `null` when BitGate runs from source or from npm, where the package version
 * says it all. The bundles' build step writes both values into this module
 * (`scripts/bundle-meta.mjs`), so a shipped file can't drift from its package.
 *
 * Nothing is put on `window`: import them like any other export.
 */
export const VERSION = "0.1.0";

/** @type {string|null} */
export const BUILD = null;

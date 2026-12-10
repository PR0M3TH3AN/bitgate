# Releasing BitGate

A release is a draft GitHub Release with the two browser files packed for
download. Making one is the owner's decision: a release of `next` to `main`
deploys bitgate.vercel.app, and a tag is what starts the release build.
Nothing goes to npm.

## What a release holds

| File | What it is |
| --- | --- |
| `bitgate-widget-<version>.tar.gz` | the drop-in elements: `bitgate.js`, `bitgate.js.map` and `bitgate.json`, in a folder `bitgate-widget-<version>/` |
| `bitgate-standalone-<version>.tar.gz` | the headless engine: the same three files, in `bitgate-standalone-<version>/` |
| `SHA256SUMS` | the two archives' sha256, for `sha256sum -c SHA256SUMS` |

The release's description gives the version, the commit it was built from, and
each `bitgate.js`'s sha384 integrity, the same values as in its `bitgate.json`.

**The same commit gives the same files.** The bundles don't depend on the clock
(`scripts/bundle-meta.mjs`), and the archives are written with fixed times,
owners and modes and a fixed gzip header (`scripts/build-release.mjs`). Anyone
can check a release by building it:

```bash
git checkout v0.1.0
npm ci
npm run build:release
cat release/SHA256SUMS    # compare with the release's SHA256SUMS
```

## Using a release

```bash
sha256sum -c SHA256SUMS
tar -xzf bitgate-widget-0.1.0.tar.gz
cp bitgate-widget-0.1.0/bitgate.js* your-site/vendor/bitgate/
```

Then pin it with the sha384 from `bitgate.json`: see the integration guide,
"Pinning a vendored copy".

## Making one

1. `next` is merged to `main` (the owner's word).
2. The version in every `package.json` is the one to release. The tests check
   they all agree (`packages/core/test/version.test.js`).
3. Someone the owner names pushes the tag, `vX.Y.Z` for that version, on the
   `main` commit:

   ```bash
   git tag v0.1.0 <main commit>
   git push origin v0.1.0
   ```

4. `.github/workflows/release.yml` runs the whole gate (lint, tests, types,
   the clean-consumer check), builds and packs both bundles, loads them in
   Chrome (`check:browser`), and attaches the files to a **draft** release. It
   refuses a tag that isn't the package version.
5. A person reads the draft, adds notes from `CHANGELOG.md`, and publishes it.
   Until then nobody else sees it.

To try the packing without a tag: `npm run build:release` (it refuses a tree
with uncommitted changes; add `-- --allow-dirty` to try anyway). The files go
in `release/`, which git ignores.

---
okf_version: "0.3"
title: ForgeHands knowledge
description: Operational reference for working on ForgeHands.
license: MIT
---

# ForgeHands knowledge

- [Labels and routing](labels.md) - Understand what a label does before applying it.
- [CI and image verification](ci.md) - Verify the exact revision and distinguish tests from publishing.
- [Release workflow](releases.md) - Prepare a release candidate without publishing it prematurely.

The [repository README](https://github.com/BelphegorPrime/forgeHands/blob/master/README.md)
and the checked-in workflows remain authoritative. This bundle describes
behaviour; it does not grant permissions or configure routes.

## Maintaining the bundle

Run `node tools/okf-inventory.mjs --write` after changing files in this bundle.
Commit `inventory.json` with the changed files. The manifest records SHA-256
hashes of every other tracked bundle file, relative to this directory.

To update the inventory automatically before commits, run
`git config --local core.hooksPath .githooks` **only if you are not already
using a hooks path**. Otherwise, add `node tools/okf-inventory.mjs --staged`
to your existing pre-commit hook. It hashes staged bytes, not unstaged edits.
CI checks the manifest even if you do not install the hook.

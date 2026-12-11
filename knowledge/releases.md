---
type: Playbook
title: Release workflow
description: Prepare a release candidate without publishing it prematurely.
---

# Release workflow

- Keep version bumps out of feature PRs. The maintainer makes a separate
  release commit updating `package.json`, `package-lock.json`, and the changelog.
- Review [CI and image verification](ci.md) and check the upgrade notes before
  offering the candidate. Verify the image published for the exact revision.
- A prerelease image uses a tag such as `1.0.0-rc.8` without the leading
  `v`; do not infer the image tag from the Git tag.

Sources: [Repository release conventions](https://github.com/BelphegorPrime/forgeHands/blob/master/AGENTS.md#commits-pull-requests-releases)
and [upgrade notes](https://github.com/BelphegorPrime/forgeHands/blob/master/docs/UPGRADING.md).

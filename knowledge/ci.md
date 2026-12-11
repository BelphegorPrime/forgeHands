---
type: Playbook
title: CI and image verification
description: Verify the exact revision and distinguish tests from publishing.
---

# CI and image verification

1. Check Forgejo lint, type checking and tests for the exact proposed commit.
2. In GitHub Actions, check **Test**, **Build image once**, and the isolated
   image E2E jobs for **amd64** and **arm64**. Those jobs exercise the built image.
3. For a release, check **Publish tested image** separately and verify the
   resulting image reference. A successful PR run with publishing skipped
   is not proof that the image was published.

Sources: [Forgejo CI](https://github.com/BelphegorPrime/forgeHands/blob/master/.forgejo/workflows/ci.yaml)
and [GitHub image pipeline](https://github.com/BelphegorPrime/forgeHands/blob/master/.github/workflows/ghcr.yml).

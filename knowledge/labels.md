---
type: Reference
title: Labels and routing
description: Understand what a label does before applying it.
---

# Labels and routing

- In direct mode, `LABEL_ROUTES` defines routing. The standard examples are
  `ai:plan` for planning, `ai:ready` for implementation, and `ai:escalate`
  for a stronger worker. Check the deployment's configured routes before
  applying labels; these names alone are not permissions.
- Open issue dependencies can prevent a new run from starting. A queued or
  running job for the same issue and label does not get a duplicate start.
- Inspect the active configuration and issue state before changing labels.
  Removing and re-adding a trigger label can start work.

Source: [Direct-mode loop and label configuration](https://github.com/BelphegorPrime/forgeHands/blob/master/README.md#how-the-loop-works-direct-mode).

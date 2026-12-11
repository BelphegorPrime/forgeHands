# Troubleshooting ForgeHands

Start with the symptom you can observe. Keep credentials and webhook payloads
out of issue comments and shared logs.

## No worker starts

- **No delivery in the forge:** Check the webhook URL, event selection and TLS
  trust from the forge host. A successful `/healthz` only proves that ForgeHands
  is listening. Use the [forge setup guide](../README.md#forge-setup) to verify
  the event and signature settings.
- **Delivery succeeds, but nothing runs:** Check the exact repository and sender
  allowlists, configured label route and `DRY_RUN`. For an accepted event, the
  [status view](../README.md#status-page-and-metrics) can distinguish a queued run
  from an open dependency, a pause, or a capacity limit. Check those before
  reapplying a label, which can start work.
- **OpenHands rejects the start:** Check the API URL from the ForgeHands
  container, the OpenHands backend key and worker profile. They are separate
  from the model provider's credentials. See [OpenHands setup](../README.md#openhands-setup).
- **The worker starts but cannot clone or push:** Check network access from the
  worker and the dedicated account's repository permissions. A successful
  checkout in your own shell only verifies your account and network path.

## A pull request is not moving

- Check the CI result and review on the **current head commit**. An earlier
  successful run or approval is not proof for a new commit. See
  [CI events and review](../README.md#ci-events-fix-round-and-review).
- Check whether the PR is still a draft, has conflicts, or needs a human or
  security approval. Follow the [merge policy](../README.md#auto-merge)
  rather than removing blocking labels or retrying blindly.

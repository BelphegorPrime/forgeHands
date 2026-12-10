# Getting started with ForgeHands

This guide takes you from a Docker install to one draft pull request in a disposable **Forgejo** repository. It uses **direct mode**, so ForgeHands starts the OpenHands worker itself. Reviews and automatic merging are not enabled in this walkthrough.

## 1. Prepare a test repository and worker profile

- Install Docker with the Compose plugin. Have a running OpenHands Agent Canvas backend with a model configured and a worker profile that can use Git. Copy the profile UUID from `GET /api/agent-profiles`.
- Create a private test repository such as `team/forgehands-demo`, initialized with a README and with issues and pull requests enabled. Create the label `ai:ready`.
- Use a dedicated, non-admin Forgejo account with write access to this repository. Create a token for that account with access to the repository and issue operations. The OpenHands worker will use the same credentials for this example. Use a disposable repository and do not give the worker access to production repositories or secrets.
- Make sure ForgeHands can reach the Forgejo and OpenHands APIs, the OpenHands worker can reach Forgejo, and Forgejo can deliver webhooks to ForgeHands. In a container, `localhost` means that container, not the Docker host. If OpenHands is on a different Compose network, use a reachable address or explicitly connect the services to a shared network.

## 2. Configure and start ForgeHands

Use the repository's [Compose file](../compose.yaml):

```sh
git clone https://github.com/BelphegorPrime/ForgeHands.git
cd ForgeHands
umask 077
cp -n .env.example .env
openssl rand -hex 32  # generate the Forgejo webhook secret
```

For a new install, replace the contents of `.env` with the example below. Replace every placeholder, including the repository, your Forgejo login and the profile UUID. Keep the JSON on one line. `OPENHANDS_API_KEY` is the OpenHands backend key (`LOCAL_BACKEND_API_KEY` in Agent Canvas), **not** your model provider's API key. Don't commit `.env`.

```dotenv
FORGE=forgejo
FORGE_URL=https://git.example.com
FORGE_TOKEN=REPLACE_WITH_TEST_ACCOUNT_TOKEN
FORGE_WEBHOOK_SECRET=REPLACE_WITH_RANDOM_WEBHOOK_SECRET
ALLOWED_REPOS=team/forgehands-demo
ALLOWED_SENDERS=your-forgejo-login
OPENHANDS_API_URL=http://openhands:8000
OPENHANDS_API_KEY=REPLACE_WITH_OPENHANDS_BACKEND_KEY
AGENT_SECRETS=FORGE_TOKEN,FORGE_URL
LABEL_ROUTES={"ai:ready":{"profile":"22222222-2222-4222-8222-222222222222","tier":"demo"}}
MAX_CONCURRENT=1
DRY_RUN=1
FORGEHANDS_IMAGE=ghcr.io/belphegorprime/forgehands:1.0.0-rc.6
```

The versioned image tag is an example of a pinned prerelease; check the [published container tags](https://github.com/BelphegorPrime/forgeHands/pkgs/container/forgehands/versions?filters%5Bversion_type%5D=tagged) before choosing a version. The Git tag for this prerelease has a leading `v`, but the published container tag does not. The `demo` tier is a scheduling name, not a model or price setting; the OpenHands profile selects the model.

```sh
docker compose pull
docker compose up -d
curl -fsS http://127.0.0.1:8080/healthz
docker compose logs --tail=50 forgehands
```

Expect `{"status":"ok"}` and a startup line that says `direct mode`. Health only confirms that ForgeHands is listening, not that Forgejo and OpenHands can reach each other.

## 3. Deliver one event without starting an agent

1. In the test repository, open **Settings → Webhooks → Add webhook → Forgejo**. Use `https://<reachable-forgehands-host>/webhooks/forgejo`, select `application/json` and set the exact `FORGE_WEBHOOK_SECRET` from `.env`.
2. Select **Issues**, including label changes. This is the only event needed for this first worker run. The shipped Compose file binds port 8080 to loopback. Keep that default; if Forgejo is on another host, give it a reachable webhook URL through a private network and TLS reverse proxy. Don't expose the status pages just to receive a webhook.
3. Create a test issue titled **Add a Getting Started note**. For the body, use: “Add one short Getting Started note to README.md. Only README.md may change. Open a draft pull request and include `Closes #<this issue number>` in the description.”
4. As the account in `ALLOWED_SENDERS`, apply `ai:ready`. Check the delivery in Forgejo, then run `docker compose logs --tail=50 forgehands`. Look for `DRY RUN, not started` for that ticket. No OpenHands conversation or pull request should be created.

## 4. Start the first real run

Change `DRY_RUN=1` to `DRY_RUN=0` in `.env` and run `docker compose up -d --force-recreate forgehands`. Remove and reapply `ai:ready` to produce a fresh event. Check for an OpenHands conversation, then a draft pull request from `ai/issue-<number>`. Inspect the diff manually. With only this worker route and no `MERGE_POLICY`, ForgeHands will not automatically review or merge the PR.

## If it doesn't start

| Symptom                                                        | First check                                                                                                                                                     |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Forgejo cannot deliver the webhook                             | Test reachability from Forgejo, not from your laptop. Check the URL, TLS trust and the `/webhooks/forgejo` path.                                                |
| Delivery succeeds but no dry-run line appears                  | Check the exact repository and sender in the allowlists, the **Issues** trigger and the exact label `ai:ready`. Remove and reapply it after changing the setup. |
| ForgeHands tries to start a conversation but OpenHands refuses | Check the container-reachable API URL, backend key and worker profile UUID.                                                                                     |
| The worker starts but cannot clone or push                     | Check the worker's network path and the dedicated account's access to the test repository. Do not put credentials in the issue or commit them.                  |

## Next steps

- Add [CI and review routes](../README.md#ci-events-fix-round-and-review) and the [additional Forgejo webhook events](../README.md#forgejo-setup). Keep merges manual until you've checked the review flow, then decide whether to configure [auto-merge](../README.md#auto-merge).
- For a dashboard, set a private `STATUS_TOKEN` of at least 16 characters, recreate the service and open the [status UI](../README.md#status-page-and-metrics). Keep `STATUS_PUBLIC` off.
- Using a different forge or OpenHands Automation instead? See [Gitea](../README.md#gitea-setup), [GitLab](../README.md#gitlab-setup) or [webhook mode under OpenHands setup](../README.md#openhands-setup).

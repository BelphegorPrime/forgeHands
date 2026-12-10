#!/usr/bin/env bash
set -euo pipefail

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "$here/../.."
project="fh-e2e-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-0}-$$"
export FIXTURE_IMAGE="forgehands-ci:$project"
compose=(docker compose --env-file /dev/null --project-name "$project" --file "$here/compose.yaml")
cleanup() {
  result=$?
  trap - EXIT
  if ((result != 0)); then
    "${compose[@]}" logs --no-color --tail=100 || true
  fi
  "${compose[@]}" down --volumes --remove-orphans || result=1
  docker image rm "$FIXTURE_IMAGE" >/dev/null 2>&1 || true
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# The candidate is the checkout, never a floating published ForgeHands image.
docker build --tag "$FIXTURE_IMAGE" .
"${compose[@]}" up -d forgejo
for i in {1..60}; do
  if "${compose[@]}" exec -T forgejo wget -q -O /dev/null http://127.0.0.1:3000/api/v1/version; then break; fi
  if ((i == 60)); then echo 'Forgejo did not start' >&2; exit 1; fi
  sleep 1
done
# This token lives only inside the disposable network. Do not log it or load a production .env.
FIXTURE_TOKEN=$("${compose[@]}" exec -T -u git forgejo forgejo admin user create --config /data/gitea/conf/app.ini \
  --username fixture --email fixture@example.invalid --password 'ephemeral-fixture-not-a-production-password' \
  --must-change-password=false --access-token --access-token-name ci-fixture --access-token-scopes write:repository,write:issue,write:user \
  | grep -oE '[a-f0-9]{40}' | tail -n 1)
test -n "$FIXTURE_TOKEN"
export FIXTURE_TOKEN
"${compose[@]}" up -d --no-deps forgehands
"${compose[@]}" up -d --no-deps mock
fixture() { "${compose[@]}" exec -T mock node /fixture/fixture.mjs "$1"; }
fixture prepare
fixture start
"${compose[@]}" stop forgehands
fixture checkpoint
"${compose[@]}" start forgehands
fixture finish

#!/usr/bin/env bash
set -euo pipefail

caller=$PWD
coverage_dir=${E2E_COVERAGE_RAW_DIR:-}
if [[ -n "$coverage_dir" && "$coverage_dir" != /* ]]; then coverage_dir="$caller/$coverage_dir"; fi
export FIXTURE_V8_COVERAGE=
if [[ -n "$coverage_dir" ]]; then
  mkdir -- "$coverage_dir"
  FIXTURE_V8_COVERAGE=/app/data/e2e-v8
fi

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "$here/../.."
project="fh-e2e-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-0}-$$"
case "$#" in
  0) export FIXTURE_IMAGE="forgehands-ci:$project"; build_image=1 ;;
  2) [[ "$1" == --image && -n "$2" ]] || { echo 'Usage: run.sh [--image LOCAL_IMAGE]' >&2; exit 2; }
     export FIXTURE_IMAGE="$2"; build_image=0 ;;
  *) echo 'Usage: run.sh [--image LOCAL_IMAGE]' >&2; exit 2 ;;
esac
compose=(docker compose --env-file /dev/null --project-name "$project" --file "$here/compose.yaml")
cleanup() {
  result=$?
  trap - EXIT
  if ((result != 0)); then
    "${compose[@]}" logs --no-color --tail=100 || true
  fi
  "${compose[@]}" down --volumes --remove-orphans || result=1
  if ((build_image)); then docker image rm "$FIXTURE_IMAGE" >/dev/null 2>&1 || true; fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# CI supplies the image loaded from the checked artifact; never rebuild or pull it.
if ((build_image)); then docker build --tag "$FIXTURE_IMAGE" .; fi
docker image inspect "$FIXTURE_IMAGE" >/dev/null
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

if [[ -n "$coverage_dir" ]]; then
  # The Node process writes its final snapshot on graceful exit. The first snapshot survived the restart in the data volume.
  "${compose[@]}" stop forgehands
  "${compose[@]}" cp forgehands:/app/data/e2e-v8/. "$coverage_dir"
fi

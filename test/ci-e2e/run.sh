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
config_digest() {
  "${compose[@]}" exec -T -e NODE_V8_COVERAGE= forgehands node -e '
    const assert = require("node:assert/strict");
    const { readFileSync, statSync } = require("node:fs");
    const { parse } = require("yaml");
    const { createHash } = require("node:crypto");
    const path = "/app/data/config.yaml";
    const bytes = readFileSync(path);
    const config = parse(bytes.toString("utf8"));
    assert.equal(config.version, 1);
    assert.equal(config.forge.kind, "forgejo");
    assert.equal(config.server.publicStatus, false);
    assert.deepEqual(config.forge.allowedRepos, process.env.ALLOWED_REPOS.split(","));
    assert.equal(config.runHistory.enabled, process.env.RUN_HISTORY === "1");
    for (const key of ["FORGE_TOKEN", "OPENHANDS_API_KEY", "FORGE_WEBHOOK_SECRET", "STATUS_TOKEN"]) {
      assert(!bytes.includes(key));
      assert(!bytes.includes(process.env[key]));
    }
    assert.equal(statSync(path).mode & 0o777, 0o600);
    console.log(createHash("sha256").update(bytes).digest("hex"));
  '
}
boot_config=$(config_digest)
"${compose[@]}" stop forgehands
fixture checkpoint
"${compose[@]}" start forgehands
fixture finish
test "$(config_digest)" = "$boot_config"
# Prove a saved config is read by the running candidate, not merely by a CLI process.
"${compose[@]}" exec -T -e NODE_V8_COVERAGE= forgehands node --input-type=module -e '
  import assert from "node:assert/strict";
  import { readFileSync, renameSync, writeFileSync } from "node:fs";
  import { setTimeout as sleep } from "node:timers/promises";
  import { parse, stringify } from "yaml";
  const path = "/app/data/config.yaml";
  const config = parse(readFileSync(path, "utf8"));
  const status = async () => {
    const result = await fetch("http://127.0.0.1:8080/status.json", {
      headers: { authorization: "Bearer " + process.env.STATUS_TOKEN },
      signal: AbortSignal.timeout(2000)
    });
    assert.equal(result.status, 200);
    return (await result.json()).limits.max_concurrent;
  };
  const initial = await status();
  config.scheduler ??= {};
  config.scheduler.maxConcurrent = initial === 2 ? 3 : 2;
  writeFileSync(path + ".next", stringify(config), { flag: "wx", mode: 0o600 });
  renameSync(path + ".next", path);
  for (let n = 0; n < 40; n++) {
    if (await status() === config.scheduler.maxConcurrent) process.exit(0);
    await sleep(150);
  }
  assert.fail("the running image did not apply MAX_CONCURRENT from its mounted config");
'

if [[ -n "$coverage_dir" ]]; then
  # The Node process writes its final snapshot on graceful exit. The first snapshot survived the restart in the data volume.
  "${compose[@]}" stop forgehands
  "${compose[@]}" cp forgehands:/app/data/e2e-v8/. "$coverage_dir"
fi

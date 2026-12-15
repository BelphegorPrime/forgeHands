#!/usr/bin/env bash
# A repeatable Direct Mode trace check against a disposable, isolated Collector.
# Run `npm ci && npm run build` under Node 26 in this checkout first; the test container mounts it read-only, and the test loads the compiled backend from dist/.
set -euo pipefail
cd "$(dirname "$0")/.."

collector_image='otel/opentelemetry-collector:0.137.0'
node_image='node:26-alpine'
cid=''
tmp=''

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ -n "$cid" && "$status" -ne 0 ]]; then
    echo '--- disposable Collector log (tail) ---' >&2
    docker logs "$cid" 2>&1 | tail -n 80 >&2 || true
  fi
  if [[ -n "$cid" ]]; then docker rm -f "$cid" >/dev/null 2>&1 || true; fi
  if [[ -n "$tmp" ]]; then rm -rf "$tmp"; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

command -v docker >/dev/null || { echo 'Docker is required for the Collector smoke check.' >&2; exit 1; }
if [[ ! -f node_modules/@opentelemetry/api/package.json ]]; then
  echo 'Run "npm ci" under Node 26 in this checkout first; the test container mounts it read-only.' >&2
  exit 1
fi
if [[ ! -f dist/src/index.js ]]; then
  echo 'Run "npm run build" in this checkout first; the test imports the compiled backend from dist/.' >&2
  exit 1
fi

tmp="$(mktemp -d /tmp/forgehands-otel-smoke.XXXXXX)"
cat > "$tmp/collector.yaml" <<'YAML'
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
exporters:
  debug:
    verbosity: detailed
service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [debug]
YAML

# No published ports and no Docker socket: the test container joins this network namespace.
cid="$(docker run --detach --rm \
  --volume "$tmp/collector.yaml:/etc/otelcol/config.yaml:ro" \
  "$collector_image")"

ready=0
deadline=$((SECONDS + 30))
while (( SECONDS < deadline )); do
  if docker logs "$cid" 2>&1 | grep -qF 'Everything is ready. Begin running and processing data.'; then
    ready=1
    break
  fi
  if [[ "$(docker inspect -f '{{.State.Running}}' "$cid" 2>/dev/null || true)" != true ]]; then break; fi
  sleep 0.2
done
[[ "$ready" == 1 ]] || { echo 'Disposable Collector did not become ready within 30 seconds.' >&2; exit 1; }

# The existing Direct Mode integration case drives the real Dispatcher with fixture APIs. It gets no tokens.
docker run --rm --read-only --tmpfs /tmp \
  --network "container:$cid" \
  --volume "$PWD:/src:ro" \
  --workdir /src \
  --env OTEL_SMOKE_ENDPOINT=http://127.0.0.1:4318 \
  "$node_image" \
  node --test --test-name-pattern='real Collector receives the dispatch trace' test/direct-tracing.test.ts

cat > "$tmp/verify.mjs" <<'JS'
import { readFileSync } from 'node:fs';

const text = readFileSync(process.argv[2], 'utf8');
const failures = [];
const fail = (message) => failures.push(message);

// The debug exporter writes one `Span #n` block per exported span.
const records = text
  .split(/^[ \t]*Span #[0-9]+[ \t]*$/m)
  .slice(1)
  .map((record) => {
    const field = (label) => record.match(new RegExp(`^[ \\t]*${label}[ \\t]*:[ \\t]*(.*)$`, 'm'))?.[1].trim() ?? '';
    return {
      name: field('Name'),
      traceId: field('Trace ID'),
      spanId: field('ID'),
      parentId: field('Parent ID'),
      start: field('Start time'),
      end: field('End time'),
      result: record.match(/^[ \t]*->[ \t]*forgehands\.result:[ \t]*Str\(([^)]*)\)[ \t]*$/m)?.[1] ?? '',
      attributes: [...record.matchAll(/^[ \t]*->[ \t]*([^:]+):/gm)].map((match) => match[1].trim()),
    };
  })
  .filter((span) => span.name && span.traceId && span.spanId);

const names = ['forgejo.webhook', 'dispatch.queue_wait', 'dispatch.job', 'openhands.start'];
const byTrace = new Map();
for (const span of records) {
  const list = byTrace.get(span.traceId) ?? [];
  list.push(span);
  byTrace.set(span.traceId, list);
}

let complete = 0;
for (const spans of byTrace.values()) {
  const own = new Map(spans.map((span) => [span.name, span]));
  if (!names.every((name) => own.has(name))) continue;
  complete += 1;
  const webhook = own.get('forgejo.webhook');
  const queue = own.get('dispatch.queue_wait');
  const dispatch = own.get('dispatch.job');
  const start = own.get('openhands.start');
  for (const [span, result] of [
    [webhook, 'accepted'],
    [queue, 'dequeued'],
    [dispatch, 'started'],
    [start, 'started'],
  ]) {
    if (span.result !== result) fail(`${span.name} result is ${JSON.stringify(span.result)}, expected ${result}`);
    if (!span.start || !span.end) fail(`${span.name} has no separate start/end time`);
    if (span.attributes.length !== 1 || span.attributes[0] !== 'forgehands.result')
      fail(`${span.name} carries unexpected attributes: ${span.attributes.join(', ') || '(none)'}`);
  }
  if (webhook.parentId !== '' && !/^0+$/.test(webhook.parentId)) fail('forgejo.webhook is not a trace root');
  if (queue.parentId !== webhook.spanId) fail('dispatch.queue_wait is not a child of forgejo.webhook');
  if (dispatch.parentId !== queue.spanId) fail('dispatch.job is not a child of dispatch.queue_wait');
  if (start.parentId !== dispatch.spanId) fail('openhands.start is not a child of dispatch.job');
  if (queue.spanId === start.spanId) fail('queue and API durations are not separate spans');
}

if (complete === 0) fail('no complete four-span trace');
if (!text.includes('service.name: Str(forgehands)')) fail('resource service.name=forgehands is missing');
// The fixture seeds credentials and payload markers; none may reach the Collector.
for (const canary of [
  'body-canary-value',
  'api-key-canary-value',
  'secret-canary-value',
  'provider-error-canary',
  'tok-secret-value',
  'forgejo-test-secret-long-enough',
  'Authorization:',
  'traceparent',
])
  if (text.includes(canary)) fail(`export contains request or credential data: ${canary}`);

if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
JS

# Export is asynchronous; poll the fresh Collector log for a complete, correctly parented trace.
complete=0
deadline=$((SECONDS + 10))
while (( SECONDS < deadline )); do
  docker logs "$cid" > "$tmp/collector.log" 2>&1 || true
  if node "$tmp/verify.mjs" "$tmp/collector.log" > "$tmp/verify.out" 2>&1; then
    complete=1
    break
  fi
  sleep 0.1
done
if [[ "$complete" != 1 ]]; then
  echo 'Collector did not receive a complete, correctly parented four-span dispatch trace.' >&2
  cat "$tmp/verify.out" >&2 || true
  exit 1
fi

echo 'Collector smoke passed: one correlated four-span Direct Mode dispatch trace with correct ancestry, separate queue/API spans and no request metadata.'

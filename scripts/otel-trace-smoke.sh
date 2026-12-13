#!/usr/bin/env bash
# An isolated OTLP receiver and debug exporter; no production endpoint or credentials.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp="$(mktemp -d)"
cid='' collector_pid='' log_pid=''
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ -n "$cid" ]]; then docker rm -f "$cid" >/dev/null 2>&1 || true; fi
  if [[ -n "$collector_pid" ]]; then kill "$collector_pid" 2>/dev/null || true; wait "$collector_pid" 2>/dev/null || true; fi
  if [[ -n "$log_pid" ]]; then kill "$log_pid" 2>/dev/null || true; wait "$log_pid" 2>/dev/null || true; fi
  if [[ "$status" != 0 && -f "$tmp/collector.log" ]]; then tail -n 40 "$tmp/collector.log" >&2; fi
  rm -rf "$tmp"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
: > "$tmp/collector.log"

if [[ -n "${OTELCOL_BIN:-}" ]]; then
  # Native official Collector for environments without a Docker daemon.
  server_port="$(node --input-type=module -e 'import {createServer} from "node:net";const s=createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
  host_port="127.0.0.1:$server_port"
  collector_bind="$host_port"
else
  command -v docker >/dev/null || { echo 'Docker or OTELCOL_BIN is required for the Collector smoke test.' >&2; exit 1; }
  collector_bind="0.0.0.0:4318"
fi
cat > "$tmp/collector.yaml" <<YAML
receivers:
  otlp:
    protocols:
      http:
        endpoint: ${collector_bind}
exporters:
  debug:
    verbosity: detailed
service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [debug]
YAML

if [[ -n "${OTELCOL_BIN:-}" ]]; then
  "$OTELCOL_BIN" --config="$tmp/collector.yaml" > "$tmp/collector.log" 2>&1 &
  collector_pid=$!
else
  # Docker publishes on the host's loopback at an ephemeral port. The Collector is discarded on exit.
  cid="$(docker run --detach --rm --publish 127.0.0.1::4318     --volume "$tmp/collector.yaml:/etc/otelcol/config.yaml:ro"     otel/opentelemetry-collector:0.116.1@sha256:6260c3c942f6abcb45f255ac67835600cfd2fc6ce8be65e0ee3af6da2dfb98fb)"
  docker logs --follow "$cid" > "$tmp/collector.log" 2>&1 &
  log_pid=$!
  host_port="$(docker port "$cid" 4318/tcp)"
fi
[[ "$host_port" =~ ^127\.0\.0\.1:[0-9]+$ ]] || { echo 'Expected a loopback-only Collector port.' >&2; exit 1; }
ready=0
for _ in {1..100}; do
  if curl --silent --connect-timeout 1 --max-time 1 --output /dev/null "http://$host_port/v1/traces"; then
    ready=1
    break
  fi
  sleep 0.1
done
[[ "$ready" == 1 ]] || { echo 'Disposable Collector did not listen in time.' >&2; exit 1; }

# The original standalone contract needs only an endpoint. This Collector starts
# with an empty log, so receipt here cannot come from a previous test.
env -u OTEL_SMOKE_COLLECTOR_LOG OTEL_SMOKE_ENDPOINT="http://$host_port" \
  node --test --test-name-pattern='real Collector receives the exact trace span' test/trace.test.ts
received=0
for _ in {1..50}; do
  if grep -Eq '^[[:space:]]*Name[[:space:]]*:[[:space:]]*openhands\.start[[:space:]]*$' "$tmp/collector.log"; then
    received=1
    break
  fi
  sleep 0.1
done
[[ "$received" == 1 ]] || { echo 'Endpoint-only smoke: disposable Collector did not receive openhands.start.' >&2; exit 1; }

# Repeat with log verification enabled. This run must find its own fresh IDs,
# not the previous span we just confirmed.
OTEL_SMOKE_ENDPOINT="http://$host_port" OTEL_SMOKE_COLLECTOR_LOG="$tmp/collector.log" \
  node --test --test-name-pattern='real Collector receives the exact trace span' test/trace.test.ts

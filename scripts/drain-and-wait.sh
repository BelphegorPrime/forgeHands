#!/bin/sh
# Usage: FORGEHANDS_URL=https://forgehands.example CONTROL_TOKEN=... scripts/drain-and-wait.sh [timeout-seconds]
# On timeout or network failure keep the hold in place. Deploy and resume are separate operator decisions.
set -eu

timeout=${1:-300}
url=${FORGEHANDS_URL:-}
token=${CONTROL_TOKEN:-}
fail() { printf '%s\n' "$*" >&2; exit 1; }

case "$timeout" in ''|*[!0-9]*|0|0*) fail 'Timeout must be a positive whole number of seconds.' ;; esac
[ "$#" -le 1 ] && [ "${#timeout}" -le 5 ] && [ "$timeout" -le 86400 ] ||
  fail 'Specify at most one timeout, no more than 86400 seconds.'
case "$url" in
  *'?'*|*'#'*|*'@'*) fail 'Use a ForgeHands origin, without credentials, query, or fragment.' ;;
  https://?*|http://127.0.0.1:*) ;;
  *) fail 'Set FORGEHANDS_URL to the HTTPS ForgeHands origin.' ;;
esac
case "$token" in ''|*[![:graph:]]*) fail 'Set a valid CONTROL_TOKEN.' ;; esac
[ "${#token}" -ge 16 ] || fail 'Set a valid CONTROL_TOKEN.'
# Feed the header on stdin, rather than exposing it in curl argv. Do not follow redirects or use ~/.curlrc.
request() {
  printf 'Authorization: Bearer %s\n' "$token" |
    curl -q --silent --show-error --fail --max-time "$remaining" --header @- "$@"
}
remaining=$timeout
started=$(date +%s)
request --request POST --header 'Content-Type: application/json' --data '{"reason":"drain before deploy"}' \
  -- "${url%/}/api/control/drain" >/dev/null || fail 'Could not confirm drain request. Check the control state before deploying.'

while :; do
  remaining=$((timeout - ($(date +%s) - started)))
  [ "$remaining" -gt 0 ] || fail 'Timed out before ForgeHands reported drained; the drain hold remains in place.'
  snapshot=$(request -- "${url%/}/api/control") ||
    fail 'Could not read the drain state; the drain hold remains in place.'
  # This is the ordered, compact ControlSnapshot emitted by the ForgeHands API. Do not accept another scope.
  case "$snapshot" in
    '{"scopes":[{"scope":"global","state":"drained",'*)
      printf '%s\n' 'ForgeHands is drained. Deploy, verify health, then resume explicitly.'
      exit 0 ;;
    '{"scopes":[{"scope":"global","state":"draining",'*) ;;
    *) fail 'ForgeHands did not report a global drain. Do not deploy.' ;;
  esac
  sleep 1
done

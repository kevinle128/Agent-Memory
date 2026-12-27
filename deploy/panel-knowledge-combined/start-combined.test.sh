#!/usr/bin/env bash
# Tests how start-combined.sh stops. It runs the real script in a container, with a stub in place of
# each server, so it needs only Docker.   Usage: ./start-combined.test.sh
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
image="${TEST_IMAGE:-node:22-slim}"
work="$(mktemp -d)"
name="start-combined-test-$$"
trap 'docker rm -f "$name" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT
failures=0

# A server that needs one second to stop. DIE_ALONE names the stub that ends by itself.
cat >"$work/stub.js" <<'JS'
const fs = require('node:fs');
const name = require('node:path').basename(process.cwd());
process.on('SIGTERM', () => setTimeout(() => {
  fs.writeFileSync(`/out/${name}.stopped`, '');
  console.log(`${name} stub stopped`);
  process.exit(0);
}, 1000));
fs.writeFileSync(`/out/${name}.up`, '');
setInterval(() => {}, 1000);
if (process.env.DIE_ALONE === name) setTimeout(() => process.exit(7), 2000);
JS
printf '#!/bin/sh\nexit 0\n' >"$work/curl"
chmod +x "$work/curl"
echo '{}' >"$work/metadata-instances.json"

start() {
  rm -rf "$work/out" && mkdir "$work/out"
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" --memory 256m --network none "$@" \
    -v "$here/start-combined.sh:/start-combined.sh:ro" \
    -v "$work/stub.js:/app/knowledge/dist/server.js:ro" \
    -v "$work/stub.js:/app/panel/dist/index.js:ro" \
    -v "$work/metadata-instances.json:/app/panel/config/metadata-instances.json:ro" \
    -v "$work/curl:/usr/local/bin/curl:ro" \
    -v "$work/out:/out" \
    "$image" bash /start-combined.sh >/dev/null
  for _ in $(seq 1 100); do
    [[ -f "$work/out/knowledge.up" && -f "$work/out/panel.up" ]] && return
    sleep 0.1
  done
  docker logs "$name"
  echo "the stubs did not start" >&2
  exit 1
}

check() {
  local what="$1"
  shift
  if "$@"; then echo "ok   $what"; else echo "FAIL $what"; failures=$((failures + 1)); fi
}
logged() { docker logs "$name" 2>&1 | grep -q "$1"; }

start
docker kill --signal TERM "$name" >/dev/null
code="$(docker wait "$name")"
check "TERM: exit code 0 (got $code)" test "$code" = 0
for server in knowledge panel; do
  check "TERM: $server ended before the script" test -f "$work/out/$server.stopped"
  check "TERM: the last line of $server is logged" logged "$server stub stopped"
done

for dead in knowledge panel; do
  other=panel
  [[ "$dead" == panel ]] && other=knowledge
  start -e "DIE_ALONE=$dead"
  code="$(docker wait "$name")"
  check "$dead dies alone: exit code is not 0 (got $code)" test "$code" != 0
  check "$dead dies alone: $other is ended too" test -f "$work/out/$other.stopped"
done

exit "$((failures > 0))"

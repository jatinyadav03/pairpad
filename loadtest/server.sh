#!/usr/bin/env bash
# Starts N server instances (ports 3101, 3102, ...) on a fresh database for
# load testing. With N > 1 they share Redis. Ctrl-C stops them all.
#   loadtest/server.sh 1     |     loadtest/server.sh 2
set -euo pipefail
n=${1:-1}
cd "$(dirname "$0")/../server"
npm run build >/dev/null
mkdir -p ../loadtest/logs
redis=""
[ "$n" -gt 1 ] && redis="redis://127.0.0.1:56379"
pids=()
for i in $(seq 1 "$n"); do
  PORT=$((3100 + i)) HOST=127.0.0.1 INSTANCE_ID="lt$i" REDIS_URL="$redis" RUNNER=off \
  DATABASE_URL="${LOAD_DATABASE_URL:-postgres://pairpad:pairpad@127.0.0.1:55432/pairpad_load}" \
  JWT_SECRET=loadtest-secret-loadtest-secret-loadtest AUTH_RATE_LIMIT=100000 \
  node dist/main.js > "../loadtest/logs/instance-$i.log" 2>&1 &
  pids+=($!)
done
trap 'kill ${pids[*]} 2>/dev/null' EXIT INT TERM
echo "instances on ports 3101..$((3100 + n)), pids ${pids[*]}"
wait

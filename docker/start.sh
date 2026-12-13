#!/bin/bash
set -euo pipefail
umask 077
# Each process start creates a new Anvil chain. The library must follow it.
rm -f .runtime/game.json .runtime/records.sqlite{,-shm,-wal,-journal} .runtime/ready
cp /identity/.runtime/course-local.json .runtime/course-local.json
pids=()
cleanup() {
  for pid in "${pids[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
  wait || true
}
trap cleanup EXIT
trap 'exit 0' INT TERM
node ../docker/gateway.mjs &
pids+=($!)
echo 'Mental Poker   http://localhost:5173/'
for i in {1..360}; do
  if curl -fsS --max-time 2 http://127.0.0.1:9190/realms/poker-study/.well-known/openid-configuration >/dev/null 2>&1; then break; fi
  if [ "$i" = 360 ]; then echo 'Keycloak 시작 시간 초과'; exit 1; fi
  sleep 1
done
for role in a b; do node server.mjs "$role" & pids+=($!); done
echo 'Anvil에 게임 계약을 배포합니다.'
node ../docker/serve.mjs &
pids+=($!)
for i in {1..1200}; do
  for pid in "${pids[@]}"; do kill -0 "$pid" 2>/dev/null || { echo '필수 프로세스 종료'; exit 1; }; done
  if bash ../docker/health.sh; then
    echo 'READY   http://localhost:5173/'
    wait -n
    exit 1
  fi
  sleep 1
done
echo '게임 준비 시간 초과'; exit 1

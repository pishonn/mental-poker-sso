#!/bin/bash
# Start the coursework on local loopback ports only. Ctrl-C stops this run.
set -euo pipefail
cd "$(dirname "$0")"
root=$(cd .. && pwd -P)
kc_home=${KC_HOME:-"$PWD/.runtime/keycloak-26.4.7"}
mkdir -p .runtime
test -x "$kc_home/bin/kc.sh" || { echo 'Keycloak 26.4.7 경로를 README에서 확인하세요.'; exit 1; }
for port in 5173 8545 8787 9190 9191 9192; do
  if lsof -tiTCP:"$port" -sTCP:LISTEN >/dev/null; then echo "포트 $port 사용 중"; exit 1; fi
done
if ! test -f .runtime/course-local.json; then KC_HOME="$kc_home" node setup-realm.mjs; fi
prover=${MP_RAPIDSNARK_EXECUTABLE:-"$PWD/.runtime/mental-poker-rapidsnark"}
if ! test -x "$prover"; then
  node ../backend/scripts/install-local-rapidsnark.mjs "$PWD/.runtime/native"
  prover="$PWD/.runtime/native/bin/mental-poker-rapidsnark"
fi
pids=()
stop(){ for pid in "${pids[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done; }
trap stop EXIT
trap 'exit 130' INT TERM
JAVA_OPTS_APPEND='-Xmx320m -XX:ActiveProcessorCount=2 --add-opens=java.base/java.lang=ALL-UNNAMED' "$kc_home/bin/kc.sh" start-dev --http-host=127.0.0.1 --http-port=9190 --hostname=http://127.0.0.1:9190 --import-realm >.runtime/keycloak-run.log 2>&1 &
pids+=($!)
for ((i=0;i<90;i++)); do
  curl -fs http://127.0.0.1:9190/realms/poker-study/.well-known/openid-configuration >/dev/null && break
  kill -0 "${pids[0]}" || exit 1
  sleep 1
done
for role in a b; do node server.mjs "$role" >".runtime/$role.log" 2>&1 & pids+=($!); done
(cd "$root" && MP_COURSEWORK=1 MP_RAPIDSNARK_EXECUTABLE="$prover" exec node backend/test/live-wallet-integration.mjs --fast-deal) >.runtime/game-run.log 2>&1 &
pids+=($!)
echo '경기 진행은 coursework/.runtime/game-run.log에서 확인합니다.'
wait "${pids[3]}"

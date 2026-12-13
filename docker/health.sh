#!/bin/bash
set -eu
test -f .runtime/ready
for url in http://127.0.0.1:9190/realms/poker-study/.well-known/openid-configuration http://127.0.0.1:9191/signed-out http://localhost:9192/signed-out http://localhost:5173/deployment.json; do
  curl -fs --max-time 1 "$url" >/dev/null
done
curl -fs --max-time 1 -H 'Content-Type: application/json' -d '{"id":1,"jsonrpc":"2.0","method":"eth_chainId","params":[]}' http://127.0.0.1:8545 | grep -q 0x7a69

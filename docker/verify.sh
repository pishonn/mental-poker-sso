#!/bin/bash
set -eu
if ! bash ../docker/health.sh; then echo "경기 준비 중입니다. READY 로그를 기다려 주세요."; exit 1; fi
node --test records-access.test.mjs
if [ -s .runtime/game.json ]; then node smoke.mjs --game; else node smoke.mjs; fi

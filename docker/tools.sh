#!/bin/sh
set -eu
case "$(uname -m)" in
aarch64)
  arch=arm64; variant=arm64
  digest=704dfbaa6847d4ddf5f63bf7bc8d3e59f007c33e2d8ab16b318090d671253dbd
  npmhash='ykHJmFOGdBR8+9smOKBm9ZZDCCCkLQctiHOAddLvmYx9mPeBDMfq6jP51hKYsO5MG8ClPLSlWe+JpiXPjoXgBQ==' ;;
x86_64)
  arch=amd64; variant=x86_64-noasm
  digest=fe2ef9679ec6982a9ff0673b57f3e690ad364b59286322a3a508e729fdae2816
  npmhash='+XmShybEaxfCrr0OUUZwYEy2OnYZt5pHH9TzBtLv3+VrK0O/ANuNSVEahqNhKHlgX7GRJ59383ofNhxkRWIYTg==' ;;
*) echo "Linux arm64 or amd64 required"; exit 1;;
esac
mkdir -p /tools
curl -fsSL --retry 4 "https://registry.npmjs.org/@foundry-rs/anvil-linux-$arch/-/anvil-linux-$arch-1.7.1.tgz" -o /tmp/anvil.tgz
test "$(openssl dgst -sha512 -binary /tmp/anvil.tgz | openssl base64 -A)" = "$npmhash"
tar xzf /tmp/anvil.tgz --strip-components=2 -C /tools package/bin/anvil
/tools/anvil --version
curl -fsSL --retry 4 "https://github.com/iden3/rapidsnark/releases/download/v0.0.8/rapidsnark-linux-$variant-v0.0.8.zip" -o /tmp/prover.zip
echo "$digest  /tmp/prover.zip" | sha256sum -c -
unzip -q /tmp/prover.zip -d /tmp/rs
cp /tmp/rs/*/lib/librapidsnark.so /tools/
gcc -O2 -I "$(echo /tmp/rs/*/include)" rapidsnark-stdio.c -L/tools -lrapidsnark -Wl,-rpath,'$ORIGIN' -o /tools/mental-poker-rapidsnark
ldd /tools/mental-poker-rapidsnark

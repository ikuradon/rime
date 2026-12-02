#!/usr/bin/env bash
# F9 R-b: the log repair in product Chromium (kit, new browser, real server; docs/i6-log-repair.md).
# Reuses the C3 loopback fixture (apps/web/e2e-i6/server.mjs) with its own ports and directories.
set -euo pipefail

base="${RIME_F9_PORT_BASE:-4540}"
if [[ ! "$base" =~ ^[1-9][0-9]{3,4}$ ]] || ((base < 1024 || base > 65533)); then
  echo 'RIME_F9_PORT_BASE must be an integer from 1024 to 65533' >&2
  exit 2
fi
export RIME_I6_C3_PORT_BASE="$base"
export PUBLIC_RIME_WEB_ORIGIN="https://127.0.0.1:$base"
export PUBLIC_RIME_KIT_ORIGIN="http://127.0.0.1:$((base + 1))"
export RIME_WEB_BUILD_DIR="$PWD/target/f9-rb/web"
export RIME_KIT_BUILD_DIR="$PWD/target/f9-rb/kit"
export CARGO_TARGET_DIR="$PWD/target"
export VITE_RIME_JOB_PROTOCOL=2
unset VITE_RIME_UI_HARNESS VITE_RIME_LEAVE_CONFIRM VITE_RIME_NOTIFICATION_PROBE

umask 077
mkdir -p target/i6-c3 target/f9-rb
rm -rf target/f9-rb/screens
echo 'Preparing the F9 products'
cargo build -p rime-server --locked
just build-wasm
pnpm --filter @rime/web exec vp build
pnpm --filter @rime/kit exec vp build

RIME_C3_TLS="$(mktemp -d "$PWD/target/f9-rb/tls.XXXXXX")"
export RIME_C3_TLS
trap 'rm -rf -- "$RIME_C3_TLS"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=Rime-F9 \
  -addext subjectAltName=IP:127.0.0.1 -keyout "$RIME_C3_TLS/key.pem" \
  -out "$RIME_C3_TLS/cert.pem" >/dev/null 2>&1
openssl x509 -in "$RIME_C3_TLS/cert.pem" -outform DER -out "$RIME_C3_TLS/cert.der"
RIME_C3_SPKI="$(openssl x509 -in "$RIME_C3_TLS/cert.pem" -pubkey -noout |
  openssl pkey -pubin -outform DER | openssl dgst -sha256 -binary | openssl base64 -A)"
export RIME_C3_SPKI

echo 'Starting the F9 browser tests'
pnpm --filter @rime/web exec playwright test --config playwright.f9-rb.config.mjs "$@"

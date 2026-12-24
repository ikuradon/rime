#!/usr/bin/env bash
set -euo pipefail

base="${RIME_I6_C3_PORT_BASE:-4510}"
if [[ ! "$base" =~ ^[1-9][0-9]{3,4}$ ]] || ((base < 1024 || base > 65531)); then
  echo 'RIME_I6_C3_PORT_BASE must be an integer from 1024 to 65531' >&2
  exit 2
fi
export RIME_I6_C3_PORT_BASE="$base"
export PUBLIC_RIME_WEB_ORIGIN="https://127.0.0.1:$base"
export PUBLIC_RIME_KIT_ORIGIN="http://127.0.0.1:$((base + 1))"
export RIME_WEB_BUILD_DIR="$PWD/target/i6-c3/web"
export RIME_KIT_BUILD_DIR="$PWD/target/i6-c3/kit"
export CARGO_TARGET_DIR="$PWD/target"
unset PUBLIC_RIME_API_ORIGIN VITE_RIME_UI_HARNESS VITE_RIME_LEAVE_CONFIRM VITE_RIME_NOTIFICATION_PROBE
unset RIME_JOB_PROTOCOL VITE_RIME_JOB_PROTOCOL VITE_RIME_L50_CUTOVER_CONFIRMED

umask 077
rm -rf target/i6-c3/diagnostics
mkdir -p target/i6-c3/diagnostics
echo 'Preparing the C3 products' > target/i6-c3/diagnostics/stages.log
echo 'Preparing the C3 products'
cargo build -p rime-server --locked
just build-wasm
build_products() {
  if [[ "$1" == legacy ]]; then
    export VITE_RIME_JOB_PROTOCOL=1
  else
    unset VITE_RIME_JOB_PROTOCOL
  fi
  export RIME_WEB_BUILD_DIR="$2"
  export RIME_KIT_BUILD_DIR="$3"
  pnpm --filter @rime/web exec vp build
  node apps/web/scripts/check-ui-harness.mjs
  pnpm --filter @rime/kit exec vp build
  node apps/web/scripts/check-client-metadata-gate.mjs "$RIME_WEB_BUILD_DIR" "$RIME_KIT_BUILD_DIR"
}
build_products legacy "$RIME_WEB_BUILD_DIR-legacy" "$RIME_KIT_BUILD_DIR-legacy"
# t528: the same product with the app, the API and the kit page on three origins, through the normal
# build command and its checks. Neither page may connect anywhere but to itself and the API.
unset VITE_RIME_JOB_PROTOCOL
separate_api="https://127.0.0.1:$((base + 3))"
PUBLIC_RIME_API_ORIGIN="$separate_api" \
  RIME_WEB_BUILD_DIR="$PWD/target/i6-c3/web-separate" \
  RIME_KIT_BUILD_DIR="$PWD/target/i6-c3/kit-separate" \
  just build-ts
for page in web-separate kit-separate; do
  policy="$(grep -o 'http-equiv="content-security-policy" content="[^"]*"' "target/i6-c3/$page/index.html")"
  echo "$page: $policy"
  if [[ "$policy" != *"; connect-src 'self' $separate_api; "* ]]; then
    echo "$page: connect-src must be exactly 'self' $separate_api" >&2
    exit 1
  fi
done
build_products default "$PWD/target/i6-c3/web" "$PWD/target/i6-c3/kit"
export RIME_C3_PREVIOUS_WEB="$RIME_WEB_BUILD_DIR-previous"
export RIME_C3_PREVIOUS_SERVER="$PWD/target/i6-c3/rime-server-previous"
node scripts/c3-previous-rules.mjs "$RIME_WEB_BUILD_DIR" "$RIME_C3_PREVIOUS_WEB" \
  "$CARGO_TARGET_DIR/debug/rime-server" "$RIME_C3_PREVIOUS_SERVER"

RIME_C3_TLS="$(mktemp -d "$PWD/target/i6-c3/tls.XXXXXX")"
export RIME_C3_TLS
trap 'rm -rf -- "$RIME_C3_TLS"' EXIT
# rime-server's relay client refuses a CA certificate as a server certificate.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=Rime-C3 \
  -addext subjectAltName=IP:127.0.0.1 -addext basicConstraints=critical,CA:FALSE \
  -keyout "$RIME_C3_TLS/key.pem" \
  -out "$RIME_C3_TLS/cert.pem" >/dev/null 2>&1
openssl x509 -in "$RIME_C3_TLS/cert.pem" -outform DER -out "$RIME_C3_TLS/cert.der"
RIME_C3_SPKI="$(openssl x509 -in "$RIME_C3_TLS/cert.pem" -pubkey -noout |
  openssl pkey -pubin -outform DER | openssl dgst -sha256 -binary | openssl base64 -A)"
export RIME_C3_SPKI

echo 'Starting the C3 browser tests (420 second budget)'
echo 'Starting the C3 browser tests' >> target/i6-c3/diagnostics/stages.log
status=0
time pnpm --filter @rime/web exec playwright test --config playwright.i6-c3.config.mjs || status=$?
if ((status != 0)); then
  node scripts/c3-trace.mjs
fi
exit "$status"

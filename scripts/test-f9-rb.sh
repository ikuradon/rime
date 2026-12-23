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
export RIME_F9_DIAGNOSTICS="$PWD/target/f9-rb/diagnostics"
export CARGO_TARGET_DIR="$PWD/target"
export VITE_RIME_JOB_PROTOCOL=2
unset PUBLIC_RIME_API_ORIGIN VITE_RIME_UI_HARNESS VITE_RIME_LEAVE_CONFIRM VITE_RIME_NOTIFICATION_PROBE

umask 077
mkdir -p target/i6-c3 "$RIME_F9_DIAGNOSTICS"
rm -f "$RIME_F9_DIAGNOSTICS/step-trace.jsonl" "$RIME_F9_DIAGNOSTICS/registration.jsonl"
printf '%s\n' '{"stage":"build current server, Web and Kit"}' >"$RIME_F9_DIAGNOSTICS/stages.jsonl"
rm -rf target/f9-rb/screens
echo 'Preparing the F9 products'
cargo build -p rime-server --locked
just build-wasm
pnpm --filter @rime/web exec vp build
pnpm --filter @rime/kit exec vp build
node apps/web/scripts/check-ui-harness.mjs
writer_markers='appendMarked|injected publication failure|injected reconciliation failure|expected a published log head'
if grep -rEl "$writer_markers" "$RIME_WEB_BUILD_DIR" "$RIME_KIT_BUILD_DIR"; then
  echo 'The F9 test writer or fault injection is present in a product build' >&2
  exit 1
else
  result=$?
  if ((result != 1)); then exit "$result"; fi
fi

# Keep the archived sources and build outputs inside this worktree's target directory.
build_release() {
  local revision="$1" source="$2" build="$3" kit="$4" web="$5"
  if [[ ! -f "$source/Cargo.toml" ]]; then
    mkdir -p "$source"
    git archive "$revision" | tar -x -C "$source"
  fi
  CARGO_TARGET_DIR="$build" cargo build --manifest-path "$source/Cargo.toml" -p rime-server --locked
  (
    cd "$source"
    pnpm install --frozen-lockfile
    CARGO_TARGET_DIR="$build" wasm-pack build crates/rime-wasm --target web --release --locked
    RIME_KIT_BUILD_DIR="$kit" pnpm --filter @rime/kit exec vp build
    RIME_WEB_BUILD_DIR="$web" pnpm --filter @rime/web exec vp build
  )
}

# Use an R-c1-era release with the same store schema and the previous rules catalog.
printf '%s\n' '{"stage":"build previous release"}' >>"$RIME_F9_DIAGNOSTICS/stages.jsonl"
previous_revision=c6771dd2accf3c052be5219e2c6b7058dcce69b9
previous_source="$PWD/target/f9-rb/previous-source"
previous_target="$PWD/target/f9-rb/previous-build"
export RIME_F9_PREVIOUS_KIT="$PWD/target/f9-rb/previous-kit"
export RIME_F9_PREVIOUS_WEB="$PWD/target/f9-rb/previous-web"
build_release "$previous_revision" "$previous_source" "$previous_target" \
  "$RIME_F9_PREVIOUS_KIT" "$RIME_F9_PREVIOUS_WEB"
export RIME_F9_PREVIOUS_SERVER="$previous_target/debug/rime-server"
export RIME_F9_PREVIOUS_WASM="$previous_source/crates/rime-wasm/pkg"

# The release immediately before PR 4 already supports the deadline inquiry and holds.
printf '%s\n' '{"stage":"build pre-default release"}' >>"$RIME_F9_DIAGNOSTICS/stages.jsonl"
pre_default_revision=4380f6d50b2367c7bb493e782369817a85936abb
pre_default_source="$PWD/target/f9-rb/pre-default-source"
pre_default_target="$PWD/target/f9-rb/pre-default-build"
export RIME_F9_PRE_DEFAULT_SERVER="$pre_default_target/debug/rime-server"
export RIME_F9_PRE_DEFAULT_KIT="$PWD/target/f9-rb/pre-default-kit"
export RIME_F9_PRE_DEFAULT_WEB="$PWD/target/f9-rb/pre-default-web"
export RIME_F9_PRE_DEFAULT_WASM="$pre_default_source/crates/rime-wasm/pkg"
build_release "$pre_default_revision" "$pre_default_source" "$pre_default_target" \
  "$RIME_F9_PRE_DEFAULT_KIT" "$RIME_F9_PRE_DEFAULT_WEB"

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
printf '%s\n' '{"stage":"run product Chromium"}' >>"$RIME_F9_DIAGNOSTICS/stages.jsonl"
pnpm --filter @rime/web exec playwright test --config playwright.f9-rb.config.mjs "$@"

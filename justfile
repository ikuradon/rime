# Rime development commands. Run `just` to list them.

set shell := ["bash", "-euo", "pipefail", "-c"]

# List recipes.
default:
  @just --list

# Install JS dependencies (Rust deps are fetched by cargo on demand).
install:
  pnpm install --frozen-lockfile

# Local check: fmt, lint, type check and tests for Rust and TS. apps/web tests run here without
# the wasm package, so wasm-dependent tests are skipped; run `just build` and `just test-web-wasm`
# for those. CI runs the web tests only that second way (see check-ci).
check: check-rust check-ts

# What the CI "check" step runs: `check` without the apps/web tests, which CI runs once, after the
# build, with `just test-web-wasm`.
check-ci: check-rust check-ts-ci

# Rust: rustfmt, clippy (native and wasm32) with -D warnings, tests (native,
# and wasm32 tests under Node).
check-rust:
  cargo fmt --all --check
  cargo clippy --workspace --all-targets --locked -- -D warnings
  cargo clippy -p rime-core -p rime-wasm --target wasm32-unknown-unknown --locked -- -D warnings
  cargo clippy -p rime-core -p rime-wasm --tests --target wasm32-unknown-unknown --locked -- -D warnings
  cargo test --workspace --locked
  wasm-pack test --node crates/rime-core --locked
  wasm-pack test --node crates/rime-wasm --locked

# TS/Svelte: Oxfmt + Oxlint + type check (vp check), ESLint and Prettier for
# .svelte, svelte-check, tests.
check-ts: test-release-files
  pnpm run check

# check-ts without the apps/web tests.
check-ts-ci: test-release-files
  pnpm run check:static
  pnpm exec vp run --filter './apps/*' --filter './packages/*' --filter '!@rime/web' test

# The two release steps of docs/server-storage.md against a local HTTP server.
test-release-files:
  node --test scripts/release-files.test.mjs

# Apply every available formatter and autofix.
fix:
  cargo fmt --all
  cargo clippy --workspace --all-targets --fix --allow-dirty --allow-staged
  pnpm run fix

# Build everything: Rust workspace, wasm package, apps/web, apps/kit and apps/lp.
build: build-rust build-wasm build-ts

build-rust:
  cargo build --workspace --locked

# Builds the browser Wasm package and checks the generated TypeScript API.
build-wasm:
  wasm-pack build crates/rime-wasm --target web --release --locked
  node --test crates/rime-wasm/tests/check-api.mjs

build-ts:
  pnpm run build

# apps/web tests that need the built wasm package (run after `just build-wasm`).
# RIME_REQUIRE_WASM=1 turns a missing package into a failure instead of a skip.
test-web-wasm:
  RIME_REQUIRE_WASM=1 pnpm --filter @rime/web test --reporter=verbose

# Sheet and confirm-window components in Chromium (Playwright; docs/ui-sheets.md 6.3).
# Builds the harness builds into target/ (the product build/ is untouched). Needs
# `pnpm --filter @rime/web exec playwright install chromium` once.
test-web-ui:
  pnpm --filter @rime/web test:ui

# C3 uses the unset product defaults and an explicit API 1 build for the cutover.
test-i6-c3:
  bash scripts/test-i6-c3.sh

# F9 R-b: the log repair from a kit to a new browser in product Chromium, with the fixed 30 minute
# round measured. RIME_F9_PORT_BASE picks four free ports (default 4540). Extra arguments go to Playwright.
test-f9-rb *args:
  bash scripts/test-f9-rb.sh {{args}}

# F9 recovery through the product UI and the real-server checks of reader and enrollment guards.
test-f9-integration:
  just test-f9-rb
  printf '%s\n' '{"stage":"run Web tests against the server and WASM"}' >>target/f9-rb/diagnostics/stages.jsonl
  CARGO_TARGET_DIR="$PWD/target" RIME_REQUIRE_WASM=1 pnpm --filter @rime/web exec vp test run --maxWorkers=1 src/lib/account/repair src/lib/account/recovery-channel.spec.ts src/lib/sync/repair

# Legacy C2 (legacy, API 1), shared C2 (shared, API 2; I6 3a) and shared I3a need the built
# server, Rust client and wasm package. RIME_C2_LOG_DIR keeps the shared C2 client log (JSON).
# The slow storage and full disk tests also need `cc` and run on Linux only.
test-signer-e2e:
  RIME_REQUIRE_E2E=1 pnpm --filter @rime/crypto-interop test test/signer-e2e.test.ts test/c2-shared-e2e.test.ts test/c2-shared-once-expiry-e2e.test.ts test/shared-worker-e2e.test.ts test/outbound-shared-e2e.test.ts test/shared-client-metadata-e2e.test.ts test/real-clients-e2e.test.ts test/slow-storage-e2e.test.ts test/full-disk-e2e.test.ts test/restart-e2e.test.ts test/strangers-e2e.test.ts test/door-e2e.test.ts test/turns-e2e.test.ts test/side-by-side-e2e.test.ts --testTimeout=45000 --reporter=verbose

# Run rime-server locally (RIME_ADDR defaults to 127.0.0.1:8080).
serve:
  cargo run -p rime-server

# Dev server for the WebApp.
dev-web:
  pnpm --filter @rime/web dev

# Dev server for the separate recovery-kit origin.
dev-kit:
  pnpm --filter @rime/kit dev

# Dev server for the landing page.
dev-lp:
  pnpm --filter @rime/lp dev

# Re-render the PNG icons and previews from docs/brand/*.svg (see docs/brand/README.md).
# Installs sharp into a temp dir; it is not a repo dependency.
brand-icons:
  #!/usr/bin/env bash
  set -euo pipefail
  d=$(mktemp -d)
  trap 'rm -rf -- "$d"' EXIT
  (cd "$d" && npm init -y >/dev/null && npm i --ignore-scripts sharp@0.35.5 >/dev/null)
  SHARP_DIR="$d" node scripts/brand-icons.mjs

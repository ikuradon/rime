#!/usr/bin/env bash
# Prints "true" if the changes from BASE to HEAD touch log repair (the F9 journey), else "false".
# Used by .github/workflows/f9.yml. If the changes cannot be listed (for example BASE is gone after
# a force push), prints "true": running the journey is the safe answer.
set -euo pipefail

if ! files="$(git diff --name-only --no-renames "$1...$2")"; then
  echo true
  exit 0
fi

paths=(
  # The journey, its fixture, its script and its workflow.
  apps/web/e2e-f9/
  apps/web/e2e-i6/
  'apps/web/playwright\.f9-rb\.config\.mjs$'
  'scripts/(test-f9-rb|f9-affected)\.sh$'
  '\.github/workflows/f9\.yml$'
  'justfile$'
  # Repair and recovery in the web app and the kit.
  apps/web/src/lib/account/
  'apps/web/src/lib/ui/(kit-offer|qr-offer|device-flow|membership)'
  apps/web/src/lib/ui/repair-text
  apps/web/src/lib/ui/components/RepairStatus
  apps/web/src/routes/recover/
  apps/web/src/routes/devices/
  apps/kit/
  # The shared sync log the repair reads and writes.
  apps/web/src/lib/sync/
  'apps/web/src/lib/storage/permission-store'
  'crates/rime-core/src/sync(\.rs|/)'
  'crates/rime-api/src/sync\.rs$'
  'crates/rime-wasm/src/bindings/sync\.rs$'
  'crates/rime-server/src/api/sync\.rs$'
  crates/rime-server/src/store/
  'packages/api-types/src/sync'
)
pattern="^($(IFS='|'; echo "${paths[*]}"))"
if grep -Eq -- "$pattern" <<<"$files"; then echo true; else echo false; fi

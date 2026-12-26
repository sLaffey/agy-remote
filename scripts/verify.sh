#!/usr/bin/env bash
# One-shot verification for agy-remote: typecheck, tests, build, bundle limits, plugin validation.
# Every step is reported; a failing step does not stop the others, so one run shows the full picture.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

fail=0
step() {
  local title="$1"
  shift
  echo
  echo "=== $title ==="
  "$@"
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "!!! FAILED (exit $rc): $title"
    fail=1
  fi
  return 0
}

step "typecheck:core" npm run -s typecheck:core
step "typecheck:surface" npm run -s typecheck:surface
step "test:unit" npm run -s test:unit
step "test:protocol" npm run -s test:protocol

if compgen -G "test/integration/*.test.ts" > /dev/null; then
  step "test:integration" npm run -s test:integration
else
  echo
  echo "=== test:integration === skipped (no test/integration/*.test.ts)"
fi

step "build" node scripts/build.mjs

step "bundle size + syntax" bash -c '
  for f in dist/*.mjs dist/hooks/*.mjs; do
    [ -f "$f" ] || continue
    size=$(stat -c%s "$f")
    printf "%s %s bytes\n" "$f" "$size"
    if [ "$size" -gt 1048576 ]; then echo "!!! larger than 1 MiB: $f"; exit 1; fi
    node --check "$f" || exit 1
  done
'

step "plugin validate --strict" agy plugin validate --strict .

echo
if [ "$fail" -eq 0 ]; then
  echo "ALL GREEN"
else
  echo "SOME STEPS FAILED"
fi
exit "$fail"

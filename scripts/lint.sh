#!/bin/sh
set -u
step() {
  name=$1
  shift
  out=$("$@" 2>&1)
  rc=$?
  [ -n "$out" ] && printf '%s\n' "$out"
  if [ "$rc" -ne 0 ]; then
    printf 'lint: FAIL %s\n' "$name" >&2
    exit "$rc"
  fi
  printf '%s\n' "$out" | grep -q "^$name: PASS" || printf '%s: PASS\n' "$name"
}
step biome npx --no-install biome check .
step typecheck npm run --silent typecheck
step slicc-lint-comments scripts/lint-comments.sh
step slicc-no-unit-tests npx --no-install slicc-no-unit-tests
step slicc-agents-md npx --no-install slicc-agents-md
printf 'slicc-lint: PASS\n'

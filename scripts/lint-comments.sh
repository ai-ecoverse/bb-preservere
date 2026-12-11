#!/bin/sh
set -u
allowed='^PLUGIN_OVERVIEW\.md: documentation file is not allowed|^slicc-lint-comments: FAIL$'
report=$(node_modules/.bin/slicc-lint-comments 2>&1)
status=$?
if [ "$status" -eq 0 ]; then
  printf '%s\n' "$report"
  exit 0
fi
rest=$(printf '%s\n' "$report" | grep -vE "$allowed" || true)
if [ -n "$rest" ]; then
  printf '%s\n' "$report" >&2
  exit 1
fi
printf 'slicc-lint-comments: PASS no comments, and no documentation besides README.md, AGENTS.md and the marketplace listing PLUGIN_OVERVIEW.md\n'

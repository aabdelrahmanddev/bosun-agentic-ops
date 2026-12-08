#!/usr/bin/env bash
# Checks that the test count quoted in the docs matches the suite. Usage: doc-drift.sh [count]
# Pass the count from the run you just did (`Tests  N passed`); without one it runs the suite (~60 s) and uses
# numTotalTests. (`vitest list` over-counts: it lists cases that the run does not execute.)
set -uo pipefail
cd "$(dirname "$0")/../../../.."   # repo root
count="${1:-}"
if [ -z "$count" ]; then
  out=$(mktemp); npx vitest run --reporter=json --outputFile="$out" >/dev/null 2>&1
  count=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["numTotalTests"])' "$out"); rm -f "$out"
fi
fail=0
check() { # file, regex with one capture group for the number, label
  local got
  got=$(grep -oE "$2" "$1" | head -1 | grep -oE '[0-9]+' | head -1)
  if [ "$got" = "$count" ]; then echo "ok    $3: $got"; else echo "DRIFT $3: says ${got:-nothing}, suite has $count"; fail=1; fi
}
check README.md '[0-9]+ automated tests' 'README'
check docs/04-proof-of-concept.md '[0-9]+ tests, all passing' 'docs/04'
check docs/walkthrough.html 'data-count="tests">[0-9]+' 'walkthrough.html'
exit $fail

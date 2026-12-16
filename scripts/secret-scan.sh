#!/usr/bin/env bash
# Fails if a likely secret is present. --staged checks staged changes, --all checks tracked files and the
# history of the current branch since tag poc-final.
set -euo pipefail
mode="${1:---staged}"
# AWS access key ids, secret-key assignments, private keys, bearer tokens and generic credential assignments.
pattern='(AKIA|ASIA)[0-9A-Z]{16}|aws_secret_access_key[[:space:]]*[=:]|-----BEGIN ([A-Z ]+ )?PRIVATE KEY-----|xox[baprs]-[0-9A-Za-z-]{10,}|(secret|password|passwd|api[_-]?key|token)["'"'"']?[[:space:]]*[:=][[:space:]]*["'"'"'][^"'"'"'$<{][^"'"'"']{11,}["'"'"']'
exclude=':(exclude)package-lock.json :(exclude)scripts/secret-scan.sh :(exclude)scripts/secret-scan.allow :(exclude)*.svg'
# Reviewed false positives, one regular expression per line (comments and blank lines dropped).
allow=$(mktemp)
trap 'rm -f "$allow"' EXIT
grep -Ev '^[[:space:]]*(#|$)' "$(dirname "$0")/secret-scan.allow" > "$allow" || true
# Prints the candidate lines that no allow entry excuses; succeeds only if there is at least one.
unexcused() { grep -Ein -- "$pattern" | { if [ -s "$allow" ]; then grep -Evf "$allow"; else cat; fi; }; }
found=0
if [ "$mode" = "--staged" ]; then
  if git diff --cached -U0 -- . $exclude | grep -E '^\+' | grep -Ev '^\+\+\+' | unexcused; then found=1; fi
else
  if git grep -IE -- "$pattern" -- . $exclude | unexcused; then found=1; fi
  base=$(git rev-parse -q --verify poc-final 2>/dev/null || true)
  range="${base:+$base..}HEAD"
  if git log -p -U0 "$range" -- . $exclude | grep -E '^\+' | grep -Ev '^\+\+\+' | unexcused; then found=1; fi
fi
if [ "$found" -ne 0 ]; then
  echo "secret-scan: possible secret found. Remove it and use AWS Secrets Manager." >&2
  exit 1
fi
echo "secret-scan: clean ($mode)"

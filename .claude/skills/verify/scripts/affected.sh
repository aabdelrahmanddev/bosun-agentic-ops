#!/usr/bin/env bash
# Prints the checks to run for the changed files. Usage: affected.sh [files...]
# Without arguments it uses git (tracked changes + untracked files).
set -euo pipefail
cd "$(dirname "$0")/../../../.."   # repo root

if [ "$#" -gt 0 ]; then
  files=$(printf '%s\n' "$@")
elif git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  files=$( { git diff --name-only HEAD 2>/dev/null || git diff --name-only; git ls-files --others --exclude-standard; } | sort -u)
else
  echo "No git repo and no files given: running everything."
  files="packages/core/x packages/api/x packages/web/x packages/infra/x"
fi

[ -z "$files" ] && { echo "No changes detected."; exit 0; }

core=0 api=0 web=0 infra=0 mig=0 docs=0 diag=0 claude=0 http=0 demo=0 tests=0
while IFS= read -r f; do
  case "$f" in
    */test/*) tests=1; case "$f" in packages/core/*) core=1;; packages/api/*) api=1;; packages/infra/*) infra=1;; esac ;;
    packages/core/*) core=1 ;;
    packages/api/*) api=1 ;;
    packages/web/*) web=1 ;;
    packages/infra/*) infra=1 ;;
    db/migrations/*) mig=1; api=1 ;;
    docs/diagrams/*.py) diag=1 ;;
    .claude/*|CLAUDE.md) claude=1 ;;
    packages/api/src/http/*) http=1; api=1; demo=1 ;;
    packages/api/src/seed/*|packages/api/src/services/*|scripts/demo*.mjs) api=1; demo=1 ;;
    docs/*|*.md) docs=1 ;;
  esac
done <<< "$files"
[ $core = 1 ] && api=1   # api depends on core

echo "Changed files:"; echo "$files" | sed 's/^/  /'
echo; echo "Targeted checks:"
[ $core = 1 ] && echo "  npx tsc -p packages/core/tsconfig.json && npx vitest run packages/core"
[ $mig = 1 ] && echo "  python3 .claude/skills/postgres/scripts/schema-audit.py"
[ $http = 1 ] && echo "  bash .claude/skills/fastify-api/scripts/api-doc-coverage.sh"
[ $claude = 1 ] && echo "  bash .claude/skills/verify/scripts/lint-claude-config.sh"
[ $mig = 1 ] && echo "  npx vitest run packages/api/test/migrate.test.ts packages/api/test/isolation.test.ts"
[ $api = 1 ] && echo "  npx tsc -p packages/api/tsconfig.json && npx vitest run packages/api"
[ $web = 1 ] && echo "  npx tsc -p packages/web/tsconfig.json && npm run build -w @platform/web"
[ $infra = 1 ] && echo "  npx tsc -p packages/infra/tsconfig.json && npx vitest run packages/infra && npm run synth"
[ $diag = 1 ] && echo "  python3 docs/diagrams/build.py --png"
[ $demo = 1 ] && echo "  demo smoke: npm run demo (fresh) then npm run demo:api -- --auto   (see the demo skill)"
[ $tests = 1 ] || [ $docs = 1 ] && echo "  bash .claude/skills/verify/scripts/doc-drift.sh   (test counts in README, docs/04, walkthrough)"
[ $docs = 1 ] && echo "  (docs) check edited links/anchors"
echo; echo "Full gate before done:"
echo "  npm run typecheck && npm test"
exit 0

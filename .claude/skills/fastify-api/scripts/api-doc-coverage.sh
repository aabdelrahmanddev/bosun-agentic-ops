#!/usr/bin/env bash
# Lists routes registered in packages/api/src/http/server.ts that docs/API.md does not mention.
cd "$(dirname "$0")/../../../.." || exit 1
total=0; missing=0
while read -r method route; do
  total=$((total+1))
  pattern=$(printf '%s' "$route" | sed -E 's/:[A-Za-z]+/[^ `|]*/g')
  if ! grep -qE "$pattern" docs/API.md; then
    echo "undocumented: $method $route"; missing=$((missing+1))
  fi
done < <(grep -oE "app\.(get|post|put|patch|delete)\('[^']+'" packages/api/src/http/server.ts \
          | sed -E "s/app\.([a-z]+)\('(.*)'/\1 \2/" | awk '{print toupper($1), $2}')
echo "$total routes, $missing undocumented in docs/API.md"

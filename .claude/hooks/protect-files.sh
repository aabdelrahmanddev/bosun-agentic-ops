#!/usr/bin/env bash
# PreToolUse (Edit|Write): block edits that should never be made by hand.
#  - existing SQL migrations (append-only; add a new NNNN_*.sql instead)
#  - generated output (dist/, cdk.out/, generated diagram SVG/PNG are produced by build.py)
#  - lockfile and real env files
input=$(cat)
f=$(printf '%s' "$input" | jq -r '.tool_input.file_path // empty')
[ -z "$f" ] && exit 0
root="${CLAUDE_PROJECT_DIR:-$(pwd)}"
rel="${f#"$root"/}"
base=$(basename "$f")

block() { echo "Blocked by .claude/hooks/protect-files.sh: $1" >&2; exit 2; }

case "$rel" in
  db/migrations/*.sql)
    [ -e "$f" ] && block "$rel is an existing migration. Migrations are append-only: create the next NNNN_<name>.sql instead." ;;
  */dist/*|dist/*|*/cdk.out/*) block "$rel is build output. Change the source and rebuild." ;;
  docs/diagrams/*.svg|docs/diagrams/*.png) block "$rel is generated. Edit docs/diagrams/diagrams_*.py and run python3 docs/diagrams/build.py." ;;
esac
case "$base" in
  package-lock.json) block "edit package.json and run npm install instead of editing the lockfile." ;;
  .env|.env.local|.env.production|.env.*.local) block "$base holds real configuration/secrets; edit .env.example instead." ;;
esac
exit 0

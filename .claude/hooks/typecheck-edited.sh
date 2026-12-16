#!/usr/bin/env bash
# PostToolUse (Edit|Write): typecheck the workspace of an edited .ts/.tsx file (~1-2 s with TypeScript 7).
# Exit 2 feeds the errors back to Claude so it fixes them right away; the edit itself stays.
input=$(cat)
f=$(printf '%s' "$input" | jq -r '.tool_input.file_path // empty')
case "$f" in *.ts|*.tsx) ;; *) exit 0 ;; esac
root="${CLAUDE_PROJECT_DIR:-$(pwd)}"
rel="${f#"$root"/}"
case "$rel" in
  libs/*/*|services/*/*) ws=$(printf '%s' "$rel" | cut -d/ -f1-2) ;;
  agents/host/*) ws=agents/host ;;
  policies/*|evals/*|demo/*|infra/*|web/*) ws=$(printf '%s' "$rel" | cut -d/ -f1) ;;
  *) exit 0 ;;
esac
cfg="$root/$ws/tsconfig.json"
[ -f "$cfg" ] || exit 0
out=$(cd "$root" && npx --no-install tsc -p "$cfg" --noEmit 2>&1) && exit 0
echo "Typecheck failed in $ws after editing $rel:" >&2
printf '%s\n' "$out" | head -30 >&2
exit 2

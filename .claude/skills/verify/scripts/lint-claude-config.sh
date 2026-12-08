#!/usr/bin/env bash
# Validates the Claude Code setup: skill/agent/rule frontmatter, settings JSON, hook scripts executable,
# CLAUDE.md length. Usage: lint-claude-config.sh [repo_root]
root="${1:-$(cd "$(dirname "$0")/../../../.." && pwd)}"
fail=0
err() { echo "FAIL $*"; fail=1; }

for f in "$root"/.claude/skills/*/SKILL.md "$HOME"/.claude/skills/*/SKILL.md "$root"/.claude/agents/*.md; do
  [ -f "$f" ] || continue
  head -1 "$f" | grep -qx -- '---' || { err "$f: no frontmatter"; continue; }
  fm=$(awk 'NR==1{next} /^---$/{exit} {print}' "$f")
  printf '%s\n' "$fm" | grep -q '^description: .\+' || err "$f: missing description"
  desc=$(printf '%s\n' "$fm" | sed -n 's/^description: //p')
  [ ${#desc} -le 1536 ] || err "$f: description ${#desc} chars (> 1536 is truncated)"
  printf '%s' "$desc" | grep -qE ': | #' && err "$f: description contains ': ' or ' #' (breaks plain YAML; quote it)"
  case "$f" in */skills/*)
    dir=$(basename "$(dirname "$f")")
    name=$(printf '%s\n' "$fm" | sed -n 's/^name: //p')
    [ -z "$name" ] || [ "$name" = "$dir" ] || err "$f: name '$name' != directory '$dir'"
    lines=$(wc -l < "$f"); [ "$lines" -le 500 ] || err "$f: $lines lines (keep SKILL.md < 500; move detail to references/)"
    # linked supporting files must exist
    for link in $(grep -oE '\]\((references|scripts)/[^)]+\)' "$f" | sed -E 's/^\]\(//; s/\)$//'); do
      [ -e "$(dirname "$f")/$link" ] || err "$f: broken link $link"
    done;;
  esac
done
for f in "$root"/.claude/rules/*.md; do
  [ -f "$f" ] || continue
  head -1 "$f" | grep -qx -- '---' && awk 'NR==1{next} /^---$/{exit} {print}' "$f" | grep -q '^paths:' || echo "note $f: no paths frontmatter (loads every session)"
done
for s in "$root"/.claude/settings.json "$root"/.claude/settings.local.json; do
  [ -f "$s" ] && { python3 -m json.tool "$s" >/dev/null 2>&1 || err "$s: invalid JSON"; }
done
for h in "$root"/.claude/hooks/*.sh "$root"/.claude/skills/*/scripts/*; do
  [ -f "$h" ] && { [ -x "$h" ] || err "$h: not executable"; }
done
n=$(wc -l < "$root/CLAUDE.md"); [ "$n" -le 200 ] || err "CLAUDE.md is $n lines (> 200 lowers adherence)"
[ $fail = 0 ] && echo "Claude config OK"
exit $fail

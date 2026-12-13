#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

files() {
  git -c core.quotePath=false ls-files --cached --others --exclude-standard -- "$@" | while IFS= read -r file; do
    if [ -f "$file" ]; then printf '%s\n' "$file"; fi
  done | sort
}

projects=$(files ':(glob)**/uv.lock' | sed 's|/uv\.lock$||')

uv run --project ml --locked ruff check
uv run --project ml --locked ruff format --check
uv run --project ml --locked pyright

files ':(glob)**/test_*.py' | while IFS= read -r test; do
  project=
  for dir in $projects; do
    case $test in "$dir"/*) if [ ${#dir} -gt ${#project} ]; then project=$dir; fi ;; esac
  done
  if [ -n "$project" ]; then
    echo "== $test (uv project $project)"
    uv run --project "$project" --locked python -I "$test" < /dev/null
  else
    echo "== $test (python3, outside every uv project)"
    python3 -I "$test" < /dev/null
  fi
done

#!/bin/sh
list=markdown-limits.txt
[ -f "$list" ] || { echo "$list is missing. List each Markdown file as '<line limit> <path>'." >&2; exit 1; }

problems() {
  git -c core.quotePath=false ls-files --cached --others --exclude-standard -- '*.md' '*.mdx' | while IFS= read -r file; do
    [ -f "$file" ] || continue
    limit=$(awk -v f="$file" 'substr($0, index($0, " ") + 1) == f { print $1 }' "$list")
    lines=$(awk 'END { print NR }' < "$file")
    if [ -z "$limit" ]; then
      echo "$file is not in $list."
    elif [ "$(printf '%s\n' "$limit" | wc -l)" -gt 1 ]; then
      echo "$file is in $list more than once."
    elif [ "$lines" -gt "$limit" ]; then
      echo "$file has $lines lines; the limit is $limit."
    fi
  done
  while read -r limit file; do
    case $limit in
      '' | *[!0-9]*) echo "$list: '$limit $file' must start with a line count." ;;
      *) [ -f "$file" ] || echo "$file is in $list but doesn't exist. Remove it from the list." ;;
    esac
  done < "$list"
}

found=$(problems)
[ -z "$found" ] && exit 0
printf '%s\n' "$found" >&2
echo "Markdown is guarded. Put rules in types, lint rules or tests, and keep docs to what a reader needs. Add a file or raise a limit in $list only when a person asked for that text." >&2
exit 1

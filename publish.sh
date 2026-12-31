#!/bin/bash
# 글을 고친 뒤 실행: 사이트를 빌드해서 gh-pages 브랜치에 올린다.
set -euo pipefail
cd "$(dirname "$0")"
HUGO="${HUGO:-$HOME/.local/bin/hugo-0.147.9}"
OUT="$(mktemp -d)"
"$HUGO" --gc --minify --baseURL https://yeomin01.github.io/ -d "$OUT"
touch "$OUT/.nojekyll"
URL="$(git remote get-url origin)"
cd "$OUT"
git init -q -b gh-pages
git config user.name Yeomin01
git config user.email 89344605+Yeomin01@users.noreply.github.com
git add -A
git commit -q -m "publish"
git push -f "$URL" gh-pages

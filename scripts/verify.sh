#!/usr/bin/env bash
# verify.sh — zamknięta pętla kombain.pl (TS/PG/Astro, bez flutter)
# exit 0 = pass, exit !=0 = fail + przyczyna na stdout
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
FAIL=0

TMPDIR="$(mktemp -d)"
trap 'rm -rf "$TMPDIR"' EXIT

say() { echo "== $*"; }
fail() { echo "FAIL: $*"; FAIL=1; }

say "0. git add -N (nowe pliki widoczne w diffie)"
git add -N . >/dev/null 2>&1 || true

say "1. sekrety w diffie kodu i deploy/ (blokujące, bez docs/*.md i *.test.ts)"
SECRET_DIFF="$(
  git diff HEAD -- 'packages/**' 'apps/**' 'deploy/**' ':!*.md' ':!*.test.ts' \
    | grep -E '^\+' \
    | grep -vE '^\+\+\+' \
    | grep -vE '^\+[[:space:]]*#' \
    | grep -Ev '=[[:space:]]*(\$\{[A-Z0-9_:-]+\}|CHANGE_ME\b|<[^>]+>|\*\*\*)[[:space:]]*$' \
    | grep -Ei 'GEMINI_API_KEY=.+|SCRAPINGANT_API_KEY=.+|DEEPSEEK_API_KEY=.+|FAL_API_KEY=.+|DIRECTUS_PUBLIC_READ_TOKEN=.+|TELEGRAM_BOT_TOKEN=.+|R2_SECRET_ACCESS_KEY=.+|BEGIN [A-Z ]*PRIVATE KEY|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.' \
    || true
)"
if [ -n "$SECRET_DIFF" ]; then
  echo "$SECRET_DIFF" | head -n 10
  fail "sekret w diffie (klucz/JWT)"
else
  echo "ok: brak sekretów w diffie"
fi

STAGED_FORBIDDEN="$(
  git diff --cached --name-only \
    | grep -Ev '(^|/)\.env\.example$' \
    | grep -E '(^|/)\.env($|\.)|(^|/)deploy/worker\.env($|\.)|(^|/)deploy/.*\.local\.yml$|^docs/vps-inventory\.md$|\.pem$|\.key$|\.sqlite$' \
    || true
)"
if [ -n "$STAGED_FORBIDDEN" ]; then
  echo "$STAGED_FORBIDDEN"
  fail "niedozwolony plik w stage (.env/worker.env/local.yml/vps-inventory/pem/key/sqlite)"
else
  echo "ok: stage czysty"
fi

say "2. tsc --noEmit (jeśli jest packages/ lub apps/)"
if [ -f package.json ] && [ -d node_modules ]; then
  if npx tsc --noEmit >"$TMPDIR/tsc.log" 2>&1; then
    echo "ok: tsc"
  else
    head -n 50 "$TMPDIR/tsc.log"
    fail "tsc"
  fi
else
  echo "skip: brak node_modules (tsc po npm install)"
fi

say "3. vitest (jeśli istnieje)"
if [ -f package.json ] && [ -d node_modules ] && npx vitest --version >/dev/null 2>&1; then
  if npx vitest run >"$TMPDIR/vitest.log" 2>&1; then
    tail -n 30 "$TMPDIR/vitest.log"
    echo "ok: vitest"
  else
    tail -n 50 "$TMPDIR/vitest.log"
    fail "vitest"
  fi
else
  echo "skip: vitest niedostępny"
fi

say "4. lint promptów (placeholders, PocketBase — bez *.test.ts)"
shopt -s nullglob
PROMPT_FILES=()
for f in apps/worker/src/prompts.ts apps/worker/src/prompts/*.md; do
  [ -f "$f" ] && PROMPT_FILES+=("$f")
done
shopt -u nullglob
if [ "${#PROMPT_FILES[@]}" -gt 0 ]; then
  if grep -rn 'WPISZ' "${PROMPT_FILES[@]}"; then
    fail "placeholder [WPISZ] w promptach"
  else
    echo "ok: brak placeholderów"
  fi
  if grep -rni --exclude='*.test.ts' 'pocketbase' apps/worker/src; then
    fail "PocketBase zamiast PG"
  else
    echo "ok: brak PocketBase"
  fi
else
  echo "skip: brak promptów (przed F2-T4)"
fi

say "5. SQL: zakaz interpolacji {{ }} w packages/db/*.ts (bez *.test.ts)"
if [ -d packages/db ]; then
  if grep -rn --include='*.ts' --exclude='*.test.ts' '{{' packages/db; then
    fail "interpolacja {{ }} w SQL"
  else
    echo "ok: SQL parametryzowane"
  fi
else
  echo "skip: brak packages/db (przed F1-T1)"
fi

say "6. Astro build (apps/web)"
if [ -f apps/web/astro.config.mjs ] && [ -d node_modules/astro ]; then
  if npm run build --workspace @kombain/web >"$TMPDIR/astro-build.log" 2>&1; then
    echo "ok: astro build"
  else
    tail -n 40 "$TMPDIR/astro-build.log"
    fail "astro build"
  fi
else
  echo "skip: brak Astro (przed F3-T1)"
fi

if [ "$FAIL" -ne 0 ]; then echo "RESULT: FAIL"; exit 1; fi
echo "RESULT: PASS"

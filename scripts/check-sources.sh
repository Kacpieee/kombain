#!/usr/bin/env bash
# check-sources.sh — ręczny walidator listy źródeł z pliku SQL (poza CI).
# Użycie: bash scripts/check-sources.sh [deploy/sql/seed-sources.sql] [--titles] [--articles 2] [--max-ms 8000]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if command -v bun >/dev/null 2>&1; then
  exec env NODE_PATH="$ROOT/node_modules" bun apps/worker/src/scripts/check-sources.ts "$@"
fi

echo "Brak 'bun' w PATH — zainstaluj Bun lub uruchom skrypt przez runtime TS." >&2
exit 1

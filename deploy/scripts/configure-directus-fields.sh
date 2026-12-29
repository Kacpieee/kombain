#!/usr/bin/env bash
# configure-directus-fields.sh — konfiguruje interfejsy 7 pól Priorytetu 1 w Directusie 10.13.
# Wysyła wyłącznie PATCH /fields/:collection/:field z kluczem "meta" (zero DDL / zmian schematu PG).
# Przed każdym PATCH weryfikuje przez GET /fields/:collection/:field, że pole ma schema != null
# (chroni przed tworzeniem fantomów w directus_fields).
# Idempotentny; hasło i token nie trafiają do argv, historii ani repo.
set -euo pipefail

BASE_URL="${DIRECTUS_URL:-https://cms.kombain.pl}"
BASE_URL="${BASE_URL%/}"
ADMIN_EMAIL="${DIRECTUS_ADMIN_EMAIL:-admin@kombain.pl}"
DRY_RUN=0

usage() {
  cat <<'EOF'
Użycie: configure-directus-fields.sh [--dry-run] [-h|--help]

Konfiguruje interfejsy 7 pól Priorytetu 1 w Directusie 10.13 (wyłącznie meta w directus_fields,
bez modyfikacji schematu PostgreSQL).

Opcje:
  --dry-run    Sprawdza GET /fields/:collection/:field (schema != null) i wypisuje obecny vs
               docelowy interface; pomija PATCH, cache/clear i weryfikację końcową.
  -h, --help   Wyświetla tę pomoc i kończy z kodem 0.

Zmienne środowiskowe:
  DIRECTUS_URL              Adres Directusa (domyślnie: https://cms.kombain.pl)
  DIRECTUS_ADMIN_EMAIL      Email admina (domyślnie: admin@kombain.pl)
  DIRECTUS_ADMIN_PASSWORD   Hasło admina (opcjonalnie; inaczej prompt bez echa na TTY)
EOF
}

fail() { echo "FAIL: $*" >&2; exit 1; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fail "nieznana opcja: $1 (użyj --help)"
      ;;
  esac
done

command -v curl >/dev/null 2>&1 || fail "brak curl"
command -v python3 >/dev/null 2>&1 || fail "brak python3"

FIELDS_SPEC_JSON="$(cat <<'EOF'
[
  {
    "collection": "articles",
    "field": "status",
    "payload": {
      "meta": {
        "interface": "select-dropdown",
        "options": {
          "choices": [
            { "text": "Opublikowany", "value": "published" },
            { "text": "Zaplanowany", "value": "scheduled" },
            { "text": "Szkic", "value": "draft" },
            { "text": "Odrzucony", "value": "rejected" }
          ],
          "allowOther": false,
          "allowNone": false
        },
        "display": "labels",
        "display_options": {
          "showAsDot": true,
          "choices": [
            { "text": "Opublikowany", "value": "published", "foreground": "#166534", "background": "#dcfce7" },
            { "text": "Zaplanowany", "value": "scheduled", "foreground": "#1e40af", "background": "#dbeafe" },
            { "text": "Szkic", "value": "draft", "foreground": "#854d0e", "background": "#fef9c3" },
            { "text": "Odrzucony", "value": "rejected", "foreground": "#991b1b", "background": "#fee2e2" }
          ]
        }
      }
    }
  },
  {
    "collection": "sources",
    "field": "type",
    "payload": {
      "meta": {
        "interface": "select-radio",
        "options": {
          "choices": [
            { "text": "RSS", "value": "rss" },
            { "text": "Scraper HTML", "value": "scraper" }
          ],
          "allowOther": false
        },
        "display": "labels",
        "display_options": {
          "choices": [
            { "text": "RSS", "value": "rss", "foreground": "#1e40af", "background": "#dbeafe" },
            { "text": "Scraper HTML", "value": "scraper", "foreground": "#6b21a8", "background": "#f3e8ff" }
          ]
        }
      }
    }
  },
  {
    "collection": "sources",
    "field": "language",
    "payload": {
      "meta": {
        "interface": "select-dropdown",
        "options": {
          "choices": [
            { "text": "Polski (pl)", "value": "pl" },
            { "text": "Angielski (en)", "value": "en" },
            { "text": "Niemiecki (de)", "value": "de" },
            { "text": "Francuski (fr)", "value": "fr" },
            { "text": "Hiszpański (es)", "value": "es" },
            { "text": "Włoski (it)", "value": "it" },
            { "text": "Niderlandzki (nl)", "value": "nl" },
            { "text": "Ukraiński (uk)", "value": "uk" }
          ],
          "allowOther": true,
          "allowNone": false
        }
      }
    }
  },
  {
    "collection": "sources",
    "field": "fetch_interval_minutes",
    "payload": {
      "meta": {
        "interface": "select-dropdown",
        "options": {
          "choices": [
            { "text": "1 godz. (60 min)", "value": 60 },
            { "text": "3 godz. (180 min)", "value": 180 },
            { "text": "6 godz. (360 min)", "value": 360 },
            { "text": "12 godz. (720 min)", "value": 720 },
            { "text": "24 godz. (1440 min)", "value": 1440 }
          ],
          "allowOther": true,
          "allowNone": false
        }
      }
    }
  },
  {
    "collection": "sources",
    "field": "priority",
    "payload": {
      "meta": {
        "interface": "slider",
        "options": {
          "minValue": 1,
          "maxValue": 10,
          "stepInterval": 1,
          "alwaysShowValue": true
        }
      }
    }
  },
  {
    "collection": "articles",
    "field": "needs_human_check",
    "payload": {
      "meta": {
        "interface": "boolean",
        "display": "boolean"
      }
    }
  },
  {
    "collection": "sources",
    "field": "is_active",
    "payload": {
      "meta": {
        "interface": "boolean",
        "display": "boolean"
      }
    }
  }
]
EOF
)"

PARSED_SPECS="$(printf '%s' "$FIELDS_SPEC_JSON" | python3 -c '
import json, sys

specs = json.load(sys.stdin)
if not isinstance(specs, list) or len(specs) != 7:
    raise SystemExit("FAIL: oczekiwano dokładnie 7 definicji pól")

for item in specs:
    col = item["collection"]
    fld = item["field"]
    payload = item["payload"]
    if list(payload.keys()) != ["meta"]:
        raise SystemExit(f"FAIL: {col}.{fld} payload musi mieć wyłącznie klucz meta")
    meta = payload["meta"]
    for forbidden in ("schema", "type", "conditions", "readonly"):
        if forbidden in payload or forbidden in meta:
            raise SystemExit(f"FAIL: {col}.{fld} zawiera niedozwolony klucz {forbidden}")
    iface = meta.get("interface")
    if not isinstance(iface, str) or not iface:
        raise SystemExit(f"FAIL: {col}.{fld} brak poprawnego meta.interface")
    if col == "articles" and fld == "status":
        expected_statuses = {"published", "scheduled", "draft", "rejected"}
        opt_choices = (meta.get("options") or {}).get("choices")
        disp_choices = (meta.get("display_options") or {}).get("choices")
        if not isinstance(opt_choices, list) or not isinstance(disp_choices, list):
            raise SystemExit("FAIL: articles.status: brak options.choices lub display_options.choices")
        opt_vals = {c.get("value") for c in opt_choices if isinstance(c, dict)}
        disp_vals = {c.get("value") for c in disp_choices if isinstance(c, dict)}
        if opt_vals != expected_statuses or disp_vals != expected_statuses:
            raise SystemExit(
                f"FAIL: articles.status: niezgodne statusy (options={sorted(opt_vals)}, display={sorted(disp_vals)})"
            )
        sched_opt = next((c for c in opt_choices if isinstance(c, dict) and c.get("value") == "scheduled"), None)
        if not sched_opt or sched_opt.get("text") != "Zaplanowany":
            raise SystemExit("FAIL: articles.status: status scheduled musi mieć etykietę Zaplanowany")
    if col == "sources" and fld == "fetch_interval_minutes":
        choices = meta.get("options", {}).get("choices", [])
        if not choices or not all(type(c.get("value")) is int for c in choices):
            raise SystemExit("FAIL: sources.fetch_interval_minutes wymaga intów w choices[].value")
    compact = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    print(f"{col}\t{fld}\t{iface}\t{compact}")
')"

TMPDIR="$(mktemp -d)"
trap 'rm -rf "$TMPDIR"' EXIT

if [ -z "${DIRECTUS_ADMIN_PASSWORD:-}" ]; then
  [ -t 0 ] || fail "brak TTY — ustaw DIRECTUS_ADMIN_PASSWORD w env (nie w repo)"
  read -rsp "Directus admin password (${ADMIN_EMAIL}): " DIRECTUS_ADMIN_PASSWORD
  echo
fi

LOGIN_JSON="$(printf '%s' "$DIRECTUS_ADMIN_PASSWORD" | python3 -c 'import json,sys
print(json.dumps({"email": sys.argv[1], "password": sys.stdin.read()}))' "$ADMIN_EMAIL")"
TOKEN="$(printf '%s' "$LOGIN_JSON" | curl -sS -X POST "$BASE_URL/auth/login" \
  -H 'Content-Type: application/json' --data-binary @- \
  | python3 -c 'import json,sys
try:
    print(json.load(sys.stdin).get("data", {}).get("access_token", ""))
except Exception:
    print("")')"
unset DIRECTUS_ADMIN_PASSWORD LOGIN_JSON
[ -n "$TOKEN" ] || fail "logowanie nie zwróciło tokena (zły email/hasło lub konto bez admina)"

(umask 077 && printf 'Authorization: Bearer %s' "$TOKEN" >"$TMPDIR/auth.hdr")
chmod 600 "$TMPDIR/auth.hdr"
unset TOKEN

inspect_field() {
  local col="$1" fld="$2" code
  code="$(curl -sS -o "$TMPDIR/field.json" -w '%{http_code}' \
    -H @"$TMPDIR/auth.hdr" "$BASE_URL/fields/$col/$fld")"
  if [ "$code" != "200" ]; then
    echo "FAIL: GET /fields/$col/$fld zwrócił HTTP $code" >&2
    head -c 300 "$TMPDIR/field.json" >&2 2>/dev/null || true
    echo >&2
    exit 1
  fi
  python3 -c '
import json, sys
col, fld = sys.argv[1], sys.argv[2]
try:
    body = json.load(sys.stdin)
    data = body["data"]
except Exception:
    print(f"FAIL: brak poprawnej odpowiedzi JSON dla pola {col}.{fld}", file=sys.stderr)
    raise SystemExit(2)
if not isinstance(data.get("schema"), dict) or not data["schema"]:
    print(f"FAIL: pole {col}.{fld} nie ma schema w bazie (ryzyko fantomu schema:null)", file=sys.stderr)
    raise SystemExit(3)
meta = data.get("meta")
iface = meta.get("interface") if isinstance(meta, dict) else None
print(iface if iface else "null")
' "$col" "$fld" <"$TMPDIR/field.json"
}

patch_field() {
  local col="$1" fld="$2" payload="$3" expected_iface="$4" code
  code="$(printf '%s' "$payload" | curl -sS -o "$TMPDIR/resp.json" -w '%{http_code}' \
    -X PATCH "$BASE_URL/fields/$col/$fld" -H @"$TMPDIR/auth.hdr" \
    -H 'Content-Type: application/json' --data-binary @-)"
  if [ "$code" = "200" ]; then
    echo "ok   ${col}.${fld} -> ${expected_iface}"
  else
    echo "FAIL ${col}.${fld} (http $code)" >&2
    head -c 300 "$TMPDIR/resp.json" >&2 2>/dev/null || true
    echo >&2
    exit 1
  fi
}

clear_cache() {
  local code
  code="$(curl -sS -o "$TMPDIR/cache.json" -w '%{http_code}' \
    -X POST "$BASE_URL/utils/cache/clear?system=true" -H @"$TMPDIR/auth.hdr")"
  if [ "$code" = "200" ] || [ "$code" = "204" ]; then
    echo "ok   cache cleared (http $code)"
  else
    echo "FAIL POST /utils/cache/clear?system=true (http $code)" >&2
    head -c 300 "$TMPDIR/cache.json" >&2 2>/dev/null || true
    echo >&2
    exit 1
  fi
}

verify_field() {
  local col="$1" fld="$2" expected_iface="$3" code
  code="$(curl -sS -o "$TMPDIR/verify.json" -w '%{http_code}' \
    -H @"$TMPDIR/auth.hdr" "$BASE_URL/fields/$col/$fld")"
  if [ "$code" != "200" ]; then
    echo "FAIL: weryfikacja GET /fields/$col/$fld zwróciła HTTP $code" >&2
    head -c 300 "$TMPDIR/verify.json" >&2 2>/dev/null || true
    echo >&2
    exit 1
  fi
  python3 -c '
import json, sys
col, fld, expected_iface = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    data = json.load(sys.stdin)["data"]
except Exception:
    raise SystemExit(f"FAIL: {col}.{fld}: brak poprawnej odpowiedzi JSON przy weryfikacji")
if not isinstance(data.get("schema"), dict) or not data["schema"]:
    raise SystemExit(f"FAIL: {col}.{fld}: brak schema (fantom schema:null)")
meta = data.get("meta")
if not isinstance(meta, dict):
    raise SystemExit(f"FAIL: {col}.{fld}: meta jest puste")
actual_iface = meta.get("interface")
if actual_iface != expected_iface:
    raise SystemExit(f"FAIL: {col}.{fld}: interface={actual_iface!r}, oczekiwano {expected_iface!r}")
if col == "articles" and fld == "status":
    expected_statuses = {"published", "scheduled", "draft", "rejected"}
    opt_choices = (meta.get("options") or {}).get("choices")
    disp_choices = (meta.get("display_options") or {}).get("choices")
    if not isinstance(opt_choices, list) or not isinstance(disp_choices, list):
        raise SystemExit("FAIL: articles.status: brak options.choices lub display_options.choices")
    opt_vals = {c.get("value") for c in opt_choices if isinstance(c, dict)}
    disp_vals = {c.get("value") for c in disp_choices if isinstance(c, dict)}
    if opt_vals != expected_statuses or disp_vals != expected_statuses:
        raise SystemExit(
            f"FAIL: articles.status: niezgodne statusy (options={sorted(opt_vals)}, display={sorted(disp_vals)})"
        )
    sched_opt = next((c for c in opt_choices if isinstance(c, dict) and c.get("value") == "scheduled"), None)
    if not sched_opt or sched_opt.get("text") != "Zaplanowany":
        raise SystemExit("FAIL: articles.status: status scheduled musi mieć etykietę Zaplanowany")
if col == "sources" and fld == "fetch_interval_minutes":
    choices = (meta.get("options") or {}).get("choices")
    if not isinstance(choices, list) or not choices:
        raise SystemExit("FAIL: sources.fetch_interval_minutes: brak options.choices")
    bad = [c.get("value") for c in choices if type(c.get("value")) is not int]
    if bad:
        raise SystemExit(f"FAIL: sources.fetch_interval_minutes: nie-intowe wartości w choices: {bad!r}")
print(f"ok   {col}.{fld}: interface={actual_iface}, schema=present")
' "$col" "$fld" "$expected_iface" <"$TMPDIR/verify.json"
}

if [ "$DRY_RUN" -eq 1 ]; then
  echo "== dry-run (bez PATCH i bez cache/clear)"
fi

while IFS=$'\t' read -r col fld expected_iface payload; do
  current_iface="$(inspect_field "$col" "$fld")"
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "dry-run ${col}.${fld}: interface ${current_iface} -> ${expected_iface} (schema OK)"
  else
    patch_field "$col" "$fld" "$payload" "$expected_iface"
  fi
done <<< "$PARSED_SPECS"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "OK (dry-run): zweryfikowano 7 pól (schema != null), brak zmian na serwerze"
  exit 0
fi

echo "== czyszczenie cache"
clear_cache

echo "== weryfikacja"
while IFS=$'\t' read -r col fld expected_iface _payload; do
  verify_field "$col" "$fld" "$expected_iface"
done <<< "$PARSED_SPECS"

echo "OK: skonfigurowano 7 pól Directusa (PATCH meta, schemat PostgreSQL nietknięty)"

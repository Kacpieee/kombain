#!/usr/bin/env bash
# configure-directus-ux.sh — konfiguruje UX panelu Directusa 10.13:
#   1) sekcje formularza articles (4 aliasy group-detail), kolejność/szerokość pól oraz
#      readonly/required/interface/conditions na articles i sources (m.in. edytowalne i wymagane
#      articles.source_url pod ręczne tworzenie artykułu; zero DDL, zero nadpisywania 7 pól
#      z fields.sh, zero input-rich-text-html/TinyMCE na articles.text_content),
#   2) globalne bookmarki (/presets, user:null, role:null): „Szkice do sprawdzenia”,
#      „Zaplanowane do publikacji”, „Czekające na zdjęcia”, „Media gotowe do publikacji”
#      i „Tablica (Kanban)”,
#   3) 2 Flows (/flows + /operations): „Kombain: auto published_at” (items.create + items.update
#      z walidacją slug/category_id, blokadą przyszłej daty dla published oraz wymogiem
#      przyszłej daty i kompletności dla scheduled) oraz „Opublikuj zaznaczone” (tylko poprawne
#      szkice draft, z blokadą szkiców ze statusem media_status=pending_media).
# Idempotentny; hasło i token nie trafiają do argv, historii ani repo.
set -euo pipefail

BASE_URL="${DIRECTUS_URL:-https://cms.kombain.pl}"
BASE_URL="${BASE_URL%/}"
ADMIN_EMAIL="${DIRECTUS_ADMIN_EMAIL:-admin@kombain.pl}"
DRY_RUN=0

usage() {
  cat <<'EOF'
Użycie: configure-directus-ux.sh [--dry-run] [-h|--help]

Konfiguruje UX panelu Directusa 10.13 (aliasy group-detail i meta pól na articles/sources,
globalne bookmarki w /presets oraz 2 Flows w /flows + /operations).
Nie modyfikuje schematu PostgreSQL ani 7 pól zarządzanych przez configure-directus-fields.sh.

Opcje:
  --dry-run    Wykonuje wyłącznie zapytania GET, wypisuje plan zmian (create/update/skip/delete),
               pomija POST/PATCH/DELETE, cache/clear i weryfikację końcową.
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

DIRECTUS_UX_BASE_URL="$BASE_URL" \
DIRECTUS_UX_AUTH_HDR="$TMPDIR/auth.hdr" \
DIRECTUS_UX_TMPDIR="$TMPDIR" \
DIRECTUS_UX_DRY_RUN="$DRY_RUN" \
python3 - <<'PY'
import json
import os
import subprocess
import sys
import urllib.parse

BASE_URL = os.environ["DIRECTUS_UX_BASE_URL"].rstrip("/")
AUTH_HDR = os.environ["DIRECTUS_UX_AUTH_HDR"]
TMPDIR = os.environ["DIRECTUS_UX_TMPDIR"]
DRY_RUN = os.environ["DIRECTUS_UX_DRY_RUN"] == "1"

# 7 pól zarządzanych przez configure-directus-fields.sh — wolno zmieniać wyłącznie width/sort/group.
FIELDS_SH_MANAGED = {
    ("articles", "status"),
    ("articles", "needs_human_check"),
    ("sources", "type"),
    ("sources", "language"),
    ("sources", "fetch_interval_minutes"),
    ("sources", "priority"),
    ("sources", "is_active"),
}
ALLOWED_KEYS_ON_MANAGED = {"width", "sort", "group"}
FORBIDDEN_KEYS_ON_MANAGED = {"interface", "options", "display", "display_options"}

# Kolumny dodawane przez deploy/sql/migrate-media-workflow.sql (fail-closed z czytelnym komunikatem).
MEDIA_WORKFLOW_FIELDS = {
    ("articles", "media_status"),
    ("articles", "image_attribution"),
    ("articles", "image_source_url"),
}

# Kolumny dodawane przez deploy/sql/migrate-media-v2.sql (fail-closed z czytelnym komunikatem).
MEDIA_V2_FIELDS = {
    ("articles", "article_no"),
    ("articles", "inline_media_meta"),
}

def group_meta(sort: int, label_pl: str) -> dict:
    return {
        "interface": "group-detail",
        "special": ["alias", "no-data", "group"],
        "width": "full",
        "sort": sort,
        "options": {"start": "open"},
        "note": label_pl,
        "translations": [
            {"language": "pl-PL", "translation": label_pl},
            {"language": "en-US", "translation": label_pl},
        ],
    }

GROUP_ALIASES = [
    ("grp_publication", group_meta(10, "Publikacja i status")),
    ("grp_content", group_meta(20, "Treść i media")),
    ("grp_ai", group_meta(30, "Podsumowania AI i źródła")),
    ("grp_diagnostics", group_meta(40, "Diagnostyka")),
]

CONDITION_HIDE_WHEN_PUBLISHED = [
    {
        "name": "Ukryj dla opublikowanych",
        "rule": {"_and": [{"status": {"_eq": "published"}}]},
        "hidden": True,
    }
]

CONDITION_HIDE_WHEN_NOT_SCRAPER = [
    {
        "name": "Tylko dla typu scraper",
        "rule": {"_and": [{"type": {"_neq": "scraper"}}]},
        "hidden": True,
    }
]

COLUMN_FIELD_UPDATES = [
    # grp_publication
    ("articles", "status", {"group": "grp_publication", "sort": 1, "width": "half"}),
    ("articles", "needs_human_check", {"group": "grp_publication", "sort": 2, "width": "half"}),
    ("articles", "category_id", {"group": "grp_publication", "sort": 3, "width": "half"}),
    (
        "articles",
        "published_at",
        {
            "group": "grp_publication",
            "sort": 4,
            "width": "half",
            "note": (
                "Dla statusu „Zaplanowany” wpisz przyszłą datę i godzinę publikacji "
                "(UTC w API, w panelu według strefy przeglądarki). "
                "Dla statusu „Opublikowany” nie używaj przyszłej daty."
            ),
        },
    ),
    ("articles", "source_id", {"group": "grp_publication", "sort": 5, "width": "half"}),
    (
        "articles",
        "source_url",
        {
            "group": "grp_publication",
            "sort": 6,
            "width": "half",
            "readonly": False,
            "required": True,
            "interface": "input",
            "note": (
                "Wymagany i unikalny URL źródłowy (albo unikalny identyfikator dla wpisu "
                "ręcznego, np. manual://slug). Nie zmieniaj na wpisach workera — służy do deduplikacji."
            ),
        },
    ),
    (
        "articles",
        "article_no",
        {
            "group": "grp_publication",
            "sort": 7,
            "width": "half",
            "readonly": True,
            "interface": "input",
            "note": (
                "Stały numer artykułu (np. #14) nadawany automatycznie przez bazę danych; "
                "używany do jednoznacznego wskazywania wpisu w CLI mediów."
            ),
            "translations": [
                {"language": "pl-PL", "translation": "Numer artykułu (#)"},
                {"language": "en-US", "translation": "Article No (#)"},
            ],
        },
    ),
    # grp_content
    ("articles", "title", {"group": "grp_content", "sort": 1, "width": "full"}),
    ("articles", "slug", {"group": "grp_content", "sort": 2, "width": "full"}),
    ("articles", "image_url", {"group": "grp_content", "sort": 3, "width": "full"}),
    (
        "articles",
        "media_status",
        {
            "group": "grp_content",
            "sort": 4,
            "width": "half",
            "interface": "select-dropdown",
            "options": {
                "choices": [
                    {"text": "Czeka na zdjęcie (pending_media)", "value": "pending_media"},
                    {"text": "Zdjęcie gotowe (ready)", "value": "ready"},
                    {"text": "Grafika AI (ai)", "value": "ai"},
                    {"text": "Domyślna grafika (default)", "value": "default"},
                ],
                "allowOther": False,
                "allowNone": True,
            },
            "note": (
                "Status okładki artykułu (pending_media blokuje hurtową publikację w „Opublikuj zaznaczone”; "
                "puste dla wpisów historycznych)."
            ),
        },
    ),
    (
        "articles",
        "image_attribution",
        {
            "group": "grp_content",
            "sort": 5,
            "width": "half",
            "interface": "input",
            "note": (
                "Podpis/źródło zdjęcia prasowego wyświetlany pod okładką na stronie artykułu "
                "(pozostaw puste dla grafik AI i domyślnych)."
            ),
        },
    ),
    (
        "articles",
        "image_source_url",
        {
            "group": "grp_content",
            "sort": 6,
            "width": "full",
            "interface": "input",
            "note": (
                "Wewnętrzny URL strony pressroomu/press kitu do audytu — "
                "niewyświetlany na stronie publicznej."
            ),
        },
    ),
    ("articles", "text_content", {"group": "grp_content", "sort": 7, "width": "full"}),
    # grp_ai
    ("articles", "tldr", {"group": "grp_ai", "sort": 1, "width": "full"}),
    ("articles", "tech_summary", {"group": "grp_ai", "sort": 2, "width": "full"}),
    ("articles", "external_refs", {"group": "grp_ai", "sort": 3, "width": "full"}),
    # grp_diagnostics
    (
        "articles",
        "rejection_reason",
        {
            "group": "grp_diagnostics",
            "sort": 1,
            "width": "full",
            "conditions": CONDITION_HIDE_WHEN_PUBLISHED,
        },
    ),
    ("articles", "created_at", {"group": "grp_diagnostics", "sort": 2, "width": "half", "readonly": True}),
    (
        "articles",
        "inline_media_meta",
        {
            "group": "grp_diagnostics",
            "sort": 3,
            "width": "full",
            "readonly": True,
            "interface": "input-code",
            "options": {"language": "json"},
            "note": (
                "Wewnętrzny audit trail zdjęć prasowych śródtekstowych (inline) — "
                "ukryty przed rolą Public API."
            ),
            "translations": [
                {"language": "pl-PL", "translation": "Metadane zdjęć inline (audit)"},
                {"language": "en-US", "translation": "Inline media metadata (audit)"},
            ],
        },
    ),
    # sources (bez grup)
    ("sources", "link_selector", {"conditions": CONDITION_HIDE_WHEN_NOT_SCRAPER}),
    ("sources", "last_checked_at", {"readonly": True}),
    ("sources", "last_error", {"readonly": True}),
    ("sources", "created_at", {"readonly": True}),
]

PRESETS_SPEC = [
    {
        "collection": "articles",
        "user": None,
        "role": None,
        "bookmark": "Szkice do sprawdzenia",
        "layout": "tabular",
        "icon": "fact_check",
        "color": "#d97706",
        "filter": {
            "_or": [
                {"status": {"_eq": "draft"}},
                {"needs_human_check": {"_eq": True}},
            ]
        },
        "layout_query": {
            "tabular": {
                "fields": [
                    "status",
                    "title",
                    "category_id",
                    "needs_human_check",
                    "published_at",
                    "created_at",
                ],
                "sort": ["-created_at"],
                "page": 1,
            }
        },
    },
    {
        "collection": "articles",
        "user": None,
        "role": None,
        "bookmark": "Zaplanowane do publikacji",
        "layout": "tabular",
        "icon": "schedule",
        "color": "#2563eb",
        "filter": {
            "status": {"_eq": "scheduled"}
        },
        "layout_query": {
            "tabular": {
                "fields": [
                    "status",
                    "title",
                    "category_id",
                    "published_at",
                    "media_status",
                    "needs_human_check",
                    "created_at",
                ],
                "sort": ["published_at"],
                "page": 1,
            }
        },
    },
    {
        "collection": "articles",
        "user": None,
        "role": None,
        "bookmark": "Czekające na zdjęcia",
        "layout": "tabular",
        "icon": "add_a_photo",
        "color": "#ea580c",
        "filter": {
            "_and": [
                {"status": {"_eq": "draft"}},
                {"media_status": {"_eq": "pending_media"}},
            ]
        },
        "layout_query": {
            "tabular": {
                "fields": [
                    "status",
                    "media_status",
                    "title",
                    "category_id",
                    "needs_human_check",
                    "created_at",
                ],
                "sort": ["-created_at"],
                "page": 1,
            }
        },
    },
    {
        "collection": "articles",
        "user": None,
        "role": None,
        "bookmark": "Media gotowe do publikacji",
        "layout": "tabular",
        "icon": "photo_library",
        "color": "#16a34a",
        "filter": {
            "_and": [
                {"status": {"_eq": "draft"}},
                {"media_status": {"_in": ["ready", "ai"]}},
            ]
        },
        "layout_query": {
            "tabular": {
                "fields": [
                    "status",
                    "media_status",
                    "title",
                    "category_id",
                    "image_attribution",
                    "needs_human_check",
                    "created_at",
                ],
                "sort": ["-created_at"],
                "page": 1,
            }
        },
    },
    {
        "collection": "articles",
        "user": None,
        "role": None,
        "bookmark": "Tablica (Kanban)",
        "layout": "kanban",
        "icon": "view_kanban",
        "color": "#2563eb",
        "layout_query": {
            "kanban": {
                "groupField": "status",
                "sort": ["-created_at"],
            }
        },
        "layout_options": {
            "kanban": {
                "titleField": "title",
                "textField": "slug",
                "dateField": "published_at",
                "enableCreate": False,
            }
        },
    },
]

AUTO_PUBLISHED_AT_PREPARE_CODE = """module.exports = async function (data) {
  const event = String(data.$trigger?.event || '');
  if (event.endsWith('items.update')) {
    return { is_update: true };
  }

  const payload = { ...(data.$trigger?.payload || {}) };
  const nowMs = Date.now();
  const hasNonEmptyString = (val) => typeof val === 'string' && val.trim().length > 0;
  const hasCategory = (val) => {
    if (val === null || val === undefined) return false;
    if (typeof val === 'string') return val.trim().length > 0;
    if (typeof val === 'object') return hasNonEmptyString(val.id);
    return true;
  };
  const hasDate = (val) => {
    if (val === null || val === undefined) return false;
    if (typeof val === 'string') return val.trim().length > 0;
    return true;
  };
  const parseDateMs = (val) => {
    if (val === null || val === undefined) return NaN;
    if (val instanceof Date) return val.getTime();
    if (typeof val === 'number') return Number.isFinite(val) ? val : NaN;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (!trimmed) return NaN;
      return Date.parse(trimmed);
    }
    return NaN;
  };

  if (payload.status === 'published') {
    if (!hasNonEmptyString(payload.slug)) {
      throw new Error('Publikacja artykułu wymaga niepustego pola slug.');
    }
    if (!hasCategory(payload.category_id)) {
      throw new Error('Publikacja artykułu wymaga wybrania kategorii (category_id).');
    }
    if (!hasDate(payload.published_at)) {
      payload.published_at = new Date(nowMs).toISOString();
    } else {
      const ms = parseDateMs(payload.published_at);
      if (!Number.isNaN(ms) && ms > nowMs) {
        throw new Error('Dla przyszłej daty publikacji użyj statusu Zaplanowany albo wyczyść datę.');
      }
    }
  } else if (payload.status === 'scheduled') {
    if (!hasDate(payload.published_at)) {
      throw new Error('Status Zaplanowany wymaga ustawienia przyszłej daty publikacji (published_at).');
    }
    const ms = parseDateMs(payload.published_at);
    if (Number.isNaN(ms)) {
      throw new Error('Status Zaplanowany wymaga poprawnego formatu daty publikacji (published_at).');
    }
    if (ms <= nowMs) {
      throw new Error('Status Zaplanowany wymaga przyszłej daty publikacji (published_at).');
    }
    if (!hasNonEmptyString(payload.slug)) {
      throw new Error('Zaplanowanie artykułu wymaga niepustego pola slug.');
    }
    if (!hasCategory(payload.category_id)) {
      throw new Error('Zaplanowanie artykułu wymaga wybrania kategorii (category_id).');
    }
    if (payload.needs_human_check === true) {
      throw new Error('Nie można zaplanować artykułu wymagającego sprawdzenia (needs_human_check=true).');
    }
    if (payload.media_status === 'pending_media') {
      throw new Error('Nie można zaplanować artykułu czekającego na zdjęcia (media_status=pending_media).');
    }
  }

  return { is_update: false, payload };
};"""

AUTO_PUBLISHED_AT_UPDATE_CODE = """module.exports = async function (data) {
  const payload = { ...(data.$trigger?.payload || {}) };
  const nowMs = Date.now();
  const hasDefined = (obj, key) =>
    Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;
  const hasNonEmptyString = (val) => typeof val === 'string' && val.trim().length > 0;
  const hasCategory = (val) => {
    if (val === null || val === undefined) return false;
    if (typeof val === 'string') return val.trim().length > 0;
    if (typeof val === 'object') return hasNonEmptyString(val.id);
    return true;
  };
  const hasDate = (val) => {
    if (val === null || val === undefined) return false;
    if (typeof val === 'string') return val.trim().length > 0;
    return true;
  };
  const parseDateMs = (val) => {
    if (val === null || val === undefined) return NaN;
    if (val instanceof Date) return val.getTime();
    if (typeof val === 'number') return Number.isFinite(val) ? val : NaN;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (!trimmed) return NaN;
      return Date.parse(trimmed);
    }
    return NaN;
  };
  const assertFuturePublishedAt = (val) => {
    if (!hasDate(val)) {
      throw new Error('Status Zaplanowany wymaga ustawienia przyszłej daty publikacji (published_at).');
    }
    const ms = parseDateMs(val);
    if (Number.isNaN(ms)) {
      throw new Error('Status Zaplanowany wymaga poprawnego formatu daty publikacji (published_at).');
    }
    if (ms <= nowMs) {
      throw new Error('Status Zaplanowany wymaga przyszłej daty publikacji (published_at).');
    }
  };
  const assertScheduledCompleteness = (slug, categoryId, needsHumanCheck, mediaStatus) => {
    if (!hasNonEmptyString(slug)) {
      throw new Error('Zaplanowanie artykułu wymaga niepustego pola slug.');
    }
    if (!hasCategory(categoryId)) {
      throw new Error('Zaplanowanie artykułu wymaga wybrania kategorii (category_id).');
    }
    if (needsHumanCheck === true) {
      throw new Error('Nie można zaplanować artykułu wymagającego sprawdzenia (needs_human_check=true).');
    }
    if (mediaStatus === 'pending_media') {
      throw new Error('Nie można zaplanować artykułu czekającego na zdjęcia (media_status=pending_media).');
    }
  };
  const assertNotFutureForPublished = (val) => {
    if (!hasDate(val)) return;
    const ms = parseDateMs(val);
    if (!Number.isNaN(ms) && ms > nowMs) {
      throw new Error('Dla przyszłej daty publikacji użyj statusu Zaplanowany albo wyczyść datę.');
    }
  };

  const rows = Array.isArray(data.existing_article)
    ? data.existing_article
    : data.existing_article
      ? [data.existing_article]
      : [];

  const isPublishing = payload.status === 'published';
  const isScheduling = payload.status === 'scheduled';
  const touchesPublishedAt = hasDefined(payload, 'published_at');
  const touchesSlugOrCategory = hasDefined(payload, 'slug') || hasDefined(payload, 'category_id');
  const touchesScheduledCompleteness =
    touchesSlugOrCategory ||
    hasDefined(payload, 'needs_human_check') ||
    hasDefined(payload, 'media_status');

  if (rows.length === 0) {
    if (isPublishing) {
      if (!hasNonEmptyString(payload.slug)) {
        throw new Error('Publikacja artykułu wymaga niepustego pola slug.');
      }
      if (!hasCategory(payload.category_id)) {
        throw new Error('Publikacja artykułu wymaga wybrania kategorii (category_id).');
      }
      assertNotFutureForPublished(payload.published_at);
    } else if (isScheduling) {
      assertFuturePublishedAt(payload.published_at);
      assertScheduledCompleteness(
        payload.slug,
        payload.category_id,
        payload.needs_human_check,
        payload.media_status
      );
    }
    return payload;
  }

  for (const row of rows) {
    const effectiveStatus = hasDefined(payload, 'status') ? payload.status : row?.status;
    const effectiveSlug = hasDefined(payload, 'slug') ? payload.slug : row?.slug;
    const effectiveCategory = hasDefined(payload, 'category_id')
      ? payload.category_id
      : row?.category_id;
    const effectivePublishedAt = hasDefined(payload, 'published_at')
      ? payload.published_at
      : row?.published_at;
    const effectiveNeedsHumanCheck = hasDefined(payload, 'needs_human_check')
      ? payload.needs_human_check
      : row?.needs_human_check;
    const effectiveMediaStatus = hasDefined(payload, 'media_status')
      ? payload.media_status
      : row?.media_status;

    if (effectiveStatus === 'published') {
      if (isPublishing || touchesSlugOrCategory) {
        if (!hasNonEmptyString(effectiveSlug)) {
          throw new Error('Publikacja artykułu wymaga niepustego pola slug.');
        }
        if (!hasCategory(effectiveCategory)) {
          throw new Error('Publikacja artykułu wymaga wybrania kategorii (category_id).');
        }
      }
      if (isPublishing || touchesPublishedAt) {
        assertNotFutureForPublished(effectivePublishedAt);
      }
      continue;
    }

    if (effectiveStatus === 'scheduled') {
      if (isScheduling || touchesPublishedAt) {
        assertFuturePublishedAt(effectivePublishedAt);
      }
      if (isScheduling || touchesScheduledCompleteness) {
        assertScheduledCompleteness(
          effectiveSlug,
          effectiveCategory,
          effectiveNeedsHumanCheck,
          effectiveMediaStatus
        );
      }
    }
  }

  const effectiveSingleDate =
    rows.length === 1
      ? hasDefined(payload, 'published_at')
        ? payload.published_at
        : rows[0]?.published_at
      : null;

  if (isPublishing && rows.length === 1 && !hasDate(effectiveSingleDate)) {
    payload.published_at = new Date(nowMs).toISOString();
  }

  return payload;
};"""

FLOWS_SPEC = [
    {
        "name": "Kombain: auto published_at",
        "trigger": "event",
        "status": "active",
        "icon": "event_available",
        "options": {
            "type": "filter",
            "scope": ["items.create", "items.update"],
            "collections": ["articles"],
            "return": "$last",
        },
        "root_key": "prepare_event",
        "operations": [
            {
                "key": "prepare_event",
                "name": "Przygotuj zdarzenie (create / update)",
                "type": "exec",
                "position_x": 19,
                "position_y": 1,
                "options": {"code": AUTO_PUBLISHED_AT_PREPARE_CODE},
                "resolve_key": "check_is_update",
                "reject_key": None,
            },
            {
                "key": "check_is_update",
                "name": "Sprawdź czy to aktualizacja",
                "type": "condition",
                "position_x": 37,
                "position_y": 1,
                "options": {
                    "filter": {
                        "prepare_event": {
                            "is_update": {"_eq": True},
                        }
                    }
                },
                "resolve_key": "existing_article",
                "reject_key": "return_create_payload",
            },
            {
                "key": "existing_article",
                "name": "Odczytaj istniejący artykuł",
                "type": "item-read",
                "position_x": 55,
                "position_y": 1,
                "options": {
                    "collection": "articles",
                    "permissions": "$full",
                    "query": {
                        "filter": {
                            "id": {"_in": "{{$trigger.keys}}"}
                        },
                        "fields": [
                            "id",
                            "status",
                            "published_at",
                            "slug",
                            "category_id",
                            "needs_human_check",
                            "media_status",
                        ],
                    },
                },
                "resolve_key": "set_published_at",
                "reject_key": None,
            },
            {
                "key": "set_published_at",
                "name": "Waliduj i ustaw published_at (update)",
                "type": "exec",
                "position_x": 73,
                "position_y": 1,
                "options": {"code": AUTO_PUBLISHED_AT_UPDATE_CODE},
                "resolve_key": None,
                "reject_key": None,
            },
            {
                "key": "return_create_payload",
                "name": "Zwróć payload dla create",
                "type": "transform",
                "position_x": 55,
                "position_y": 19,
                "options": {
                    "json": "{{prepare_event.payload}}",
                },
                "resolve_key": None,
                "reject_key": None,
            },
        ],
    },
    {
        "name": "Opublikuj zaznaczone",
        "trigger": "manual",
        "status": "active",
        "icon": "publish",
        "options": {
            "collections": ["articles"],
            "location": "collection",
            "requireConfirmation": True,
            "confirmationDescription": (
                "Opublikować zaznaczone szkice? Opublikowane zostaną wyłącznie wpisy "
                "ze statusem draft, bez flagi needs_human_check, ze statusem mediów innym "
                "niż pending_media, z ustawioną kategorią i niepustym slugiem. Wpisy "
                "odrzucone (rejected), czekające na zdjęcia (pending_media), już opublikowane "
                "oraz istniejące daty published_at nie zostaną zmienione."
            ),
        },
        "root_key": "build_now",
        "operations": [
            {
                "key": "build_now",
                "name": "Wygeneruj znacznik czasu",
                "type": "exec",
                "position_x": 19,
                "position_y": 1,
                "options": {
                    "code": "module.exports = async function () { return { now: new Date().toISOString() }; };"
                },
                "resolve_key": "publish_without_date",
                "reject_key": None,
            },
            {
                "key": "publish_without_date",
                "name": "Opublikuj szkice z istniejącą datą",
                "type": "item-update",
                "position_x": 37,
                "position_y": 1,
                "options": {
                    "collection": "articles",
                    "permissions": "$full",
                    "query": {
                        "filter": {
                            "_and": [
                                {"id": {"_in": "{{$trigger.body.keys}}"}},
                                {"status": {"_eq": "draft"}},
                                {"needs_human_check": {"_eq": False}},
                                {
                                    "_or": [
                                        {"media_status": {"_null": True}},
                                        {"media_status": {"_neq": "pending_media"}},
                                    ]
                                },
                                {"category_id": {"_nnull": True}},
                                {"slug": {"_nnull": True}},
                                {"slug": {"_nempty": True}},
                                {"published_at": {"_nnull": True}},
                            ]
                        }
                    },
                    "payload": {
                        "status": "published",
                    },
                },
                "resolve_key": "publish_with_date",
                "reject_key": None,
            },
            {
                "key": "publish_with_date",
                "name": "Opublikuj szkice bez daty (ustaw published_at)",
                "type": "item-update",
                "position_x": 55,
                "position_y": 1,
                "options": {
                    "collection": "articles",
                    "permissions": "$full",
                    "query": {
                        "filter": {
                            "_and": [
                                {"id": {"_in": "{{$trigger.body.keys}}"}},
                                {"status": {"_eq": "draft"}},
                                {"needs_human_check": {"_eq": False}},
                                {
                                    "_or": [
                                        {"media_status": {"_null": True}},
                                        {"media_status": {"_neq": "pending_media"}},
                                    ]
                                },
                                {"category_id": {"_nnull": True}},
                                {"slug": {"_nnull": True}},
                                {"slug": {"_nempty": True}},
                                {"published_at": {"_null": True}},
                            ]
                        }
                    },
                    "payload": {
                        "status": "published",
                        "published_at": "{{build_now.now}}",
                    },
                },
                "resolve_key": None,
                "reject_key": None,
            },
        ],
    },
]


def fail(msg: str) -> None:
    print(f"FAIL: {msg}", file=sys.stderr)
    raise SystemExit(1)


def validate_specs() -> None:
    for alias, meta in GROUP_ALIASES:
        if meta.get("interface") != "group-detail":
            fail(f"alias {alias} musi mieć interface=group-detail")
        if meta.get("special") != ["alias", "no-data", "group"]:
            fail(f"alias {alias} ma niepoprawne special")
        if meta.get("interface") == "input-rich-text-html":
            fail(f"alias {alias} zawiera zakazany input-rich-text-html")
        for forbidden in ("schema", "type"):
            if forbidden in meta:
                fail(f"alias {alias} zawiera niedozwolony klucz meta.{forbidden}")

    for col, fld, meta in COLUMN_FIELD_UPDATES:
        for forbidden in ("schema", "type"):
            if forbidden in meta:
                fail(f"{col}.{fld} zawiera niedozwolony klucz meta.{forbidden}")
        if meta.get("interface") == "input-rich-text-html":
            fail(f"{col}.{fld} zawiera zakazany interface input-rich-text-html")
        if (col, fld) in FIELDS_SH_MANAGED:
            bad = set(meta.keys()) - ALLOWED_KEYS_ON_MANAGED
            if bad or (set(meta.keys()) & FORBIDDEN_KEYS_ON_MANAGED):
                fail(f"{col}.{fld} (z fields.sh) zawiera niedozwolone klucze: {sorted(bad)}")

    for preset in PRESETS_SPEC:
        if preset.get("user") is not None or preset.get("role") is not None:
            fail("preset musi być globalny (user: null, role: null)")
        if not preset.get("bookmark"):
            fail("nie wolno nadpisywać domyślnego presetu (bookmark: null)")

    for flow in FLOWS_SPEC:
        keys = [op["key"] for op in flow["operations"]]
        if len(keys) != len(set(keys)):
            fail(f"flow {flow['name']!r}: zduplikowane klucze operacji")
        if flow["root_key"] not in keys:
            fail(f"flow {flow['name']!r}: brak root_key w operacjach")
        targeted_keys: set[str] = {flow["root_key"]}
        ops_by_key = {op["key"]: op for op in flow["operations"]}
        for op in flow["operations"]:
            if op["type"] == "item-read" and "ids" in op.get("options", {}):
                fail(f"flow {flow['name']!r}.{op['key']}: niedozwolony klucz ids w item-read")
            if op["type"] == "item-update" and "keys" in op.get("options", {}):
                fail(f"flow {flow['name']!r}.{op['key']}: niedozwolony klucz keys w item-update")
            for edge_name in ("resolve_key", "reject_key"):
                target = op[edge_name]
                if target is None:
                    continue
                if target not in ops_by_key:
                    fail(f"flow {flow['name']!r}.{op['key']}: nieznany {edge_name}")
                if target in targeted_keys:
                    fail(
                        f"flow {flow['name']!r}.{op['key']}: {edge_name}={target!r} narusza topologię drzewa "
                        "(wspólny węzeł docelowy — konflikt UNIQUE w directus_operations)"
                    )
                targeted_keys.add(target)
        visited: set[str] = set()
        stack = [flow["root_key"]]
        while stack:
            cur_k = stack.pop()
            if cur_k in visited:
                fail(f"flow {flow['name']!r}: cykl w grafie operacji przy {cur_k!r}")
            visited.add(cur_k)
            cur_op = ops_by_key[cur_k]
            if cur_op["resolve_key"]:
                stack.append(cur_op["resolve_key"])
            if cur_op["reject_key"]:
                stack.append(cur_op["reject_key"])
        if visited != set(keys):
            fail(f"flow {flow['name']!r}: nieosiągalne operacje: {sorted(set(keys) - visited)}")
        # Strażnik Directus 10.13.4: condition.reject zapisuje w keyedData obiekty Joi.ValidationError,
        # przez co późniejsza operacja exec (isolated-vm ExternalCopy) rzuca błędem klonowania.
        for op in flow["operations"]:
            if op["type"] != "condition" or op["reject_key"] is None:
                continue
            reject_stack = [op["reject_key"]]
            reject_seen: set[str] = set()
            while reject_stack:
                rk = reject_stack.pop()
                if rk in reject_seen:
                    continue
                reject_seen.add(rk)
                rop = ops_by_key[rk]
                if rop["type"] == "exec":
                    fail(
                        f"flow {flow['name']!r}: operacja exec {rk!r} jest osiągalna po gałęzi "
                        f"reject z condition {op['key']!r} (błąd isolated-vm w Directus 10.13.4)"
                    )
                if rop["resolve_key"]:
                    reject_stack.append(rop["resolve_key"])
                if rop["reject_key"]:
                    reject_stack.append(rop["reject_key"])


def api(method: str, path: str, payload=None) -> tuple[int, object]:
    if DRY_RUN and method != "GET":
        fail(f"wewnętrzny błąd: próba {method} {path} w trybie --dry-run")

    resp_path = os.path.join(TMPDIR, "api_resp.json")
    cmd = [
        "curl",
        "-sS",
        "-o",
        resp_path,
        "-w",
        "%{http_code}",
        "-X",
        method,
        "-H",
        f"@{AUTH_HDR}",
    ]
    input_bytes = None
    if payload is not None:
        cmd.extend(["-H", "Content-Type: application/json", "--data-binary", "@-"])
        input_bytes = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    cmd.append(f"{BASE_URL}{path}")

    proc = subprocess.run(cmd, input=input_bytes, capture_output=True, check=False)
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        fail(f"błąd curl dla {method} {path}: {err}")

    try:
        code = int(proc.stdout.decode("ascii").strip())
    except ValueError:
        fail(f"niepoprawny kod HTTP dla {method} {path}")

    raw = b""
    if os.path.exists(resp_path):
        with open(resp_path, "rb") as fh:
            raw = fh.read()
    if not raw.strip():
        return code, None
    try:
        return code, json.loads(raw.decode("utf-8"))
    except Exception:
        return code, raw.decode("utf-8", errors="replace")[:300]


def require_ok(method: str, path: str, code: int, body: object, expected=(200,)) -> object:
    if code not in expected:
        snippet = body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)[:300]
        fail(f"{method} {path} zwrócił HTTP {code}: {snippet}")
    return body


def subset_matches(current: object, target: dict) -> bool:
    if not isinstance(current, dict):
        return False
    return all(current.get(k) == v for k, v in target.items())


def encode_query(params: dict) -> str:
    return urllib.parse.urlencode(params, quote_via=urllib.parse.quote)


def list_collection_fields(collection: str) -> dict[str, dict]:
    code, body = api("GET", f"/fields/{collection}")
    require_ok("GET", f"/fields/{collection}", code, body)
    rows = body.get("data") if isinstance(body, dict) else None
    if not isinstance(rows, list):
        fail(f"GET /fields/{collection}: oczekiwano listy data")
    by_name: dict[str, dict] = {}
    for item in rows:
        if not isinstance(item, dict):
            continue
        fld = item.get("field")
        if not isinstance(fld, str) or not fld:
            continue
        if fld in by_name:
            fail(f"GET /fields/{collection}: zduplikowane pole {fld!r}")
        by_name[fld] = item
    return by_name


def apply_group_aliases() -> None:
    print("== moduł 1a: aliasy grup articles")
    # Directus 10.13 zwraca HTTP 403 (ForbiddenException) na GET /fields/:col/:field dla
    # nieistniejącego pola nawet dla admina, więc listujemy /fields/articles jednorazowo.
    existing_fields = list_collection_fields("articles")
    for alias, meta in GROUP_ALIASES:
        data = existing_fields.get(alias)
        if data is None:
            if DRY_RUN:
                print(f"dry-run create articles.{alias} (group-detail)")
            else:
                p_code, p_body = api(
                    "POST",
                    "/fields/articles",
                    {"field": alias, "type": "alias", "meta": meta},
                )
                require_ok("POST", "/fields/articles", p_code, p_body, expected=(200, 201))
                print(f"ok   create articles.{alias} (group-detail)")
        else:
            if data.get("schema") is not None:
                fail(
                    f"kolizja aliasu articles.{alias}: pole istnieje w bazie (schema != null) — "
                    "przerywam bez PATCH"
                )
            if DRY_RUN:
                action = "skip" if subset_matches(data.get("meta"), meta) else "update"
                print(f"dry-run {action} articles.{alias} (alias, schema=null)")
            else:
                p_code, p_body = api("PATCH", f"/fields/articles/{alias}", {"meta": meta})
                require_ok("PATCH", f"/fields/articles/{alias}", p_code, p_body)
                print(f"ok   update articles.{alias} (meta)")


def apply_column_fields() -> None:
    print("== moduł 1b: układ i meta pól articles + sources")
    for col, fld, meta in COLUMN_FIELD_UPDATES:
        code, body = api("GET", f"/fields/{col}/{fld}")
        if code in (403, 404) and (col, fld) in MEDIA_WORKFLOW_FIELDS:
            fail(
                f"brak kolumny {col}.{fld} w Directusie (HTTP {code}) — uruchom najpierw "
                "deploy/sql/migrate-media-workflow.sql i odśwież cache schematu Directusa"
            )
        if code in (403, 404) and (col, fld) in MEDIA_V2_FIELDS:
            fail(
                f"brak kolumny {col}.{fld} w Directusie (HTTP {code}) — uruchom najpierw "
                "deploy/sql/migrate-media-v2.sql i odśwież cache schematu Directusa"
            )
        require_ok("GET", f"/fields/{col}/{fld}", code, body)
        data = body.get("data") if isinstance(body, dict) else None
        if not isinstance(data, dict):
            fail(f"GET /fields/{col}/{fld}: niepoprawna odpowiedź JSON")
        if not isinstance(data.get("schema"), dict) or not data["schema"]:
            fail(f"pole {col}.{fld} nie ma schema w bazie (ryzyko fantomu schema:null)")

        if DRY_RUN:
            action = "skip" if subset_matches(data.get("meta"), meta) else "update"
            print(f"dry-run {action} {col}.{fld} (keys={sorted(meta.keys())}, schema OK)")
        else:
            p_code, p_body = api("PATCH", f"/fields/{col}/{fld}", {"meta": meta})
            require_ok("PATCH", f"/fields/{col}/{fld}", p_code, p_body)
            print(f"ok   update {col}.{fld} (keys={sorted(meta.keys())})")


def find_global_presets(collection: str, bookmark: str) -> list[dict]:
    qs = encode_query(
        {
            "filter[collection][_eq]": collection,
            "filter[user][_null]": "true",
            "filter[role][_null]": "true",
            "filter[bookmark][_eq]": bookmark,
            "limit": "-1",
        }
    )
    code, body = api("GET", f"/presets?{qs}")
    require_ok("GET", f"/presets?{qs}", code, body)
    rows = body.get("data") if isinstance(body, dict) else None
    if not isinstance(rows, list):
        fail(f"GET /presets dla {bookmark!r}: oczekiwano listy data")
    return [
        p
        for p in rows
        if isinstance(p, dict)
        and p.get("collection") == collection
        and p.get("user") is None
        and p.get("role") is None
        and p.get("bookmark") == bookmark
    ]


def apply_presets() -> None:
    print("== moduł 2: globalne bookmarki (/presets)")
    for preset in PRESETS_SPEC:
        col = preset["collection"]
        bm = preset["bookmark"]
        matches = find_global_presets(col, bm)
        if len(matches) > 1:
            fail(f"znaleziono {len(matches)} duplikatów globalnego presetu {bm!r} w {col}")
        if len(matches) == 0:
            if DRY_RUN:
                print(f"dry-run create preset {col} / {bm!r}")
            else:
                p_code, p_body = api("POST", "/presets", preset)
                require_ok("POST", "/presets", p_code, p_body, expected=(200, 201))
                print(f"ok   create preset {col} / {bm!r}")
        else:
            existing = matches[0]
            pid = existing.get("id")
            if pid is None:
                fail(f"preset {bm!r} nie ma pola id")
            if DRY_RUN:
                action = "skip" if subset_matches(existing, preset) else "update"
                print(f"dry-run {action} preset {col} / {bm!r} (id={pid})")
            else:
                p_code, p_body = api("PATCH", f"/presets/{pid}", preset)
                require_ok("PATCH", f"/presets/{pid}", p_code, p_body)
                print(f"ok   update preset {col} / {bm!r} (id={pid})")


def find_flows(name: str, trigger: str) -> list[dict]:
    qs = encode_query(
        {
            "filter[name][_eq]": name,
            "filter[trigger][_eq]": trigger,
            "limit": "-1",
        }
    )
    code, body = api("GET", f"/flows?{qs}")
    require_ok("GET", f"/flows?{qs}", code, body)
    rows = body.get("data") if isinstance(body, dict) else None
    if not isinstance(rows, list):
        fail(f"GET /flows dla {name!r}: oczekiwano listy data")
    return [
        f
        for f in rows
        if isinstance(f, dict) and f.get("name") == name and f.get("trigger") == trigger
    ]


def find_flow_operations(flow_id: str) -> dict[str, dict]:
    qs = encode_query({"filter[flow][_eq]": flow_id, "limit": "-1"})
    code, body = api("GET", f"/operations?{qs}")
    require_ok("GET", f"/operations?{qs}", code, body)
    rows = body.get("data") if isinstance(body, dict) else None
    if not isinstance(rows, list):
        fail(f"GET /operations dla flow={flow_id}: oczekiwano listy data")
    by_key: dict[str, dict] = {}
    for op in rows:
        if not isinstance(op, dict) or op.get("flow") != flow_id:
            continue
        key = op.get("key")
        if not isinstance(key, str) or not key:
            fail(f"operacja id={op.get('id')} w flow={flow_id} nie ma poprawnego key")
        if key in by_key:
            fail(f"zduplikowany klucz operacji {key!r} w flow={flow_id}")
        by_key[key] = op
    return by_key


def apply_flows() -> None:
    print("== moduł 3: flows i operations (/flows + /operations)")
    for flow in FLOWS_SPEC:
        name = flow["name"]
        trigger = flow["trigger"]
        flow_meta = {
            "name": name,
            "trigger": trigger,
            "status": flow["status"],
            "icon": flow["icon"],
            "options": flow["options"],
        }
        target_ops = flow["operations"]
        target_keys = {op["key"] for op in target_ops}
        root_key = flow["root_key"]

        matches = find_flows(name, trigger)
        if len(matches) > 1:
            fail(f"znaleziono {len(matches)} duplikatów flow {name!r} (trigger={trigger})")

        if len(matches) == 0:
            if DRY_RUN:
                print(f"dry-run create flow {name!r} (trigger={trigger})")
                for op in target_ops:
                    print(f"dry-run create op {name!r}.{op['key']} (type={op['type']})")
                print(f"dry-run link flow {name!r} root={root_key}")
                continue
            create_payload = dict(flow_meta, operation=None)
            c_code, c_body = api("POST", "/flows", create_payload)
            require_ok("POST", "/flows", c_code, c_body, expected=(200, 201))
            created = c_body.get("data") if isinstance(c_body, dict) else None
            if not isinstance(created, dict) or not created.get("id"):
                fail(f"POST /flows dla {name!r}: brak data.id")
            flow_id = created["id"]
            existing_flow = created
            print(f"ok   create flow {name!r} (id={flow_id})")
        else:
            existing_flow = matches[0]
            flow_id = existing_flow.get("id")
            if not flow_id:
                fail(f"flow {name!r} nie ma pola id")
            if DRY_RUN:
                action = "skip" if subset_matches(existing_flow, flow_meta) else "update"
                print(f"dry-run {action} flow {name!r} (id={flow_id})")
            else:
                p_code, p_body = api("PATCH", f"/flows/{flow_id}", flow_meta)
                require_ok("PATCH", f"/flows/{flow_id}", p_code, p_body)
                print(f"ok   update flow {name!r} (id={flow_id})")

        existing_ops = find_flow_operations(flow_id)
        if DRY_RUN:
            id_to_key = {op.get("id"): k for k, op in existing_ops.items()}
            for op in target_ops:
                key = op["key"]
                ex = existing_ops.get(key)
                if ex is None:
                    print(f"dry-run create op {name!r}.{key} (type={op['type']})")
                else:
                    op_fields = {
                        "flow": flow_id,
                        "name": op["name"],
                        "key": key,
                        "type": op["type"],
                        "position_x": op["position_x"],
                        "position_y": op["position_y"],
                        "options": op["options"],
                    }
                    same_fields = subset_matches(ex, op_fields)
                    cur_resolve_key = id_to_key.get(ex.get("resolve")) if ex.get("resolve") else None
                    cur_reject_key = id_to_key.get(ex.get("reject")) if ex.get("reject") else None
                    same_links = (
                        cur_resolve_key == op["resolve_key"]
                        and cur_reject_key == op["reject_key"]
                    )
                    action = "skip" if (same_fields and same_links) else "update"
                    print(f"dry-run {action} op {name!r}.{key} (id={ex.get('id')})")
            cur_root_key = id_to_key.get(existing_flow.get("operation")) if existing_flow.get("operation") else None
            root_action = "skip" if cur_root_key == root_key else "update"
            print(f"dry-run {root_action} flow {name!r} root={root_key}")
            for key, ex in sorted(existing_ops.items()):
                if key not in target_keys:
                    print(f"dry-run delete orphan op {name!r}.{key} (id={ex.get('id')})")
            continue

        # Faza 1a: wyzeruj resolve/reject na osieroconych operacjach (UNIQUE + self-FK w directus_operations)
        for key, ex in sorted(existing_ops.items()):
            if key in target_keys:
                continue
            if ex.get("resolve") is not None or ex.get("reject") is not None:
                oid = ex.get("id")
                if not oid:
                    fail(f"osierocona operacja {name!r}.{key} nie ma pola id")
                o_code, o_body = api(
                    "PATCH",
                    f"/operations/{oid}",
                    {"resolve": None, "reject": None},
                )
                require_ok("PATCH", f"/operations/{oid}", o_code, o_body)
                print(f"ok   unlink orphan op {name!r}.{key} (id={oid})")

        # Faza 1b: upsert operacji z resolve=null, reject=null (bezpieczeństwo FK)
        key_to_id: dict[str, str] = {}
        for op in target_ops:
            key = op["key"]
            payload = {
                "flow": flow_id,
                "name": op["name"],
                "key": key,
                "type": op["type"],
                "position_x": op["position_x"],
                "position_y": op["position_y"],
                "options": op["options"],
                "resolve": None,
                "reject": None,
            }
            ex = existing_ops.get(key)
            if ex is None:
                o_code, o_body = api("POST", "/operations", payload)
                require_ok("POST", "/operations", o_code, o_body, expected=(200, 201))
                odata = o_body.get("data") if isinstance(o_body, dict) else None
                if not isinstance(odata, dict) or not odata.get("id"):
                    fail(f"POST /operations dla {name!r}.{key}: brak data.id")
                key_to_id[key] = odata["id"]
                print(f"ok   create op {name!r}.{key} (id={key_to_id[key]})")
            else:
                oid = ex.get("id")
                if not oid:
                    fail(f"operacja {name!r}.{key} nie ma pola id")
                o_code, o_body = api("PATCH", f"/operations/{oid}", payload)
                require_ok("PATCH", f"/operations/{oid}", o_code, o_body)
                key_to_id[key] = oid
                print(f"ok   update op {name!r}.{key} (id={oid})")

        # Faza 2: root operation na flow (przed linkowaniem resolve/reject, aby odpiąć stary root)
        root_id = key_to_id[root_key]
        f_code, f_body = api("PATCH", f"/flows/{flow_id}", {"operation": root_id})
        require_ok("PATCH", f"/flows/{flow_id}", f_code, f_body)
        print(f"ok   root operation for {name!r} -> {root_key} ({root_id})")

        # Faza 3: powiązania resolve/reject
        for op in target_ops:
            key = op["key"]
            oid = key_to_id[key]
            resolve_id = key_to_id[op["resolve_key"]] if op["resolve_key"] else None
            reject_id = key_to_id[op["reject_key"]] if op["reject_key"] else None
            o_code, o_body = api(
                "PATCH",
                f"/operations/{oid}",
                {"resolve": resolve_id, "reject": reject_id},
            )
            require_ok("PATCH", f"/operations/{oid}", o_code, o_body)
        print(f"ok   linked operations for {name!r}")

        # Faza 4: usunięcie osieroconych operacji wewnątrz tego samego flow
        for key, ex in sorted(existing_ops.items()):
            if key not in target_keys:
                oid = ex.get("id")
                d_code, d_body = api("DELETE", f"/operations/{oid}")
                require_ok("DELETE", f"/operations/{oid}", d_code, d_body, expected=(200, 204))
                print(f"ok   delete orphan op {name!r}.{key} (id={oid})")


def clear_cache() -> None:
    print("== czyszczenie cache")
    code, body = api("POST", "/utils/cache/clear?system=true")
    require_ok("POST", "/utils/cache/clear?system=true", code, body, expected=(200, 204))
    print(f"ok   cache cleared (http {code})")


def verify_all() -> None:
    print("== weryfikacja końcowa")
    # 1a. Aliasy group-detail
    article_fields = list_collection_fields("articles")
    for alias, meta in GROUP_ALIASES:
        data = article_fields.get(alias)
        if data is None:
            fail(f"weryfikacja: brak aliasu articles.{alias}")
        if data.get("schema") is not None:
            fail(f"weryfikacja: alias articles.{alias} ma schema != null")
        actual_meta = data.get("meta")
        if not subset_matches(
            actual_meta,
            {
                "interface": "group-detail",
                "special": ["alias", "no-data", "group"],
                "width": "full",
                "sort": meta["sort"],
            },
        ):
            fail(f"weryfikacja: alias articles.{alias} ma niepoprawne meta")
        if (actual_meta.get("options") or {}).get("start") != "open":
            fail(f"weryfikacja: alias articles.{alias} musi mieć options.start='open'")
        print(f"ok   verify alias articles.{alias}")

    # 1b. Pola articles + sources
    for col, fld, expected_meta in COLUMN_FIELD_UPDATES:
        code, body = api("GET", f"/fields/{col}/{fld}")
        require_ok("GET", f"/fields/{col}/{fld}", code, body)
        data = body["data"]
        if not isinstance(data.get("schema"), dict) or not data["schema"]:
            fail(f"weryfikacja: {col}.{fld} brak schema")
        actual_meta = data.get("meta") or {}
        if actual_meta.get("interface") == "input-rich-text-html":
            fail(f"weryfikacja: {col}.{fld} ma zakazany input-rich-text-html")
        if not subset_matches(actual_meta, expected_meta):
            fail(f"weryfikacja: {col}.{fld} meta nie zgadza się z docelowym")
    print(f"ok   verify {len(COLUMN_FIELD_UPDATES)} fields (articles + sources)")

    # 2. Globalne bookmarki
    for preset in PRESETS_SPEC:
        matches = find_global_presets(preset["collection"], preset["bookmark"])
        if len(matches) != 1:
            fail(f"weryfikacja: preset {preset['bookmark']!r} liczba trafień={len(matches)} (oczekiwano 1)")
        if not subset_matches(matches[0], preset):
            fail(f"weryfikacja: preset {preset['bookmark']!r} ma niepoprawną konfigurację")
        print(f"ok   verify preset {preset['bookmark']!r}")

    # 3. Flows i operations
    for flow in FLOWS_SPEC:
        matches = find_flows(flow["name"], flow["trigger"])
        if len(matches) != 1:
            fail(f"weryfikacja: flow {flow['name']!r} liczba trafień={len(matches)} (oczekiwano 1)")
        f = matches[0]
        if not subset_matches(f, {"status": flow["status"], "options": flow["options"]}):
            fail(f"weryfikacja: flow {flow['name']!r} ma niezgodne status/options")
        fid = f.get("id")
        root_id = f.get("operation")
        if not root_id:
            fail(f"weryfikacja: flow {flow['name']!r} ma puste pole operation")
        ops_by_key = find_flow_operations(fid)
        expected_keys = {op["key"] for op in flow["operations"]}
        if set(ops_by_key.keys()) != expected_keys:
            fail(f"weryfikacja: flow {flow['name']!r} niezgodne klucze operacji: {sorted(ops_by_key.keys())}")
        if ops_by_key[flow["root_key"]].get("id") != root_id:
            fail(f"weryfikacja: flow {flow['name']!r} root operation nie wskazuje na {flow['root_key']}")
        for op in flow["operations"]:
            cur = ops_by_key[op["key"]]
            if cur.get("type") != op["type"] or cur.get("options") != op["options"]:
                fail(f"weryfikacja: flow {flow['name']!r}.{op['key']} ma niezgodne type/options")
            expected_resolve_id = ops_by_key[op["resolve_key"]]["id"] if op["resolve_key"] else None
            expected_reject_id = ops_by_key[op["reject_key"]]["id"] if op["reject_key"] else None
            if cur.get("resolve") != expected_resolve_id:
                fail(f"weryfikacja: flow {flow['name']!r}.{op['key']} ma błędny resolve")
            if cur.get("reject") != expected_reject_id:
                fail(f"weryfikacja: flow {flow['name']!r}.{op['key']} ma błędny reject")
            if op["type"] == "item-read" and "ids" in (cur.get("options") or {}):
                fail(f"weryfikacja: flow {flow['name']!r}.{op['key']} zawiera niedozwolony klucz ids")
            if op["type"] == "item-update" and "keys" in (cur.get("options") or {}):
                fail(f"weryfikacja: flow {flow['name']!r}.{op['key']} zawiera niedozwolony klucz keys")
        print(f"ok   verify flow {flow['name']!r} (ops={len(expected_keys)}, root={flow['root_key']})")


def main() -> None:
    validate_specs()
    if DRY_RUN:
        print("== dry-run (wyłącznie GET; bez POST/PATCH/DELETE i bez cache/clear)")
    apply_group_aliases()
    apply_column_fields()
    apply_presets()
    apply_flows()
    if DRY_RUN:
        print("OK (dry-run): zweryfikowano plan zmian UX Directusa, brak modyfikacji na serwerze")
        return
    clear_cache()
    verify_all()
    print("OK: skonfigurowano UX Directusa (grupy articles, pola, 5 bookmarków, 2 flows)")


if __name__ == "__main__":
    main()
PY

#!/usr/bin/env bash
# configure-directus-mail.sh — konfiguracja i testowanie powiadomień e-mail Directusa 10.13:
#   - --test-smtp (MAIL-1A): tworzy tymczasowy manual Flow + operację mail, wywołuje trigger,
#     gwarantowanie dezaktywuje i usuwa tymczasowy Flow + operację (również przy błędzie).
#   - --dry-run (MAIL-1B): ściśle read-only (POST /auth/login + wyłącznie GET); podgląd stanu
#     docelowego Event Hooka na kolekcji contact_messages bez żadnych mutacji i bez cache/clear.
#   - --apply (MAIL-1B): idempotentnie tworzy/aktualizuje jeden Event Hook Action (Non-Blocking)
#     items.create na contact_messages (accountability: null) + operację mail (Markdown,
#     to: ["kontakt@kombain.pl"], bez replyTo), czyści cache i wykonuje niezależny read-back.
# Idempotentny; hasło i token nie trafiają do argv, logów, historii ani repo.
set -euo pipefail

BASE_URL="${DIRECTUS_URL:-https://cms.kombain.pl}"
BASE_URL="${BASE_URL%/}"
ADMIN_EMAIL="${DIRECTUS_ADMIN_EMAIL:-admin@kombain.pl}"
MODE=""

usage() {
  cat <<'EOF'
Użycie: configure-directus-mail.sh <--test-smtp | --dry-run | --apply>
        configure-directus-mail.sh [-h | --help]

Konfiguruje i testuje powiadomienia e-mail formularza kontaktowego (contact_messages)
w Directusie 10.13 przez jego REST API.

Tryby (wzajemnie wykluczające się; wymagany dokładnie jeden):
  --test-smtp   MAIL-1A: sprawdza /server/ping i kolekcję contact_messages, tworzy tymczasowy
                manual Flow z operacją mail na kontakt@kombain.pl, uruchamia go i gwarantowanie
                dezaktywuje oraz usuwa tymczasowy Flow + operację (także przy błędzie triggera).
  --dry-run     MAIL-1B: ściśle read-only (wyłącznie /auth/login + GET; bez POST/PATCH/DELETE,
                bez cache/clear i bez wysyłki maila). Wypisuje obecny vs docelowy stan Flow.
  --apply       MAIL-1B: idempotentnie tworzy lub aktualizuje docelowy Event Hook Action
                (Non-Blocking) items.create na contact_messages (Tracking=None / accountability=null)
                z operacją mail (Markdown, to=kontakt@kombain.pl, bez replyTo), czyści cache
                i weryfikuje konfigurację przez read-back.
  -h, --help    Wyświetla tę pomoc i kończy z kodem 0.

Zmienne środowiskowe:
  DIRECTUS_URL              Adres Directusa (domyślnie: https://cms.kombain.pl)
  DIRECTUS_ADMIN_EMAIL      Email admina (domyślnie: admin@kombain.pl)
  DIRECTUS_ADMIN_PASSWORD   Hasło admina (opcjonalnie; inaczej prompt bez echa na TTY)
EOF
}

fail() { echo "FAIL: $*" >&2; exit 1; }

set_mode() {
  local requested="$1"
  if [ -n "$MODE" ]; then
    fail "opcje --test-smtp, --dry-run i --apply wzajemnie się wykluczają (konflikt z: --${requested})"
  fi
  MODE="$requested"
}

if [ "$#" -eq 0 ]; then
  fail "wymagany jest dokładnie jeden tryb: --test-smtp, --dry-run lub --apply (użyj --help)"
fi

while [ "$#" -gt 0 ]; do
  case "$1" in
    --test-smtp)
      set_mode "test-smtp"
      shift
      ;;
    --dry-run)
      set_mode "dry-run"
      shift
      ;;
    --apply)
      set_mode "apply"
      shift
      ;;
    -h|--help)
      if [ -n "$MODE" ] || [ "$#" -gt 1 ]; then
        fail "opcja $1 nie może być łączona z innymi flagami"
      fi
      usage
      exit 0
      ;;
    *)
      fail "nieznana opcja: $1 (użyj --help)"
      ;;
  esac
done

[ -n "$MODE" ] || fail "wymagany jest dokładnie jeden tryb: --test-smtp, --dry-run lub --apply (użyj --help)"

command -v curl >/dev/null 2>&1 || fail "brak curl"
command -v python3 >/dev/null 2>&1 || fail "brak python3"

TMPDIR="$(mktemp -d)"
chmod 700 "$TMPDIR"
trap 'rm -rf "$TMPDIR"' EXIT

# Preflight 1: GET /server/ping == pong (przed wysłaniem poświadczeń)
PING_CODE="$(curl -sS --max-time 15 -o "$TMPDIR/ping.txt" -w '%{http_code}' "$BASE_URL/server/ping" || true)"
PING_BODY="$(tr -d '\r\n[:space:]' <"$TMPDIR/ping.txt" 2>/dev/null || true)"
rm -f "$TMPDIR/ping.txt"
if [ "$PING_CODE" != "200" ] || [ "$PING_BODY" != "pong" ]; then
  fail "preflight GET /server/ping nie zwrócił 'pong' (HTTP ${PING_CODE:-err})"
fi
echo "ok   GET /server/ping -> pong"

if [ -z "${DIRECTUS_ADMIN_PASSWORD:-}" ]; then
  [ -t 0 ] || fail "brak TTY — ustaw DIRECTUS_ADMIN_PASSWORD w env (nie w repo)"
  read -rsp "Directus admin password (${ADMIN_EMAIL}): " DIRECTUS_ADMIN_PASSWORD
  echo
fi

LOGIN_JSON="$(printf '%s' "$DIRECTUS_ADMIN_PASSWORD" | python3 -c 'import json,sys
print(json.dumps({"email": sys.argv[1], "password": sys.stdin.read()}))' "$ADMIN_EMAIL")"
LOGIN_CODE="$(printf '%s' "$LOGIN_JSON" | (umask 077 && curl -sS --max-time 15 \
  -o "$TMPDIR/login.json" -w '%{http_code}' \
  -X POST "$BASE_URL/auth/login" \
  -H 'Content-Type: application/json' --data-binary @-) || true)"
unset DIRECTUS_ADMIN_PASSWORD LOGIN_JSON

TOKEN=""
if [ -f "$TMPDIR/login.json" ]; then
  TOKEN="$(python3 -c 'import json,sys
try:
    print(json.load(sys.stdin).get("data", {}).get("access_token", ""))
except Exception:
    print("")' <"$TMPDIR/login.json")"
  rm -f "$TMPDIR/login.json"
fi

if [ "$LOGIN_CODE" != "200" ] && [ "$LOGIN_CODE" != "201" ]; then
  unset TOKEN
  fail "logowanie POST /auth/login nie powiodło się (HTTP ${LOGIN_CODE:-err})"
fi
if [ -z "$TOKEN" ]; then
  unset TOKEN
  fail "logowanie nie zwróciło tokena (zły email/hasło lub konto bez admina)"
fi

(umask 077 && printf 'Authorization: Bearer %s' "$TOKEN" >"$TMPDIR/auth.hdr")
chmod 600 "$TMPDIR/auth.hdr"
unset TOKEN

DIRECTUS_MAIL_BASE_URL="$BASE_URL" \
DIRECTUS_MAIL_AUTH_HDR="$TMPDIR/auth.hdr" \
DIRECTUS_MAIL_TMPDIR="$TMPDIR" \
DIRECTUS_MAIL_MODE="$MODE" \
python3 - <<'PY'
from datetime import datetime, timezone
import json
import os
import signal
import subprocess
import sys
import urllib.parse

BASE_URL = os.environ["DIRECTUS_MAIL_BASE_URL"].rstrip("/")
AUTH_HDR = os.environ["DIRECTUS_MAIL_AUTH_HDR"]
TMPDIR = os.environ["DIRECTUS_MAIL_TMPDIR"]
MODE = os.environ["DIRECTUS_MAIL_MODE"]
DRY_RUN = MODE == "dry-run"

COLLECTION = "contact_messages"
RECIPIENT_EMAIL = "kontakt@kombain.pl"
PUBLIC_CMS_URL = "https://cms.kombain.pl"

TARGET_FLOW_NAME = "Kombain: powiadomienie o nowej wiadomości"
TARGET_OP_KEY = "send_contact_notification"

TEST_FLOW_PREFIX = "MAIL-1A SMTP test "
TEST_OP_KEY = "send_smtp_test_mail"

TARGET_FLOW_META = {
    "name": TARGET_FLOW_NAME,
    "status": "active",
    "icon": "mail",
    "accountability": None,
    "trigger": "event",
    "options": {
        "type": "action",
        "scope": ["items.create"],
        "collections": [COLLECTION],
    },
}

TARGET_OP_SPEC = {
    "key": TARGET_OP_KEY,
    "name": "Wyślij powiadomienie e-mail",
    "type": "mail",
    "position_x": 19,
    "position_y": 1,
    "options": {
        "to": [RECIPIENT_EMAIL],
        "subject": "[KombAIn.pl] Nowa wiadomość z formularza kontaktowego",
        "type": "markdown",
        "body": (
            "## Nowa wiadomość z formularza kontaktowego\n\n"
            "- **Nadawca:** {{$trigger.payload.name}}\n"
            "- **Adres e-mail nadawcy:** {{$trigger.payload.email}}\n"
            "- **ID rekordu:** {{$trigger.key}}\n\n"
            "### Treść wiadomości\n\n"
            "{{$trigger.payload.message}}\n\n"
            "---\n"
            f"Podgląd w panelu Directus: {PUBLIC_CMS_URL}/admin/content/{COLLECTION}/{{{{$trigger.key}}}}"
        ),
    },
}


class ApiError(RuntimeError):
    pass


def fail(msg: str) -> None:
    print(f"FAIL: {msg}", file=sys.stderr)
    raise SystemExit(1)


def has_reply_to_key(options: object) -> bool:
    if not isinstance(options, dict):
        return False
    return any(
        isinstance(k, str) and k.lower().replace("-", "").replace("_", "") == "replyto"
        for k in options.keys()
    )


def validate_specs() -> None:
    if TARGET_FLOW_META.get("accountability") is not None:
        fail("wewnętrzny błąd: TARGET_FLOW_META.accountability musi wynosić null")
    if TARGET_FLOW_META.get("trigger") != "event":
        fail("wewnętrzny błąd: TARGET_FLOW_META.trigger musi wynosić event")
    flow_opts = TARGET_FLOW_META.get("options") or {}
    if flow_opts.get("type") != "action":
        fail("wewnętrzny błąd: TARGET_FLOW_META.options.type musi wynosić action")
    if flow_opts.get("scope") != ["items.create"]:
        fail("wewnętrzny błąd: TARGET_FLOW_META.options.scope musi wynosić ['items.create']")
    if flow_opts.get("collections") != [COLLECTION]:
        fail("wewnętrzny błąd: TARGET_FLOW_META.options.collections musi wynosić ['contact_messages']")

    op_opts = TARGET_OP_SPEC.get("options") or {}
    if TARGET_OP_SPEC.get("type") != "mail":
        fail("wewnętrzny błąd: TARGET_OP_SPEC.type musi wynosić mail")
    if op_opts.get("to") != [RECIPIENT_EMAIL]:
        fail("wewnętrzny błąd: TARGET_OP_SPEC.options.to musi wynosić ['kontakt@kombain.pl']")
    if op_opts.get("type") != "markdown":
        fail("wewnętrzny błąd: TARGET_OP_SPEC.options.type musi wynosić markdown")
    if has_reply_to_key(op_opts):
        fail("wewnętrzny błąd: TARGET_OP_SPEC.options nie może zawierać replyTo (wariant C)")
    body_text = op_opts.get("body", "")
    for required_placeholder in (
        "{{$trigger.payload.name}}",
        "{{$trigger.payload.email}}",
        "{{$trigger.payload.message}}",
    ):
        if required_placeholder not in body_text:
            fail(f"wewnętrzny błąd: brak pola {required_placeholder} w treści wiadomości")


def encode_query(params: dict) -> str:
    return urllib.parse.urlencode(params, quote_via=urllib.parse.quote)


def format_snippet(body: object) -> str:
    if isinstance(body, str):
        return body[:300]
    try:
        return json.dumps(body, ensure_ascii=False)[:300]
    except Exception:
        return "<unserializable>"


def api(method: str, path: str, payload=None) -> tuple[int, object]:
    if DRY_RUN and method != "GET":
        raise ApiError(f"wewnętrzny błąd: próba {method} {path} w trybie --dry-run")

    resp_path = os.path.join(TMPDIR, "api_resp.json")
    cmd = [
        "curl",
        "-sS",
        "--max-time",
        "30",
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
        raise ApiError(f"błąd curl dla {method} {path}: {err}")

    try:
        code = int(proc.stdout.decode("ascii").strip())
    except ValueError as exc:
        raise ApiError(f"niepoprawny kod HTTP dla {method} {path}") from exc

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
        raise ApiError(f"{method} {path} zwrócił HTTP {code}: {format_snippet(body)}")
    return body


def subset_matches(current: object, target: dict) -> bool:
    if not isinstance(current, dict):
        return False
    return all(k in current and current[k] == v for k, v in target.items())


def verify_collection_exists() -> None:
    code, body = api("GET", f"/collections/{COLLECTION}")
    require_ok("GET", f"/collections/{COLLECTION}", code, body)
    data = body.get("data") if isinstance(body, dict) else None
    if not isinstance(data, dict) or data.get("collection") != COLLECTION:
        raise ApiError(f"GET /collections/{COLLECTION}: niepoprawna odpowiedź dla kolekcji")
    print(f"ok   GET /collections/{COLLECTION} (kolekcja istnieje)")


def find_flows_by_name(name: str) -> list[dict]:
    qs = encode_query({"filter[name][_eq]": name, "limit": "-1"})
    code, body = api("GET", f"/flows?{qs}")
    require_ok("GET", f"/flows?{qs}", code, body)
    rows = body.get("data") if isinstance(body, dict) else None
    if not isinstance(rows, list):
        raise ApiError(f"GET /flows dla {name!r}: oczekiwano listy data")
    return [f for f in rows if isinstance(f, dict) and f.get("name") == name]


def find_flow_operations(flow_id: str) -> list[dict]:
    qs = encode_query({"filter[flow][_eq]": flow_id, "limit": "-1"})
    code, body = api("GET", f"/operations?{qs}")
    require_ok("GET", f"/operations?{qs}", code, body)
    rows = body.get("data") if isinstance(body, dict) else None
    if not isinstance(rows, list):
        raise ApiError(f"GET /operations dla flow={flow_id}: oczekiwano listy data")
    return [op for op in rows if isinstance(op, dict) and op.get("flow") == flow_id]


def index_flow_operations(flow_id: str) -> dict[str, dict]:
    ops = find_flow_operations(flow_id)
    by_key: dict[str, dict] = {}
    for op in ops:
        key = op.get("key")
        if not isinstance(key, str) or not key:
            raise ApiError(f"operacja id={op.get('id')} w flow={flow_id} nie ma poprawnego key")
        if key in by_key:
            raise ApiError(f"zduplikowany klucz operacji {key!r} w flow={flow_id}")
        by_key[key] = op
    return by_key


def run_test_smtp() -> None:
    print("== tryb --test-smtp (MAIL-1A)")

    def _handle_signal(signum, _frame):
        raise KeyboardInterrupt(f"otrzymano sygnał {signum}")

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    ts = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    temp_flow_name = f"{TEST_FLOW_PREFIX}{ts}"
    temp_flow_payload = {
        "name": temp_flow_name,
        "status": "active",
        "icon": "mail",
        "accountability": None,
        "trigger": "manual",
        "options": {
            "collections": [COLLECTION],
            "location": "collection",
            "requireSelection": False,
            "async": False,
        },
        "operation": None,
    }
    temp_op_options = {
        "to": [RECIPIENT_EMAIL],
        "subject": f"[KombAIn.pl] Test SMTP Directus ({temp_flow_name})",
        "type": "markdown",
        "body": (
            "## Test SMTP Directus (MAIL-1A)\n\n"
            f"- **Test:** {temp_flow_name}\n"
            f"- **Kolekcja:** `{COLLECTION}`\n"
            f"- **Odbiorca:** {RECIPIENT_EMAIL}\n\n"
            "To jest jednorazowa wiadomość testowa SMTP wywołana przez tymczasowy manual Flow. "
            "Tymczasowy Flow jest usuwany automatycznie po zakończeniu testu."
        ),
    }
    if has_reply_to_key(temp_op_options):
        fail("wewnętrzny błąd: testowa operacja mail nie może zawierać replyTo")

    temp_flow_id: str | None = None
    temp_op_id: str | None = None
    trigger_code: int | None = None
    trigger_ok = False
    run_error: str | None = None
    cleanup_errors: list[str] = []

    try:
        c_code, c_body = api("POST", "/flows", temp_flow_payload)
        require_ok("POST", "/flows", c_code, c_body, expected=(200, 201))
        created_flow = c_body.get("data") if isinstance(c_body, dict) else None
        if not isinstance(created_flow, dict) or not created_flow.get("id"):
            raise ApiError("POST /flows (temp): brak data.id")
        temp_flow_id = str(created_flow["id"])
        print(f"ok   create temp flow {temp_flow_name!r} (id={temp_flow_id})")

        temp_op_payload = {
            "flow": temp_flow_id,
            "name": "Wyślij testowy e-mail SMTP",
            "key": TEST_OP_KEY,
            "type": "mail",
            "position_x": 19,
            "position_y": 1,
            "options": temp_op_options,
            "resolve": None,
            "reject": None,
        }
        o_code, o_body = api("POST", "/operations", temp_op_payload)
        require_ok("POST", "/operations", o_code, o_body, expected=(200, 201))
        created_op = o_body.get("data") if isinstance(o_body, dict) else None
        if not isinstance(created_op, dict) or not created_op.get("id"):
            raise ApiError("POST /operations (temp): brak data.id")
        temp_op_id = str(created_op["id"])
        print(f"ok   create temp op {TEST_OP_KEY!r} (id={temp_op_id})")

        l_code, l_body = api("PATCH", f"/flows/{temp_flow_id}", {"operation": temp_op_id})
        require_ok("PATCH", f"/flows/{temp_flow_id}", l_code, l_body)
        print(f"ok   link temp flow -> op ({temp_op_id})")

        t_code, t_body = api(
            "POST",
            f"/flows/trigger/{temp_flow_id}",
            {"collection": COLLECTION, "keys": []},
        )
        trigger_code = t_code
        if 200 <= t_code < 300:
            trigger_ok = True
            print(f"ok   POST /flows/trigger/{temp_flow_id} -> HTTP {t_code}")
        else:
            run_error = f"POST /flows/trigger/{temp_flow_id} zwrócił HTTP {t_code}: {format_snippet(t_body)}"
    except BaseException as exc:
        if run_error is None:
            run_error = str(exc) or exc.__class__.__name__
    finally:
        if temp_flow_id is not None or temp_op_id is not None:
            print("== sprzątanie tymczasowego Flow")
            if temp_flow_id is not None:
                try:
                    p_code, p_body = api(
                        "PATCH",
                        f"/flows/{temp_flow_id}",
                        {"status": "inactive", "operation": None},
                    )
                    if p_code not in (200, 204, 404):
                        cleanup_errors.append(
                            f"PATCH /flows/{temp_flow_id} (deactivate/unlink) -> HTTP {p_code}: {format_snippet(p_body)}"
                        )
                except BaseException as exc:
                    cleanup_errors.append(f"PATCH /flows/{temp_flow_id}: {exc}")

            if temp_op_id is not None:
                try:
                    d_code, d_body = api("DELETE", f"/operations/{temp_op_id}")
                    if d_code not in (200, 204, 404):
                        cleanup_errors.append(
                            f"DELETE /operations/{temp_op_id} -> HTTP {d_code}: {format_snippet(d_body)}"
                        )
                except BaseException as exc:
                    cleanup_errors.append(f"DELETE /operations/{temp_op_id}: {exc}")

            if temp_flow_id is not None:
                try:
                    df_code, df_body = api("DELETE", f"/flows/{temp_flow_id}")
                    if df_code not in (200, 204, 404):
                        cleanup_errors.append(
                            f"DELETE /flows/{temp_flow_id} -> HTTP {df_code}: {format_snippet(df_body)}"
                        )
                except BaseException as exc:
                    cleanup_errors.append(f"DELETE /flows/{temp_flow_id}: {exc}")

            # Weryfikacja, że tymczasowy Flow i operacja nie pozostały na serwerze
            if temp_flow_id is not None:
                try:
                    qs = encode_query({"filter[id][_eq]": temp_flow_id, "limit": "-1"})
                    vf_code, vf_body = api("GET", f"/flows?{qs}")
                    if vf_code != 200 or not isinstance(vf_body, dict) or not isinstance(vf_body.get("data"), list):
                        cleanup_errors.append(
                            f"weryfikacja usunięcia flow {temp_flow_id} zwróciła HTTP {vf_code}"
                        )
                    else:
                        leftovers = [f for f in vf_body["data"] if isinstance(f, dict) and str(f.get("id")) == temp_flow_id]
                        if leftovers:
                            cleanup_errors.append(f"tymczasowy Flow {temp_flow_id} nadal istnieje na serwerze")
                except BaseException as exc:
                    cleanup_errors.append(f"weryfikacja usunięcia flow {temp_flow_id}: {exc}")

            if temp_op_id is not None:
                try:
                    qs = encode_query({"filter[id][_eq]": temp_op_id, "limit": "-1"})
                    vo_code, vo_body = api("GET", f"/operations?{qs}")
                    if vo_code != 200 or not isinstance(vo_body, dict) or not isinstance(vo_body.get("data"), list):
                        cleanup_errors.append(
                            f"weryfikacja usunięcia operacji {temp_op_id} zwróciła HTTP {vo_code}"
                        )
                    else:
                        leftovers = [o for o in vo_body["data"] if isinstance(o, dict) and str(o.get("id")) == temp_op_id]
                        if leftovers:
                            cleanup_errors.append(f"tymczasowa operacja {temp_op_id} nadal istnieje na serwerze")
                except BaseException as exc:
                    cleanup_errors.append(f"weryfikacja usunięcia operacji {temp_op_id}: {exc}")

            if cleanup_errors:
                print(
                    f"OSTRZEŻENIE: niepełne sprzątanie tymczasowego Flow {temp_flow_name!r} "
                    f"(flow_id={temp_flow_id}, op_id={temp_op_id}) — sprawdź i usuń ręcznie w Directusie!",
                    file=sys.stderr,
                )
                for err in cleanup_errors:
                    print(f"  - {err}", file=sys.stderr)
            else:
                print(
                    f"ok   cleanup: tymczasowy Flow {temp_flow_name!r} "
                    f"(id={temp_flow_id}) i operacja (id={temp_op_id}) usunięte"
                )

    cleanup_ok = len(cleanup_errors) == 0
    print("== podsumowanie MAIL-1A (--test-smtp)")
    print("- /server/ping: pong")
    print(f"- kolekcja {COLLECTION}: obecna")
    trig_label = f"HTTP {trigger_code} ({'OK' if trigger_ok else 'FAIL'})" if trigger_code is not None else "nie wywołano (FAIL)"
    print(f"- trigger POST /flows/trigger: {trig_label}")
    print(f"- tymczasowy Flow {temp_flow_name!r}: {'usunięty (OK)' if cleanup_ok else 'WYMAGA RĘCZNEGO SPRZĄTANIA (FAIL)'}")

    if trigger_ok and cleanup_ok:
        print(
            f"Manual proof: sprawdź skrzynkę {RECIPIENT_EMAIL} i potwierdź odbiór wiadomości "
            f"testowej z poprawnym nagłówkiem From i To ({RECIPIENT_EMAIL})."
        )
        print("OK: test SMTP MAIL-1A zakończony sukcesem; tymczasowy Flow usunięty")
        return

    if run_error:
        print(f"FAIL: {run_error}", file=sys.stderr)
    if not cleanup_ok:
        print(
            f"FAIL: sprzątanie tymczasowego Flow {temp_flow_name!r} (id={temp_flow_id}) nie powiodło się",
            file=sys.stderr,
        )
    raise SystemExit(1)


def run_dry_run() -> None:
    print("== dry-run MAIL-1B (wyłącznie GET; bez POST/PATCH/DELETE i bez cache/clear)")
    matches = find_flows_by_name(TARGET_FLOW_NAME)
    if len(matches) > 1:
        raise ApiError(f"znaleziono {len(matches)} duplikatów Flow {TARGET_FLOW_NAME!r}")

    if len(matches) == 0:
        print(f"dry-run create flow {TARGET_FLOW_NAME!r}")
        print("  obecny:   brak")
        print(
            "  docelowy: status=active, accountability=null, trigger=event, "
            f"options={json.dumps(TARGET_FLOW_META['options'], ensure_ascii=False)}"
        )
        print(f"dry-run create op {TARGET_FLOW_NAME!r}.{TARGET_OP_KEY} (type=mail)")
        print("  obecny:   brak")
        print(
            f"  docelowy: to={[RECIPIENT_EMAIL]}, type=markdown, replyTo=brak, "
            f"subject={TARGET_OP_SPEC['options']['subject']!r}"
        )
        print(f"dry-run link flow {TARGET_FLOW_NAME!r} root={TARGET_OP_KEY}")
        print("OK (dry-run): zweryfikowano plan MAIL-1B, brak modyfikacji na serwerze")
        return

    existing_flow = matches[0]
    flow_id = existing_flow.get("id")
    if not flow_id:
        raise ApiError(f"flow {TARGET_FLOW_NAME!r} nie ma pola id")
    if existing_flow.get("trigger") != "event":
        raise ApiError(
            f"kolizja nazwy: Flow {TARGET_FLOW_NAME!r} (id={flow_id}) ma trigger={existing_flow.get('trigger')!r} zamiast 'event'"
        )

    flow_action = "skip" if subset_matches(existing_flow, TARGET_FLOW_META) else "update"
    print(f"dry-run {flow_action} flow {TARGET_FLOW_NAME!r} (id={flow_id})")
    print(
        f"  obecny:   status={existing_flow.get('status')!r}, "
        f"accountability={existing_flow.get('accountability')!r}, "
        f"trigger={existing_flow.get('trigger')!r}, "
        f"options={json.dumps(existing_flow.get('options'), ensure_ascii=False)}"
    )
    print(
        "  docelowy: status='active', accountability=None, trigger='event', "
        f"options={json.dumps(TARGET_FLOW_META['options'], ensure_ascii=False)}"
    )

    existing_ops = index_flow_operations(str(flow_id))
    ex_op = existing_ops.get(TARGET_OP_KEY)
    if ex_op is None:
        print(f"dry-run create op {TARGET_FLOW_NAME!r}.{TARGET_OP_KEY} (type=mail)")
        print("  obecny:   brak")
        print(
            f"  docelowy: to={[RECIPIENT_EMAIL]}, type=markdown, replyTo=brak, "
            f"subject={TARGET_OP_SPEC['options']['subject']!r}"
        )
        print(f"dry-run update flow {TARGET_FLOW_NAME!r} root={TARGET_OP_KEY}")
    else:
        expected_op_fields = {
            "flow": flow_id,
            "name": TARGET_OP_SPEC["name"],
            "key": TARGET_OP_KEY,
            "type": TARGET_OP_SPEC["type"],
            "position_x": TARGET_OP_SPEC["position_x"],
            "position_y": TARGET_OP_SPEC["position_y"],
            "options": TARGET_OP_SPEC["options"],
            "resolve": None,
            "reject": None,
        }
        op_action = "skip" if subset_matches(ex_op, expected_op_fields) else "update"
        cur_opts = ex_op.get("options") if isinstance(ex_op.get("options"), dict) else {}
        print(f"dry-run {op_action} op {TARGET_FLOW_NAME!r}.{TARGET_OP_KEY} (id={ex_op.get('id')})")
        print(
            f"  obecny:   type={ex_op.get('type')!r}, to={cur_opts.get('to')!r}, "
            f"format={cur_opts.get('type')!r}, replyTo={'obecne' if has_reply_to_key(cur_opts) else 'brak'}"
        )
        print(
            f"  docelowy: type='mail', to={[RECIPIENT_EMAIL]!r}, format='markdown', replyTo=brak"
        )
        root_action = "skip" if existing_flow.get("operation") == ex_op.get("id") else "update"
        print(f"dry-run {root_action} flow {TARGET_FLOW_NAME!r} root={TARGET_OP_KEY}")

    for key, op in sorted(existing_ops.items()):
        if key != TARGET_OP_KEY:
            print(f"dry-run delete orphan op {TARGET_FLOW_NAME!r}.{key} (id={op.get('id')})")

    print("OK (dry-run): zweryfikowano plan MAIL-1B, brak modyfikacji na serwerze")


def clear_cache() -> None:
    print("== czyszczenie cache")
    code, body = api("POST", "/utils/cache/clear?system=true")
    require_ok("POST", "/utils/cache/clear?system=true", code, body, expected=(200, 204))
    print(f"ok   cache cleared (http {code})")


def verify_mail_flow(flow_id: str, op_id: str) -> None:
    print("== weryfikacja read-back MAIL-1B")
    f_code, f_body = api("GET", f"/flows/{flow_id}")
    require_ok("GET", f"/flows/{flow_id}", f_code, f_body)
    fdata = f_body.get("data") if isinstance(f_body, dict) else None
    if not isinstance(fdata, dict):
        raise ApiError(f"weryfikacja: GET /flows/{flow_id} nie zwrócił obiektu data")

    if fdata.get("name") != TARGET_FLOW_NAME:
        raise ApiError(f"weryfikacja: flow.name={fdata.get('name')!r}, oczekiwano {TARGET_FLOW_NAME!r}")
    if fdata.get("status") != "active":
        raise ApiError(f"weryfikacja: flow.status={fdata.get('status')!r}, oczekiwano 'active'")
    if "accountability" not in fdata or fdata.get("accountability") is not None:
        raise ApiError(f"weryfikacja: flow.accountability={fdata.get('accountability')!r}, oczekiwano null")
    if fdata.get("trigger") != "event":
        raise ApiError(f"weryfikacja: flow.trigger={fdata.get('trigger')!r}, oczekiwano 'event'")
    fopts = fdata.get("options") if isinstance(fdata.get("options"), dict) else {}
    if fopts.get("type") != "action":
        raise ApiError(f"weryfikacja: flow.options.type={fopts.get('type')!r}, oczekiwano 'action'")
    if fopts.get("scope") != ["items.create"]:
        raise ApiError(f"weryfikacja: flow.options.scope={fopts.get('scope')!r}, oczekiwano ['items.create']")
    if fopts.get("collections") != [COLLECTION]:
        raise ApiError(f"weryfikacja: flow.options.collections={fopts.get('collections')!r}, oczekiwano [{COLLECTION!r}]")
    if str(fdata.get("operation")) != str(op_id):
        raise ApiError(f"weryfikacja: flow.operation={fdata.get('operation')!r}, oczekiwano {op_id!r}")

    o_code, o_body = api("GET", f"/operations/{op_id}")
    require_ok("GET", f"/operations/{op_id}", o_code, o_body)
    odata = o_body.get("data") if isinstance(o_body, dict) else None
    if not isinstance(odata, dict):
        raise ApiError(f"weryfikacja: GET /operations/{op_id} nie zwrócił obiektu data")

    if str(odata.get("flow")) != str(flow_id):
        raise ApiError(f"weryfikacja: op.flow={odata.get('flow')!r}, oczekiwano {flow_id!r}")
    if odata.get("key") != TARGET_OP_KEY:
        raise ApiError(f"weryfikacja: op.key={odata.get('key')!r}, oczekiwano {TARGET_OP_KEY!r}")
    if odata.get("type") != "mail":
        raise ApiError(f"weryfikacja: op.type={odata.get('type')!r}, oczekiwano 'mail'")
    if odata.get("resolve") is not None or odata.get("reject") is not None:
        raise ApiError("weryfikacja: operacja mail musi mieć resolve=null i reject=null")

    oopts = odata.get("options") if isinstance(odata.get("options"), dict) else {}
    if oopts.get("to") != [RECIPIENT_EMAIL]:
        raise ApiError(f"weryfikacja: op.options.to={oopts.get('to')!r}, oczekiwano {[RECIPIENT_EMAIL]!r}")
    if oopts.get("type") != "markdown":
        raise ApiError(f"weryfikacja: op.options.type={oopts.get('type')!r}, oczekiwano 'markdown'")
    if oopts.get("subject") != TARGET_OP_SPEC["options"]["subject"]:
        raise ApiError("weryfikacja: op.options.subject niezgodny z docelowym")
    if oopts.get("body") != TARGET_OP_SPEC["options"]["body"]:
        raise ApiError("weryfikacja: op.options.body niezgodny z docelowym")
    if has_reply_to_key(oopts):
        raise ApiError("weryfikacja: op.options zawiera zabroniony klucz replyTo (wariant C)")

    # Upewnij się, że nie ma duplikatów Flow ani osieroconych operacji
    all_named_flows = find_flows_by_name(TARGET_FLOW_NAME)
    if len(all_named_flows) != 1 or str(all_named_flows[0].get("id")) != str(flow_id):
        raise ApiError(f"weryfikacja: oczekiwano dokładnie 1 Flow {TARGET_FLOW_NAME!r}, znaleziono {len(all_named_flows)}")
    all_ops = find_flow_operations(str(flow_id))
    if len(all_ops) != 1 or str(all_ops[0].get("id")) != str(op_id):
        raise ApiError(f"weryfikacja: oczekiwano dokładnie 1 operacji w Flow, znaleziono {len(all_ops)}")

    print(
        f"ok   verify flow {TARGET_FLOW_NAME!r} "
        f"(id={flow_id}, op_id={op_id}, type=action, accountability=null, to={[RECIPIENT_EMAIL]}, replyTo=brak)"
    )


def run_apply() -> None:
    print("== tryb --apply (MAIL-1B)")
    matches = find_flows_by_name(TARGET_FLOW_NAME)
    if len(matches) > 1:
        raise ApiError(f"znaleziono {len(matches)} duplikatów Flow {TARGET_FLOW_NAME!r}")

    if len(matches) == 0:
        create_payload = dict(TARGET_FLOW_META, operation=None)
        c_code, c_body = api("POST", "/flows", create_payload)
        require_ok("POST", "/flows", c_code, c_body, expected=(200, 201))
        created = c_body.get("data") if isinstance(c_body, dict) else None
        if not isinstance(created, dict) or not created.get("id"):
            raise ApiError(f"POST /flows dla {TARGET_FLOW_NAME!r}: brak data.id")
        flow_id = str(created["id"])
        print(f"ok   create flow {TARGET_FLOW_NAME!r} (id={flow_id})")
    else:
        existing_flow = matches[0]
        flow_id = str(existing_flow.get("id") or "")
        if not flow_id:
            raise ApiError(f"flow {TARGET_FLOW_NAME!r} nie ma pola id")
        if existing_flow.get("trigger") != "event":
            raise ApiError(
                f"kolizja nazwy: Flow {TARGET_FLOW_NAME!r} (id={flow_id}) ma trigger={existing_flow.get('trigger')!r} zamiast 'event'"
            )
        p_code, p_body = api("PATCH", f"/flows/{flow_id}", TARGET_FLOW_META)
        require_ok("PATCH", f"/flows/{flow_id}", p_code, p_body)
        print(f"ok   update flow {TARGET_FLOW_NAME!r} (id={flow_id})")

    existing_ops = index_flow_operations(flow_id)

    # Faza 1a: odepnij resolve/reject na ewentualnych osieroconych operacjach w tym Flow
    for key, ex in sorted(existing_ops.items()):
        if key == TARGET_OP_KEY:
            continue
        if ex.get("resolve") is not None or ex.get("reject") is not None:
            oid = ex.get("id")
            if not oid:
                raise ApiError(f"osierocona operacja {TARGET_FLOW_NAME!r}.{key} nie ma pola id")
            u_code, u_body = api("PATCH", f"/operations/{oid}", {"resolve": None, "reject": None})
            require_ok("PATCH", f"/operations/{oid}", u_code, u_body)
            print(f"ok   unlink orphan op {TARGET_FLOW_NAME!r}.{key} (id={oid})")

    # Faza 1b: idempotentny upsert operacji mail
    op_payload = {
        "flow": flow_id,
        "name": TARGET_OP_SPEC["name"],
        "key": TARGET_OP_KEY,
        "type": TARGET_OP_SPEC["type"],
        "position_x": TARGET_OP_SPEC["position_x"],
        "position_y": TARGET_OP_SPEC["position_y"],
        "options": TARGET_OP_SPEC["options"],
        "resolve": None,
        "reject": None,
    }
    existing_target_op = existing_ops.get(TARGET_OP_KEY)
    if existing_target_op is None:
        o_code, o_body = api("POST", "/operations", op_payload)
        require_ok("POST", "/operations", o_code, o_body, expected=(200, 201))
        odata = o_body.get("data") if isinstance(o_body, dict) else None
        if not isinstance(odata, dict) or not odata.get("id"):
            raise ApiError(f"POST /operations dla {TARGET_FLOW_NAME!r}.{TARGET_OP_KEY}: brak data.id")
        op_id = str(odata["id"])
        print(f"ok   create op {TARGET_FLOW_NAME!r}.{TARGET_OP_KEY} (id={op_id})")
    else:
        op_id = str(existing_target_op.get("id") or "")
        if not op_id:
            raise ApiError(f"operacja {TARGET_FLOW_NAME!r}.{TARGET_OP_KEY} nie ma pola id")
        o_code, o_body = api("PATCH", f"/operations/{op_id}", op_payload)
        require_ok("PATCH", f"/operations/{op_id}", o_code, o_body)
        print(f"ok   update op {TARGET_FLOW_NAME!r}.{TARGET_OP_KEY} (id={op_id})")

    # Faza 2: root operation na Flow
    l_code, l_body = api("PATCH", f"/flows/{flow_id}", {"operation": op_id})
    require_ok("PATCH", f"/flows/{flow_id}", l_code, l_body)
    print(f"ok   root operation for {TARGET_FLOW_NAME!r} -> {TARGET_OP_KEY} ({op_id})")

    # Faza 3: usunięcie ewentualnych osieroconych operacji wewnątrz tego Flow
    for key, ex in sorted(existing_ops.items()):
        if key == TARGET_OP_KEY:
            continue
        oid = ex.get("id")
        d_code, d_body = api("DELETE", f"/operations/{oid}")
        require_ok("DELETE", f"/operations/{oid}", d_code, d_body, expected=(200, 204))
        print(f"ok   delete orphan op {TARGET_FLOW_NAME!r}.{key} (id={oid})")

    clear_cache()
    verify_mail_flow(flow_id, op_id)
    print(
        f"OK: skonfigurowano MAIL-1B Flow {TARGET_FLOW_NAME!r} "
        "(Event Hook Action items.create na contact_messages, accountability=null, bez replyTo)"
    )


def main() -> None:
    validate_specs()
    try:
        verify_collection_exists()
        if MODE == "test-smtp":
            run_test_smtp()
        elif MODE == "dry-run":
            run_dry_run()
        elif MODE == "apply":
            run_apply()
        else:
            fail(f"nieznany tryb wewnętrzny: {MODE!r}")
    except ApiError as exc:
        fail(str(exc))


if __name__ == "__main__":
    main()
PY

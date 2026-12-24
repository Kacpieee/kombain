#!/usr/bin/env bash
# worker-cron.sh — cron wrapper: bezpieczny harmonogram (deploy/schedule.env),
# twardy timeout 30 min oraz alert Telegram + healthchecks /fail przy 124.
# Uruchamiaj z crona: 0 */6 * * * flock -n /tmp/kombain-worker.lock /home/ubuntu/kombain/deploy/scripts/worker-cron.sh >> /home/ubuntu/kombain-worker.log 2>&1
set -uo pipefail

ROOT="${KOMBAIN_DIR:-$HOME/kombain}"
cd "$ROOT" || exit 1

SCHEDULE_FILE="${SCHEDULE_ENV_FILE:-$ROOT/deploy/schedule.env}"

SCHEDULE_ENABLED_VAL="true"
SCHEDULE_MAX_PUBLISHED_PER_RUN=""
SCHEDULE_MAX_PUBLISHED_PER_DAY=""
SCHEDULE_NOTIFY_MODE="auto"

parse_schedule_env() {
  local file="$1"
  local line_no=0
  local line key val

  if [ ! -e "$file" ] && [ ! -L "$file" ]; then
    return 0
  fi

  if [ ! -f "$file" ] || [ ! -r "$file" ]; then
    echo "ERROR: $file: nie można odczytać pliku harmonogramu" >&2
    exit 1
  fi

  while IFS= read -r line || [ -n "$line" ]; do
    line_no=$((line_no + 1))
    line="${line%$'\r'}"

    if [[ "$line" =~ ^[[:space:]]*$ ]]; then
      continue
    fi
    if [[ "$line" =~ ^[[:space:]]*# ]]; then
      continue
    fi
    if [[ "$line" != *=* ]]; then
      echo "ERROR: $file:$line_no: nieprawidłowa składnia (oczekiwano KEY=VALUE)" >&2
      exit 1
    fi

    key="${line%%=*}"
    val="${line#*=}"

    case "$key" in
      SCHEDULE_ENABLED)
        case "$val" in
          true|false) SCHEDULE_ENABLED_VAL="$val" ;;
          *)
            echo "ERROR: $file:$line_no: nieprawidłowa wartość SCHEDULE_ENABLED (dozwolone: true|false)" >&2
            exit 1
            ;;
        esac
        ;;
      MAX_PUBLISHED_PER_RUN)
        case "$val" in
          1|2) SCHEDULE_MAX_PUBLISHED_PER_RUN="$val" ;;
          *)
            echo "ERROR: $file:$line_no: nieprawidłowa wartość MAX_PUBLISHED_PER_RUN (dozwolone: 1..2)" >&2
            exit 1
            ;;
        esac
        ;;
      MAX_PUBLISHED_PER_DAY)
        case "$val" in
          1|2|3) SCHEDULE_MAX_PUBLISHED_PER_DAY="$val" ;;
          *)
            echo "ERROR: $file:$line_no: nieprawidłowa wartość MAX_PUBLISHED_PER_DAY (dozwolone: 1..3)" >&2
            exit 1
            ;;
        esac
        ;;
      NOTIFY_MODE)
        case "$val" in
          auto|webhook|telegram|both) SCHEDULE_NOTIFY_MODE="$val" ;;
          *)
            echo "ERROR: $file:$line_no: nieprawidłowa wartość NOTIFY_MODE (dozwolone: auto|webhook|telegram|both)" >&2
            exit 1
            ;;
        esac
        ;;
      *)
        echo "ERROR: $file:$line_no: niedozwolony klucz w schedule.env" >&2
        exit 1
        ;;
    esac
  done < "$file"
}

read_worker_alert_env() {
  local env_file="$1"
  local line key val
  [ -f "$env_file" ] && [ -r "$env_file" ] || return 0

  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*$ ]] && continue
    [[ "$line" =~ ^[[:space:]]*# ]] && continue
    [[ "$line" == *=* ]] || continue
    key="${line%%=*}"
    val="${line#*=}"
    if [[ "$val" == \"*\" && ${#val} -ge 2 ]]; then
      val="${val:1:${#val}-2}"
    elif [[ "$val" == \'*\' && ${#val} -ge 2 ]]; then
      val="${val:1:${#val}-2}"
    fi
    case "$key" in
      TELEGRAM_BOT_TOKEN) ALERT_TG_TOKEN="$val" ;;
      TELEGRAM_CHAT_ID) ALERT_TG_CHAT_ID="$val" ;;
      HEALTHCHECKS_PING_URL) ALERT_HC_URL="$val" ;;
    esac
  done < "$env_file"
}

escape_curl_cfg() {
  local s="$1"
  s="${s//$'\r'/}"
  s="${s//$'\n'/}"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%s' "$s"
}

parse_schedule_env "$SCHEDULE_FILE"

if [ "$SCHEDULE_ENABLED_VAL" = "false" ]; then
  printf '%s\n' '{"event":"cron_skipped","reason":"schedule_disabled"}'
  exit 0
fi

docker_args=(compose -f deploy/worker.compose.yml run --rm)
if [ -n "$SCHEDULE_MAX_PUBLISHED_PER_RUN" ]; then
  docker_args+=(-e "MAX_PUBLISHED_PER_RUN=${SCHEDULE_MAX_PUBLISHED_PER_RUN}")
fi
if [ -n "$SCHEDULE_MAX_PUBLISHED_PER_DAY" ]; then
  docker_args+=(-e "MAX_PUBLISHED_PER_DAY=${SCHEDULE_MAX_PUBLISHED_PER_DAY}")
fi
docker_args+=(worker bun src/cli.ts run --trigger cron --notify-mode "$SCHEDULE_NOTIFY_MODE" --json)
if [ -n "$SCHEDULE_MAX_PUBLISHED_PER_RUN" ]; then
  docker_args+=(--limit "$SCHEDULE_MAX_PUBLISHED_PER_RUN")
fi

timeout 1800 docker "${docker_args[@]}"
code=$?

if [ "$code" -eq 124 ]; then
  ALERT_TG_TOKEN="${TELEGRAM_BOT_TOKEN:-}"
  ALERT_TG_CHAT_ID="${TELEGRAM_CHAT_ID:-}"
  ALERT_HC_URL="${HEALTHCHECKS_PING_URL:-}"
  read_worker_alert_env "deploy/worker.env"

  if [ -n "$ALERT_TG_TOKEN" ] && [ -n "$ALERT_TG_CHAT_ID" ]; then
    tg_url="$(escape_curl_cfg "https://api.telegram.org/bot${ALERT_TG_TOKEN}/sendMessage")"
    tg_chat="$(escape_curl_cfg "chat_id=${ALERT_TG_CHAT_ID}")"
    curl -s -m 10 -K - >/dev/null 2>&1 <<EOF || true
url = "${tg_url}"
request = "POST"
data-urlencode = "${tg_chat}"
data-urlencode = "text=⏱️ worker timeout po 30 min — sprawdź logi"
EOF
  fi
  if [ -n "$ALERT_HC_URL" ]; then
    hc_url="$(escape_curl_cfg "${ALERT_HC_URL%/}/fail")"
    curl -s -m 5 -K - >/dev/null 2>&1 <<EOF || true
url = "${hc_url}"
EOF
  fi
fi

exit "$code"

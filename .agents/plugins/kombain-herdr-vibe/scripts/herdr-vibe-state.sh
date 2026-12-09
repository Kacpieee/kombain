#!/usr/bin/env bash
# Herdr Vibe state reporter — zapisywany przez hooki Vibe w izolowanym VIBE_HOME kodera.
#
# Usage: herdr-vibe-state.sh <state_dir> <working|idle|blocked|dispatched> [--capture-response]
set -euo pipefail

STATE_DIR="${1:?state dir is required}"
NEW_STATE="${2:?state is required}"
shift 2

CAPTURE=0
for arg in "$@"; do
  case "$arg" in
    --capture-response) CAPTURE=1 ;;
    *) ;;
  esac
done

payload="$(cat || true)"

mkdir -p -m 700 "$STATE_DIR"
printf '%s\n' "$NEW_STATE" > "${STATE_DIR}/state"
printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$NEW_STATE" >> "${STATE_DIR}/events.log"

if [[ "$CAPTURE" == "1" && -n "$payload" ]] && command -v jq >/dev/null 2>&1; then
  response="$(printf '%s' "$payload" | jq -r '.response_text // empty' 2>/dev/null || true)"
  if [[ -n "$response" ]]; then
    printf '%s\n' "$response" > "${STATE_DIR}/last-response.md"
  fi
fi

exit 0

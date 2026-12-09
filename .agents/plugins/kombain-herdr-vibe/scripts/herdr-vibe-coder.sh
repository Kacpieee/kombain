#!/usr/bin/env bash
# Herdr Vibe coder bridge — panel Mistral Vibe (DeepSeek V4.1-Flash-1017 high) sterowany z Antigravity dla kombain.pl.
#
# Herdr nie posiada wbudowanej integracji z Vibe (`herdr agent start --kind` nie zna `vibe`), więc ten
# skrypt steruje panelem przez prymitywy `herdr pane` i własny protokół stanu:
#   * start: `herdr pane split` + `herdr pane run vibe ...` w izolowanym VIBE_HOME,
#   * stan tur: hooki Vibe (`pre_agent`/`post_agent`/`notification`) piszą `state` w STATE_ROOT,
#   * blokady: hook `pre_tool` (`herdr-vibe-guard.sh`) odmawia git commit/push, SSH/deploy, sekretów i edycji harnessów.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../../.." && pwd)"
PROMPT_FILE="${PLUGIN_DIR}/prompts/vibe-coder.md"
GUARD_SCRIPT="${SCRIPT_DIR}/herdr-vibe-guard.sh"
STATE_SCRIPT="${SCRIPT_DIR}/herdr-vibe-state.sh"

CODER_MODEL="${HERDR_VIBE_MODEL:-deepseek-v4-1-flash-1017}"
CODER_THINKING="${HERDR_VIBE_THINKING:-high}"
CODER_AGENT_ID="${HERDR_VIBE_AGENT_ID:-herdr-vibe-coder}"

WS_RAW="${HERDR_WORKSPACE_ID:-default}"
WS_SAFE="$(printf '%s' "$WS_RAW" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')"
[[ -z "$WS_SAFE" ]] && WS_SAFE="default"
WS_SAFE_SHORT="${WS_SAFE:0:23}"

CODER_NAME="${HERDR_VIBE_NAME:-kb-vibe-${WS_SAFE_SHORT}}"
DEFAULT_TIMEOUT_MS="${HERDR_VIBE_TIMEOUT_MS:-600000}"
START_TIMEOUT_MS="${HERDR_VIBE_START_TIMEOUT_MS:-90000}"
STALL_TIMEOUT_MS="${HERDR_VIBE_STALL_TIMEOUT_MS:-20000}"
DEFAULT_DIRECTION="${HERDR_VIBE_DIRECTION:-auto}"

STATE_ROOT="/tmp/kombain-herdr-vibe-${UID}-${WS_SAFE}"
PANE_FILE="${STATE_ROOT}/pane_id"
STATE_FILE="${STATE_ROOT}/state"
VIBE_HOME_DIR="${STATE_ROOT}/vibe-home"
SESSION_DIR="${STATE_ROOT}/sessions"
USER_VIBE_HOME="${VIBE_HOME:-$HOME/.vibe}"

usage() {
  cat <<'EOF'
Usage: herdr-vibe-coder.sh <command> [options]

Commands:
  ensure [--fresh]                         Reuse or start the Mistral Vibe coder pane
  prompt (--brief-file PATH | --text STR) [--timeout MS]
                                           Send a brief or prompt to the coder and wait
  wait [--timeout MS]                      Continue waiting on an active coder turn
  read [--lines N] [--source SRC]          Read coder output (default: 160, recent-unwrapped)
  status                                   Show live coder status as JSON
  stop                                     Close only the coder pane created by this script
  print-config                             Print generated Vibe config/agent/hooks (read-only check)

Exit codes (prompt / wait):
  0   Coder reached settled idle state
  10  Coder is blocked (approval/question/error) — visible viewport printed to stderr
  11  Wait timed out (coder may still be working — inspect status/read, then call wait)
  12  Prompt stalled (no hook activity observed within the stall window)
  1/2 Usage, environment, or Herdr error

Environment overrides:
  HERDR_VIBE_MODEL             Default: deepseek-v4-1-flash-1017
  HERDR_VIBE_THINKING          Default: high (none | low | high | max)
  HERDR_VIBE_AGENT_ID          Default: herdr-vibe-coder (generated agent in isolated VIBE_HOME)
  HERDR_VIBE_NAME              Default: kb-vibe-${HERDR_WORKSPACE_ID}
  HERDR_VIBE_TIMEOUT_MS        Default: 600000 (10 min)
  HERDR_VIBE_START_TIMEOUT_MS  Default: 90000 (90 s)
  HERDR_VIBE_STALL_TIMEOUT_MS  Default: 20000 (20 s)
  HERDR_VIBE_DIRECTION         Default: auto (auto | right | down)
EOF
}

require_tools() {
  if ! command -v jq >/dev/null 2>&1; then
    echo "ERROR: jq is required but not found in PATH." >&2
    exit 2
  fi
  if [[ ! -f "$PROMPT_FILE" ]]; then
    echo "ERROR: Coder prompt file not found: $PROMPT_FILE" >&2
    exit 2
  fi
  if [[ ! -x "$GUARD_SCRIPT" || ! -x "$STATE_SCRIPT" ]]; then
    echo "ERROR: Hook scripts must exist and be executable: $GUARD_SCRIPT, $STATE_SCRIPT" >&2
    exit 2
  fi
}

# Katalog stanu żyje we współdzielonym /tmp — akceptujemy wyłącznie własny katalog.
ensure_state_root() {
  if [[ -d "$STATE_ROOT" ]]; then
    local owner
    owner="$(stat -c %u "$STATE_ROOT" 2>/dev/null || stat -f %u "$STATE_ROOT" 2>/dev/null || echo "")"
    if [[ -n "$owner" && "$owner" != "$UID" ]]; then
      echo "ERROR: State dir '$STATE_ROOT' belongs to uid $owner, not $UID. Remove it manually and retry." >&2
      exit 2
    fi
    if [[ "$(stat -c %a "$STATE_ROOT" 2>/dev/null || stat -f %Lp "$STATE_ROOT" 2>/dev/null || echo 700)" != "700" ]]; then
      chmod 700 "$STATE_ROOT" 2>/dev/null || true
    fi
  fi
  mkdir -p -m 700 "$STATE_ROOT"
}

require_herdr_env() {
  require_tools
  if ! command -v herdr >/dev/null 2>&1; then
    echo "ERROR: herdr binary not found in PATH." >&2
    exit 2
  fi
  if [[ "${HERDR_ENV:-}" != "1" ]]; then
    echo "ERROR: HERDR_ENV=1 is required. Run inside a Herdr-managed pane." >&2
    exit 2
  fi
  if [[ -z "${HERDR_WORKSPACE_ID:-}" || -z "${HERDR_PANE_ID:-}" ]]; then
    echo "ERROR: HERDR_WORKSPACE_ID and HERDR_PANE_ID must be set." >&2
    exit 2
  fi
  if [[ ! "$CODER_NAME" =~ ^[a-z][a-z0-9_-]{0,31}$ ]]; then
    echo "ERROR: Invalid HERDR_VIBE_NAME '$CODER_NAME' (must match ^[a-z][a-z0-9_-]{0,31}$)." >&2
    exit 2
  fi
  if ! command -v vibe >/dev/null 2>&1; then
    echo "ERROR: vibe binary not found in PATH (Mistral Vibe CLI is required for this harness)." >&2
    exit 2
  fi
  ensure_state_root
}

render_vibe_config() {
  cat <<EOF
active_model = "$CODER_MODEL"
default_agent = "$CODER_AGENT_ID"
theme = "auto"
disable_welcome_banner_animation = true
enable_update_checks = false
enable_pr_monitoring = false

[session_logging]
save_dir = "$SESSION_DIR"
EOF
}

render_agent_toml() {
  cat <<EOF
display_name = "Kombain Herdr Vibe Coder (DeepSeek V4.1-Flash-1017 High)"
description = "Kombain.pl Herdr coder (Mistral Vibe / DeepSeek V4.1-Flash-1017 high, no git commit/push)"

instructions = '''
$(cat "$PROMPT_FILE")
'''

[tools.bash]
default_timeout = 900
max_timeout_seconds = 1800
EOF
}

render_hooks_toml() {
  cat <<EOF
[[hooks]]
name = "herdr-vibe-state-working"
type = "pre_agent"
command = "'$STATE_SCRIPT' '$STATE_ROOT' working"

[[hooks]]
name = "herdr-vibe-state-idle"
type = "post_agent"
command = "'$STATE_SCRIPT' '$STATE_ROOT' idle --capture-response"

[[hooks]]
name = "herdr-vibe-state-blocked"
type = "notification"
match = "re:approval_requested|question_asked|turn_failed"
command = "'$STATE_SCRIPT' '$STATE_ROOT' blocked"

[[hooks]]
name = "herdr-vibe-guard"
type = "pre_tool"
match = "re:.*(bash|process[._]start|read_file|write_file|edit|search_replace).*"
strict = true
command = "'$GUARD_SCRIPT'"
EOF
}

seed_vibe_home() {
  mkdir -p -m 700 "${VIBE_HOME_DIR}/agents" "${SESSION_DIR}"
  render_vibe_config > "${VIBE_HOME_DIR}/config.toml"
  render_agent_toml > "${VIBE_HOME_DIR}/agents/${CODER_AGENT_ID}.toml"
  render_hooks_toml > "${VIBE_HOME_DIR}/hooks.toml"

  # Decyzje o zaufanych katalogach kopiujemy, aby panel kodera nie pytał o trust interaktywnie.
  if [[ -f "${USER_VIBE_HOME}/trusted_folders.toml" ]]; then
    cp "${USER_VIBE_HOME}/trusted_folders.toml" "${VIBE_HOME_DIR}/trusted_folders.toml"
  fi
  # Klucze API z dotenv użytkownika (symlink: nie kopiujemy sekretów poza ~/.vibe).
  if [[ -f "${USER_VIBE_HOME}/.env" ]]; then
    ln -sfn "${USER_VIBE_HOME}/.env" "${VIBE_HOME_DIR}/.env"
  fi

  printf 'dispatched\n' > "$STATE_FILE"
}

choose_direction() {
  if [[ "$DEFAULT_DIRECTION" == "right" || "$DEFAULT_DIRECTION" == "down" ]]; then
    printf '%s\n' "$DEFAULT_DIRECTION"
    return 0
  fi

  local layout_json width height
  layout_json="$(herdr pane layout --pane "$HERDR_PANE_ID" 2>/dev/null || true)"
  if [[ -n "$layout_json" ]]; then
    width="$(printf '%s' "$layout_json" | jq -r --arg pid "$HERDR_PANE_ID" '.result.layout.panes[]? | select(.pane_id == $pid) | .rect.width // empty' | head -n 1)"
    height="$(printf '%s' "$layout_json" | jq -r --arg pid "$HERDR_PANE_ID" '.result.layout.panes[]? | select(.pane_id == $pid) | .rect.height // empty' | head -n 1)"
    if [[ "$width" =~ ^[0-9]+$ && "$height" =~ ^[0-9]+$ ]]; then
      if (( width >= height * 2 && width >= 120 )); then
        printf 'right\n'
      else
        printf 'down\n'
      fi
      return 0
    fi
  fi
  printf 'right\n'
}

pane_alive() {
  local pane_id="${1:-}"
  [[ -n "$pane_id" ]] && herdr pane get "$pane_id" >/dev/null 2>&1
}

get_owned_pane_id() {
  if [[ -f "$PANE_FILE" ]]; then
    tr -d '[:space:]' < "$PANE_FILE"
  fi
}

close_owned_pane() {
  local owned
  owned="$(get_owned_pane_id)"
  if [[ -z "$owned" ]]; then
    printf ''
    return 0
  fi
  if pane_alive "$owned"; then
    herdr pane close "$owned" >/dev/null 2>&1 || true
  fi
  rm -f "$PANE_FILE"
  printf '%s' "$owned"
}

pane_has_vibe() {
  local pane_id="$1"
  herdr pane process-info --pane "$pane_id" 2>/dev/null \
    | jq -r '.result.process_info.foreground_processes[]?.name // empty' 2>/dev/null \
    | grep -qE '^(vibe-rs|vibe)$' 2>/dev/null
}

print_blocked_viewport() {
  local target_pane="${1:-$(get_owned_pane_id)}"
  echo "--- BLOCKED CODER VIEWPORT (${CODER_NAME}) ---" >&2
  if [[ -z "$target_pane" ]] || ! herdr pane read "$target_pane" --source visible --lines 40 >&2 2>/dev/null; then
    echo "(viewport unavailable)" >&2
  fi
  echo "--- LAST CAPTURED RESPONSE (${CODER_NAME}) ---" >&2
  if [[ -f "${STATE_ROOT}/last-response.md" ]]; then
    tail -n 20 "${STATE_ROOT}/last-response.md" >&2 || true
  else
    echo "(none)" >&2
  fi
  echo "--- END VIEWPORT ---" >&2
}

now_ms() { printf '%s' "$(( $(date +%s) * 1000 ))"; }

idle_count() {
  if [[ -f "${STATE_ROOT}/events.log" ]]; then
    grep -c ' idle$' "${STATE_ROOT}/events.log" 2>/dev/null || true
  else
    echo 0
  fi
}

idle_seq_file() { printf '%s/idle_seq' "$STATE_ROOT"; }

current_state() {
  cat "$STATE_FILE" 2>/dev/null | tr -d '[:space:]' || true
}

await_settle() {
  local timeout_ms="$1"
  local pane_id="${2:-$(get_owned_pane_id)}"

  local deadline stall_deadline saw_working=0 state prev_idle now
  prev_idle="$(cat "$(idle_seq_file)" 2>/dev/null || echo 0)"
  [[ "$prev_idle" =~ ^[0-9]+$ ]] || prev_idle=0
  now="$(now_ms)"
  deadline=$(( now + timeout_ms ))
  stall_deadline=$(( now + STALL_TIMEOUT_MS ))

  while :; do
    state="$(current_state)"
    [[ -z "$state" ]] && state="unknown"

    if [[ "$state" == "blocked" ]]; then
      print_blocked_viewport "$pane_id"
      jq -nc --arg coder_name "$CODER_NAME" --arg state "$state" \
        '{ok: false, reason: "blocked", coder_name: $coder_name, state: $state}'
      exit 10
    fi

    if [[ "$state" == "working" ]]; then
      saw_working=1
    fi

    if [[ "$state" == "idle" ]]; then
      local current_idle
      current_idle="$(idle_count)"
      [[ "$current_idle" =~ ^[0-9]+$ ]] || current_idle=0
      if (( current_idle > prev_idle )); then
        jq -nc --arg coder_name "$CODER_NAME" --arg state "$state" \
          '{ok: true, coder_name: $coder_name, state: $state}'
        exit 0
      fi
    fi

    now="$(now_ms)"
    if (( saw_working == 0 && now > stall_deadline )); then
      print_blocked_viewport "$pane_id"
      echo "ERROR: Prompt stalled (no coder hook activity within ${STALL_TIMEOUT_MS} ms)." >&2
      exit 12
    fi
    if (( now > deadline )); then
      echo "TIMEOUT: Coder '${CODER_NAME}' did not settle within ${timeout_ms} ms (last state: ${state}). Inspect with 'status'/'read', then use 'wait' if still working." >&2
      exit 11
    fi
    sleep 2
  done
}

build_launch_command() {
  local cmd="vibe --agent ${CODER_AGENT_ID} --approval-policy auto-approve --trust --model ${CODER_MODEL}"
  if [[ -n "$CODER_THINKING" ]]; then
    cmd="${cmd} --thinking ${CODER_THINKING}"
  fi
  printf '%s' "$cmd"
}

cmd_ensure() {
  require_herdr_env
  local fresh=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --fresh) fresh=1; shift ;;
      *) echo "ERROR: Unknown ensure option: $1" >&2; exit 2 ;;
    esac
  done

  local owned_pane
  owned_pane="$(get_owned_pane_id)"

  if pane_alive "$owned_pane"; then
    if [[ "$fresh" == "0" ]]; then
      jq -nc \
        --arg coder_name "$CODER_NAME" \
        --arg pane_id "$owned_pane" \
        --arg model "$CODER_MODEL" \
        --arg thinking "$CODER_THINKING" \
        --arg state "$(current_state)" \
        --arg state_dir "$STATE_ROOT" \
        --arg vibe_home "$VIBE_HOME_DIR" \
        '{ok: true, reused: true, coder_name: $coder_name, pane_id: $pane_id, model: $model, thinking: $thinking, state: $state, state_dir: $state_dir, vibe_home: $vibe_home}'
      return 0
    fi
    close_owned_pane >/dev/null
  elif [[ -n "$owned_pane" ]]; then
    close_owned_pane >/dev/null
  fi

  seed_vibe_home

  local direction split_json new_pane_id
  direction="$(choose_direction)"
  split_json="$(herdr pane split --current \
    --direction "$direction" \
    --cwd "$REPO_ROOT" \
    --no-focus \
    --env "VIBE_HOME=${VIBE_HOME_DIR}" \
    --env "HERDR_VIBE_STATE_DIR=${STATE_ROOT}")"

  new_pane_id="$(printf '%s' "$split_json" | jq -r '.result.pane.pane_id // empty')"
  if [[ -z "$new_pane_id" ]]; then
    echo "ERROR: Failed to parse new pane_id from herdr pane split: $split_json" >&2
    exit 1
  fi
  printf '%s\n' "$new_pane_id" > "$PANE_FILE"
  herdr pane rename "$new_pane_id" "$CODER_NAME" >/dev/null 2>&1 || true

  local launch
  launch="$(build_launch_command)"

  sleep 2
  herdr pane run "$new_pane_id" "$launch" >/dev/null 2>&1 || true

  local start_deadline retried=0
  start_deadline=$(( $(now_ms) + START_TIMEOUT_MS ))
  while ! pane_has_vibe "$new_pane_id"; do
    if (( $(now_ms) > start_deadline )); then
      if [[ "$retried" == "0" ]]; then
        retried=1
        herdr pane run "$new_pane_id" "$launch" >/dev/null 2>&1 || true
        start_deadline=$(( $(now_ms) + START_TIMEOUT_MS ))
        continue
      fi
      echo "ERROR: Mistral Vibe did not start in pane '${new_pane_id}' within ${START_TIMEOUT_MS} ms." >&2
      print_blocked_viewport "$new_pane_id"
      exit 10
    fi
    sleep 1
  done
  sleep 1

  jq -nc \
    --arg coder_name "$CODER_NAME" \
    --arg pane_id "$new_pane_id" \
    --arg model "$CODER_MODEL" \
    --arg thinking "$CODER_THINKING" \
    --arg direction "$direction" \
    --arg state_dir "$STATE_ROOT" \
    --arg vibe_home "$VIBE_HOME_DIR" \
    '{ok: true, reused: false, coder_name: $coder_name, pane_id: $pane_id, model: $model, thinking: $thinking, direction: $direction, state_dir: $state_dir, vibe_home: $vibe_home}'
}

cmd_prompt() {
  require_herdr_env
  local brief_file="" text="" timeout_ms="$DEFAULT_TIMEOUT_MS"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --brief-file) brief_file="${2:-}"; shift 2 ;;
      --text) text="${2:-}"; shift 2 ;;
      --timeout) timeout_ms="${2:-}"; shift 2 ;;
      *) echo "ERROR: Unknown prompt option: $1" >&2; exit 2 ;;
    esac
  done

  if [[ -n "$brief_file" && -n "$text" ]]; then
    echo "ERROR: Use either --brief-file or --text, not both." >&2
    exit 2
  fi
  if [[ -z "$brief_file" && -z "$text" ]]; then
    echo "ERROR: Provide --brief-file PATH or --text STR." >&2
    exit 2
  fi

  local dispatch_text
  if [[ -n "$brief_file" ]]; then
    if [[ ! -r "$brief_file" ]]; then
      echo "ERROR: Brief file is not readable: $brief_file" >&2
      exit 2
    fi
    local abs_brief
    abs_brief="$(realpath "$brief_file")"
    dispatch_text="Przeczytaj w calosci plik ${abs_brief} i wykonaj dokladnie wszystkie polecenia zgodnie z zasadami kodera kombain.pl (bez git commit/push i bez zdalnych komend VPS/Pages). Na koncu podaj zwiezly raport (zmienione pliki, wyniki celowanych testow/tsc/build, ewentualne blokery)."
  else
    dispatch_text="$text"
  fi

  local pane_id
  pane_id="$(get_owned_pane_id)"
  if ! pane_alive "$pane_id"; then
    echo "ERROR: Coder pane is not running. Run 'herdr-vibe-coder.sh ensure' first." >&2
    exit 2
  fi
  if ! pane_has_vibe "$pane_id"; then
    echo "ERROR: Mistral Vibe is not running in pane '${pane_id}' (state: $(current_state)). Run 'herdr-vibe-coder.sh ensure --fresh'." >&2
    exit 2
  fi

  local state
  state="$(current_state)"
  if [[ "$state" == "blocked" ]]; then
    print_blocked_viewport "$pane_id"
    echo "ERROR: Coder '${CODER_NAME}' is currently blocked. Resolve the prompt before sending new work." >&2
    exit 10
  fi
  if [[ "$state" == "working" ]]; then
    echo "ERROR: Coder '${CODER_NAME}' is currently working. Inspect with 'read' or wait with 'herdr-vibe-coder.sh wait' instead of injecting another prompt." >&2
    exit 11
  fi

  printf 'dispatched\n' > "$STATE_FILE"
  idle_count > "$(idle_seq_file)"

  herdr pane send-text "$pane_id" "$dispatch_text"
  herdr pane send-keys "$pane_id" Enter

  await_settle "$timeout_ms" "$pane_id"
}

cmd_wait() {
  require_herdr_env
  local timeout_ms="$DEFAULT_TIMEOUT_MS"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --timeout) timeout_ms="${2:-}"; shift 2 ;;
      *) echo "ERROR: Unknown wait option: $1" >&2; exit 2 ;;
    esac
  done

  local pane_id
  pane_id="$(get_owned_pane_id)"
  if ! pane_alive "$pane_id"; then
    echo "ERROR: Coder pane is not running." >&2
    exit 2
  fi

  if [[ ! -f "$(idle_seq_file)" ]]; then
    idle_count > "$(idle_seq_file)"
  fi

  local state
  state="$(current_state)"
  if [[ "$state" != "working" && "$state" != "blocked" && "$state" != "dispatched" ]]; then
    jq -nc --arg coder_name "$CODER_NAME" --arg state "$state" \
      '{ok: true, coder_name: $coder_name, state: $state}'
    return 0
  fi

  await_settle "$timeout_ms" "$pane_id"
}

cmd_read() {
  require_herdr_env
  local lines=160 source="recent-unwrapped"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --lines) lines="${2:-160}"; shift 2 ;;
      --source) source="${2:-recent-unwrapped}"; shift 2 ;;
      *) echo "ERROR: Unknown read option: $1" >&2; exit 2 ;;
    esac
  done

  local pane_id
  pane_id="$(get_owned_pane_id)"
  if ! pane_alive "$pane_id"; then
    echo "ERROR: Coder pane is not running." >&2
    exit 2
  fi

  if [[ -f "${STATE_ROOT}/last-response.md" ]]; then
    echo "=== LAST CODER RESPONSE (${CODER_NAME}) ==="
    cat "${STATE_ROOT}/last-response.md"
    echo
  fi
  echo "=== PANE OUTPUT (${CODER_NAME}, ${source}, ${lines} lines) ==="
  herdr pane read "$pane_id" --source "$source" --lines "$lines"
}

cmd_status() {
  require_herdr_env
  local pane_id state live live_bool
  pane_id="$(get_owned_pane_id)"
  state="$(current_state)"
  [[ -z "$state" ]] && state="not_running"
  if pane_alive "$pane_id"; then live_bool="true"; else live_bool="false"; fi
  if pane_has_vibe "$pane_id"; then live="true"; else live="false"; fi

  jq -nc \
    --arg workspace_id "$HERDR_WORKSPACE_ID" \
    --arg coder_name "$CODER_NAME" \
    --arg model "$CODER_MODEL" \
    --arg thinking "$CODER_THINKING" \
    --arg agent_id "$CODER_AGENT_ID" \
    --arg state_dir "$STATE_ROOT" \
    --arg vibe_home "$VIBE_HOME_DIR" \
    --arg pane_id "$pane_id" \
    --arg state "$state" \
    --argjson pane_live "$live_bool" \
    --argjson vibe_running "$live" \
    '{
      herdr_env: 1,
      workspace_id: $workspace_id,
      coder_name: $coder_name,
      model: $model,
      thinking: (if $thinking == "" then null else $thinking end),
      agent_id: $agent_id,
      state_dir: $state_dir,
      vibe_home: $vibe_home,
      pane_id: (if $pane_id == "" then null else $pane_id end),
      pane_live: $pane_live,
      vibe_running: $vibe_running,
      state: $state
    }'
}

cmd_stop() {
  require_herdr_env
  local closed
  closed="$(close_owned_pane)"
  jq -nc \
    --arg coder_name "$CODER_NAME" \
    --arg closed_pane_id "$closed" \
    '{ok: true, coder_name: $coder_name, closed_pane_id: (if $closed_pane_id == "" then null else $closed_pane_id end)}'
}

cmd_print_config() {
  require_tools
  echo "=== launch command ==="
  build_launch_command
  echo
  echo
  echo "=== ${VIBE_HOME_DIR}/config.toml ==="
  render_vibe_config
  echo
  echo "=== ${VIBE_HOME_DIR}/agents/${CODER_AGENT_ID}.toml ==="
  render_agent_toml
  echo
  echo "=== ${VIBE_HOME_DIR}/hooks.toml ==="
  render_hooks_toml
}

main() {
  local cmd="${1:-}"
  if [[ -z "$cmd" || "$cmd" == "-h" || "$cmd" == "--help" ]]; then
    usage
    exit 0
  fi
  shift
  case "$cmd" in
    ensure) cmd_ensure "$@" ;;
    prompt) cmd_prompt "$@" ;;
    wait) cmd_wait "$@" ;;
    read) cmd_read "$@" ;;
    status) cmd_status "$@" ;;
    stop) cmd_stop "$@" ;;
    print-config) cmd_print_config "$@" ;;
    *) echo "ERROR: Unknown command '$cmd'." >&2; usage >&2; exit 2 ;;
  esac
}

main "$@"

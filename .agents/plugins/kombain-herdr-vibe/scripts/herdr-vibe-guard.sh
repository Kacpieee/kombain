#!/usr/bin/env bash
# Herdr Vibe coder guard for kombain.pl — Vibe `pre_tool` hook (stdin: JSON payload, stdout: JSON decision).
#
# Enforces hard blocks even under `--approval-policy auto-approve`:
#   * destructive git commands (commit/push/reset --hard/checkout --/clean -f/stash drop|clear)
#   * remote/production ops from coder pane (ssh, scp, release-worker.sh, wrangler pages deploy)
#   * reads/writes of kombain.pl secrets (any *.env / .env.* outside *.env.example — including
#     deploy/worker.env, deploy/.env, .env.local, apps/web/.env; plus deploy/*.local.yml,
#     docs/vps-inventory.md, *.pem, *.key, *.sqlite)
#   * writes into harnesses, architect-owned docs, and reference archives (.opencode/, .vibe/,
#     .agents/plugins/, .agents/AGENTS.md, AGENTS.md, docs/plans.md, docs/STATUS.md,
#     docs/dlugi_i_ryzyka.md, Harness-base/, kombain pliki/) — both tool calls and shell mutations.
#
# Fail-closed: without `jq` the hook denies instead of silently allowing the call.
set -euo pipefail

payload="$(cat || true)"

if ! command -v jq >/dev/null 2>&1; then
  printf '%s\n' '{"decision":"deny","reason":"Guard hook nie może ocenić wywołania narzędzia: brak jq w PATH."}'
  exit 0
fi

strip_env_example() {
  # Wykluczamy wyłącznie dokładny sufiks `.env.example` na granicy tokenu/końca nazwy pliku
  # (tak aby `.env.example.local` czy `.env.example.secret` nadal były traktowane jako sekrety).
  printf '%s' "$1" | sed -E 's/\.env\.example([^.[:alnum:]_-]|$)/__ENV_EXAMPLE__\1/g'
}

strip_js_env_refs() {
  # W kanale powłoki nie blokujemy zapytań kodu typu `rg process.env`, `process.env.FOO`, `import.meta.env.BAR`,
  # jednocześnie zachowując blokadę dla ścieżek plików typu `./process.env` lub `deploy/worker.env`.
  printf '%s' "$1" | sed -E 's/(^|[^/[:alnum:]_.-])(process|import\.meta|runtime)\.env([^[:alnum:]_-]|$)/\1__JS_ENV__\3/g'
}

tool_name="$(printf '%s' "$payload" | jq -r '.tool_name // ""' 2>/dev/null || true)"
tool_input="$(printf '%s' "$payload" | jq -c '.tool_input // {}' 2>/dev/null || echo '{}')"
tool_input_text="$(strip_env_example "$(printf '%s' "$tool_input" | tr '\n' ' ')")"

deny() {
  jq -nc --arg reason "$1" '{decision: "deny", reason: $reason}'
  exit 0
}

tool_path() {
  local raw
  raw="$(printf '%s' "$payload" | jq -r '.tool_input.file_path // .tool_input.path // .tool_input.target_file // ""' 2>/dev/null || true)"
  strip_env_example "$raw"
}

# Ścieżki sekretów kombain.pl — zarówno relatywne, jak i absolutne.
is_sensitive_path() {
  printf '%s' "$1" | grep -qE '(^|[^.[:alnum:]_-])\.env([^.[:alnum:]_-]|$)|(^|[^.[:alnum:]_-])\.env\.[A-Za-z0-9_.-]+|[A-Za-z0-9_-]+\.env([^.[:alnum:]_-]|$)|[[:alnum:]_-]+\.(pem|key|sqlite)([^.[:alnum:]_-]|$)|(^|[^[:alnum:]_.-])vps-inventory\.md([^[:alnum:]_.-]|$)|deploy/[^[:space:]"'"'"']*\.local\.yml([^[:alnum:]_.-]|$)'
}

# Ścieżki harnessów, dokumentów architekta i archiwów referencyjnych.
is_protected_write_path() {
  printf '%s' "$1" | grep -qE '(^|[^[:alnum:]_.-])(\.opencode|\.vibe|\.agents/plugins|Harness-base|kombain[[:space:]]+pliki)(/|$|[^[:alnum:]_.-])|(^|[^[:alnum:]_.-])(\.agents/)?AGENTS\.md([^[:alnum:]_.-]|$)|(^|[^[:alnum:]_.-])docs/(plans\.md|STATUS\.md|dlugi_i_ryzyka\.md)([^[:alnum:]_.-]|$)'
}

# Ten sam zakaz zapisu dla kanału powłoki — odczyt (`cat`, `rg`, `git diff`) pozostaje dozwolony.
is_protected_bash_mutation() {
  local segment="$1"

  is_protected_write_path "$segment" || return 1

  if printf '%s' "$segment" | grep -qE '>>?'; then
    return 0
  fi
  if printf '%s' "$segment" | grep -qE '(^|[^[:alnum:]_-])(touch|cp|mv|rm|rmdir|ln|install|truncate|tee|patch|chmod|chown|ed|nano|vi|vim|sed)([^[:alnum:]_-]|$)'; then
    return 0
  fi
  if printf '%s' "$segment" | grep -qE '(^|[^[:alnum:]_-])git[[:space:]]+(apply|restore|checkout|rm|mv|stash|reset)'; then
    return 0
  fi
  return 1
}

scan_bash_command() {
  local text="$1" segment

  while IFS= read -r segment; do
    [[ -z "${segment//[[:space:]]/}" ]] && continue

    if is_protected_bash_mutation "$segment"; then
      deny "Edycja konfiguracji harnessów (.opencode/, .vibe/, .agents/plugins/, AGENTS.md), dokumentów architekta (docs/plans.md, docs/STATUS.md, docs/dlugi_i_ryzyka.md) oraz archiwów referencyjnych jest zablokowana w panelu kodera także przez powłokę."
    fi

    if is_sensitive_path "$(strip_js_env_refs "$segment")"; then
      deny "Odczyt plików sekretów (*.env poza *.env.example, deploy/worker.env, deploy/*.local.yml, docs/vps-inventory.md, *.pem, *.key, *.sqlite) jest zablokowany w panelu kodera."
    fi

    if printf '%s' "$segment" | grep -qE '(^|[^[:alnum:]_-])(ssh|scp)([^[:alnum:]_-]|$)'; then
      deny "Zdalne komendy ssh/scp na VPS są zablokowane w panelu kodera."
    fi

    if printf '%s' "$segment" | grep -qE 'release-worker\.sh'; then
      deny "Uruchamianie deploy/scripts/release-worker.sh jest zablokowane w panelu kodera."
    fi

    if printf '%s' "$segment" | grep -qE 'wrangler[[:space:]]+pages[[:space:]]+deploy'; then
      deny "Bezpośredni deploy przez wrangler pages deploy jest zablokowany w panelu kodera."
    fi

    if printf '%s' "$segment" | grep -qE '(^|[^[:alnum:]_-])git([^[:alnum:]_-]|$)'; then
      if printf '%s' "$segment" | grep -qE '(^|[^[:alnum:]_-])commit([^[:alnum:]_-]|$)'; then
        deny "Herdr coder nie robi commitów — commit wykonuje Orkiestrator (Gemini 4 Neon) po zamkniętej pętli verify.sh + reviewer."
      fi
      if printf '%s' "$segment" | grep -qE '(^|[^[:alnum:]_-])push([^[:alnum:]_-]|$)'; then
        deny "Herdr coder nie pushuje — push wykonuje Orkiestrator (Gemini 4 Neon) po Approve."
      fi
      if printf '%s' "$segment" | grep -qE 'reset[[:space:]]+--hard'; then
        deny "git reset --hard jest zablokowany w panelu kodera."
      fi
      if printf '%s' "$segment" | grep -qE 'checkout[[:space:]]+--'; then
        deny "git checkout -- jest zablokowany w panelu kodera (zakaz nadpisywania cudzej pracy)."
      fi
      if printf '%s' "$segment" | grep -qE 'clean[[:space:]]+-[a-zA-Z]*f'; then
        deny "git clean -f jest zablokowany w panelu kodera."
      fi
      if printf '%s' "$segment" | grep -qE 'stash[[:space:]]+(drop|clear)'; then
        deny "git stash drop/clear jest zablokowany w panelu kodera."
      fi
    fi
  done < <(printf '%s\n' "$text" | tr ';&|' '\n\n\n')
}

case "$tool_name" in
  *bash* | *process_start* | *process*start*)
    scan_bash_command "$tool_input_text"
    ;;
  *read_file*)
    if is_sensitive_path "$(tool_path)" || is_sensitive_path "$tool_input_text"; then
      deny "Odczyt plików sekretów (*.env poza *.env.example, deploy/worker.env, deploy/*.local.yml, docs/vps-inventory.md, *.pem, *.key, *.sqlite) jest zablokowany w panelu kodera."
    fi
    ;;
  *write_file* | *edit* | *search_replace*)
    path="$(tool_path)"
    if is_protected_write_path "$path"; then
      deny "Edycja konfiguracji harnessów (.opencode/, .vibe/, .agents/plugins/, AGENTS.md), dokumentów architekta (docs/plans.md, docs/STATUS.md, docs/dlugi_i_ryzyka.md) oraz archiwów referencyjnych jest zablokowana w panelu kodera."
    fi
    if is_sensitive_path "$path"; then
      deny "Edycja plików sekretów (*.env poza *.env.example, deploy/worker.env, deploy/*.local.yml, docs/vps-inventory.md, *.pem, *.key, *.sqlite) jest zablokowana w panelu kodera."
    fi
    ;;
esac

exit 0

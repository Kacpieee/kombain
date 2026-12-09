---
name: herdr-vibe-status
description: Sprawdza status, uruchamia, czyta logi, wznawia oczekiwanie albo zamyka panel kodera Mistral Vibe (DeepSeek V4.1-Flash-1017 high) w Herdr.
---

Obsłuż diagnostykę lub ręczne sterowanie panelem kodera Mistral Vibe w Herdr za pomocą `.agents/plugins/kombain-herdr-vibe/scripts/herdr-vibe-coder.sh`:

1. Najpierw sprawdź `test "${HERDR_ENV:-}" = 1`. Jeśli nie działasz w Herdr, poinformuj o tym użytkownika i zakończ.
2. Zinterpretuj intencję użytkownika (domyślnie `status`, gdy nie podano argumentu):
   - brak argumentu / `status` → `herdr-vibe-coder.sh status`
   - `start` / `ensure` → `herdr-vibe-coder.sh ensure`
   - `fresh` / `reset` → `herdr-vibe-coder.sh ensure --fresh`
   - `read [N]` → `herdr-vibe-coder.sh read --lines <N lub 120>`
   - `wait` → `herdr-vibe-coder.sh wait` (`WaitMsBeforeAsync: 10000`, `NotificationTimeoutSeconds: 600`)
   - `stop` / `close` → `herdr-vibe-coder.sh stop`
   - `config` → `herdr-vibe-coder.sh print-config` (podgląd komendy startowej i wygenerowanego `VIBE_HOME`: `config.toml`, profil agenta, `hooks.toml`)
3. Zwróć użytkownikowi zwięzły raport ze stanu panelu (`pane_id`, `coder_name`, `model`, `thinking`, `state`, `vibe_running`) i przypomnij, że katalog roboczy stanu (`state_dir`) żyje w `/tmp/kombain-herdr-vibe-<uid>-<ws>/` i można go usunąć po zamknięciu panelu.

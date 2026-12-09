---
name: herdr-vibe-code
description: Deleguje już uzgodniony plan lub zadanie z bieżącej rozmowy (np. po /plan) do kodera Mistral Vibe (DeepSeek V4.1-Flash-1017 high) w Herdr, a następnie uruchamia verify.sh i Reviewer.
---

Wydeleguj bieżące, uzgodnione z użytkownikiem zadanie lub plan do kodera **Mistral Vibe (`deepseek-v4-1-flash-1017 --thinking high`)** w panelu Herdr, a następnie przeprowadź pełną weryfikację i review po stronie **Gemini 4 Neon (High)**:

1. **Guard:** sprawdź `test "${HERDR_ENV:-}" = 1`. Jeśli nie działasz w Herdr, poinformuj użytkownika i zatrzymaj się.
2. **Start/użycie panelu kodera:**
   - Dla nowego zadania uruchom `.agents/plugins/kombain-herdr-vibe/scripts/herdr-vibe-coder.sh ensure --fresh`.
   - Jeśli użytkownik wyraźnie poprosi o kontynuację bieżącej sesji kodera — użyj `ensure` bez `--fresh`.
3. **Spakowanie briefu:** zbierz uzgodniony zakres, listę plików, kryteria akceptacji, plan testów oraz uwagi z bieżącej konwersacji (lub z argumentu `/herdr-vibe-code`) w konkretny plik `<state_dir>/brief-$(date +%s).md` (nigdy w repozytorium).
4. **Wykonanie:** wyślij brief przez `prompt --brief-file <ścieżka>` (`WaitMsBeforeAsync: 10000`, `NotificationTimeoutSeconds: 600`; obsługa kodów `0`/`10`/`11`/`12` wg `rules/AGENTS.md`).
5. **Weryfikacja i Review (Neon 4 High ↔ Vibe):**
   - Odczytaj skrót z `herdr-vibe-coder.sh read --lines 160` oraz `git status --short` + `git diff --stat HEAD`.
   - Jeśli zadanie pochodzi z kolejki lub zamyka `DR-N`, zaktualizuj `docs/plans.md`, `docs/STATUS.md`, `docs/dlugi_i_ryzyka.md`.
   - Uruchom `bash scripts/verify.sh` (oraz `bash scripts/db-test.sh`, gdy dotknięto `packages/db/` / `persist.ts`; max 3 próby repair przez tę samą sesję kodera).
   - Uruchom `invoke_subagent(TypeName: "reviewer", Model: "inherit", ...)` w zamkniętej pętli (Runda 1..3; uwagi `Request changes` odsyłaj plikiem `<state_dir>/review-rX.md`).
6. **Finalizacja:** po `Approve` dopisz ewentualne nowe `DR-N` do `docs/dlugi_i_ryzyka.md`, zaktualizuj `final-report.md` wg `.agents/templates/final-report.md` i wykonaj 1 Conventional Commit + `git push origin` (chyba że użytkownik poprosi o pozostawienie zmian bez commita).

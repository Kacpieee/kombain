---
name: next
description: Wykonuje najwyższy plan TERAZ z docs/plans.md w pełnej zamkniętej pętli w Mistral Vibe (verify.sh ↔ reviewer → final-report → commit → push).
---

Wykonaj kolejny (najwyższy) plan z sekcji `TERAZ` w `docs/plans.md` ściśle według `.agents/workflows/atomic-task.md`:

1. **Bootstrap:** przeczytaj `AGENTS.md` → `docs/STATUS.md` → `docs/plans.md` → `git log -10` + `git status`.
   - Jeśli sekcja `TERAZ` jest pusta (i nie podano zadania) — poinformuj Architekta i zatrzymaj się.
   - Jeśli najwyższa pozycja `TERAZ` to `OPS (użytkownik, VPS)` (wymaga SSH po stronie użytkownika) — zgłoś status i poproś o kolejny task kodowy.
2. **Klasyfikacja `[FAST]` vs `[CORE]`:**
   - Dla `[CORE]` (DB, prompty, LLM/review/factcheck/research, CLI, notify, `sources`, R2, cron, sekrety, upgrade Astro major, bot VPS): najpierw wywołaj subagenta `shaper` przez `agents.spawn` (`config_name: "shaper"`). Przy blokerze DDL/API/Scope zatrzymaj się i zapytaj Architekta.
   - Dla `[FAST]` (Astro UI/CSS/copy/`directus.ts` read): pomiń `shaper`.
3. **Mini-brief:** przygotuj mini-brief wg `.agents/templates/task-prompt.md`.
4. **Implementacja i dokumentacja:** wdrożenie + testy `vitest` (bez żywych wywołań API; przy DB również `bash scripts/db-test.sh`), aktualizacja `docs/plans.md`, `docs/STATUS.md` oraz usunięcie naprawionych `DR-N` z `docs/dlugi_i_ryzyka.md`.
5. **Zamknięta pętla (max 3 rundy):**
   - `bash scripts/verify.sh` (`exit 0`, repair max 3 → przy 4. failu STOP + `.agents/templates/escalation.md`).
   - Po `exit 0` wywołaj `agents.spawn` (`config_name: "reviewer"`) z mini-briefem, numerem rundy (`Runda 1/3..3/3`) i listą uwag z poprzedniej rundy.
   - Każda poprawka kodu wymaga ponownego `bash scripts/verify.sh` (`exit 0`) i kolejnej rundy `reviewer`.
6. **Finalizacja:** po `Approve` dopisz ewentualne nowe `DR-N` do `docs/dlugi_i_ryzyka.md`, sprawdź `.agents/checklists/pre-commit.md`, zaktualizuj `final-report.md`, zrób 1 Conventional Commit i `git push origin`.

---
name: herdr-vibe-core
description: Pełna pętla Mix Herdr+Vibe w trybie [CORE] — Neon 4 High robi Shaper Pre-Mortem, plan, verify.sh/db-test.sh i Reviewer, a Vibe DeepSeek High koduje.
---

Wykonaj zadanie podane przez użytkownika (lub najwyższy kodowy plan `TERAZ` z `docs/plans.md`) w rygorystycznym trybie **Mix Herdr + Vibe (`[CORE]`)** zgodnie z `.agents/plugins/kombain-herdr-vibe/rules/AGENTS.md`:

1. **Guard i Bootstrap (Neon 4 High):** sprawdź `test "${HERDR_ENV:-}" = 1`, przeczytaj `AGENTS.md` → `docs/STATUS.md` → `docs/plans.md` → `git log -10` + `git status`.
2. **Shaper & Pre-Mortem (Neon 4 High):** obowiązkowo uruchom `invoke_subagent(TypeName: "shaper", Model: "inherit", ...)`. Przy blokerze DDL/API/cache lub decyzji `TERAZ vs KIEDYŚ` zatrzymaj się i zapytaj Architekta.
3. **Mini-brief `[CORE]`:** przygotuj szczegółowy brief z wnioskami z Pre-Mortem i planem TDD (`vitest` na mockach bez żywych wywołań sieci/API; przy DB także wymóg przejścia `scripts/db-test.sh`).
4. **Kodowanie (Vibe · DeepSeek V4.1-Flash-1017 High):** uruchom `herdr-vibe-coder.sh ensure --fresh`, zapisz brief w `<state_dir>/brief-$(date +%s).md` i wywołaj `prompt --brief-file ...` (`WaitMsBeforeAsync: 10000`, `NotificationTimeoutSeconds: 600`).
5. **Weryfikacja i Review (Neon 4 High ↔ Vibe):** odczytaj raport (`read --lines 160`), zaktualizuj `docs/plans.md`/`docs/STATUS.md`/zamykane `DR-N`, uruchom `bash scripts/verify.sh` (oraz `bash scripts/db-test.sh` przy zmianach DB; repair max 3 w tej samej sesji kodera) i zamknij pętlę `invoke_subagent(TypeName: "reviewer", Model: "inherit", ...)` (Runda 1..3 aż do `Approve`).
6. **Finalizacja:** dopisz nowe istotne `DR-N`, sprawdź `.agents/checklists/pre-commit.md`, zaktualizuj `final-report.md`, wykonaj 1 Conventional Commit i `git push origin`.

---
name: core
description: Wykonuje zadanie (lub najwyższy plan TERAZ z docs/plans.md) w pełnym rygorze [CORE] — Shaper Pre-Mortem, TDD, testy PG/mocki LLM i zamknięta pętla.
---

Wykonaj zadanie podane przez użytkownika (lub — jeśli nie podano zadania — najwyższy kodowy plan `TERAZ` z `docs/plans.md`) w rygorystycznym trybie **`[CORE]`** zgodnie z `.agents/workflows/atomic-task.md`:

1. Bootstrap: przeczytaj `AGENTS.md` → `docs/STATUS.md` → `docs/plans.md` → `git log -10` + `git status`.
2. Najpierw uruchom subagenta `invoke_subagent(TypeName: "shaper", ...)` dla analizy UX/Web Check + Pre-Mortem (`.agents/roles/shaper.md`). Jeśli pojawi się bloker DDL/API/cache lub decyzja `TERAZ vs KIEDYŚ` — zatrzymaj się i zapytaj Architekta (`ask_question` lub wprost).
3. Napisz mini-brief (`Tryb: [CORE]`) wg `.agents/templates/task-prompt.md` uwzględniający wnioski z Pre-Mortem.
4. Zastosuj pełne TDD: najpierw testy `vitest` (bez żywych wywołań sieci/API; przy zmianach w `packages/db/` lub `persist.ts` także `bash scripts/db-test.sh`), potem implementacja.
5. Zaktualizuj `docs/plans.md` i `docs/STATUS.md` (gdy zadanie z kolejki) oraz usuń naprawione wpisy `DR-N` z `docs/dlugi_i_ryzyka.md`.
6. Przejdź zamkniętą pętlę `bash scripts/verify.sh` (`exit 0`, repair max 3) ↔ `invoke_subagent(TypeName: "reviewer", ...)` aż do werdyktu `Approve` (max 3 rundy).
7. Dopisz nowe istotne uwagi nieblokujące z Reviewera do `docs/dlugi_i_ryzyka.md` (szablon `DR-N`), sprawdź `.agents/checklists/pre-commit.md`, zaktualizuj `final-report.md` wg `.agents/templates/final-report.md`, wykonaj 1 Conventional Commit i `git push origin`.

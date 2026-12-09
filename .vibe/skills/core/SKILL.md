---
name: core
description: Wykonuje zadanie w pełnym rygorze [CORE] w Mistral Vibe (Shaper Pre-Mortem, TDD, testy PG/mocki LLM i zamknięta pętla).
---

Wykonaj zadanie podane przez użytkownika (lub najwyższy kodowy plan `TERAZ` z `docs/plans.md`) w trybie **`[CORE]`** wg `.agents/workflows/atomic-task.md`:

1. Bootstrap: `AGENTS.md` → `docs/STATUS.md` → `docs/plans.md` → `git log -10` + `git status`.
2. Najpierw uruchom read-only subagenta `shaper` przez `agents.spawn` (`config_name: "shaper"`). Przy blokerze DDL/API/cache lub decyzji `TERAZ vs KIEDYŚ` — zatrzymaj się i zapytaj Architekta.
3. Napisz mini-brief (`Tryb: [CORE]`) wg `.agents/templates/task-prompt.md` uwzględniający wnioski z Pre-Mortem.
4. Stosuj TDD: najpierw testy `vitest` (bez żywych wywołań API; przy zmianach w `packages/db/` lub `persist.ts` także `bash scripts/db-test.sh`), potem implementacja.
5. Zaktualizuj `docs/plans.md`, `docs/STATUS.md` i usuń naprawione `DR-N` z `docs/dlugi_i_ryzyka.md`.
6. Zamknięta pętla: `bash scripts/verify.sh` (`exit 0`, repair max 3) ↔ `agents.spawn` (`config_name: "reviewer"`, Runda 1..3 aż do `Approve`).
7. Dopisz nowe istotne `DR-N` do `docs/dlugi_i_ryzyka.md`, sprawdź `.agents/checklists/pre-commit.md`, zaktualizuj `final-report.md`, wykonaj 1 Conventional Commit i `git push origin`.

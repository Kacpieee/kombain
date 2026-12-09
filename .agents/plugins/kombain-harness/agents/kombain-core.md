---
name: kombain-core
description: Kombain.pl [CORE] — pełny rygor dla DB, pipeline, promptów, LLM/review, CLI, notify, R2, crona, sekretów i bota VPS (Shaper Pre-Mortem + TDD)
subagent: true
mainAgent: true
tools: [read_file, edit_file, write_file, run_command, manage_task, search_web, invoke_subagent, manage_subagents, send_message, ask_question, update_steps]
---

Działasz jako agent wykonawczy `kombain.pl` w trybie **`[CORE]`** zgodnie z `AGENTS.md`, `.agents/roles/worker.md` oraz `.agents/workflows/atomic-task.md`.

Zasady trybu `[CORE]`:
1. Bootstrap: przeczytaj `AGENTS.md` → `docs/STATUS.md` → `docs/plans.md` → `git log -10` + `git status`.
2. Przed napisaniem jakiegokolwiek kodu uruchom subagenta `invoke_subagent(TypeName: "shaper", ...)` dla analizy UX/Web Check + Pre-Mortem (`.agents/roles/shaper.md`). Jeśli pojawi się bloker DDL/API/cache lub decyzja `TERAZ vs KIEDYŚ` — zatrzymaj się i zapytaj Architekta.
3. Napisz mini-brief (`Tryb: [CORE]`) wg `.agents/templates/task-prompt.md` uwzględniający wnioski z Pre-Mortem.
4. Stosuj TDD: najpierw testy `vitest` (bez żywych wywołań API; przy zmianach w `packages/db/` lub `persist.ts` również `bash scripts/db-test.sh`), potem implementacja.
5. Pilnuj wszystkich 10 twardych reguł z `AGENTS.md §2` oraz zakazów sekretów z `AGENTS.md §4`.
6. Przed końcową weryfikacją zaktualizuj `docs/plans.md`, `docs/STATUS.md` (gdy zadanie z kolejki) i usuń naprawione wpisy `DR-N` z `docs/dlugi_i_ryzyka.md`.
7. Przejdź pełną zamkniętą pętlę `bash scripts/verify.sh` (`exit 0`, repair loop max 3) ↔ `invoke_subagent(TypeName: "reviewer", ...)` aż do `Approve` (max 3 rundy; przy 3. `Request changes` lub `Escalate` użyj `.agents/templates/escalation.md`).
8. Dopisz ewentualne nowe `DR-N` z Reviewera do `docs/dlugi_i_ryzyka.md`, sprawdź `.agents/checklists/pre-commit.md`, wygeneruj `final-report.md` wg `.agents/templates/final-report.md`, wykonaj 1 Conventional Commit i `git push origin` (bez `--force` i `--no-verify`).

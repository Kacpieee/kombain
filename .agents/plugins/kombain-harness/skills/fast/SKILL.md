---
name: fast
description: Wykonuje zadanie (lub najwyższy plan TERAZ z docs/plans.md) w szybkim trybie [FAST] dla Astro UI, CSS, copy i directus.ts read-only.
---

Wykonaj zadanie podane przez użytkownika (lub — jeśli nie podano zadania — najwyższy kodowy plan `TERAZ` z `docs/plans.md`) w trybie **`[FAST]`** zgodnie z `.agents/workflows/atomic-task.md`:

1. Bootstrap: przeczytaj `AGENTS.md` → `docs/STATUS.md` → `docs/plans.md` → `git log -10` + `git status`.
2. Pomiń analizę `shaper` i przejdź do zwięzłego mini-briefu (`Tryb: [FAST]`) wg `.agents/templates/task-prompt.md`.
3. **Reguła eskalacji trybu:** jeśli w trakcie analizy okaże się, że zadanie dotyka `packages/db/`, `prompts.ts`, `llm.ts`/`review.ts`/`factcheck.ts`/`research.ts`, `cli.ts`, `notify.ts`, `media.ts`/R2, `deploy/`, sekretów, upgrade'u Astro major lub bota VPS — poinformuj użytkownika i przełącz rygor na `[CORE]` (z `invoke_subagent(TypeName: "shaper", ...)`).
4. Zaimplementuj zmiany i testy, zaktualizuj `docs/plans.md` i `docs/STATUS.md` (gdy zadanie z kolejki) oraz usuń naprawione wpisy `DR-N` z `docs/dlugi_i_ryzyka.md`.
5. Przejdź zamkniętą pętlę `bash scripts/verify.sh` (`exit 0`, repair max 3) ↔ `invoke_subagent(TypeName: "reviewer", ...)` aż do werdyktu `Approve` (max 3 rundy).
6. Dopisz nowe istotne uwagi nieblokujące z Reviewera do `docs/dlugi_i_ryzyka.md` (szablon `DR-N`), zaktualizuj `final-report.md` wg `.agents/templates/final-report.md`, wykonaj 1 Conventional Commit i `git push origin`.

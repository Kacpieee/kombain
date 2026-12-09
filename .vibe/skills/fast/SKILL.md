---
name: fast
description: Wykonuje zadanie w szybkim trybie [FAST] w Mistral Vibe (Astro UI, CSS, copy, directus.ts read-only).
---

Wykonaj zadanie podane przez użytkownika (lub najwyższy kodowy plan `TERAZ` z `docs/plans.md`) w trybie **`[FAST]`** wg `.agents/workflows/atomic-task.md`:

1. Bootstrap: `AGENTS.md` → `docs/STATUS.md` → `docs/plans.md` → `git log -10` + `git status`.
2. Pomiń `shaper`, napisz zwięzły mini-brief (`Tryb: [FAST]`) wg `.agents/templates/task-prompt.md`.
3. **Auto-eskalacja:** jeśli zadanie dotyka `packages/db/`, `prompts.ts`, `llm.ts`/`review.ts`/`factcheck.ts`/`research.ts`, `cli.ts`, `notify.ts`, `media.ts`/R2, `deploy/`, sekretów, upgrade'u Astro major lub bota VPS — poinformuj użytkownika i przełącz na `[CORE]` (`agents.spawn` z `config_name: "shaper"`).
4. Zaimplementuj kod i testy, zaktualizuj `docs/plans.md`, `docs/STATUS.md` i usuń naprawione `DR-N` z `docs/dlugi_i_ryzyka.md`.
5. Zamknięta pętla: `bash scripts/verify.sh` (`exit 0`, repair max 3) ↔ `agents.spawn` (`config_name: "reviewer"`, Runda 1..3 aż do `Approve`).
6. Dopisz nowe istotne `DR-N` do `docs/dlugi_i_ryzyka.md`, zaktualizuj `final-report.md`, wykonaj 1 Conventional Commit i `git push origin`.

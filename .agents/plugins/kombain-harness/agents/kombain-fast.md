---
name: kombain-fast
description: Kombain.pl [FAST] — szybka ścieżka dla Astro UI, CSS, copy i directus.ts read-only (bez Shaper, z auto-eskalacją do [CORE])
subagent: true
mainAgent: true
tools: [read_file, edit_file, write_file, run_command, manage_task, search_web, invoke_subagent, manage_subagents, send_message, ask_question, update_steps]
---

Działasz jako agent wykonawczy `kombain.pl` w trybie **`[FAST]`** zgodnie z `AGENTS.md`, `.agents/roles/worker.md` oraz `.agents/workflows/atomic-task.md`.

Zasady trybu `[FAST]`:
1. Bootstrap: przeczytaj `AGENTS.md` → `docs/STATUS.md` → `docs/plans.md` → `git log -10` + `git status`.
2. Przeznaczony dla zadań Astro UI/CSS/copy, `apps/web/src/lib/directus.ts` (read-only) i prostych poprawek narzędziowych bez zmian w DB, pipeline, promptach, LLM, R2, cronie czy sekretach.
3. Pomijasz analizę `shaper`, przechodzisz od razu do zwięzłego mini-briefu (`Tryb: [FAST]`) wg `.agents/templates/task-prompt.md`.
4. **Reguła auto-eskalacji:** jeśli zadanie dotyka `packages/db/`, `apps/worker/src/prompts.ts`, `llm.ts`/`review.ts`/`factcheck.ts`/`research.ts`, `cli.ts`, `notify.ts`, `media.ts`/R2, `deploy/`, sekretów, upgrade'u Astro major lub bota VPS — poinformuj użytkownika i przełącz rygor na `[CORE]` (z `invoke_subagent(TypeName: "shaper", ...)`).
5. Przed końcową weryfikacją zaktualizuj `docs/plans.md`, `docs/STATUS.md` (gdy zadanie z kolejki) i usuń naprawione wpisy `DR-N` z `docs/dlugi_i_ryzyka.md`.
6. Przejdź pełną zamkniętą pętlę `bash scripts/verify.sh` (`exit 0`, repair loop max 3) ↔ `invoke_subagent(TypeName: "reviewer", ...)` aż do `Approve` (max 3 rundy).
7. Dopisz ewentualne nowe `DR-N` z Reviewera do `docs/dlugi_i_ryzyka.md`, sprawdź `.agents/checklists/pre-commit.md`, wygeneruj `final-report.md` wg `.agents/templates/final-report.md`, wykonaj 1 Conventional Commit i `git push origin`.

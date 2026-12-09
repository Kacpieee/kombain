---
name: next
description: Wykonuje najwyższy plan TERAZ z docs/plans.md w pełnej zamkniętej pętli (verify.sh ↔ reviewer → final-report → commit → push).
---

Wykonaj kolejny (najwyższy) plan z sekcji `TERAZ` w `docs/plans.md` ściśle według `.agents/workflows/atomic-task.md`:

1. **Bootstrap:** przeczytaj `AGENTS.md` → `docs/STATUS.md` → `docs/plans.md` → `git log -10` + `git status`.
   - Jeśli sekcja `TERAZ` jest pusta (i nie podano zadania przy `/next`) — poinformuj Architekta i zatrzymaj się.
   - Jeśli najwyższa pozycja `TERAZ` jest oznaczona `OPS (użytkownik, VPS)` (wymaga SSH po stronie użytkownika) i użytkownik nie podał innego zadania — zgłoś status i poproś Architekta o wskazanie kolejnego taska kodowego.
2. **Klasyfikacja `[FAST]` vs `[CORE]`:**
   - Jeśli zadanie dotyczy `packages/db/`, `apps/worker/src/prompts.ts`, `llm.ts`/`review.ts`/`factcheck.ts`/`research.ts`, `cli.ts`, `notify.ts`, `sources`, `media.ts`/R2, `deploy/`, crona, sekretów, upgrade'u Astro major lub bota VPS (`[CORE]`), najpierw wywołaj `invoke_subagent(TypeName: "shaper", ...)` z opisem zadania. Przy blokerze DDL/API/Scope zatrzymaj się i zapytaj Architekta (`ask_question` lub wprost).
   - Dla zadań Astro UI/CSS/copy/`directus.ts` read (`[FAST]`) pomiń `shaper`.
3. **Mini-brief:** przygotuj mini-brief wg `.agents/templates/task-prompt.md`.
4. **Implementacja i dokumentacja:** wdrożenie (TDD dla logiki domenowej, parserów, SQL, review i `directus.ts`, bez żywych wywołań API w testach), aktualizacja `docs/plans.md` (usuń wdrożony plan), `docs/STATUS.md` (1 linijka w `Działa`) oraz — jeśli task naprawił wpis `DR-N` w `docs/dlugi_i_ryzyka.md` — usunięcie tego wpisu.
5. **Zamknięta pętla weryfikacji (max 3 rundy):**
   - Uruchom `bash scripts/verify.sh` (oraz `bash scripts/db-test.sh` przy zmianach w `packages/db/` / `persist.ts`; repair loop max 3 próby → przy 4. failu STOP + `.agents/templates/escalation.md`).
   - Po zielonym `scripts/verify.sh` (`exit 0`) wywołaj `invoke_subagent(TypeName: "reviewer", ...)` z mini-briefem, numerem rundy (`Runda 1/3`, `2/3` lub `3/3`) i uwagami z poprzedniej rundy.
   - Każda poprawka kodu wymaga ponownego `bash scripts/verify.sh` (`exit 0`) i kolejnej rundy `reviewer`.
6. **Finalizacja:** jeśli Reviewer w `Approve` zgłosił nowe istotne długi/ryzyka nieblokujące, dopisz je (szablon `DR-N`) do `docs/dlugi_i_ryzyka.md`; przejdź checklistę `.agents/checklists/pre-commit.md`, zaktualizuj `final-report.md` wg `.agents/templates/final-report.md`, wykonaj 1 Conventional Commit i `git push origin`.

Zastosuj powyższą procedurę również do ewentualnych dodatkowych wskazówek podanych przez użytkownika przy `/next`.

# Prompt taska (brief wykonawczy — wymagany przed implementacją)

1. Przeczytaj `AGENTS.md` → `docs/STATUS.md` → `docs/plans.md` (najwyższy `TERAZ`) → `git log -10` + `git status`.
2. Przeczytaj spec wg potrzeby: `Dokumentacja Techniczna Projektu kombain.pl.md`, `Stary workflow - baza/*.txt`, `deploy/README.md`.
3. Określ tryb: `[FAST]` (Astro UI/CSS/copy/`directus.ts` read) lub `[CORE]` (DB/queries/prompty/LLM/review/CLI/notify/sources/R2/cron/sekrety/bot VPS). Dla `[CORE]` wykonaj analizę wg `.agents/roles/shaper.md`.
4. Napisz mini-brief i trzymaj się go (bez wychodzenia poza scope):

```markdown
## Cel i Tryb
- Tryb: [FAST | CORE]
- Cel (1-2 zdania): co i po co.

## Kontekst
Pliki / moduły / branch.

## Scope
- ...

## Out of scope (nie ruszać)
- ...

## Kryteria akceptacji i wnioski Pre-Mortem (mierzalne)
- ...

## Plan testów
- unit/vitest (bez żywych wywołań API) + `scripts/db-test.sh` (gdy DB) + `npm run build --workspace @kombain/web` (gdy Web).

## Ryzyka
- ...

## DoD
- `docs/plans.md`, `docs/STATUS.md` (i ewentualnie zamykane `DR-N` w `docs/dlugi_i_ryzyka.md`) zaktualizowane, `bash scripts/verify.sh` zielone, ostatnia runda Reviewera = `Approve`, brak zmian poza scope.
```

5. Zrób tylko ten plan (TDD dla parserów, slugify, walidatorów Zod, zapytań SQL i logiki review/persist). Zaktualizuj `docs/plans.md` (usuń wdrożony) i `docs/STATUS.md` (1 linijka w `Działa`).
6. Zamknięta pętla: `[scripts/verify.sh (repair max 3) → Reviewer]` powtarzana po każdej poprawce aż do `Approve` (max 3 rundy, inaczej `.agents/templates/escalation.md`) → opcjonalne nowe `DR-N` → `.agents/templates/final-report.md` → 1 Conventional Commit → `git push origin`.

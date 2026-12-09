# Kombain.pl Antigravity Harness (standalone)

Ten plugin dostosowuje workflow z `AGENTS.md` i `.agents/` do natywnych mechanizmów Antigravity (`agy`), bez naruszania `.opencode/`, `.vibe/` ani pluginu Herdr (`kombain-herdr-vibe`).

## Mapowanie ról i narzędzi w Antigravity

- **Subagent `Reviewer` (`AGENTS.md` §6, `.agents/roles/reviewer.md`):**
  Po zielonym `bash scripts/verify.sh` (`exit 0`) wywołaj `invoke_subagent` z `TypeName: "reviewer"`. Przekaż mini-brief, numer rundy (`Runda 1/3`, `2/3` lub `3/3`) oraz — dla rund 2 i 3 — listę problemów z poprzedniej rundy.
- **Subagent `Shaper` (`.agents/roles/shaper.md`):**
  Przed kodowaniem zadania `[CORE]` (DB DDL, `packages/db/`, prompty, `llm.ts`/`review.ts`/`factcheck.ts`/`research.ts`, `cli.ts`, `notify.ts`, `sources`, `media.ts`/R2, cron, sekrety, upgrade Astro major, bot VPS) wywołaj `invoke_subagent` z `TypeName: "shaper"`. Przy blokerze decyzyjnym zatrzymaj się i użyj `ask_question` (lub zapytaj Architekta wprost).
- **Eksploracja read-only:**
  Do szerokiego przeszukiwania kodu lub dokumentacji używaj wbudowanego subagenta `research`.
- **Agenci główni (`agy --agent <nazwa>`):**
  - `kombain-fast` — wymusza tryb `[FAST]` (z auto-eskalacją do `[CORE]`)
  - `kombain-core` — wymusza tryb `[CORE]` (Shaper Pre-Mortem + TDD)
- **Komendy slash (skille):**
  `/pomoc`, `/next`, `/fast`, `/core`, `/shape`, `/review`, `/verify`, `/verify-db`.

## Zasady nienaruszalności

- Nie usuwaj ani nie modyfikuj `.opencode/`, `.vibe/` ani `.agents/AGENTS.md` (symlink do `../AGENTS.md`) podczas zadań domenowych.
- Nie otwieraj ani nie kopiuj z `Harness-base/` ani `kombain pliki/` podczas codziennych zadań domenowych.
- Kanoniczne role, workflow, szablony i checklista znajdują się w `.agents/roles/`, `.agents/workflows/atomic-task.md`, `.agents/templates/` i `.agents/checklists/pre-commit.md`.

## Rejestr długów technicznych i ryzyk (`docs/dlugi_i_ryzyka.md`)

- **Dopisywanie po `Approve` Reviewera:** jeśli Reviewer w sekcji `3. Uwagi nieblokujące / Ryzyka do raportu` wskazał nowy, istotny dług techniczny lub ryzyko poza bieżącym scope (jeszcze nieobecne w `docs/dlugi_i_ryzyka.md`), dopisz je w pełnym szablonie `DR-N` przed commitem (wyjątek dokumentacyjny: zmiana wyłącznie `docs/dlugi_i_ryzyka.md` po `Approve` nie wymaga kolejnej rundy `verify.sh`/Reviewera).
- **Zamykanie po naprawie:** gdy zadanie naprawi wpis `DR-N`, usuń go w całości z `docs/dlugi_i_ryzyka.md` i odnotuj w `docs/STATUS.md` → `Działa` jeszcze przed końcowym `scripts/verify.sh` i `Reviewer`em.

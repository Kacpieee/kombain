# Pętla atomowego zadania — `kombain.pl`

0. **Bootstrap nowego okna (ZAWSZE):** `AGENTS.md` → `docs/STATUS.md` → `docs/plans.md` → `git log -10` + `git status` → dopiero plan. Nie otwieraj `Harness-base/` ani `kombain pliki/` przy codziennych zadaniach domenowych.
1. **Źródło taska:** `docs/plans.md` → najwyższy `TERAZ`. `KIEDYŚ` nie istnieje dla wykonawcy. Brief architekta z czatu tylko gdy użytkownik wprost tak mówi.
   - Jeśli najwyższa pozycja `TERAZ` jest oznaczona `OPS (użytkownik, VPS)` (wymaga SSH po stronie użytkownika), nie wykonuj jej lokalnie — zgłoś status i poproś architekta o kolejny task kodowy.
2. **Jeden plan na raz:** nie skacz między planami.
3. **Bramka pomysłów:** nowy pomysł architekta bez werdyktu → MUSISZ dopytać `TERAZ vs KIEDYŚ` zanim wpiszesz go do `docs/plans.md`. Zakaz domyślania się.
4. **Klasyfikacja `[FAST]` vs `[CORE]`** *(dawne `[SAFE]` vs `[CRITICAL]`)*:
   - **`[CORE]`** (DB DDL, `packages/db/`, prompty `prompts.ts`, `llm.ts`/`review.ts`/`factcheck.ts`/`research.ts`, `cli.ts`, `notify.ts`, tabela `sources`, `media.ts`/R2, cron, sekrety, upgrade Astro major, przyszły bot 24/7 VPS) → wykonaj analizę ryzyka wg `.agents/roles/shaper.md` (przy blokerze decyzyjnym zatrzymaj się i zapytaj architekta).
   - **`[FAST]`** (Astro UI, CSS, copy, `directus.ts` read-only, proste poprawki narzędziowe) → przejdź od razu do kroku 5.
5. **Mini-brief:** napisz mini-brief wg `.agents/templates/task-prompt.md` (cel / tryb `[FAST]` lub `[CORE]` / scope / out-of-scope / kryteria akceptacji / plan testów / DoD). Bez briefu nie implementuj.
6. **Specyfikacja:** czytaj wskazane pliki (`Dokumentacja Techniczna Projektu kombain.pl.md`, `Stary workflow - baza/*.txt`, `deploy/README.md`, `apps/worker/src/prompts.ts`, …).
7. **TDD i testy:** dla parserów, slugify, walidatorów Zod, zapytań SQL, review/factcheck i `directus.ts` pisz testy jednostkowe bez wywołań sieci/API; dla zmian w `packages/db/` / `persist.ts` uruchamiaj testy PG 16 (`bash scripts/db-test.sh`).
8. **Implementacja i aktualizacja dokumentacji:** wdrożony plan ZNIKA z `docs/plans.md` w całości → 1 linijka trafia do `docs/STATUS.md` → `Działa`; jeśli task naprawił problem z `docs/dlugi_i_ryzyka.md` → usuń ten wpis `DR-N` i odnotuj naprawę w `docs/STATUS.md`.
9. **Zamknięta Pętla Weryfikacji i Review (CLOSED LOOP — max 3 rundy):**
   - **9a. Verify:** uruchom `bash scripts/verify.sh` (oraz `bash scripts/db-test.sh` przy zmianach w `packages/db/`). Przy failu wejdź w repair loop (`reproduce → minimal fix → regression test → rerun scripts/verify.sh`, max 3 próby → przy 4. failu **STOP** i zastosuj `.agents/templates/escalation.md`).
   - **9b. Reviewer (Faza 2):** dopiero gdy `scripts/verify.sh` zakończy się kodem `0`, uruchom subagenta read-only `reviewer` wg `.agents/roles/reviewer.md`, przekazując mini-brief, numer rundy (`Runda 1/3`, `2/3` lub `3/3`) oraz (dla rund 2 i 3) listę uwag z poprzedniej rundy.
   - **9c. Bramka decyzyjna po werdykcie Reviewera:**
     - `Approve` → jeśli Reviewer w sekcji `3. Uwagi nieblokujące / Ryzyka do raportu` wskazał nowe, realne długi techniczne lub ryzyka (jeszcze nieobecne w `docs/dlugi_i_ryzyka.md`), dopisz je (szablon `DR-N`) do `docs/dlugi_i_ryzyka.md` i przejdź do kroku 10.
     - `Request changes` (`Runda < 3`) → zaaplikuj wszystkie wymagane poprawki, zwiększ numer rundy i **BEZWZGLĘDNIE WRÓĆ DO KROKU 9a (`scripts/verify.sh` → ponowny `Reviewer`)**. Jakakolwiek edycja plików po uruchomieniu Reviewera (poza wyjątkiem dopisania nowych `DR-N` w `docs/dlugi_i_ryzyka.md` po `Approve`) unieważnia przegląd!
     - `Request changes` (`Runda 3/3`) lub `Escalate` → **STOP**. Zastosuj `.agents/templates/escalation.md`. Zakaz commitowania.
10. **Checklista i raport:** przejdź `.agents/checklists/pre-commit.md` + wygeneruj `final-report.md` wg `.agents/templates/final-report.md` (z pełnym śladem wszystkich rund Reviewera, ostatnim werdyktem `Approve` i ID dopisanych/usuniętych `DR-N`).
11. **Commit i push:** 1 Conventional Commit (`1 task = 1 commit`) + `git push origin`. Zero edycji plików między `Approve` a `git commit` (z jedynym wyjątkiem dokumentacyjnym: dopisanie nowych `DR-N` w `docs/dlugi_i_ryzyka.md` po `Approve`).
12. **Stop.** Nie bierz kolejnego taska w tym samym commicie.

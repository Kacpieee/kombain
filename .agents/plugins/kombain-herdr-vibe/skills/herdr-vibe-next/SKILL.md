---
name: herdr-vibe-next
description: Wykonuje najwyższy plan TERAZ z docs/plans.md w trybie Mix Herdr+Vibe — Gemini 4 Neon (High) planuje, weryfikuje i reviewuje, a Mistral Vibe (DeepSeek V4.1-Flash-1017 high) koduje.
---

Wykonaj kolejny (najwyższy) plan z sekcji `TERAZ` w `docs/plans.md` (lub zadanie podane przy `/herdr-vibe-next`) w trybie **Mix Herdr + Vibe** zgodnie z `.agents/workflows/atomic-task.md` oraz `.agents/plugins/kombain-herdr-vibe/rules/AGENTS.md`:

## Faza 0: Strażnik Herdr i Bootstrap (Gemini 4 Neon High)
1. Zweryfikuj środowisko Herdr (`test "${HERDR_ENV:-}" = 1`). Jeśli nie działasz wewnątrz Herdr — poinformuj użytkownika i zatrzymaj się.
2. Przeczytaj `AGENTS.md` → `docs/STATUS.md` → `docs/plans.md` → `git log -10` + `git status`.
   - Jeśli sekcja `TERAZ` jest pusta (i brak dodatkowego zadania), poinformuj Architekta i zatrzymaj się.
   - Jeśli najwyższa pozycja `TERAZ` to `OPS (użytkownik, VPS)` i użytkownik nie podał innego zadania — zgłoś status i poproś o kolejny task kodowy.

## Faza 1: Klasyfikacja, Shaping i Planowanie (Gemini 4 Neon High)
3. Sklasyfikuj zadanie jako `[FAST]` lub `[CORE]`:
   - Dla `[CORE]` (`packages/db/`, `prompts.ts`, `llm.ts`/`review.ts`/`factcheck.ts`/`research.ts`, `cli.ts`, `notify.ts`, `sources`, `media.ts`/R2, `deploy/`, cron, sekrety, upgrade Astro major, bot VPS): wywołaj `invoke_subagent(TypeName: "shaper", Model: "inherit", ...)`. Przy blokerze DDL/API/cache/Scope (`TERAZ vs KIEDYŚ`) — zatrzymaj się i zapytaj Architekta.
   - Dla `[FAST]` (Astro UI/CSS/copy/`directus.ts` read): pomiń `shaper`.
4. Przygotuj szczegółowy mini-brief wg `.agents/templates/task-prompt.md` wzbogacony o plan techniczny (pliki do edycji/utworzenia, sygnatury/kontrakty, testy `vitest` bez żywych wywołań API, informację czy po stronie Orkiestratora wymagany będzie `scripts/db-test.sh`).

## Faza 2: Delegacja kodowania do Mistral Vibe (DeepSeek V4.1-Flash-1017 High)
5. Uruchom (lub zresetuj na świeżą sesję dla nowego taska) panel kodera — to również tworzy i zwraca katalog `state_dir` w `/tmp`:
   ```bash
   .agents/plugins/kombain-herdr-vibe/scripts/herdr-vibe-coder.sh ensure --fresh
   ```
6. Zapisz pełny brief delegacyjny do pliku `<state_dir>/brief-$(date +%s).md` (nigdy w repozytorium).
7. Wyślij brief przez plik i poczekaj na zakończenie tury kodera (`run_command` z `WaitMsBeforeAsync: 10000`, `NotificationTimeoutSeconds: 600` — bez pollingu):
   ```bash
   .agents/plugins/kombain-herdr-vibe/scripts/herdr-vibe-coder.sh prompt --brief-file <ścieżka_briefu>
   ```
8. Obsłuż wynik kodera:
   - `exit 0`: odczytaj raport kodera (`.agents/plugins/kombain-herdr-vibe/scripts/herdr-vibe-coder.sh read --lines 160`) oraz sprawdź `git status --short` i `git diff --stat HEAD`.
   - `exit 10` (`blocked`): pokaż użytkownikowi zrzut z wyjścia komendy i zapytaj, jak odpowiedzieć.
   - `exit 11` (`timeout`): sprawdź `status` i `read --lines 40`; jeśli koder nadal pracuje, kontynuuj przez `herdr-vibe-coder.sh wait` (nie dubluj promptu!).
   - `exit 12` (`stalled`): sprawdź `status` i `read` przed jakąkolwiek ponowną akcją.

## Faza 3: Dokumentacja, Autorytatywne `verify.sh` i Zamknięta Pętla Review (Gemini 4 Neon High)
9. Jeśli zadanie pochodzi z kolejki lub zamyka dług z `docs/dlugi_i_ryzyka.md`, **Ty (Gemini 4 Neon High)** zaktualizuj teraz `docs/plans.md` (usuń wdrożony plan), `docs/STATUS.md` (1 linijka w `Działa`) oraz usuń naprawiony wpis `DR-N`.
10. Uruchom autorytatywny `bash scripts/verify.sh` (oraz `bash scripts/db-test.sh`, jeśli zmieniono `packages/db/` lub `persist.ts`):
    - Przy błędzie zapisz log błędu i instrukcję naprawy do `<state_dir>/repair-<N>.md` i wyślij do **tej samej aktywnej sesji kodera** (`prompt --brief-file ...`, bez `--fresh`). Maksymalnie 3 próby repair; przy 4. failu STOP + `.agents/templates/escalation.md`.
11. Gdy `scripts/verify.sh` zakończy się kodem `0`, wywołaj `invoke_subagent(TypeName: "reviewer", Model: "inherit", ...)` z mini-briefem, numerem rundy (`Runda 1/3`, `2/3`, `3/3`) i listą uwag z poprzedniej rundy:
    - `Request changes` (`Runda < 3`) → zapisz uwagi blokujące (`plik:linia` + wymagana zmiana) do `<state_dir>/review-r<X>.md`, wyślij do **tej samej sesji kodera**, a po poprawce **WRÓĆ DO kroku 10**.
    - `Request changes` (`Runda 3/3`) lub `Escalate` → STOP + `.agents/templates/escalation.md` (zakaz commita).
    - `Approve` → przejdź do Fazy 4.

## Faza 4: Finalizacja (Gemini 4 Neon High)
12. Jeśli Reviewer w `Approve` zgłosił nowe istotne długi/ryzyka nieblokujące, dopisz je (szablon `DR-N`) do `docs/dlugi_i_ryzyka.md`.
13. Zweryfikuj `.agents/checklists/pre-commit.md`, zaktualizuj `final-report.md` wg `.agents/templates/final-report.md` (w `Summary` odnotuj tryb Mix: Gemini 4 Neon High + DeepSeek V4.1-Flash-1017 High), zrób `git add` wyłącznie plików taska, 1 Conventional Commit oraz `git push origin`.

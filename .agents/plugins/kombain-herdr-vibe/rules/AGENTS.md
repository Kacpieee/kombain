# Kombain.pl Herdr Bridge Vibe (`Gemini 4 Neon High` ↔ `Mistral Vibe · DeepSeek V4.1-Flash-1017 High`)

Ten plugin udostępnia izolowaną ścieżkę wieloagentową (Mix) w środowisku **Herdr** (`herdr` + `agy` + `vibe`), nie naruszając samodzielnych harnessów `.agents/plugins/kombain-harness/`, `.vibe/` ani `.opencode/`.

## Zakres aktywacji (zero kolizji)

- Reguły poniżej obowiązują **wyłącznie**, gdy użytkownik wywoła komendę `/herdr-vibe-*`, uruchomi agenta `herdr-vibe-lead` albo wprost poprosi o delegację kodowania do Mistral Vibe przez Herdr.
- Komendy z `kombain-harness` (`/next`, `/fast`, `/core`, `/shape`, `/review`, `/verify`, `/verify-db`, `/pomoc`) działają niezależnie wewnątrz Antigravity — bez uruchamiania panelu Vibe.

## Podział ról w trybie Mix (Herdr + Vibe)

| Rola | Środowisko i model | Odpowiedzialność |
|---|---|---|
| **Orkiestrator / Planista / Shaper / Reviewer** | Antigravity (`agy`), **Gemini 4 Neon (High)** | Bootstrap (`AGENTS.md` → `docs/STATUS.md` → `docs/plans.md` → `git log -10` + `git status`), klasyfikacja `[FAST]` vs `[CORE]`, analiza Shaper (`invoke_subagent(TypeName: "shaper", Model: "inherit")`), mini-brief + plan wdrożenia, sterowanie panelem kodera przez `.agents/plugins/kombain-herdr-vibe/scripts/herdr-vibe-coder.sh`, aktualizacja `docs/plans.md` / `docs/STATUS.md` / zamkniętych `DR-N`, autorytatywny `bash scripts/verify.sh` (oraz `scripts/db-test.sh` przy zmianach DB; licznik repair max 3), zamknięta pętla Review (`invoke_subagent(TypeName: "reviewer", Model: "inherit")`, Runda 1..3), dopisywanie nowych `DR-N`, `final-report.md`, `git commit`, `git push origin`. |
| **Koder wykonawczy** | Mistral Vibe TUI w sąsiednim panelu Herdr, **DeepSeek V4.1-Flash-1017 (`high`)** (`deepseek-v4-1-flash-1017 --thinking high`) | Implementacja kodu i testów wg mini-briefu, uruchamianie celowanych sprawdzeń (`npx tsc --noEmit`, `npx vitest run <pliki>`, `npm run build --workspace @kombain/web`), nanoszenie poprawek po `verify.sh` oraz rundach 1..3 Reviewera w ciągłej sesji taska. |

## Twarde zasady koordynacji Herdr

1. **Strażnik środowiska:** Zanim użyjesz `herdr-vibe-coder.sh`, upewnij się, że `HERDR_ENV=1`. Jeśli pracujesz poza Herdr — poinformuj użytkownika i zatrzymaj się.
2. **Delegacja przez plik w `/tmp` (zakaz wklejania długich briefów do TUI):** Pełny mini-brief, raport błędów z `scripts/verify.sh` oraz listę uwag z Reviewera zapisuj do pliku w katalogu roboczym `/tmp/kombain-herdr-vibe-${UID}-${HERDR_WORKSPACE_ID}/` (nigdy w drzewie repozytorium!) i przekazuj przez `herdr-vibe-coder.sh prompt --brief-file <ścieżka>`.
3. **Niezawodne czekanie bez pollingu:** Wywołuj `herdr-vibe-coder.sh prompt` i `herdr-vibe-coder.sh wait` przez `run_command` z `WaitMsBeforeAsync: 10000` oraz `NotificationTimeoutSeconds: 600`. Nie uruchamiaj pętli `sleep` ani pollingu — poczekaj na reaktywne powiadomienie.
4. **Obsługa kodów wyjścia `herdr-vibe-coder.sh`:**
   - `0` (`idle`/`done`): odczytaj raport kodera (`herdr-vibe-coder.sh read --lines 160`), sprawdź `git status --short` i `git diff --stat HEAD`.
   - `10` (`blocked`): pokaż użytkownikowi zrzut z wyjścia skryptu i zapytaj przed wysłaniem jakiejkolwiek odpowiedzi do panelu.
   - `11` (`timeout`): **nie wysyłaj ponownie promptu!** Sprawdź `herdr-vibe-coder.sh status` i `herdr-vibe-coder.sh read --lines 40`; jeśli koder nadal aktywnie pracuje, wywołaj `herdr-vibe-coder.sh wait`.
   - `12` (`stalled`): sprawdź `herdr-vibe-coder.sh status` i `herdr-vibe-coder.sh read --lines 40` przed podjęciem decyzji (nie dubluj promptu w ciemno).
5. **Czysta sesja per task, ciągła sesja per rundy poprawek:**
   - Na start nowego zadania używaj `herdr-vibe-coder.sh ensure --fresh`.
   - Podczas pętli repair (`verify.sh`) oraz rund 1..3 Reviewera w ramach tego samego zadania wysyłaj kolejne `prompt --brief-file` do **tej samej aktywnej sesji** (bez `--fresh`), aby Vibe zachował pełny kontekst zmian.
6. **Fallback subagentów:** Jeśli `kombain-harness` jest włączony (domyślnie), wywołuj `invoke_subagent(TypeName: "shaper", Model: "inherit", ...)` i `invoke_subagent(TypeName: "reviewer", Model: "inherit", ...)`. Jeśli plugin bazowy został wyłączony, zastosuj bezpośrednio procedury z `.agents/roles/shaper.md` oraz `.agents/roles/reviewer.md`.
7. **Nienaruszalność:** Nigdy nie modyfikuj `.agents/plugins/kombain-harness/`, `.vibe/`, `.opencode/` ani `.agents/AGENTS.md` podczas zadań domenowych.

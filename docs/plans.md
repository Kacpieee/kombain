# PLANS — jedyna kolejka kombain.pl (właściciel: architekt)

> Bootstrap: `AGENTS.md` → `docs/project.md` → `docs/STATUS.md` → ten plik → `git log -5` + `git status`.

## Zasady obsługi `plans.md`
- **`TERAZ`**: Aktywna kolejka realizacji. Orkiestrator / Builder wykonuje zadania **wyłącznie z tej sekcji** (najwyższy task, 1 naraz). Trzymaj `TERAZ` krótkie (max ~5 pozycji).
- **`NASTĘPNE`**: Zatwierdzony backlog na kolejne iteracje. **NIE implementuj** tych zadań bez jawnego polecenia Architekta.
- **`KIEDYŚ`**: Pomysły bez określonego terminu wdrożenia (nietykalne bez zmiany werdyktu).
- Nowy pomysł bez werdyktu → dopytaj `TERAZ` / `NASTĘPNE` / `KIEDYŚ`. Ukończony task znika stąd w całości → 1 linijka do `docs/STATUS.md` (w tym samym commicie).
- Pozycje oznaczone `OPS (użytkownik, VPS)` wykonuje użytkownik po SSH — agent ich nie uruchamia lokalnie; pyta o kolejny task kodowy.

## TERAZ (aktywna kolejka — od góry, jeden na raz)

- [ ] MEDIA-9 (`[FAST]`): podpis grafik AI (`Grafika wygenerowana z pomocą AI`) na stronie artykułu w warstwie prezentacji `apps/web` (`resolveHeroAttribution` dla okładki + `annotateArticleInlineMediaHtml` dla inline `<figure>` bez `data-media-kind="press"` i bez istniejącego `<figcaption>`); bez zmian DB, `Public API`, kart listingowych i `defaults/*.webp`.
- [ ] MEDIA-10 (`[CORE]`): przebudowa deterministycznych promptów obrazkowych w `apps/worker/src/services/media.ts` (usunięcie wycieku `techSummary.podmiot`, 1 fizycznie spójny motyw per kategoria, reguły geometrii/zakotwiczenia w polu, pozytywny opis bezmarkowych powierzchni bez triggerów logo) + jawny `data-media-kind="ai"` w `injectInlineImages()`.
- [ ] MEDIA-11 (`[CORE]`): lekki „Art Director” EN dla promptów obrazkowych na istniejącym `DECISION_PROVIDER` (`deepseek-flash` / rollback `gemini-3.1-flash-lite`) z walidacją Zod, timeoutem i deterministycznym fallbackiem na `MEDIA-10` (usuwa nazwy firm z polskich tytułów/akapitów i tłumaczy temat na 1 fizycznie spójną scenę po angielsku).
- [ ] OPS (użytkownik, VPS) MEDIA-OPS: sprawdzić rzeczywiste `IMAGE_PROVIDER`, `IMAGE_MODEL`, `FAL_IMAGE_MODEL` przez maskowane `check-env`, wdrożyć `MEDIA-10`/`MEDIA-11` (`release-worker.sh`) i wykonać test A/B na 2–3 problematycznych artykułach przed decyzją o ewentualnej rotacji modelu.
- [ ] OPS (użytkownik, VPS): po GREEN dla ścieżki ręcznej wdróż aktualnego workera przez `deploy/scripts/release-worker.sh`, wykonaj maskowane `check-env`, `run --dry-run --limit 1` i kontrolowany realny run z capem 1. Cron dopiero po proofie (wcześniejsze lokalne A/B: 11 runów, 5 published / 6 draft).

## NASTĘPNE (zatwierdzony backlog — nie ruszać bez jawnego polecenia)

- [ ] MEDIA-12 (`[CORE]`): warunkowa adaptacja payloadu `fal.run` (`image_size` vs `aspect_ratio` / opcjonalny `negative_prompt`) — dopiero jeśli po teście A/B i researchu Architekt wybierze model z innym schematem API.

## KIEDYŚ (pomysły bez terminu — nie ruszać bez zmiany werdyktu)

- [ ] MEDIA-QA (`[CORE]`): automatyczna bramka Vision QA (`gemini-3.1-flash-lite`, wykrywanie logo/watermarków/błędów fizycznych przed uploadem na R2 + max 1 retry → fallback na `defaults/*.webp`) — do rozważenia dopiero jeśli Wariant A + docelowy model nadal przepuszczą istotny odsetek wadliwych kadrów.

- [ ] MAIL-2: outbox/retry/idempotencja powiadomień formularza po MAIL-1B; wymaga osobnego planu, pre-mortem i werdyktu Architekta — `[CORE]`
- [ ] OPT: M2M alias „tags” w Directusie (edycja tagów w widoku artykułu) — `[FAST]`
- [ ] OPT: bramka R3 — wymóg encji nieliczbowej i ≥2 rdzenie spoza top-100 PL (FP) — `[FAST]`
- [ ] OPT: metryki R3 — `fetch_attempts/fetch_fail` — `[FAST]`
- [ ] OPT: indeks `article_tags(tag_id)` (przyszłe „artykuły po tagu”) — `[CORE]`
- [ ] OPT: dopracowanie stylu promptu Redaktora (eliminacja zachowawczych parafraz pod listami i spójne spolszczanie terminów typu „canola” w TL;DR) — `[CORE]`
- [ ] WEB: upgrade Astro 4 → Astro 5 + `@astrojs/cloudflare` (uzasadnienie: Astro 4 EOL; wymaga Pre-Mortem i testu regresji SSR/adaptera) — `[CORE]`
- [ ] WEB: dark mode (`prefers-color-scheme: dark`, podmiana tokenów `--color-*` razem z decyzją o marce) — `[FAST]`
- [ ] BOT: bot operacyjny 24/7 na VPS (ZeroClaw + Telegram) po dopracowaniu frontendu i workflow — rozmowa o harmonogramie publikacji, odkrywanie/zarządzanie źródłami i uruchamianie workflow wyłącznie przez deterministyczne CLI workera (`apps/worker/src/cli.ts`), z twardą allowlistą `TELEGRAM_CHAT_ID`, dziennym capem kosztów API i bez surowego SQL — `[CORE]`

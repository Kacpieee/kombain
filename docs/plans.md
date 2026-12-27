# PLANS — jedyna kolejka kombain.pl (właściciel: architekt)

> Bootstrap: `AGENTS.md` → `docs/project.md` → `docs/STATUS.md` → ten plik → `git log -5` + `git status`.

## Zasady obsługi `plans.md`
- **`TERAZ`**: Aktywna kolejka realizacji. Orkiestrator / Builder wykonuje zadania **wyłącznie z tej sekcji** (najwyższy task, 1 naraz). Trzymaj `TERAZ` krótkie (max ~5 pozycji).
- **`NASTĘPNE`**: Zatwierdzony backlog na kolejne iteracje. **NIE implementuj** tych zadań bez jawnego polecenia Architekta.
- **`KIEDYŚ`**: Pomysły bez określonego terminu wdrożenia (nietykalne bez zmiany werdyktu).
- Nowy pomysł bez werdyktu → dopytaj `TERAZ` / `NASTĘPNE` / `KIEDYŚ`. Ukończony task znika stąd w całości → 1 linijka do `docs/STATUS.md` (w tym samym commicie).
- Pozycje oznaczone `OPS (użytkownik, VPS)` wykonuje użytkownik po SSH — agent ich nie uruchamia lokalnie; pyta o kolejny task kodowy.

## TERAZ (aktywna kolejka — od góry, jeden na raz)

- [ ] MEDIA-7: deterministyczna synchronizacja źródeł zdjęć prasowych (`image_source_url` + `inline_media_meta[].source_page_url`) w `articles.external_refs` (`kind: "media"`, deduplikacja URL + ochrona wpisów redakcyjnych/ręcznych, prosta funkcja `formatPressMediaRefTitle`, pełny reconcile i sprzątanie we wszystkich 5 komendach CLI: `attach-media`, `attach-inline-media`, `remove-inline-media`, `generate-ai-media`, `regenerate-ai-media`) — `[CORE]`
- [ ] MEDIA-8: obsługa `kind: "media"` w `apps/web` (`directus.ts`: osobny budżet `MAX_MEDIA_EXTERNAL_REFS` obok `MAX_EXTERNAL_REFS = 6`, gwarantowana kolejność: najpierw źródła redakcyjne, `kind: "media"` zawsze na końcu, bez otwierania pól wewnętrznych w `Public API`; `ExternalRefsBox.astro`: badge `Zdjęcie prasowe`) — `[FAST]`
- [ ] OPS (użytkownik, VPS): po GREEN dla ścieżki ręcznej wdróż aktualnego workera przez `deploy/scripts/release-worker.sh`, wykonaj maskowane `check-env`, `run --dry-run --limit 1` i kontrolowany realny run z capem 1. Cron dopiero po proofie (wcześniejsze lokalne A/B: 11 runów, 5 published / 6 draft).

## NASTĘPNE (zatwierdzony backlog — nie ruszać bez jawnego polecenia)

*(brak)*

## KIEDYŚ (pomysły bez terminu — nie ruszać bez zmiany werdyktu)

- [ ] MAIL-2: outbox/retry/idempotencja powiadomień formularza po MAIL-1B; wymaga osobnego planu, pre-mortem i werdyktu Architekta — `[CORE]`
- [ ] OPT: M2M alias „tags” w Directusie (edycja tagów w widoku artykułu) — `[FAST]`
- [ ] OPT: bramka R3 — wymóg encji nieliczbowej i ≥2 rdzenie spoza top-100 PL (FP) — `[FAST]`
- [ ] OPT: metryki R3 — `fetch_attempts/fetch_fail` — `[FAST]`
- [ ] OPT: indeks `article_tags(tag_id)` (przyszłe „artykuły po tagu”) — `[CORE]`
- [ ] OPT: dopracowanie stylu promptu Redaktora (eliminacja zachowawczych parafraz pod listami i spójne spolszczanie terminów typu „canola” w TL;DR) — `[CORE]`
- [ ] WEB: upgrade Astro 4 → Astro 5 + `@astrojs/cloudflare` (uzasadnienie: Astro 4 EOL; wymaga Pre-Mortem i testu regresji SSR/adaptera) — `[CORE]`
- [ ] WEB: dark mode (`prefers-color-scheme: dark`, podmiana tokenów `--color-*` razem z decyzją o marce) — `[FAST]`
- [ ] BOT: bot operacyjny 24/7 na VPS (ZeroClaw + Telegram) po dopracowaniu frontendu i workflow — rozmowa o harmonogramie publikacji, odkrywanie/zarządzanie źródłami i uruchamianie workflow wyłącznie przez deterministyczne CLI workera (`apps/worker/src/cli.ts`), z twardą allowlistą `TELEGRAM_CHAT_ID`, dziennym capem kosztów API i bez surowego SQL — `[CORE]`

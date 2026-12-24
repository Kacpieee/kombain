# PLANS — jedyna kolejka kombain.pl (właściciel: architekt)

> Bootstrap: `AGENTS.md` → `docs/project.md` → `docs/STATUS.md` → ten plik → `git log -5` + `git status`.
> Orkiestrator / Builder bierze **wyłącznie najwyższy `TERAZ`** (1 task naraz). Nie dopisuje pomysłów bez werdyktu i nie implementuje `KIEDYŚ`.
> Nowy pomysł bez werdyktu → dopytaj `TERAZ` vs `KIEDYŚ`.
> Pozycje oznaczone `OPS (użytkownik, VPS)` wykonuje użytkownik po SSH — agent ich nie uruchamia lokalnie; pyta o kolejny task kodowy.
> Ukończony task znika stąd w całości → 1 linijka do `docs/STATUS.md` (w tym samym commicie). Trzymaj `TERAZ` krótkie (max ~5 pozycji).

## TERAZ (od góry, jeden na raz)

- [ ] CRON-SCHEDULE `[CORE]`: bezpieczna obsługa opcjonalnego, niesekretnego `deploy/schedule.env` (`SCHEDULE_ENABLED`, `MAX_PUBLISHED_PER_RUN` 1..2, `MAX_PUBLISHED_PER_DAY` 1..3, `NOTIFY_MODE` domyślnie `auto`) w `deploy/scripts/worker-cron.sh` z zachowaniem pingów `healthchecks.io`, wykluczeniem `deploy/schedule.env` w `release-worker.sh` i `.gitignore`, dokumentacją w `deploy/README.md` oraz testami regresji w Vitest (przygotowanie pod wrapper ZeroClaw `ops__kombain_schedule`).
- [ ] OPS (użytkownik, VPS): po GREEN dla ścieżki ręcznej wdróż aktualnego workera przez `deploy/scripts/release-worker.sh`, wykonaj maskowane `check-env`, `run --dry-run --limit 1` i kontrolowany realny run z capem 1. Cron dopiero po proofie (wcześniejsze lokalne A/B: 11 runów, 5 published / 6 draft).

## KIEDYŚ (luźne — nie ruszać bez zmiany werdyktu)

- [ ] MAIL-2: outbox/retry/idempotencja powiadomień formularza po MAIL-1B; wymaga osobnego planu, pre-mortem i werdyktu Architekta — `[CORE]`
- [ ] OPT: M2M alias „tags” w Directusie (edycja tagów w widoku artykułu) — `[FAST]`
- [ ] OPT: bramka R3 — wymóg encji nieliczbowej i ≥2 rdzenie spoza top-100 PL (FP) — `[FAST]`
- [ ] OPT: metryki R3 — `fetch_attempts/fetch_fail` — `[FAST]`
- [ ] OPT: indeks `article_tags(tag_id)` (przyszłe „artykuły po tagu”) — `[CORE]`
- [ ] OPT: dopracowanie stylu promptu Redaktora (eliminacja zachowawczych parafraz pod listami i spójne spolszczanie terminów typu „canola” w TL;DR) — `[CORE]`
- [ ] WEB: upgrade Astro 4 → Astro 5 + `@astrojs/cloudflare` (uzasadnienie: Astro 4 EOL; wymaga Pre-Mortem i testu regresji SSR/adaptera) — `[CORE]`
- [ ] WEB: dark mode (`prefers-color-scheme: dark`, podmiana tokenów `--color-*` razem z decyzją o marce) — `[FAST]`
- [ ] BOT: bot operacyjny 24/7 na VPS (ZeroClaw + Telegram) po dopracowaniu frontendu i workflow — rozmowa o harmonogramie publikacji, odkrywanie/zarządzanie źródłami i uruchamianie workflow wyłącznie przez deterministyczne CLI workera (`apps/worker/src/cli.ts`), z twardą allowlistą `TELEGRAM_CHAT_ID`, dziennym capem kosztów API i bez surowego SQL — `[CORE]`

# PLANS — jedyna kolejka kombain.pl (właściciel: architekt)

> Bootstrap: `AGENTS.md` → `docs/project.md` → `docs/STATUS.md` → ten plik → `git log -5` + `git status`.
> Orkiestrator / Builder bierze **wyłącznie najwyższy `TERAZ`** (1 task naraz). Nie dopisuje pomysłów bez werdyktu i nie implementuje `KIEDYŚ`.
> Nowy pomysł bez werdyktu → dopytaj `TERAZ` vs `KIEDYŚ`.
> Pozycje oznaczone `OPS (użytkownik, VPS)` wykonuje użytkownik po SSH — agent ich nie uruchamia lokalnie; pyta o kolejny task kodowy.
> Ukończony task znika stąd w całości → 1 linijka do `docs/STATUS.md` (w tym samym commicie). Trzymaj `TERAZ` krótkie (max ~5 pozycji).

## TERAZ (od góry, jeden na raz)

- [ ] OPS (użytkownik, VPS): PREFLIGHT — backup aktualnej bazy `kombain` z weryfikacją dumpa oraz read-only inventory: migracja F4 i `article_tags.id`, Public API/`articles.external_refs`, `source_url` i Flows, wersja workera/env/cron/monitoring. Bez apply, publikacji i crona; wynik bez sekretów wklej w czacie.
- [ ] PUB-1 `[CORE]`: po preflight popraw kontrakt ręcznej publikacji w `configure-directus-ux.sh` — manual create z wymaganym unikalnym `source_url`, `published_at` dla create/update i hurtowa publikacja tylko poprawnych draftów — oraz testy. Drafty pozostają obsługiwane ręcznie.
- [ ] OPS (użytkownik, VPS): po PUB-1 wykonaj dry-run/apply poprawionej konfiguracji Directusa, domknij potwierdzone braki migracji/uprawnień i opublikuj jeden testowy artykuł przez update. Bez masowej publikacji i bez crona.
- [ ] VERIFY-PUB (orkiestrator): po teście użytkownika zweryfikuj live detail 200/`external_refs`, listing, kategorię, sitemapę i SEO; wydaj GREEN/NO-GO dla ręcznej publikacji. Ewentualne poprawki jako osobne taski.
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

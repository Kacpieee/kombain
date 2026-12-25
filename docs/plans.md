# PLANS — jedyna kolejka kombain.pl (właściciel: architekt)

> Bootstrap: `AGENTS.md` → `docs/project.md` → `docs/STATUS.md` → ten plik → `git log -5` + `git status`.
> Orkiestrator / Builder bierze **wyłącznie najwyższy `TERAZ`** (1 task naraz). Nie dopisuje pomysłów bez werdyktu i nie implementuje `KIEDYŚ`.
> Nowy pomysł bez werdyktu → dopytaj `TERAZ` vs `KIEDYŚ`.
> Pozycje oznaczone `OPS (użytkownik, VPS)` wykonuje użytkownik po SSH — agent ich nie uruchamia lokalnie; pyta o kolejny task kodowy.
> Ukończony task znika stąd w całości → 1 linijka do `docs/STATUS.md` (w tym samym commicie). Trzymaj `TERAZ` krótkie (max ~5 pozycji).

## TERAZ (od góry, jeden na raz)

- [ ] MEDIA-4: migracja `article_no` (stały numer artykułu `IDENTITY UNIQUE`) + wewnętrzne `inline_media_meta JSONB` (`deploy/sql/migrate-media-v2.sql`, `packages/db/schema.sql`, `configure-directus-ux.sh`), nowe zapytania DB (`listArticlesForMedia`, `resolveArticleForMedia`, `updateArticleMediaContent`), moduł selektywnej edycji `<figure>` inline (`apps/worker/src/services/inline-media.ts` na `cheerio` z testem nietkniętości tekstu) oraz content-hashed klucze R2 i `--prompt-hint` w `media.ts` — `[CORE]`
- [ ] MEDIA-5: deterministyczne komendy CLI workera mediów w `apps/worker/src/cli.ts` (`list-articles`, `inspect-media`, rozszerzenie `attach-media` o `--article`/`--clear-inline-ai`, nowe `attach-inline-media`, `remove-inline-media`, `regenerate-ai-media`) z pełnym pokryciem unit + aktualizacja `deploy/README.md` — `[CORE]`
- [ ] MEDIA-6: korekta CSS dla zdjęć prasowych inline w `apps/web/src/styles/global.css` (`aspect-ratio: auto` dla `[data-media-kind="press"]`, `overflow-wrap: anywhere` na `figcaption`) + opcjonalny, fail-open Cloudflare URL Cache Purge (`CF_ZONE_ID` + `CF_CACHE_PURGE_TOKEN`) dla `published` w workerze i `deploy/README.md` — `[FAST]`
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

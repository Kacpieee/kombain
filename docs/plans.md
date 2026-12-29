# PLANS — jedyna kolejka kombain.pl (właściciel: architekt)

> Bootstrap: `AGENTS.md` → `docs/project.md` → `docs/STATUS.md` → ten plik → `git log -5` + `git status`.

## Zasady obsługi `plans.md`
- **`TERAZ`**: Aktywna kolejka realizacji. Orkiestrator / Builder wykonuje zadania **wyłącznie z tej sekcji** (najwyższy task, 1 naraz). Trzymaj `TERAZ` krótkie (max ~5 pozycji).
- **`NASTĘPNE`**: Zatwierdzony backlog na kolejne iteracje. **NIE implementuj** tych zadań bez jawnego polecenia Architekta.
- **`KIEDYŚ`**: Pomysły bez określonego terminu wdrożenia (nietykalne bez zmiany werdyktu).
- Nowy pomysł bez werdyktu → dopytaj `TERAZ` / `NASTĘPNE` / `KIEDYŚ`. Ukończony task znika stąd w całości → 1 linijka do `docs/STATUS.md` (w tym samym commicie).
- Pozycje oznaczone `OPS (użytkownik, VPS)` wykonuje użytkownik po SSH — agent ich nie uruchamia lokalnie; pyta o kolejny task kodowy.

## TERAZ (aktywna kolejka — od góry, jeden na raz)

- [ ] CAT-1 `[CORE]` — `run --category <slug|nazwa>` + filtr SQL `candidates` (w tym domknięcie `DR-4` dla `sourceId` w `fetchNewCandidates`/`fetchTopScoredCandidates`/`fetchClusterCandidates`) + cicha korekta po Bramkarzu (bez `rejected` w `articles`, bez migracji DB, bez pomijania `isSourceDue` w `--dry-run --category`). Branch: `feat/worker-category-filter`.
- [ ] CAT-2 `[CORE]` — flaga `run --as-draft` (wyłącznie `--trigger manual`): pełne media AI/R2 (lub `pending_media`), zapis `status='draft'` (`needs_human_check=false` dla AI), nie konsumuje `MAX_PUBLISHED_PER_DAY`. Branch: `feat/worker-category-filter`.
- [ ] SCHED-1 `[CORE]` — schemat PG (`articles.status='scheduled'`), idempotentna migracja `deploy/sql/migrate-scheduled-publishing.sql` (zero `DROP TABLE`), zapytania DB (`scheduleArticle`, `unscheduleArticle`, `listScheduledArticles`, `promoteDueScheduledArticles`, `fetchBlockedDueScheduledArticles`, `fetchHistoricalContext30d`, strażnik `published_at <= NOW()` w `updateArticleMedia*`). Branch: `feat/scheduled-publishing`.
- [ ] SCHED-2 `[CORE]` — komendy CLI (`schedule-article`, `unschedule-article`, `list-scheduled`, `publish-scheduled`), purge `/sitemap.xml`, domknięcie `DR-15` (`CF_CACHE_PURGE_TOKEN` w `notify.ts` + walidacja `PUBLIC_SITE_URL` w `buildArticlePurgeUrls`), wrapper `deploy/scripts/publish-scheduled-cron.sh` (niezależny od `SCHEDULE_ENABLED`, cron co 5 min, Telegram tylko przy `promoted > 0` lub `blocked > 0`). Branch: `feat/scheduled-publishing`.
- [ ] SCHED-3 `[CORE]` — Directus UI i Flows (`configure-directus-fields.sh`: status `scheduled` „Zaplanowany”; `configure-directus-ux.sh`: bookmark „Zaplanowane do publikacji”, rozszerzenie Flow „Kombain: auto published_at” o walidację `scheduled` i blokadę `published` z przyszłą datą). Branch: `feat/scheduled-publishing`.
- [ ] SCHED-4 `[FAST]` — deterministyczny tiebreaker sortowania `sort: "-published_at,-id"` w `apps/web/src/lib/directus.ts` (domknięcie `DR-10`). Branch: `feat/scheduled-publishing`.
- [ ] OPS (użytkownik, VPS) SCHED-OPS: preflight DB/constraintów/`Public API`/`check-env`, backup PG, migracja `migrate-scheduled-publishing.sql`, Directus fields/UX, `release-worker.sh`, opcjonalnie `CF_ZONE_ID`/`CF_CACHE_PURGE_TOKEN`, cron `publish-scheduled` co 5 min oraz aktualizacja `/srv/ops`.
- [ ] OPS (użytkownik, VPS) MEDIA-OPS: sprawdzić rzeczywiste `IMAGE_PROVIDER`, `IMAGE_MODEL`, `FAL_IMAGE_MODEL` przez maskowane `check-env`, wdrożyć `MEDIA-10`/`MEDIA-11` (`release-worker.sh`) i wykonać test A/B na 2–3 problematycznych artykułach przed decyzją o ewentualnej rotacji modelu.
- [ ] OPS (użytkownik, VPS): po GREEN dla ścieżki ręcznej wdróż aktualnego workera przez `deploy/scripts/release-worker.sh`, wykonaj maskowane `check-env`, `run --dry-run --limit 1` i kontrolowany realny run z capem 1. Cron dopiero po proofie (wcześniejsze lokalne A/B: 11 runów, 5 published / 6 draft).

## NASTĘPNE (zatwierdzony backlog — nie ruszać bez jawnego polecenia)

*(brak)*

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

# PLANS — jedyna kolejka `kombain.pl` (właściciel: architekt)

> Bootstrap nowego okna: `AGENTS.md` → `docs/STATUS.md` → ten plik → `git log -10` + `git status`.
> Agent NIE dopisuje pomysłów, NIE zmienia werdyktów, NIE implementuje `KIEDYŚ`.
> Nowy pomysł architekta bez werdyktu → agent MUSI dopytać `TERAZ vs KIEDYŚ` zanim wpisze go na listę.
> Pozycje oznaczone `OPS (użytkownik, VPS)` wykonuje użytkownik po SSH — agent ich nie uruchamia lokalnie; pyta o kolejny task kodowy.

## TERAZ (od góry, jeden na raz)

- [ ] F4-T2: Migracja DDL + `packages/db` pod 30–50 źródeł i kolejkę kandydatów (`sources`: `priority`/`language`/`consecutive_errors`/`last_error`/`fetch_interval_minutes`, tabela `candidates`, `articles.external_refs` JSONB, `batchCheckKnownUrls`, `countPublishedLast24h`, poprawka `checkUrlDuplicate` dla `draft`) — `[CORE]`
- [ ] F4-T3: Etap 1 pipeline'u (ingestion 30–50 źródeł z `pubDate`/`snippet`, direct-`fetch`-first + łańcuch fallbacków dla `scraper`, auto-pauza martwych źródeł, alert `>=5`/`>=20%`, nowy `triage.ts` scoring 1–10 + klastrowanie na DeepSeek, naprawa głodzenia i dzienny cap `MAX_PUBLISHED_PER_DAY=3`) — `[CORE]`
- [ ] F4-T4: Etap 2 pipeline'u (synteza wieloźródłowa z TOP klastrów dnia, EN kwerendy i dynamiczny rok w researchu/R3, fallback ScrapingAnt SERP w R3 tylko przy błędzie DeepSeek, dostrojenie R2 pod komentarz analityczny, zapis `external_refs` w `articles`) — `[CORE]`
- [ ] F4-T5: Web (`apps/web`): sekcja „Źródła i materiały uzupełniające” z `external_refs` na `/artykul/[slug]` + paginacja SSR na `/` i `/kategoria/[slug]` (`canonical`, `rel=prev/next`, zachowany cache) — `[FAST]`
- [ ] OPS (użytkownik, VPS): wdrożenie aktualnej wersji na VPS przez `deploy/scripts/release-worker.sh` po zakończeniu lokalnych testów F4 (wcześniej: lokalne A/B na AgFunderze wykonane — 11 ważnych runów: 5 published / 6 draft)

## KIEDYŚ (luźne, bez terminów — nie ruszać bez zmiany werdyktu)

- [ ] OPT: licznik `research_failed` + `draft_rate` w `run_summary` (research ma dziś tylko alert, brak licznika) — `[FAST]`
- [ ] OPT: M2M alias „tags” w Directusie (edycja tagów w widoku artykułu) — `[FAST]`
- [ ] OPT: naprawa `scripts/verify.sh` (maskowanie exit code, martwy glob `prompts/*.md`, sekrety w `deploy/`, false-positive na `.env.example` w stage i literały testów) — `[FAST]`
- [ ] OPT: bramka R3 — wymóg encji nieliczbowej i ≥2 rdzenie spoza top-100 PL (FP) — `[FAST]`
- [ ] OPT: metryki R3 — `fetch_attempts/fetch_fail` — `[FAST]`
- [ ] OPT: indeks `article_tags(tag_id)` (przyszłe „artykuły po tagu”) — `[CORE]`
- [ ] OPT: czyszczenie wygasłych `article_failures` (>30 dni) — `[FAST]`
- [ ] WEB: upgrade Astro 4 → Astro 5 + `@astrojs/cloudflare` (uzasadnienie: Astro 4 EOL; wymaga Pre-Mortem i testu regresji SSR/adaptera) — `[CORE]`
- [ ] WEB: dark mode (`prefers-color-scheme: dark`, podmiana tokenów `--color-*` razem z decyzją o marce) — `[FAST]`
- [ ] BOT: bot operacyjny 24/7 na VPS (ZeroClaw + Telegram) po dopracowaniu frontendu i workflow — rozmowa o harmonogramie publikacji, odkrywanie/zarządzanie źródłami i uruchamianie workflow wyłącznie przez deterministyczne CLI workera (`apps/worker/src/cli.ts`), z twardą allowlistą `TELEGRAM_CHAT_ID`, dziennym capem kosztów API i bez surowego SQL — `[CORE]`

## Reguła cyklu życia

Wdrożony plan ZNIKA stąd w całości → 1 linijka do `docs/STATUS.md` → `Działa` (ten sam commit).
Kolejkę trzymaj krótką: powyżej ~5 pozycji `TERAZ` architekt przerzedza (spadek do `KIEDYŚ`).

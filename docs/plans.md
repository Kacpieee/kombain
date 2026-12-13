# PLANS — jedyna kolejka `kombain.pl` (właściciel: architekt)

> Bootstrap nowego okna: `AGENTS.md` → `docs/STATUS.md` → ten plik → `git log -10` + `git status`.
> Agent NIE dopisuje pomysłów, NIE zmienia werdyktów, NIE implementuje `KIEDYŚ`.
> Nowy pomysł architekta bez werdyktu → agent MUSI dopytać `TERAZ vs KIEDYŚ` zanim wpisze go na listę.
> Pozycje oznaczone `OPS (użytkownik, VPS)` wykonuje użytkownik po SSH — agent ich nie uruchamia lokalnie; pyta o kolejny task kodowy.

## TERAZ (od góry, jeden na raz)

- [ ] OPS (użytkownik, VPS): wdrożenie aktualnej wersji na VPS przez `deploy/scripts/release-worker.sh` po zakończeniu lokalnych testów F4 (wcześniej: lokalne A/B na AgFunderze wykonane — 11 ważnych runów: 5 published / 6 draft)

## KIEDYŚ (luźne, bez terminów — nie ruszać bez zmiany werdyktu)

- [ ] OPT: licznik `research_failed` + `draft_rate` w `run_summary` (research ma dziś tylko alert, brak licznika) — `[FAST]`
- [ ] OPT: M2M alias „tags” w Directusie (edycja tagów w widoku artykułu) — `[FAST]`
- [ ] OPT: naprawa `scripts/verify.sh` (maskowanie exit code, martwy glob `prompts/*.md`, sekrety w `deploy/`, false-positive na `.env.example` w stage i literały testów) — `[FAST]`
- [ ] OPT: bramka R3 — wymóg encji nieliczbowej i ≥2 rdzenie spoza top-100 PL (FP) — `[FAST]`
- [ ] OPT: metryki R3 — `fetch_attempts/fetch_fail` — `[FAST]`
- [ ] OPT: indeks `article_tags(tag_id)` (przyszłe „artykuły po tagu”) — `[CORE]`
- [ ] OPT: czyszczenie wygasłych `article_failures` (>30 dni) — `[FAST]`
- [ ] OPT: filtr wariantów językowych tego samego artykułu w workerze (np. `agribusinessglobal.com/zh/...` względem `source_url` przy budowaniu `external_refs`, żeby duplikat nie zajmował slotu z capu 6) — `[CORE]`
- [ ] OPT: dopracowanie stylu promptu Redaktora (eliminacja zachowawczych parafraz pod listami i spójne spolszczanie terminów typu „canola” w TL;DR) — `[CORE]`
- [ ] WEB: upgrade Astro 4 → Astro 5 + `@astrojs/cloudflare` (uzasadnienie: Astro 4 EOL; wymaga Pre-Mortem i testu regresji SSR/adaptera) — `[CORE]`
- [ ] WEB: dark mode (`prefers-color-scheme: dark`, podmiana tokenów `--color-*` razem z decyzją o marce) — `[FAST]`
- [ ] BOT: bot operacyjny 24/7 na VPS (ZeroClaw + Telegram) po dopracowaniu frontendu i workflow — rozmowa o harmonogramie publikacji, odkrywanie/zarządzanie źródłami i uruchamianie workflow wyłącznie przez deterministyczne CLI workera (`apps/worker/src/cli.ts`), z twardą allowlistą `TELEGRAM_CHAT_ID`, dziennym capem kosztów API i bez surowego SQL — `[CORE]`

## Reguła cyklu życia

Wdrożony plan ZNIKA stąd w całości → 1 linijka do `docs/STATUS.md` → `Działa` (ten sam commit).
Kolejkę trzymaj krótką: powyżej ~5 pozycji `TERAZ` architekt przerzedza (spadek do `KIEDYŚ`).

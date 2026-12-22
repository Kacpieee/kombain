# PLANS — jedyna kolejka kombain.pl (właściciel: architekt)

> Bootstrap: `AGENTS.md` → `docs/project.md` → `docs/STATUS.md` → ten plik → `git log -5` + `git status`.
> Orkiestrator / Builder bierze **wyłącznie najwyższy `TERAZ`** (1 task naraz). Nie dopisuje pomysłów bez werdyktu i nie implementuje `KIEDYŚ`.
> Nowy pomysł bez werdyktu → dopytaj `TERAZ` vs `KIEDYŚ`.
> Pozycje oznaczone `OPS (użytkownik, VPS)` wykonuje użytkownik po SSH — agent ich nie uruchamia lokalnie; pyta o kolejny task kodowy.
> Ukończony task znika stąd w całości → 1 linijka do `docs/STATUS.md` (w tym samym commicie). Trzymaj `TERAZ` krótkie (max ~5 pozycji).

## TERAZ (od góry, jeden na raz)

- [ ] SEO-1 `[FAST]`: fundament crawlowania i indeksacji — własny `robots.txt`, dynamiczna `sitemap.xml` SSR z opublikowanych kanonicznych URL-i oraz `noindex,follow` i wykluczenie z sitemapy dla kategorii bez artykułów. Kryterium: live `robots.txt` i sitemap zwracają `200`, sitemap nie zawiera draftów/404/`noindex`, a pusta kategoria ma `noindex,follow`; testy + `verify.py` + manual proof live.
- [ ] SEO-2 `[FAST]`: JSON-LD `WebSite`/`Organization` oraz `Article` z `author=Organization` i `BreadcrumbList`, bez zmian DB; widoczne breadcrumbs muszą być spójne z danymi strukturalnymi. Kryterium: walidatory bez błędów, testy + `verify.py` + manual proof desktop/mobile i Rich Results Test.
- [ ] SEO-3 `[FAST]`: limity finalnego title i meta description, `og:image:width/height/alt` oraz ujednolicenie metadanych do pisowni `KombAIn.pl` (domena bez zmian). Kryterium: testy graniczne i regresji + `verify.py` + manual proof SERP/social preview.
- [ ] OPS (użytkownik, DNS/Cloudflare): konsolidacja `www.kombain.pl` z `kombain.pl` i jeden redirect z każdego wariantu HTTP/HTTPS/www do kanonicznego HTTPS apex; agent nie wykonuje zmian w panelu ani DNS.
- [ ] OPS (użytkownik, VPS): wdrożenie aktualnej wersji na VPS przez `deploy/scripts/release-worker.sh` po zakończeniu lokalnych testów F4 (wcześniej: lokalne A/B na AgFunderze wykonane — 11 ważnych runów: 5 published / 6 draft)

## KIEDYŚ (luźne — nie ruszać bez zmiany werdyktu)

- [ ] OPT: M2M alias „tags” w Directusie (edycja tagów w widoku artykułu) — `[FAST]`
- [ ] OPT: bramka R3 — wymóg encji nieliczbowej i ≥2 rdzenie spoza top-100 PL (FP) — `[FAST]`
- [ ] OPT: metryki R3 — `fetch_attempts/fetch_fail` — `[FAST]`
- [ ] OPT: indeks `article_tags(tag_id)` (przyszłe „artykuły po tagu”) — `[CORE]`
- [ ] OPT: dopracowanie stylu promptu Redaktora (eliminacja zachowawczych parafraz pod listami i spójne spolszczanie terminów typu „canola” w TL;DR) — `[CORE]`
- [ ] WEB: upgrade Astro 4 → Astro 5 + `@astrojs/cloudflare` (uzasadnienie: Astro 4 EOL; wymaga Pre-Mortem i testu regresji SSR/adaptera) — `[CORE]`
- [ ] WEB: dark mode (`prefers-color-scheme: dark`, podmiana tokenów `--color-*` razem z decyzją o marce) — `[FAST]`
- [ ] BOT: bot operacyjny 24/7 na VPS (ZeroClaw + Telegram) po dopracowaniu frontendu i workflow — rozmowa o harmonogramie publikacji, odkrywanie/zarządzanie źródłami i uruchamianie workflow wyłącznie przez deterministyczne CLI workera (`apps/worker/src/cli.ts`), z twardą allowlistą `TELEGRAM_CHAT_ID`, dziennym capem kosztów API i bez surowego SQL — `[CORE]`

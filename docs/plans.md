# PLANS — jedyna kolejka kombain.pl (właściciel: architekt)

> Bootstrap: `AGENTS.md` → `docs/project.md` → `docs/STATUS.md` → ten plik → `git log -5` + `git status`.
> Orkiestrator / Builder bierze **wyłącznie najwyższy `TERAZ`** (1 task naraz). Nie dopisuje pomysłów bez werdyktu i nie implementuje `KIEDYŚ`.
> Nowy pomysł bez werdyktu → dopytaj `TERAZ` vs `KIEDYŚ`.
> Pozycje oznaczone `OPS (użytkownik, VPS)` wykonuje użytkownik po SSH — agent ich nie uruchamia lokalnie; pyta o kolejny task kodowy.
> Ukończony task znika stąd w całości → 1 linijka do `docs/STATUS.md` (w tym samym commicie). Trzymaj `TERAZ` krótkie (max ~5 pozycji).

## TERAZ (od góry, jeden na raz)

- [ ] PROD-1 `[FAST]`: baner cookies `vanilla-cookieconsent` (PL) + Google Consent Mode v2 (domyślnie `denied` dla `analytics_storage`, `ad_storage`, `ad_user_data`, `ad_personalization` w `<head>`) + GA4 (`G-XXXXXXXXXX` placeholder + `.env.example`) ładowany dopiero po zgodzie analitycznej + `gtag('consent','update',...)` + link „Ustawienia cookies” w stopce otwierający modal ponownie. Przyciski: „Akceptuję wszystkie”, „Tylko niezbędne”, „Ustawienia”.
- [ ] PROD-2 `[CORE]`: formularz kontaktowy `/kontakt` (pola: Imię/nazwa, E-mail, Wiadomość + honeypot + komunikaty sukcesu/błędu + `mailto:kontakt@kombain.pl`) + backend Cloudflare Pages Function `functions/api/contact.ts` z walidacją i zapisem do nowej kolekcji Directus `contact_messages` (wymaga tokena zapisu Directus w secrets CF + konfiguracji kolekcji w Directus) + link w stopce/nawigacji. Uwaga: zmiana schematu Directus = eskalacja do Architekta przed implementacją.
- [ ] PROD-3 `[FAST]`: strona `/polityka-prywatnosci` (administrator: Redakcja kombain.pl, kontakt@kombain.pl; sekcje: charakter informacyjny, dane z formularza kontaktowego, logi Cloudflare, cookies + GA4 po zgodzie, AdSense po zgodzie marketingowej, wycofanie zgody przez stopkę/przeglądarkę) + link w stopce.
- [ ] PROD-4 `[FAST]`: weryfikacja istniejącej `404.astro` — spójność z designem, przycisk powrotu na `/`, `noindex` + `no-store`; ewentualne poprawki tylko jeśli audyt wykaże braki.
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

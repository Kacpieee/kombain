# PLANS — jedyna kolejka kombain.pl (właściciel: architekt)

> Bootstrap: `AGENTS.md` → `docs/project.md` → `docs/STATUS.md` → ten plik → `git log -5` + `git status`.
> Orkiestrator / Builder bierze **wyłącznie najwyższy `TERAZ`** (1 task naraz). Nie dopisuje pomysłów bez werdyktu i nie implementuje `KIEDYŚ`.
> Nowy pomysł bez werdyktu → dopytaj `TERAZ` vs `KIEDYŚ`.
> Pozycje oznaczone `OPS (użytkownik, VPS)` wykonuje użytkownik po SSH — agent ich nie uruchamia lokalnie; pyta o kolejny task kodowy.
> Ukończony task znika stąd w całości → 1 linijka do `docs/STATUS.md` (w tym samym commicie). Trzymaj `TERAZ` krótkie (max ~5 pozycji).

## TERAZ (od góry, jeden na raz)

- [ ] MAIL-1A `[CORE]` OPS (użytkownik, VPS/Directus): najpierw read-only preflight rzeczywistego obrazu Directusa, kontenera, `<COMPOSE_DIR>` i lokalizacji env; dopiero po potwierdzeniu runbooka backup, konfiguracja SMTP OVH `smtp.mail.ovh.net:465` z implicit TLS, restart wyłącznie Directusa i jeden testowy e-mail przez tymczasowy manual Flow. From/To `kontakt@kombain.pl`; Pages bez zmian; sekrety wyłącznie na VPS; bez zewnętrznego HTTP API, nowych DNS i zależności. Manual proof: backup czytelny, `/server/ping` = `pong`, odebrany test z poprawnym From/To, tymczasowy Flow dezaktywowany.
- [ ] MAIL-1B `[CORE]` OPS (użytkownik, VPS/Directus; po MAIL-1A): jeden docelowy Event Hook **Action (Non-Blocking)** `items.create` na `contact_messages` → wbudowany **Send Email** z Markdown; wariant C zatwierdzony przez Architekta: **bez Reply-To**, adres nadawcy w treści, From/To `kontakt@kombain.pl`; Flow Tracking=None; Directus pozostaje źródłem prawdy, a SMTP jest best-effort bez retry/idempotencji. Błędy SMTP mają być logowane bez błędu zapisu dla użytkownika; test negatywny SMTP pozostaje UNVERIFIED i nie wykonywać go bez osobnej zgody. Live proof: jeden zapis → jeden rekord i jeden e-mail, poprawna treść/From/To, sanitized logi i rollback; Pages, custom worker, zewnętrzne HTTP API i nowe DNS bez zmian.
- [ ] OPS (użytkownik, VPS): wdrożenie aktualnej wersji na VPS przez `deploy/scripts/release-worker.sh` po zakończeniu lokalnych testów F4 (wcześniej: lokalne A/B na AgFunderze wykonane — 11 ważnych runów: 5 published / 6 draft)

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

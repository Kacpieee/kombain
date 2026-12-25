# Długi techniczne i ryzyka (`docs/dlugi-i-ryzyka.md`)

> Aktywny rejestr **nieblokujących** długów i ryzyk poza zakresem bieżącego taska. Nie jest kolejką pracy (kolejka = `docs/plans.md`).
> Dopisanie wpisu po `Approve` Reviewera (bez dotykania innych plików) nie unieważnia `verify.py` ani review.
> Po naprawieniu wpisu `DR-N` usuń go stąd w całości i dopisz wzmiankę w `docs/STATUS.md`.

## Szablon wpisu
```markdown
### DR-N. Krótki tytuł problemu
- **Priorytet:** Wysoki / Średni / Niski | **Wykryto:** YYYY-MM-DD (źródło)
- **Lokalizacja:** `ścieżka/do/pliku:linia`
- **Problem i wpływ:** Co jest nie tak i jakie niesie ryzyko.
- **Kierunek naprawy:** Zwięzła propozycja rozwiązania.
- **Weryfikacja po naprawie:** Konkretny test / komenda / check.
```

## Aktywne wpisy

### DR-4. Filtrowanie `--source-id` dla `candidates` działa w JS dopiero po `LIMIT` w SQL
- **Priorytet:** Niski | **Wykryto:** 2026-12-09 (`F4-T3` / `F4-T4` — Reviewer)
- **Lokalizacja:** `apps/worker/src/orchestrator.ts:307-318,590-595,642-647`, `packages/db/candidates.ts:149-163,214-271`
- **Problem i wpływ:** W trybie diagnostycznym `--source-id <UUID>` orchestrator pobiera najpierw limitowaną paczkę kandydatów (`fetchNewCandidates`, `fetchTopScoredCandidates`, `fetchClusterCandidates`) ze wszystkich źródeł, a dopiero później filtruje wynik w JS po `c.source_id === deps.sourceId`. Przy 30–50 źródłach i dużej kolejce diagnostyczny run `--source-id <UUID>` może pominąć kandydatów wskazanego źródła.
- **Kierunek naprawy:** Dodać opcjonalny parametr `sourceId?: string` z predykatem SQL (`($N::uuid IS NULL OR c.source_id = $N::uuid)`) w `fetchNewCandidates`, `fetchTopScoredCandidates` i `fetchClusterCandidates` w `packages/db/candidates.ts` oraz przekazywać `deps.sourceId` z `apps/worker/src/orchestrator.ts`.
- **Weryfikacja po naprawie:** Test PG w `packages/db/schema.pg.test.ts` (2 źródła, `limit=1`, wyższy `score` drugiego źródła + filtr `sourceId` zwraca kandydata pierwszego źródła) oraz test unit w `apps/worker/src/orchestrator.test.ts`.

### DR-8. Regex ekstrakcji liczb w `extractClaimEntities` dzieli liczby z wieloma separatorami tysięcy (`1.000.000`)
- **Priorytet:** Niski | **Wykryto:** 2026-12-20 (Pakiet higieny VPS `DR-3`/`DR-5` — Reviewer Runda 1/3)
- **Lokalizacja:** `apps/worker/src/services/search/query.ts:95`
- **Problem i wpływ:** Regex `\b\d+(?:[.,]\d+)?` w `extractClaimEntities` dopuszcza tylko jedną grupę po separatorze `[.,]`, przez co liczby z wieloma separatorami tysięcy (np. `1.000.000`, `1,250,000`) są dzielone na dwa tokeny (`"1.000"` oraz `"000"`), co utrudnia dopasowanie dowodu ze sklejonym zapisem `1000000`.
- **Kierunek naprawy:** Rozszerzyć wzorzec o `(?:[.,]\d+)+` (lub powtarzane grupy 3-cyfrowe przy separatorach tysięcy).
- **Weryfikacja po naprawie:** Test w `apps/worker/src/services/factcheck.test.ts`: `isRelevantEvidence("Produkcja osiągnęła 1.000.000 ton.", ev("Output reached 1000000 tonnes."))` → `true` oraz negatywny `"Output reached 1,000 tonnes."` → `false`.

### DR-9. Potencjalne false-positive w `findHtmlCompletenessIssues` dla `<h2>` przed `<h3>` oraz `<p>...:</p>` przed cytatem
- **Priorytet:** Niski | **Wykryto:** 2026-12-22 (naprawa kadłubowych `<li>` po `stripInferences` — Reviewer Runda 1/3)
- **Lokalizacja:** `apps/worker/src/services/review.ts:243-256`
- **Problem i wpływ:** `findHtmlCompletenessIssues()` oznacza `<h2>` bezpośrednio przed `<h3>` (sekcja otwierana od razu podsekcją) jako osierocony nagłówek oraz `<p>` kończący się `:` przed kolejnym `<p>` (np. wprowadzenie cytatu w osobnym akapicie) jako osierocone intro. Nie grozi utratą artykułu (kieruje do retry R1 / `draft`), ale przy wzroście `draft_rate` może generować zbędne retry.
- **Kierunek naprawy:** Jeśli logi produkcyjne pokażą false-positive, dopuścić `h3` bezpośrednio po `h2` (z walidacją, że `h3` ma dalej blok treści) oraz rozważyć wyjątek dla `<p>...:</p>` przed `<p><em>„...` (cytat).
- **Weryfikacja po naprawie:** Testy w `apps/worker/src/services/review.test.ts` (poprawne `<h2>...</h2><h3>...</h3><p>...</p>` przechodzi `validateTechnical()` bez błędu, a osierocone `<h2>` przed kolejnym `<h2>` lub EOF nadal failuje).

### DR-10. Sortowanie listingów bez unikalnego tiebreakera przy identycznym `published_at`
- **Priorytet:** Niski | **Wykryto:** 2026-12-22 (HERO-1 — Reviewer Runda 1/3)
- **Lokalizacja:** `apps/web/src/lib/directus.ts:222` (ten sam wzorzec w listingu kategorii)
- **Problem i wpływ:** Sortowanie wyłącznie `-published_at` nie determinuje kolejności artykułów z identycznym znacznikiem czasu. Przy masowej publikacji i paginacji offsetowej teoretycznie możliwe są duplikaty lub pominięcia między stronami.
- **Kierunek naprawy:** Dodać unikalny tiebreaker, np. `sort=-published_at,-id`, spójnie dla strony głównej i kategorii w osobnym tasku.
- **Weryfikacja po naprawie:** Test fetcherów sprawdzający parametr sort oraz fixture z identycznym `published_at` na granicy stron; ciągłość bez duplikatów/pominięć i `verify.py` exit 0.

### DR-11. Kategoria `marketing` w banerze cookies nie ładuje żadnych skryptów (gotowość na AdSense)
- **Priorytet:** Niski | **Wykryto:** 2026-12-22 (PROD-1 — Reviewer Runda 2/3)
- **Lokalizacja:** `apps/web/src/components/CookieConsent.astro`
- **Problem i wpływ:** Kategoria `marketing` jest konfigurowalna w modalu preferencji, ale nie podpina żadnego loadera skryptów reklamowych. Przyszły task AdSense nie może zakładać, że zgoda marketingowa „już coś robi” — trzeba dopiero zaimplementować warunkowe ładowanie skryptów AdSense po `marketing=granted`.
- **Kierunek naprawy:** W tasku AdSense dodać loader analogiczny do `loadGa4Once` dla skryptów reklamowych, wywoływany gdy kategoria `marketing` jest zaakceptowana.
- **Weryfikacja po naprawie:** Test w przeglądarce: akceptacja `marketing` ładuje skrypt AdSense; brak zgody = brak requestów reklamowych.

### DR-12. Brak rate-limitingu endpointu `/api/contact`
- **Priorytet:** Niski | **Wykryto:** 2026-12-22 (PROD-2 — Reviewer Runda 1/3)
- **Lokalizacja:** `apps/web/src/pages/api/contact.ts`
- **Problem i wpływ:** Honeypot i Turnstile ograniczają automatyczny spam, ale nie zastępują rate-limitingu. Powtarzane żądania mogą nadal zużywać zasoby Cloudflare/Directus i przy poprawnych tokenach tworzyć niechciane rekordy `contact_messages`.
- **Kierunek naprawy:** W osobnym tasku po decyzji Architekta rozważyć regułę rate-limit/WAF Cloudflare, z zachowaniem obecnego kontraktu formularza i weryfikacji Turnstile.
- **Weryfikacja po naprawie:** Test przekroczenia limitu zwraca `429` bez zapisu do Directus; poprawne żądanie, Turnstile i honeypot nadal działają zgodnie z kontraktem, a `verify.py` kończy się `exit 0`.

### DR-13. Niepotwierdzony sygnał błędu dev-only w `CookieConsent`
- **Priorytet:** Niski | **Wykryto:** 2026-12-22 (PROD-4 — Coder i Reviewer Runda 1/3)
- **Lokalizacja:** `apps/web/src/components/CookieConsent.astro:33,81,174`
- **Problem i wpływ:** Coder zgłosił błąd skanera Vite wyłącznie w trybie dev, ale nie zachowano jego treści, stacku ani reprodukcji. Build, pełny `verify.py` oraz live proof GA4 i 404 przechodzą, więc nie potwierdzono problemu produkcyjnego. Gdyby sygnał był prawdziwy, potencjalny wpływ dotyczyłby inicjalizacji banera/Consent Mode i konsoli.
- **Kierunek naprawy:** W osobnym tasku diagnozy zachować pełny błąd Vite ze stackiem, odtworzyć go na czystym środowisku dev i sprawdzić inicjalizację oraz preferencje cookies na buildzie produkcyjnym. Nie zmieniać kodu bez reprodukcji.
- **Weryfikacja po naprawie:** Udokumentowana reprodukcja i przyczyna albo potwierdzenie false-positive; testy inicjalizacji i zgód na dev oraz buildzie produkcyjnym, a następnie `verify.py` z `exit 0`.

### DR-14. Warunki aktywacji produkcyjnej Cloudflare Turnstile
- **Priorytet:** Średni | **Wykryto:** 2026-12-23 (WEB formularz `/kontakt` — Reviewer Runda 1/3)
- **Lokalizacja:** `apps/web/src/pages/kontakt.astro`, `apps/web/src/pages/api/contact.ts`, `deploy/README.md`
- **Problem i wpływ:** Kod jest fail-closed i nie aktywuje Turnstile bez `TURNSTILE_SECRET_KEY`. Przed ustawieniem zmiennych w Pages trzeba utworzyć widget jako **Invisible**, skonfigurować site key i secret oraz zapewnić odniesienie do Cloudflare Turnstile Privacy Addendum w polityce prywatności. Błędny tryb Managed może pokazać użytkownikowi checkbox, a brak wymaganego odniesienia narusza warunki Cloudflare.
- **Kierunek naprawy:** Przed aktywacją uzyskać decyzję Architekta o treści prawnej, dodać odniesienie do Turnstile Privacy Addendum, utworzyć widget jako Invisible i ustawić `TURNSTILE_SITE_KEY` oraz sekretny `TURNSTILE_SECRET_KEY` w Cloudflare Pages.
- **Weryfikacja po naprawie:** Na produkcji widget nie wymaga interakcji, polityka prywatności zawiera wymagane odniesienie, poprawny token tworzy jeden rekord i e-mail, a brak/błędny token lub brak sekretu kończy się odpowiednio 400/403/500 bez zapisu; desktop/mobile 320–1440 px bez overflow i z czystą konsolą.

### DR-15. Defense-in-depth dla `CF_CACHE_PURGE_TOKEN` w `notify.ts` i walidacja `PUBLIC_SITE_URL` w `buildArticlePurgeUrls`
- **Priorytet:** Niski | **Wykryto:** 2026-12-25 (`MEDIA-6` — Reviewer Runda 1/3)
- **Lokalizacja:** `apps/worker/src/services/notify.ts:35-48`, `apps/worker/src/services/cf-cache.ts:25-29`
- **Problem i wpływ:** `collectConfigSecrets`/`envSecrets()` w `notify.ts` nie obejmują jeszcze `CF_CACHE_PURGE_TOKEN` (komendy mediowe redagują go osobno przez `collectCliSecrets` + `sanitizePurgeReason`, a pipeline `run` go nie używa), a `buildArticlePurgeUrls` przy surowym `env.PUBLIC_SITE_URL` w CLI nie waliduje protokołu `http(s):` / braku credentials (fail-open chroni zapis DB, ale mógłby wysłać niepoprawny URL do Cloudflare API).
- **Kierunek naprawy:** Dopisać `CF_CACHE_PURGE_TOKEN` do zbioru sekretów w `notify.ts` oraz zwalidować `siteUrl` w `buildArticlePurgeUrls` z bezpiecznym fallbackiem na `https://kombain.pl`.
- **Weryfikacja po naprawie:** Testy w `notify.test.ts` i `cf-cache.test.ts` potwierdzające redakcję `CF_CACHE_PURGE_TOKEN` oraz fallback dla błędnego `PUBLIC_SITE_URL`, a następnie `python3 scripts/verify.py` z `exit 0`.

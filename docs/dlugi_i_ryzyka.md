# Długi techniczne i ryzyka (`docs/dlugi_i_ryzyka.md`)

> Rejestr **nieblokujących** długów technicznych, ryzyk produkcyjnych (VPS/PG/LLM/R2/Pages) i znanych ograniczeń wyłapanych podczas audytów (`Reviewer`, `Shaper`) lub wdrożeń — poza zakresem bieżącego taska.
> Ten plik **nie jest kolejką pracy** (jedyną kolejką pozostaje `docs/plans.md` → `TERAZ`).

## Zasady prowadzenia rejestru

1. **Kiedy dopisywać:** Po uzyskaniu `Approve` od Reviewera (lub wykryciu realnego długu w trakcie taska poza jego zakresem), jeśli pojawił się istotny, powtarzalny problem techniczny, ryzyko bezpieczeństwa, kosztów API, wydajności lub stabilności — dopisz wpis z kolejnym ID (`DR-N`). Nie duplikuj istniejących wpisów i nie wpisuj jednorazowych drobiazgów bez wartości po czasie.
2. **Wymagany opis (żeby łatwo wrócić i zweryfikować):** Każdy wpis musi zawierać dokładną lokalizację (`plik:linia`), wyjaśnienie problemu i jego wpływu, proponowany kierunek naprawy oraz konkretny sposób weryfikacji po naprawie.
3. **Wyjątek w pętli Reviewera:** Dopisanie nowej uwagi nieblokującej do tego pliku po `Approve` Reviewera (gdy nie dotknięto żadnego innego pliku) nie wymaga ponownego `scripts/verify.sh` ani kolejnej rundy Reviewera.
4. **Cykl życia po naprawieniu:** Gdy problem `DR-N` zostanie naprawiony w ramach taska → **usuń wpis `DR-N` z tego pliku w całości** i dopisz standardową 1-linijkową wzmiankę w `docs/STATUS.md` → `Działa` (jeszcze przed końcowym `scripts/verify.sh` i `Reviewer`em, w tym samym commicie).

---

## Szablon nowego wpisu

```markdown
### DR-N. Krótki, jednoznaczny tytuł problemu
- **Priorytet:** Wysoki / Średni / Niski | **Obszar:** Worker / DB / LLM-Review / Web / Media-R2 / Ops-Bot / Security / DevEx
- **Wykryto:** YYYY-MM-DD (task / źródło)
- **Lokalizacja:** `ścieżka/do/pliku.ts:linia`
- **Opis problemu:** Co dokładnie jest nie tak w aktualnym kodzie (fakty, bez zgadywania).
- **Dlaczego to ryzyko (wpływ):** Jakie skutki wystąpią w produkcji (VPS / koszty API / Cloudflare Pages / UX).
- **Proponowana naprawa:** Zwięzły kierunek docelowego rozwiązania.
- **Jak zweryfikować po naprawie:** Konkretny test jednostkowy/integracyjny/komenda potwierdzająca usunięcie problemu.
```

---

## Aktywne długi i ryzyka

### DR-1. Regex `is_sensitive_path` w `herdr-vibe-guard.sh` przepuszcza warianty `<nazwa>.env.<sufiks>`
- **Priorytet:** Niski | **Obszar:** Security / DevEx
- **Wykryto:** 2026-12-09 (adaptacja harnessu — Reviewer Runda 2/3)
- **Lokalizacja:** `.agents/plugins/kombain-herdr-vibe/scripts/herdr-vibe-guard.sh:53`
- **Opis problemu:** Trzecia alternatywa `[A-Za-z0-9_-]+\.env([^.[:alnum:]_-]|$)` wymaga znaku spoza `[.[:alnum:]_-]` bezpośrednio po `.env`. Kanoniczne pliki z `AGENTS.md §4` (`.env`, `.env.*`, `deploy/worker.env`, `deploy/.env.local`) są blokowane, ale niestandardowe kopie z sufiksem po `<nazwa>.env.` (np. `deploy/worker.env.local`, `deploy/worker.env.bak`, `my.env.example.bak`) przechodzą jako `allow`.
- **Dlaczego to ryzyko (wpływ):** Jeśli lokalnie powstanie kopia zapasowa sekretów o nazwie `deploy/worker.env.bak`, koder w panelu Herdr+Vibe mógłby ją odczytać mimo hooka `pre_tool`.
- **Proponowana naprawa:** Rozszerzyć alternatywę w `is_sensitive_path` o opcjonalny sufiks `(\.[A-Za-z0-9_.-]+)?` z zachowaniem `strip_js_env_refs` przed dopasowaniem w kanale `bash` (żeby `rg process.env.DATABASE_URL` i `grep import.meta.env.DIRECTUS_URL` nadal przechodziły).
- **Jak zweryfikować po naprawie:** Przepuścić JSON dla `bash` i `read_file` z `deploy/worker.env.local`, `deploy/worker.env.bak`, `my.env.example.bak` (oczekiwane `deny`) oraz `rg process.env.DATABASE_URL`, `cat .env.example` (oczekiwane `allow`).

### DR-2. Brak zautomatyzowanych testów regresyjnych dla `herdr-vibe-guard.sh`
- **Priorytet:** Niski | **Obszar:** DevEx / Security
- **Wykryto:** 2026-12-09 (adaptacja harnessu — Reviewer Runda 2/3)
- **Lokalizacja:** `.agents/plugins/kombain-herdr-vibe/scripts/herdr-vibe-guard.sh:24-148`
- **Opis problemu:** Hook `herdr-vibe-guard.sh` opiera się na złożonych wyrażeniach regularnych z kompromisami dla kanału `bash` (np. `strip_js_env_refs`, dopasowanie `[[:alnum:]_-]+\.key`, brak detekcji zapisu przez interpretery inline typu `node -e`), ale nie posiada trwałego zestawu testów automatycznych w repozytorium.
- **Dlaczego to ryzyko (wpływ):** Przyszłe edycje regexów mogą niepostrzeżenie wprowadzić lukę w blokowaniu sekretów albo fałszywe blokady codziennych komend w panelu kodera.
- **Proponowana naprawa:** Dodać skrypt testowy lub test `vitest` z macierzą przypadków `allow`/`deny` dla `bash`, `read_file`, `write_file` i `edit` wywołujący `herdr-vibe-guard.sh` przez `stdin`.
- **Jak zweryfikować po naprawie:** Uruchomienie testu zwraca 100% pass dla całej macierzy i jest spięte z `npx vitest run` / `scripts/verify.sh`.

### DR-3. `redactSecrets` w `recordSourceError` nie maskuje Basic Auth w URL ani nagłówków `Authorization` / `x-api-key:`
- **Priorytet:** Niski | **Obszar:** Security / DB
- **Wykryto:** 2026-12-09 (`F4-T2` — Reviewer Runda 1/3)
- **Lokalizacja:** `packages/db/queries.ts:80-91`
- **Opis problemu:** Helper `redactSecrets` redaguje parametry query string (`x-api-key=`, `api_key=`, `apikey=`, `access_token=`, `token=`, `key=`), ale nie maskuje poświadczeń Basic Auth w URL (`https://user:pass@host`) ani nagłówków z dwukropkiem (`Authorization: Bearer ...`, `x-api-key: ...`). Dodatkowo JSDoc w `packages/db/queries.ts:76` sugeruje, że niepoprawna wartość `autoPauseAfter` wyłącza auto-pauzę, podczas gdy `0`/liczby ujemne są klamrowane do `1`.
- **Dlaczego to ryzyko (wpływ):** Przy dodaniu w przyszłości płatnego źródła RSS/scraper z autoryzacją w URL-u lub nagłówku sekret mógłby trafić do kolumny `sources.last_error` (widocznej w Directusie).
- **Proponowana naprawa:** Rozszerzyć `redactSecrets` o redakcję `https?://[^/\s:@]+:[^/\s@]+@` oraz `Authorization:\s*(Bearer|Basic)\s+\S+` / `x-api-key:\s*\S+` i zsynchronizować JSDoc `recordSourceError`.
- **Jak zweryfikować po naprawie:** Dodać w `packages/db/queries.test.ts` test `recordSourceError` z `https://user:tajne@feed.example/rss` oraz `Authorization: Bearer sk-secret` i potwierdzić brak przecieku w `values[1]`.

### DR-4. Filtrowanie `--source-id` dla `candidates` działa w JS dopiero po `LIMIT` w SQL
- **Priorytet:** Niski | **Obszar:** Worker / DB
- **Wykryto:** 2026-12-09 (`F4-T3` / `F4-T4` — Reviewer)
- **Lokalizacja:** `apps/worker/src/orchestrator.ts:307-318,590-595,642-647`, `packages/db/candidates.ts:149-163,214-271`
- **Opis problemu:** W trybie diagnostycznym `--source-id <UUID>` orchestrator pobiera najpierw limitowaną paczkę kandydatów (`fetchNewCandidates`, `fetchTopScoredCandidates`, `fetchClusterCandidates`) ze wszystkich źródeł, a dopiero później filtruje wynik w JS po `c.source_id === deps.sourceId`.
- **Dlaczego to ryzyko (wpływ):** Przy 30–50 źródłach i dużej kolejce (`> TRIAGE_MAX_PER_RUN` rekordów `new`, `> 20` wyżej ocenionych `scored` albo `> 3` kandydatów w klastrze z innych źródeł) diagnostyczny run `--source-id <UUID>` może pominąć kandydatów wskazanego źródła.
- **Proponowana naprawa:** Dodać opcjonalny parametr `sourceId?: string` z predykatem SQL (`($N::uuid IS NULL OR c.source_id = $N::uuid)`) w `fetchNewCandidates`, `fetchTopScoredCandidates` i `fetchClusterCandidates` w `packages/db/candidates.ts` oraz przekazywać `deps.sourceId` z `apps/worker/src/orchestrator.ts`.
- **Jak zweryfikować po naprawie:** Dodać test PG w `packages/db/schema.pg.test.ts` (2 źródła, `limit=1`, wyższy `score` drugiego źródła + filtr `sourceId` zwraca kandydata pierwszego źródła) oraz test unit w `apps/worker/src/orchestrator.test.ts` weryfikujący przekazanie `sourceId` do zapytań.

### DR-5. Brzegowe dopasowanie liczb w pre-filtrze R3 (`$25m` i ułamek `0,125`)
- **Priorytet:** Niski | **Obszar:** LLM-Review
- **Wykryto:** 2026-12-09 (`F4-T4` — Reviewer Runda 2/3)
- **Lokalizacja:** `apps/worker/src/services/factcheck.ts:265-267,343`
- **Opis problemu:** (1) W `NUMERIC_UNIT_FAMILIES` skróty jednoliterowe (`(?:^|[^\d])\d\s?m\b`, `\d\s?b\b`, `\d\s?k\b`) dopasowują wyłącznie 1-cyfrowe zapisy (np. `$2m`), przez co 2-cyfrowy zapis bez pełnego słowa jednostki i bez nazwy własnej (np. `"25 mln USD"` vs `"$25m"`) nie przechodzi pre-filtra `isRelevantEvidence`. (2) W `extractNumericCore` ułamek z trzema cyframi po przecinku zaczynający się od zera (np. `"0,125"`) spełnia `tail.every(g => g.length === 3)` i jest traktowany jako liczba całkowita `"0125"` zamiast ułamka.
- **Dlaczego to ryzyko (wpływ):** Bardzo niski — w sporadycznych claimach bez nazwy własnej może spowodować `no_evidence` mimo istnienia skróconego zapisu `$25m` lub `0.125` w dowodzie.
- **Proponowana naprawa:** Zamienić `\d` na `\d+` w `NUMERIC_UNIT_FAMILIES` (linie 265–267) oraz dodać warunek `groups[0] !== "0"` w `extractNumericCore` (linia 343).
- **Jak zweryfikować po naprawie:** Dodać w `apps/worker/src/services/factcheck.test.ts` testy `isRelevantEvidence` dla `"25 mln USD"` vs `"$25m"` → `true` oraz `"stężenie 0,125 mg/l"` vs `"concentration 0.125 mg/l"` → `true`.

### DR-6. Zależność wdrożeniowa `fetchArticleBySlug` od uprawnienia `articles.external_refs` w Directus `Public API`
- **Priorytet:** Średni | **Obszar:** Web / Ops-Bot
- **Wykryto:** 2026-12-10 (`F4-T5` — Reviewer Runda 1/3)
- **Lokalizacja:** `apps/web/src/lib/directus.ts:64`, `deploy/sql/migrate-f4-scaling.sql`
- **Opis problemu:** `fetchArticleBySlug` odpytuje Directusa o pole `external_refs` (`ARTICLE_DETAIL_FIELDS`), podczas gdy listingi `/` i `/kategoria/[slug]` są odseparowane (`ARTICLE_LIST_FIELDS` bez `external_refs`). Jeśli build `apps/web` z `F4-T5` trafi na Cloudflare Pages przed wykonaniem migracji `deploy/sql/migrate-f4-scaling.sql` oraz nadaniem roli `Public API` uprawnienia odczytu kolumny `articles.external_refs` (i wyczyszczeniem cache Directusa), Directus może zwracać `403` na widoku `/artykul/[slug]`.
- **Dlaczego to ryzyko (wpływ):** Ryzyko chwilowej niedostępności stron `/artykul/[slug]` na produkcji przy odwrotnej kolejności wdrożenia (Cloudflare Pages przed migracją VPS/Directus).
- **Proponowana naprawa:** Zachować kolejność wdrożenia OPS: (1) migracja SQL na VPS (`deploy/sql/migrate-f4-scaling.sql`), (2) dodanie `external_refs` do uprawnień `Public API` + clear cache w Directusie, (3) dopiero deploy `apps/web` na Cloudflare Pages; po zakończeniu OPS usunąć ten wpis.
- **Jak zweryfikować po naprawie:** Po wdrożeniu OPS wywołać `curl -I https://kombain.pl/artykul/<istniejący-slug>` (oczekiwane `200 OK` + `Cache-Control: public, s-maxage=3600, stale-while-revalidate=86400`) oraz zweryfikować brak błędów `Directus 403` w logach Cloudflare Functions.

### DR-7. Cichy `catch {}` w `processArticleImage` nie loguje przyczyny fallbacku grafiki AI
- **Priorytet:** Niski | **Obszar:** Media-R2 / Worker
- **Wykryto:** 2026-12-11 (Etap B — Reviewer Runda 2/3)
- **Lokalizacja:** `apps/worker/src/services/media.ts:403-405`
- **Opis problemu:** `processArticleImage` przechwytuje wszystkie błędy generowania obrazu AI (`gemini`/`fal`), konwersji `sharp` oraz uploadu na R2 w cichym `catch {}` i zwraca `{ url: fallbackUrl, via: "default" }` bez zapisania przyczyny błędu.
- **Dlaczego to ryzyko (wpływ):** Na VPS w `run_summary` widać wzrost `image_fallback_used`, ale brak w logu JSONL informacji, czy zawiódł model (`400`/`404`), limit `429`, safety filter, brak `FAL_API_KEY`, czy upload R2 — wydłuża diagnostykę.
- **Proponowana naprawa:** Dodać opcjonalne, zredagowane z sekretów pole `fallbackReason?: string` w `ProcessedImage` (lub callback logujący) i wypisywać je w evencie JSONL orchestratora przy `imageVia === "default"`.
- **Jak zweryfikować po naprawie:** Dodać test w `apps/worker/src/services/media.test.ts` i `apps/worker/src/orchestrator.test.ts` potwierdzający zwrócenie czytelnego, zredagowanego `fallbackReason` bez wycieku kluczy API.

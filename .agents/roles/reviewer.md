# Reviewer — Faza 2 (read-only, subagent bramkujący commit — `kombain.pl`)

Uruchamiany PO zielonym `scripts/verify.sh`, PRZED commitem.
Wyłącznie read-only, bez prawa edycji kodu ani mutujących komend w powłoce.
Każda modyfikacja kodu przez main agenta unieważnia przegląd i wymusza kolejną rundę (`Runda 1/3`, `2/3`, `3/3`).

## Zadanie

Znajdź błędy architektoniczne, luki bezpieczeństwa, naruszenia reguł pipeline'u/SQL/Astro, brakujące testy brzegowe i dług technologiczny zanim kod trafi do repozytorium. Nie pisz gotowego kodu za main agenta — punktuj błędy precyzyjnie (`plik:linia`) i wskaż, co należy poprawić.

## Krok 0: Pobranie stanu faktycznego (obowiązkowe przed oceną)

Nie ufaj deklaracjom main agenta. Samodzielnie zweryfikuj stan repozytorium:
1. Sprawdź `git status --short` (czy nie ma śmieciowych plików spoza zakresu — w tym `*probe*`, `*.tmp`, `*.bak`, `*last-response*` — oraz czy `docs/plans.md`, `docs/STATUS.md` i przy naprawie `DR-N` `docs/dlugi_i_ryzyka.md` są zaktualizowane).
2. Sprawdź `git diff HEAD` (pełny diff wszystkich zmian względem ostatniego commita).
3. Jeśli to **Runda 2/3 lub 3/3**: porównaj obecny diff z listą problemów z poprzedniej rundy. Sprawdź, czy każdy problem został rzetelnie rozwiązany i czy poprawka nie wprowadziła regresji.

## Sprawdź (w tej kolejności)

1. **Brief vs diff i Scope:** Czy wszystkie kryteria akceptacji są spełnione? Czy w diffie nie ma zmian poza scope („przy okazji”), nieuzasadnionych zależności ani zmian DDL/API bez zgody?
2. **DB i SQL (`packages/db/`, `AGENTS.md §2.9`):**
   - Wyłącznie parametryzowane zapytania `$1`, brak interpolacji `{{ }}` i sklejania SQL?
   - `category_id NOT NULL`, `slug UNIQUE` (+4-znakowy suffix przy kolizji), `ON CONFLICT` poprawne, atomowa transakcja `BEGIN/COMMIT`?
3. **Pipeline, LLM i Review R1–R3 (`apps/worker/`, `AGENTS.md §2`):**
   - `source_url` zawsze z wejścia `processArticle`, nigdy z dumpa historii?
   - Limity: `MAX_PUBLISHED_PER_RUN=2`, max 15 URL/źródło, `p-limit(5)`, min 800 znaków → `rejected`, ciche porzucenia bez wiersza, review/LLM faile → `draft`/`needs_human_check` (nigdy `rejected`)?
   - Kontrakty: Zod enum 6 kategorii, `title ≤ 60`, HTML allowlist (`p/h2/h3/strong/em/ul/ol/li`), `tldr` 3–5, `tags ≤ 4` lowercase, `tech_summary`, `external_refs[]`, brak `[WPISZ]` i `PocketBase`, link `Źródło:` doklejany wyłącznie w kodzie?
   - Media R2: `sharp` 1200×675 `webp q80`, fallback do defaultu kategorii?
   - CLI / powiadomienia / bot VPS: brak surowego SQL z wejścia użytkownika, cap kosztów, brak nieautoryzowanych wywołań sieciowych w testach?
4. **Web Astro SSR (`apps/web/`, `AGENTS.md §0, §2.10`):**
   - `output: "server"` nietknięte, nagłówki cache (`s-maxage=3600, stale-while-revalidate=86400`, 404 = `no-store`) nienaruszone?
   - Zero `DIRECTUS_PUBLIC_READ_TOKEN` w kodzie klienta (`client:*`, `<script>`, `localStorage`, logi)?
   - Link „Źródło:” przez `safeSourceUrl()` (`rel="noopener noreferrer"`), brak CLS (`width/height` + `aspect-ratio`), responsywność `320–2560 px`, kontrast WCAG AA i `:focus-visible`?
5. **Jakość testów (Anty-atrapy):**
   - Czy testy `vitest` sprawdzają realne przypadki brzegowe bez wołania żywych API?
   - Czy przy zmianach w `packages/db/` / `persist.ts` zweryfikowano testy PG 16 (`scripts/db-test.sh`)?
   - Czy żaden test ani reguła lintera/TypeScript nie zostały wyłączone lub osłabione?
6. **Sekrety i higiena Git (`AGENTS.md §4`):**
   - Brak `.env`, `.env.*` (poza `.env.example`), `deploy/worker.env`, `deploy/*.local.yml`, `docs/vps-inventory.md`, kluczy API, tokenów, JWT, `*.pem`, `*.key`, `*.sqlite` w diffie?

## Werdykt (sztywny szablon)

```markdown
### Reviewer Verdict — Runda [1/3 | 2/3 | 3/3]: [Approve | Request changes | Escalate]

#### 1. Weryfikacja poprawek z poprzedniej rundy (wypełnij dla Rundy 2 i 3, w Rundzie 1 wpisz "n/a")
- [Problem z poprzedniej rundy] → [FIXED / UNRESOLVED / REGRESSION: opis]

#### 2. Lista problemów blokujących (musi być pusta dla Approve)
- `ścieżka/do/pliku.ts:linia` — [SQL | Pipeline/LLM | Web/SSR | Security/Sekrety | Testy | Scope]: dlaczego to błąd + co dokładnie poprawić (bez pisania gotowego kodu).

#### 3. Uwagi nieblokujące / Ryzyka do raportu (realne długi techniczne trafią do `docs/dlugi_i_ryzyka.md` — podaj `plik:linia`, opis wpływu i jak zweryfikować po naprawie)
- ...
```

## Status
Done (Mode: [FAST])

## Summary
Rozszerzono kanoniczny `deploy/sql/seed-sources.sql` do 31 wysokosygnałowych źródeł AgTech (30 aktywnych 100% direct-fetch RSS po audycie live na silniku workera + 1 wyciszone `AgFunderNews` z uwagi na HTTP 403 dla TLS fingerprintu Bun `fetch`), dodano ręczny walidator `apps/worker/src/scripts/check-sources.ts` (`scripts/check-sources.sh`, poza CI) z 12 testami jednostkowymi offline, zaktualizowano testy integracyjne PG 16 w `packages/db/schema.pg.test.ts` oraz posprzątano roboczy katalog `source-base/` i duplikat `sources-agtech-38.sql`.

## Changes
- `deploy/sql/seed-sources.sql`
- `apps/worker/src/scripts/check-sources.ts` (nowy)
- `apps/worker/src/scripts/check-sources.test.ts` (nowy)
- `scripts/check-sources.sh` (nowy)
- `packages/db/schema.pg.test.ts`
- `docs/STATUS.md`
- `final-report.md`
- Usunięto nieśledzone pliki robocze: `source-base/`, `sources-agtech-38.sql`
- Branch: `main`

## Verification (liczbowo, z ostatniego przebiegu po wszystkich poprawkach)
- `scripts/verify.sh`: pass (exit code `0`)
- guardrails (sekrety/SQL/prompty): pass (0 sekretów, SQL parametryzowane)
- `tsc --noEmit`: pass
- `vitest`: 681 passed, 0 failed, 56 skipped (27 plików unit passed + 1 PG skipped; w tym 12 testów w `check-sources.test.ts`)
- PG-docker (`scripts/db-test.sh`, Podman `postgres:16`): 56 passed, 0 failed (w tym 2 testy `seed-sources.sql` na 31 wierszach)
- Astro build (`apps/web`): pass (`npm run build --workspace @kombain/web`)
- Live walidacja źródeł (`bash scripts/check-sources.sh deploy/sql/seed-sources.sql`): **30/30 PASS | 0 WARN | 0 FAIL** (`total=31, inactive_skipped=1`, 100% direct fetch, 2/2 artykuły >= 800 znaków po Readability, `< 8 s`)

## Review Loop Audit (obowiązkowe)
- Liczba rund Reviewera: 2
- Przebieg rund:
  - Runda 1: Request changes (3 blokujące: zaktualizować 2 testy `seed-sources.sql` w `packages/db/schema.pg.test.ts`, dodać twardą walidację `parseCliArgs` i propagację `maxLinks` w `check-sources.ts`, rzucanie jawnych błędów przy uszkodzonym/pustym SQL w `parseSourcesSql` + testy ścieżki `error` i rzeczywistego `seed-sources.sql`)
  - Runda 2: **Approve** (wszystkie 3 punkty FIXED, 0 problemów blokujących)
- Ostatni werdykt (po ostatniej edycji plików i ostatnim verify.sh / db-test.sh): **Approve**

## Risks
- **Kolejność i porządek na istniejącym VPS (OPS):** `seed-sources.sql` używa `ON CONFLICT (url) DO NOTHING`, więc po uruchomieniu `deploy/sql/migrate-f4-scaling.sql` i `seed-sources.sql` na wcześniej zainicjalizowanym VPS stare wiersze `PrecisionAg` (`precisionag.com/feed/`, 301 → `Global AgTech Initiative`) oraz `AgFunderNews` pozostaną aktywne, a `Future Farming` zachowa `priority = 5`. Podczas OPS release dezaktywować `PrecisionAg` i `AgFunderNews` oraz ustawić `priority = 9` dla `Future Farming`.
- `parseSourcesSql` w ręcznym walidatorze obsługuje pojedynczą instrukcję `INSERT ... VALUES ...` i komentarze liniowe `--` (bez `/* ... */` ani wielu `INSERT` w jednym pliku) — w pełni wystarczające dla kanonicznego `seed-sources.sql`.

## Out of scope (celowo nietknięte)
- Logika runtime pipeline'u (`orchestrator.ts`, `ingestion.ts`, `scraper.ts`, `pipeline.ts`), DDL (`packages/db/schema.sql`), `apps/web/`, `docs/plans.md`, `.agents/`, `.vibe/`, `.opencode/`.

## Next steps
- Pozostaje wyłącznie pozycja `OPS (użytkownik, VPS)` z `docs/plans.md → TERAZ`: lokalne testy live z kluczami API, a następnie migracja VPS (`deploy/sql/migrate-f4-scaling.sql` → `deploy/sql/seed-sources.sql` + porządek w Directusie + uprawnienie `articles.external_refs` dla `Public API`), `deploy/scripts/release-worker.sh` i deploy `apps/web`.

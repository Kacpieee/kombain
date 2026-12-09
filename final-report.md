## Status
Done (Mode: `[CORE]`)

## Summary
Wdrożono task `F4-T2` w trybie Mix Herdr+Vibe (Gemini 4 Neon High jako Orkiestrator/Shaper/Reviewer + Mistral Vibe · DeepSeek V4.1-Flash-1017 High jako Koder): rozszerzono DDL (`packages/db/schema.sql`), przygotowano idempotentną migrację produkcyjną `deploy/sql/migrate-f4-scaling.sql` oraz rozbudowano `@kombain/db` o obsługę 30–50 źródeł (`sources`: `priority`, `language`, `consecutive_errors`, `last_error`, `fetch_interval_minutes`), wewnętrzną tabelę kolejki `candidates` (6 stanów + 9 funkcji w `packages/db/candidates.ts`), kolumnę `articles.external_refs` JSONB, `batchCheckKnownUrls`, `countPublishedLast24h` oraz bezpieczny retry `draft`ów (Wariant A).

## Changes
- Branch: `main`
- DDL i migracja:
  - `packages/db/schema.sql`
  - `deploy/sql/migrate-f4-scaling.sql` (nowy)
- Pakiet `@kombain/db`:
  - `packages/db/queries.ts`
  - `packages/db/persist.ts`
  - `packages/db/candidates.ts` (nowy)
  - `packages/db/index.ts`
  - `packages/db/package.json`
- Testy:
  - `packages/db/queries.test.ts`
  - `packages/db/candidates.test.ts` (nowy)
  - `packages/db/schema.pg.test.ts`
- Dokumentacja i raport:
  - `docs/plans.md`
  - `docs/STATUS.md`
  - `docs/dlugi_i_ryzyka.md` (`DR-3`)
  - `final-report.md`

## Verification (liczbowo, z ostatniego przebiegu po wszystkich poprawkach)
- `scripts/verify.sh`: pass (`exit 0`, `RESULT: PASS`)
- guardrails (sekrety/SQL/prompty): pass (brak sekretów w diffie, wyłącznie SQL parametryzowany `$1`, zero `${`/`{{` w `queries.ts` i `candidates.ts`)
- `tsc --noEmit`: pass (0 błędów)
- `vitest`: 460 passed, 0 failed, 55 skipped (PG suite uruchamiana przez `scripts/db-test.sh`)
- PG-docker (`scripts/db-test.sh`, Podman `postgres:16`): 55 passed, 0 failed (w tym 2× re-run migracji `deploy/sql/migrate-f4-scaling.sql` na schemacie pre-F4)
- Astro build (`apps/web`): pass

## Review Loop Audit (obowiązkowe)
- Liczba rund Reviewera: 1
- Przebieg rund:
  - Runda 1: `Approve` (0 uwag blokujących; 2 uwagi nieblokujące odnotowane jako `DR-3`).
- Ostatni werdykt (po ostatniej edycji kodu i ostatnim `verify.sh`, z wyjątkiem dokumentacyjnym dopisania `DR-3` w `docs/dlugi_i_ryzyka.md`): `Approve`

## Risks
- Dopisano **`DR-3`** w `docs/dlugi_i_ryzyka.md`: rozszerzenie `redactSecrets` w `recordSourceError` o Basic Auth w URL i nagłówki `Authorization`/`x-api-key:` (oraz synchronizacja JSDoc dla `autoPauseAfter` — w `F4-T3` przekazywać `undefined`, nie `0`, aby wyłączyć auto-pauzę).
- Uwaga OPS przy późniejszym wdrożeniu na VPS (zapisana w nagłówku `deploy/sql/migrate-f4-scaling.sql`): po migracji wyczyścić cache schematu Directusa (`POST /utils/cache/clear`), a przed `F4-T5` zweryfikować uprawnienie `Public API` do `articles.external_refs`.

## Out of scope (celowo nietknięte)
- Integracja workera z nową kolejką `candidates`, `triage.ts` i dziennym limitem `MAX_PUBLISHED_PER_DAY` (`F4-T3`).
- Synteza wieloźródłowa i ulepszenia researchu/R2/R3 (`F4-T4`).
- Frontend `apps/web/` (`F4-T5`) i rejestracja `candidates` w `deploy/scripts/register-collections.sh` (decyzja Architekta: tabela wewnętrzna).

## Next steps
- Kolejny najwyższy task w `docs/plans.md → TERAZ`: **`F4-T3 [CORE]`** — Etap 1 pipeline'u (ingestion 30–50 źródeł z `pubDate`/`snippet`, direct-`fetch`-first + łańcuch fallbacków dla `scraper`, auto-pauza martwych źródeł, alert `>=5`/`>=20%`, nowy `triage.ts` scoring 1–10 + klastrowanie na DeepSeek, naprawa głodzenia i dzienny cap `MAX_PUBLISHED_PER_DAY=3`).

## Status
Done with risks (Mode: [CORE])

## Summary
Wdrożono zadanie **F4-T4** w trybie Mix (Herdr+Vibe — Gemini 4 Neon High jako Orkiestrator/Shaper/Reviewer + Mistral Vibe · DeepSeek V4.1-Flash-1017 High jako Koder): Etap 2 pipeline'u z syntezą wieloźródłową 1–3 źródeł z TOP klastrów dnia (z `fetchRecentClusters` 48h w `@kombain/db`, scrapowaniem źródeł #2/#3 po Bramkarzu z graceful degradation, wspólnym budżetem `combinedSourceText` dla Redaktora i R2/repair oraz pełną maszyną stanów `extraIds`), deterministycznym zapisem `articles.external_refs` JSONB (`cluster`/`verified`/`research`, cap 6), globalnym researchem (`after:(rok-1)`, EN terminy 6 kategorii), R3 (`buildVerifyQuery` PL→EN, SERP fallback wyłącznie przy błędzie DeepSeek) oraz dostrojeniem R2 pod komentarz analityczny i `researchBrief`.

## Changes
- Branch: `main`
- Zmodyfikowane pliki:
  - `packages/db/candidates.ts`, `packages/db/candidates.test.ts`, `packages/db/schema.pg.test.ts`
  - `apps/worker/src/orchestrator.ts`, `apps/worker/src/orchestrator.test.ts`
  - `apps/worker/src/pipeline.ts`, `apps/worker/src/pipeline.test.ts`
  - `apps/worker/src/prompts.ts`
  - `apps/worker/src/services/research.ts`, `apps/worker/src/services/research.test.ts`
  - `apps/worker/src/services/search/query.ts`
  - `apps/worker/src/services/factcheck.ts`, `apps/worker/src/services/factcheck.test.ts`
  - `apps/worker/src/services/review.ts`, `apps/worker/src/services/review.test.ts`
  - `docs/plans.md`, `docs/STATUS.md`, `docs/dlugi_i_ryzyka.md`, `final-report.md`

## Verification (liczbowo, z ostatniego przebiegu po wszystkich poprawkach)
- `scripts/verify.sh`: pass (exit 0)
- guardrails (sekrety/SQL/prompty): pass (0 sekretów w diffie, SQL parametryzowane OK)
- `tsc --noEmit`: pass
- `vitest`: 635 passed, 0 failed, 56 skipped (25 plików passed, 1 skipped: `packages/db/schema.pg.test.ts` uruchomione przez `db-test.sh`)
- PG-docker (`scripts/db-test.sh`, `postgres:16`): 56 passed, 0 failed
- Astro build (`apps/web`): pass

## Review Loop Audit (obowiązkowe)
- Liczba rund Reviewera: 2
- Przebieg rund:
  - Runda 1: Request changes (4 blokujące: obsługa separatorów tysięcy w `extractNumericCore`, dziura w guardzie małych liczb z jednostką w `numericEvidenceMatches`, wisząca kropka dla `tys.` w `normalizeNumericUnits`, błędne zliczanie `extraFallbacks` dla `rejected`/`null` w `pipeline.ts`; + 2 drobne: redundantny podwójny `UPDATE 'processing'` w `orchestrator.ts` oraz spójność `includedExtras` w `buildArticleExternalRefs`)
  - Runda 2: Approve (wszystkie 6 poprawek zweryfikowane jako FIXED; +16 testów regresyjnych → 635 unit + 56 PG passed)
- Ostatni werdykt (po ostatniej edycji kodu i ostatnim `verify.sh` + `db-test.sh`, z jedynym wyjątkiem dokumentacyjnym dopisania `DR-5` / uzupełnienia `DR-4` w `docs/dlugi_i_ryzyka.md` i zapisu `final-report.md` po `Approve`): Approve

## Risks
- **`DR-4`** (uzupełnione w `docs/dlugi_i_ryzyka.md`): filtrowanie `--source-id` dla `fetchClusterCandidates` (podobnie jak `fetchNewCandidates`/`fetchTopScoredCandidates`) odbywa się w JS po `LIMIT` w SQL.
- **`DR-5`** (dopisane w `docs/dlugi_i_ryzyka.md`): brzegowe dopasowanie w pre-filtrze R3 dla 2-cyfrowych skrótów jednoliterowych (`$25m`) i ułamków z trzema cyframi po przecinku od zera (`0,125`).

## Out of scope (celowo nietknięte)
- `apps/web/` (wyświetlanie `external_refs` i paginacja SSR — kolejne zadanie `F4-T5`)
- `packages/db/schema.sql` i `deploy/sql/` (brak zmian DDL — `fetchRecentClusters` używa istniejących indeksów z `F4-T2`)

## Next steps
- Kolejne zadanie `TERAZ` z `docs/plans.md`: **`F4-T5 [FAST]`** — Web (`apps/web`): sekcja „Źródła i materiały uzupełniające” z `external_refs` na `/artykul/[slug]` + paginacja SSR na `/` i `/kategoria/[slug]` (`canonical`, `rel=prev/next`, zachowany cache).

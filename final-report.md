## Status
Done with risks (Mode: [CORE])

## Summary
Wdrożono zadanie **F4-T3** w trybie Mix (Herdr+Vibe — Gemini 4 Neon High jako Orkiestrator/Shaper/Reviewer + Mistral Vibe · DeepSeek V4.1-Flash-1017 High jako Koder): pełny Etap 1 pipeline'u pod 30–50 źródeł z `html-fetcher.ts` (direct-`fetch`-first + rozszerzalny łańcuch `HtmlFetchProvider[]` z limiterem współbieżności ScrapingAnt), wzbogaconym `ingestion.ts` (`pubDate`/`snippet`, SPA fallback), batchowym `triage.ts` (scoring 1–10 + klastrowanie na DeepSeek z rollbackiem Gemini Lite), przebudowanym 2-etapowym `orchestrator.ts` (naprawa głodzenia, `isSourceDue` z grace 5 min, auto-pauza martwych źródeł, maszyna stanów `candidates`, dzienny cap `MAX_PUBLISHED_PER_DAY=3` sprawdzany po Etapie 1), macierzą alertów `notify.ts` (`>=5`/`>=20%`/`sources_paused`) oraz aktualizacją CLI (`--kind triage`, `maskEnv`).

## Changes
- Branch: `main`
- Nowe pliki:
  - `apps/worker/src/services/html-fetcher.ts`
  - `apps/worker/src/services/html-fetcher.test.ts`
  - `apps/worker/src/services/triage.ts`
  - `apps/worker/src/services/triage.test.ts`
- Zmodyfikowane pliki:
  - `.env.example`
  - `apps/worker/src/config.ts`, `apps/worker/src/config.test.ts`
  - `apps/worker/src/cli.ts`, `apps/worker/src/cli.test.ts`
  - `apps/worker/src/prompts.ts`
  - `apps/worker/src/services/ingestion.ts`, `apps/worker/src/services/ingestion.links.test.ts`
  - `apps/worker/src/services/scraper.ts`, `apps/worker/src/services/scraper.test.ts`
  - `apps/worker/src/services/notify.ts`, `apps/worker/src/services/notify.test.ts`
  - `apps/worker/src/pipeline.ts`, `apps/worker/src/pipeline.test.ts`
  - `apps/worker/src/orchestrator.ts`, `apps/worker/src/orchestrator.test.ts`
  - `docs/plans.md`, `docs/STATUS.md`, `docs/dlugi_i_ryzyka.md`, `final-report.md`

## Verification (liczbowo, z ostatniego przebiegu po wszystkich poprawkach)
- `scripts/verify.sh`: pass (exit 0)
- guardrails (sekrety/SQL/prompty): pass (0 sekretów w diffie, SQL parametryzowane OK)
- `tsc --noEmit`: pass
- `vitest`: 568 passed, 0 failed, 55 skipped (25 plików passed, 1 skipped: `packages/db/schema.pg.test.ts` — bez zmian w `packages/db/`)
- PG-docker (`scripts/db-test.sh`): skipped (brak zmian w `packages/db/` i `persist.ts`)
- Astro build (`apps/web`): pass

## Review Loop Audit (obowiązkowe)
- Liczba rund Reviewera: 2
- Przebieg rund:
  - Runda 1: Request changes (5 blokujących: zamienione kolumny w macierzy `notify.test.ts`, atrapowy test `--source-id` w `orchestrator.test.ts`, brak spójnego przekazywania pustej tablicy `htmlProviders: []` do Etapu 2, dodawanie klastrów odrzuconych kandydatów do limitu 50 w `triage.ts`, pusty `contentSnippet: ""` blokujący fallback w `ingestion.ts`; + 2 drobne: `softDeadlinePassed` przy `publishBudget === 0` oraz formatowanie metadanych `buildTriagePrompt`)
  - Runda 2: Approve (wszystkie 5 blokujących i 2 drobne poprawki zweryfikowane jako FIXED; +10 testów regresyjnych → 568 passed)
- Ostatni werdykt (po ostatniej edycji kodu i ostatnim `verify.sh`, z jedynym wyjątkiem dokumentacyjnym dopisania `DR-4` w `docs/dlugi_i_ryzyka.md` i zapisu `final-report.md` po `Approve`): Approve

## Risks
- **`DR-4`** (dopisane w `docs/dlugi_i_ryzyka.md`): filtrowanie `--source-id` dla `candidates` działa obecnie w JS po `LIMIT` w SQL (`packages/db/candidates.ts` nie było w scope F4-T3).
- Kontekst pod `F4-T4`: `triageCandidates` propaguje `existingClusters` między paczkami w ramach jednego runu, ale jeszcze nie ładuje klastrów z ostatnich 24–48 h z DB (do uwzględnienia razem z wieloźródłową syntezą w `F4-T4`).

## Out of scope (celowo nietknięte)
- `packages/db/` (DDL i zapytania gotowe z F4-T2)
- Wieloźródłowa synteza 1–3 linków z klastra (`fetchClusterCandidates`), EN kwerendy research/R3, dostrojenie R2 i zapis `external_refs` (plan `F4-T4`)
- `apps/web/` (plan `F4-T5`)
- Konkretny 2. dostawca HTML w łańcuchu `HtmlFetchProvider[]` (gotowy interfejs, do podpięcia po wyborze usługi przez Architekta)

## Next steps
- Kolejne zadanie `TERAZ` z `docs/plans.md`: **`F4-T4 [CORE]`** — Etap 2 pipeline'u (synteza wieloźródłowa z TOP klastrów dnia, EN kwerendy i dynamiczny rok w researchu/R3, fallback ScrapingAnt SERP w R3 tylko przy błędzie DeepSeek, dostrojenie R2 pod komentarz analityczny, zapis `external_refs` w `articles`).

## Status
Done (Mode: `[CORE]`)

## Summary
Wdrożono task `F4-T1` w trybie Mix Herdr+Vibe (Gemini 4 Neon High jako Orkiestrator/Shaper/Reviewer + Mistral Vibe · DeepSeek V4.1-Flash-1017 High jako Koder): model decyzyjny workera (Bramkarz, dystylacja researchu, sędzia R3) został przepięty na DeepSeek Chat API (`deepseek-v4-1-flash-1017`, z rollbackiem `DECISION_PROVIDER=gemini` → `gemini-3.1-flash-lite`), a model redakcyjno-recenzencki (Redaktor, R1, R2, Repair) na `gemini-4-hydrogen`. Dodatkowo wykonano hardening wywołań: pełną propagację `AppConfig` do serwisów (bez cichego czytania `process.env`), timeouty `LLM_TIMEOUT_MS` z `AbortController`, kaskadowe cięcie tekstu wejściowego (`MAX_INPUT_CHARS`) oraz `fetchHistoricalContext30d` z `ORDER BY created_at DESC LIMIT $1` i lazy cache'em historii 30d w orchestratorze.

## Changes
- Branch: `main`
- Konfiguracja, dokumentacja i CLI:
  - `.env.example`
  - `AGENTS.md`
  - `docs/plans.md`
  - `docs/STATUS.md`
  - `apps/worker/src/config.ts`
  - `apps/worker/src/cli.ts`
  - `apps/worker/src/index.ts`
- Adaptery LLM, pipeline, orchestrator i serwisy:
  - `apps/worker/src/services/llm.ts`
  - `apps/worker/src/services/research.ts`
  - `apps/worker/src/services/factcheck.ts`
  - `apps/worker/src/services/review.ts`
  - `apps/worker/src/services/media.ts`
  - `apps/worker/src/services/notify.ts`
  - `apps/worker/src/pipeline.ts`
  - `apps/worker/src/orchestrator.ts`
  - `packages/db/queries.ts`
- Testy:
  - `apps/worker/src/config.test.ts`
  - `apps/worker/src/cli.test.ts`
  - `apps/worker/src/orchestrator.test.ts`
  - `apps/worker/src/pipeline.test.ts`
  - `apps/worker/src/services/llm.test.ts`
  - `apps/worker/src/services/research.test.ts`
  - `apps/worker/src/services/factcheck.test.ts`
  - `apps/worker/src/services/review.verify-max.test.ts`
  - `apps/worker/src/services/media.test.ts`
  - `apps/worker/src/services/notify.test.ts`
  - `apps/worker/src/services/search-timeout.test.ts`
  - `packages/db/queries.test.ts`
  - `packages/db/schema.pg.test.ts`
  - `final-report.md`

## Verification (liczbowo, z ostatniego przebiegu po wszystkich poprawkach)
- `scripts/verify.sh`: pass (`exit 0`, `RESULT: PASS`)
- guardrails (sekrety/SQL/prompty): pass (brak sekretów w diffie, SQL parametryzowane `$1`, stage czysty)
- `tsc --noEmit`: pass (0 błędów)
- `vitest`: 423 passed, 0 failed, 34 skipped (PG suite uruchamiana przez `scripts/db-test.sh`)
- PG-docker (`scripts/db-test.sh`, Podman `postgres:16`): 34 passed, 0 failed
- Astro build (`apps/web`): pass

## Review Loop Audit (obowiązkowe)
- Liczba rund Reviewera: 2
- Przebieg rund:
  - Runda 1: `Request changes` — 6 uwag blokujących (zepsuty rollback `DECISION_PROVIDER=gemini` i brak propagacji modeli do `researchDepsFrom`, realny call HTTPS w `llm.test.ts`, brak `scrapingAntKey` w `pipeline.ts`, `clearTimeout` przed `response.json()` w `llm.ts`, nadpisywanie krótkich timeoutów search/fetch przez `LLM_TIMEOUT_MS`, pominięty `R2_ACCESS_KEY_ID` w `notifyDepsFromConfig`) + 2 uwagi higieniczne (`Number.isFinite(limit)` w `queries.ts`, przywracanie snapshotu `process.env` w testach). Wszystkie poprawione w ciągłej sesji kodera Mistral Vibe i potwierdzone przez `scripts/verify.sh` + `scripts/db-test.sh`.
  - Runda 2: `Approve` (0 uwag blokujących, 0 nowych `DR-N`).
- Ostatni werdykt (po ostatniej edycji plików i ostatnim `verify.sh`): `Approve`

## Risks
- Brak nowych istotnych długów technicznych wymagających wpisu `DR-N` w `docs/dlugi_i_ryzyka.md`.
- Uwaga operacyjna przy późniejszym wdrożeniu na VPS: stare wpisy `GEMINI_PRO_MODEL=gemini-3.8-flash` w `deploy/worker.env` na VPS trzeba będzie zaktualizować do `gemini-4-hydrogen` (oraz upewnić się, że `DEEPSEEK_API_KEY` obsługuje `/v1/chat/completions`), inaczej nadpiszą nowy domyślny model z kodu.

## Out of scope (celowo nietknięte)
- Migracja DDL (`packages/db/schema.sql`), kolumny `sources`, tabela `candidates` i `articles.external_refs` (`F4-T2`).
- Etap 1 i Etap 2 pipeline'u pod 30–50 źródeł (`F4-T3`, `F4-T4`).
- Frontend `apps/web/` (`F4-T5`).
- Pliki harnessu (`.agents/`, `.vibe/`, `.opencode/`).

## Next steps
- Kolejny najwyższy task w `docs/plans.md → TERAZ`: **`F4-T2 [CORE]`** — migracja DDL + `packages/db` pod 30–50 źródeł i kolejkę kandydatów (`sources`, `candidates`, `articles.external_refs` JSONB, `batchCheckKnownUrls`, `countPublishedLast24h`, poprawka `checkUrlDuplicate` dla `draft`).

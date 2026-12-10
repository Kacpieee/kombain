## Status
Done (Mode: [FAST])

## Summary
Wdrożono zadanie `F4-T5` w trybie Mix (`Herdr+Vibe` — Gemini 4 Neon High jako Orkiestrator/Reviewer + Mistral Vibe · DeepSeek V4.1-Flash-1017 High jako Koder): dodano w `apps/web` sekcję „Źródła i materiały uzupełniające” na `/artykul/[slug]` (z defensywną normalizacją JSONB `external_refs`, walidacją `http(s)://` bez Basic Auth, deduplikacją, wykluczeniem `source_url` i capem 6) oraz paginację SSR na `/` i `/kategoria/[slug]` (`meta=filter_count`, 301 z `?page=1`, 404 + `no-store` + `noindex` poza zakresem/błędne `?page=`, `<link rel="canonical|prev|next">`, nienaruszony cache brzegowy i zero JS po stronie klienta).

## Changes
- `apps/web/src/lib/directus.ts`
- `apps/web/src/lib/directus.test.ts`
- `apps/web/src/lib/pagination.ts` (nowy)
- `apps/web/src/lib/pagination.test.ts` (nowy)
- `apps/web/src/layouts/MainLayout.astro`
- `apps/web/src/components/ExternalRefsBox.astro` (nowy)
- `apps/web/src/components/Pagination.astro` (nowy)
- `apps/web/src/pages/artykul/[slug].astro`
- `apps/web/src/pages/index.astro`
- `apps/web/src/pages/kategoria/[slug].astro`
- `apps/web/src/styles/global.css`
- `docs/plans.md` (usunięto `F4-T5` z `TERAZ`)
- `docs/STATUS.md` (dopisano `F4-T5` w `Działa`, zaktualizowano `Następne`)
- `docs/dlugi_i_ryzyka.md` (dopisano `DR-6` po `Approve` Reviewera — wyjątek dokumentacyjny)
- `final-report.md`
- Branch: `main`

## Verification (liczbowo, z ostatniego przebiegu po wszystkich poprawkach)
- `scripts/verify.sh`: pass (exit code `0`)
- guardrails (sekrety/SQL/prompty): pass (0 sekretów, SQL parametryzowane)
- `tsc --noEmit`: pass
- `vitest`: 669 passed, 0 failed, 56 skipped (26 plików unit passed + 1 PG skipped; w tym 36 w `directus.test.ts` i 18 w `pagination.test.ts`)
- PG-docker (`scripts/db-test.sh`): skipped (brak zmian w `packages/db/` ani `persist.ts`)
- Astro build (`apps/web`): pass (`npm run build --workspace @kombain/web`)
- Dodatkowo (smoke SSR kodera na stubie Directusa + `astro dev`): 20 adresów zweryfikowanych end-to-end (`200` + `SSR_CACHE_CONTROL`, `301` z `?page=1`, `404` + `no-store` + `noindex`, dedup/wykluczenie `external_refs`, `X-Astro-Reroute: no` zdejmowany przez Astro).

## Review Loop Audit (obowiązkowe)
- Liczba rund Reviewera: 1
- Przebieg rund:
  - Runda 1: **Approve** (0 problemów blokujących; 4 uwagi nieblokujące — 1 ryzyko wdrożeniowe OPS dopisane jako `DR-6`, 3 drobiazgi kosmetyczne odnotowane poniżej)
- Ostatni werdykt (po ostatniej edycji kodu i ostatnim `scripts/verify.sh`, z wyjątkiem dokumentacyjnego dopisania `DR-6` i `final-report.md` po `Approve`): **Approve**

## Risks
- **`DR-6` (Średni — kolejność wdrożenia OPS):** `fetchArticleBySlug` odpytuje Directusa o `external_refs` (`ARTICLE_DETAIL_FIELDS`). Przed deployem `apps/web` na Cloudflare Pages należy wykonać na VPS migrację `deploy/sql/migrate-f4-scaling.sql` i nadać roli `Public API` w Directusie uprawnienie odczytu `articles.external_refs` (+ clear cache), inaczej widoki `/artykul/[slug]` mogą zwracać `403`. Listingi `/` i `/kategoria/[slug]` są odseparowane (`ARTICLE_LIST_FIELDS`).
- Drobiazgi nieblokujące odnotowane przez Reviewera (do ewentualnego dopieszczenia przy kolejnych zmianach UI): przeskok nagłówków `h1 → h3` na `/?page=2+` w `index.astro`, `<title>` „Nie znaleziono kategorii” zamiast „Nie znaleziono strony” dla `isNotFound && category` w `kategoria/[slug].astro`, oraz mniejsza pula 12 (zamiast 24) artykułów dla zdjęć kafelków w `<CategoryTiles>` na stronie 1 (bezpieczny fallback na kolor + ikonę).

## Out of scope (celowo nietknięte)
- `packages/db/`, `apps/worker/`, `deploy/`, `apps/web/astro.config.mjs`, `apps/web/src/pages/404.astro`, `.agents/`, `.vibe/`, `.opencode/`.
- Pozycja `OPS (użytkownik, VPS)` w `docs/plans.md` (wdrożenie na VPS przez SSH po lokalnych testach użytkownika).
- Wszystkie pozycje z `docs/plans.md → KIEDYŚ`.

## Next steps
- Wszystkie 5 zadań kodowych F4 (`F4-T1`..`F4-T5`) zostały ukończone i wpięte w `main`.
- Kolejna (jedyna pozostała) pozycja w `docs/plans.md → TERAZ` to `OPS (użytkownik, VPS)`: lokalne testy live z kluczami API, a następnie wdrożenie na VPS (`deploy/sql/migrate-f4-scaling.sql`, uprawnienie `articles.external_refs` w Directus `Public API` + clear cache, `deploy/scripts/release-worker.sh`, deploy Cloudflare Pages).

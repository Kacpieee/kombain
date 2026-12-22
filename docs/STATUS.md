# STATUS — stan projektu kombain.pl

> Czytaj po `AGENTS.md` i `docs/project.md`, przed `docs/plans.md`.
> Ten plik **nie jest kolejką** (kolejka wyłącznie w `docs/plans.md`). Utrzymuj poniżej ~100 linii — pełna historia jest w `git log`.

- **Projekt:** kombain.pl (`automation` + `web`)
- **Aktualizacja:** 2026-12-22
- **Weryfikacja:** `python3 scripts/verify.py` (+ `bash scripts/db-test.sh` przy zmianach DB)

## Działa
- **DB (`packages/db`):** PostgreSQL 16 DDL + migracja `deploy/sql/migrate-f4-scaling.sql` (6 tabel: `categories`, `sources`, `articles` z `external_refs` JSONB, `tags`, `article_tags`, `candidates`, `article_failures` z retencją >30d), 100% parametryzowany SQL, bezpieczny retry `draft`ów i kolejka `candidates` (6 stanów).
- **Worker — Etap 1 i 2 (`apps/worker`):** 31 źródeł AgTech (30 aktywnych direct-fetch RSS), 2-etapowy `orchestrator.ts` (triage batch + klastrowanie na `deepseek-flash` z rollbackiem `gemini-3.1-flash-lite`, auto-pauza źródeł, capy `MAX_PUBLISHED_PER_RUN=2` / `MAX_PUBLISHED_PER_DAY=3`), synteza wieloźródłowa 1–3 artykułów, research + weryfikacja R3 (DeepSeek Search/Fetch + SERP fallback), Redaktor + R1/R2/bounded repair (`gemini-4-hydrogen`), filtr wariantów językowych w `external_refs`.
- **Media AI i R2 (`apps/worker/src/services/media.ts`):** 100% generowane grafiki AI (`gemini-3.1-flash-lite-image` / `fal-ai/flux/schnell` / `off`, zero re-hostingu `og:image`), okładka + 1–2 zdjęcia śródtekstowe wstrzykiwane po R1–R3, `sharp` 1200×675 webp80 → R2 + fallback `defaults/{slug}.webp`.
- **CLI i obserwowalność (`cli.ts`, `notify.ts`):** `--dry-run`, `--url`, `--limit/--source-id`, `preview-prompt`, `check-env` (maskowane), `scripts/check-sources.sh`, Telegram (`run_summary` z `draft_rate` i `research_failed` + alerty), healthchecks, `deploy/scripts/release-worker.sh`.
- **Frontend (`apps/web`):** Astro 4 Hybrid SSR + `@astrojs/cloudflare` (`output: "server"`, cache `s-maxage=3600`, 404 = `no-store` + `noindex`), Hero Split/Bento 65/35, paginacja SSR (`/` i `/kategoria/[slug]`), strona artykułu z TL;DR, `TechSummary`, `ExternalRefsBox`, `Czytaj dalej` i RWD 320–2560 px.
- **Testy i bramka:** 890 testów unit (`vitest`), `tsc --noEmit`, `astro build` + testy integracyjne PG (`scripts/db-test.sh`) spięte przez `scripts/verify.py`.

## Pending manual proof
- **HERO-1 lista wpisów (`Done (auto) / Pending manual proof`):** po deployu przy min. 3 artykułach sprawdzić hero=nr1 i listę od nr2 bez duplikatu; przy N+2 zweryfikować ciągłość strony 2 i 404 dla strony 3; przy jednym artykule pusty stan bez paginacji; desktop/mobile 320–1440 px oraz regresja SEO-1/2/3.
- **SEO-3 metadane (`Done (auto) / Pending manual proof`):** po deployu sprawdzić live title ≤60 i description ≤160 oraz ich zgodność z OG/Twitter, pełne headline/description Article JSON-LD względem H1/TL;DR, OG image 1200×675 z alt, pisownię KombAIn.pl w meta i alt/ARIA logo, social preview oraz regresję SEO-1/SEO-2.
- **SEO-2 JSON-LD (`Done (auto) / Pending manual proof`):** po deployu zwalidować Schema.org/Rich Results dla `/`, kategorii i artykułu; sprawdzić brak WebSite na `/?page=2`, zero JSON-LD na 404/`noindex`, zgodność widocznych breadcrumbs z BreadcrumbList na desktop/mobile 320–1440 px bez overflow oraz regresję SEO-1.
- **SEO-1 crawlowanie (`Done (auto) / Pending manual proof`):** po deployu sprawdzić live `GET /robots.txt` i `/sitemap.xml` (`200`, właściwe typy i cache), komplet opublikowanych kanonicznych URL-i bez draftów/404/`noindex`/pustych kategorii, `noindex,follow` pustej kategorii oraz brak nadpisania `robots.txt` przez Cloudflare; opcjonalnie zgłosić sitemapę w GSC.
- **ZeroClaw webhook (`Done (auto) / Pending manual proof`):** ustawić `COMPLETION_WEBHOOK_*` w `deploy/worker.env`, upewnić się że ZeroClaw nasłuchuje na bramie mostka `n8n-docker_default` (nie tylko `127.0.0.1:42617`), sprawdzić `check-env` (maskowanie sekretów), odpalić `run --dry-run --notify-mode webhook --trigger zeroclaw` i zweryfikować odbiór `POST /sop/kombain-done` oraz fallback na Telegram przy niedostępnym webhooku.
- **Directus UX (`Done (auto) / Pending manual proof`):** po uruchomieniu `configure-directus-fields.sh` (bez `--dry-run`), odpalić z desktopa `bash deploy/scripts/configure-directus-ux.sh --dry-run`, potem bez flagi (i powtórny run pod idempotencję); w panelu sprawdzić 4 otwarte sekcje `articles`, brak TinyMCE na `text_content`, pola `readonly`/`conditions`, bookmarki „Szkice do sprawdzenia” i „Tablica (Kanban)” oraz oba Flows (`Kombain: auto published_at`, `Opublikuj zaznaczone`).
- **Directus UI (`Done (auto) / Pending manual proof`):** uruchomić `bash deploy/scripts/configure-directus-fields.sh --dry-run`, a następnie bez `--dry-run` przeciwko `https://cms.kombain.pl`, potwierdzić 7 kontrolek Priorytetu 1 w panelu.
- **OPS (użytkownik, VPS):** wdrożenie aktualnej wersji F4 na VPS przez `deploy/scripts/release-worker.sh`, wykonanie migracji `deploy/sql/migrate-f4-scaling.sql` oraz nadanie uprawnienia odczytu `articles.external_refs` w Directus `Public API` przed deployem `apps/web` (szczegóły: `docs/plans.md` oraz `DR-6`).

## Ostatnie zmiany (max 10)
- 2026-12-22: OPS www — `www.kombain.pl` skonsolidowane z HTTPS apex; live proof: jeden redirect dla HTTP apex i obu wariantów www, zero dla HTTPS apex, zachowana ścieżka/query, finał `200` z Cloudflare (`Done`).
- 2026-12-22: HERO-1 — „Najnowsze wpisy” zaczyna od drugiego artykułu bez powielania hero; paginacja z poprawnym offset/count i pustym stanem przy jednym wpisie; 890 unit, verify 6/6, Approve R1/3 (`Done (auto) / Pending manual proof`, nowy niski DR-10).
- 2026-12-22: SEO-3 — limity title 60 i description 160, kompletne OG image oraz spójna marka KombAIn.pl; Article JSON-LD zachowuje pełne dane widocznej treści; 881 unit, verify 6/6, Approve R2/3 (`Done (auto) / Pending manual proof`).
- 2026-12-22: SEO-2 — bezpieczne JSON-LD WebSite/Organization/Article/BreadcrumbList oraz widoczne responsywne breadcrumbs; WebSite tylko na pierwszej stronie; 853 unit, verify 6/6, Approve R2/3 (`Done (auto) / Pending manual proof`).
- 2026-12-22: SEO-1 — własny `robots.txt`, dynamiczna sitemap SSR z pełną paginacją Directusa oraz `noindex,follow` i wykluczenie pustych kategorii; 831 unit, verify 6/6, Approve R1/3 (`Done (auto) / Pending manual proof`).
- 2026-12-22: Completion webhook dla ZeroClaw (`COMPLETION_WEBHOOK_*`, `--run-id`, `--trigger`, `--notify-mode <telegram|webhook|both|auto>`, jednoprzebiegowy `redactText`, osobny kanał bez 60s rate-limitu, `articles[]`, fatal catch w `cli.ts`, `extra_hosts` w `worker.compose.yml`); 806 unit (`Done (auto) / Pending manual proof`).
- 2026-12-22: Naprawa `[CORE]` uciętych `<li><strong>...:</strong></li>` po `stripInferences()` (helpery DOM `findHtmlCompletenessIssues` + `pruneStripArtifacts`, Wariant A `prunedStubs.length > 0`/post-strip fail → `draft` R2, prompty R1/R2, guard `MAX_TOKENS` w `callGemini`); 781 unit + `astro build`.
- 2026-12-22: Skrypt `deploy/scripts/configure-directus-ux.sh` (4 sekcje `group-detail` w `articles` bez TinyMCE, `readonly`/`conditions`, globalne bookmarki „Szkice do sprawdzenia” i „Tablica (Kanban)”, 2 Flows z wielofazowym upsert operacji i bezpiecznym `GET /fields/articles`) + `deploy/README.md` (`Done (auto) / Pending manual proof`).
- 2026-12-22: Skrypt `deploy/scripts/configure-directus-fields.sh` (7 kontrolek UI Directusa Priorytet 1 wyłącznie przez `directus_fields.meta`, bez zmian PG, z `--dry-run` i `cache/clear?system=true`) + instrukcja użycia i Directus Flow `published_at` w `deploy/README.md` (`Done (auto) / Pending manual proof`).
- 2026-12-21: Migracja na uniwersalny harness `_harness` v2.0 (`AGENTS.md`, `docs/project.md`, `.agents/roles/{coder,reviewer,shaper}.md`, `scripts/verify.py`, usunięcie starych pluginów/konfiguracji oraz zamknięcie nieaktualnych `DR-1`/`DR-2`).

## Znane ograniczenia
- Lokalnie brak demona Docker dla `scripts/db-test.sh` — testy integracyjne PG wymagają środowiska z Dockerem (lub VPS/CI).
- Aktywne nieblokujące długi i ryzyka: `docs/dlugi-i-ryzyka.md` (`DR-4`, `DR-6`, `DR-8`, `DR-9`, `DR-10`).

# Projekt: kombain.pl

- **Typ:** `automation` + `web` (monorepo: deterministyczny pipeline TypeScript + frontend Astro SSR)
- **Utworzono:** 2026-10-21 (migracja na `_harness` v2.0: 2026-12-21)
- **Język:** dokumentacja i komunikaty po polsku; kod po angielsku
- **Remote Git:** `git@github.com:Kacpieee/kombain.git` (SSH)

## 1. Cel
Deterministyczny pipeline TypeScript (worker AgTech) oraz portal informacyjny `kombain.pl` (Astro Hybrid SSR), zastępujące stary workflow n8n (`Stary workflow - baza/master workflow.txt` + `worker.txt`). Worker pobiera i ocenia źródła AgTech, weryfikuje fakty w 3-stopniowej pętli review, generuje kontekstowe grafiki AI na R2 i zapisuje artykuły w PostgreSQL; frontend serwuje opublikowane wpisy przez Directus REST read-only na Cloudflare Pages.

## 2. Źródła prawdy
| Obszar | Ścieżka | Uwagi |
|---|---|---|
| Specyfikacja funkcjonalna (jedyne źródło) | `Dokumentacja Techniczna Projektu kombain.pl.md` | `read-only` (§3 DDL, §4 pipeline, §5 monorepo, §6 roadmap) |
| Reverse-engineering nodów n8n | `Stary workflow - baza/master workflow.txt`, `worker.txt` | `read-only` (10 nodów mastera, 27 workera — nie kopiować bugów 1:1) |
| Prompty pipeline'u | `apps/worker/src/prompts.ts` | źródło prawdy promptów LLM |
| Runbook VPS / R2 / Pages | `deploy/README.md` | wdrożenia, SQL, R2, Cloudflare |
| Kolejka, stan i rejestr długów | `docs/plans.md`, `docs/STATUS.md`, `docs/dlugi-i-ryzyka.md` | operacyjne pliki procesu |

> **Katalogi archiwalne/referencyjne (ignorowane w Git):** `Harness-base/` oraz `kombain pliki/` nie są źródłem prawdy dla zadań domenowych — nie otwierać i nie kopiować z nich kodu podczas codziennych tasków.

## 3. Architektura, monorepo i stack
- **VPS (Caddy):** PostgreSQL 16+ + Directus CMS (`https://cms.kombain.pl`, rola read-only `DIRECTUS_PUBLIC_READ_TOKEN`) + Worker Docker/Bun (cron ~6h, bezpośredni PG w sieci wewnętrznej).
- **Cloudflare:** Pages + Functions (Astro 4 Hybrid SSR, `output: "server"`, `Cache-Control: public, s-maxage=3600, stale-while-revalidate=86400`, 404 = `no-store`) + R2 (`https://media.kombain.pl`, webp).
- **Monorepo (`package.json` workspaces):**
  - `packages/db/{schema.sql,index.ts,queries.ts,candidates.ts,persist.ts,failures.ts,slug.ts}`
  - `apps/worker/src/{index.ts,cli.ts,config.ts,orchestrator.ts,pipeline.ts,prompts.ts,scripts/{upload-defaults.ts,check-sources.ts},services/{ingestion.ts,html-fetcher.ts,scraper.ts,triage.ts,llm.ts,research.ts,media.ts,review.ts,factcheck.ts,notify.ts},services/search/{deepseek.ts,query.ts}}`
  - `apps/web/src/{lib/{directus.ts,pagination.ts},layouts/,components/,pages/,styles/}`
  - `deploy/{README.md,worker.compose.yml,scripts/,sql/}`

| Warstwa | Wybór (twardy stack) |
|---|---|
| Runtime worker | Bun / Node 20 + TypeScript strict |
| DB | `pg` Pool (`DIRECT_DATABASE_URL` writer TCP na VPS/Actions, `DATABASE_URL` reader; `apps/web` wyłącznie przez Directus REST read-only po stronie serwera) |
| RSS / Scrape | `rss-parser`; listy: `ScrapingAnt API` + `cheerio`; artykuły: direct `fetch` UA Chrome 10s → fallback ScrapingAnt przy `403/429/CF` → `linkedom + @mozilla/readability` → `sanitize-html` |
| LLM runtime (VPS) | **Decyzyjny** (Bramkarz, triage, dystylacja researchu, sędzia R3): DeepSeek Chat API `deepseek-flash` (`DECISION_PROVIDER=deepseek`; rollback `gemini` → `gemini-3.1-flash-lite`). **Redakcyjny / recenzencki** (Redaktor, R1, R2, Repair): `@google/genai` `gemini-4-hydrogen`. **Research i weryfikacja R3:** DeepSeek Search/Fetch (`api.deepseek.com/v1/tools/*`), fallback SERP (ScrapingAnt + DuckDuckGo HTML); rollback `SEARCH_PROVIDER=gemini` / `VERIFY_PROVIDER=gemini` → `gemini-4-hydrogen` z groundingiem. Walidacja `zod`, timeouty `AbortController`. Modele dev-harnessu nigdy nie są używane na VPS. |
| Media | Tematy ogólne (`needs_real_photo=false`): generowane AI (`IMAGE_PROVIDER=gemini` domyślnie `gemini-3.1-flash-lite-image`, opcjonalnie `fal` REST `fal-ai/flux/schnell`, lub `off`; `ARTICLE_IMAGES_MIN=2`..`ARTICLE_IMAGES_MAX=3`, okładka + 1–2 zdjęcia śródtekstowe po R1–R3) → `sharp` 1200×675 `webp q80` → S3 SDK na R2 `articles/{slug}-{hash8}.webp` + `-inline-{n}-{hash8}.webp` + fallback `defaults/{slug}.webp`. Konkretne maszyny/pojazdy/drony/roboty (`needs_real_photo=true`): worker pomija całą generację AI i odkłada `draft` (`media_status='pending_media'`, `needs_human_check=true`); oficjalne zdjęcia prasowe (okładka i śródtekstowe) dopinane wyłącznie przez deterministyczne CLI (`attach-media`, `attach-inline-media`, `remove-inline-media`: RAM-only, SSRF/25 MB/`sharp` ≤1200 px bez upscalingu, ratio `1.1..2.6`, WebP 60–150 KB, bez EXIF, content-hash na R2, obowiązkowe `image_attribution` + wewnętrzne `image_source_url` / `inline_media_meta` poza `Public API` oraz deterministyczny reconcile źródeł prasowych jako `kind: "media"` w `articles.external_refs` także w `generate-ai-media` i `regenerate-ai-media`), z awaryjnym `generate-ai-media` i selektywną regeneracją `regenerate-ai-media` (`cover`, `inline:<N>`, `all`, content-hash na R2) oraz opcjonalnym, fail-open Cloudflare URL Cache Purge dla `published`. |
| Web | Astro 4 + `@astrojs/cloudflare`, `output: "server"` |

## 4. Twarde inwarianty projektu (łamanie = fail taska)
1. **Limity i współbieżność:** `MAX_PUBLISHED_PER_RUN=2`, `MAX_PUBLISHED_PER_DAY=3`, max 15 URL/źródło, `p-limit(5)` na fan-out.
2. **Normalizacja i dedup URL:** względne → bezwzględne, strip `utm_*/fbclid/&amp;`, dedup w pamięci + sprawdzenie w DB przed scrapem.
3. **Scrape:** standardowy `fetch` zawsze jako pierwszy, ScrapingAnt wyłącznie jako fallback. Licznik `scrape_fallback_used` na run.
4. **Ekstrakcja i media:** czysty tekst ≥800 znaków, inaczej `rejected` z `rejection_reason='Tekst zbyt krótki'`. Bez regex-stripów menu/stopek. Worker nigdy nie scrapuje ani nie re-hostuje cudzych `og:image` z portali newsowych. Tematy ogólne (`needs_real_photo=false`) dostają grafiki AI (lub własny `defaults/{slug}.webp`). Dla konkretnych maszyn/pojazdów/dronów/robotów (`needs_real_photo=true`) worker nie generuje obrazów AI (ani okładki, ani inline) i zapisuje `draft` (`media_status='pending_media'`); oficjalne zdjęcia producenta (okładka i inline `<figure>`) dopinane są wyłącznie przez deterministyczne CLI (`attach-media`, `attach-inline-media`, `remove-inline-media` — WebP w RAM, content-hash na R2, obowiązkowa atrybucja i wewnętrzny audit trail `image_source_url`/`inline_media_meta` poza publicznym HTML i `Public API`, z deterministyczną synchronizacją źródeł prasowych jako `kind: "media"` w `external_refs`), a regeneracja AI przez `generate-ai-media` / `regenerate-ai-media` (z content-hashem na R2 i sprzątaniem nieużywanych źródeł `kind: "media"`) — zawsze z zatwierdzeniem człowieka (domyślnie `draft`, a dla `published` wyłącznie z `--force` bez utraty `published_at`).
5. **Bramkarz (`deepseek-flash` / rollback `gemini-3.1-flash-lite`, historia 30d z limitem i lazy cache):** schema `{is_duplicate,is_relevant,reason,category: enum 6}`. `is_duplicate||!is_relevant` → `rejected` z `reason`. Kategoria spoza enuma → blokada persist.
6. **Redaktor (`gemini-4-hydrogen`, 1 szablon × 6 person `CATEGORY_PERSONAS`):** `content_html` tylko `p/h2/h3/strong/em/ul/ol/li` (plus wstrzykiwane po R1–R3 `<figure>` mediów AI), `title≤60`, `slug` bez polskich znaków, `tldr` 3–5, `tags≤4` lowercase, `tech_summary{podmiot,technologia,cel_wdrozenia}`. Link `Źródło:` doklejany z `source_url` w kodzie, nigdy z LLM.
7. **Review 3-stopniowe (blokujące do `draft`, nigdy do `rejected`):**
   - R1 technical (bez searchu): HTML/meta/struktura. Fail → 1× retry.
   - R2 extract (bez searchu): atomy `supported-by-source/external/inference`. `inference` bez dowodu → wycięcie.
   - R3 verify (DeepSeek Search+Fetch + sędzia `deepseek-flash`; rollback `VERIFY_PROVIDER=gemini`): tylko atomy `external` → `{confirmed/refuted/uncertain + evidence URL}`. `refuted` / `uncertain` → max 1× bounded repair Redaktora (`REPAIR_MAX_ATTEMPTS=1` z `EditorFeedback`), potem `draft` (+ `needs_human_check` dla `uncertain`). Po repair pełny `R1 → R2 → R3`; publikacja wyłącznie gdy clean. `search_error`/`max_atoms_cap`/błąd LLM/R1 fail = `draft` bez repair.
8. **Stany (ochrona przed utratą dobrego tematu):**
   - `rejected` = tylko permanentne (za krótki, `is_relevant=false`, `is_duplicate=true`). Dedup blokuje ponowienie.
   - `draft`/`needs_human_check` = fail review po nieudanym repair, błąd LLM, `refuted/uncertain`. **Decyzja Architekt (2026-12-23):** drafty są obsługiwane ręcznie w Directusie; automatyczny retry przez dedup/upsert jest wyłączony i istniejący draft nie jest automatycznie ponawiany.
   - `published` = wyłącznie po zielonym R1+R2+R3.
   - Ciche porzucenia (duplikat URL, duplikat semantyczny bramki) = licznik + log JSONL, bez wiersza w DB.
9. **Persist i SQL:** `category_id NOT NULL`, `slug UNIQUE` (kolizja → 4-znakowy suffix), tagi `ON CONFLICT(slug)`, link `ON CONFLICT DO NOTHING`, całość w transakcji `BEGIN/COMMIT`. Wyłącznie zapytania parametryzowane (zakaz interpolacji `{{ }}`). `source_url` zawsze z wejścia `processArticle(link)`.
10. **Web i cache:** w `apps/web` `output: "server"`, nagłówki `Cache-Control: public, s-maxage=3600, stale-while-revalidate=86400` (404 = `no-store` + `noindex`) nienaruszalne, token Directusa wyłącznie po stronie serwera.
11. **Sekrety (twarde):** nigdy w repo ani w diffie: `.env`, `.env.*` (poza `.env.example`), `deploy/worker.env`, `deploy/*.local.yml`, `docs/vps-inventory.md`, `GEMINI_API_KEY`, `SCRAPINGANT_API_KEY`, `DEEPSEEK_API_KEY`, `FAL_API_KEY`, `DIRECTUS_PUBLIC_READ_TOKEN`, `TELEGRAM_BOT_TOKEN`, `R2_SECRET_ACCESS_KEY`, `COMPLETION_WEBHOOK_SECRET`, `COMPLETION_WEBHOOK_BEARER_TOKEN`, `CF_CACHE_PURGE_TOKEN`, JWT, `*.pem`, `*.key`, `*.sqlite`.
12. **Zadania `OPS (użytkownik, VPS)`:** pozycje oznaczone `OPS (użytkownik, VPS)` w `docs/plans.md` wymagają SSH po stronie Architekta — nie uruchamiać ich lokalnie; zgłosić status i zapytać Architekta o kolejny task kodowy.

## 5. Klasyfikacja trybu `[FAST]` vs `[CORE]`
- **`[FAST]`:** Astro UI, CSS, layout, copy, `directus.ts` (read-only), proste poprawki narzędziowe bez zmian w bazie/pipeline/sekretach.
- **`[CORE]`:** DB DDL (`packages/db/`), `queries.ts`/`candidates.ts`/`persist.ts`/`failures.ts`, prompty (`prompts.ts`), `llm.ts`/`review.ts`/`factcheck.ts`/`research.ts`/`triage.ts`/`pipeline.ts`/`orchestrator.ts`, `cli.ts`, `notify.ts`, tabela `sources`, `media.ts`/R2, cron, sekrety, upgrade Astro major, przyszły bot VPS (ZeroClaw).

## 6. Weryfikacja
- **Automatyczna (bramka główna):** `python3 scripts/verify.py` (Coder: pełny log; Orkiestrator: `python3 scripts/verify.py --compact`). Obejmuje B0 (pliki harnessu, placeholdery, higiena git/zakazane pliki) + checki projektowe (`secrets-diff`, `prompts-lint`, `sql-params`, `tsc`, `vitest`, `astro-build`).
- **Testy integracyjne PostgreSQL 16 (Docker):** `bash scripts/db-test.sh` — obowiązkowe przy zmianach w `packages/db/` lub `persist.ts` (jeśli lokalnie brak Dockera, zgłoś jako `Pending manual proof` / ograniczenie).
- **Manual / Live proof:**
  - `apps/web`: podgląd desktop + mobile (320–1440 px), brak poziomego overflow, konsola bez błędów.
  - `apps/worker`: `scripts/worker-run.sh check-env` / `run --dry-run` (lub `scripts/check-sources.sh` dla źródeł).
- **Dodatkowe pliki zakazane w git (`EXTRA_FORBIDDEN_PATTERNS`):** `deploy/worker.env`, `deploy/worker.env.*`, `deploy/*.local.yml`, `docs/vps-inventory.md`.

## 7. Baza wiedzy o infrastrukturze VPS (`/srv/ops`)
Na serwerze VPS (`ssh vps-ovh`) działa centralne repozytorium Git z dokumentacją i stanem infrastruktury w `/srv/ops` (`AGENTS.md`, `VPS_MAP.md` jako Single Source of Truth, `projects/kombain.md` max 15–20 linii, `scripts/snapshot.sh`, `state/{docker,ports,crons,caddy,systemd}.txt`).

**Obowiązkowe zasady:**
1. **Przed** zmianą portów, domen, `Caddyfile`, sieci Dockera, baz danych, usług systemd, cronów lub sposobu wdrożenia sprawdź `/srv/ops/VPS_MAP.md`, `/srv/ops/projects/kombain.md` oraz odpowiednie pliki w `/srv/ops/state/`.
2. **Po** każdej takiej zmianie na VPS: zaktualizuj `/srv/ops/VPS_MAP.md` (przy zmianie mapowania domeny, portu, bazy, sieci, powiązania lub crona) oraz `/srv/ops/projects/kombain.md` (limit max 15–20 linii — tylko specyfika wdrożenia i rzeczy nieoczywiste), uruchom `/srv/ops/scripts/snapshot.sh` (sam zrobi `git add` i commit `auto-snapshot YYYY-MM-DD HH:MM` przy realnych zmianach) i potwierdź czyste `git -C /srv/ops status`.
3. **Bezwzględny zakaz sekretów:** nigdy nie zapisuj ani nie commituj w `/srv/ops` haseł, tokenów, kluczy API ani zawartości plików `.env*` (podawaj najwyżej same nazwy zmiennych).
4. **Nie zmieniaj** tożsamości Gita w `/srv/ops` (lokalnie ustawione `user.name` / `user.email`).
5. **Brak uprawnień zapisu w `/srv/ops` lub do `snapshot.sh`:** zatrzymaj się i wypisz dokładną listę zmian do naniesienia w `/srv/ops/VPS_MAP.md` i `/srv/ops/projects/kombain.md`, zamiast je pomijać.

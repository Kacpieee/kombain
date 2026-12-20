# AGENTS.md — kombain.pl (automatyzacja AgTech bez n8n)

Jesteś agentem kodującym w monorepo **kombain.pl**.
Budujesz i rozwijasz deterministyczny pipeline TypeScript + frontend Astro SSR zastępujący `Stary workflow - baza/master workflow.txt` + `worker.txt`.

Źródło prawdy funkcjonalnej: **wyłącznie** `Dokumentacja Techniczna Projektu kombain.pl.md` (§3 DDL, §4 pipeline, §5 monorepo, §6 roadmap).
Źródło reverse-engineeringu: `Stary workflow - baza/*.txt` (10 nodów mastera, 27 nodów workera — nie kopiować bugów 1:1, patrz §2).
Kolejka pracy: `docs/plans.md` (najwyższy `TERAZ`) + `docs/STATUS.md` (dziennik) + `docs/dlugi_i_ryzyka.md` (rejestr nieblokujących `DR-N`). Jeden task na raz.

> [!CAUTION]
> **Katalogi archiwalne/referencyjne (ignorowane w Git):** `Harness-base/` (wzorzec z innego projektu) oraz `kombain pliki/` (stare materiały strony) nie są źródłem prawdy dla zadań domenowych — nie otwieraj ich ani nie kopiuj z nich kodu podczas codziennych tasków.

### Środowiska dev-harness vs runtime VPS
- **Dev-harness (lokalnie, 3 niezależne tryby + zachowane `.opencode/`):**
  1. **Samo Antigravity (`agy`)** — `.agents/plugins/kombain-harness/` (`/next`, `/fast`, `/core`, `/shape`, `/review`, `/verify`, `/verify-db`, `/pomoc`).
  2. **Samo Mistral Vibe (`vibe`)** — `.vibe/` (DeepSeek V4.1-Flash-1017 `high`, te same komendy `/`).
  3. **Mix w Herdr (`agy` + `vibe`)** — `.agents/plugins/kombain-herdr-vibe/` (**Gemini 4 Neon High** planuje, kształtuje, weryfikuje i reviewuje; **Mistral Vibe · DeepSeek V4.1-Flash-1017 High** koduje; komendy `/herdr-vibe-*`).
  Pełny opis: `docs/instrukcja-harness.md`.
- **Runtime (VPS, poza dev-harnessem):** model decyzyjny (Bramkarz, triage, dystylacja researchu, sędzia R3) — **DeepSeek Chat API (`deepseek-flash`, czyli DeepSeek-V4.1-Flash)** (`DECISION_PROVIDER=deepseek`; rollback `DECISION_PROVIDER=gemini` → `gemini-3.1-flash-lite`); model redakcyjny i recenzencki (Redaktor, R1, R2, Repair) — Google API (**`gemini-4-hydrogen`**); **research i weryfikacja faktów — DeepSeek Search/Fetch API** (`api.deepseek.com/v1/tools/*`, szeroki zasięg źródeł, fallback SERP przez ScrapingAnt). Review R3 domyślnie DeepSeek Search/Fetch + sędzia DeepSeek; `VERIFY_PROVIDER=gemini` jako rollback na `gemini-4-hydrogen` z groundingiem. Model dev-harnessu Antigravity (Neon 4) NIE jest używany na VPS.

Remote: `git@github.com:Kacpieee/kombain.git` (SSH). Po każdym tasku: zamknięta pętla `scripts/verify.sh` ↔ `Reviewer` → **1 commit Conventional** → `git push origin`.

---

## 0. Architektura docelowa i stan monorepo (z Dokumentacji §2)

- **VPS (Caddy):** PostgreSQL 16+ + Directus CMS (`https://cms.kombain.pl`, rola read-only `DIRECTUS_PUBLIC_READ_TOKEN`) + Worker Docker/Bun (cron ~6h, bezpośredni PG w sieci wewnętrznej).
- **Cloudflare:** Pages + Functions (Astro Hybrid SSR, `Cache-Control: public, s-maxage=3600, stale-while-revalidate=86400`, 404 = `no-store`) + R2 (`https://media.kombain.pl`, webp).
- **Monorepo:**
  - `packages/db/{schema.sql,index.ts,queries.ts,persist.ts,failures.ts,slug.ts}`
  - `apps/worker/src/{index.ts,cli.ts,config.ts,orchestrator.ts,pipeline.ts,prompts.ts,scripts/upload-defaults.ts,services/{ingestion.ts,scraper.ts,llm.ts,research.ts,media.ts,review.ts,factcheck.ts,notify.ts},services/search/{deepseek.ts,query.ts}}`
  - `apps/web/src/{lib/directus.ts,layouts/,components/,pages/,styles/}`
  - `deploy/{README.md,worker.compose.yml,scripts/,sql/}`

## 1. Tech stack (twardy)

| Warstwa | Wybór |
|---|---|
| Runtime worker | Bun / Node 20 + TypeScript strict |
| DB | `pg` Pool (writer TCP na VPS/Actions, reader przez Directus REST na web) |
| RSS | `rss-parser` |
| Scrape listy | `ScrapingAnt API` + `cheerio` |
| Scrape artykułu | `fetch` UA Chrome 10s → fallback ScrapingAnt przy `403/429/CF-Just a moment` → `linkedom + @mozilla/readability` → `sanitize-html` |
| LLM | **DeepSeek Chat API** `deepseek-flash` (DeepSeek-V4.1-Flash — decyzyjny: triage, gate, dystylacja researchu, sędzia R3; rollback `DECISION_PROVIDER=gemini` → `gemini-3.1-flash-lite`) + `@google/genai` **`gemini-4-hydrogen`** (Redaktor, R1/R2/Repair, rollback search/verify grounding); **DeepSeek Search/Fetch** (`api.deepseek.com/v1/tools/*`), fallback SERP (ScrapingAnt + DuckDuckGo HTML), walidacja `zod`, timeouty `AbortController` |
| Media | 100% generowane AI (`IMAGE_PROVIDER=gemini` domyślnie `gemini-3.1-flash-lite-image`, opcjonalnie `fal` REST `fal-ai/flux/schnell`, lub `off`; zero re-hostingu cudzych `og:image`; `ARTICLE_IMAGES_MIN=2`..`ARTICLE_IMAGES_MAX=3`, okładka + 1–2 zdjęcia śródtekstowe wstrzykiwane po R1–R3) → `sharp` 1200x675 `webp q80` → S3 SDK na R2 `articles/{slug}-{hash8}.webp` + `articles/{slug}-{hash8}-inline-{n}.webp` + fallback okładki `defaults/{slug}.webp` |
| Web | Astro 4 + `@astrojs/cloudflare`, `output: "server"` |
| Lint/test | `tsc --noEmit`, `vitest`, `scripts/db-test.sh` (PG 16 Docker), `scripts/verify.sh` |

## 2. Twarde reguły pipeline (łamanie = fail taska)

1. **Limity:** `MAX_PUBLISHED_PER_RUN=2`, max 15 URL/źródło, `p-limit(5)` na fan-out.
2. **URL:** względne → bezwzględne, strip `utm_*/fbclid/&amp;`, dedup w pamięci + `SELECT 1 FROM articles WHERE source_url=$1` przed scrapem.
3. **Scrape:** standardowy `fetch` najpierw, ScrapingAnt tylko jako fallback. Licznik `scrape_fallback_used` na run.
4. **Ekstrakcja:** czysty tekst ≥800 znaków, inaczej `rejected` z `rejection_reason='Tekst zbyt krótki'`. Bez regex-stripów menu/stopek. Cudze `og:image` ze stron źródłowych nigdy nie są pobierane ani hostowane na R2 (okładki wyłącznie AI lub własny `defaults/{slug}.webp`).
5. **Bramkarz (`deepseek-flash` / rollback `gemini-3.1-flash-lite`, historia 30d z limitem i lazy cache):** schema `{is_duplicate,is_relevant,reason,category: enum 6}`. `is_duplicate||!is_relevant` → `rejected` z `reason`. Kategoria spoza enuma → blokada persist.
6. **Redaktor (`gemini-4-hydrogen`, 1 szablon × 6 person CATEGORY_PERSONAS):** `content_html` tylko `p/h2/h3/strong/em/ul/ol/li`, `title≤60`, `slug` bez PL, `tldr` 3-5, `tags≤4` lowercase, `tech_summary{podmiot,technologia,cel_wdrozenia}`. Link `Źródło:` doklejany z `source_url` w kodzie, nigdy z LLM. Redaktor zwraca też `external_refs[]` do review.
7. **Review 3-stopniowe (`gemini-4-hydrogen` dla R1/R2/Repair + DeepSeek dla sędziego R3, blokujące do `draft`, nie do `rejected`):**
   - R1 technical (bez searchu): HTML/meta/struktura. Fail → 1x retry.
   - R2 extract (bez searchu): atomy `supported-by-source/external/inference`. `inference` bez dowodu → do wycięcia.
   - R3 verify (DeepSeek Search+Fetch + sędzia `deepseek-flash`; rollback `VERIFY_PROVIDER=gemini` → `gemini-4-hydrogen` z search grounding): tylko atomy `external` → `{confirmed/refuted/uncertain + evidence URL}`. `refuted` → 1× repair Redaktora, `uncertain` → 1× repair, potem `draft` (+ `needs_human_check` dla `uncertain`).
   - **Bounded repair (`REPAIR_MAX_ATTEMPTS=1`):** R1 retry i repair po R2/R3 dostają `EditorFeedback` (poprzedni artykuł + issues). Po repair pełny `R1 → R2 → R3`; publikacja tylko gdy clean. `search_error`/`max_atoms_cap`/błąd LLM/R1 fail = draft bez repair.
8. **Stany (krytyczne — chroni przed utratą dobrego tematu):**
   - `rejected` = tylko permanentne: za krótki, `is_relevant=false`, `is_duplicate=true`. Dedup blokuje ponowienie.
   - `draft`/`needs_human_check` = fail review po nieudanym repair, błąd LLM, `refuted/uncertain`. Dedup NIE blokuje: retry robi `ON CONFLICT(source_url) DO UPDATE`.
   - `published` = tylko po zielonym R1+R2+R3.
   - Ciche porzucenia (duplikat URL, duplikat semantyczny bramki) = licznik + log JSONL, bez wiersza w DB.
9. **Persist:** `category_id NOT NULL`, `slug UNIQUE` (kolizja → 4-znak suffix), tagi `ON CONFLICT(slug)`, link `ON CONFLICT DO NOTHING`, całość w `BEGIN/COMMIT`. `source_url` zawsze z wejścia `processArticle(link)`, nigdy z dumpa historii ani `Loop Over Items`.
10. **Odpady i Web:** `text_content` = HTML redaktora po sanityzacji, `image_url` = R2 lub default kategorii, `published_at=NOW()` przy publish. W `apps/web`: `output: "server"`, nagłówki cache (`s-maxage=3600, stale-while-revalidate=86400`, 404 = `no-store`) nienaruszalne, token Directusa wyłącznie po stronie serwera.

## 3. Dwie prędkości pracy: `[FAST]` vs `[CORE]`

*(Mapowanie 1:1 na dawne etykiety `[SAFE]` = `[FAST]` i `[CRITICAL]` = `[CORE]`.)*

- **`[FAST]`** (Astro UI, CSS, layout, copy, `directus.ts` read-only, proste poprawki narzędziowe bez zmian w bazie/pipeline/sekretach): pomiń `shaper`, napisz zwięzły mini-brief wg `.agents/templates/task-prompt.md`, zaimplementuj kod i testy, przejdź zamkniętą pętlę `scripts/verify.sh` ↔ `Reviewer`.
- **`[CORE]`** (DB DDL, `queries.ts`/`persist.ts`/`failures.ts`, prompty `prompts.ts`, `llm.ts`/`review.ts`/`factcheck.ts`/`research.ts`, `cli.ts`, `notify.ts`, tabela `sources`, `media.ts`/R2, cron, sekrety, upgrade Astro major, przyszły bot operacyjny 24/7 na VPS typu ZeroClaw): przed kodowaniem obowiązkowa analiza **Shaper & Pre-Mortem** wg `.agents/roles/shaper.md` (UX/Web check + ryzyka PG/LLM/kosztów/R2/bota + bramka `TERAZ vs KIEDYŚ`). Bloker decyzyjny → **STOP** + pytanie do architekta.

## 4. Sekrety (twarde)

Nigdy w repo ani w diffie: `.env`, `.env.*` (poza `.env.example`), `deploy/worker.env`, `deploy/*.local.yml`, `docs/vps-inventory.md`, `GEMINI_API_KEY`, `SCRAPINGANT_API_KEY`, `DEEPSEEK_API_KEY`, `FAL_API_KEY`, `DIRECTUS_PUBLIC_READ_TOKEN`, `TELEGRAM_BOT_TOKEN`, `R2_SECRET_ACCESS_KEY`, JWT, `*.pem`, `*.key`, `*.sqlite`.
`GEMINI/SCRAPINGANT/DEEPSEEK/FAL/R2/TELEGRAM` tylko VPS/Docker env. `DATABASE_URL` (reader) vs `DIRECT_DATABASE_URL` (writer TCP). Strona/Functions używa wyłącznie Directus REST read-only po stronie serwera.

## 5. Git, commity, kolejka i długi techniczne

1. **Bootstrap (ZAWSZE w nowym oknie):** `AGENTS.md` → `docs/STATUS.md` → `docs/plans.md` → `git log -10` + `git status`.
2. **Kolejka:** bierz najwyższy `TERAZ` z `docs/plans.md`. `KIEDYŚ` nie istnieje dla wykonawcy. Jeśli najwyższa pozycja `TERAZ` to `OPS (użytkownik, VPS)` (wymaga SSH po stronie użytkownika), nie wykonuj jej lokalnie — zgłoś status i poproś architekta o wskazanie kolejnego zadania kodowego.
3. **Bramka pomysłów:** nowy pomysł bez werdyktu → MUSISZ dopytać `TERAZ vs KIEDYŚ` zanim wpiszesz go do `docs/plans.md`.
4. **Po implementacji (przed końcowym `verify.sh` i `Reviewer`em):** usuń wdrożony plan z `docs/plans.md` w całości → dopisz 1 linijkę do `docs/STATUS.md` → `Działa`; jeśli task naprawił wpis `DR-N` z `docs/dlugi_i_ryzyka.md` → usuń ten wpis i odnotuj w `docs/STATUS.md`.
5. **Rejestr `docs/dlugi_i_ryzyka.md`:** jeśli `Reviewer` w werdykcie `Approve` wskazał nowe istotne nieblokujące długi/ryzyka spoza scope, dopisz je (szablon `DR-N`) przed commitem (**wyjątek dokumentacyjny:** zmiana wyłącznie `docs/dlugi_i_ryzyka.md` po `Approve` nie wymaga kolejnej rundy `verify.sh`/Reviewera).
6. **Commit i push:** checklista `.agents/checklists/pre-commit.md` → `final-report.md` (wg `.agents/templates/final-report.md`) → `git status`/`git diff` (stage tylko pliki taska) → 1 Conventional Commit (`feat:/fix:/test:/refactor:/chore:/docs:`), **1 task = 1 commit** → `git push origin`. Zakaz `--force`, `--no-verify` i zmian `git config`.

## 6. Weryfikacja i Zamknięta Pętla (obowiązkowa)

Z roota repozytorium: `bash scripts/verify.sh` (oraz `bash scripts/db-test.sh` przy zmianach w `packages/db/` lub `persist.ts`). Brak `exit 0` lub brak `Approve` Reviewera po ostatniej zmianie kodu = **zakaz commita**.

- **Pętla 1 (Repair loop):** `log/błąd → reproduce → hipoteza (1) → minimal fix → regression test → rerun scripts/verify.sh` (max 3 próby → 4. fail = **STOP** + `.agents/templates/escalation.md`).
- **Pętla 2 (Review loop):** `scripts/verify.sh (exit 0) → Reviewer Runda X/3`:
  - `Approve` → (opcjonalnie nowe `DR-N` do `docs/dlugi_i_ryzyka.md`) → `final-report.md` → commit + push.
  - `Request changes` (`Runda < 3`) → poprawki → **WRÓĆ DO `scripts/verify.sh` (`exit 0`)** → `Reviewer Runda X+1/3`.
  - `Request changes` w `3/3` lub `Escalate` → **STOP** + `.agents/templates/escalation.md`.

Zakazy: nie wyłączaj testu/linta, nie refaktoryzuj poza scope, nie dodawaj zależności bez uzasadnienia w briefie, nie zmieniaj DDL/API bez zgody architekta, raportuj liczbowo (pass/fail).

## 7. Dokumenty do czytania przed kodem

| Temat | Plik |
|---|---|
| Spec pełna (jedyne źródło) | `Dokumentacja Techniczna Projektu kombain.pl.md` |
| Nody n8n (reverse-engineering) | `Stary workflow - baza/master workflow.txt`, `worker.txt` |
| Kolejka (jedyna) | `docs/plans.md` → najwyższy `TERAZ` |
| Dziennik stanu | `docs/STATUS.md` |
| Długi techniczne i ryzyka | `docs/dlugi_i_ryzyka.md` |
| Instrukcja 3 trybów harnessu | `docs/instrukcja-harness.md` |
| Kanoniczna pętla i role | `.agents/workflows/atomic-task.md`, `.agents/roles/{worker,shaper,reviewer}.md` |
| Prompty pipeline'u | `apps/worker/src/prompts.ts` |
| Runbook VPS / R2 / Pages | `deploy/README.md` |
| Legacy OpenCode (nietknięte) | `.opencode/skills/*/SKILL.md` |

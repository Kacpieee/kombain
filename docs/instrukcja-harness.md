# Instrukcja obsługi harnessów `kombain.pl`

Repozytorium `kombain.pl` posiada **3 aktywne, w pełni izolowane tryby pracy** nad jednym kanonicznym rdzeniem reguł (`AGENTS.md`, `.agents/roles/`, `.agents/workflows/atomic-task.md`, `.agents/templates/`, `.agents/checklists/`). Istniejący katalog `.opencode/` oraz `opencode.jsonc` pozostają nietknięte.

| Tryb | Ścieżka konfiguracji | Kiedy używać |
|---|---|---|
| **1. Antigravity (standalone)** | `.agents/plugins/kombain-harness/` | Gdy pracujesz wyłącznie w **Antigravity (`agy`)** — jeden ekosystem z natywnymi agentami (`kombain-fast` / `kombain-core`) i subagentami read-only (`shaper` / `reviewer`). |
| **2. Mistral Vibe (standalone)** | `.vibe/` | Gdy pracujesz wyłącznie w **Mistral Vibe (`vibe`)** z modelem **DeepSeek V4.1-Flash-1017 (`high`)** — agenci `kombain-fast` / `kombain-core`, subagenci `shaper` / `reviewer` i komendy `/`. |
| **3. Mix w Herdr (Agy + Vibe)** | `.agents/plugins/kombain-herdr-vibe/` | Gdy pracujesz w **Herdr** i chcesz rozdzielić role: **Gemini 4 Neon (High)** w `agy` planuje, kształtuje (`shaper`), weryfikuje i reviewuje, a **DeepSeek V4.1-Flash-1017 (`high`)** w sąsiednim panelu Mistral Vibe koduje. |

Wszystkie tryby są od siebie niezależne — uruchamianie jednego nie modyfikuje plików ani ustawień pozostałych.

---

## 1. Wspólny rdzeń procesu

Niezależnie od wybranego trybu każde zadanie przechodzi ten sam standard jakości:

1. **Bootstrap:** agent czyta `AGENTS.md` → `docs/STATUS.md` → `docs/plans.md` → `git log -10` + `git status`.
2. **Kolejka zadań:** źródłem jest wyłącznie `docs/plans.md` → sekcja `TERAZ` (jeden plan od góry; `KIEDYŚ` nie istnieje dla wykonawcy; zadania `OPS (użytkownik, VPS)` wykonuje użytkownik po SSH) albo wyraźne polecenie z czatu.
3. **Dwie prędkości — `[FAST]` vs `[CORE]`** *(odpowiedniki dawnych `[SAFE]` / `[CRITICAL]`)*:
   - **`[FAST]`** — Astro UI, CSS, copy, `directus.ts` (odczyt), proste poprawki narzędziowe. Pomija `shaper`, przechodzi od razu do mini-briefu.
   - **`[CORE]`** — DB DDL (`packages/db/`), `queries.ts`/`persist.ts`/`failures.ts`, prompty (`prompts.ts`), `llm.ts`/`review.ts`/`factcheck.ts`/`research.ts`, `cli.ts`, `notify.ts`, tabela `sources`, `media.ts`/R2, cron, sekrety, upgrade Astro major, przyszły bot 24/7 na VPS (ZeroClaw). Wymaga analizy **Shaper & Pre-Mortem** przed kodowaniem oraz ścisłego TDD.
4. **Zamknięta pętla weryfikacji (Closed Loop):**
   - `bash scripts/verify.sh` musi zwrócić `exit 0` (przy zmianach w `packages/db/` również `bash scripts/db-test.sh`; repair loop max 3 próby → 4. fail = STOP + `.agents/templates/escalation.md`).
   - Po zielonym `verify.sh` uruchamiany jest read-only **Reviewer** (`Runda 1/3` .. `3/3`).
   - Każda poprawka kodu po `Request changes` unieważnia poprzedni przebieg i wymaga ponownego `scripts/verify.sh` oraz kolejnej rundy Reviewera.
   - Dopiero po `Approve`: ewentualne dopisanie nowych nieblokujących `DR-N` do `docs/dlugi_i_ryzyka.md` → checklista `.agents/checklists/pre-commit.md` → raport `.agents/templates/final-report.md` → **1 Conventional Commit** → `git push origin`.

---

## 2. Tryb 1: Samo Antigravity (`.agents/plugins/kombain-harness/`)

### Jak uruchomić
```bash
cd "/home/Kacper/Projects/Kombain - automatyzacja"
agy
# lub z wymuszonym agentem głównym:
agy --agent kombain-fast
agy --agent kombain-core
```

### Agenci i subagenci (`agy agents` / `invoke_subagent`)

| Agent | Rola |
|---|---|
| **Domyślny agent** | Główny wykonawca — sam dobiera `[FAST]` lub `[CORE]`. |
| **`kombain-fast`** | Wymusza tryb **`[FAST]`** (z auto-eskalacją do `[CORE]` przy DB/pipeline/LLM/R2/sekretach). |
| **`kombain-core`** | Wymusza pełny rygor **`[CORE]`** (Shaper Pre-Mortem + TDD). |
| **`shaper`** | **Read-only** subagent Pre-Mortem i audytu UX/Web. |
| **`reviewer`** | **Read-only** subagent Fazy 2 (bramka commita, `Runda 1..3`). |
| **`research`** | Wbudowany subagent read-only do szerokiego przeszukiwania repo. |

### Komendy slash (`/`)

| Komenda | Działanie |
|---|---|
| `/pomoc` | Ściągawka trybu standalone Antigravity. |
| `/next` | Najwyższy plan `TERAZ` z `docs/plans.md` w pełnej zamkniętej pętli. |
| `/fast [zadanie]` | Tryb **`[FAST]`** (z auto-eskalacją do `[CORE]`). |
| `/core [zadanie]` | Tryb **`[CORE]`** (Shaper Pre-Mortem + TDD). |
| `/shape [temat]` | Read-only `shaper` dla pomysłu lub kolejnego planu. |
| `/review` | Read-only `reviewer` na bieżącym `git diff HEAD`. |
| `/verify` | Standardowy `bash scripts/verify.sh`. |
| `/verify-db` | Testy integracyjne PG 16 w Dockerze (`bash scripts/db-test.sh`) + `bash scripts/verify.sh`. |

---

## 3. Tryb 2: Samo Mistral Vibe (`.vibe/`)

### Jak uruchomić
```bash
cd "/home/Kacper/Projects/Kombain - automatyzacja"
vibe --model deepseek-v4-1-flash-1017 --thinking high
vibe --agent kombain-fast --model deepseek-v4-1-flash-1017 --thinking high
vibe --agent kombain-core --model deepseek-v4-1-flash-1017 --thinking high
```
> Katalog projektu musi być zaufany (`/trusted-folders` lub flaga `--trust`), inaczej Vibe nie załaduje `.vibe/`.

### Agenci (`/agent <nazwa>` albo `--agent`)

| Agent | Plik | Typ | Rola |
|---|---|---|---|
| **`default`** | — | główny | Domyślny agent Vibe — sam klasyfikuje `[FAST]` vs `[CORE]`. |
| **`kombain-fast`** | `.vibe/agents/kombain-fast.toml` | główny | Wymusza ścieżkę **`[FAST]`**. |
| **`kombain-core`** | `.vibe/agents/kombain-core.toml` | główny | Wymusza pełny rygor **`[CORE]`**. |
| **`shaper`** | `.vibe/agents/shaper.toml` | subagent (read-only) | Audyt UX/Web + Pre-Mortem (`disabled_tools = ["write_file", "edit", "search_replace"]`). |
| **`reviewer`** | `.vibe/agents/reviewer.toml` | subagent (read-only) | Faza 2: `git status` + `git diff HEAD`, werdykt `Runda X/3`. |

Komendy `/` w `.vibe/skills/`: `/pomoc`, `/next`, `/fast`, `/core`, `/shape`, `/review`, `/verify`, `/verify-db` (wywołują subagentów przez `agents.spawn` z `config_name: "shaper"` / `"reviewer"`).

---

## 4. Tryb 3: Mix w Herdr — Neon 4 High + Mistral Vibe DeepSeek High (`.agents/plugins/kombain-herdr-vibe/`)

### Podział ról

| Rola | Środowisko i model | Odpowiedzialność |
|---|---|---|
| **Orkiestrator / Planista / Shaper / Reviewer** | Antigravity (`agy`) — **Gemini 4 Neon (High)** | Bootstrap, `shaper` Pre-Mortem (`[CORE]`), mini-brief + plan techniczny, nadzór panelu kodera, aktualizacja `docs/plans.md` + `docs/STATUS.md` + zamkniętych `DR-N`, autorytatywny `scripts/verify.sh` (i `db-test.sh`), pętla `reviewer` (Runda 1..3), nowe `DR-N`, `final-report.md`, `git commit`, `git push origin`. |
| **Koder wykonawczy** | Mistral Vibe TUI (sąsiedni panel Herdr) — **DeepSeek V4.1-Flash-1017 (`high`)** (`deepseek-v4-1-flash-1017 --thinking high`) | Implementacja kodu i testów wg briefu, celowane testy (`npx tsc --noEmit`, `npx vitest run <pliki>`, `npm run build --workspace @kombain/web`), poprawki po `verify.sh` i uwagach Reviewera w ciągłej sesji taska. |

### Jak uruchomić krok po kroku
1. Uruchom Herdr: `herdr`
2. W panelu projektu uruchom Antigravity z modelem **Gemini 4 Neon (High)**:
   ```bash
   agy --model gemini-4-neon-high
   # opcjonalnie z dedykowanym agentem głównym:
   agy --model gemini-4-neon-high --agent herdr-vibe-lead
   ```
3. Wpisz jedną z komend **`/herdr-vibe-*`** — Antigravity podzieli panel (`--no-focus`), uruchomi Mistral Vibe jako `kb-vibe-<workspace_id>` z modelem `deepseek-v4-1-flash-1017` i `--thinking high` oraz poprowadzi całą pętlę.

### Komendy slash (`/herdr-vibe-*`)

| Komenda | Działanie |
|---|---|
| `/herdr-vibe-pomoc` | Ściągawka trybu Mix (Herdr + Vibe). |
| `/herdr-vibe-next [uwagi]` | Najwyższy plan `TERAZ` → pełna pętla `Neon 4 High (plan/shape) → Vibe DeepSeek High (kod) → Neon 4 High (docs + verify.sh ↔ reviewer 1..3 → commit → push)`. |
| `/herdr-vibe-fast [zadanie]` | Pełna pętla Mix w trybie **`[FAST]`** (z auto-eskalacją do `[CORE]`). |
| `/herdr-vibe-core [zadanie]` | Pełna pętla Mix w trybie **`[CORE]`** (`shaper` + TDD). |
| `/herdr-vibe-code [opis]` | Deleguje już uzgodniony plan z bieżącej rozmowy (np. po `/plan`) do panelu Vibe, a potem robi `verify.sh` + `reviewer`. |
| `/herdr-vibe-status [akcja]` | Sterowanie panelem kodera: `status` (domyślnie), `start`, `fresh`, `read [N]`, `wait`, `stop`, `config`. |

### Izolacja i zabezpieczenia mostka Herdr+Vibe
- **Izolowany `VIBE_HOME`:** generowany w `/tmp/kombain-herdr-vibe-<uid>-<ws>/vibe-home/` (własny `config.toml`, agent `herdr-vibe-coder`, `hooks.toml`, `sessions/` w `/tmp`). Kopiuje `trusted_folders.toml` i symlinkuje `~/.vibe/.env` — nigdy nie modyfikuje `~/.vibe/config.toml`.
- **Protokół stanu bez zgadywania TUI:** hooki `pre_agent` → `working`, `post_agent` → `idle` (+ zapis `last-response.md`), `notification` → `blocked`.
- **Twarde blokady hookiem `pre_tool` (`herdr-vibe-guard.sh`, fail-closed bez `jq`):**
  - destrukcyjny git: `git commit`, `git push`, `git reset --hard`, `git checkout --`, `git clean -f`, `git stash drop/clear`,
  - operacje produkcyjne/zdalne: `ssh`, `scp`, `release-worker.sh`, `wrangler pages deploy`,
  - odczyt/zapis sekretów: wszystkie pliki `*.env` i `.env.*` (poza `*.env.example` — w tym `deploy/worker.env`, `deploy/.env`, `.env.local`, `apps/web/.env`), `deploy/*.local.yml`, `docs/vps-inventory.md`, `*.pem`, `*.key`, `*.sqlite`,
  - zapis (zarówno narzędziami, jak i przez powłokę) w: `.opencode/`, `.vibe/`, `.agents/plugins/`, `.agents/AGENTS.md`, `AGENTS.md`, `docs/plans.md`, `docs/STATUS.md`, `docs/dlugi_i_ryzyka.md`, `Harness-base/`, `kombain pliki/`.
- **Delegacja przez `/tmp`:** długie briefy, logi `verify.sh` i uwagi Reviewera są zapisywane w `/tmp/kombain-herdr-vibe-<uid>-<ws>/` (nigdy w drzewie repo).

### Zmienne środowiskowe `herdr-vibe-coder.sh`

| Zmienna | Domyślna wartość | Zastosowanie |
|---|---|---|
| `HERDR_VIBE_MODEL` | `deepseek-v4-1-flash-1017` | Alias/ID modelu kodera w Mistral Vibe. |
| `HERDR_VIBE_THINKING` | `high` | Poziom myślenia (`none`, `low`, `high`, `max`). |
| `HERDR_VIBE_AGENT_ID` | `herdr-vibe-coder` | Profil agenta w izolowanym `VIBE_HOME`. |
| `HERDR_VIBE_NAME` | `kb-vibe-${HERDR_WORKSPACE_ID}` | Etykieta panelu kodera (`^[a-z][a-z0-9_-]{0,31}$`). |
| `HERDR_VIBE_TIMEOUT_MS` | `600000` (10 min) | Timeout oczekiwania na jedną turę kodera. |
| `HERDR_VIBE_START_TIMEOUT_MS` | `90000` (90 s) | Timeout startu TUI Vibe. |
| `HERDR_VIBE_STALL_TIMEOUT_MS` | `20000` (20 s) | Brak reakcji hooków = `exit 12`. |
| `HERDR_VIBE_DIRECTION` | `auto` | Kierunek podziału panelu: `auto`, `right`, `down`. |

---

## 5. Rozwiązywanie problemów i smoke-test

- **Poza Herdr (`HERDR_ENV != 1`):** tryb 3 wymaga `herdr`; tryby 1 (`agy`) i 2 (`vibe`) działają również w zwykłym terminalu.
- **`exit 10` (`blocked`):** panel Vibe czeka na decyzję albo zgłosił błąd — sprawdź zrzut z `stderr` lub `/herdr-vibe-status read`.
- **`exit 11` (`timeout`):** przy większym zadaniu `[CORE]` koder może pracować >10 min — sprawdź `/herdr-vibe-status` i użyj `/herdr-vibe-status wait` (nie wysyłaj briefu drugi raz).
- **`exit 12` (`stalled`):** sprawdź `/herdr-vibe-status read` i `/herdr-vibe-status config`, ewentualnie zresetuj panel przez `/herdr-vibe-status fresh`.
- **Sprzątanie `/tmp` po zamknięciu panelu:** po `/herdr-vibe-status stop` katalog `/tmp/kombain-herdr-vibe-<uid>-<ws>/` można bezpiecznie usunąć (`chmod -R u+w <dir> && rm -rf <dir>`).
- **Smoke-test mostka (wewnątrz Herdr):**
  ```bash
  .agents/plugins/kombain-herdr-vibe/scripts/herdr-vibe-coder.sh ensure --fresh
  .agents/plugins/kombain-herdr-vibe/scripts/herdr-vibe-coder.sh status
  .agents/plugins/kombain-herdr-vibe/scripts/herdr-vibe-coder.sh prompt --text "Odpowiedz jednym slowem: PONG"
  .agents/plugins/kombain-herdr-vibe/scripts/herdr-vibe-coder.sh read --lines 40
  .agents/plugins/kombain-herdr-vibe/scripts/herdr-vibe-coder.sh stop
  ```

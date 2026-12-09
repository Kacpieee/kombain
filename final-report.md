## Status
Done (Mode: [FAST])

## Summary
Przystosowano wielotrybowy harness z `Harness-base/` do monorepo `kombain.pl` z pełną czystością domenową (zero pozostałości `caloriecalc`/Flutter/Dart). Wdrożono wspólny kanoniczny rdzeń w `.agents/`, rejestr długów `docs/dlugi_i_ryzyka.md`, instrukcję `docs/instrukcja-harness.md` oraz 3 niezależne, nie kolidujące ze sobą tryby: samo Antigravity (`.agents/plugins/kombain-harness/`), samo Mistral Vibe (`.vibe/`) oraz Mix w Herdr (`.agents/plugins/kombain-herdr-vibe/`: Gemini 4 Neon High jako orkiestrator/planista/shaper/reviewer + Mistral Vibe `deepseek-v4-1-flash-1017 --thinking high` jako koder). Dodano `Harness-base/` do `.gitignore`, przeniesiono kanoniczne `checklists/` i `templates/` do `.agents/` (usuwając duplikaty z roota), zostawiono `.opencode/` nietknięte oraz wpisano przyszłego bota 24/7 (ZeroClaw + Telegram) jako pozycję `[CORE]` w `docs/plans.md` (`KIEDYŚ`).

## Changes
- `.gitignore` — dodano `Harness-base/`
- `AGENTS.md`, `.agents/AGENTS.md` (symlink `../AGENTS.md`) — ujednolicenie 3 trybów dev-harnessu, trybów `[FAST]`/`[CORE]`, realnego układu plików, obsługi `OPS (użytkownik, VPS)` i `docs/dlugi_i_ryzyka.md`
- `docs/plans.md`, `docs/STATUS.md`, `docs/dlugi_i_ryzyka.md` (nowy), `docs/instrukcja-harness.md` (nowy)
- `.agents/workflows/atomic-task.md`, `.agents/roles/{worker,shaper,reviewer}.md`, `.agents/checklists/pre-commit.md`, `.agents/templates/{task-prompt,final-report,escalation}.md` (przeniesione i zaktualizowane; usunięte duplikaty `checklists/` i `templates/` z roota)
- `.agents/plugins/kombain-harness/` (`plugin.json`, `rules/AGENTS.md`, 4 agenci, 8 skilli `/pomoc`, `/next`, `/fast`, `/core`, `/shape`, `/review`, `/verify`, `/verify-db`)
- `.vibe/` (4 profile agentów `.vibe/agents/*.toml`, 8 skilli `.vibe/skills/*/SKILL.md`)
- `.agents/plugins/kombain-herdr-vibe/` (`plugin.json`, `rules/AGENTS.md`, `agents/herdr-vibe-lead.md`, `prompts/vibe-coder.md`, `scripts/herdr-vibe-{coder,guard,state}.sh`, 6 skilli `/herdr-vibe-*`)
- Branch: `main`

## Verification (liczbowo, z ostatniego przebiegu po wszystkich poprawkach)
- `bash scripts/verify.sh`: PASS (exit 0)
- guardrails (sekrety/stage/SQL): PASS
- `npx tsc --noEmit`: PASS (0 błędów)
- `npx vitest run`: 361 passed, 0 failed, 33 skipped (`schema.pg.test.ts`, brak zmian DB)
- PG-docker (`scripts/db-test.sh`): skipped (brak zmian w `packages/db/` i `persist.ts`)
- Astro build (`apps/web`): PASS
- Dodatkowa walidacja harnessu:
  - pozostałości `caloriecalc`/Flutter/Dart: 0 trafień
  - składnia `bash -n` (3/3 skrypty), `jq empty` (2/2 `plugin.json`), `tomllib` (4/4 `.vibe/agents/*.toml`): PASS
  - testy regresyjne `herdr-vibe-guard.sh` (allow/deny JSON): 31/31 PASS
  - `agy agents`: wykryto 5/5 agentów (`herdr-vibe-lead`, `kombain-core`, `kombain-fast`, `reviewer`, `shaper`)
  - `git check-ignore -v Harness-base`: PASS (`.gitignore:14`)

## Review Loop Audit (obowiązkowe)
- Liczba rund Reviewera: 2
- Przebieg rund:
  - Runda 1: `Request changes` — 2 blokery (`herdr-vibe-coder.sh`: `print_blocked_viewport` zrzucał `$HERDR_PANE_ID` Orkiestratora zamiast panelu kodera; `herdr-vibe-guard.sh`: `.env.example` bez granicy przepuszczało `.env.example.local`, a `*.env`/`*.key` fałszywie blokowało `rg process.env`, `grep import.meta.env`, `jq -r ".key"`) + 2 drobne uwagi (`cmd_wait` stan `dispatched`/`idle_seq`, literówka w `vibe-coder.md`). Wszystkie naprawione.
  - Runda 2: `Approve` (wszystkie punkty z Rundy 1 potwierdzone jako `FIXED`, empiryczna weryfikacja guarda + `bash -n` + `git status`/`git diff HEAD`).
- Ostatni werdykt (po ostatniej edycji plików i ostatnim verify.sh — z jedynym wyjątkiem dopisania nowych `DR-1`/`DR-2` w `docs/dlugi_i_ryzyka.md` po `Approve`): `Approve`

## Risks
- Dopisano `DR-1` (warianty `<nazwa>.env.<sufiks>` w `herdr-vibe-guard.sh`) oraz `DR-2` (trwały zestaw testów regresyjnych `herdr-vibe-guard.sh`) w `docs/dlugi_i_ryzyka.md`.
- Smoke-test na żywo panelu Herdr+Vibe (`ensure --fresh` → `prompt PONG` → `stop`) gotowy do uruchomienia na życzenie użytkownika.

## Out of scope (celowo nietknięte)
- `apps/web/`, `apps/worker/`, `packages/db/`, `deploy/`, `scripts/verify.sh`, `.opencode/`, `opencode.jsonc`, `Harness-base/` (zignorowane), `kombain pliki/` (zignorowane).

## Next steps
- Opcjonalny smoke-test na żywo panelu Mix Herdr+Vibe (`PONG` + `stop`) w bieżącej sesji Herdr.
- W nowym oknie `agy` lub `vibe` sprawdzić `/pomoc` i `/herdr-vibe-pomoc` (dla `vibe` dodać projekt w `/trusted-folders`).
- Kontynuować zadania domenowe (OPS na VPS / przywrócenie artykułu w Directusie / `www.kombain.pl` / dalszy rozwój frontendu i workflow).

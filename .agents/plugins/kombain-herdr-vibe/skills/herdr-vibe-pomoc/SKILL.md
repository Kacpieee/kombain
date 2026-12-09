---
name: herdr-vibe-pomoc
description: Wyświetla ściągawkę trybu Mix Herdr+Vibe (Gemini 4 Neon High w Antigravity + Mistral Vibe z DeepSeek V4.1-Flash-1017 high) dla kombain.pl.
---

Nie uruchamiaj żadnych narzędzi ani nie czytaj plików. Wyświetl użytkownikowi dokładnie poniższą ściągawkę w czystym Markdownie:

# Ściągawka Mix Herdr + Mistral Vibe — `kombain.pl` (`Gemini 4 Neon High` ↔ `DeepSeek V4.1-Flash-1017 High`)

## 1. Jak uruchomić
1. Włącz Herdr: `herdr`
2. W panelu projektu uruchom Antigravity z modelem **Gemini 4 Neon (High)**:
   ```bash
   agy --model gemini-4-neon-high
   # opcjonalnie od razu z agentem orkiestrującym:
   agy --model gemini-4-neon-high --agent herdr-vibe-lead
   ```
3. Wywołaj dowolną komendę `/herdr-vibe-*` — Antigravity samo podzieli panel (`--no-focus`), uruchomi Mistral Vibe (`deepseek-v4-1-flash-1017 --thinking high`) i poprowadzi całą pętlę.

## 2. Podział ról
| Rola | Środowisko i model | Zakres |
|---|---|---|
| **Orkiestrator / Planista / Shaper / Reviewer** | Antigravity (`agy`) — **Gemini 4 Neon (High)** | Bootstrap, Shaper Pre-Mortem (`[CORE]`), mini-brief + plan, nadzór kodera, `docs/plans.md` + `docs/STATUS.md`, autorytatywny `scripts/verify.sh` (+ `db-test.sh`), zamknięta pętla `reviewer` (Runda 1..3), `docs/dlugi_i_ryzyka.md`, `final-report.md`, `git commit` + `git push`. |
| **Koder wykonawczy** | Mistral Vibe TUI (panel Herdr) — **DeepSeek V4.1-Flash-1017 (`high`)** | Implementacja kodu i testów, celowane sprawdzenia (`tsc`, `vitest`, `astro build`), poprawki po `verify.sh` i uwagach Reviewera w ciągłej sesji taska. |

## 3. Komendy pod `/`
| Komenda | Co robi |
|---|---|
| **`/herdr-vibe-pomoc`** | Wyświetla tę ściągawkę. |
| **`/herdr-vibe-next [uwagi]`** | Najwyższy plan `TERAZ` z `docs/plans.md` → pełna pętla `Neon 4 High → Vibe DeepSeek High → Neon 4 High`. |
| **`/herdr-vibe-fast [zadanie]`** | Pełna pętla Mix w trybie **`[FAST]`** (Astro UI/CSS/copy/read, z auto-eskalacją do `[CORE]`). |
| **`/herdr-vibe-core [zadanie]`** | Pełna pętla Mix w trybie **`[CORE]`** (`shaper` Pre-Mortem + TDD + testy PG/mocki). |
| **`/herdr-vibe-code [opis]`** | Deleguje uzgodniony plan z bieżącej rozmowy (np. po `/plan`) do panelu Vibe, potem `verify.sh` + `reviewer`. |
| **`/herdr-vibe-status [akcja]`** | Diagnostyka/sterowanie panelem kodera: `status` (domyślnie), `start`, `fresh`, `read [N]`, `wait`, `stop`, `config`. |

## 4. Izolacja i zabezpieczenia
- Pozostałe tryby (`.agents/plugins/kombain-harness/`, `.vibe/`, `.opencode/`) pozostają w 100% nietknięte.
- Panel kodera działa w izolowanym `VIBE_HOME` w `/tmp/kombain-herdr-vibe-<uid>-<ws>/vibe-home` (nie rusza `~/.vibe/config.toml`).
- Hook `pre_tool` (`herdr-vibe-guard.sh`, fail-closed) blokuje `git commit/push/reset --hard/clean -f`, `ssh/scp/release-worker.sh/wrangler pages deploy`, sekrety (`*.env` poza `*.env.example`, `deploy/worker.env`, `docs/vps-inventory.md`, `*.pem/*.key/*.sqlite`) oraz zapis w harnessach, `AGENTS.md`, `docs/plans.md`, `docs/STATUS.md`, `docs/dlugi_i_ryzyka.md`, `Harness-base/` i `kombain pliki/`.

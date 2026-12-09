---
name: pomoc
description: Wyświetla ściągawkę harnessu Antigravity (standalone) dla kombain.pl.
---

Nie uruchamiaj żadnych narzędzi ani nie czytaj plików. Wyświetl użytkownikowi dokładnie poniższą ściągawkę w czystym Markdownie:

# Ściągawka Harnessu Antigravity — `kombain.pl` (standalone)

## 1. Jak uruchomić
```bash
cd "/home/Kacper/Projects/Kombain - automatyzacja"
agy                        # domyślny agent (sam dobiera [FAST] / [CORE])
agy --agent kombain-fast   # wymuszony tryb [FAST] (Astro UI/CSS/copy/read)
agy --agent kombain-core   # wymuszony tryb [CORE] (DB/pipeline/LLM/R2/CLI/bot)
```

## 2. Komendy pod `/`
| Komenda | Co robi |
|---|---|
| **`/pomoc`** | Wyświetla tę ściągawkę. |
| **`/next`** | Najwyższy plan `TERAZ` z `docs/plans.md` w pełnej zamkniętej pętli (`verify.sh` ↔ `reviewer` → `final-report.md` → commit → push). |
| **`/fast [zadanie]`** | Tryb **`[FAST]`** (UI/CSS/copy/`directus.ts` read; z auto-eskalacją do `[CORE]`). |
| **`/core [zadanie]`** | Tryb **`[CORE]`** (`shaper` Pre-Mortem + TDD + zamknięta pętla). |
| **`/shape [temat]`** | Read-only analiza `Shaper & Pre-Mortem` (UX/Web + ryzyka PG/LLM/R2/bota + bramka `TERAZ vs KIEDYŚ`). |
| **`/review`** | Read-only subagent `reviewer` na aktualnym `git diff HEAD` (`Runda X/3`). |
| **`/verify`** | Uruchamia `bash scripts/verify.sh`. |
| **`/verify-db`** | Uruchamia `bash scripts/db-test.sh` (PG 16 Docker) + `bash scripts/verify.sh`. |

## 3. Pozostałe tryby w repo
- **Mix Herdr + Mistral Vibe (Neon 4 High ↔ DeepSeek V4.1-Flash-1017 High):** `/herdr-vibe-pomoc`
- **Samo Mistral Vibe:** `vibe --model deepseek-v4-1-flash-1017 --thinking high` → `/pomoc`
- **Pełna instrukcja:** `docs/instrukcja-harness.md`

---
name: pomoc
description: Wyświetla ściągawkę harnessu Mistral Vibe (standalone) dla kombain.pl.
---

Nie uruchamiaj żadnych narzędzi ani nie czytaj plików. Wyświetl użytkownikowi dokładnie poniższą ściągawkę w czystym Markdownie:

# Ściągawka Harnessu Mistral Vibe — `kombain.pl` (standalone)

## 1. Jak uruchomić
```bash
cd "/home/Kacper/Projects/Kombain - automatyzacja"
vibe --model deepseek-v4-1-flash-1017 --thinking high
vibe --agent kombain-fast --model deepseek-v4-1-flash-1017 --thinking high
vibe --agent kombain-core --model deepseek-v4-1-flash-1017 --thinking high
```
> Katalog musi być zaufany (`/trusted-folders` albo `--trust`), inaczej `.vibe/` się nie załaduje.

## 2. Agenci (`/agent <nazwa>`)
- **`default`** — sam klasyfikuje `[FAST]` vs `[CORE]`
- **`kombain-fast`** — wymusza `[FAST]` (Astro UI/CSS/copy/read, z auto-eskalacją)
- **`kombain-core`** — wymusza `[CORE]` (DB/pipeline/LLM/CLI/R2/bot VPS + Shaper + TDD)
- **`shaper` / `reviewer`** — subagenci read-only wywoływani przez `agents.spawn`

## 3. Komendy pod `/`
| Komenda | Co robi |
|---|---|
| **`/pomoc`** | Wyświetla tę ściągawkę. |
| **`/next`** | Najwyższy plan `TERAZ` z `docs/plans.md` w pełnej zamkniętej pętli. |
| **`/fast [zadanie]`** | Tryb **`[FAST]`** (z auto-eskalacją do `[CORE]`). |
| **`/core [zadanie]`** | Tryb **`[CORE]`** (`shaper` Pre-Mortem + TDD). |
| **`/shape [temat]`** | Spawn read-only subagenta `shaper`. |
| **`/review`** | Spawn read-only subagenta `reviewer` na `git diff HEAD`. |
| **`/verify`** | `bash scripts/verify.sh`. |
| **`/verify-db`** | `bash scripts/db-test.sh` (PG 16 Docker) + `bash scripts/verify.sh`. |

Pełny opis wszystkich 3 trybów (w tym Mix Herdr + Antigravity): `docs/instrukcja-harness.md`.

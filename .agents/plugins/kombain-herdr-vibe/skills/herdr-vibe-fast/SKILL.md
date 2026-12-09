---
name: herdr-vibe-fast
description: Pełna pętla Mix Herdr+Vibe w trybie [FAST] (Astro UI, CSS, copy, directus.ts read-only; z auto-eskalacją do [CORE]).
---

Wykonaj zadanie podane przez użytkownika (lub najwyższy kodowy plan `TERAZ` z `docs/plans.md`) w trybie **Mix Herdr + Vibe (`[FAST]`)** zgodnie z `.agents/plugins/kombain-herdr-vibe/rules/AGENTS.md`:

1. **Guard i Bootstrap (Neon 4 High):** sprawdź `test "${HERDR_ENV:-}" = 1`, przeczytaj `AGENTS.md` → `docs/STATUS.md` → `docs/plans.md` → `git log -10` + `git status`.
2. **Mini-brief `[FAST]`:** pomiń `shaper`, napisz konkretny mini-brief + listę plików i testów. **Auto-eskalacja:** jeśli zadanie dotyka `packages/db/`, `prompts.ts`, `llm.ts`/`review.ts`/`factcheck.ts`/`research.ts`, `cli.ts`, `notify.ts`, `media.ts`/R2, `deploy/`, sekretów, upgrade'u Astro major lub bota VPS — poinformuj użytkownika i przełącz na `[CORE]` (`invoke_subagent(TypeName: "shaper", Model: "inherit", ...)`).
3. **Kodowanie (Vibe · DeepSeek V4.1-Flash-1017 High):** uruchom `herdr-vibe-coder.sh ensure --fresh`, zapisz brief w `<state_dir>/brief-$(date +%s).md` i wywołaj `prompt --brief-file ...` (`WaitMsBeforeAsync: 10000`, `NotificationTimeoutSeconds: 600`).
4. **Weryfikacja i Review (Neon 4 High ↔ Vibe):** odczytaj raport (`read --lines 160`), zaktualizuj `docs/plans.md`/`docs/STATUS.md`/zamykane `DR-N`, uruchom `bash scripts/verify.sh` (repair max 3 w tej samej sesji kodera) i zamknij pętlę `invoke_subagent(TypeName: "reviewer", Model: "inherit", ...)` (Runda 1..3 aż do `Approve`).
5. **Finalizacja:** dopisz nowe istotne `DR-N`, sprawdź `.agents/checklists/pre-commit.md`, zaktualizuj `final-report.md`, wykonaj 1 Conventional Commit i `git push origin`.

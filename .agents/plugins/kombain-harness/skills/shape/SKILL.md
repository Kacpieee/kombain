---
name: shape
description: Uruchamia analizę Shaper & Pre-Mortem (read-only) — audyt UX/Web, ryzyka PG/LLM/kosztów/R2/bota VPS i bramka TERAZ vs KIEDYŚ.
---

Przeprowadź analizę **Shaper & Pre-Mortem** (read-only, bez edycji jakichkolwiek plików) ściśle według `.agents/roles/shaper.md` dla zagadnienia wskazanego przez użytkownika (lub dla najwyższego planu `TERAZ` z `docs/plans.md`, jeśli nie podano tematu):

- Jeśli działasz jako główny agent, wywołaj `invoke_subagent(TypeName: "shaper", ...)` z pełnym opisem zagadnienia i wskaż odpowiednie pliki spec (`Dokumentacja Techniczna Projektu kombain.pl.md`, `deploy/README.md`, `docs/plans.md`, `AGENTS.md`).
- Jeśli jesteś już wewnątrz agenta `shaper`, wykonaj audyt bezpośrednio (read-only).
- Zwróć wynik w sztywnym formacie wyjściowym z `.agents/roles/shaper.md`:
  1. Tarcie UX / Web do wyeliminowania
  2. Ryzyka techniczne i brzegowe (PG / Pipeline / LLM / Koszty / R2 / Bot VPS)
  3. Pytania / Blokery dla Architekta (`TERAZ vs KIEDYŚ`)

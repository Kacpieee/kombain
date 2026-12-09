---
name: shape
description: Uruchamia read-only subagenta Shaper & Pre-Mortem w Mistral Vibe dla tematu lub kolejnego planu.
---

Wywołaj read-only subagenta `shaper` przez `agents.spawn` (`config_name: "shaper"`) dla zagadnienia wskazanego przez użytkownika (lub najwyższego planu `TERAZ` z `docs/plans.md`).
Przekaż pełny kontekst i wskaż odpowiednie pliki spec (`Dokumentacja Techniczna Projektu kombain.pl.md`, `deploy/README.md`, `docs/plans.md`, `AGENTS.md`).
Nie edytuj żadnych plików. Zwróć raport w 3-sekcyjnym formacie z `.agents/roles/shaper.md`.

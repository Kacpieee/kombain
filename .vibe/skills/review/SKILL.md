---
name: review
description: Uruchamia read-only subagenta Reviewer (Faza 2) w Mistral Vibe na aktualnym git diff HEAD.
---

Wywołaj read-only subagenta `reviewer` przez `agents.spawn` (`config_name: "reviewer"`), przekazując mini-brief / kontekst zadania, numer rundy (`Runda 1/3`, `2/3` lub `3/3`) oraz listę uwag z poprzedniej rundy.
Reviewer samodzielnie sprawdzi `git status --short` oraz `git diff HEAD` i wyda werdykt w szablonie z `.agents/roles/reviewer.md`.
Nie modyfikuj żadnych plików.

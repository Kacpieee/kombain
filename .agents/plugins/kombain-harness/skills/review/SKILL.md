---
name: review
description: Uruchamia subagenta Reviewer (Faza 2, read-only) na aktualnym git diff HEAD i zwraca werdykt Runda X/3.
---

Przeprowadź pełny audyt **Reviewer — Faza 2 (read-only)** aktualnych zmian w repozytorium zgodnie z `.agents/roles/reviewer.md`:

- Jeśli działasz jako główny agent, wywołaj `invoke_subagent(TypeName: "reviewer", ...)` przekazując mini-brief / kontekst zadania, numer rundy (`Runda 1/3`, `2/3` lub `3/3`) oraz ewentualną listę uwag z poprzedniej rundy.
- Jeśli jesteś już wewnątrz agenta `reviewer`, wykonaj Krok 0 (`git status --short` oraz `git diff HEAD`), sprawdź punkty 1–6 z `.agents/roles/reviewer.md` i wydaj werdykt w sztywnym szablonie `### Reviewer Verdict — Runda [1/3 | 2/3 | 3/3]: [Approve | Request changes | Escalate]`.
- Nie modyfikuj żadnych plików.

---
name: verify
description: Uruchamia bramkę weryfikacyjną bash scripts/verify.sh w Mistral Vibe i raportuje liczbowo wynik.
---

Uruchom z roota repozytorium:
```bash
bash scripts/verify.sh
```
Zwróć zwięzły, liczbowy raport (`exit code`, sekrety/stage, `tsc`, `vitest passed/failed/skipped`, lint promptów/SQL, `astro build`). Przy błędzie wklej surowy komunikat bez parafrazowania.

---
name: verify
description: Uruchamia bramkę weryfikacyjną bash scripts/verify.sh i raportuje liczbowo wynik.
---

Uruchom z roota repozytorium:
```bash
bash scripts/verify.sh
```
Zwróć użytkownikowi zwięzły, liczbowy raport:
- `exit code` (`0` = `PASS`, inaczej `FAIL`),
- sekrety/stage, `tsc --noEmit`, `vitest` (`passed / failed / skipped`), lint promptów i SQL, `astro build`.
Jeśli `scripts/verify.sh` zwrócił błąd, podaj dokładny komunikat z logu (bez parafrazowania).

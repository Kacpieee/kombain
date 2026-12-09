---
name: verify-db
description: Uruchamia testy integracyjne PostgreSQL 16 w Dockerze (scripts/db-test.sh) oraz pełną bramkę scripts/verify.sh.
---

Uruchom z roota repozytorium kolejno:
```bash
bash scripts/db-test.sh
bash scripts/verify.sh
```
Zwróć użytkownikowi liczbowy raport z obu przebiegów (liczba testów PG 16 `passed/failed`, `tsc`, `vitest`, `astro build` oraz `exit code`). Przy braku Dockera/Podmana wskaż opcję `TEST_DATABASE_URL`.

---
name: verify-db
description: Uruchamia testy integracyjne PostgreSQL 16 (scripts/db-test.sh) oraz pełną bramkę scripts/verify.sh.
---

Uruchom z roota repozytorium kolejno:
```bash
bash scripts/db-test.sh
bash scripts/verify.sh
```
Zwróć liczbowy raport z obu przebiegów (`PG 16 passed/failed`, `tsc`, `vitest`, `astro build`, `exit code`).

# Final report (wklej do `final-report.md` na koniec taska, przed commitem)

```markdown
## Status
Done / Done with risks / Blocked / Needs decision (Mode: [FAST | CORE])

## Summary
1-3 zdania: co zrobiono (w trybie Mix odnotuj: Herdr+Vibe — Gemini 4 Neon High + DeepSeek V4.1-Flash-1017 High).

## Changes
- pliki (ścieżki), branch

## Verification (liczbowo, z ostatniego przebiegu po wszystkich poprawkach)
- scripts/verify.sh: pass / fail (exit code)
- guardrails (sekrety/SQL/prompty): pass / fail
- tsc --noEmit: pass / fail / skipped
- vitest: N passed, M failed, K skipped
- PG-docker (`scripts/db-test.sh`, gdy DB): N passed, M failed / skipped
- Astro build (`apps/web`): pass / fail / skipped

## Review Loop Audit (obowiązkowe)
- Liczba rund Reviewera: [1 / 2 / 3]
- Przebieg rund:
  - Runda 1: [Approve / Request changes (krótko co zgłoszono)]
  - Runda 2 (jeśli była): [Approve / Request changes]
  - Runda 3 (jeśli była): [Approve]
- Ostatni werdykt (po ostatniej edycji plików i ostatnim verify.sh — z jedynym wyjątkiem dopisania nowych `DR-N` w `docs/dlugi_i_ryzyka.md` po `Approve`): Approve

## Risks
- ... (odwołaj się do ID `DR-N` w `docs/dlugi_i_ryzyka.md`, jeśli dopisano nowe lub zamknięto istniejące)

## Out of scope (celowo nietknięte)
- ...

## Next steps
- ...
```

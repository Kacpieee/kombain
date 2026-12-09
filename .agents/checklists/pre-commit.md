# Pre-commit / pre-push — `kombain.pl` (Closed Loop)

- [ ] Plan `TERAZ` z `docs/plans.md` w pełni zrobiony (DoD + testy); `KIEDYŚ` nietknięte
- [ ] `docs/plans.md` / `docs/STATUS.md` spójne (zaktualizowane PRZED ostatnim `scripts/verify.sh` i Reviewerem); naprawione wpisy `DR-N` usunięte z `docs/dlugi_i_ryzyka.md` + odnotowane w `docs/STATUS.md`
- [ ] Nowe istotne uwagi nieblokujące / ryzyka z Reviewera dopisane (bez duplikatów, w pełnym szablonie `DR-N`) do `docs/dlugi_i_ryzyka.md`
- [ ] `bash scripts/verify.sh` zwrócił `exit 0` po OSTATNIEJ modyfikacji jakiegokolwiek pliku (z jedynym wyjątkiem dokumentacyjnego dopisania nowych wpisów `DR-N` w `docs/dlugi_i_ryzyka.md` po `Approve`) + `bash scripts/db-test.sh` przy zmianach w `packages/db/`
- [ ] Repair loop przestrzegana: reproduce → minimal fix → regression test → max 3 → escalation
- [ ] **Zamknięta pętla Reviewera:** po ostatnim `scripts/verify.sh` uruchomiono read-only `Reviewer` i uzyskano `Approve` (poprawki → ponowny `verify.sh` + kolejna runda)
- [ ] Brak zmian poza scope; brak refaktora „przy okazji”; brak nowych zależności bez uzasadnienia w briefie; brak zmian DDL/API/cache bez zgody architekta
- [ ] `git status` / `git diff --cached` — wyłącznie pliki tego taska (`git diff --cached --name-only` ⊆ lista plików taska; brak artefaktów smoke-testów `*probe*`, `*.tmp`, `*.bak`, `*last-response*`)
- [ ] Brak `.env*` (poza `.env.example`), `deploy/worker.env`, `deploy/*.local.yml`, `docs/vps-inventory.md`, kluczy API, tokenów, JWT, `*.pem`, `*.key`, `*.sqlite`
- [ ] SQL wyłącznie parametryzowany (`$1`), brak `{{ }}`; `source_url` z wejścia `processArticle`, nie z dumpa
- [ ] Prompty i pipeline: brak `[WPISZ]`, brak `PocketBase`, enum 6 kategorii, `title ≤ 60`, HTML allowlist, link `Źródło:` z kodu; `rejected` tylko permanentne, review-faile → `draft`/`needs_human_check`
- [ ] Web (`apps/web`): `output: "server"`, cache headers nietknięte, brak tokenu Directusa w kliencie
- [ ] Conventional Commit, `1 task = 1 commit`
- [ ] `git push origin` (bez `--force` i bez `--no-verify`)

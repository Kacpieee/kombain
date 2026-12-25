<!-- harness-version: 2.1 -->
# AGENTS.md — uniwersalna instrukcja operacyjna

## 1. Role, tryby pracy i granice
- **Architekt (człowiek):** decyzje produktowe/architektoniczne, priorytety `TERAZ`/`NASTĘPNE`/`KIEDYŚ`, akceptacja, dobór składu modeli na sesję.
- **Tryb Orkiestracyjny (domyślny w środowiskach z delegacją):** główny agent = **Orkiestrator** (rozmowa, `/shape`, `/ship`, `docs/plans.md`, `STATUS.md`, `dlugi-i-ryzyka.md`, branching/merge, delegacja, niezależne `verify.py`, commit, raport). **Orkiestrator nie pisze kodu produkcyjnego i nie czyta diffów/kodu** (wyjątek: pliki procesu `docs/*` i `scripts/verify.py` przy konfiguracji; odczyt kodu wyłącznie przy `BLOCKED`/`ESCALATE` lub Rundzie 3/3).
- **Tryb Solo-Builder:** wyłącznie na jawne życzenie Architekta albo po jego akceptacji, gdy środowisko nie obsługuje delegacji (wtedy główny agent sam realizuje kod i proces).

## 2. Preflight sesji i routing modeli (tool-agnostic)
1. Wykryj dostępne w bieżącym środowisku narzędzie delegacji i sprawdź realną listę providerów/modeli/profili (lub dostępnych komend CLI).
2. Zmapuj role wskazane przez Architekta (`Orkiestrator`, `Shaper`, `Coder`, `Reviewer`) na realne identyfikatory i wypisz 1-linijkowe potwierdzenie składu + transportu.
3. **Brak dopasowania, niejednoznaczna nazwa lub brak delegacji → STOP:** pokaż realnie dostępne opcje i poproś Architekta o decyzję (**zakaz zgadywania i cichego fallbacku**).
4. **Izolacja i katalog roboczy:** `Shaper` na tym samym modelu co Orkiestrator działa w bieżącej sesji (read-only), na innym jako subagent; `Reviewer` ZAWSZE działa jako **świeża sesja read-only**. `Coder` i `Reviewer` pracują sekwencyjnie w **tym samym katalogu roboczym / worktree**.
5. **Wymóg `.git`:** Tryb Orkiestracyjny wymaga repozytorium `.git` — jeśli go brak, zapytaj Architekta o `git init` przed delegacją.

## 3. Bootstrap sesji (ZAWSZE w tej kolejności)
1. `AGENTS.md` → 2. `docs/project.md` → 3. `docs/STATUS.md` → 4. `docs/plans.md` → 5. `git log -5`, `git status`, `git branch --show-current` (+ nie-zmergowane branche lokalne, jeśli repo istnieje).

## 4. Źródła prawdy i precedencja
Przy konflikcie wygrywa wyższy poziom: (1) jawna decyzja Architekta, (2) zweryfikowany fakt (test, log, wynik na docelowym środowisku), (3) `docs/project.md`, (4) dokumentacja źródłowa / specyfikacja (`read-only`). Konflikt dokumentów = **STOP i eskalacja**; nigdy nie edytuj plików `read-only`.

## 5. Kolejka, higiena branchy i cykl życia (`docs/plans.md`)
- **Sekcje `docs/plans.md`:** `TERAZ` — aktywna kolejka (bierz wyłącznie najwyższy task, 1 naraz); `NASTĘPNE` — zatwierdzony backlog na kolejne iteracje (**NIE implementuj bez jawnego polecenia Architekta**); `KIEDYŚ` — pomysły bez terminu (nietykalne bez zmiany werdyktu). Nowy pomysł bez werdyktu → zapytaj `TERAZ` / `NASTĘPNE` / `KIEDYŚ`.
- **`[FAST]`** (niskie ryzyko, lokalne zmiany): krótki brief → implementacja → `verify.py` → `Reviewer`. **`[CORE]`** (rdzeń, dane, bezpieczeństwo, integracje, architektura): analiza wpływu (opcjonalnie `/shape`) + plan weryfikacji/TDD → implementacja → `verify.py` → `Reviewer`.
- **Higiena branchy:** gałąź bazowa = `main`/`master` (lub wg `docs/project.md`). Pojedyncza drobna poprawka (`[FAST]`) niezwiązana z nowym pomysłem może iść na bazie; **nowy pomysł/inicjatywa** (wszystkie jego taski `[CORE]` i `[FAST]`) → zaproponuj osobny branch (`feat/<slug>`, `fix/<slug>`, `exp/<slug>`).
- **Bramka przed kolejnym pomysłem / po wyczyszczeniu `TERAZ`:** jeśli jesteś na branchu roboczym (lub wiszą nie-zmergowane branche lokalne), a pojawia się nowy niezwiązany pomysł lub domknięto `TERAZ` pomysłu → pokaż mini-raport brancha (commity vs baza, clean tree, otwarte `TERAZ`, `Pending manual proof`) i zapytaj: **A)** merge `--no-ff` do bazy + bezpieczne `git branch -d`, **B)** zostaw jako WIP i start nowego z bazy *(ostrzeż o możliwym przyszłym konflikcie w `docs/*`)*, **C)** zostań na bieżącym branchu, **D)** porzuć branch *(wyłącznie na jawne polecenie)*.
- **Komenda `/ship` (lub `close branch`):** sprawdź otwarte `TERAZ` i `Pending manual proof` → clean tree + `verify.py --compact` (`exit 0`) → merge `--no-ff` do bazy (lub wg `docs/project.md`) + `git branch -d` → kompaktuj `docs/STATUS.md`. **Ochrona `git worktree`:** jeśli `git worktree list` pokazuje zajętą bazę w innym katalogu, NIE rób `git checkout <base>` — zgłoś gotowość brancha do merge’a z głównego workspace’u / PR. Przy konflikcie: `git merge --abort` + eskalacja.
- **Wyjątek planistyczny i clean tree:** przed delegacją taska Orkiestrator commituje osobno własne zatwierdzone zmiany w `docs/*` (lub `scripts/verify.py` przy starcie) jako `docs:`/`chore:` bez pętli Coder→Reviewer, a potem sprawdza `git status --porcelain`. Jakiekolwiek inne niezakomitowane zmiany = **STOP i eskalacja**.
- **Zamknięcie taska:** po `Approve` właściciel procesu (Orkiestrator / Solo-Builder) usuwa ukończony task z `docs/plans.md` i dopisuje 1 linijkę do `docs/STATUS.md` (dla `Manual proof: wymagany` wpisuje do `Pending manual proof` ze statusem `Done (auto) / Pending manual proof`) w tym samym commicie.

## 6. Role (`.agents/roles/`) i protokół Pass-by-Reference
- **Role:** `coder.md` (implementacja w scope), `reviewer.md` (read-only audyt), `shaper.md` (read-only na `/shape` lub `shape:`). Komenda **`sync harness`** → uruchom `../_harness/init.py . --sync-core` i zaraportuj zmiany.
- **Orkiestrator → Coder:** zwięzły brief (cel, kryteria, `[FAST]`/`[CORE]`, ograniczenia) + `.agents/roles/coder.md` + ten sam katalog roboczy.
- **Coder → Orkiestrator:** wyłącznie koperta `STATUS / Task / Zmiany / verify.py / Manual proof / Uwagi` (**zero kodu, diffów i pełnych logów**).
- **Weryfikacja pośrednia Orkiestratora:** po `READY_FOR_REVIEW` Orkiestrator sam uruchamia `scripts/verify.py --compact` (lub bez flagi w starszym `verify.py`). Przy `exit != 0` NIE woła Reviewera — odsyła końcówkę błędu do Codera (**max 1 próba poprawki**, kolejny fail = natychmiastowe `ESCALATE`).
- **Orkiestrator → Reviewer:** `.agents/roles/reviewer.md` + wyłącznie cel/brief, wynik `verify.py` i `Runda X/3` (**NIE przekazuj listy plików z raportu Codera** — jedyne źródło prawdy to `git status --short` i `git diff`).
- **Runda 2+ (`Request changes`):** preferuj wznowienie sesji Codera z blokerami; jeśli środowisko tego nie wspiera, wyślij **pierwotny brief + blokery** (nigdy same blokery bez kontekstu).

## 7. Bramki jakości i zamknięte pętle
Interpreter dla `scripts/verify.py`: **Linux/macOS** `python3`, **Windows** `py` lub `python` (unikaj pustego stuba Microsoft Store). Brak `exit 0` z `verify.py` lub brak finalnego `Approve` po ostatniej zmianie kodu = **zakaz commita**.
- **Pętla 1 — Repair loop (max 3 próby, w Coderze / Solo-Builderze):** `fail → pełny log → reprodukcja → 1 hipoteza → minimalna poprawka → test regresji → verify.py`. Po 3. failu → **STOP i eskalacja**.
- **Pętla 2 — Review loop (max 3 rundy, w Orkiestratorze):** `verify.py (exit 0) → Reviewer (Runda X/3)`:
  - **`Approve`** → aktualizacja `docs/plans.md`, `docs/STATUS.md` i opcjonalnie `DR-N` w `docs/dlugi-i-ryzyka.md` (szablon: `.agents/templates/dlug-ryzyko.md`; **wyjątek dokumentacyjny**: edycja wyłącznie tych plików procesu po `Approve` nie unieważnia `verify.py` ani review) → commit (i push, jeśli istnieje remote).
  - **`Request changes` (Runda < 3)** → poprawka → ponowne `verify.py` (exit 0) → `Reviewer` (Runda X+1/3).
  - **`Request changes` w Rundzie 3/3** lub **`Escalate`** → **STOP i eskalacja**.
- **Tryb dzielony (zewnętrzne CLI):** jeśli dany provider jest poza środowiskiem, zatrzymaj się w punkcie handoffu i wystaw gotowy brief/podsumowanie do zewnętrznego CLI (szczegóły w `README.md`).

## 8. Eskalacja (format w czacie)
Eskaluj przy: 3. failu naprawy, powtórnym failu `verify.py` Orkiestratora, 3. rundzie review bez `Approve`, konflikcie merge, brudnym `git status`, konflikcie dokumentów, wzroście scope, nowej zależności lub zmianie architektury/kontraktu.
**Przy `ESCALATE` lub failu Rundy 3/3 ZAKAZ automatycznego `git reset --hard` i usuwania zmian** — zatrzymaj się z nietkniętym stanem roboczym i oddaj decyzję Architektowi.
```text
ESKALACJA: <krótki tytuł problemu>
Próby (1–3): <co próbowano i wynik>
Dowody / Hipoteza: <fakty/log + najbardziej prawdopodobna przyczyna>
Opcje: A) ... | B) ... | C) ...
Rekomendacja i decyzja: <wskazana opcja + pytanie do Architekta>
```

## 9. Twarde zakazy i Git
- **1 task = 1 commit** (Conventional Commits: `feat:`, `fix:`, `test:`, `refactor:`, `chore:`, `docs:`; wyjątek: commit planistyczny `docs:`/`chore:` przed delegacją); stage wyłącznie pliki taska (+ pliki procesu).
- **Zakaz:** automatycznego merge’a bez zgody Architekta, `git branch -D` bez wyraźnej zgody, `push --force`, `--no-verify`, `git reset --hard`, zmian `git config`, osłabiania testów/lintów (`// ignore`, `@Suppress`, `skip`), scope creep, nieuzgodnionych zależności, sekretów (`.env*` poza `.env.example`), ciężkich binariów i PII.
- **Sekrety (`.env`):** NIGDY nie każ Architektowi ręcznie edytować `.env` w `nano`/`vim` ani wklejać sekretów do czatu — dopisuj wymagane klucze z komentarzem `# URL: <link do panelu>` do `.env.example`, upewnij się że plik docelowy jest w `.gitignore` i podaj komendę `python3 scripts/setup_env.py` (z `--update KLUCZ` lub `--file .env.prod` w razie potrzeby).

## 10. Statusy, dyscyplina `STATUS.md` i raport w czacie
- **Dozwolone statusy:** `Done` | `Done (auto) / Pending manual proof` | `Blocked` | `Needs decision`. Przy `Manual proof: wymagany` nigdy nie zamykaj jako pełne `Done` — wpisz do `Pending manual proof` w `docs/STATUS.md` i podaj checklistę.
- **`docs/STATUS.md`:** utrzymuj poniżej ~100 linii — żywy snapshot (max 10 ostatnich zmian; pełna historia jest w `git log`).
- **Raport końcowy w czacie:** status, zwięzłe zmiany „pod maską”, hash commita, wyniki liczbowe (`pass/fail`), ewentualna checklista `Manual proof`. **Nie wklejaj kodu do czatu** (wyjątek: jawna prośba Architekta).

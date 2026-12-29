# deploy — VPS kombain.pl

Runbook F1-T2: nowa baza `kombain` na istniejącym PostgreSQL + repoint Directusa + rola read-only + seed źródeł.

> W repo nie ma adresów IP, nazw hostów ani sekretów. Podmień placeholdery:
> `<VPS_IP>`, `<USER>`, `<repo>` (katalog repo lokalnie), `<COMPOSE_DIR>` (katalog z `docker-compose.yml`, np. `~/n8n-docker`).

## Zasady bezpieczeństwa (twarde)

- **Zero `DROP`** — ani bazy, ani schematu, ani tabel.
- **Zero operacji klasterowych** (`pg_dumpall`, `DROP ROLE`, restart kontenera PG, zmiany `postgresql.conf`).
- Skrypt działa **wyłącznie na bazie `kombain`** (allowlist, nie denylist); testy lokalne tylko z `KOMBAIN_ALLOW_TEST_DB=1` i prefiksem `kombain_test`.
- Bazy `n8n`, `postgres`, `template*` oraz stack kcal (kontener `kcal-*`, port 5433) są nietykalne.
- Stara `kombain_db` zostaje jako archiwum do cutoveru — najpierw dump, zero zmian w środku.

## Stan wyjściowy (potwierdzony 2026-10-21)

| Element | Wartość |
|---|---|
| PostgreSQL | 16.14 Debian, `uuid-ossp 1.1` dostępny |
| Bazy | `kombain_db` (owner `kombain_user`, stary Directus + stare tabele), `n8n`, `postgres` |
| n8n | baza `n8n` — nie dzieli bazy z kombain |
| Directus | 10.13, `127.0.0.1:8055`, `cms.kombain.pl` → kontener Directusa |
| Kontener PG | `n8n-docker-postgres-1`, superuser `n8n` |

## 1. Przenieś kit na VPS (uruchom **lokalnie**)

```bash
cd <repo>
tar czf - deploy packages/db/schema.sql | ssh <USER>@<VPS_IP> 'mkdir -p ~/kombain-deploy && tar xzf - -C ~/kombain-deploy'
```

## 2. Backup starej bazy (VPS, **przed** czymkolwiek)

```bash
mkdir -p ~/backups
docker exec n8n-docker-postgres-1 pg_dump -U n8n -Fc -d kombain_db > ~/backups/kombain_db_$(date +%F_%H%M).dump
ls -lh ~/backups
docker exec -i n8n-docker-postgres-1 pg_restore -l < ~/backups/kombain_db_*.dump | head -20
```

Ostatnia linia tylko czyta nagłówek dumpa — jeśli wypisze obiekty, backup jest poprawny.

## 3. Baza `kombain` (VPS)

```bash
cd ~/kombain-deploy
bash deploy/scripts/init-db.sh
```

Skrypt: tworzy bazę tylko jeśli nie istnieje → `uuid-ossp` jako superuser → `schema.sql` jako `kombain_user` → seed 3 źródeł → weryfikacja. Re-run jest bezpieczny; przy częściowym schemacie (1–4 tabele) zatrzymuje się bez zmian. `--seed` służy **tylko** do ponownego seeda (wymaga istniejącej bazy i schematu).

## 4. Preflight przed rotacją hasła `kombain_user` (VPS)

```bash
docker exec n8n-docker-n8n-1 env | grep DB_POSTGRESDB_USER
docker exec n8n-docker-postgres-1 psql -U n8n -d postgres -tAc "SELECT usename, datname, count(*) FROM pg_stat_activity GROUP BY 1,2 ORDER BY 1"
```

**STOP**, jeśli n8n używa `kombain_user` — wtedy nie rotuj hasła (wybierz inną rolę dla Directusa). Jeśli n8n używa `n8n`, przechodź dalej.

## 5. Directus: repoint na nową bazę (VPS)

Backup compose i nowe hasło (bez historii powłoki):

```bash
cd <COMPOSE_DIR>
cp docker-compose.yml docker-compose.yml.bak-$(date +%F_%H%M)
docker exec -it n8n-docker-postgres-1 psql -U n8n -d postgres
```

W otwartym psql wpisz:

```sql
\password kombain_user
```

(dwa razy to samo hasło, bez echa w terminalu), potem `\q`.

W `docker-compose.yml` (serwis `directus`) zmień **trzy** linie:

```yaml
DB_DATABASE: "kombain"
DB_USER: "kombain_user"
DB_PASSWORD: "<hasło wpisane przed chwilą>"
```

Hasło wpisujesz tylko w edytorze pliku — nie w shellu i nie w czacie.

Restart tylko Directusa:

```bash
docker compose config >/dev/null && docker compose up -d --no-deps directus
docker logs --tail 40 n8n-docker-directus-1
```

Pierwszy start utworzy tabele `directus_*` **w bazie `kombain`**. Stara baza pozostaje nietknięta.
**Uwaga:** od `\password` do restartu Directus jest krótkie okno niedostępności (kilkadziesiąt sekund) — CMS nie połączy się ze starą bazą ze starym hasłem.

## 6. Directus: rejestracja kolekcji i relacje

Tabele utworzone przez `schema.sql` są dla Directusa **unmanaged** (`meta: null`) — introspektuje je, ale nie pokazuje w Data Model. `POST /collections` zwraca wtedy `400 already exists`; działa **`PATCH /collections/:name`** z `meta`.

```bash
cd ~/kombain-deploy
bash deploy/scripts/register-collections.sh
```

Skrypt pyta o hasło admina (`read -s`, bez historii), rejestruje 5 kolekcji i weryfikuje `meta: true` dla każdej. Jest idempotentny — można go uruchamiać wielokrotnie.

Po rejestracji: **Settings → Data Model** → 5 kolekcji (`articles`, `categories`, `sources`, `tags`, `article_tags`), z display template `{{title}}` / `{{name}}`.

Relacje:
- `articles.category_id` i `articles.source_id` — Directus rozpoznaje Many-to-One **z istniejących FK**; nie tworzymy ich przez API (`POST /relations` zwróci `already has an associated relationship`).
- `article_tags` — dwa Many-to-One (`article_id → articles`, `tag_id → tags`), dostępne przez `article_tags.tag_id.name`.
- **Ograniczenie:** alias Many-to-Many „tags” w widoku artykułu nie jest skonfigurowany (API Directusa nie pozwala dopisać powiązania junction do relacji wyprowadzonej z FK). Tagi edytuje się w kolekcji `article_tags`; front czyta je przez `article_tags.tag_id.name`.

Sprawdź też: `articles.tldr` i `articles.tech_summary` = JSON, `status` ∈ `published/rejected/draft`.

### Interfejsy pól Directusa (Priorytet 1)

Po rejestracji kolekcji skonfiguruj wygodne interfejsy redakcyjne dla 7 pól (Priorytet 1) w `directus_fields.meta`:
- `articles.status` — `select-dropdown` (`published`/`scheduled`/`draft`/`rejected`) + kolorowe etykiety `labels` (`showAsDot: true`; `scheduled` → „Zaplanowany”, niebieski badge),
- `articles.needs_human_check` — `boolean` (`display: boolean`),
- `sources.type` — `select-radio` (`rss` / `scraper`) + etykiety `labels`,
- `sources.language` — `select-dropdown` (`pl`, `en`, `de`, `fr`, `es`, `it`, `nl`, `uk`, `allowOther: true`),
- `sources.fetch_interval_minutes` — `select-dropdown` z wartościami liczbowymi JSON (`60`, `180`, `360`, `720`, `1440`, `allowOther: true`),
- `sources.priority` — `slider` (`1..10`, krok `1`, `alwaysShowValue: true`),
- `sources.is_active` — `boolean` (`display: boolean`).

Skrypt wysyła wyłącznie `PATCH /fields/:collection/:field` z obiektem `{"meta": ...}` (bez kluczy `schema` ani `type`), a przed każdym `PATCH` weryfikuje przez `GET`, że kolumna istnieje w bazie (`schema != null`). Nie wykonuje żadnego DDL w PostgreSQL — typy kolumn i rzutowania `::varchar` w workerze pozostają nietknięte. Jest idempotentny.

Uruchom najpierw podgląd `--dry-run` (robi tylko `GET`, wypisuje obecny vs docelowy `interface`, pomija `PATCH` i czyszczenie cache), a następnie właściwe wdrożenie (wykonuje `PATCH`, czyści cache danych i schematu przez `POST /utils/cache/clear?system=true` i weryfikuje wszystkie 7 pól):

```bash
cd ~/kombain-deploy
bash deploy/scripts/configure-directus-fields.sh --dry-run
bash deploy/scripts/configure-directus-fields.sh
```

Logowanie działa tak samo jak w `register-collections.sh` (`DIRECTUS_URL`, `DIRECTUS_ADMIN_EMAIL`, `DIRECTUS_ADMIN_PASSWORD` w env lub prompt `read -s` bez historii).

**Dodanie nowej wartości bez migracji PostgreSQL** (np. nowy język w `sources.language` albo nowy interwał w `sources.fetch_interval_minutes`):
- jednorazowo w panelu: oba pola mają `allowOther: true`, więc dowolną nową wartość można wpisać od razu w formularzu;
- trwale na liście wyboru: dopisz wpis do `choices` w `deploy/scripts/configure-directus-fields.sh` (dla `fetch_interval_minutes` jako liczbę całkowitą JSON, nie string) i uruchom skrypt ponownie — nie wymaga to zmian w `packages/db/schema.sql` ani migracji bazy.

### UX panelu Directusa (sekcje formularza, bookmarki i Flows)

Po uruchomieniu `configure-directus-fields.sh` uruchom osobny, idempotentny skrypt `deploy/scripts/configure-directus-ux.sh`, który konfiguruje warstwę UX w Directusie 10.13 w 3 modułach:
1. **Układ formularza `articles` i pola pomocnicze (`articles` + `sources`):** tworzy 4 aliasy `group-detail` (`grp_publication`, `grp_content`, `grp_ai`, `grp_diagnostics`), porządkuje pola (`group`/`sort`/`width`), dodaje podpowiedź pod `articles.published_at` (przyszła data wyłącznie dla statusu „Zaplanowany”; UTC w API, strefa przeglądarki w panelu), konfiguruje w `grp_content` pola workflow mediów (`media_status` z listą `pending_media`/`ready`/`ai`/`default` i `allowNone: true`, `image_attribution`, `image_source_url`), konfiguruje `articles.source_url` pod ręczne tworzenie artykułów (`readonly: false`, `required: true`, `interface: "input"` oraz polską notatkę o wymagalności i unikalności — celowo bez warunkowego `readonly` opartego o `id._nnull`, aby nie ryzykować niespójności w formularzu create Directusa 10.13 i umożliwić poprawę literówki w ręcznym szkicu) oraz ustawia `readonly` i `conditions` na pozostałych polach (m.in. ukrycie `articles.rejection_reason` dla `status == 'published'` i `sources.link_selector` dla `type != 'scraper'`).
2. **Globalne bookmarki (`/presets`, `user: null`, `role: null`):** „Szkice do sprawdzenia” (`tabular`), „Zaplanowane do publikacji” (`status == 'scheduled'`, sort `published_at` rosnąco), „Czekające na zdjęcia” (`draft` + `media_status=pending_media`), „Media gotowe do publikacji” (`draft` + `media_status IN (ready, ai)`) oraz „Tablica (Kanban)” (`kanban`, bez nadpisywania domyślnego presetu `bookmark: null`).
3. **Flows i Operations (`/flows` + `/operations`):**
   - **„Kombain: auto published_at”** (Event Hook `Filter (Blocking)` na `items.create` i `items.update` dla `articles`): root `exec` (`prepare_event`) dla `items.create` od razu waliduje niepusty `slug`/`category_id` przy `status == 'published'`, blokuje przyszłą datę `published_at` dla `published` (komunikat: użyj statusu „Zaplanowany” albo wyczyść datę), uzupełnia brakujące `published_at` oraz dla `status == 'scheduled'` wymaga przyszłego `published_at` i kompletności (`slug`, `category_id`, `needs_human_check !== true`, `media_status !== 'pending_media'`). Następny `condition` (`check_is_update`) kieruje `create` gałęzią `reject` do bezskryptowego `transform` (`return_create_payload`, bez `exec` po `condition.reject` — ochrona przed błędem `isolated-vm` w Directus 10.13.4), a `items.update` gałęzią `resolve` do `existing_article` (`id`, `status`, `published_at`, `slug`, `category_id`, `needs_human_check`, `media_status`) → `set_published_at` (walidacja publikacji, wyzerowania `slug`/`category_id` na opublikowanym artykule, blokada przyszłej daty przy `published`, wymóg przyszłej daty przy ustawieniu `status == 'scheduled'` lub zmianie `published_at` dla `scheduled` oraz kompletności — bez blokowania zwykłej edycji innych pól, np. tytułu, na już zaplanowanym wpisie — oraz uzupełnienie `published_at` wyłącznie przy pojedynczej edycji bez nadpisywania istniejącej daty).
   - **„Opublikuj zaznaczone”** (Manual Flow, `location: "collection"`, z potwierdzeniem): publikuje wyłącznie poprawne szkice (`status == 'draft'`, `needs_human_check == false`, `media_status IS NULL OR media_status != 'pending_media'`, `category_id._nnull`, `slug._nnull` + `slug._nempty`), nie rusza rekordów `rejected`, szkiców czekających na zdjęcia (`pending_media`), już opublikowanych ani nie nadpisuje istniejącego `published_at`.

Zasady bezpieczeństwa i rozdziału odpowiedzialności:
- **Zero zmian w PostgreSQL** — `PATCH` na istniejących kolumnach wysyła wyłącznie `meta` (po weryfikacji `schema != null`), a aliasy grup sprawdzają `schema == null` (ochrona przed kolizją z kolumną PG).
- **Rozdział od `configure-directus-fields.sh`:** na 7 polach zarządzanych przez `configure-directus-fields.sh` skrypt zmienia wyłącznie `width`, `sort` i `group` — nie nadpisuje `interface`, `options`, `display` ani `display_options`.
- **Brak TinyMCE (`input-rich-text-html`) na `articles.text_content`:** domyślny TinyMCE niszczy `<figure class="article-inline-figure">` generowane przez workera (`apps/worker/src/services/media.ts`).

Uruchom po `configure-directus-fields.sh` — najpierw `--dry-run` (wyłącznie `GET`, bez `POST`/`PATCH`/`DELETE` i bez `cache/clear`), następnie właściwy przebieg (z czyszczeniem cache `POST /utils/cache/clear?system=true` i weryfikacją końcową):

```bash
cd ~/kombain-deploy
bash deploy/scripts/configure-directus-ux.sh --dry-run
bash deploy/scripts/configure-directus-ux.sh
```

**Uwaga o bookmarku Kanban:** globalny preset (`user: null, role: null`) nie nadpisuje widoków zapisanych indywidualnie przez użytkownika. Jeśli wygląd karty Kanban w Directus 10.13 będzie wymagał korekty nazwy pola w `layout_options.kanban`, sprawdź zapisany preset przez `GET /presets?filter[bookmark][_eq]=Tablica%20(Kanban)` i porównaj klucze.

### Powiadomienia e-mail formularza kontaktowego (MAIL-1A / MAIL-1B)

Po skonfigurowaniu SMTP OVH (`smtp.mail.ovh.net:465`, implicit TLS) w kontenerze Directusa i restarcie samego Directusa użyj idempotentnego skryptu `deploy/scripts/configure-directus-mail.sh` (logowanie jak w `configure-directus-ux.sh`: `DIRECTUS_URL`, `DIRECTUS_ADMIN_EMAIL`, `DIRECTUS_ADMIN_PASSWORD` z env lub prompt `read -s` bez echa; zero sekretów w argv, logach i repo).

Zachowaj kolejność — najpierw **`MAIL-1A`**, a dopiero po potwierdzeniu odbioru maila testowego na skrzynce `kontakt@kombain.pl` uruchom **`MAIL-1B`**:

```bash
cd ~/kombain-deploy

# 1. MAIL-1A: jednorazowy test SMTP (tymczasowy manual Flow, automatyczne sprzątanie także przy błędzie)
bash deploy/scripts/configure-directus-mail.sh --test-smtp

# 2. MAIL-1B (podgląd ściśle read-only — wyłącznie /auth/login + GET, bez cache/clear)
bash deploy/scripts/configure-directus-mail.sh --dry-run

# 3. MAIL-1B (idempotentne wdrożenie + cache/clear + niezależny read-back)
bash deploy/scripts/configure-directus-mail.sh --apply
```

Co konfiguruje skrypt:
- **`--test-smtp` (MAIL-1A):** weryfikuje `GET /server/ping` (`pong`) oraz kolekcję `contact_messages`, tworzy tymczasowy manual Flow (`MAIL-1A SMTP test <YYYYMMDD-HHMMSS>`, `accountability: null`) z pojedynczą operacją `mail` na `kontakt@kombain.pl` (bez `replyTo`), wywołuje `POST /flows/trigger/:id` i w gwarantowanym bloku sprzątającym dezaktywuje oraz usuwa tymczasowy Flow wraz z operacją (nie dotykając innych Flows). Po sukcesie potwierdź ręcznie odbiór wiadomości na `kontakt@kombain.pl` (poprawny `From`/`To`).
- **`--dry-run` (MAIL-1B):** wykonuje wyłącznie `POST /auth/login` i zapytania `GET`, wypisując obecny vs docelowy stan Flow `Kombain: powiadomienie o nowej wiadomości`.
- **`--apply` (MAIL-1B):** idempotentnie tworzy lub aktualizuje jeden Event Hook **Action (Non-Blocking)** `items.create` na `contact_messages` z wyłączonym śledzeniem (`accountability: null` / Tracking=None) i jedną operacją `mail` (Markdown, odbiorca `kontakt@kombain.pl`, pola nadawcy `name`, `email`, `message` w treści, **bez `replyTo`** — wariant C), czyści cache (`POST /utils/cache/clear?system=true`) i weryfikuje konfigurację przez read-back. Pozostałe Flows (np. `Opublikuj zaznaczone`, `Kombain: auto published_at`) pozostają nietknięte.

### Migracja bazy utworzonej przed `article_tags.id`

Bazy postawione wcześniejszą wersją `schema.sql` mają złożony PK `(article_id, tag_id)` — Directus 10 takiej kolekcji nie widzi. `init-db.sh` nie rusza istniejącego schematu, więc migrację wykonuje się raz, ręcznie (tabele zwykle puste):

```bash
docker exec n8n-docker-postgres-1 psql -U n8n -d kombain -v ON_ERROR_STOP=1 -c "BEGIN; ALTER TABLE article_tags DROP CONSTRAINT article_tags_pkey, ADD COLUMN id UUID NOT NULL DEFAULT uuid_generate_v4(), ADD CONSTRAINT article_tags_pkey PRIMARY KEY (id), ADD CONSTRAINT article_tags_article_id_tag_id_key UNIQUE (article_id, tag_id); COMMIT;"
```

To jedyne miejsce w runbooku, gdzie świadomie usuwamy **constraint** (nie tabelę, nie dane). Po `ALTER` zrestartuj Directusa i uruchom `register-collections.sh`.

### Migracja workflow mediów (MEDIA-1)

Idempotentna migracja `deploy/sql/migrate-media-workflow.sql` (ZERO `DROP`) dodaje na `articles` kolumny `image_attribution`, `image_source_url`, `media_status`, constraint `articles_media_status_check` oraz indeks częściowy `idx_articles_pending_media`.

Kolejność na VPS:
1. **Backup bazy `kombain`:**
   ```bash
   docker exec n8n-docker-postgres-1 pg_dump -U n8n -Fc -d kombain > ~/backups/kombain_$(date +%F_%H%M).dump
   ```
2. **Migracja SQL:**
   ```bash
   cd ~/kombain-deploy
   docker exec -i n8n-docker-postgres-1 psql -U kombain_user -d kombain -v ON_ERROR_STOP=1 < deploy/sql/migrate-media-workflow.sql
   ```
3. **Odświeżenie schematu Directusa i re-run `configure-directus-ux.sh`:**
   Jeśli Directus ma w pamięci stary schemat (przed `ALTER TABLE`), wyczyść jego cache (`POST /utils/cache/clear?system=true` lub restart samego kontenera `directus`), a następnie uruchom ponownie:
   ```bash
   bash deploy/scripts/configure-directus-ux.sh --dry-run
   bash deploy/scripts/configure-directus-ux.sh
   ```
   Skrypt skonfiguruje nowe pola w `grp_content`, obie zakładki mediów i bezpiecznik `pending_media` w „Opublikuj zaznaczone”, a na końcu automatycznie wyczyści cache schematu Directusa (`POST /utils/cache/clear?system=true`).
4. **Uprawnienia roli `Public API` (`articles` → Read):** upewnij się, że pole `image_attribution` jest dostępne do odczytu (używane przez frontend pod okładką artykułu), natomiast `image_source_url` i `media_status` pozostają zablokowane (wewnętrzne pola redakcyjne/audytowe).

## 7. Rola read-only + token (UI)

Directus 10 **nie ma pola „User Type”** (to było w v9). „API user” = rola bez App Access + statyczny Token.

1. **Settings → Roles & Permissions → Create Role**: `Public API`; **Admin Access: OFF**, **App Access: OFF**.
2. Uprawnienia: `articles` → **Read** z filtrem `{"status":{"_eq":"published"}}`; `categories`, `tags`, `article_tags` → Read; `sources` → brak.
3. **User Directory → Create User**: email `api@kombain.pl`, rola `Public API` (hasło dowolne — nieużywane).
4. Otwórz użytkownika → sekcja **Token** → **Generate** → skopiuj → **Save**.
5. Token wyłącznie w env VPS — bez echa, bez historii powłoki i bez nadpisywania istniejących zmiennych:

```bash
read -rsp "Directus token: " DTOKEN; echo
DTOKEN="$DTOKEN" python3 - <<'PY'
import os, pathlib
p = pathlib.Path.home() / "kombain-deploy" / ".env"
p.parent.mkdir(parents=True, exist_ok=True)
lines = [l for l in (p.read_text().splitlines() if p.exists() else []) if not l.startswith("DIRECTUS_PUBLIC_READ_TOKEN=")]
lines.append("DIRECTUS_PUBLIC_READ_TOKEN=" + os.environ["DTOKEN"])
p.write_text("\n".join(lines) + "\n")
p.chmod(0o600)
print("zapisano", p)
PY
unset DTOKEN
```

Alternatywa bez UI: `PATCH /users/:id` z polem `token` (patrz historia tasku F1-T2).

## 8. Weryfikacja

```bash
set -a; . ~/kombain-deploy/.env; set +a

docker exec n8n-docker-postgres-1 psql -U kombain_user -d kombain -c "\dt"
docker exec n8n-docker-postgres-1 psql -U kombain_user -d kombain -c "SELECT count(*) AS kategorie FROM categories;"
docker exec n8n-docker-postgres-1 psql -U kombain_user -d kombain -c "SELECT name, url, is_active FROM sources ORDER BY name;"

curl -s -o /dev/null -w '%{http_code}\n' https://cms.kombain.pl/items/articles
curl -s -H "Authorization: Bearer $DIRECTUS_PUBLIC_READ_TOKEN" "https://cms.kombain.pl/items/articles?limit=5&fields=title,status"
```

`set -a; . .env` jest konieczne — bez tego `$DIRECTUS_PUBLIC_READ_TOKEN` jest pusty, a wklejanie tokena inline trafia do historii/`ps`.

Oczekiwane: 5 tabel + `directus_*`; 6 kategorii; 3 źródła. Bez tokena: `403` **albo** `200` z pustą listą (zależy od uprawnień roli `public`) — oba wyniki są poprawne, jeśli z tokenem widać wyłącznie `status=published`.

## 9. Rollback

Rotacja hasła w sekcji 5 zmienia hasło **roli w PostgreSQL**, więc rollback musi je najpierw przywrócić — sam plik compose tego nie zrobi.

```bash
cd <COMPOSE_DIR>
COMPOSE_BAK="$(ls -t docker-compose.yml.bak-* | head -1)"
echo "$COMPOSE_BAK"
grep DB_PASSWORD "$COMPOSE_BAK"
```

Hasło pojawi się na ekranie — to świadome, jednorazowe odczytanie backupu na VPS (nie wklejaj go do czatu ani do repo).

Odczytane stare hasło ustaw z powrotem w roli:

```bash
docker exec -it n8n-docker-postgres-1 psql -U n8n -d postgres
```

```sql
\password kombain_user
```

(dwa razy stare hasło), `\q`. Następnie przywróć compose i zrestartuj Directusa:

```bash
cp "$COMPOSE_BAK" docker-compose.yml
docker compose config >/dev/null && docker compose up -d --no-deps directus
docker logs --tail 20 n8n-docker-directus-1
```

Nowa baza `kombain` zostaje (nie zawiera nic, co blokowałoby powrót), stara `kombain_db` jest nietknięta. Okno niedostępności CMS: od `\password` do zakończenia restartu (kilkadziesiąt sekund).

## 10. Troubleshooting

| Objaw | Przyczyna / fix |
|---|---|
| `FAIL: dozwolona jest wyłącznie baza 'kombain'` | wpisano inną nazwę — celowa blokada (allowlist) |
| `FAIL: rola kombain_user nie istnieje` | rola została zmieniona/usunięta; skrypt nie tworzy ról |
| `FAIL: nie mogę połączyć się jako superuser` | zły `PG_SUPERUSER` (ustaw np. `PG_SUPERUSER=n8n`) |
| `FAIL: rola ... nie łączy się lokalnie` | `pg_hba.conf` bez `local ... trust`; użyj `PG_SUPERUSER` z hasłem lub zmień auth świadomie |
| Directus: `password authentication failed` | hasło w compose nie zgadza się z `\password`; po rollbacku przywróć hasło roli (sekcja 9) |
| Directus: `permission denied for schema public` | schemat założony inną rolą niż `kombain_user`; sprawdź ownera tabel |
| Directus: `relation "directus_..." does not exist` | trwa pierwsza migracja — odczekaj, sprawdź logi |
| Data Model pokazuje 0 kolekcji | tabele są unmanaged — uruchom `deploy/scripts/register-collections.sh` (PATCH meta) |
| `POST /collections` → `400 already exists` | to normalne dla istniejącej tabeli; użyj PATCH (skrypt robi to za Ciebie) |
| Seed nie dodał źródeł | źródło już istnieje (`ON CONFLICT (url)`) — poprawne zachowanie |

## 11. Worker: Docker + cron (VPS)

Pliki: `deploy/worker.compose.yml` + `apps/worker/Dockerfile`. Worker wchodzi do sieci `n8n-docker_default` (bez publikowania portów). **Uruchamiaj z roota repo** (`-f deploy/worker.compose.yml`), bo build context to katalog repo, a `env_file` rozwiązuje się względem katalogu compose (`deploy/`).

### 11.1 Kod na VPS (pełne repo, nie tylko deploy)

```bash
cd <repo>
tar czf - package.json tsconfig.json .dockerignore packages apps/worker deploy | ssh <USER>@<VPS_IP> 'mkdir -p ~/kombain && tar xzf - -C ~/kombain'
```

### 11.1a Jednokomendowy release (lokalnie)

Skrypt robi transfer (bez `deploy/worker.env` i `deploy/schedule.env`), build obrazu, `check-env` i upload defaultów:

```bash
cd <repo>
VPS_USER=ubuntu VPS_HOST=<VPS_IP> VPS_DIR=/home/ubuntu/kombain \
  bash deploy/scripts/release-worker.sh
```

Wymaga SSH do VPS; sekrety zostają wyłącznie w `deploy/worker.env` na VPS. Skrypt nie uruchamia pipeline'u ani crona — po nim zrób dry-run (np. `--limit 1`).

### 11.2 Env (tylko na VPS, `chmod 600`, nigdy w repo)

```bash
cd ~/kombain
umask 077
cat > deploy/worker.env <<'EOF'
DIRECT_DATABASE_URL=postgresql://kombain_user:<haslo>@n8n-docker-postgres-1:5432/kombain
GEMINI_API_KEY=<klucz>
GEMINI_LITE_MODEL=gemini-3.1-flash-lite
GEMINI_PRO_MODEL=gemini-4-hydrogen
DECISION_PROVIDER=deepseek
DECISION_MODEL=deepseek-flash
SCRAPINGANT_API_KEY=<klucz>
DEEPSEEK_API_KEY=<klucz>
DEEPSEEK_BASE_URL=https://api.deepseek.com
SEARCH_PROVIDER=deepseek
VERIFY_PROVIDER=deepseek
VERIFY_MAX_ATOMS=8
REPAIR_MAX_ATTEMPTS=1
MAX_PUBLISHED_PER_RUN=1
MAX_LINKS_PER_SOURCE=15
MAX_PROCESSED_PER_RUN=10
FETCH_CONCURRENCY=5
RUN_TIMEOUT_MS=1500000
TELEGRAM_BOT_TOKEN=<token>
TELEGRAM_CHAT_ID=<chat_id>
HEALTHCHECKS_PING_URL=<url>
# Grafiki artykułów: wyłącznie generowane przez AI (IMAGE_PROVIDER=gemini|fal|off), min. 2 (okładka + 1–2 śródtekstowe).
IMAGE_PROVIDER=gemini
IMAGE_MODEL=gemini-3.1-flash-lite-image
IMAGE_TIMEOUT_MS=45000
ARTICLE_IMAGES_MIN=2
ARTICLE_IMAGES_MAX=3
# fal.ai po zasileniu konta: IMAGE_PROVIDER=fal + FAL_API_KEY=<klucz> (FAL_IMAGE_MODEL=fal-ai/flux/schnell)
R2_ENDPOINT=https://<account>.r2.cloudflarestorage.com
R2_BUCKET=articles
R2_ACCESS_KEY_ID=<klucz>
R2_SECRET_ACCESS_KEY=<sekret>
R2_PUBLIC_BASE_URL=https://media.kombain.pl
# Opcjonalny, fail-open Cloudflare URL Cache Purge dla artykułów published (komendy mediowe CLI, wąskie uprawnienie Zone:Cache Purge)
# CF_ZONE_ID=<zone_id>
# CF_CACHE_PURGE_TOKEN=<token>
# PUBLIC_SITE_URL=https://kombain.pl
EOF
chmod 600 deploy/worker.env
```

### 11.3 Pierwszy run (limit 1, ręcznie)

Przed pierwszym runem wgraj defaulty kategorii (§15.2) — inaczej fallback przy błędzie generowania grafiki AI (`IMAGE_PROVIDER`, timeout, safety filter) wskaże URL defaultu, którego jeszcze nie ma na R2.

```bash
cd ~/kombain
docker compose -f deploy/worker.compose.yml build
docker compose -f deploy/worker.compose.yml run --rm worker
```

### 11.4 Cron (host, z lockiem przeciw nakładaniu)

```bash
crontab -e
```

```cron
0 10 * * * flock -n /tmp/kombain-worker.lock /home/ubuntu/kombain/deploy/scripts/worker-cron.sh >> /home/ubuntu/kombain-worker.log 2>&1
*/5 * * * * /home/ubuntu/kombain/deploy/scripts/publish-scheduled-cron.sh >> /home/ubuntu/kombain-publish-scheduled.log 2>&1 # KOMBAIN_PUBLISH_SCHEDULED_CRON
```

- `worker-cron.sh` uruchamia pipeline generowania artykułów raz dziennie (`0 10 * * *`): `bun src/cli.ts run --trigger cron --notify-mode <NOTIFY_MODE> --json`, dokłada `timeout 1800`, zachowuje pingi `healthchecks.io` (`/start`, sukces, `/fail`) i przy przekroczeniu 30 min wysyła Telegram + `/fail` (bez przekazywania sekretów w argv). `flock -n` pomija nowy run, jeśli poprzedni jeszcze trwa.
- `publish-scheduled-cron.sh` uruchamia się co 5 minut (`*/5 * * * *`), ma własny lock `flock -n /tmp/kombain-publish-scheduled.lock` oraz `timeout 120` i wywołuje `bun src/cli.ts publish-scheduled`. Jest celowo **niezależny od `SCHEDULE_ENABLED` w `deploy/schedule.env`** — pauza automatycznego generowania nie zatrzymuje publikacji artykułów już zaplanowanych przez redakcję. Podmień `/home/ubuntu` na katalog swojego użytkownika.

### 11.4a Opcjonalny harmonogram (`deploy/schedule.env`)

`worker-cron.sh` obsługuje opcjonalny, **niesekretny** plik `deploy/schedule.env` na VPS (można wskazać inną ścieżkę przez `SCHEDULE_ENV_FILE`). Plik jest ignorowany przez `.gitignore` i wykluczony z paczki transferowej w `deploy/scripts/release-worker.sh`, dzięki czemu release nie nadpisuje ustawień na VPS.

To warstwa przygotowana pod przyszły wąski wrapper ZeroClaw (`ops__kombain_schedule`) — całkowicie odseparowana od sekretów w `deploy/worker.env` (nigdy nie umieszczaj w `deploy/schedule.env` kluczy API, tokenów ani haseł).

Format: wyłącznie proste linie `KEY=VALUE` (puste linie i komentarze `#` dozwolone). Parser nie używa `source`/`eval` i działa fail-closed (nieznany klucz, cudzysłowy/znaki powłoki lub wartość spoza zakresu → komunikat błędu na stderr i `exit 1` bez uruchamiania Dockera).

Dozwolone klucze:
- `SCHEDULE_ENABLED` — `true` | `false` (domyślnie `true`). Dla `false` wrapper wypisuje pojedynczą linię JSONL `{"event":"cron_skipped","reason":"schedule_disabled"}` i kończy `exit 0` bez uruchamiania Dockera i bez alertu błędu / `/fail`.
- `MAX_PUBLISHED_PER_RUN` — liczba całkowita `1..2` (opcjonalna; brak klucza pozostawia wartość z `deploy/worker.env`).
- `MAX_PUBLISHED_PER_DAY` — liczba całkowita `1..3` (opcjonalna; brak klucza pozostawia wartość z `deploy/worker.env`).
- `NOTIFY_MODE` — `auto` | `webhook` | `telegram` | `both` (domyślnie `auto`: webhook ZeroClaw z automatycznym fallbackiem na Telegram, jeśli `COMPLETION_WEBHOOK_URL` jest ustawione w `deploy/worker.env`, a przy braku URL zwykły Telegram).

Przykład na VPS:

```dotenv
# Opcjonalny harmonogram crona (bez sekretów)
SCHEDULE_ENABLED=true
MAX_PUBLISHED_PER_RUN=1
MAX_PUBLISHED_PER_DAY=3
NOTIFY_MODE=auto
```

### 11.5 Podsumowanie runu

```bash
grep '"event":"run_summary"' /home/ubuntu/kombain-worker.log | tail -1
grep '"event":"dropped"' /home/ubuntu/kombain-worker.log | tail -5
```

Uwagi:
- `MAX_PUBLISHED_PER_RUN` (max 2) pilnuje kosztów; na pierwszy test `1`.
- Po limicie run kończy się, a pozostałe linki wrócą w kolejnym runie.
- Błąd źródła nie wywala runu — trafia do `source_error` w logu.

## 12. CLI workera (testowanie bez publikacji)

Z roota `~/kombain` (albo przez `scripts/worker-run.sh`):

```bash
# 1. Co mam w env (maskowane, bez wartości sekretów)
docker compose -f deploy/worker.compose.yml run --rm worker bun src/cli.ts check-env

# 2. Jak wygląda prompt Redaktora dla działu (bez wołania API)
docker compose -f deploy/worker.compose.yml run --rm worker bun src/cli.ts preview-prompt --kind editor --category "Agroenergetyka"

# 3. Pełny test jednego linku BEZ zapisu do DB (płaci za Gemini)
docker compose -f deploy/worker.compose.yml run --rm worker bun src/cli.ts run --dry-run --url "https://example.com/artykul"

# 4. Dry-run na źródłach, max 1 artykuł
docker compose -f deploy/worker.compose.yml run --rm worker bun src/cli.ts run --dry-run --limit 1

# 5. Uruchomienie dla pojedynczej kategorii (slug lub pełna nazwa; nie łączy się z --url)
docker compose -f deploy/worker.compose.yml run --rm worker bun src/cli.ts run --category agroenergetyka --limit 1

# 6. Przygotowanie gotowych szkiców (media AI/R2, status=draft, needs_human_check=false, bez dziennego capu)
docker compose -f deploy/worker.compose.yml run --rm worker bun src/cli.ts run --category agroenergetyka --as-draft --limit 1
```

Semantyka:
- `--dry-run` — scrape + Bramkarz + Redaktor + review, **bez** media i bez `saveArticle`/`rejectArticle`; wynik `wouldBe: published|draft|rejected`.
- `--as-draft` — dozwolone wyłącznie przy `--trigger manual` (inne triggery → `exit 2`). Pomija dzienny cap `MAX_PUBLISHED_PER_DAY` (ale nadal respektuje `--limit` / `MAX_PUBLISHED_PER_RUN`). Dla artykułów, które przejdą R1–R3 z `needs_real_photo=false`, generuje pełne media AI na R2 i zapisuje je jako `status='draft'`, `needs_human_check=false`, `published_at=NULL` (nie zawyża `draft_rate`). Dla `needs_real_photo=true` nadal zapisuje `pending_media` (`needs_human_check=true`, bez AI). Błędy review/LLM bez zmian.
- `--category <slug|nazwa>` — filtruje kolejkę `candidates` po kategorii w SQL przed `LIMIT` (akceptuje slug np. `agroenergetyka` lub pełną nazwę z `CATEGORIES`, odporne na spacje na brzegach i wielkość liter). Przy niezgodności decyzji Bramkarza z docelową kategorią lider dostaje poprawioną `category`, a lider i dodatki klastra cicho wracają do `status='scored'` (bez zapisu do `articles` i bez zużycia budżetu publikacji). Gdy brak kandydatów `scored` w tej kategorii, logowany jest event `category_queue_empty` z licznikiem pozostałych `status='new'`. W trybie `--dry-run --category` interwały źródeł (`isSourceDue`) pozostają respektowane (event `dry_run_category_sources`). Nie można łączyć `--category` z `--url` (`exit 2`).
- `--url` — pojedynczy link, pomija ingestion (najtańszy test). Bez `--dry-run` wykona normalny zapis z `source_id = NULL` (CLI ostrzega).
- Dry-run **nie podgląda** URL-i już zapisanych w DB — dedup zwróci `dropped/url_duplicate` przed scrapem.
- `--limit` — 1..2 (limit publikacji; w dry-run limit przetworzonych), `--max-links` 1..15.
- `--json` — JSONL zamiast linii ludzkich.
- `preview-prompt --kind gate|editor|r1|r2|r3` — te same buildery co produkcja; nic nie jest wysyłane do Gemini.
- `check-env` — tylko `set(len=…)`/`not set`, host DB bez hasła.

### 12.1 Zarządzanie mediami artykułów (zdjęcia prasowe i regeneracja AI)

Artykuły o konkretnych maszynach/pojazdach/dronach/robotach (`needs_real_photo=true`) trafiają do bazy jako `draft` z `media_status='pending_media'` i `needs_human_check=true` (worker nie generuje dla nich grafik AI). Pełne zarządzanie okładkami i zdjęciami śródtekstowymi (`inline`) odbywa się deterministycznymi komendami CLI (domyślnie **Wariant A — human-in-the-loop**, czyli `draft` zostaje szkicem do zatwierdzenia przez człowieka; opcjonalne `--publish` dostępne jest wyłącznie w `attach-media` i `generate-ai-media`).

Wszystkie komendy mediowe przyjmują `--article <ref>` (dowolny format: UUID, stały numer `#14` / `14`, jednoznaczny prefiks UUID ≥8 hex lub `slug`), natomiast starszy alias `--article-id` w `attach-media` i `generate-ai-media` zachowuje ścisłą walidację UUID dla wstecznej kompatybilności:

```bash
# 1. Lista szkiców czekających na zdjęcie (domyślnie --limit 20, max 50)
docker compose -f deploy/worker.compose.yml run --rm worker \
  bun src/cli.ts list-pending-media --limit 20 --json

# 2. Lista artykułów (published/draft) z metadanymi okładki i licznikami inline (bez surowego HTML)
docker compose -f deploy/worker.compose.yml run --rm worker \
  bun src/cli.ts list-articles --status all --limit 20 --search "John Deere" --json

# 3. Manifest mediów artykułu (okładka, sloty inline 1..N, sekcje <h2>, inline_media_meta)
docker compose -f deploy/worker.compose.yml run --rm worker \
  bun src/cli.ts inspect-media --article "#14" --json

# 4. Dopięcie oficjalnej okładki prasowej (RAM-only SSRF/25 MB → WebP ≤1200 px bez EXIF → R2 content-hash → DB)
#    Opcjonalne --clear-inline-ai atomowo usuwa stare grafiki AI z treści artykułu.
docker compose -f deploy/worker.compose.yml run --rm worker \
  bun src/cli.ts attach-media \
    --article "#14" \
    --image-url "https://press.producent.com/media/maszyna.jpg" \
    --attribution "Fot. Producent (materiały prasowe)" \
    --source-page-url "https://press.producent.com/newsroom/premiera" \
    --clear-inline-ai \
    --json

# 5. Dopięcie lub podmiana zdjęcia śródtekstowego (tryby: --replace <1..N> | --after-section <1..M> | --position auto)
#    Podpis trafia do <figcaption>, natomiast --source-page-url wyłącznie do audytowego inline_media_meta (nigdy do HTML).
docker compose -f deploy/worker.compose.yml run --rm worker \
  bun src/cli.ts attach-inline-media \
    --article "#14" \
    --image-url "https://press.producent.com/media/kabina.jpg" \
    --attribution "Fot. Producent (materiały prasowe)" \
    --source-page-url "https://press.producent.com/newsroom/premiera" \
    --after-section 2 \
    --force \
    --json

# 6. Usunięcie zdjęć śródtekstowych (--slot <1..N> | --all | --ai-only) z uzgodnieniem inline_media_meta
docker compose -f deploy/worker.compose.yml run --rm worker \
  bun src/cli.ts remove-inline-media --article "#14" --slot 1 --force --json

# 7. Awaryjny escape hatch (gdy brak oficjalnego zdjęcia prasowego): wyłącznie okładka AI (bez inline), media_status='ai'
docker compose -f deploy/worker.compose.yml run --rm worker \
  bun src/cli.ts generate-ai-media --article "#14" --json

# 8. Selektywna regeneracja grafik AI (--target cover | inline:<N> | all; --count 1..3 wyłącznie dla all)
docker compose -f deploy/worker.compose.yml run --rm worker \
  bun src/cli.ts regenerate-ai-media \
    --article "#14" \
    --target "inline:1" \
    --prompt-hint "Zbliżenie na autonomiczny opryskiwacz pracujący w rzędach kukurydzy" \
    --force \
    --json
```

Zasady bezpieczeństwa i kody wyjścia (`0` OK, `2` błąd argumentów/walidacji/stanu/niejednoznacznego `ref`, `1` błąd sieci/AI/sharp/R2/DB):
- `attach-media` i `generate-ai-media` domyślnie zostawiają `status='draft'` i `needs_human_check=true`; opcjonalne `--publish` wymaga niepustego `slug` i `category_id` (ustawia `status='published'`, `published_at = COALESCE(published_at, NOW())`, `needs_human_check=false`). Komendy `attach-inline-media`, `remove-inline-media` i `regenerate-ai-media` nie obsługują `--publish` (zawsze zachowują bieżący status).
- **Lista artykułów** obsługuje również filtr `--status scheduled` (`--status all|published|draft|scheduled`).
- **Rekord `status='rejected'`** jest **zawsze** blokowany (nawet z `--force` → `exit 2`).
- Każda modyfikacja mediów na już opublikowanym (`status='published'`) lub zaplanowanym (`status='scheduled'`) artykule wymaga jawnej flagi `--force` (bez `--force` → `exit 2`). Operacja z `--force` zachowuje bieżący status i istniejący `published_at` (dla `scheduled` nie publikuje przedwcześnie i nie wyzwala Cloudflare Cache Purge), a upload na R2 pod nowym kluczem z content-hashem (`articles/{slug}-{contentHash8}.webp` / `-inline-{n}-{contentHash8}.webp`) gwarantuje cache-busting przy `Cache-Control: immutable`. Po udanym zapisie w DB dla końcowego statusu `published` (`--force` lub `--publish`) CLI uruchamia opcjonalny, fail-open Cloudflare URL Cache Purge (patrz §15.4).
- Fail-fast przed siecią i AI: błędy referencji artykułu (`not_found` / `ambiguous` / `invalid`), stanu artykułu oraz nieistniejącego slotu `--replace`/`--slot`/`inline:<N>` lub sekcji `--after-section` zwracają `exit 2` zanim zostanie pobrany obraz lub wywołany provider AI/R2.
- `generate-ai-media` oraz `regenerate-ai-media` działają fail-closed dla `IMAGE_PROVIDER=off` lub braku klucza/R2 (bez cichego fallbacku na `defaults/*.webp`). Podmiana okładki na AI zeruje `image_attribution` i `image_source_url` do `NULL`.
- Wszystkie 5 komend mutujących media (`attach-media`, `attach-inline-media`, `remove-inline-media`, `generate-ai-media`, `regenerate-ai-media`) wykonują atomowy, deterministyczny reconcile źródeł aktywnych zdjęć prasowych (`image_source_url` oraz `inline_media_meta[].source_page_url`) do `articles.external_refs` z `kind: "media"` (deduplikacja względem `source_url` i istniejących wpisów, limit 6, pełna ochrona wpisów redakcyjnych/ręcznych z `kind !== "media"` i automatyczne sprzątanie nieużywanych linków; wynik zwracany w JSON w polu `mediaExternalRefs: { count, added, removed }`).

**Migracja bazy (`article_no` + `inline_media_meta`):** przed uruchomieniem nowych komend na istniejącej bazie wykonaj (po backupie) idempotentną migrację `deploy/sql/migrate-media-v2.sql` i odśwież konfigurację Directusa:

```bash
docker exec -i n8n-docker-postgres-1 psql -U kombain_user -d kombain -v ON_ERROR_STOP=1 < deploy/sql/migrate-media-v2.sql
```

Następnie uruchom `deploy/scripts/configure-directus-ux.sh` (ustawia `article_no` i `inline_media_meta` jako pola read-only oraz czyści cache schematu) i upewnij się, że `inline_media_meta` pozostaje ukryte dla roli Public API Directusa.

### 12.2 Planowana publikacja artykułów (`status='scheduled'`)

Artykuły w stanie `draft` lub `scheduled` (z niepustym `slug`, przypisanym `category_id`, bez `pending_media` i z `needs_human_check=false`) można zaplanować na konkretną datę z jawnym offsetem strefy czasowej (`Z` lub `±HH:MM`):

```bash
# 1. Zaplanuj publikację (wymaga ISO-8601 z Z lub ±HH:MM oraz daty w przyszłości)
docker compose -f deploy/worker.compose.yml run --rm worker \
  bun src/cli.ts schedule-article --article "#14" --at "2026-12-30T10:00:00+01:00" --json

# 2. Podgląd kolejki zaplanowanych publikacji (UTC oraz Europe/Warsaw)
docker compose -f deploy/worker.compose.yml run --rm worker \
  bun src/cli.ts list-scheduled --limit 20 --json

# 3. Cofnięcie zaplanowanego artykułu do draft (published_at = NULL)
docker compose -f deploy/worker.compose.yml run --rm worker \
  bun src/cli.ts unschedule-article --article "#14" --json

# 4. Dry-run publikacji przeterminowanych artykułów (zero mutacji DB, purge i Telegrama)
docker compose -f deploy/worker.compose.yml run --rm worker \
  bun src/cli.ts publish-scheduled --dry-run --json

# 5. Publikacja przeterminowanych artykułów (wywoływana przez crona co 5 min)
docker compose -f deploy/worker.compose.yml run --rm worker \
  bun src/cli.ts publish-scheduled
```

Zachowanie:
- `schedule-article` i `list-scheduled` zwracają czas jednocześnie w **UTC** i **`Europe/Warsaw`**. Brak offsetu, zły format daty lub data `<= now` → `exit 2`.
- `publish-scheduled` atomowo promuje kompletne artykuły `scheduled` z `published_at <= NOW()` do `published`, wywołuje fail-open Cloudflare URL Cache Purge (w tym `/sitemap.xml`) dla każdego wypromowanego wpisu i wysyła wiadomość Telegram **wyłącznie** wtedy, gdy `promoted > 0` lub `blocked > 0` (przy `0/0` pozostaje cicho). Błąd purge lub Telegrama nie cofa już zapisanej publikacji w DB.

**Konfiguracja panelu Directusa po migracji `deploy/sql/migrate-scheduled-publishing.sql`:**
Po wykonaniu backupu i migracji `migrate-scheduled-publishing.sql` (oraz odświeżeniu schematu Directusa) uruchom oba skrypty — najpierw `--dry-run`, potem właściwy przebieg:

```bash
cd ~/kombain-deploy
bash deploy/scripts/configure-directus-fields.sh --dry-run
bash deploy/scripts/configure-directus-fields.sh
bash deploy/scripts/configure-directus-ux.sh --dry-run
bash deploy/scripts/configure-directus-ux.sh
```

Skrypty dodadzą status **„Zaplanowany”** (`scheduled`) z niebieskim badge'em, bookmark **„Zaplanowane do publikacji”**, notatkę pod `published_at` oraz rozszerzą Flow **„Kombain: auto published_at”** o walidację dat i kompletności.

## 13. Alerty i dead man's switch

Worker wysyła **jedno podsumowanie na run** (Telegram) oraz alert w tej samej wiadomości, gdy: `errors >= 3` albo padły wszystkie źródła. `worker_fatal` i timeout (124) idą osobnym alertem.

### 13.1 Telegram

1. W Telegramie: `@BotFather` → `/newbot` → nazwa → dostajesz token.
2. Napisz coś do bota, potem:

```bash
curl -s "https://api.telegram.org/bot<TOKEN>/getUpdates" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["result"][-1]["message"]["chat"]["id"])'
```

3. Do `deploy/worker.env`: `TELEGRAM_BOT_TOKEN=...` i `TELEGRAM_CHAT_ID=...`.
4. Test: `scripts/worker-run.sh run --dry-run --limit 1` **nie wysyła** alertów (dry-run jest cichy). Test kanału robisz realnym runem albo tymczasowo przez `run --limit 1`.

### 13.2 healthchecks.io (brak runu = alert)

1. `https://healthchecks.io` → **Add Check**: period 1 h, grace 12 h.
2. Skopiuj ping URL do `HEALTHCHECKS_PING_URL`.
3. Worker pinguje `/start` na początku, base URL po sukcesie, `/fail` przy fatal/timeoucie.
4. Brak pingów przez 12 h → healthchecks wyśle mail/Telegram „worker nie działa”.

### 13.3 Pamięć porażek (backoff)

Tabela `article_failures`: link, który rzucił błąd, dostaje `attempts+1`; po **3 próbach** jest pomijany przez **7 dni** (bez scrape i bez LLM), a po wygaśnięciu okna dostaje jedną próbę (kolejny błąd znów uruchamia 7-dniową przerwę). Sukces (published/draft/rejected) czyści wpis. To zatrzymuje cichy retry-loop i koszty.

Migracja istniejącej bazy (jako `kombain_user` — worker ma DML na tej roli):

```bash
docker exec -i n8n-docker-postgres-1 psql -U kombain_user -d kombain -v ON_ERROR_STOP=1 < deploy/sql/migrate-article-failures.sql
```

Podgląd:

```bash
docker exec n8n-docker-postgres-1 psql -U kombain_user -d kombain -c "SELECT source_url, attempts, last_stage, last_seen_at FROM article_failures ORDER BY last_seen_at DESC LIMIT 10;"
```

## 14. Frontend Astro (Cloudflare Pages)

`apps/web` to Astro SSR (`output: "server"`) z adapterem `@astrojs/cloudflare`.

**Build (Pages):**
- Root directory: repo root
- Build command: `npm run build --workspace @kombain/web`
- Output directory: `apps/web/dist`

**Env w Pages (Production + Preview):**
```bash
DIRECTUS_URL=https://cms.kombain.pl
DIRECTUS_PUBLIC_READ_TOKEN=<token read-only>
TURNSTILE_SITE_KEY=<site key widgetu Turnstile>
TURNSTILE_SECRET_KEY=<sekret Turnstile — wyłącznie server-side, jako secret>
```

**Turnstile (formularz `/kontakt`):** widget musi być utworzony w dashboardzie Cloudflare → Turnstile w trybie **Invisible** (para sitekey/secret powyżej). Token z formularza jest obowiązkowo weryfikowany server-side przez Siteverify przed zapisem do Directusa (fail closed: brak/błędny token, błąd Siteverify lub brak konfiguracji = brak zapisu). Warunkiem włączenia trybu Invisible przez Cloudflare jest odwołanie do Cloudflare Turnstile Privacy Addendum w polityce prywatności serwisu.

**Cache:** trasy SSR ustawiają `Cache-Control: public, s-maxage=3600, stale-while-revalidate=86400`; strony 404 mają `no-store`. Po ręcznej edycji artykułu w Directusie uruchom deploy hook / purge (§15).

**Smoke test:**
```bash
curl -sI https://kombain.pl/ | grep -i cache-control
curl -s https://kombain.pl/ | grep -o '<title>[^<]*' | head -1
```

## 15. R2 `media.kombain.pl`, defaulty kategorii i webhook Pages

### 15.1 Bucket i domena publiczna

1. Cloudflare R2 → bucket `articles` (ten sam, którego używa worker).
2. R2 → bucket → **Settings → Custom Domains** → `media.kombain.pl`.
3. Cloudflare utworzy rekord DNS; poczekaj na status **Active**.
4. W `deploy/worker.env` muszą być ustawione:
   `R2_ENDPOINT`, `R2_BUCKET=articles`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`,
   `R2_PUBLIC_BASE_URL=https://media.kombain.pl`.

Worker wgrywa wygenerowane ilustracje AI jako `articles/{slug}-{hash8}.webp` z `Cache-Control: public, max-age=31536000, immutable` (zero re-hostingu cudzych `og:image`).

### 15.2 Defaulty 6 kategorii

Pliki źródłowe: `apps/worker/assets/defaults/*.webp` (1200×675, webp). Upload **na VPS przez kontener** (bez Buna na hoście):

```bash
cd ~/kombain
docker compose -f deploy/worker.compose.yml run --rm --build worker \
  bun src/scripts/upload-defaults.ts
```

Alternatywnie lokalnie, jeśli masz Bun i `deploy/worker.env`:

```bash
set -a; . deploy/worker.env; set +a
bun apps/worker/src/scripts/upload-defaults.ts
```

Zrób to **przed pierwszym runem workera** — w razie błędu generowania grafiki AI artykuł dostaje URL defaultu kategorii, a bez wgranych plików będzie 404.

Oczekiwane: 6 linii `OK <kategoria>: https://media.kombain.pl/defaults/<slug>.webp`.

Weryfikacja:

```bash
for slug in ai-i-automatyzacja rolnictwo-precyzyjne inteligentne-maszyny-i-drony \
  biotechnologia-i-nauka agroenergetyka biznes-agtech-i-prawo; do
  curl -sI "https://media.kombain.pl/defaults/$slug.webp" \
    | grep -Ei 'HTTP/|content-type|cache-control' | tr '\n' ' '
  echo
done
```

Oczekiwane: `200`, `content-type: image/webp`, `cache-control: public, max-age=31536000, immutable`.

### 15.3 Webhook: Directus → Cloudflare Pages

1. Cloudflare Pages → projekt frontendu → **Settings → Builds & deployments → Deploy hooks**.
2. Utwórz hook `directus-articles-publish` i skopiuj URL (trzymaj poza repo).
3. Directus → **Settings → Flows** → nowy flow:
   - Trigger: **Event Hook**, kolekcja `articles`, akcje `create` + `update`.
   - Condition (opcjonalny): `$trigger.payload.status == 'published'`. Uwaga: przy `update` payload może zawierać tylko zmienione pola — jeśli nie masz pewności, pomiń warunek (deploy przy każdym create/update) albo dodaj drugi flow.
   - Operation: **Webhook / HTTP Request** → `POST` na URL deploy hooka, timeout 10 s.
   - Bez body; Pages i tak przebuduje projekt.
   - **Ważne:** worker pisze bezpośrednio do PostgreSQL, z pominięciem API Directusa, więc ten Event Hook dotyczy ręcznych edycji w panelu/API. Publikacje pipeline’u nie wywołają Flow — ich listingi odświeżą się przez cache TTL/SWR; jeśli mają być natychmiast, dodaj webhook po stronie workera (poza zakresem F3-T2).
4. Test ręczny:

```bash
curl -fsS -X POST "$PAGES_DEPLOY_HOOK_URL" -o /dev/null -w '%{http_code}\n'
```

`PAGES_DEPLOY_HOOK_URL` trzymaj w Directusie/Cloudflare, nie w repo ani w `.env` workera.

### 15.3a Directus Flow: automatyczne `published_at` i walidacja ręcznej publikacji

> Ten Flow oraz hurtowy przycisk „Opublikuj zaznaczone” tworzy i idempotentnie migruje skrypt `deploy/scripts/configure-directus-ux.sh` (patrz §6). Poniższy opis pozostaje jako referencja ręczna i audytowa.

Worker przy publikacji wpisuje `published_at = NOW()` bezpośrednio w SQL. Gdy redaktor ręcznie utworzy artykuł jako `published` albo zmieni `articles.status` z `draft` na `published` w panelu Directusa, kolumna `published_at` zostałaby `NULL` (artykuł wypada ze standardowego sortowania frontendu po `-published_at`), a pusty `slug` lub brak `category_id` zepsułyby trasowanie strony.

Aby Directus 10.13 obsługiwał zarówno `items.create`, jak i `items.update` — bez błędu na brak `$trigger.keys` przy `create`, bez błędu `isolated-vm` (`ExternalCopy`) na obiektach `Joi.ValidationError` po gałęzi `condition.reject`, bez nadpisywania istniejącego `published_at` i z twardą walidacją niepustego `slug` oraz `category_id` — Flow **„Kombain: auto published_at”** ma 5-operacyjną topologię drzewa (wymaganą przez `UNIQUE` na `directus_operations.resolve`/`reject`, bez żadnej operacji `exec` osiągalnej po `condition.reject`):

1. **Trigger — Event Hook:**
   - **Type:** `Filter (Blocking)`
   - **Scope:** `items.create`, `items.update`
   - **Collections:** `articles`
   - **Response Body:** `Data of Last Operation` (`$last` — zwrócony obiekt zastępuje payload przekazywany do zapisu)
2. **Operacja 1 (root) — Run Script** (klucz: `prepare_event`, Resolve → `check_is_update`):
   - Uruchamia się jako pierwsza na czystym `keyedData`.
   - Dla `items.update` (`$trigger.event` kończące się na `items.update`) zwraca `{ is_update: true }`.
   - Dla `items.create`: gdy `payload.status === 'published'`, waliduje niepusty `slug` (`trim().length > 0`) i `category_id` (w razie braku rzuca `Error` i przerywa zapis), a gdy brak `payload.published_at`, ustawia `new Date().toISOString()`; zwraca `{ is_update: false, payload }` (dla `draft`/`rejected` z nietkniętym `payload`).
3. **Operacja 2 — Condition** (klucz: `check_is_update`):
   - **Filter:** `{"prepare_event": {"is_update": {"_eq": true}}}`
   - **Resolve (`items.update`):** przechodzi z czystym `keyedData` do `existing_article` → `set_published_at`.
   - **Reject (`items.create`):** omija `existing_article` (na `create` brak `$trigger.keys`) i przechodzi do operacji `transform` (`return_create_payload`), bez uruchamiania `exec` po `condition.reject`.
4. **Operacja 3a (gałąź `update`) — Read Data** (klucz: `existing_article`, Resolve po `check_is_update`):
   - **Permissions:** `Full Access`
   - **Collection:** `articles`
   - **IDs:** pozostaw **puste** (*ważne:* pole `IDs` w Directus 10.13 potrafi zawinąć tablicę w `[["<uuid>"]]` i wywołać błąd PostgreSQL `invalid input syntax for type uuid`)
   - **Query:** `{"filter": {"id": {"_in": "{{$trigger.keys}}"}}, "fields": ["id", "status", "published_at", "slug", "category_id"]}`
   - *Dlaczego `Read Data` jest potrzebne:* w Directus 10 przy `items.update` obiekt `$trigger.payload` zawiera wyłącznie zmienione pola z formularza. Odczyt rekordu pozwala połączyć `existing` + `payload` (np. zwykła edycja tytułu na opublikowanym artykule bez podawania `slug`/`category_id` przechodzi czysto, a istniejące `published_at` nie jest nadpisywane).
5. **Operacja 4a (gałąź `update`) — Run Script** (klucz: `set_published_at`, Resolve po `existing_article`):
   - Dla każdego aktualizowanego rekordu oblicza efektywny `status`, `slug` i `category_id` (`existing` + `payload`).
   - Jeśli `payload.status === 'published'` lub edycja opublikowanego artykułu jawnie modyfikuje `slug`/`category_id`, weryfikuje niepusty `slug` (`trim().length > 0`) oraz niepuste `category_id`; w razie braku rzuca `Error` (blokuje zapis).
   - Przy pojedynczej edycji (`rows.length === 1`), gdy `payload.status === 'published'`, brak `payload.published_at` i brak `rows[0].published_at`, ustawia `payload.published_at = new Date().toISOString()`.
   - Przy masowej edycji (`rows.length !== 1`) nie ustawia/nie nadpisuje `published_at`, a zwykłe edycje `draft`/`rejected` zawsze zwracają nietknięty `payload`.
6. **Operacja 3b (gałąź `create`) — Transform Payload** (klucz: `return_create_payload`, Reject po `check_is_update`):
   - **Type:** `transform`
   - **Options:** `{"json": "{{prepare_event.payload}}"}`
   - `applyOptionsData` + `optionToObject` zwracają bezpośrednio obiekt `prepare_event.payload` jako `$last` ze statusem `resolve` (bez `isolated-vm`), dzięki czemu Directus kończy `items.create` z gotowym payloadem.

Równoległy Manual Flow **„Opublikuj zaznaczone”** (`location: "collection"`, `requireConfirmation: true`) ma 3 operacje: `build_now` (zwraca `{ now }`) → `publish_without_date` (szkice z istniejącym `published_at`, ustawia wyłącznie `status: "published"`) → `publish_with_date` (szkice bez `published_at`, ustawia `status: "published"` i `published_at: "{{build_now.now}}"`). Obie operacje `item-update` filtrują jawnie przez `_and`: `id._in`, `status._eq: "draft"`, `needs_human_check._eq: false`, `category_id._nnull: true`, `slug._nnull: true`, `slug._nempty: true` (operator `_nempty` zamiast `_neq: ""` wymagany przez Directus 10.13).

- Tak jak Flow w §15.3, te Flows dotyczą wyłącznie ręcznych operacji w panelu/API Directusa (worker zapisuje bezpośrednio do PostgreSQL).

### 15.4 Cache po publikacji

Deploy hook odświeża build Pages. SSR-owe odpowiedzi mają `s-maxage=3600` + SWR, więc po edycji artykułu w Directusie Cache-Control nadal może podać starą wersję do 1 h.

**Opcjonalny, fail-open Cloudflare URL Cache Purge w workerze (komendy mediowe CLI):**
- Aby po zmianie okładki/zdjęć inline lub publikacji z CLI (`attach-media`, `attach-inline-media`, `remove-inline-media`, `generate-ai-media`, `regenerate-ai-media`) natychmiast odświeżyć cache SSR dla opublikowanych artykułów, ustaw w `deploy/worker.env` na VPS (nigdy w repo):
  - `CF_ZONE_ID` — ID strefy Cloudflare dla `kombain.pl`,
  - `CF_CACHE_PURGE_TOKEN` — sekretny token API z wąskim uprawnieniem wyłącznie `Zone:Cache Purge` (tylko dla strefy `kombain.pl`),
  - `PUBLIC_SITE_URL` — opcjonalny publiczny adres serwisu (domyślnie `https://kombain.pl`).
- Worker wywołuje `POST /client/v4/zones/:zone_id/purge_cache` wyłącznie po udanym zapisie w DB dla artykułu o końcowym statusie `published` (`--force`, `--publish` lub promocja przez `publish-scheduled`), czyszcząc URL-e `/artykul/{slug}`, `/`, `/kategoria/{category_slug}` oraz `/sitemap.xml`. Dla `draft` i `scheduled` żądanie nie jest wysyłane (`cachePurge.reason = "not_published"`).
- Mechanizm jest **fail-open**: brak konfiguracji, timeout lub błąd API Cloudflare nigdy nie cofa zapisu w DB ani nie zmienia `exit 0` (wynik trafia do pola `cachePurge` w JSON bez ujawniania tokenu). Po ręcznych edycjach w samym Directusie nadal możesz dodać purge w Flow lub wykonać ręczny purge po ważnej korekcie.

Uwaga: `uploadToR2` ustawia `Cache-Control: public, max-age=31536000, immutable`. Podmiana defaultu pod tą samą nazwą nie odświeży cache — użyj nowej nazwy/version (wymaga zmiany `DEFAULT_CATEGORY_IMAGES` i deployu workera) albo wykonaj purge R2/CDN.

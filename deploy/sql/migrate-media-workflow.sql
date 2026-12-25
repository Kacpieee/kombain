-- Migracja MEDIA-1: workflow zdjęć prasowych i statusów mediów na tabeli `articles`.
-- Bezpieczna do wielokrotnego uruchomienia: ZERO `DROP`, wyłącznie `IF NOT EXISTS` / sprawdzanie `pg_constraint`.
-- Doprowadza istniejącą bazę do stanu zgodnego z `packages/db/schema.sql`.
--
-- OPS (po backupie bazy `kombain` na VPS):
--   1. Uruchom migrację:
--      docker exec -i n8n-docker-postgres-1 psql -U kombain_user -d kombain -v ON_ERROR_STOP=1 < deploy/sql/migrate-media-workflow.sql
--   2. Odśwież schemat Directusa (POST /utils/cache/clear?system=true lub restart kontenera `directus`)
--      i uruchom ponownie `deploy/scripts/configure-directus-ux.sh` (konfiguruje pola, zakładki,
--      bezpiecznik `pending_media` i na końcu czyści cache schematu).
--   3. W Directusie (Access Policies → Public API → `articles`): zezwól na odczyt `image_attribution`,
--      NIE udostępniaj `image_source_url` ani `media_status`.

BEGIN;

ALTER TABLE articles ADD COLUMN IF NOT EXISTS image_attribution TEXT;
ALTER TABLE articles ADD COLUMN IF NOT EXISTS image_source_url TEXT;
ALTER TABLE articles ADD COLUMN IF NOT EXISTS media_status VARCHAR(24);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conrelid = 'articles'::regclass
          AND conname = 'articles_media_status_check'
    ) THEN
        ALTER TABLE articles
            ADD CONSTRAINT articles_media_status_check
            CHECK (media_status IS NULL OR media_status IN ('pending_media', 'ready', 'ai', 'default'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_articles_pending_media
    ON articles(created_at DESC)
    WHERE status = 'draft' AND media_status = 'pending_media';

COMMIT;

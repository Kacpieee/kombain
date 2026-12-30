-- Migracja SCHED-1: planowana publikacja artykułów (status = 'scheduled') na tabeli `articles`.
-- Bezpieczna do wielokrotnego uruchomienia: ZERO `DROP TABLE`, pojedyncza transakcja BEGIN/COMMIT.
-- Doprowadza istniejącą bazę do stanu zgodnego z `packages/db/schema.sql`.
--
-- OPS (po backupie bazy `kombain` na VPS):
--   1. Uruchom migrację:
--      docker exec -i n8n-docker-postgres-1 psql -U kombain_user -d kombain -v ON_ERROR_STOP=1 < deploy/sql/migrate-scheduled-publishing.sql
--   2. Odśwież schemat Directusa (POST /utils/cache/clear?system=true lub restart kontenera `directus`).

BEGIN;

DO $$
DECLARE
    v_status_attnum SMALLINT;
    v_rec RECORD;
    v_def TEXT;
    v_has_valid BOOLEAN := false;
BEGIN
    SELECT attnum INTO v_status_attnum
    FROM pg_attribute
    WHERE attrelid = 'articles'::regclass
      AND attname = 'status'
      AND NOT attisdropped;

    IF v_status_attnum IS NULL THEN
        RAISE EXCEPTION 'Kolumna articles.status nie istnieje';
    END IF;

    -- Dopasowujemy wyłącznie constrainty CHECK dotyczące samej kolumny `status`
    -- (1-elementowe conkey), aby nigdy nie ruszyć `chk_articles_category`.
    FOR v_rec IN
        SELECT c.oid, c.conname
        FROM pg_constraint c
        WHERE c.conrelid = 'articles'::regclass
          AND c.contype = 'c'
          AND c.conkey = ARRAY[v_status_attnum]
    LOOP
        v_def := pg_get_constraintdef(v_rec.oid);
        IF v_rec.conname = 'articles_status_check'
           AND v_def LIKE '%''published''%'
           AND v_def LIKE '%''rejected''%'
           AND v_def LIKE '%''draft''%'
           AND v_def LIKE '%''scheduled''%'
        THEN
            v_has_valid := true;
        ELSIF v_def ~* '\m(ANY|IN)\s*\(' THEN
            EXECUTE format('ALTER TABLE articles DROP CONSTRAINT %I', v_rec.conname);
        END IF;
    END LOOP;

    IF NOT v_has_valid THEN
        ALTER TABLE articles
            ADD CONSTRAINT articles_status_check
            CHECK (status IN ('published', 'rejected', 'draft', 'scheduled'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_articles_scheduled_due
    ON articles(published_at ASC)
    WHERE status = 'scheduled';

COMMIT;

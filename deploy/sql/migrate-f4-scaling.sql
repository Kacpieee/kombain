-- Migracja F4: skalowanie na 30–50 źródeł + kolejka kandydatów (`candidates`).
-- Bezpieczna do wielokrotnego uruchomienia: ZERO `DROP`, wyłącznie `IF NOT EXISTS`.
-- Doprowadza istniejącą bazę (pre-F4) do stanu zgodnego z `packages/db/schema.sql`.
--
-- OPS (po uruchomieniu na VPS):
--   1. Wyczyść cache schematu Directusa: `POST /utils/cache/clear` (admin) albo restart kontenera `directus`.
--   2. Przed F4-T5 sprawdź, czy rola `Public API` ma odczyt `articles.external_refs`
--      (Settings → Access Policies → Public API → kolekcja `articles`).
--
-- Uwaga: `candidates` jest wewnętrzną tabelą workera (jak `article_failures`),
-- więc NIE rejestrujemy jej w `deploy/scripts/register-collections.sh`.

BEGIN;

-- 1. Źródła: kolejność, język i healthcheck z auto-pauzą.
ALTER TABLE sources ADD COLUMN IF NOT EXISTS priority INTEGER NOT NULL DEFAULT 5 CHECK (priority BETWEEN 1 AND 10);
ALTER TABLE sources ADD COLUMN IF NOT EXISTS language VARCHAR(10) NOT NULL DEFAULT 'en';
ALTER TABLE sources ADD COLUMN IF NOT EXISTS consecutive_errors INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_errors >= 0);
ALTER TABLE sources ADD COLUMN IF NOT EXISTS last_error TEXT;
ALTER TABLE sources ADD COLUMN IF NOT EXISTS fetch_interval_minutes INTEGER NOT NULL DEFAULT 360 CHECK (fetch_interval_minutes >= 15);

-- 2. Artykuły: zewnętrzne referencje z Redaktora (review R3) + indeks pod dzienny cap/listę.
ALTER TABLE articles ADD COLUMN IF NOT EXISTS external_refs JSONB;
CREATE INDEX IF NOT EXISTS idx_articles_published_at ON articles(published_at DESC) WHERE status = 'published';

-- 3. Kolejka kandydatów (wewnętrzna tabela workera).
CREATE TABLE IF NOT EXISTS candidates (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    source_id UUID REFERENCES sources(id) ON DELETE SET NULL,
    source_url TEXT NOT NULL UNIQUE,
    original_title VARCHAR(500) NOT NULL,
    snippet TEXT,
    pub_date TIMESTAMPTZ,
    status VARCHAR(20) NOT NULL DEFAULT 'new'
        CHECK (status IN ('new', 'scored', 'processing', 'done', 'skipped', 'rejected')),
    score SMALLINT CHECK (score IS NULL OR score BETWEEN 1 AND 10),
    score_reason TEXT,
    category VARCHAR(100),
    cluster_key VARCHAR(120),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_candidates_queue
    ON candidates(status, score DESC NULLS LAST, pub_date DESC NULLS LAST, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_candidates_cluster ON candidates(cluster_key) WHERE cluster_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_candidates_status_updated ON candidates(status, updated_at);

-- 4. Własność dla workera. Na VPS rolą zapisującą jest `kombain_user`; lokalny
--    `scripts/db-test.sh` ma tylko `postgres`, więc przekazanie jest warunkowe.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kombain_user') THEN
        ALTER TABLE IF EXISTS candidates OWNER TO kombain_user;
    END IF;
END $$;

COMMIT;

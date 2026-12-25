-- kombain.pl DDL — PostgreSQL 16+ (Dokumentacja §3.1)
-- Świadome rozszerzenia względem spec (zatwierdzone w briefie F1-T1):
--   1. articles.needs_human_check — wymagane przez AGENTS §2.8 (review-faile → draft + needs_human_check)
--   2. chk_articles_category — published/draft muszą mieć kategorię; rejected może być bez kategorii
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- 1. Tabela Kategorii (Sztywny słownik 6 działów)
CREATE TABLE categories (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name VARCHAR(100) NOT NULL UNIQUE,
    slug VARCHAR(100) NOT NULL UNIQUE,
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Seed 6 sztywnych kategorii wymaganych przez logikę portalu (nazwy = enum Bramkarza)
INSERT INTO categories (name, slug, description) VALUES
('AI i Automatyzacja', 'ai-i-automatyzacja', 'Algorytmy uczenia maszynowego, Computer Vision i automatyzacja procesów decyzyjnych.'),
('Rolnictwo Precyzyjne', 'rolnictwo-precyzyjne', 'Systemy GIS, teledetekcja satelitarna, mapowanie gleby, VRA oraz IoT.'),
('Inteligentne Maszyny i Drony', 'inteligentne-maszyny-i-drony', 'Mechatronika, nawigacja RTK/GPS, LiDAR, robotyka polowa oraz drony (UAV).'),
('Biotechnologia i Nauka', 'biotechnologia-i-nauka', 'Inżynieria genetyczna, CRISPR-Cas, mikrobiologia gleby i badania naukowe.'),
('Agroenergetyka', 'agroenergetyka', 'OZE w rolnictwie, agrofotowoltaika, biogazownie nowej generacji i mikrosieci.'),
('Biznes AgTech i Prawo', 'biznes-agtech-i-prawo', 'Finansowanie VC, fuzje i przejęcia w AgTech, modele SaaS oraz regulacje prawne (drony, AI).')
ON CONFLICT (slug) DO NOTHING;

-- 2. Tabela Źródeł (zastępuje tabelę z Master workflow.txt)
-- Kolumny F4 (priority → fetch_interval_minutes) obsługują 30–50 źródeł:
-- kolejność pobierania, język i healthcheck z auto-pauzą po serii błędów.
CREATE TABLE sources (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name VARCHAR(150) NOT NULL,
    url TEXT NOT NULL UNIQUE,
    type VARCHAR(20) NOT NULL CHECK (type IN ('rss', 'scraper')),
    link_selector VARCHAR(255),
    is_active BOOLEAN NOT NULL DEFAULT true,
    last_checked_at TIMESTAMPTZ,
    priority INTEGER NOT NULL DEFAULT 5 CHECK (priority BETWEEN 1 AND 10),
    language VARCHAR(10) NOT NULL DEFAULT 'en',
    consecutive_errors INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_errors >= 0),
    last_error TEXT,
    fetch_interval_minutes INTEGER NOT NULL DEFAULT 360 CHECK (fetch_interval_minutes >= 15),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Tabela Artykułów (zastępuje tabelę z Worker.txt)
CREATE TABLE articles (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    source_id UUID REFERENCES sources(id) ON DELETE SET NULL,
    category_id UUID REFERENCES categories(id) ON DELETE RESTRICT,
    status VARCHAR(20) NOT NULL CHECK (status IN ('published', 'rejected', 'draft')),
    title VARCHAR(255) NOT NULL,
    slug VARCHAR(255) UNIQUE,
    source_url TEXT NOT NULL UNIQUE,
    image_url TEXT,
    image_attribution TEXT,
    image_source_url TEXT,
    media_status VARCHAR(24) CONSTRAINT articles_media_status_check CHECK (media_status IS NULL OR media_status IN ('pending_media', 'ready', 'ai', 'default')),
    text_content TEXT,
    tldr JSONB,
    tech_summary JSONB,
    rejection_reason TEXT,
    needs_human_check BOOLEAN NOT NULL DEFAULT false,
    external_refs JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    published_at TIMESTAMPTZ,
    CONSTRAINT chk_articles_category CHECK (status = 'rejected' OR category_id IS NOT NULL)
);

CREATE INDEX idx_articles_status_created ON articles(status, created_at DESC);
CREATE INDEX idx_articles_slug ON articles(slug);
CREATE INDEX idx_articles_category ON articles(category_id);
-- Partial index pod dzienny cap publikacji (MAX_PUBLISHED_PER_RUN/dzień) i listing web.
CREATE INDEX IF NOT EXISTS idx_articles_published_at ON articles(published_at DESC) WHERE status = 'published';
-- Partial index pod kolejkę szkiców oczekujących na zdjęcia prasowe (MEDIA-1).
CREATE INDEX IF NOT EXISTS idx_articles_pending_media ON articles(created_at DESC) WHERE status = 'draft' AND media_status = 'pending_media';

-- 4. Tabela Tagów
CREATE TABLE tags (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name VARCHAR(100) NOT NULL,
    slug VARCHAR(100) NOT NULL UNIQUE
);

-- 5. Tabela Łącząca Artykuły i Tagi (Relacja M:N)
-- Jednokolumnowy PK jest wymagany przez Directus 10 (inaczej ignoruje kolekcję);
-- para (article_id, tag_id) pozostaje unikalna.
CREATE TABLE article_tags (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    article_id UUID NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
    tag_id UUID NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    UNIQUE (article_id, tag_id)
);

-- 6. Pamięć porażek linków (backoff: 3 próby / 7 dni) — chroni przed pętlą retry i kosztami LLM
CREATE TABLE IF NOT EXISTS article_failures (
    source_url TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL DEFAULT 1,
    last_stage VARCHAR(50),
    last_error TEXT,
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_article_failures_last_seen ON article_failures(last_seen_at DESC);

-- 7. Kolejka kandydatów F4 (wewnętrzna tabela workera — NIE jest kolekcją Directusa).
-- Skalowanie na 30–50 źródeł: najpierw tanio zbieramy i oceniamy linki, dopiero najlepsze
-- trafiają w kosztowny pipeline (scrape + LLM). Klaster (`cluster_key`) grupuje ten sam temat.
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

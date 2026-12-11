-- kombain.pl — kanoniczny seed 31 wysokosygnałowych źródeł AgTech (30 aktywnych + 1 wyciszone).
-- Wymaga migracji F4 (`deploy/sql/migrate-f4-scaling.sql`) dla kolumn priority/language/fetch_interval_minutes.
-- Weryfikacja live silnikiem workera (`bash scripts/check-sources.sh deploy/sql/seed-sources.sql`):
--   - 100% aktywnych źródeł: RSS 200 w < 8 s, 2/2 najnowsze artykuły >= 800 znaków po Readability (direct fetch, 0 ScrapingAnt),
--   - odfiltrowane ogólne portale o niskim sygnale tematycznym oraz duplikat `precisionag.com/feed/` (301 → globalagtechinitiative.com).
-- Idempotentny: ON CONFLICT (url) DO NOTHING nie nadpisuje ręcznych zmian w Directusie (np. is_active, priority).

INSERT INTO sources
    (name, url, type, link_selector, priority, language, fetch_interval_minutes, is_active)
VALUES
    -- 1. AI i Automatyzacja
    ('Future Farming', 'https://www.futurefarming.com/feed/', 'rss', NULL, 9, 'en', 360, true),
    ('Global AgTech Initiative', 'https://www.globalagtechinitiative.com/feed/', 'rss', NULL, 9, 'en', 360, true),
    ('AgTechNavigator', 'https://www.agtechnavigator.com/arc/outboundfeeds/rss/', 'rss', NULL, 8, 'en', 360, true),
    ('Agritech Digest', 'https://agritechdigest.com/feed/', 'rss', NULL, 8, 'en', 360, true),
    ('iGrow News', 'https://igrownews.com/feed/', 'rss', NULL, 8, 'en', 360, true),

    -- 2. Rolnictwo Precyzyjne
    ('CropLife', 'https://www.croplife.com/feed/', 'rss', NULL, 8, 'en', 360, true),
    ('Sprayers 101', 'https://sprayers101.com/feed/', 'rss', NULL, 7, 'en', 720, true),
    ('Geoawesomeness', 'https://geoawesomeness.com/feed/', 'rss', NULL, 6, 'en', 720, true),
    ('Agritech Insights', 'https://agritechinsights.com/feed/', 'rss', NULL, 6, 'en', 720, true),
    ('CropX', 'https://www.cropx.com/blog/feed/', 'rss', NULL, 6, 'en', 1440, true),
    ('Agricolus', 'https://www.agricolus.com/feed/', 'rss', NULL, 5, 'it', 1440, true),
    ('CropWatch UNL', 'https://cropwatch.unl.edu/rss.xml', 'rss', NULL, 5, 'en', 1440, true),

    -- 3. Inteligentne Maszyny i Drony
    ('Agri Machinery News', 'https://www.agrimachinerynews.com/feed/', 'rss', NULL, 7, 'en', 720, true),
    ('FarmDroid', 'https://farmdroid.com/feed/', 'rss', NULL, 6, 'en', 1440, true),
    ('HortiDaily', 'https://www.hortidaily.com/rss.xml', 'rss', NULL, 5, 'en', 720, true),

    -- 4. Biotechnologia i Nauka
    ('AgritechFuture', 'https://agritechfuture.com/feed/', 'rss', NULL, 8, 'en', 360, true),
    ('Farming First', 'https://farmingfirst.org/feed/', 'rss', NULL, 6, 'en', 720, true),
    ('Soil Health Institute', 'https://soilhealthinstitute.org/feed/', 'rss', NULL, 5, 'en', 1440, true),
    ('Frontiers in Agronomy', 'https://www.frontiersin.org/journals/agronomy/rss', 'rss', NULL, 5, 'en', 1440, true),
    ('Frontiers in Plant Science - Plant Breeding', 'https://www.frontiersin.org/journals/plant-science/sections/plant-breeding/rss', 'rss', NULL, 5, 'en', 1440, true),
    ('Frontiers in Soil Science', 'https://www.frontiersin.org/journals/soil-science/rss', 'rss', NULL, 5, 'en', 1440, true),

    -- 5. Agroenergetyka
    ('PV Mag AgriPV (EN)', 'https://www.pv-magazine.com/tag/agrivoltaics/feed/', 'rss', NULL, 8, 'en', 360, true),
    ('Bioenergy Intl Biogas', 'https://bioenergyinternational.com/category/biogas/feed/', 'rss', NULL, 8, 'en', 360, true),
    ('PV Mag Agrivoltaisme (FR)', 'https://www.pv-magazine.fr/tag/agrivoltaisme/feed/', 'rss', NULL, 7, 'fr', 360, true),
    ('Magazyn Biomasa Biogaz PL', 'https://magazynbiomasa.pl/kategoria/biogaz/feed/', 'rss', NULL, 7, 'pl', 360, true),
    ('Magazyn Biomasa Biomasa PL', 'https://magazynbiomasa.pl/kategoria/biomasa/feed/', 'rss', NULL, 6, 'pl', 720, true),
    ('BioCycle', 'https://www.biocycle.net/feed/', 'rss', NULL, 6, 'en', 720, true),

    -- 6. Biznes AgTech i Prawo
    ('AgriBusiness Global', 'https://www.agribusinessglobal.com/feed/', 'rss', NULL, 8, 'en', 360, true),
    ('EIT Food', 'https://www.eitfood.eu/rss', 'rss', NULL, 8, 'en', 720, true),
    ('Farmdoc Daily', 'https://farmdocdaily.illinois.edu/feed', 'rss', NULL, 6, 'en', 720, true),
    -- Wyłączone domyślnie: Cloudflare/Kinsta zwraca HTTP 403 dla TLS fingerprintu Bun fetch (curl 200);
    -- zostaje w seedzie jako nieaktywne, żeby łatwo włączyć w Directusie po zmianie zachowania WAF/klienta.
    ('AgFunderNews', 'https://agfundernews.com/feed', 'rss', NULL, 9, 'en', 360, false)
ON CONFLICT (url) DO NOTHING;

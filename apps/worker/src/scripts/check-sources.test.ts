import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  checkSourceEntry,
  checkSourcesFromSql,
  formatSourceCheckReport,
  parseCliArgs,
  parseSourcesSql,
  type SeedSourceEntry,
} from "./check-sources.js";

const SAMPLE_SQL = `
-- Komentarz z fałszywym ('Fake', 'https://fake.example', 'rss', NULL, 5, 'en', 360, true)
INSERT INTO sources
  (name, url, type, link_selector, priority, language, fetch_interval_minutes, is_active)
VALUES
  ('Farmer''s Tech', 'https://farmers-tech.example/feed/', 'rss', NULL, 8, 'en', 360, true),
  ('Agri Scraper', 'https://agri-scraper.example/news', 'scraper', 'article h2 a', 6, 'pl', 720, true),
  ('Inactive Feed', 'https://inactive.example/feed/', 'rss', NULL, 4, 'de', 1440, false)
ON CONFLICT (url) DO NOTHING;
`;

describe("parseSourcesSql", () => {
  it("parsuje format 8-kolumnowy F4, komentarze i ucieczkę apostrofu", () => {
    const rows = parseSourcesSql(SAMPLE_SQL);
    expect(rows).toEqual<SeedSourceEntry[]>([
      {
        name: "Farmer's Tech",
        url: "https://farmers-tech.example/feed/",
        type: "rss",
        linkSelector: null,
        priority: 8,
        language: "en",
        fetchIntervalMinutes: 360,
        isActive: true,
      },
      {
        name: "Agri Scraper",
        url: "https://agri-scraper.example/news",
        type: "scraper",
        linkSelector: "article h2 a",
        priority: 6,
        language: "pl",
        fetchIntervalMinutes: 720,
        isActive: true,
      },
      {
        name: "Inactive Feed",
        url: "https://inactive.example/feed/",
        type: "rss",
        linkSelector: null,
        priority: 4,
        language: "de",
        fetchIntervalMinutes: 1440,
        isActive: false,
      },
    ]);
  });

  it("obsługuje starszy format 5-kolumnowy z domyślnymi wartościami F4", () => {
    const legacy = `
      INSERT INTO sources (name, url, type, link_selector, is_active) VALUES
        ('Future Farming', 'https://www.futurefarming.com/feed/', 'rss', NULL, true)
      ON CONFLICT (url) DO NOTHING;
    `;
    const rows = parseSourcesSql(legacy);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: "Future Farming",
      priority: 5,
      language: "en",
      fetchIntervalMinutes: 360,
      isActive: true,
    });
  });

  it("odrzuca nieprawidłowy type, priority poza 1..10 lub interval < 15", () => {
    expect(() =>
      parseSourcesSql(
        `INSERT INTO sources VALUES ('Bad', 'https://x.example', 'atom', NULL, 5, 'en', 360, true);`
      )
    ).toThrow(/type/i);

    expect(() =>
      parseSourcesSql(
        `INSERT INTO sources VALUES ('Bad', 'https://x.example', 'rss', NULL, 11, 'en', 360, true);`
      )
    ).toThrow(/priority/i);

    expect(() =>
      parseSourcesSql(
        `INSERT INTO sources VALUES ('Bad', 'https://x.example', 'rss', NULL, 5, 'en', 10, true);`
      )
    ).toThrow(/fetch_interval_minutes/i);
  });

  it("rzuca jawny błąd dla pustego pliku, braku VALUES, niezamkniętego stringa lub nawiasu", () => {
    expect(() => parseSourcesSql("")).toThrow(/brak sekcji VALUES/i);
    expect(() => parseSourcesSql("-- tylko komentarz\nSELECT 1;")).toThrow(/brak sekcji VALUES/i);
    expect(() => parseSourcesSql("INSERT INTO sources VALUES ;")).toThrow(/brak wierszy/i);
    expect(() =>
      parseSourcesSql(`INSERT INTO sources VALUES ('Nie zamknięty, 'https://x.example', 'rss', NULL, 5, 'en', 360, true);`)
    ).toThrow(/niezamknięty literał string/i);
    expect(() =>
      parseSourcesSql(`INSERT INTO sources VALUES ('Brak nawiasu', 'https://x.example', 'rss', NULL, 5, 'en', 360, true`)
    ).toThrow(/niezamknięty nawias/i);
  });

  it("parsuje rzeczywisty deploy/sql/seed-sources.sql (31 źródeł, 30 aktywnych, 0 duplikatów)", () => {
    const sql = readFileSync(new URL("../../../../deploy/sql/seed-sources.sql", import.meta.url), "utf8");
    const rows = parseSourcesSql(sql);
    expect(rows).toHaveLength(31);
    expect(rows.filter((r) => r.isActive)).toHaveLength(30);
    expect(rows.filter((r) => !r.isActive).map((r) => r.name)).toEqual(["AgFunderNews"]);
    const uniqueUrls = new Set(rows.map((r) => r.url.toLowerCase()));
    expect(uniqueUrls.size).toBe(rows.length);
  });
});

describe("checkSourceEntry", () => {
  const entry: SeedSourceEntry = {
    name: "Future Farming",
    url: "https://www.futurefarming.com/feed/",
    type: "rss",
    linkSelector: null,
    priority: 9,
    language: "en",
    fetchIntervalMinutes: 360,
    isActive: true,
  };

  it("zwraca pass gdy feed < 8s i oba przykładowe artykuły przechodzą direct fetch", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      error: null,
      via: null,
      candidates: [
        { sourceId: "s1", originalTitle: "AI Tractor 1", sourceUrl: "https://ex.test/1", pubDate: "2026-12-10T10:00:00Z" },
        { sourceId: "s1", originalTitle: "AI Tractor 2", sourceUrl: "https://ex.test/2", pubDate: "2026-12-09T10:00:00Z" },
      ],
    }));
    const scrape = vi.fn(async (url: string) => ({
      status: "ok" as const,
      article: {
        sourceUrl: url,
        title: "T",
        text: "x".repeat(2000),
        contentHtml: "<p>x</p>",
        ogImage: null,
        charCount: 2000,
        fetchedVia: "direct",
      },
    }));

    let tick = 1000;
    const result = await checkSourceEntry(entry, {
      sampleArticles: 2,
      maxFeedMs: 8000,
      deps: { ingest, scrape, now: () => (tick += 250) },
    });

    expect(result.status).toBe("pass");
    expect(result.feedMs).toBe(250);
    expect(result.latestDate).toBe("2026-12-10");
    expect(result.articles).toHaveLength(2);
    expect(ingest).toHaveBeenCalledWith(expect.objectContaining({ url: entry.url }), { maxLinks: 5, providers: [] });
    expect(scrape).toHaveBeenCalledWith("https://ex.test/1", { providers: [] });
  });

  it("zwraca warn gdy feed przekracza próg maxFeedMs mimo poprawnych artykułów", async () => {
    let tick = 0;
    const result = await checkSourceEntry(entry, {
      sampleArticles: 1,
      maxFeedMs: 1000,
      deps: {
        now: () => (tick += 1500),
        ingest: async () => ({
          sourceId: "s1",
          type: "rss",
          error: null,
          via: null,
          candidates: [{ sourceId: "s1", originalTitle: "Slow Feed", sourceUrl: "https://ex.test/1" }],
        }),
        scrape: async (url) => ({
          status: "ok",
          article: { sourceUrl: url, title: "T", text: "x".repeat(900), contentHtml: "<p>x</p>", ogImage: null, charCount: 900, fetchedVia: "direct" },
        }),
      },
    });

    expect(result.status).toBe("warn");
    expect(result.reason).toContain("1500ms");
  });

  it("zwraca fail gdy artykuł jest za krótki (rejected) lub zablokowany (error)", async () => {
    const rejectedResult = await checkSourceEntry(entry, {
      sampleArticles: 2,
      deps: {
        ingest: async () => ({
          sourceId: "s1",
          type: "rss",
          error: null,
          via: null,
          candidates: [
            { sourceId: "s1", originalTitle: "Paywall", sourceUrl: "https://ex.test/paywall" },
            { sourceId: "s1", originalTitle: "OK", sourceUrl: "https://ex.test/ok" },
          ],
        }),
        scrape: async (url) =>
          url.includes("paywall")
            ? { status: "rejected", sourceUrl: url, title: "P", reason: "Tekst zbyt krótki (<800 znaków)", charCount: 250, text: "short", fetchedVia: "direct" }
            : { status: "ok", article: { sourceUrl: url, title: "OK", text: "x".repeat(1200), contentHtml: "<p>x</p>", ogImage: null, charCount: 1200, fetchedVia: "direct" } },
      },
    });

    expect(rejectedResult.status).toBe("fail");
    expect(rejectedResult.reason).toContain("rejected(250)");

    const errorResult = await checkSourceEntry(entry, {
      sampleArticles: 1,
      deps: {
        ingest: async () => ({
          sourceId: "s1",
          type: "rss",
          error: null,
          via: null,
          candidates: [{ sourceId: "s1", originalTitle: "Blocked", sourceUrl: "https://ex.test/cf" }],
        }),
        scrape: async () => ({ status: "error", sourceUrl: "https://ex.test/cf", error: "HTTP 403", fetchedVia: "direct" }),
      },
    });

    expect(errorResult.status).toBe("fail");
    expect(errorResult.reason).toContain("error(0): HTTP 403");
  });

  it("przekazuje maxLinks >= sampleArticles (w granicach MAX_LINKS_PER_SOURCE)", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      error: null,
      via: null,
      candidates: Array.from({ length: 8 }, (_, idx) => ({
        sourceId: "s1",
        originalTitle: `Post ${idx}`,
        sourceUrl: `https://ex.test/${idx}`,
      })),
    }));
    const scrape = vi.fn(async (url: string) => ({
      status: "ok" as const,
      article: { sourceUrl: url, title: "T", text: "x".repeat(900), contentHtml: "<p>x</p>", ogImage: null, charCount: 900, fetchedVia: "direct" },
    }));

    const result = await checkSourceEntry(entry, { sampleArticles: 8, deps: { ingest, scrape } });
    expect(result.status).toBe("pass");
    expect(ingest).toHaveBeenCalledWith(expect.anything(), { maxLinks: 8, providers: [] });
    expect(scrape).toHaveBeenCalledTimes(8);
  });
});

describe("parseCliArgs", () => {
  it("parsuje domyślne i jawne flagi CLI", () => {
    expect(parseCliArgs([])).toEqual({ sqlPath: "deploy/sql/seed-sources.sql", options: {} });
    expect(
      parseCliArgs(["custom.sql", "--titles", "--include-inactive", "--articles", "3", "--max-ms", "5000", "--concurrency", "4"])
    ).toEqual({
      sqlPath: "custom.sql",
      options: { showTitles: true, includeInactive: true, sampleArticles: 3, maxFeedMs: 5000, concurrency: 4 },
    });
  });

  it("rzuca czytelny błąd dla nieznanej flagi, brakującej wartości lub liczby spoza zakresu", () => {
    expect(() => parseCliArgs(["--title"])).toThrow(/Nieznana flaga/i);
    expect(() => parseCliArgs(["--articles"])).toThrow(/wymaga wartości/i);
    expect(() => parseCliArgs(["--articles", "--titles"])).toThrow(/wymaga wartości/i);
    expect(() => parseCliArgs(["--articles", "abc"])).toThrow(/oczekiwano liczby/i);
    expect(() => parseCliArgs(["--articles", "20"])).toThrow(/poza dozwolonym zakresem/i);
    expect(() => parseCliArgs(["--max-ms", "0"])).toThrow(/poza dozwolonym zakresem/i);
    expect(() => parseCliArgs(["--concurrency", "0"])).toThrow(/poza dozwolonym zakresem/i);
    expect(() => parseCliArgs(["a.sql", "b.sql"])).toThrow(/dodatkowy argument/i);
  });
});

describe("checkSourcesFromSql & formatSourceCheckReport", () => {
  it("pomija nieaktywne źródła domyślnie i wykrywa duplikaty URL", async () => {
    const sqlWithDup = `
      INSERT INTO sources (name, url, type, link_selector, priority, language, fetch_interval_minutes, is_active) VALUES
        ('A', 'https://a.example/feed/', 'rss', NULL, 8, 'en', 360, true),
        ('A dup', 'https://a.example/feed/', 'rss', NULL, 6, 'en', 360, true),
        ('Off', 'https://off.example/feed/', 'rss', NULL, 4, 'pl', 720, false)
      ON CONFLICT (url) DO NOTHING;
    `;

    const report = await checkSourcesFromSql(sqlWithDup, {
      sampleArticles: 1,
      deps: {
        ingest: async (source) => ({
          sourceId: source.id,
          type: "rss",
          error: null,
          via: null,
          candidates: [{ sourceId: source.id, originalTitle: "AgTech News", sourceUrl: `${source.url}post-1`, pubDate: "2026-12-10T08:00:00Z" }],
        }),
        scrape: async (url) => ({
          status: "ok",
          article: { sourceUrl: url, title: "AgTech News", text: "x".repeat(1500), contentHtml: "<p>x</p>", ogImage: null, charCount: 1500, fetchedVia: "direct" },
        }),
      },
    });

    expect(report.total).toBe(3);
    expect(report.checked).toBe(2);
    expect(report.skippedInactive).toBe(1);
    expect(report.passed).toBe(2);
    expect(report.duplicateUrls).toEqual(["https://a.example/feed/"]);

    const text = formatSourceCheckReport(report, true);
    expect(text).toContain("DUPLICATE URLS");
    expect(text).toContain("AgTech News");
  });
});

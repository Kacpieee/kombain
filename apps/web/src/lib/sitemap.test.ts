import { describe, expect, it } from "vitest";
import type { Category, SitemapArticle } from "./directus.js";
import {
  CANONICAL_SITE_URL,
  buildSitemapXml,
  collectSitemapEntries,
  escapeXml,
  toLastmod,
} from "./sitemap.js";

const SITE = new URL(CANONICAL_SITE_URL);

const CATEGORIES: Category[] = [
  { id: "c1", name: "AI i automatyzacja", slug: "ai-i-automatyzacja", description: null },
  { id: "c2", name: "Pusty dział", slug: "pusty-dzial", description: null },
];

const ARTICLES: SitemapArticle[] = [
  {
    slug: "drony-w-rolnictwie",
    category_id: "c1",
    published_at: "2026-10-20T10:00:00Z",
    created_at: "2026-10-19T10:00:00Z",
  },
  {
    slug: "rtk-w-polach",
    category_id: "c1",
    published_at: null,
    created_at: "2026-10-21T08:00:00Z",
  },
];

describe("escapeXml", () => {
  it("escapuje wszystkie znaki specjalne XML w poprawnej kolejności", () => {
    expect(escapeXml(`a&B <c> "d" 'e'`)).toBe("a&amp;B &lt;c&gt; &quot;d&quot; &apos;e&apos;");
  });

  it("nie podwaja encji i zostawia zwykły tekst bez zmian", () => {
    expect(escapeXml("drony-w-rolnictwie")).toBe("drony-w-rolnictwie");
    expect(escapeXml("&amp;")).toBe("&amp;amp;");
  });
});

describe("toLastmod", () => {
  it("zamienia ISO Directusa na datę W3C YYYY-MM-DD", () => {
    expect(toLastmod("2026-10-20T10:00:00Z")).toBe("2026-10-20");
  });

  it("pusta lub błędna wartość → null (brak lastmod)", () => {
    expect(toLastmod(null)).toBeNull();
    expect(toLastmod("")).toBeNull();
    expect(toLastmod("nie-data")).toBeNull();
  });
});

describe("collectSitemapEntries", () => {
  it("zawiera stronę główną, wszystkie artykuły i wyłącznie niepuste kategorie", () => {
    const entries = collectSitemapEntries(CATEGORIES, ARTICLES, SITE);
    const locs = entries.map((entry) => entry.loc);

    expect(locs).toContain("https://kombain.pl/");
    expect(locs).toContain("https://kombain.pl/artykul/drony-w-rolnictwie");
    expect(locs).toContain("https://kombain.pl/artykul/rtk-w-polach");
    expect(locs).toContain("https://kombain.pl/kategoria/ai-i-automatyzacja");
    expect(locs).not.toContain("https://kombain.pl/kategoria/pusty-dzial");
    expect(locs.every((loc) => loc.startsWith("https://kombain.pl"))).toBe(true);
  });

  it("pusta lista artykułów → sama strona główna, bez kategorii", () => {
    const entries = collectSitemapEntries(CATEGORIES, [], SITE);
    expect(entries.map((entry) => entry.loc)).toEqual(["https://kombain.pl/"]);
    expect(entries[0]?.lastmod).toBeNull();
  });

  it("lastmod: published_at z fallbackiem na created_at; strona główna i kategoria biorą maksimum", () => {
    const entries = collectSitemapEntries(CATEGORIES, ARTICLES, SITE);
    const byLoc = new Map(entries.map((entry) => [entry.loc, entry.lastmod]));

    expect(byLoc.get("https://kombain.pl/artykul/drony-w-rolnictwie")).toBe("2026-10-20");
    expect(byLoc.get("https://kombain.pl/artykul/rtk-w-polach")).toBe("2026-10-21");
    expect(byLoc.get("https://kombain.pl/kategoria/ai-i-automatyzacja")).toBe("2026-10-21");
    expect(byLoc.get("https://kombain.pl/")).toBe("2026-10-21");
  });

  it("pomija artykuły bez slug; artykuł bez kategorii nadal trafia do sitemapy", () => {
    const entries = collectSitemapEntries(
      CATEGORIES,
      [
        { slug: "  ", category_id: null, published_at: null, created_at: "2026-10-20T10:00:00Z" },
        { slug: "bez-kategorii", category_id: null, published_at: null, created_at: "2026-10-20T10:00:00Z" },
      ],
      SITE
    );
    const locs = entries.map((entry) => entry.loc);

    expect(locs).toContain("https://kombain.pl/artykul/bez-kategorii");
    expect(locs.some((loc) => loc.includes("/kategoria/"))).toBe(false);
    expect(locs).toHaveLength(2);
  });

  it("artykuł z poprawnym slugiem w kategorii czyni ją niepustą (spójnie ze stroną kategorii)", () => {
    const entries = collectSitemapEntries(
      CATEGORIES,
      [{ slug: "drony-w-rolnictwie", category_id: "c2", published_at: null, created_at: "2026-10-20T10:00:00Z" }],
      SITE
    );
    const locs = entries.map((entry) => entry.loc);

    expect(locs).toContain("https://kombain.pl/kategoria/pusty-dzial");
    expect(locs).not.toContain("https://kombain.pl/kategoria/ai-i-automatyzacja");
  });

  it("kategoria spoza listy kategorii nie generuje wpisu (artykuły nadal są)", () => {
    const entries = collectSitemapEntries(
      [],
      [{ slug: "drony-w-rolnictwie", category_id: "c9", published_at: null, created_at: "2026-10-20T10:00:00Z" }],
      SITE
    );
    const locs = entries.map((entry) => entry.loc);

    expect(locs).toContain("https://kombain.pl/artykul/drony-w-rolnictwie");
    expect(locs.some((loc) => loc.includes("/kategoria/"))).toBe(false);
  });

  it("slug ze znakiem specjalnym jest encode'owany w URL", () => {
    const entries = collectSitemapEntries(
      CATEGORIES,
      [{ slug: "a&b c", category_id: "c1", published_at: null, created_at: "2026-10-20T10:00:00Z" }],
      SITE
    );
    expect(entries.map((entry) => entry.loc)).toContain("https://kombain.pl/artykul/a%26b%20c");
  });
});

describe("buildSitemapXml", () => {
  it("generuje poprawny szkielet XML sitemapy 0.9", () => {
    const xml = buildSitemapXml([{ loc: "https://kombain.pl/", lastmod: null }]);

    expect(xml.startsWith(`<?xml version="1.0" encoding="UTF-8"?>`)).toBe(true);
    expect(xml).toContain(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`);
    expect(xml).toContain("<loc>https://kombain.pl/</loc>");
    expect(xml.trimEnd().endsWith("</urlset>")).toBe(true);
  });

  it("escapuje znaki specjalne w loc i renderuje lastmod tylko gdy istnieje", () => {
    const xml = buildSitemapXml([
      { loc: "https://kombain.pl/artykul/a&b", lastmod: "2026-10-20" },
      { loc: "https://kombain.pl/kategoria/x", lastmod: null },
    ]);

    expect(xml).toContain("<loc>https://kombain.pl/artykul/a&amp;b</loc>");
    expect(xml).not.toContain("a&b<");
    expect(xml).toContain("<lastmod>2026-10-20</lastmod>");
    expect(xml.match(/<lastmod>/g)).toHaveLength(1);
  });

  it("pusta lista wpisów → nadal poprawny, pusty urlset", () => {
    const xml = buildSitemapXml([]);
    expect(xml).toContain("<urlset");
    expect(xml).not.toContain("<url>");
  });
});

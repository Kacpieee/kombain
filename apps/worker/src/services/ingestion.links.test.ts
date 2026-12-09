import { describe, expect, it, vi } from "vitest";
import {
  MAX_LINKS_PER_SOURCE,
  UnknownSourceTypeError,
  buildScrapingAntUrl,
  extractLinks,
  ingestSource,
  normalizeUrl,
  routeSource,
  type SourceForIngestion,
} from "./ingestion.js";

const SOURCE: SourceForIngestion = {
  id: "src-1",
  name: "AgFunderNews",
  url: "https://agfundernews.com/feed",
  type: "rss",
  link_selector: null,
};

const SCRAPER_SOURCE: SourceForIngestion = {
  id: "src-2",
  name: "Future Farming",
  url: "https://www.futurefarming.com/news/",
  type: "scraper",
  link_selector: null,
};

function rssXml(items: Array<{ title: string; link: string }>): string {
  const entries = items
    .map((i) => `<item><title>${i.title}</title><link>${i.link}</link></item>`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Feed</title>${entries}</channel></rss>`;
}

describe("routeSource", () => {
  it("kieruje rss i scraper zgodnie z typem źródła", () => {
    expect(routeSource({ type: "rss" })).toBe("rss");
    expect(routeSource({ type: "scraper" })).toBe("scraper");
  });

  it("rzuca UnknownSourceTypeError dla nieznanego typu", () => {
    expect(() => routeSource({ type: "sitemap" })).toThrow(UnknownSourceTypeError);
  });
});

describe("normalizeUrl", () => {
  it("zamienia link względny na bezwzględny", () => {
    expect(normalizeUrl("/news/123", "https://example.com/feed")).toBe("https://example.com/news/123");
  });

  it("usuwa utm_*, fbclid i gclid (niezależnie od wielkości liter)", () => {
    expect(normalizeUrl("/a?x=1&utm_source=rss&utm_medium=feed&fbclid=abc&gclid=xyz", "https://example.com")).toBe(
      "https://example.com/a?x=1"
    );
    expect(normalizeUrl("/b?FBclid=abc", "https://example.com")).toBe("https://example.com/b");
  });

  it("rozkodowuje &amp; i zachowuje pozostałe parametry", () => {
    expect(normalizeUrl("/a?id=7&amp;utm_campaign=news&lang=pl", "https://example.com")).toBe(
      "https://example.com/a?id=7&lang=pl"
    );
  });

  it("usuwa fragment (#)", () => {
    expect(normalizeUrl("https://example.com/a#section", "https://example.com")).toBe("https://example.com/a");
  });

  it("normalizuje wielkość hosta", () => {
    expect(normalizeUrl("HTTPS://Example.COM/Path", "https://example.com")).toBe("https://example.com/Path");
  });

  it("odrzuca javascript:, mailto: i śmieci", () => {
    expect(normalizeUrl("javascript:void(0)", "https://example.com")).toBeNull();
    expect(normalizeUrl("mailto:redakcja@example.com", "https://example.com")).toBeNull();
    expect(normalizeUrl("", "https://example.com")).toBeNull();
  });
});

describe("extractLinks", () => {
  const html = `
    <html><body>
      <nav><a href="/">Start</a></nav>
      <article>
        <a class="post-link" href="/news/1?utm_source=home">Pierwszy artykuł o dronach</a>
        <a class="post-link" href="/news/2">Drugi artykuł o RTK</a>
        <a class="post-link" href="https://www.futurefarming.com/news/1?utm_source=home">Duplikat pierwszego</a>
        <a class="post-link" href="#top">Do góry</a>
        <a class="post-link" href="javascript:void(0)">JS</a>
        <a class="post-link" href="/news/3"></a>
      </article>
    </body></html>`;

  it("bierze linki po selektorze, rozwiązuje względne i deduplikuje", () => {
    const links = extractLinks(html, { ...SCRAPER_SOURCE, link_selector: "article a.post-link" });

    expect(links.map((l) => l.sourceUrl)).toEqual([
      "https://www.futurefarming.com/news/1",
      "https://www.futurefarming.com/news/2",
    ]);
    expect(links[0]).toMatchObject({ sourceId: "src-2", originalTitle: "Pierwszy artykuł o dronach" });
  });

  it("bez selektora używa a[href]", () => {
    const links = extractLinks(html, SCRAPER_SOURCE);
    expect(links.map((l) => l.sourceUrl)).toContain("https://www.futurefarming.com/");
  });

  it("obcina do 15 pozycji na źródło", () => {
    const many = Array.from({ length: 20 }, (_, i) => `<a href="/n/${i}">Artykuł numer ${i}</a>`).join("");
    const links = extractLinks(`<div>${many}</div>`, SCRAPER_SOURCE);
    expect(links).toHaveLength(MAX_LINKS_PER_SOURCE);
    expect(links[0]?.sourceUrl).toBe("https://www.futurefarming.com/n/0");
  });
});

describe("ingestSource — RSS", () => {
  it("parsuje feed, normalizuje linki i deduplikuje", async () => {
    const xml = rssXml([
      { title: "Drony w sadownictwie", link: "https://example.com/a?utm_source=rss" },
      { title: "Ten sam artykuł", link: "https://example.com/a" },
      { title: "Agri-PV", link: "/b" },
    ]);

    const result = await ingestSource(SOURCE, { fetchText: async () => xml });

    expect(result.error).toBeNull();
    expect(result.type).toBe("rss");
    expect(result.candidates).toEqual([
      {
        sourceId: "src-1",
        originalTitle: "Drony w sadownictwie",
        sourceUrl: "https://example.com/a",
        snippet: null,
        pubDate: null,
      },
      { sourceId: "src-1", originalTitle: "Agri-PV", sourceUrl: "https://agfundernews.com/b", snippet: null, pubDate: null },
    ]);
    expect(result.via).toBeNull();
  });

  it("maxLinks z deps ogranicza liczbę pozycji", async () => {
    const xml = rssXml(Array.from({ length: 10 }, (_, i) => ({ title: `Temat ${i}`, link: `https://example.com/${i}` })));

    const result = await ingestSource(SOURCE, { fetchText: async () => xml, maxLinks: 3 });
    expect(result.candidates).toHaveLength(3);
  });

  it("limit 15 obowiązuje też dla RSS", async () => {
    const xml = rssXml(Array.from({ length: 20 }, (_, i) => ({ title: `Temat ${i}`, link: `https://example.com/${i}` })));

    const result = await ingestSource(SOURCE, { fetchText: async () => xml });
    expect(result.candidates).toHaveLength(MAX_LINKS_PER_SOURCE);
  });

  it("błąd sieci nie wywala runu — zwraca error i zero kandydatów", async () => {
    const result = await ingestSource(SOURCE, {
      fetchText: async () => {
        throw new Error("ECONNRESET");
      },
    });

    expect(result.error).toContain("ECONNRESET");
    expect(result.candidates).toEqual([]);
  });

  it("zepsuty XML to error, nie wyjątek", async () => {
    const result = await ingestSource(SOURCE, { fetchText: async () => "<rss><channel><item>" });
    expect(result.error).toBeTruthy();
    expect(result.candidates).toEqual([]);
  });
});

describe("ingestSource — RSS: snippet i pubDate", () => {
  it("bierze contentSnippet, czyści HTML z content i tnie do 1000 znaków", async () => {
    const long = `<p>${"AgTech ".repeat(400)}</p>`;
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel>
      <item><title>A</title><link>https://example.com/a</link><description>Zajawka &lt;b&gt;HTML&lt;/b&gt; tekst</description></item>
      <item><title>B</title><link>https://example.com/b</link><description>${long.replace(/</g, "&lt;").replace(/>/g, "&gt;")}</description></item>
      <item><title>C</title><link>https://example.com/c</link><description>  </description></item>
    </channel></rss>`;

    const result = await ingestSource(SOURCE, { fetchText: async () => xml });

    expect(result.candidates[0]?.snippet).toBe("Zajawka HTML tekst");
    expect(result.candidates[1]?.snippet).not.toContain("<p>");
    expect(result.candidates[1]?.snippet?.length).toBe(1000);
    expect(result.candidates[2]?.snippet).toBeNull();
  });

  it("pusty contentSnippet/content nie blokuje fallbacku do content:encoded i summary", async () => {
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel>
      <item><title>A</title><link>https://example.com/a</link><description></description><content:encoded><![CDATA[<p>Pełna treść z encodera</p>]]></content:encoded></item>
      <item><title>B</title><link>https://example.com/b</link><description>   </description><summary>Zajawka z summary</summary></item>
    </channel></rss>`;

    const result = await ingestSource(SOURCE, { fetchText: async () => xml });

    expect(result.candidates[0]?.snippet).toBe("Pełna treść z encodera");
    expect(result.candidates[1]?.snippet).toBe("Zajawka z summary");
  });

  it("parsuje pubDate: ISO, błędna data i przyszłość > +24h → null", async () => {
    const now = new Date("2026-05-01T12:00:00.000Z");
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel>
      <item><title>A</title><link>https://example.com/a</link><pubDate>Fri, 24 Apr 2026 08:00:00 GMT</pubDate></item>
      <item><title>B</title><link>https://example.com/b</link><pubDate>nie-data</pubDate></item>
      <item><title>C</title><link>https://example.com/c</link><pubDate>Sun, 31 Dec 2027 00:00:00 GMT</pubDate></item>
    </channel></rss>`;

    const result = await ingestSource(SOURCE, { fetchText: async () => xml, now: () => now });

    expect(result.candidates[0]?.pubDate).toBe("2026-04-24T08:00:00.000Z");
    expect(result.candidates[1]?.pubDate).toBeNull();
    expect(result.candidates[2]?.pubDate).toBeNull();
  });

  it("pubDate w granicy +24h jest akceptowany, powyżej odrzucany", async () => {
    const now = new Date("2026-05-01T12:00:00.000Z");
    const xml = rssXml([{ title: "A", link: "https://example.com/a" }]).replace(
      "</item>",
      `<pubDate>${new Date(now.getTime() + 23 * 60 * 60_000).toUTCString()}</pubDate></item>`
    );
    const late = rssXml([{ title: "B", link: "https://example.com/b" }]).replace(
      "</item>",
      `<pubDate>${new Date(now.getTime() + 25 * 60 * 60_000).toUTCString()}</pubDate></item>`
    );

    expect((await ingestSource(SOURCE, { fetchText: async () => xml, now: () => now })).candidates[0]?.pubDate).toBeTruthy();
    expect((await ingestSource(SOURCE, { fetchText: async () => late, now: () => now })).candidates[0]?.pubDate).toBeNull();
  });
});

describe("ingestSource — scraper: direct-fetch-first", () => {
  const html = `<article><a class="post-link" href="/a">Artykuł A</a><a class="post-link" href="/b">Artykuł B</a></article>`;

  it("direct 200 wystarcza — zero ScrapingAnt i zero klucza", async () => {
    const fetchText = vi.fn(async (url: string) => {
      expect(url).toBe(SCRAPER_SOURCE.url);
      return html;
    });

    const result = await ingestSource({ ...SCRAPER_SOURCE, link_selector: "article a.post-link" }, {
      scrapingAntKey: "",
      fetchText,
    });

    expect(result.error).toBeNull();
    expect(result.via).toBe("direct");
    expect(fetchText).toHaveBeenCalledTimes(1);
    expect(result.candidates.map((c) => c.sourceUrl)).toEqual([
      "https://www.futurefarming.com/a",
      "https://www.futurefarming.com/b",
    ]);
  });

  it("blokada direct → fallback ScrapingAnt (klucz w URL, nie w logach)", async () => {
    const requests: string[] = [];
    const result = await ingestSource(SCRAPER_SOURCE, {
      scrapingAntKey: "test-key",
      fetchDirect: async () => ({ status: 403, html: "" }),
      fetchText: async (url) => {
        requests.push(url);
        return html;
      },
    });

    expect(result.error).toBeNull();
    expect(result.via).toBe("scrapingant");
    expect(requests[0]).toContain("api.scrapingant.com");
    expect(requests[0]).toContain("x-api-key=test-key");
    expect(requests[0]).toContain(encodeURIComponent(SCRAPER_SOURCE.url));
  });

  it("SPA: direct 200 bez linków → druga próba przez fallback", async () => {
    const fetchDirect = vi.fn(async () => ({ status: 200, html: "<html><body><div id=root></div></body></html>" }));
    const providers = [
      {
        name: "scrapingant",
        isAvailable: () => true,
        fetch: async () => ({ status: 200, html }),
      },
    ];

    const result = await ingestSource(SCRAPER_SOURCE, { fetchDirect, providers });

    expect(fetchDirect).toHaveBeenCalledTimes(1);
    expect(result.via).toBe("scrapingant");
    expect(result.candidates).toHaveLength(2);
  });

  it("blokada bez klucza → error z SCRAPINGANT_API_KEY", async () => {
    const result = await ingestSource(SCRAPER_SOURCE, {
      scrapingAntKey: "",
      fetchDirect: async () => ({ status: 429, html: "" }),
    });

    expect(result.error).toContain("SCRAPINGANT_API_KEY");
    expect(result.candidates).toEqual([]);
    expect(result.via).toBe("direct");
  });

  it("błąd fallbacku nie wycieka klucza do error (log JSONL)", async () => {
    const key = "secret-key-123";
    const result = await ingestSource(SCRAPER_SOURCE, {
      scrapingAntKey: key,
      fetchDirect: async () => ({ status: 403, html: "" }),
      fetchText: async () => {
        throw new Error(`HTTP 401 dla https://api.scrapingant.com/v2/general?x-api-key=${key}`);
      },
    });

    expect(result.error).toContain("HTTP 401");
    expect(result.error).not.toContain(key);
    expect(result.error).toContain("[redacted]");
  });

  it("nieznany typ źródła to error w wyniku, nie wyjątek", async () => {
    const result = await ingestSource({ ...SOURCE, type: "sitemap" }, { fetchText: async () => "" });

    expect(result.error).toContain("Nieznany typ źródła");
    expect(result.candidates).toEqual([]);
  });

  it("pubDate z time[datetime] w <article>/<li>, z pominięciem przyszłości > +24h", async () => {
    const now = new Date("2026-05-01T12:00:00.000Z");
    const listHtml = `<ul>
      <li><a href="/a">Artykuł A</a><time datetime="2026-04-30T10:00:00Z"></time></li>
      <li><a href="/b">Artykuł B</a><time datetime="2027-01-01T00:00:00Z"></time></li>
      <li><a href="/c">Artykuł C</a></li>
    </ul>`;

    const result = await ingestSource(SCRAPER_SOURCE, {
      fetchDirect: async () => ({ status: 200, html: listHtml }),
      now: () => now,
    });

    expect(result.candidates[0]?.pubDate).toBe("2026-04-30T10:00:00.000Z");
    expect(result.candidates[1]?.pubDate).toBeNull();
    expect(result.candidates[2]?.pubDate).toBeNull();
    expect(result.candidates.every((c) => c.snippet === null)).toBe(true);
  });
});

describe("buildScrapingAntUrl", () => {
  it("koduje docelowy URL i dokłada klucz", () => {
    const url = buildScrapingAntUrl("https://example.com/a?b=1&c=2", "key-123");
    expect(url.startsWith("https://api.scrapingant.com/v2/general?")).toBe(true);
    expect(url).toContain(`url=${encodeURIComponent("https://example.com/a?b=1&c=2")}`);
    expect(url).toContain("x-api-key=key-123");
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ARTICLES_PER_PAGE,
  DEFAULT_MEDIA_BASE_URL,
  DirectusError,
  MAX_EXTERNAL_REFS,
  NO_STORE_CACHE_CONTROL,
  SSR_CACHE_CONTROL,
  applyCacheHeaders,
  articleMetaDescription,
  categoryById,
  categoryBySlug,
  categoryDefaultImage,
  estimateReadingTime,
  excerpt,
  fetchArticleBySlug,
  fetchAllPublishedArticlesForSitemap,
  fetchCategories,
  fetchPublishedArticles,
  fetchPublishedArticlesPage,
  fetchRelatedArticles,
  formatDate,
  formatReadingTime,
  normalizeExternalRefs,
  normalizeTechSummary,
  normalizeTldr,
  pluralizeMaterials,
  publishedDate,
  resolveArticleImage,
  resolveCategoryTileImage,
  resolveConfig,
  safeSourceUrl,
  sourceHost,
  SITEMAP_FETCH_PAGE_SIZE,
} from "./directus.js";

const CONFIG = { baseUrl: "https://cms.example", token: "read-token" };
const ARTICLE = {
  id: "a1",
  title: "Drony w rolnictwie",
  slug: "drony-w-rolnictwie",
  source_url: "https://example.com/a",
  image_url: "https://media.example/a.webp",
  text_content: "<p>Treść</p>",
  tldr: ["Punkt"],
  tech_summary: { podmiot: "Firma", technologia: "RTK", cel_wdrozenia: "Mapowanie" },
  published_at: "2026-10-20T10:00:00Z",
  created_at: "2026-10-19T10:00:00Z",
  category_id: "c1",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function mockFetch(body: unknown, status = 200) {
  const fn = vi.fn(async () => jsonResponse(body, status));
  vi.stubGlobal("fetch", fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resolveConfig", () => {
  it("normalizuje trailing slash", () => {
    expect(resolveConfig("https://cms.example///", " token ")).toEqual({
      baseUrl: "https://cms.example",
      token: "token",
    });
  });

  it("brak URL/tokenu → błąd konfiguracji", () => {
    expect(() => resolveConfig("", "token")).toThrow(/DIRECTUS_URL/);
    expect(() => resolveConfig("https://cms.example", " ")).toThrow(/DIRECTUS_PUBLIC_READ_TOKEN/);
  });
});

describe("fetchCategories", () => {
  it("pobiera kategorie z auth i limitem", async () => {
    const fetchMock = mockFetch({ data: [{ id: "c1", name: "Agro", slug: "agro", description: null }] });

    const categories = await fetchCategories(CONFIG);

    expect(categories).toHaveLength(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.toString()).toContain("https://cms.example/items/categories");
    expect(url.searchParams.get("limit")).toBe("100");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer read-token");
  });
});

describe("fetchPublishedArticles", () => {
  it("filtruje published, sortuje po dacie i mapuje limit", async () => {
    const fetchMock = mockFetch({ data: [ARTICLE] });

    const articles = await fetchPublishedArticles(CONFIG, { limit: 6 });

    expect(articles[0]?.slug).toBe("drony-w-rolnictwie");
    const [url] = fetchMock.mock.calls[0] as unknown as [URL];
    expect(url.searchParams.get("filter[status][_eq]")).toBe("published");
    expect(url.searchParams.get("sort")).toBe("-published_at");
    expect(url.searchParams.get("limit")).toBe("6");
    expect(url.searchParams.get("filter[category_id][_eq]")).toBeNull();
  });

  it("dodaje filtr kategorii", async () => {
    const fetchMock = mockFetch({ data: [] });

    await fetchPublishedArticles(CONFIG, { categoryId: "c1" });

    const [url] = fetchMock.mock.calls[0] as unknown as [URL];
    expect(url.searchParams.get("filter[category_id][_eq]")).toBe("c1");
  });

  it("błąd Directusa → DirectusError ze statusem", async () => {
    mockFetch({ errors: [{ message: "forbidden" }] }, 403);

    await expect(fetchPublishedArticles(CONFIG)).rejects.toMatchObject({
      name: "DirectusError",
      status: 403,
    });
    await expect(fetchPublishedArticles(CONFIG)).rejects.toBeInstanceOf(DirectusError);
  });
});

describe("fetchArticleBySlug", () => {
  it("zwraca artykuł po slug (published)", async () => {
    const fetchMock = mockFetch({ data: [ARTICLE] });

    const article = await fetchArticleBySlug(CONFIG, "drony-w-rolnictwie");

    expect(article?.id).toBe("a1");
    const [url] = fetchMock.mock.calls[0] as unknown as [URL];
    expect(url.searchParams.get("filter[slug][_eq]")).toBe("drony-w-rolnictwie");
    expect(url.searchParams.get("filter[status][_eq]")).toBe("published");
    expect(url.searchParams.get("limit")).toBe("1");
  });

  it("brak wyniku → null", async () => {
    mockFetch({ data: [] });
    await expect(fetchArticleBySlug(CONFIG, "brak")).resolves.toBeNull();
  });
});

describe("mapowanie i normalizacja", () => {
  const categories = [
    { id: "c1", name: "Agro", slug: "agro", description: null },
    { id: "c2", name: "AI", slug: "ai", description: "Opis" },
  ];

  it("categoryById / categoryBySlug", () => {
    expect(categoryById(categories, "c2")?.slug).toBe("ai");
    expect(categoryById(categories, null)).toBeNull();
    expect(categoryBySlug(categories, "agro")?.id).toBe("c1");
    expect(categoryBySlug(categories, "brak")).toBeNull();
  });

  it("tldr: tylko niepuste stringi", () => {
    expect(normalizeTldr(["a", "", 5, "b"])).toEqual(["a", "b"]);
    expect(normalizeTldr({ a: 1 })).toEqual([]);
  });

  it("tech_summary: wymaga kompletu pól", () => {
    expect(normalizeTechSummary({ podmiot: "F", technologia: "T", cel_wdrozenia: "C" })).toEqual({
      podmiot: "F",
      technologia: "T",
      cel_wdrozenia: "C",
    });
    expect(normalizeTechSummary({ podmiot: "F" })).toBeNull();
  });

  it("data: published_at z fallbackiem, błędna data → empty", () => {
    expect(publishedDate(ARTICLE)).toBe("2026-10-20T10:00:00Z");
    expect(publishedDate({ ...ARTICLE, published_at: null })).toBe("2026-10-19T10:00:00Z");
    expect(formatDate("2026-10-20T10:00:00Z")).toMatch(/2026/);
    expect(formatDate("nie-data")).toBe("");
    expect(formatDate(null)).toBe("");
  });

  it("źródło: tylko http(s), host bez www", () => {
    expect(safeSourceUrl("https://www.example.com/a")).toBe("https://www.example.com/a");
    expect(safeSourceUrl("javascript:alert(1)")).toBeNull();
    expect(safeSourceUrl("ftp://example.com")).toBeNull();
    expect(sourceHost("https://www.example.com/a")).toBe("example.com");
  });

  it("excerpt: bez tagów, encje i cięcie na granicy słowa", () => {
    expect(excerpt("<p>Drony &amp; RTK</p>")).toBe("Drony & RTK");
    const cut = excerpt(`<p>${"słowo ".repeat(60)}</p>`, 50);
    expect(cut.endsWith("…")).toBe(true);
    expect(cut.length).toBeLessThanOrEqual(51);
    expect(cut).not.toContain("<");
    expect(excerpt(null)).toBe("");
  });

  it("estimateReadingTime i formatReadingTime: liczy słowa po zdjęciu HTML", () => {
    expect(estimateReadingTime(null)).toBe(0);
    expect(estimateReadingTime("<p>   </p>")).toBe(0);
    expect(formatReadingTime(0)).toBe("");
    expect(estimateReadingTime("<p>Krótki wpis o dronach.</p>")).toBe(1);
    expect(formatReadingTime(1)).toBe("1 min czytania");
    expect(estimateReadingTime(`<p>${"słowo ".repeat(650)}</p>`)).toBe(4);
    expect(formatReadingTime(4)).toBe("4 min czytania");
  });

  it("stripHtmlText wycina bloki <figure> wraz z <figcaption> z excerpt i czasu czytania", () => {
    const html = `<p>Krótki wstęp o dronach.</p><figure class="article-inline-figure"><img src="https://media.kombain.pl/x.webp" alt="Opis obrazka" /><figcaption>${"podpis ".repeat(250)}</figcaption></figure><p>Zakończenie.</p>`;
    expect(excerpt(html, 200)).toBe("Krótki wstęp o dronach. Zakończenie.");
    expect(excerpt(html, 200)).not.toContain("podpis");
    expect(estimateReadingTime(html)).toBe(1);
  });
});

describe("obrazy i fallback kategorii", () => {
  it("zwraca default kategorii dla znanych 6 slugów i null dla nieznanych", () => {
    expect(categoryDefaultImage("agroenergetyka")).toBe(`${DEFAULT_MEDIA_BASE_URL}/defaults/agroenergetyka.webp`);
    expect(categoryDefaultImage("ai-i-automatyzacja")).toBe(
      `${DEFAULT_MEDIA_BASE_URL}/defaults/ai-i-automatyzacja.webp`
    );
    expect(categoryDefaultImage("nieznana")).toBeNull();
    expect(categoryDefaultImage(null)).toBeNull();
  });

  it("resolveArticleImage preferuje poprawny image_url, a przy null używa defaultu kategorii", () => {
    expect(resolveArticleImage(ARTICLE, "agroenergetyka")).toEqual({
      src: "https://media.example/a.webp",
      isFallback: false,
    });
    expect(resolveArticleImage({ image_url: null }, "rolnictwo-precyzyjne")).toEqual({
      src: `${DEFAULT_MEDIA_BASE_URL}/defaults/rolnictwo-precyzyjne.webp`,
      isFallback: true,
    });
    expect(resolveArticleImage({ image_url: "javascript:alert(1)" }, "agroenergetyka")).toEqual({
      src: `${DEFAULT_MEDIA_BASE_URL}/defaults/agroenergetyka.webp`,
      isFallback: true,
    });
    expect(resolveArticleImage({ image_url: null }, null)).toBeNull();
  });

  it("resolveCategoryTileImage bierze realne zdjęcie najnowszego artykułu z działu i pomija defaults/*.webp", () => {
    expect(
      resolveCategoryTileImage({ id: "c1", slug: "ai-i-automatyzacja" }, [
        { category_id: "c1", image_url: "https://media.example/articles/latest-ai.webp" },
      ])
    ).toBe("https://media.example/articles/latest-ai.webp");

    expect(
      resolveCategoryTileImage({ id: "c2", slug: "agroenergetyka" }, [
        { category_id: "c2", image_url: `${DEFAULT_MEDIA_BASE_URL}/defaults/agroenergetyka.webp` },
        { category_id: "c2", image_url: null },
      ])
    ).toBeNull();
  });
});

describe("SEO i odmiana PL", () => {
  it("articleMetaDescription wybiera TL;DR → excerpt → title", () => {
    expect(articleMetaDescription(ARTICLE, ["Kluczowy wniosek"])).toBe("Kluczowy wniosek");
    expect(articleMetaDescription(ARTICLE, [])).toBe("Treść");
    expect(articleMetaDescription({ title: "Sam tytuł", text_content: null }, [])).toBe("Sam tytuł");
  });

  it("pluralizeMaterials odmienia liczby po polsku", () => {
    expect(pluralizeMaterials(0)).toBe("materiałów");
    expect(pluralizeMaterials(1)).toBe("materiał");
    expect(pluralizeMaterials(2)).toBe("materiały");
    expect(pluralizeMaterials(4)).toBe("materiały");
    expect(pluralizeMaterials(5)).toBe("materiałów");
    expect(pluralizeMaterials(12)).toBe("materiałów");
    expect(pluralizeMaterials(22)).toBe("materiały");
  });
});

describe("cache", () => {
  it("ustawia dokładny Cache-Control dla SSR i no-store dla 404", () => {
    const headers = new Headers();
    applyCacheHeaders(headers);
    expect(headers.get("Cache-Control")).toBe(SSR_CACHE_CONTROL);
    expect(SSR_CACHE_CONTROL).toBe("public, s-maxage=3600, stale-while-revalidate=86400");

    const notFoundHeaders = new Headers();
    applyCacheHeaders(notFoundHeaders, NO_STORE_CACHE_CONTROL);
    expect(notFoundHeaders.get("Cache-Control")).toBe("no-store");
  });
});

describe("normalizeExternalRefs", () => {
  it("mapuje poprawną tablicę wraz z rodzajami linków", () => {
    const refs = normalizeExternalRefs([
      { title: "Raport rynkowy", url: "https://a.example/raport", source: "a.example", kind: "cluster" },
      { title: "Weryfikacja faktu", url: "https://b.example/x", source: "b.example", kind: "verified" },
      { title: "Kontekst", url: "https://c.example/y", source: "c.example", kind: "research" },
    ]);

    expect(refs).toEqual([
      { title: "Raport rynkowy", url: "https://a.example/raport", source: "a.example", kind: "cluster" },
      { title: "Weryfikacja faktu", url: "https://b.example/x", source: "b.example", kind: "verified" },
      { title: "Kontekst", url: "https://c.example/y", source: "c.example", kind: "research" },
    ]);
  });

  it("null / undefined / nie-tablica / uszkodzony JSON → pusta lista", () => {
    expect(normalizeExternalRefs(null)).toEqual([]);
    expect(normalizeExternalRefs(undefined)).toEqual([]);
    expect(normalizeExternalRefs([])).toEqual([]);
    expect(normalizeExternalRefs({ url: "https://a.example" })).toEqual([]);
    expect(normalizeExternalRefs("{nie-json")).toEqual([]);
    expect(normalizeExternalRefs("{}")).toEqual([]);
    expect(normalizeExternalRefs(42)).toEqual([]);
  });

  it("parsuje defensywnie string JSON z bazy", () => {
    const json = JSON.stringify([{ title: "Z JSON", url: "https://d.example/z", source: "d.example", kind: "cluster" }]);
    expect(normalizeExternalRefs(json)).toEqual([
      { title: "Z JSON", url: "https://d.example/z", source: "d.example", kind: "cluster" },
    ]);
  });

  it("odrzuca javascript:, ftp:, puste i Basic Auth", () => {
    const refs = normalizeExternalRefs([
      { url: "javascript:alert(1)" },
      { url: "ftp://example.com/plik" },
      { url: "   " },
      { url: "https://user:pass@example.com/ukryte" },
      { url: "https://ok.example/artykul" },
    ]);

    expect(refs).toHaveLength(1);
    expect(refs[0]?.url).toBe("https://ok.example/artykul");
  });

  it("deduplikuje po znormalizowanym URL i zachowuje kolejność", () => {
    const refs = normalizeExternalRefs([
      { title: "Pierwszy", url: "https://a.example/x", kind: "cluster" },
      { title: "Duplikat", url: "https://a.example/x/", kind: "verified" },
      { title: "Drugi", url: "https://b.example/y", kind: "research" },
    ]);

    expect(refs.map((ref) => ref.title)).toEqual(["Pierwszy", "Drugi"]);
  });

  it("wyklucza URL głównego źródła (także różnicę końcowego ukośnika w root)", () => {
    const refs = normalizeExternalRefs(
      [
        { title: "To samo źródło", url: "https://main.example/art" },
        { title: "Root", url: "https://main.example/" },
        { title: "Inne", url: "https://other.example/x" },
      ],
      "https://main.example/art"
    );

    expect(refs.map((ref) => ref.title)).toEqual(["Root", "Inne"]);

    expect(
      normalizeExternalRefs([{ title: "Root", url: "https://main.example/" }], "https://main.example").map(
        (ref) => ref.title
      )
    ).toEqual([]);
  });

  it("fallback source z hosta i title z source", () => {
    const [ref] = normalizeExternalRefs([{ url: "https://www.example.com/raport" }]);

    expect(ref).toEqual({
      title: "example.com",
      url: "https://www.example.com/raport",
      source: "example.com",
      kind: null,
    });
  });

  it("nieznany lub brakujący kind → null, przycinanie i limit długości", () => {
    const [ref] = normalizeExternalRefs([
      { title: `${"T".repeat(200)}`, url: "https://a.example/x", source: `  ${"s".repeat(120)}  `, kind: "promocja" },
    ]);

    expect(ref?.kind).toBeNull();
    expect(ref?.title).toHaveLength(160);
    expect(ref?.source).toHaveLength(80);
  });

  it("twardy cap 6 wpisów zgodny z workerem", () => {
    const many = Array.from({ length: 9 }, (_, index) => ({ url: `https://a.example/${index}` }));

    expect(MAX_EXTERNAL_REFS).toBe(6);
    expect(normalizeExternalRefs(many)).toHaveLength(6);
  });

  it("wyklucza warianty językowe tego samego artykułu względem source_url i między sobą", () => {
    const refs = normalizeExternalRefs(
      [
        {
          title: "Chińska kopia głównego",
          url: "https://agribusinessglobal.com/zh/crop-protection/corn-report/",
          kind: "research",
        },
        {
          title: "Inny artykuł z tej samej domeny",
          url: "https://agribusinessglobal.com/zh/markets/soy-outlook/",
          kind: "research",
        },
        {
          title: "Angielska wersja innego artykułu",
          url: "https://www.agribusinessglobal.com/markets/soy-outlook",
          kind: "cluster",
        },
        {
          title: "Niezależne źródło",
          url: "https://other.example/report",
          kind: "verified",
        },
      ],
      "https://www.agribusinessglobal.com/crop-protection/corn-report"
    );

    expect(refs.map((ref) => ref.title)).toEqual([
      "Inny artykuł z tej samej domeny",
      "Niezależne źródło",
    ]);
  });
});

describe("pola zapytań i paginacja Directusa", () => {
  it("widok artykułu prosi o external_refs, listingi nie", async () => {
    const detailFetch = mockFetch({ data: [ARTICLE] });
    await fetchArticleBySlug(CONFIG, "drony-w-rolnictwie");
    const [detailUrl] = detailFetch.mock.calls[0] as unknown as [URL];
    expect(detailUrl.searchParams.get("fields")).toContain("external_refs");

    const listFetch = mockFetch({ data: [ARTICLE] });
    await fetchPublishedArticles(CONFIG);
    const [listUrl] = listFetch.mock.calls[0] as unknown as [URL];
    expect(listUrl.searchParams.get("fields")).not.toContain("external_refs");

    const pageFetch = mockFetch({ data: [ARTICLE], meta: { filter_count: 1 } });
    await fetchPublishedArticlesPage(CONFIG);
    const [pageUrl] = pageFetch.mock.calls[0] as unknown as [URL];
    expect(pageUrl.searchParams.get("fields")).not.toContain("external_refs");
  });

  it("fetchPublishedArticlesPage: limit, offset, meta i licznik stron", async () => {
    const fetchMock = mockFetch({ data: [ARTICLE], meta: { filter_count: 25 } });

    const page = await fetchPublishedArticlesPage(CONFIG, { page: 2, pageSize: ARTICLES_PER_PAGE });

    const [url] = fetchMock.mock.calls[0] as unknown as [URL];
    expect(ARTICLES_PER_PAGE).toBe(12);
    expect(url.searchParams.get("limit")).toBe("12");
    expect(url.searchParams.get("offset")).toBe("12");
    expect(url.searchParams.get("meta")).toBe("filter_count");
    expect(url.searchParams.get("filter[status][_eq]")).toBe("published");
    expect(url.searchParams.get("sort")).toBe("-published_at");
    expect(url.searchParams.get("filter[category_id][_eq]")).toBeNull();
    expect(page).toMatchObject({ page: 2, pageSize: 12, totalCount: 25, totalPages: 3 });
    expect(page.items).toHaveLength(1);
  });

  it("fetchPublishedArticlesPage: categoryId w filtrze", async () => {
    const fetchMock = mockFetch({ data: [], meta: { filter_count: 0 } });

    await fetchPublishedArticlesPage(CONFIG, { categoryId: "c1" });

    const [url] = fetchMock.mock.calls[0] as unknown as [URL];
    expect(url.searchParams.get("filter[category_id][_eq]")).toBe("c1");
  });

  it("fetchPublishedArticlesPage: filter_count jako numeryczny string z PG", async () => {
    mockFetch({ data: [ARTICLE], meta: { filter_count: "25" } });

    await expect(fetchPublishedArticlesPage(CONFIG, { page: 1, pageSize: 12 })).resolves.toMatchObject({
      totalCount: 25,
      totalPages: 3,
    });
  });

  it("fetchPublishedArticlesPage: brak meta → fallback offset + items.length", async () => {
    mockFetch({ data: [ARTICLE] });

    await expect(fetchPublishedArticlesPage(CONFIG, { page: 2, pageSize: 12 })).resolves.toMatchObject({
      totalCount: 13,
      totalPages: 2,
    });
  });

  it("fetchPublishedArticlesPage: pusty listing → totalPages 0", async () => {
    mockFetch({ data: [], meta: { filter_count: 0 } });

    await expect(fetchPublishedArticlesPage(CONFIG, { page: 1 })).resolves.toMatchObject({
      totalCount: 0,
      totalPages: 0,
      items: [],
    });
  });

  it("fetchPublishedArticlesPage: normalizuje błędne page/pageSize", async () => {
    const fetchMock = mockFetch({ data: [], meta: { filter_count: 0 } });

    await expect(fetchPublishedArticlesPage(CONFIG, { page: 0, pageSize: 0 })).resolves.toMatchObject({
      page: 1,
      pageSize: 1,
    });

    const [url] = fetchMock.mock.calls[0] as unknown as [URL];
    expect(url.searchParams.get("limit")).toBe("1");
    expect(url.searchParams.get("offset")).toBe("0");
  });

  it("fetchRelatedArticles: pobiera z tej samej kategorii bez external_refs i bez bieżącego id", async () => {
    const related = [
      { ...ARTICLE, id: "a2", slug: "wpis-2" },
      { ...ARTICLE, id: "a3", slug: "wpis-3" },
      { ...ARTICLE, id: "a4", slug: "wpis-4" },
    ];
    const fetchMock = mockFetch({ data: related });

    const items = await fetchRelatedArticles(CONFIG, { excludeId: "a1", categoryId: "c1", limit: 3 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(items.map((item) => item.id)).toEqual(["a2", "a3", "a4"]);
    const [url] = fetchMock.mock.calls[0] as unknown as [URL];
    expect(url.searchParams.get("fields")).not.toContain("external_refs");
    expect(url.searchParams.get("filter[status][_eq]")).toBe("published");
    expect(url.searchParams.get("filter[category_id][_eq]")).toBe("c1");
    expect(url.searchParams.get("filter[id][_neq]")).toBe("a1");
    expect(url.searchParams.get("limit")).toBe("3");
  });

  it("fetchRelatedArticles: uzupełnia brakujące sloty najnowszymi z innych kategorii z deduplikacją", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ data: [{ ...ARTICLE, id: "a2", slug: "wpis-2" }] }))
      .mockResolvedValueOnce(
        jsonResponse({
          data: [
            { ...ARTICLE, id: "a2", slug: "wpis-2" },
            { ...ARTICLE, id: "a3", slug: "wpis-3", category_id: "c2" },
            { ...ARTICLE, id: "a4", slug: "wpis-4", category_id: "c3" },
          ],
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    const items = await fetchRelatedArticles(CONFIG, { excludeId: "a1", categoryId: "c1", limit: 3 });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(items.map((item) => item.id)).toEqual(["a2", "a3", "a4"]);
    const [fallbackUrl] = fetchMock.mock.calls[1] as unknown as [URL];
    expect(fallbackUrl.searchParams.get("filter[category_id][_eq]")).toBeNull();
    expect(fallbackUrl.searchParams.get("filter[id][_neq]")).toBe("a1");
    expect(fallbackUrl.searchParams.get("limit")).toBe("4");
  });

  it("fetchRelatedArticles: bez categoryId od razu pobiera najnowsze globalnie", async () => {
    const fetchMock = mockFetch({ data: [{ ...ARTICLE, id: "a2" }] });

    const items = await fetchRelatedArticles(CONFIG, { excludeId: "a1", categoryId: null, limit: 2 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(items.map((item) => item.id)).toEqual(["a2"]);
    const [url] = fetchMock.mock.calls[0] as unknown as [URL];
    expect(url.searchParams.get("filter[category_id][_eq]")).toBeNull();
    expect(url.searchParams.get("limit")).toBe("2");
  });
});

describe("fetchAllPublishedArticlesForSitemap", () => {
  const sitemapArticle = (slug: string, categoryId: string | null = "c1") => ({
    slug,
    category_id: categoryId,
    published_at: "2026-10-20T10:00:00Z",
    created_at: "2026-10-19T10:00:00Z",
  });

  it("pobiera wyłącznie published z lekkim zestawem pól (bez treści i mediów)", async () => {
    const fetchMock = mockFetch({ data: [sitemapArticle("drony-w-rolnictwie")], meta: { filter_count: 1 } });

    const articles = await fetchAllPublishedArticlesForSitemap(CONFIG);

    expect(articles).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0] as unknown as [URL];
    expect(url.searchParams.get("filter[status][_eq]")).toBe("published");
    expect(url.searchParams.get("fields")).toBe("slug,category_id,published_at,created_at");
    expect(url.searchParams.get("fields")).not.toContain("text_content");
    expect(url.searchParams.get("limit")).toBe(String(SITEMAP_FETCH_PAGE_SIZE));
    expect(url.searchParams.get("offset")).toBe("0");
    expect(url.searchParams.get("meta")).toBe("filter_count");
  });

  it("przewija paginację Directusa do wyczerpania — bez ucinającego limitu", async () => {
    const firstPage = Array.from({ length: SITEMAP_FETCH_PAGE_SIZE }, (_, index) =>
      sitemapArticle(`artykul-${index}`)
    );
    const lastPage = [sitemapArticle("artykul-100", "c2")];
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ data: firstPage, meta: { filter_count: 101 } }))
      .mockResolvedValueOnce(jsonResponse({ data: lastPage, meta: { filter_count: 101 } }));
    vi.stubGlobal("fetch", fetchMock);

    const articles = await fetchAllPublishedArticlesForSitemap(CONFIG);

    expect(articles).toHaveLength(101);
    expect(articles[100]?.slug).toBe("artykul-100");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [firstUrl] = fetchMock.mock.calls[0] as unknown as [URL];
    const [secondUrl] = fetchMock.mock.calls[1] as unknown as [URL];
    expect(firstUrl.searchParams.get("offset")).toBe("0");
    expect(secondUrl.searchParams.get("offset")).toBe(String(SITEMAP_FETCH_PAGE_SIZE));
  });

  it("kończy wcześniej, gdy filter_count jest już w całości pobrany (także jako string z PG)", async () => {
    const fullPage = Array.from({ length: SITEMAP_FETCH_PAGE_SIZE }, (_, index) =>
      sitemapArticle(`artykul-${index}`)
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ data: fullPage, meta: { filter_count: "100" } }));
    vi.stubGlobal("fetch", fetchMock);

    const articles = await fetchAllPublishedArticlesForSitemap(CONFIG);

    expect(articles).toHaveLength(100);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("pusty wynik → pusta lista bez dodatkowych requestów", async () => {
    const fetchMock = mockFetch({ data: [], meta: { filter_count: 0 } });

    await expect(fetchAllPublishedArticlesForSitemap(CONFIG)).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("błąd Directusa → DirectusError ze statusem", async () => {
    mockFetch({ errors: [{ message: "forbidden" }] }, 403);

    await expect(fetchAllPublishedArticlesForSitemap(CONFIG)).rejects.toMatchObject({
      name: "DirectusError",
      status: 403,
    });
  });
});

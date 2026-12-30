import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AI_IMAGE_ATTRIBUTION,
  ARTICLES_PER_PAGE,
  DEFAULT_MEDIA_BASE_URL,
  DirectusError,
  MAX_EXTERNAL_REFS,
  MAX_MEDIA_EXTERNAL_REFS,
  NO_STORE_CACHE_CONTROL,
  SSR_CACHE_CONTROL,
  annotateArticleInlineMediaHtml,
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
  fetchHomeArticlesPage,
  fetchPublishedArticles,
  fetchPublishedArticlesPage,
  fetchRelatedArticles,
  formatDate,
  formatReadingTime,
  homeEmptyListMessage,
  normalizeExternalRefs,
  normalizeTechSummary,
  normalizeTldr,
  pluralizeMaterials,
  publishedDate,
  resolveArticleImage,
  resolveCategoryTileImage,
  resolveConfig,
  resolveHeroAttribution,
  safeSourceUrl,
  sourceHost,
  SITEMAP_FETCH_PAGE_SIZE,
} from "./directus.js";
import { isPageOutOfRange } from "./pagination.js";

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
    expect(url.searchParams.get("sort")).toBe("-published_at,-id");
    expect(url.searchParams.get("limit")).toBe("6");
    expect(url.searchParams.get("filter[category_id][_eq]")).toBeNull();
  });

  it("dodaje filtr kategorii", async () => {
    const fetchMock = mockFetch({ data: [] });

    await fetchPublishedArticles(CONFIG, { categoryId: "c1" });

    const [url] = fetchMock.mock.calls[0] as unknown as [URL];
    expect(url.searchParams.get("filter[category_id][_eq]")).toBe("c1");
    expect(url.searchParams.get("sort")).toBe("-published_at,-id");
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

  it("akceptuje kind: 'media' jako prawidłowy rodzaj wpisu", () => {
    const refs = normalizeExternalRefs([
      {
        title: "Pressroom Claas",
        url: "https://press.claas.com/trion-740",
        source: "press.claas.com",
        kind: "media",
      },
    ]);

    expect(refs).toEqual([
      {
        title: "Pressroom Claas",
        url: "https://press.claas.com/trion-740",
        source: "press.claas.com",
        kind: "media",
      },
    ]);
  });

  it("utrzymuje osobne budżety 6 redakcyjnych i 6 media — 7. wpis w każdej grupie jest ucinany osobno", () => {
    const editorial = Array.from({ length: 7 }, (_, index) => ({
      title: `Redakcyjne ${index + 1}`,
      url: `https://ed.example/${index + 1}`,
      kind: index % 2 === 0 ? "verified" : "research",
    }));
    const media = Array.from({ length: 7 }, (_, index) => ({
      title: `Zdjęcie ${index + 1}`,
      url: `https://press.example/photo-${index + 1}`,
      kind: "media",
    }));

    expect(MAX_EXTERNAL_REFS).toBe(6);
    expect(MAX_MEDIA_EXTERNAL_REFS).toBe(6);

    const refs = normalizeExternalRefs([...editorial, ...media]);

    expect(refs).toHaveLength(12);
    expect(refs.slice(0, 6).map((ref) => ref.title)).toEqual([
      "Redakcyjne 1",
      "Redakcyjne 2",
      "Redakcyjne 3",
      "Redakcyjne 4",
      "Redakcyjne 5",
      "Redakcyjne 6",
    ]);
    expect(refs.slice(6).map((ref) => ref.title)).toEqual([
      "Zdjęcie 1",
      "Zdjęcie 2",
      "Zdjęcie 3",
      "Zdjęcie 4",
      "Zdjęcie 5",
      "Zdjęcie 6",
    ]);
    expect(refs.slice(6).every((ref) => ref.kind === "media")).toBe(true);
  });

  it("gwarantuje kolejność: wszystkie redakcyjne najpierw, kind: 'media' zawsze na końcu (z zachowaniem kolejności wewnątrz grup)", () => {
    const refs = normalizeExternalRefs([
      { title: "Media 1", url: "https://press.example/1", kind: "media" },
      { title: "Verified 1", url: "https://ed.example/v1", kind: "verified" },
      { title: "Media 2", url: "https://press.example/2", kind: "media" },
      { title: "Research 1", url: "https://ed.example/r1", kind: "research" },
      { title: "Cluster 1", url: "https://ed.example/c1", kind: "cluster" },
      { title: "Bez kind", url: "https://ed.example/n1" },
      { title: "Media 3", url: "https://press.example/3", kind: "media" },
    ]);

    expect(refs.map((ref) => ({ title: ref.title, kind: ref.kind }))).toEqual([
      { title: "Verified 1", kind: "verified" },
      { title: "Research 1", kind: "research" },
      { title: "Cluster 1", kind: "cluster" },
      { title: "Bez kind", kind: null },
      { title: "Media 1", kind: "media" },
      { title: "Media 2", kind: "media" },
      { title: "Media 3", kind: "media" },
    ]);
  });

  it("priorytet wpisu redakcyjnego przy kolizji URL (exact i wariant językowy), gdy media stoi przed verified", () => {
    const refs = normalizeExternalRefs([
      { title: "Media exact", url: "https://manufacturer.example/press/model-x/", kind: "media" },
      { title: "Media wariant EN", url: "https://manufacturer.example/en/news/tractor-y", kind: "media" },
      { title: "Verified exact", url: "https://manufacturer.example/press/model-x", kind: "verified" },
      { title: "Verified canonical", url: "https://www.manufacturer.example/news/tractor-y/", kind: "verified" },
      { title: "Media unikalne", url: "https://manufacturer.example/press/photo-z", kind: "media" },
    ]);

    expect(refs.map((ref) => ({ title: ref.title, kind: ref.kind }))).toEqual([
      { title: "Verified exact", kind: "verified" },
      { title: "Verified canonical", kind: "verified" },
      { title: "Media unikalne", kind: "media" },
    ]);
  });

  it("deduplikuje media względem excludeUrl (source_url) i innych duplikatów media", () => {
    const refs = normalizeExternalRefs(
      [
        { title: "Media równe źródłu", url: "https://source.example/press/release/", kind: "media" },
        { title: "Media wariant źródła", url: "https://www.source.example/de/press/release", kind: "media" },
        { title: "Media pierwsze", url: "https://press.example/gallery/a", kind: "media" },
        { title: "Media duplikat exact", url: "https://press.example/gallery/a/", kind: "media" },
        { title: "Media duplikat językowy", url: "https://www.press.example/en/gallery/a", kind: "media" },
        { title: "Media drugie", url: "https://press.example/gallery/b", kind: "media" },
      ],
      "https://source.example/press/release"
    );

    expect(refs.map((ref) => ref.title)).toEqual(["Media pierwsze", "Media drugie"]);
  });
});

describe("pola zapytań i paginacja Directusa", () => {
  it("widok artykułu prosi o external_refs i image_attribution, listingi nie; nigdy image_source_url ani media_status", async () => {
    const detailFetch = mockFetch({
      data: [{ ...ARTICLE, image_attribution: "Fot. Producent / Pressroom" }],
    });
    const detailArticle = await fetchArticleBySlug(CONFIG, "drony-w-rolnictwie");
    expect(detailArticle?.image_attribution).toBe("Fot. Producent / Pressroom");
    const [detailUrl] = detailFetch.mock.calls[0] as unknown as [URL];
    const detailFields = detailUrl.searchParams.get("fields") ?? "";
    expect(detailFields).toContain("external_refs");
    expect(detailFields).toContain("image_attribution");
    expect(detailFields).not.toContain("image_source_url");
    expect(detailFields).not.toContain("media_status");
    expect(detailFields).not.toContain("inline_media_meta");

    const listFetch = mockFetch({ data: [ARTICLE] });
    await fetchPublishedArticles(CONFIG);
    const [listUrl] = listFetch.mock.calls[0] as unknown as [URL];
    const listFields = listUrl.searchParams.get("fields") ?? "";
    expect(listFields).not.toContain("external_refs");
    expect(listFields).not.toContain("image_attribution");
    expect(listFields).not.toContain("image_source_url");
    expect(listFields).not.toContain("media_status");
    expect(listFields).not.toContain("inline_media_meta");

    const pageFetch = mockFetch({ data: [ARTICLE], meta: { filter_count: 1 } });
    await fetchPublishedArticlesPage(CONFIG);
    const [pageUrl] = pageFetch.mock.calls[0] as unknown as [URL];
    const pageFields = pageUrl.searchParams.get("fields") ?? "";
    expect(pageFields).not.toContain("external_refs");
    expect(pageFields).not.toContain("image_attribution");
    expect(pageFields).not.toContain("image_source_url");
    expect(pageFields).not.toContain("media_status");
    expect(pageFields).not.toContain("inline_media_meta");

    const homeFetch = mockFetch({ data: [ARTICLE], meta: { filter_count: 1 } });
    await fetchHomeArticlesPage(CONFIG);
    const [homeUrl] = homeFetch.mock.calls[0] as unknown as [URL];
    const homeFields = homeUrl.searchParams.get("fields") ?? "";
    expect(homeFields).not.toContain("image_attribution");
    expect(homeFields).not.toContain("image_source_url");
    expect(homeFields).not.toContain("media_status");
    expect(homeFields).not.toContain("inline_media_meta");
  });

  it("resolveHeroAttribution: zwraca atrybucję prasową lub podpis AI dla realnej okładki, nigdy na fallbacku kategorii", () => {
    const realImg = { src: "https://media.kombain.pl/articles/ciagnik-12345678.webp", isFallback: false };
    const fallbackImg = {
      src: `${DEFAULT_MEDIA_BASE_URL}/defaults/inteligentne-maszyny-i-drony.webp`,
      isFallback: true,
    };
    const explicitDefaultImg = {
      src: `${DEFAULT_MEDIA_BASE_URL}/defaults/inteligentne-maszyny-i-drony.webp`,
      isFallback: false,
    };

    expect(AI_IMAGE_ATTRIBUTION).toBe("Grafika wygenerowana z pomocą AI");
    expect(resolveHeroAttribution({ image_attribution: "  Fot. John Deere / Pressroom  " }, realImg)).toBe(
      "Fot. John Deere / Pressroom"
    );
    expect(resolveHeroAttribution({ image_attribution: "Fot. John Deere" }, fallbackImg)).toBeNull();
    expect(resolveHeroAttribution({ image_attribution: "Fot. John Deere" }, explicitDefaultImg)).toBeNull();
    expect(resolveHeroAttribution({ image_attribution: "" }, realImg)).toBe(AI_IMAGE_ATTRIBUTION);
    expect(resolveHeroAttribution({ image_attribution: "   " }, realImg)).toBe(AI_IMAGE_ATTRIBUTION);
    expect(resolveHeroAttribution({ image_attribution: null }, realImg)).toBe(AI_IMAGE_ATTRIBUTION);
    expect(resolveHeroAttribution({}, realImg)).toBe(AI_IMAGE_ATTRIBUTION);
    expect(resolveHeroAttribution({ image_attribution: "Fot. John Deere" }, null)).toBeNull();
  });

  it("annotateArticleInlineMediaHtml: podpisuje grafiki AI i legacy inline, pomija prasowe, istniejące podpisy i inne figury", () => {
    expect(annotateArticleInlineMediaHtml(null)).toBe("");
    expect(annotateArticleInlineMediaHtml("")).toBe("");

    const aiFigure =
      '<p>Wstęp.</p><figure class="article-inline-figure" data-media-kind="ai"><img src="https://media.kombain.pl/articles/ai.webp" alt="AI" /></figure><p>Koniec.</p>';
    const aiAnnotated = annotateArticleInlineMediaHtml(aiFigure);
    expect(aiAnnotated).toBe(
      `<p>Wstęp.</p><figure class="article-inline-figure" data-media-kind="ai"><img src="https://media.kombain.pl/articles/ai.webp" alt="AI" /><figcaption>${AI_IMAGE_ATTRIBUTION}</figcaption></figure><p>Koniec.</p>`
    );
    // idempotencja
    expect(annotateArticleInlineMediaHtml(aiAnnotated)).toBe(aiAnnotated);

    // legacy inline bez data-media-kind i bez figcaption
    const legacyFigure =
      '<figure class="article-inline-figure"><img src="https://media.kombain.pl/articles/old.webp" alt="Old" /></figure>';
    expect(annotateArticleInlineMediaHtml(legacyFigure)).toBe(
      `<figure class="article-inline-figure"><img src="https://media.kombain.pl/articles/old.webp" alt="Old" /><figcaption>${AI_IMAGE_ATTRIBUTION}</figcaption></figure>`
    );

    // prasowe (z i bez figcaption, różne cudzysłowy/wielkość liter) pozostają bez zmian
    const pressWithCaption =
      '<figure class="article-inline-figure" data-media-kind="press"><img src="https://media.kombain.pl/articles/p1.webp" alt="P1" /><figcaption>Fot. Claas</figcaption></figure>';
    const pressWithoutCaption =
      "<figure data-media-kind='PRESS' class='article-inline-figure'><img src='https://media.kombain.pl/articles/p2.webp' alt='P2' /></figure>";
    expect(annotateArticleInlineMediaHtml(pressWithCaption)).toBe(pressWithCaption);
    expect(annotateArticleInlineMediaHtml(pressWithoutCaption)).toBe(pressWithoutCaption);

    // istniejący figcaption (case-insensitive) nie jest dublowany
    const existingCaption =
      '<figure class="article-inline-figure" data-media-kind="ai"><img src="https://media.kombain.pl/articles/c.webp" alt="C" /><FIGCAPTION class="custom">Własny podpis</FIGCAPTION></figure>';
    expect(annotateArticleInlineMediaHtml(existingCaption)).toBe(existingCaption);

    // pojedyncze cudzysłowy, wiele klas, wielolinijkowy blok
    const multilineSingleQuote = [
      "<figure",
      "  data-media-kind='ai'",
      "  class='foo article-inline-figure bar'",
      ">",
      "  <img src='https://media.kombain.pl/articles/m.webp' alt='M' />",
      "</figure>",
    ].join("\n");
    expect(annotateArticleInlineMediaHtml(multilineSingleQuote)).toBe(
      [
        "<figure",
        "  data-media-kind='ai'",
        "  class='foo article-inline-figure bar'",
        ">",
        "  <img src='https://media.kombain.pl/articles/m.webp' alt='M' />",
        `<figcaption>${AI_IMAGE_ATTRIBUTION}</figcaption></figure>`,
      ].join("\n")
    );

    // inne <figure> bez klasy article-inline-figure oraz tekst poza nimi pozostają nietknięte
    const otherFigures =
      '<h2>Nagłówek</h2><figure class="gallery-figure"><img src="https://media.kombain.pl/g.webp" alt="G" /></figure><figure class="my-article-inline-figure"><img src="x.webp" alt="X" /></figure><figure data-class="article-inline-figure"><img src="y.webp" alt="Y" /></figure><p>Akapit.</p>';
    expect(annotateArticleInlineMediaHtml(otherFigures)).toBe(otherFigures);

    // stripHtmlText (excerpt / estimateReadingTime) nadal ignoruje podpis AI wewnątrz <figure>
    const htmlWithAiCaption = annotateArticleInlineMediaHtml(
      `<p>Krótki wpis.</p>${legacyFigure}<p>Koniec wpisu.</p>`
    );
    expect(excerpt(htmlWithAiCaption, 200)).toBe("Krótki wpis. Koniec wpisu.");
    expect(excerpt(htmlWithAiCaption, 200)).not.toContain(AI_IMAGE_ATTRIBUTION);
    expect(estimateReadingTime(htmlWithAiCaption)).toBe(1);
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
    expect(url.searchParams.get("sort")).toBe("-published_at,-id");
    expect(url.searchParams.get("filter[category_id][_eq]")).toBeNull();
    expect(page).toMatchObject({ page: 2, pageSize: 12, totalCount: 25, totalPages: 3 });
    expect(page.items).toHaveLength(1);
  });

  it("fetchPublishedArticlesPage: categoryId w filtrze", async () => {
    const fetchMock = mockFetch({ data: [], meta: { filter_count: 0 } });

    await fetchPublishedArticlesPage(CONFIG, { categoryId: "c1" });

    const [url] = fetchMock.mock.calls[0] as unknown as [URL];
    expect(url.searchParams.get("filter[category_id][_eq]")).toBe("c1");
    expect(url.searchParams.get("sort")).toBe("-published_at,-id");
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
    expect(url.searchParams.get("sort")).toBe("-published_at,-id");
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
    const [primaryUrl] = fetchMock.mock.calls[0] as unknown as [URL];
    expect(primaryUrl.searchParams.get("sort")).toBe("-published_at,-id");
    const [fallbackUrl] = fetchMock.mock.calls[1] as unknown as [URL];
    expect(fallbackUrl.searchParams.get("filter[category_id][_eq]")).toBeNull();
    expect(fallbackUrl.searchParams.get("filter[id][_neq]")).toBe("a1");
    expect(fallbackUrl.searchParams.get("sort")).toBe("-published_at,-id");
    expect(fallbackUrl.searchParams.get("limit")).toBe("4");
  });

  it("fetchRelatedArticles: bez categoryId od razu pobiera najnowsze globalnie", async () => {
    const fetchMock = mockFetch({ data: [{ ...ARTICLE, id: "a2" }] });

    const items = await fetchRelatedArticles(CONFIG, { excludeId: "a1", categoryId: null, limit: 2 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(items.map((item) => item.id)).toEqual(["a2"]);
    const [url] = fetchMock.mock.calls[0] as unknown as [URL];
    expect(url.searchParams.get("filter[category_id][_eq]")).toBeNull();
    expect(url.searchParams.get("sort")).toBe("-published_at,-id");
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
    expect(url.searchParams.get("sort")).toBe("-published_at,-id");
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

describe("fetchHomeArticlesPage (HERO-1: hero wykluczony z listy „Najnowsze wpisy”)", () => {
  const PAGE = ARTICLES_PER_PAGE;

  /** Artykuły nr 1..count posortowane malejąco po dacie (nr 1 = najnowszy = hero). */
  function makeArticles(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      ...ARTICLE,
      id: `a${index + 1}`,
      slug: `wpis-${index + 1}`,
      title: `Wpis ${index + 1}`,
      published_at: new Date(Date.UTC(2026, 9, 21 - index)).toISOString(),
    }));
  }

  const ids = (from: number, to: number) =>
    Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => `a${from + index}`);

  /** Atrapa Directusa: respektuje parametr `sort` (w tym tiebreaker `-id`), tnie wg offset/limit, `filter_count` = wszystkie. */
  function mockDirectus(all: ReturnType<typeof makeArticles>) {
    const fn = vi.fn(async (input: unknown) => {
      const url = new URL(String(input));
      const sortFields = (url.searchParams.get("sort") ?? "")
        .split(",")
        .map((field) => field.trim())
        .filter(Boolean);
      const sorted = [...all].sort((a, b) => {
        for (const rawField of sortFields) {
          const desc = rawField.startsWith("-");
          const field = (desc ? rawField.slice(1) : rawField) as keyof typeof a;
          const cmp = String(a[field] ?? "").localeCompare(String(b[field] ?? ""));
          if (cmp !== 0) return desc ? -cmp : cmp;
        }
        return 0;
      });
      const offset = Number(url.searchParams.get("offset") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? "100");
      return jsonResponse({
        data: sorted.slice(offset, offset + limit),
        meta: { filter_count: sorted.length },
      });
    });
    vi.stubGlobal("fetch", fn);
    return fn;
  }

  it("strona 1: jedno okno limit=N+1 offset=0; hero=nr1, lista=nr2..N+1 bez hero", async () => {
    const fetchMock = mockDirectus(makeArticles(20));

    const page = await fetchHomeArticlesPage(CONFIG, { page: 1, pageSize: PAGE });

    const [url] = fetchMock.mock.calls[0] as unknown as [URL];
    expect(url.searchParams.get("limit")).toBe(String(PAGE + 1));
    expect(url.searchParams.get("offset")).toBe("0");
    expect(url.searchParams.get("meta")).toBe("filter_count");
    expect(url.searchParams.get("sort")).toBe("-published_at,-id");
    expect(url.searchParams.get("filter[status][_eq]")).toBe("published");
    expect(url.searchParams.get("fields")).not.toContain("external_refs");
    expect(page.hero?.id).toBe("a1");
    expect(page.items.map((article) => article.id)).toEqual(ids(2, PAGE + 1));
    expect(page.items.some((article) => article.id === page.hero?.id)).toBe(false);
    expect(page).toMatchObject({ page: 1, pageSize: PAGE, totalCount: 20, listCount: 19, totalPages: 2 });
  });

  it("strony 2+: limit=N, offset=1+(page-1)*N, hero=null, kontynuacja od nr N+2", async () => {
    const fetchMock = mockDirectus(makeArticles(40));

    const page2 = await fetchHomeArticlesPage(CONFIG, { page: 2, pageSize: PAGE });
    const [url2] = fetchMock.mock.calls[0] as unknown as [URL];
    expect(url2.searchParams.get("limit")).toBe(String(PAGE));
    expect(url2.searchParams.get("offset")).toBe(String(1 + PAGE));
    expect(page2.hero).toBeNull();
    expect(page2.items.map((article) => article.id)).toEqual(ids(PAGE + 2, 2 * PAGE + 1));

    const page3 = await fetchHomeArticlesPage(CONFIG, { page: 3, pageSize: PAGE });
    const [url3] = fetchMock.mock.calls[1] as unknown as [URL];
    expect(url3.searchParams.get("offset")).toBe(String(1 + 2 * PAGE));
    expect(page3.items.map((article) => article.id)).toEqual(ids(2 * PAGE + 2, 3 * PAGE + 1));
    expect(page3.totalPages).toBe(4);
  });

  it("przypadki 0/1/2/N/N+1/N+2/2N+1/2N+2: hero, lista, liczniki i zakres stron", async () => {
    const cases: Array<{ total: number; heroId: string | null; firstList: string[]; totalPages: number }> = [
      { total: 0, heroId: null, firstList: [], totalPages: 0 },
      { total: 1, heroId: "a1", firstList: [], totalPages: 0 },
      { total: 2, heroId: "a1", firstList: ids(2, 2), totalPages: 1 },
      { total: PAGE, heroId: "a1", firstList: ids(2, PAGE), totalPages: 1 },
      { total: PAGE + 1, heroId: "a1", firstList: ids(2, PAGE + 1), totalPages: 1 },
      { total: PAGE + 2, heroId: "a1", firstList: ids(2, PAGE + 1), totalPages: 2 },
      { total: 2 * PAGE + 1, heroId: "a1", firstList: ids(2, PAGE + 1), totalPages: 2 },
      { total: 2 * PAGE + 2, heroId: "a1", firstList: ids(2, PAGE + 1), totalPages: 3 },
    ];

    for (const testCase of cases) {
      mockDirectus(makeArticles(testCase.total));

      const page = await fetchHomeArticlesPage(CONFIG, { page: 1, pageSize: PAGE });

      expect(page.hero?.id ?? null).toBe(testCase.heroId);
      expect(page.items.map((article) => article.id)).toEqual(testCase.firstList);
      expect(page.totalCount).toBe(testCase.total);
      expect(page.listCount).toBe(Math.max(0, testCase.total - 1));
      expect(page.totalPages).toBe(testCase.totalPages);
      // strona poza zakresem → 404 (przy totalPages=0 pierwszą niedozwoloną jest strona 2)
      expect(isPageOutOfRange(Math.max(2, testCase.totalPages + 1), testCase.totalPages)).toBe(true);
      if (testCase.totalPages >= 2) {
        expect(isPageOutOfRange(testCase.totalPages, testCase.totalPages)).toBe(false);
      }
    }
  });

  it("ciągłość między stronami: brak duplikatów i pominięć, kolejność malejąca po dacie", async () => {
    for (const total of [0, 1, 2, 5, PAGE, PAGE + 1, PAGE + 2, 2 * PAGE + 1, 2 * PAGE + 2, 40]) {
      const all = makeArticles(total);
      mockDirectus(all);

      const seen: string[] = [];
      const first = await fetchHomeArticlesPage(CONFIG, { page: 1, pageSize: PAGE });
      if (first.hero) seen.push(first.hero.id);
      seen.push(...first.items.map((article) => article.id));
      expect(first.items.some((article) => article.id === first.hero?.id)).toBe(false);

      for (let pageNo = 2; pageNo <= first.totalPages; pageNo += 1) {
        const page = await fetchHomeArticlesPage(CONFIG, { page: pageNo, pageSize: PAGE });
        expect(page.hero).toBeNull();
        expect(page.items.some((article) => article.id === first.hero?.id)).toBe(false);
        seen.push(...page.items.map((article) => article.id));
      }

      // pełny ciąg 1:1 z bazą posortowaną malejąco — zero duplikatów i pominięć między stronami
      expect(seen).toEqual(all.map((article) => article.id));
      const dates = first.items.map((article) => article.published_at);
      expect(dates).toEqual([...dates].sort().reverse());
    }
  });

  it("filter_count jako numeryczny string z PG", async () => {
    const all = makeArticles(PAGE + 2);
    const fn = vi.fn(async (input: unknown) => {
      const url = new URL(String(input));
      const offset = Number(url.searchParams.get("offset") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? "100");
      return jsonResponse({ data: all.slice(offset, offset + limit), meta: { filter_count: String(all.length) } });
    });
    vi.stubGlobal("fetch", fn);

    await expect(fetchHomeArticlesPage(CONFIG, { page: 2, pageSize: PAGE })).resolves.toMatchObject({
      totalCount: PAGE + 2,
      listCount: PAGE + 1,
      totalPages: 2,
    });
  });

  it("brak meta → fallback offset + items.length (także dla okna strony 1 z hero)", async () => {
    const fullWindow = vi.fn(async () => jsonResponse({ data: makeArticles(PAGE + 1) }));
    vi.stubGlobal("fetch", fullWindow);
    await expect(fetchHomeArticlesPage(CONFIG, { page: 1, pageSize: PAGE })).resolves.toMatchObject({
      totalCount: PAGE + 1,
      listCount: PAGE,
      totalPages: 1,
    });

    const shortPage = vi.fn(async () => jsonResponse({ data: [makeArticles(PAGE + 2)[PAGE + 1]] }));
    vi.stubGlobal("fetch", shortPage);
    await expect(fetchHomeArticlesPage(CONFIG, { page: 2, pageSize: PAGE })).resolves.toMatchObject({
      totalCount: 1 + PAGE + 1,
      listCount: PAGE + 1,
      totalPages: 2,
    });
  });

  it("normalizuje błędne page/pageSize", async () => {
    const fetchMock = mockDirectus(makeArticles(3));

    await expect(fetchHomeArticlesPage(CONFIG, { page: 0, pageSize: 0 })).resolves.toMatchObject({
      page: 1,
      pageSize: 1,
    });

    const [url] = fetchMock.mock.calls[0] as unknown as [URL];
    expect(url.searchParams.get("limit")).toBe("2");
    expect(url.searchParams.get("offset")).toBe("0");
  });

  it("błąd Directusa → DirectusError ze statusem", async () => {
    mockFetch({ errors: [{ message: "forbidden" }] }, 403);

    await expect(fetchHomeArticlesPage(CONFIG)).rejects.toMatchObject({
      name: "DirectusError",
      status: 403,
    });
  });

  it("identyczny published_at na granicy stron: deterministyczne sortowanie po -id bez duplikatów i pominięć", async () => {
    const sameHour = "2026-10-20T12:00:00Z";
    const fixture = [
      { ...ARTICLE, id: "a-02", slug: "wpis-02", published_at: sameHour },
      { ...ARTICLE, id: "a-04", slug: "wpis-04", published_at: sameHour },
      { ...ARTICLE, id: "a-01", slug: "wpis-01", published_at: sameHour },
      { ...ARTICLE, id: "a-05", slug: "wpis-05", published_at: "2026-10-20T14:00:00Z" },
      { ...ARTICLE, id: "a-03", slug: "wpis-03", published_at: sameHour },
    ];
    const fetchMock = mockDirectus(fixture);

    const listPage1 = await fetchPublishedArticlesPage(CONFIG, { page: 1, pageSize: 2 });
    const listPage2 = await fetchPublishedArticlesPage(CONFIG, { page: 2, pageSize: 2 });
    const listPage3 = await fetchPublishedArticlesPage(CONFIG, { page: 3, pageSize: 2 });
    const listIds = [...listPage1.items, ...listPage2.items, ...listPage3.items].map((a) => a.id);
    expect(listIds).toEqual(["a-05", "a-04", "a-03", "a-02", "a-01"]);
    expect(new Set(listIds).size).toBe(fixture.length);

    const homePage1 = await fetchHomeArticlesPage(CONFIG, { page: 1, pageSize: 2 });
    const homePage2 = await fetchHomeArticlesPage(CONFIG, { page: 2, pageSize: 2 });
    expect(homePage1.hero?.id).toBe("a-05");
    expect(homePage1.items.map((a) => a.id)).toEqual(["a-04", "a-03"]);
    expect(homePage2.items.map((a) => a.id)).toEqual(["a-02", "a-01"]);
    const homeIds = [homePage1.hero?.id, ...homePage1.items.map((a) => a.id), ...homePage2.items.map((a) => a.id)];
    expect(homeIds).toEqual(["a-05", "a-04", "a-03", "a-02", "a-01"]);
    expect(new Set(homeIds).size).toBe(fixture.length);

    for (const call of fetchMock.mock.calls) {
      const url = new URL(String(call[0]));
      expect(url.searchParams.get("sort")).toBe("-published_at,-id");
    }
  });

  it("homeEmptyListMessage: przy samym hero czytelny pusty stan inny niż przy zerze artykułów", () => {
    expect(homeEmptyListMessage(true)).toBe(
      "Brak kolejnych opublikowanych artykułów. Worker dopiero rozgrzewa kombajn."
    );
    expect(homeEmptyListMessage(false)).toBe("Brak opublikowanych artykułów. Worker dopiero rozgrzewa kombajn.");
    expect(homeEmptyListMessage(true)).not.toBe(homeEmptyListMessage(false));
  });
});

import { describe, expect, it, vi } from "vitest";
import { buildArticlePurgeUrls, purgeCloudflareUrls } from "./cf-cache.js";

describe("buildArticlePurgeUrls", () => {
  it("buduje URL artykułu, strony głównej, kategorii i /sitemap.xml z domyślnym siteUrl", () => {
    expect(
      buildArticlePurgeUrls({
        slug: "john-deere-9rx",
        categorySlug: "inteligentne-maszyny-i-drony",
      })
    ).toEqual([
      "https://kombain.pl/artykul/john-deere-9rx",
      "https://kombain.pl/",
      "https://kombain.pl/kategoria/inteligentne-maszyny-i-drony",
      "https://kombain.pl/sitemap.xml",
    ]);
  });

  it("usuwa końcowy ukośnik z siteUrl i pomija kategorię, gdy brak categorySlug", () => {
    expect(
      buildArticlePurgeUrls({
        siteUrl: "https://staging.kombain.pl///",
        slug: "nowy-dron",
        categorySlug: null,
      })
    ).toEqual([
      "https://staging.kombain.pl/artykul/nowy-dron",
      "https://staging.kombain.pl/",
      "https://staging.kombain.pl/sitemap.xml",
    ]);
  });

  it("puste siteUrl wraca do https://kombain.pl, a brak slug zostawia stronę główną, kategorię i /sitemap.xml", () => {
    expect(
      buildArticlePurgeUrls({
        siteUrl: "   ",
        slug: "  ",
        categorySlug: "agroenergetyka",
      })
    ).toEqual([
      "https://kombain.pl/",
      "https://kombain.pl/kategoria/agroenergetyka",
      "https://kombain.pl/sitemap.xml",
    ]);
  });

  it.each([
    ["javascript:alert(1)"],
    ["ftp://kombain.pl"],
    ["https://user:pass@kombain.pl"],
    ["http://onlyuser@staging.kombain.pl"],
    ["not-a-valid-url"],
  ])("DR-15: nieprawidłowe siteUrl (%s) wraca bezpiecznie do https://kombain.pl", (badSiteUrl) => {
    expect(
      buildArticlePurgeUrls({
        siteUrl: badSiteUrl,
        slug: "nowy-ciagnik",
        categorySlug: "agroenergetyka",
      })
    ).toEqual([
      "https://kombain.pl/artykul/nowy-ciagnik",
      "https://kombain.pl/",
      "https://kombain.pl/kategoria/agroenergetyka",
      "https://kombain.pl/sitemap.xml",
    ]);
  });

  it("DR-15: dopuszcza poprawny protokół http: bez credentials i usuwa query/hash", () => {
    expect(
      buildArticlePurgeUrls({
        siteUrl: "http://localhost:4321/preview/?x=1#top",
        slug: "test-slug",
      })
    ).toEqual([
      "http://localhost:4321/preview/artykul/test-slug",
      "http://localhost:4321/preview/",
      "http://localhost:4321/preview/sitemap.xml",
    ]);
  });
});

describe("purgeCloudflareUrls", () => {
  const URLS = [
    "https://kombain.pl/artykul/john-deere-9rx",
    "https://kombain.pl/",
    "https://kombain.pl/kategoria/inteligentne-maszyny-i-drony",
  ];

  it("brak konfiguracji (brak zoneId lub apiToken) → 0 wywołań fetch i reason=not_configured", async () => {
    const fetchMock = vi.fn();

    await expect(
      purgeCloudflareUrls(URLS, { apiToken: "tok", fetchFn: fetchMock as unknown as typeof fetch })
    ).resolves.toEqual({
      attempted: false,
      purged: false,
      reason: "not_configured",
      urls: URLS,
    });

    await expect(
      purgeCloudflareUrls(URLS, { zoneId: "zone-1", fetchFn: fetchMock as unknown as typeof fetch })
    ).resolves.toEqual({
      attempted: false,
      purged: false,
      reason: "not_configured",
      urls: URLS,
    });

    await expect(
      purgeCloudflareUrls(URLS, { zoneId: "   ", apiToken: "   ", fetchFn: fetchMock as unknown as typeof fetch })
    ).resolves.toEqual({
      attempted: false,
      purged: false,
      reason: "not_configured",
      urls: URLS,
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sukces HTTP 200 z { success: true } wysyła poprawny POST i zwraca purged=true", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ success: true, errors: [], messages: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const res = await purgeCloudflareUrls([...URLS, URLS[0]!], {
      zoneId: "zone_abc/123",
      apiToken: "cf-secret-token-xyz",
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    expect(res).toEqual({
      attempted: true,
      purged: true,
      urls: URLS,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("https://api.cloudflare.com/client/v4/zones/zone_abc%2F123/purge_cache");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      Authorization: "Bearer cf-secret-token-xyz",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(init.body))).toEqual({ files: URLS });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("fail-open przy HTTP 403/500 bez wycieku CF_CACHE_PURGE_TOKEN w reason", async () => {
    const token = "cf-super-secret-token-999";

    const fetch403 = vi.fn(async () =>
      new Response(
        JSON.stringify({
          success: false,
          errors: [{ code: 10000, message: `Authentication error for ${token}` }],
        }),
        { status: 403, headers: { "Content-Type": "application/json" } }
      )
    );
    const res403 = await purgeCloudflareUrls(URLS, {
      zoneId: "zone-1",
      apiToken: token,
      fetchFn: fetch403 as unknown as typeof fetch,
    });
    expect(res403.attempted).toBe(true);
    expect(res403.purged).toBe(false);
    expect(res403.reason).toContain("http_403");
    expect(res403.reason).not.toContain(token);
    expect(res403.reason).toContain("[redacted]");

    const fetch500 = vi.fn(async () => new Response("<html>500 Internal Server Error</html>", { status: 500 }));
    const res500 = await purgeCloudflareUrls(URLS, {
      zoneId: "zone-1",
      apiToken: token,
      fetchFn: fetch500 as unknown as typeof fetch,
    });
    expect(res500).toEqual({
      attempted: true,
      purged: false,
      reason: "http_500",
      urls: URLS,
    });
  });

  it("fail-open przy HTTP 200 z { success: false } oraz przy nieparsowalnym JSON", async () => {
    const token = "cf-token-abc+123/xyz";
    const fetchFalse = vi.fn(async () =>
      new Response(
        JSON.stringify({
          success: false,
          errors: [{ code: 1095, message: `Invalid purge token ${encodeURIComponent(token)}` }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    const resFalse = await purgeCloudflareUrls(URLS, {
      zoneId: "zone-1",
      apiToken: token,
      fetchFn: fetchFalse as unknown as typeof fetch,
    });
    expect(resFalse.attempted).toBe(true);
    expect(resFalse.purged).toBe(false);
    expect(resFalse.reason).toContain("cloudflare_error");
    expect(resFalse.reason).not.toContain(token);
    expect(resFalse.reason).not.toContain(encodeURIComponent(token));

    const fetchBadJson = vi.fn(async () => new Response("not-json", { status: 200 }));
    const resBadJson = await purgeCloudflareUrls(URLS, {
      zoneId: "zone-1",
      apiToken: token,
      fetchFn: fetchBadJson as unknown as typeof fetch,
    });
    expect(resBadJson).toEqual({
      attempted: true,
      purged: false,
      reason: "invalid_json_response",
      urls: URLS,
    });
  });

  it("fail-open przy błędzie sieci i nie wycieka tokenu ani nagłówka Bearer", async () => {
    const token = "cf-net-secret-token";
    const fetchNetErr = vi.fn(async () => {
      throw new Error(`ECONNRESET while sending Authorization: Bearer ${token} and raw=${token}`);
    });

    const res = await purgeCloudflareUrls(URLS, {
      zoneId: "zone-1",
      apiToken: token,
      fetchFn: fetchNetErr as unknown as typeof fetch,
    });

    expect(res.attempted).toBe(true);
    expect(res.purged).toBe(false);
    expect(res.reason).toBeDefined();
    expect(res.reason).not.toContain(token);
    expect(res.reason).toContain("[redacted]");
  });

  it("fail-open przy timeoucie AbortController", async () => {
    const fetchSlow = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const abortErr = new Error("The operation was aborted");
            abortErr.name = "AbortError";
            reject(abortErr);
          });
        })
    );

    const res = await purgeCloudflareUrls(URLS, {
      zoneId: "zone-1",
      apiToken: "cf-timeout-token",
      timeoutMs: 25,
      fetchFn: fetchSlow as unknown as typeof fetch,
    });

    expect(res).toEqual({
      attempted: true,
      purged: false,
      reason: "timeout_25ms",
      urls: URLS,
    });
  });
});

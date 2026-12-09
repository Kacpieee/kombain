import { describe, expect, it } from "vitest";
import {
  createScrapingAntProvider,
  fetchHtmlWithFallbacks,
  isBlockedResponse,
  redactApiKey,
  type HtmlFetchProvider,
  type HttpResponse,
} from "./html-fetcher.js";

const ok = (html: string): HttpResponse => ({ status: 200, html });

function provider(name: string, impl: () => Promise<HttpResponse>, available = true): HtmlFetchProvider {
  return { name, isAvailable: () => available, fetch: impl };
}

describe("fetchHtmlWithFallbacks — direct-first", () => {
  it("direct 200 zwraca HTML bez wołania fallbacku", async () => {
    let fallbackCalls = 0;
    const result = await fetchHtmlWithFallbacks("https://example.com/a", {
      directFetch: async () => ok("<html>treść</html>"),
      providers: [
        provider("scrapingant", async () => {
          fallbackCalls += 1;
          return ok("<html>fallback</html>");
        }),
      ],
    });

    expect(result).toMatchObject({ ok: true, via: "direct", status: 200 });
    expect(fallbackCalls).toBe(0);
  });

  it("direct 404 nie uruchamia płatnego fallbacku", async () => {
    let fallbackCalls = 0;
    const result = await fetchHtmlWithFallbacks("https://example.com/a", {
      directFetch: async () => ({ status: 404, html: "<html>brak</html>" }),
      providers: [
        provider("scrapingant", async () => {
          fallbackCalls += 1;
          return ok("<html>fallback</html>");
        }),
      ],
    });

    expect(result).toEqual({ ok: false, error: "HTTP 404", via: "direct" });
    expect(fallbackCalls).toBe(0);
  });

  it.each([403, 429, 503])("direct %i idzie w provider #1", async (status) => {
    const result = await fetchHtmlWithFallbacks("https://example.com/a", {
      directFetch: async () => ({ status, html: "Forbidden" }),
      providers: [provider("scrapingant", async () => ok("<html>fallback</html>"))],
    });

    expect(result).toMatchObject({ ok: true, via: "scrapingant" });
  });

  it("ściana Cloudflare przy 200 też kieruje do providera", async () => {
    const result = await fetchHtmlWithFallbacks("https://example.com/a", {
      directFetch: async () => ok("<html><body>Just a moment...</body></html>"),
      providers: [provider("scrapingant", async () => ok("<html>treść</html>"))],
    });

    expect(result).toMatchObject({ ok: true, via: "scrapingant" });
  });

  it("forceFallback pomija direct", async () => {
    let directCalls = 0;
    const result = await fetchHtmlWithFallbacks("https://example.com/a", {
      forceFallback: true,
      directFetch: async () => {
        directCalls += 1;
        return ok("<html>direct</html>");
      },
      providers: [provider("scrapingant", async () => ok("<html>fallback</html>"))],
    });

    expect(directCalls).toBe(0);
    expect(result).toMatchObject({ ok: true, via: "scrapingant" });
  });
});

describe("fetchHtmlWithFallbacks — łańcuch providerów", () => {
  it("fail providera #1 przechodzi do providera #2", async () => {
    const result = await fetchHtmlWithFallbacks("https://example.com/a", {
      directFetch: async () => ({ status: 403, html: "" }),
      providers: [
        provider("scrapingant", async () => ({ status: 502, html: "Bad gateway" })),
        provider("darmowy-dostawca", async () => ok("<html>treść</html>")),
      ],
    });

    expect(result).toMatchObject({ ok: true, via: "darmowy-dostawca" });
  });

  it("niedostępny provider jest pomijany w łańcuchu", async () => {
    const result = await fetchHtmlWithFallbacks("https://example.com/a", {
      directFetch: async () => ({ status: 429, html: "" }),
      providers: [
        provider("scrapingant", async () => ok("<html>nie</html>"), false),
        provider("darmowy-dostawca", async () => ok("<html>treść</html>")),
      ],
    });

    expect(result).toMatchObject({ ok: true, via: "darmowy-dostawca" });
  });

  it("wszystkie providery padają → error z ostatnim powodem", async () => {
    const result = await fetchHtmlWithFallbacks("https://example.com/a", {
      directFetch: async () => ({ status: 403, html: "" }),
      providers: [
        provider("scrapingant", async () => ({ status: 502, html: "Bad gateway" })),
        provider("darmowy-dostawca", async () => {
          throw new Error("ECONNRESET");
        }),
      ],
    });

    expect(result).toMatchObject({ ok: false, via: "darmowy-dostawca" });
    if (!result.ok) expect(result.error).toContain("ECONNRESET");
  });

  it("provider, który sam zwraca ścianę CF, nie jest sukcesem", async () => {
    const result = await fetchHtmlWithFallbacks("https://example.com/a", {
      directFetch: async () => ({ status: 403, html: "" }),
      providers: [provider("scrapingant", async () => ok("<html><title>Just a moment...</title></html>"))],
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("zablokowana");
  });

  it("brak dostępnych providerów → czytelny błąd (i via=null przy forceFallback)", async () => {
    const blocked = await fetchHtmlWithFallbacks("https://example.com/a", {
      directFetch: async () => ({ status: 429, html: "" }),
    });
    expect(blocked).toEqual({
      ok: false,
      error: "Brak dostępnego fallbacku HTML (ustaw SCRAPINGANT_API_KEY)",
      via: "direct",
    });

    const forced = await fetchHtmlWithFallbacks("https://example.com/a", { forceFallback: true });
    expect(forced).toEqual({
      ok: false,
      error: "Brak dostępnego fallbacku HTML (ustaw SCRAPINGANT_API_KEY)",
      via: null,
    });
  });
});

describe("createScrapingAntProvider", () => {
  it("isAvailable zależy od klucza API", () => {
    expect(createScrapingAntProvider({ apiKey: "key" }).isAvailable()).toBe(true);
    expect(createScrapingAntProvider({ apiKey: "" }).isAvailable()).toBe(false);
    expect(createScrapingAntProvider().isAvailable()).toBe(false);
  });

  it("concurrency: 1 serializuje wywołania", async () => {
    let active = 0;
    let maxActive = 0;
    const providerInstance = createScrapingAntProvider({
      apiKey: "key",
      concurrency: 1,
      fetchImpl: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return ok("<html>ok</html>");
      },
    });

    await Promise.all([1, 2, 3, 4].map(() => providerInstance.fetch("https://example.com/a")));
    expect(maxActive).toBe(1);
  });

  it("concurrency jest twardo ograniczona do 2", async () => {
    let active = 0;
    let maxActive = 0;
    const providerInstance = createScrapingAntProvider({
      apiKey: "key",
      concurrency: 99,
      fetchImpl: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return ok("<html>ok</html>");
      },
    });

    await Promise.all([1, 2, 3, 4, 5].map(() => providerInstance.fetch("https://example.com/a")));
    expect(maxActive).toBeLessThanOrEqual(2);
  });

  it("redaguje klucz API (raw i URL-encoded) w błędzie", async () => {
    const key = "sekret/+klucz";
    const providerInstance = createScrapingAntProvider({
      apiKey: key,
      fetchImpl: async (url) => {
        throw new Error(`HTTP 401 dla ${url}?x-api-key=${key} (${encodeURIComponent(key)})`);
      },
    });

    await expect(providerInstance.fetch("https://example.com/a")).rejects.toThrow(/\[redacted\]/);
    await expect(providerInstance.fetch("https://example.com/a")).rejects.not.toThrow(/sekret/);
  });
});

describe("redactApiKey", () => {
  it("maskuje klucz raw i po encodeURIComponent", () => {
    const key = "a b/c";
    const text = redactApiKey(`x=${key} y=${encodeURIComponent(key)}`, key);
    expect(text).not.toContain("a b/c");
    expect(text).not.toContain(encodeURIComponent(key));
    expect(text).toContain("[redacted]");
  });
});

describe("isBlockedResponse", () => {
  it("rozpoznaje 403/429/503 i markery Cloudflare", () => {
    expect(isBlockedResponse(403, "")).toBe(true);
    expect(isBlockedResponse(429, "")).toBe(true);
    expect(isBlockedResponse(503, "")).toBe(true);
    expect(isBlockedResponse(200, "Please verify you are human")).toBe(true);
    expect(isBlockedResponse(200, "<p>Normalna strona</p>")).toBe(false);
  });
});

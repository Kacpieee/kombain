import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { normalizeUrl } from "./ingestion.js";
import {
  createScrapingAntProvider,
  fetchHtmlWithFallbacks,
  isBlockedResponse,
  redactApiKey,
} from "./html-fetcher.js";
import type { HtmlFetchProvider, HttpResponse } from "./html-fetcher.js";

export { buildScrapingAntUrl, isBlockedResponse } from "./html-fetcher.js";
export type { HttpResponse } from "./html-fetcher.js";

export const MIN_TEXT_LENGTH = 800;
export const REJECTION_REASON_SHORT = "Tekst zbyt krótki (<800 znaków)";

export interface ScraperDeps {
  /** Wstrzykiwane w testach; domyślnie fetch UA Chrome + timeout 10 s. */
  fetchDirect?: (url: string) => Promise<HttpResponse>;
  /** Wstrzykiwane w testach; domyślnie ScrapingAnt z kluczem i timeoutem 30 s. */
  fetchScrapingAnt?: (url: string) => Promise<HttpResponse>;
  scrapingAntKey?: string;
  scrapingAntEndpoint?: string;
  /** Rozszerzalny łańcuch fallbacków (nadpisuje `fetchScrapingAnt`/klucz). */
  providers?: HtmlFetchProvider[];
  scrapingAntConcurrency?: number;
}

export interface ScrapedArticle {
  sourceUrl: string;
  title: string;
  text: string;
  contentHtml: string;
  ogImage: string | null;
  charCount: number;
  fetchedVia: string | null;
}

export type ScrapeOutcome =
  | { status: "ok"; article: ScrapedArticle }
  | {
      status: "rejected";
      sourceUrl: string;
      title: string;
      reason: string;
      charCount: number;
      text: string;
      fetchedVia: string | null;
    }
  | { status: "error"; sourceUrl: string; error: string; fetchedVia: string | null };

/** og:image (meta), a gdy brak — pierwszy obraz z artykułu; zawsze rozwiązywany do absolutu. */
export function extractOgImage(html: string, baseUrl: string): string | null {
  const { document } = parseHTML(html);

  const meta =
    document.querySelector('meta[property="og:image"]') ??
    document.querySelector('meta[name="og:image"]') ??
    document.querySelector('meta[property="twitter:image"]');
  const metaContent = meta?.getAttribute("content")?.trim();
  if (metaContent) return normalizeUrl(metaContent, baseUrl);

  const image = document.querySelector("article img");
  const raw = image?.getAttribute("src") ?? image?.getAttribute("data-src") ?? image?.getAttribute("data-original");
  const src = raw?.trim();
  return src ? normalizeUrl(src, baseUrl) : null;
}

/**
 * Smart fetch + ekstrakcja (Dokumentacja §4 KROK 2):
 * bezpośredni fetch → fallback ScrapingAnt przy blokadzie → Readability → twardy filtr 800.
 */
export async function scrapeArticle(sourceUrl: string, deps: ScraperDeps = {}): Promise<ScrapeOutcome> {
  const key = deps.scrapingAntKey ?? process.env.SCRAPINGANT_API_KEY ?? "";
  const providers = deps.providers ?? defaultProviders(deps, key);
  let via: string | null = null;

  try {
    const fetched = await fetchHtmlWithFallbacks(sourceUrl, {
      ...(deps.fetchDirect ? { directFetch: deps.fetchDirect } : {}),
      providers,
    });
    via = fetched.via;

    if (!fetched.ok) {
      return { status: "error", sourceUrl, error: redactApiKey(fetched.error, key), fetchedVia: via };
    }

    return extractArticle(sourceUrl, fetched.html, via);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: "error", sourceUrl, error: redactApiKey(message, key), fetchedVia: via };
  }
}

/** `providers` > `fetchScrapingAnt` > klucz z env/configu; brak klucza = brak fallbacku. */
function defaultProviders(deps: ScraperDeps, key: string): HtmlFetchProvider[] {
  if (deps.fetchScrapingAnt) {
    return [
      createScrapingAntProvider({
        apiKey: key,
        ...(deps.scrapingAntEndpoint ? { endpoint: deps.scrapingAntEndpoint } : {}),
        ...(deps.scrapingAntConcurrency !== undefined ? { concurrency: deps.scrapingAntConcurrency } : {}),
        fetchImpl: deps.fetchScrapingAnt,
      }),
    ];
  }
  if (!key) return [];
  return [
    createScrapingAntProvider({
      apiKey: key,
      ...(deps.scrapingAntEndpoint ? { endpoint: deps.scrapingAntEndpoint } : {}),
      ...(deps.scrapingAntConcurrency !== undefined ? { concurrency: deps.scrapingAntConcurrency } : {}),
    }),
  ];
}

function extractArticle(sourceUrl: string, html: string, via: string | null): ScrapeOutcome {
  const { document } = parseHTML(html);
  const article = new Readability(document as unknown as Document).parse();

  if (!article?.content || !article.textContent) {
    return { status: "error", sourceUrl, error: "Nie udało się wyekstrahować treści (Readability)", fetchedVia: via };
  }

  const text = article.textContent.replace(/\s+/g, " ").trim();
  const title = (article.title ?? "").replace(/\s+/g, " ").trim();
  const charCount = text.length;
  const ogImage = extractOgImage(html, sourceUrl);

  if (charCount < MIN_TEXT_LENGTH) {
    return { status: "rejected", sourceUrl, title, reason: REJECTION_REASON_SHORT, charCount, text, fetchedVia: via };
  }

  return {
    status: "ok",
    article: { sourceUrl, title, text, contentHtml: article.content, ogImage, charCount, fetchedVia: via },
  };
}

import * as cheerio from "cheerio";
import Parser from "rss-parser";
import {
  buildScrapingAntUrl,
  createScrapingAntProvider,
  fetchHtmlWithFallbacks,
  redactApiKey,
  type HtmlFetchProvider,
  type HttpResponse,
} from "./html-fetcher.js";
export { slugify } from "@kombain/db/slug";
export { buildScrapingAntUrl } from "./html-fetcher.js";

export const MAX_LINKS_PER_SOURCE = 15;
export const MAX_SNIPPET_LENGTH = 1000;
/** Data z przyszłości powyżej tej tolerancji = śmieć z feedu (null). */
export const MAX_FUTURE_DRIFT_MS = 24 * 60 * 60_000;

const CHROME_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

export type SourceKind = "rss" | "scraper";

export interface SourceForIngestion {
  id: string;
  name: string;
  url: string;
  type: string;
  link_selector: string | null;
  /** Pola z tabeli `sources` (F4) — opcjonalne, żeby stare mocki testowe dalej działały. */
  priority?: number;
  language?: string;
  fetch_interval_minutes?: number;
  last_checked_at?: Date | string | null;
  consecutive_errors?: number;
}

export interface RawArticleCandidate {
  sourceId: string | null;
  originalTitle: string;
  sourceUrl: string;
  snippet?: string | null;
  pubDate?: string | null;
}

export interface IngestionDeps {
  /** Wstrzykiwane w testach; domyślnie fetch z UA Chrome i timeoutem 10 s (RSS). */
  fetchText?: (url: string) => Promise<string>;
  scrapingAntKey?: string;
  scrapingAntEndpoint?: string;
  /** Limit pozycji na źródło (max 15, AGENTS §2.1). */
  maxLinks?: number;
  /** Wstrzykiwane w testach: bezpośrednie pobranie HTML listy. */
  fetchDirect?: (url: string) => Promise<HttpResponse>;
  /** Rozszerzalny łańcuch fallbacków HTML (ScrapingAnt + przyszły 2. dostawca). */
  providers?: HtmlFetchProvider[];
  scrapingAntConcurrency?: number;
  now?: () => Date;
}

export interface IngestionResult {
  sourceId: string;
  type: SourceKind;
  candidates: RawArticleCandidate[];
  error: string | null;
  /** `"direct"` | `"scrapingant"` | nazwa innego providera | `null` (RSS / brak pobrania). */
  via?: string | null;
}

export class UnknownSourceTypeError extends Error {
  constructor(type: string) {
    super(`Nieznany typ źródła: ${type}`);
    this.name = "UnknownSourceTypeError";
  }
}

/** route-source: rss → parser, scraper → fetch HTML listy + cheerio. */
export function routeSource(source: { type: string }): SourceKind {
  if (source.type === "rss" || source.type === "scraper") return source.type;
  throw new UnknownSourceTypeError(source.type);
}

/**
 * Normalizacja URL: względny → bezwzględny, bez utm_ i fbclid/gclid, bez fragmentu.
 * `&amp;` jest rozkodowywane przed parsowaniem (typowy artefakt z HTML/RSS).
 */
export function normalizeUrl(href: string, baseUrl: string): string | null {
  const cleaned = href.replace(/&amp;/g, "&").trim();
  if (!cleaned) return null;

  try {
    const url = new URL(cleaned, baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;

    for (const key of [...url.searchParams.keys()]) {
      const lower = key.toLowerCase();
      if (/^utm_/i.test(key) || lower === "fbclid" || lower === "gclid") url.searchParams.delete(key);
    }
    url.hash = "";
    url.hostname = url.hostname.toLowerCase();
    return url.toString();
  } catch {
    return null;
  }
}

/** Data publikacji: ISO albo null (niepoprawna / z przyszłości > +24 h = śmieć). */
export function normalizePubDate(
  value: string | Date | null | undefined,
  now: () => Date = () => new Date()
): string | null {
  if (value === null || value === undefined) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  if (parsed.getTime() > now().getTime() + MAX_FUTURE_DRIFT_MS) return null;
  return parsed.toISOString();
}

/** Wyciąga linki z HTML listy (scraper): selektor z DB albo domyślne `a[href]`. */
export function extractLinks(
  html: string,
  source: SourceForIngestion,
  selector: string | null = source.link_selector,
  maxLinks: number = MAX_LINKS_PER_SOURCE,
  now: () => Date = () => new Date()
): RawArticleCandidate[] {
  const $ = cheerio.load(html);
  const query = selector && selector.trim() ? selector.trim() : "a[href]";
  const seen = new Set<string>();
  const candidates: RawArticleCandidate[] = [];

  $(query).each((_, element) => {
    const href = $(element).attr("href");
    if (!href) return;

    const raw = href.trim();
    if (!raw || raw.startsWith("#") || /^(javascript|mailto|tel):/i.test(raw)) return;

    const sourceUrl = normalizeUrl(raw, source.url);
    if (!sourceUrl || seen.has(sourceUrl)) return;

    const originalTitle = $(element).text().replace(/\s+/g, " ").trim();
    if (originalTitle.length < 3) return;

    // `time[datetime]` z najbliższego <article>/<li> — data publikacji pozycji listy.
    const container = $(element).closest("article, li");
    const scope = container.length > 0 ? container : $(element).parent();
    const datetime = scope.find("time[datetime]").first().attr("datetime");

    seen.add(sourceUrl);
    candidates.push({
      sourceId: source.id,
      originalTitle,
      sourceUrl,
      snippet: null,
      pubDate: normalizePubDate(datetime?.trim() || null, now),
    });
  });

  return candidates.slice(0, Math.min(maxLinks, MAX_LINKS_PER_SOURCE));
}

/**
 * Pobiera listę linków ze źródła. Błąd źródła nie przerywa runu — trafia do `error`.
 * Scraper: direct-fetch-first (bez klucza ScrapingAnt), fallback dopiero przy blokadzie lub SPA.
 */
export async function ingestSource(source: SourceForIngestion, deps: IngestionDeps = {}): Promise<IngestionResult> {
  const key = deps.scrapingAntKey ?? process.env.SCRAPINGANT_API_KEY ?? "";
  const now = deps.now ?? (() => new Date());
  let type: SourceKind = source.type === "scraper" ? "scraper" : "rss";

  try {
    type = routeSource(source);
    const base = { sourceId: source.id, type };

    if (type === "rss") {
      const fetchText = deps.fetchText ?? defaultFetchText;
      const xml = await fetchText(source.url);
      const feed = await new Parser().parseString(xml);
      if (!Array.isArray(feed.items)) throw new Error("Nieprawidłowy feed RSS");
      return { ...base, candidates: collectFeedItems(feed.items, source, deps.maxLinks, now), error: null, via: null };
    }

    const plan = resolveFetchPlan(deps);
    const request = plan.directFetch ? { directFetch: plan.directFetch } : {};
    const first = await fetchHtmlWithFallbacks(source.url, { ...request, providers: plan.providers });
    if (!first.ok) return { ...base, candidates: [], error: redactApiKey(first.error, key), via: first.via };

    let via = first.via;
    let candidates = extractLinks(first.html, source, source.link_selector, deps.maxLinks, now);

    // SPA: 200 z direct, ale zero linków w HTML → druga próba przez fallback (np. renderowany ScrapingAnt).
    if (candidates.length === 0 && first.via === "direct" && plan.providers.some((provider) => provider.isAvailable())) {
      const retry = await fetchHtmlWithFallbacks(source.url, { ...request, providers: plan.providers, forceFallback: true });
      if (retry.ok) {
        candidates = extractLinks(retry.html, source, source.link_selector, deps.maxLinks, now);
        via = retry.via;
      }
    }

    return { ...base, candidates, error: null, via };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { sourceId: source.id, type, candidates: [], error: redactApiKey(message, key), via: null };
  }
}

interface FetchPlan {
  directFetch?: (url: string) => Promise<HttpResponse>;
  providers: HtmlFetchProvider[];
}

/**
 * Plan pobrania HTML: `fetchDirect`/`providers` z deps mają pierwszeństwo (testy),
 * potem `fetchText` opakowany w direct + ScrapingAnt (ergonomia testów), na końcu domyślny fetch.
 */
function resolveFetchPlan(deps: IngestionDeps): FetchPlan {
  const key = deps.scrapingAntKey ?? process.env.SCRAPINGANT_API_KEY ?? "";
  const endpoint = deps.scrapingAntEndpoint;
  const concurrency = deps.scrapingAntConcurrency;
  const providerOptions = {
    apiKey: key,
    ...(endpoint ? { endpoint } : {}),
    ...(concurrency !== undefined ? { concurrency } : {}),
  };

  const directFetch = deps.fetchDirect ?? (deps.fetchText ? fetchTextAsDirect(deps.fetchText) : undefined);

  if (deps.providers) return { ...(directFetch ? { directFetch } : {}), providers: deps.providers };
  if (!key) return { ...(directFetch ? { directFetch } : {}), providers: [] };

  if (deps.fetchText) {
    const fetchText = deps.fetchText;
    return {
      ...(directFetch ? { directFetch } : {}),
      providers: [
        createScrapingAntProvider({
          ...providerOptions,
          fetchImpl: async (target) => ({ status: 200, html: await fetchText(buildScrapingAntUrl(target, key, endpoint)) }),
        }),
      ],
    };
  }

  return { ...(directFetch ? { directFetch } : {}), providers: [createScrapingAntProvider(providerOptions)] };
}

/** `fetchText` z testów jako directFetch: błąd z komunikatem `HTTP 4xx` staje się statusem odpowiedzi. */
function fetchTextAsDirect(fetchText: (url: string) => Promise<string>) {
  return async (url: string): Promise<HttpResponse> => {
    try {
      return { status: 200, html: await fetchText(url) };
    } catch (error) {
      const status = httpStatusFromMessage(error);
      if (status === null) throw error;
      return { status, html: "" };
    }
  };
}

function httpStatusFromMessage(error: unknown): number | null {
  const message = error instanceof Error ? error.message : String(error);
  const match = /HTTP\s+(\d{3})/i.exec(message);
  return match ? Number(match[1]) : null;
}

interface FeedItemLike {
  title?: string;
  link?: string;
  contentSnippet?: string;
  content?: string;
  /** rss-parser trzyma `<content:encoded>` pod osobnym kluczem (pełny HTML wpisu). */
  "content:encoded"?: string;
  summary?: string;
  isoDate?: string;
  pubDate?: string;
}

function collectFeedItems(
  items: FeedItemLike[],
  source: SourceForIngestion,
  maxLinks: number = MAX_LINKS_PER_SOURCE,
  now: () => Date = () => new Date()
): RawArticleCandidate[] {
  const limit = Math.min(maxLinks, MAX_LINKS_PER_SOURCE);
  const seen = new Set<string>();
  const candidates: RawArticleCandidate[] = [];

  for (const item of items) {
    const link = item.link?.trim();
    if (!link) continue;

    const sourceUrl = normalizeUrl(link, source.url);
    if (!sourceUrl || seen.has(sourceUrl)) continue;

    const originalTitle = (item.title ?? "").replace(/\s+/g, " ").trim();
    if (!originalTitle) continue;

    seen.add(sourceUrl);
    candidates.push({
      sourceId: source.id,
      originalTitle,
      sourceUrl,
      snippet: feedSnippet(item),
      pubDate: normalizePubDate(item.isoDate ?? item.pubDate ?? null, now),
    });
    if (candidates.length >= limit) break;
  }

  return candidates;
}

/**
 * Zajawka z RSS: pierwsze NIEPUSTE pole z `contentSnippet` / `content` / `content:encoded` / `summary`
 * (pusty string z feedu nie może zablokować fallbacku), HTML wyczyszczony, max 1000 znaków.
 */
function feedSnippet(item: FeedItemLike): string | null {
  for (const candidate of [item.contentSnippet, item.content, item["content:encoded"], item.summary]) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    const text = cheerio.load(candidate).text().replace(/\s+/g, " ").trim().slice(0, MAX_SNIPPET_LENGTH);
    if (text) return text;
  }
  return null;
}

async function defaultFetchText(url: string): Promise<string> {
  const response = await fetch(url, {
    headers: {
      "User-Agent": CHROME_UA,
      Accept: "application/rss+xml, application/xml, text/html;q=0.9, */*;q=0.8",
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    const safe = new URL(url);
    safe.search = "";
    throw new Error(`HTTP ${response.status} dla ${safe.toString()}`);
  }
  return response.text();
}

/** Wyciąga pierwszy poprawny obiekt/tablicę JSON, odpornie na fence i prozę wokół. */
export function parseSynthesisJson(raw: string): unknown {
  const trimmed = raw
    .trim()
    .replace(/^```[a-zA-Z]*\s*/, "")
    .replace(/```\s*$/, "")
    .trim();

  try {
    return JSON.parse(trimmed);
  } catch {
    const found = extractFirstJson(trimmed);
    if (found === undefined) throw new Error("Nie odnaleziono JSON w odpowiedzi LLM");
    return found;
  }
}

function extractFirstJson(text: string): unknown {
  for (let start = 0; start < text.length; start++) {
    const char = text[start];
    if (char !== "{" && char !== "[") continue;
    const candidate = sliceBalanced(text, start);
    if (candidate === null) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // to była klamra z prozy — szukaj dalej
    }
  }
  return undefined;
}

/** Zwraca domknięty fragment od `start` albo null, gdy klamra nigdy się nie zamyka. */
function sliceBalanced(text: string, start: number): string | null {
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === open) {
      depth++;
    } else if (char === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

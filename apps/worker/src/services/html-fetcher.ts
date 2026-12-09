import pLimit from "p-limit";

// Wspólna abstrakcja pobierania HTML: direct-fetch-first + rozszerzalny łańcuch płatnych/
// darmowych fallbacków. Zero twardego capu kredytów w PG — o koszcie decyduje kolejność
// i limiter współbieżności, więc przyszły 2. dostawca wystarczy dopisać jako `HtmlFetchProvider`.

const DIRECT_TIMEOUT_MS = 10_000;
const SCRAPINGANT_TIMEOUT_MS = 30_000;
const SCRAPINGANT_ENDPOINT = "https://api.scrapingant.com/v2/general";
export const CHROME_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const CLOUDFLARE_MARKERS = [
  "just a moment",
  "cf-browser-verification",
  "cf_chl_opt",
  "cf-challenge",
  "checking your browser",
  "enable javascript and cookies",
  "verify you are human",
  "attention required",
];

export interface HttpResponse {
  status: number;
  html: string;
}

/** Jedno ogniwo łańcucha fallbacków (ScrapingAnt, przyszły 2. dostawca, ...). */
export interface HtmlFetchProvider {
  name: string;
  isAvailable(): boolean;
  fetch(url: string): Promise<HttpResponse>;
}

export type FetchHtmlResult =
  | { ok: true; status: number; html: string; via: string }
  | { ok: false; error: string; via: string | null };

export interface FetchHtmlOptions {
  directFetch?: (url: string) => Promise<HttpResponse>;
  providers?: HtmlFetchProvider[];
  isBlocked?: (status: number, html: string) => boolean;
  /** SPA/diagnostyka: pomiń direct i od razu idź w fallbacki. */
  forceFallback?: boolean;
}

export interface ScrapingAntProviderOptions {
  apiKey?: string;
  endpoint?: string;
  concurrency?: number;
  /** Wstrzykiwane w testach: zero realnej sieci. */
  fetchImpl?: (url: string) => Promise<HttpResponse>;
}

/** 403/429/503 albo sygnatura Cloudflare = trzeba iść przez fallback. */
export function isBlockedResponse(status: number, html: string): boolean {
  if (status === 403 || status === 429 || status === 503) return true;
  const lower = html.toLowerCase();
  return CLOUDFLARE_MARKERS.some((marker) => lower.includes(marker));
}

export function buildScrapingAntUrl(targetUrl: string, apiKey: string, endpoint = SCRAPINGANT_ENDPOINT): string {
  const url = new URL(endpoint);
  url.searchParams.set("url", targetUrl);
  url.searchParams.set("x-api-key", apiKey);
  return url.toString();
}

export async function defaultDirectFetch(url: string): Promise<HttpResponse> {
  const response = await fetch(url, {
    headers: { "User-Agent": CHROME_UA, Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8" },
    redirect: "follow",
    signal: AbortSignal.timeout(DIRECT_TIMEOUT_MS),
  });
  return { status: response.status, html: await response.text() };
}

/** ScrapingAnt jako `HtmlFetchProvider`; współbieżność twardo w 1..2 (kredyty free planu). */
export function createScrapingAntProvider(options: ScrapingAntProviderOptions = {}): HtmlFetchProvider {
  const apiKey = options.apiKey ?? "";
  const endpoint = options.endpoint;
  const concurrency = Math.min(2, Math.max(1, options.concurrency ?? 1));
  const limit = pLimit(concurrency);

  return {
    name: "scrapingant",
    isAvailable: () => Boolean(apiKey),
    fetch: (url: string) =>
      limit(async () => {
        try {
          if (options.fetchImpl) return await options.fetchImpl(url);
          const response = await fetch(buildScrapingAntUrl(url, apiKey, endpoint), {
            headers: { "User-Agent": CHROME_UA, Accept: "text/html,*/*;q=0.8" },
            signal: AbortSignal.timeout(SCRAPINGANT_TIMEOUT_MS),
          });
          return { status: response.status, html: await response.text() };
        } catch (error) {
          throw new Error(redactApiKey(message(error), apiKey));
        }
      }),
  };
}

/**
 * Pobranie HTML: direct → (blokada | forceFallback) → łańcuch providerów.
 * Non-2xx bez sygnatury blokady (404/410/500) NIE uruchamia płatnych fallbacków;
 * wyjątek sieci z `directFetch` leci do wołającego (tam redakcja i decyzja o błędzie źródła).
 */
export async function fetchHtmlWithFallbacks(url: string, options: FetchHtmlOptions = {}): Promise<FetchHtmlResult> {
  const isBlocked = options.isBlocked ?? isBlockedResponse;
  const available = (options.providers ?? []).filter((provider) => provider.isAvailable());

  let blocked = options.forceFallback === true;

  if (!blocked) {
    const directFetch = options.directFetch ?? defaultDirectFetch;
    const response = await directFetch(url);
    if (response.status >= 200 && response.status < 300 && !isBlocked(response.status, response.html)) {
      return { ok: true, status: response.status, html: response.html, via: "direct" };
    }
    if (!isBlocked(response.status, response.html)) {
      return { ok: false, error: `HTTP ${response.status}`, via: "direct" };
    }
    blocked = true;
  }

  if (available.length === 0) {
    return {
      ok: false,
      error: "Brak dostępnego fallbacku HTML (ustaw SCRAPINGANT_API_KEY)",
      via: options.forceFallback === true ? null : "direct",
    };
  }

  let lastError = "";
  let lastVia: string = available[0]!.name;

  for (const provider of available) {
    lastVia = provider.name;
    try {
      const response = await provider.fetch(url);
      if (response.status >= 200 && response.status < 300 && response.html && !isBlocked(response.status, response.html)) {
        return { ok: true, status: response.status, html: response.html, via: provider.name };
      }
      if (isBlocked(response.status, response.html)) {
        lastError = `Strona nadal zablokowana po fallbacku (${provider.name} / Cloudflare)`;
      } else if (!response.html) {
        lastError = `${provider.name}: pusta odpowiedź HTML`;
      } else {
        lastError = `${provider.name}: HTTP ${response.status}`;
      }
    } catch (error) {
      lastError = `${provider.name}: ${message(error)}`;
    }
  }

  return { ok: false, error: lastError, via: lastVia };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Klucz API (raw i URL-encoded) nigdy nie może trafić do logów JSONL. */
export function redactApiKey(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join("[redacted]").split(encodeURIComponent(secret)).join("[redacted]");
}

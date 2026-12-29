import { redactText } from "./notify.js";

export const DEFAULT_PUBLIC_SITE_URL = "https://kombain.pl";
export const DEFAULT_CF_PURGE_TIMEOUT_MS = 8_000;
const MAX_REASON_LENGTH = 200;

export interface BuildArticlePurgeUrlsInput {
  siteUrl?: string;
  slug?: string | null;
  categorySlug?: string | null;
}

export interface PurgeCloudflareUrlsOptions {
  zoneId?: string;
  apiToken?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export interface PurgeCloudflareResult {
  attempted: boolean;
  purged: boolean;
  reason?: string;
  urls: string[];
}

function normalizeSiteUrl(siteUrl?: string): string {
  const trimmed = siteUrl?.trim() ?? "";
  if (!trimmed) return DEFAULT_PUBLIC_SITE_URL;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return DEFAULT_PUBLIC_SITE_URL;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return DEFAULT_PUBLIC_SITE_URL;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return DEFAULT_PUBLIC_SITE_URL;
  }
  const stripped = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  return stripped.length > 0 ? stripped : DEFAULT_PUBLIC_SITE_URL;
}

function normalizeSlugSegment(raw?: string | null): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/^\/+|\/+$/g, "");
}

/**
 * Buduje deduplikowaną listę publicznych URL-i artykułu do wyczyszczenia w cache Cloudflare:
 * `${siteUrl}/artykul/${slug}`, `${siteUrl}/`, (jeśli podano) `${siteUrl}/kategoria/${categorySlug}` oraz `${siteUrl}/sitemap.xml`.
 */
export function buildArticlePurgeUrls(input: BuildArticlePurgeUrlsInput): string[] {
  const baseUrl = normalizeSiteUrl(input.siteUrl);
  const slug = normalizeSlugSegment(input.slug);
  const categorySlug = normalizeSlugSegment(input.categorySlug);

  const urls = new Set<string>();
  if (slug) {
    urls.add(`${baseUrl}/artykul/${encodeURIComponent(slug)}`);
  }
  urls.add(`${baseUrl}/`);
  if (categorySlug) {
    urls.add(`${baseUrl}/kategoria/${encodeURIComponent(categorySlug)}`);
  }
  urls.add(`${baseUrl}/sitemap.xml`);
  return [...urls];
}

function sanitizePurgeReason(raw: string, apiToken: string): string {
  const redactedToken = redactText(raw, apiToken ? [apiToken] : []);
  const redactedBearer = redactedToken.replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
  const normalized = redactedBearer
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (normalized || "purge_failed").slice(0, MAX_REASON_LENGTH);
}

function extractCloudflareErrors(data: unknown): string {
  if (!data || typeof data !== "object") return "";
  const errors = (data as { errors?: unknown }).errors;
  if (!Array.isArray(errors) || errors.length === 0) return "";
  const parts: string[] = [];
  for (const entry of errors.slice(0, 2)) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as { code?: unknown; message?: unknown };
    const code = typeof rec.code === "number" || typeof rec.code === "string" ? String(rec.code) : "";
    const message = typeof rec.message === "string" ? rec.message.trim() : "";
    if (code && message) parts.push(`${code} ${message}`);
    else if (message) parts.push(message);
    else if (code) parts.push(code);
  }
  return parts.join("; ");
}

async function readCloudflareErrorDetail(response: Response): Promise<string> {
  try {
    const text = typeof response.text === "function" ? await response.text() : "";
    if (!text.trim()) return "";
    try {
      const parsed = JSON.parse(text) as unknown;
      return extractCloudflareErrors(parsed);
    } catch {
      return "";
    }
  } catch {
    return "";
  }
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

/**
 * Opcjonalny, fail-open URL Cache Purge w Cloudflare (POST /zones/:zone/purge_cache).
 * Nigdy nie rzuca wyjątku i nigdy nie zwraca sekretu `apiToken` w `reason`.
 */
export async function purgeCloudflareUrls(
  urls: string[],
  opts: PurgeCloudflareUrlsOptions = {}
): Promise<PurgeCloudflareResult> {
  const cleanUrls = [...new Set(urls.map((u) => u.trim()).filter((u) => u.length > 0))];
  const zoneId = opts.zoneId?.trim() ?? "";
  const apiToken = opts.apiToken?.trim() ?? "";

  if (!zoneId || !apiToken) {
    return {
      attempted: false,
      purged: false,
      reason: "not_configured",
      urls: cleanUrls,
    };
  }

  if (cleanUrls.length === 0) {
    return {
      attempted: false,
      purged: false,
      reason: "no_urls",
      urls: cleanUrls,
    };
  }

  if (/[\r\n]/.test(apiToken)) {
    return {
      attempted: false,
      purged: false,
      reason: "invalid_token",
      urls: cleanUrls,
    };
  }

  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_CF_PURGE_TIMEOUT_MS;
  const endpoint = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/purge_cache`;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ files: cleanUrls }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const detail = await readCloudflareErrorDetail(response);
      const rawReason = detail ? `http_${response.status}: ${detail}` : `http_${response.status}`;
      return {
        attempted: true,
        purged: false,
        reason: sanitizePurgeReason(rawReason, apiToken),
        urls: cleanUrls,
      };
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      return {
        attempted: true,
        purged: false,
        reason: "invalid_json_response",
        urls: cleanUrls,
      };
    }

    if (parsed && typeof parsed === "object" && (parsed as { success?: unknown }).success === true) {
      return {
        attempted: true,
        purged: true,
        urls: cleanUrls,
      };
    }

    const cfErr = extractCloudflareErrors(parsed);
    const rawReason = cfErr ? `cloudflare_error: ${cfErr}` : "cloudflare_success_false";
    return {
      attempted: true,
      purged: false,
      reason: sanitizePurgeReason(rawReason, apiToken),
      urls: cleanUrls,
    };
  } catch (error) {
    if (timedOut || isAbortError(error)) {
      return {
        attempted: true,
        purged: false,
        reason: `timeout_${timeoutMs}ms`,
        urls: cleanUrls,
      };
    }
    const rawMessage = error instanceof Error ? error.message || error.name : String(error);
    return {
      attempted: true,
      purged: false,
      reason: sanitizePurgeReason(rawMessage || "network_error", apiToken),
      urls: cleanUrls,
    };
  } finally {
    clearTimeout(timer);
  }
}

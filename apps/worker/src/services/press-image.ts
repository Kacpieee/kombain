import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import sharp from "sharp";

export const MAX_PRESS_IMAGE_BYTES = 25 * 1024 * 1024;
export const PRESS_IMAGE_TIMEOUT_MS = 15_000;
export const PRESS_IMAGE_MAX_REDIRECTS = 3;
export const PRESS_IMAGE_LIMIT_INPUT_PIXELS = 50_000_000;
export const PRESS_IMAGE_MIN_WIDTH = 800;
export const PRESS_IMAGE_MIN_HEIGHT = 450;
export const PRESS_IMAGE_MAX_WIDTH = 1200;
export const PRESS_IMAGE_MIN_ASPECT_RATIO = 1.1;
export const PRESS_IMAGE_MAX_ASPECT_RATIO = 2.6;

export const ALLOWED_PRESS_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/avif",
]);

const ALLOWED_SHARP_FORMATS: ReadonlySet<string> = new Set(["jpeg", "png", "webp", "avif"]);
const ADAPTIVE_WEBP_QUALITY_INITIAL = 80;
const ADAPTIVE_WEBP_QUALITY_MEDIUM = 72;
const ADAPTIVE_WEBP_QUALITY_LOW = 64;
const ADAPTIVE_WEBP_THRESHOLD_MEDIUM_BYTES = 150 * 1024;
const ADAPTIVE_WEBP_THRESHOLD_LOW_BYTES = 200 * 1024;
const ADAPTIVE_WEBP_EFFORT = 4;

export interface DnsLookupAddress {
  address: string;
  family?: number;
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true }
) => Promise<DnsLookupAddress[]>;

export interface ValidatePressImageUrlOptions {
  lookup?: DnsLookupFn;
}

export interface FetchExternalImageOptions {
  fetchImpl?: typeof fetch;
  lookup?: DnsLookupFn;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
}

export interface OptimizedPressImage {
  buffer: Buffer;
  width: number;
  height: number;
  bytes: number;
  quality: number;
  contentHash8: string;
}

const defaultDnsLookup: DnsLookupFn = async (hostname, options) => {
  return dnsLookup(hostname, options);
};

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isPrivateOrReservedIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (private / Docker bridges)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 (multicast) + 240.0.0.0/4 (reserved/broadcast)
  return false;
}

function parseIpv6Groups(rawIp: string): number[] | null {
  let ip = rawIp.toLowerCase();
  if (!ip || !ip.includes(":")) return null;
  if (ip.includes("%")) return null;

  // Obsługa końcówki IPv4 w zapisie kropkowym (np. ::ffff:127.0.0.1).
  if (ip.includes(".")) {
    const lastColon = ip.lastIndexOf(":");
    if (lastColon === -1) return null;
    const ipv4Part = ip.slice(lastColon + 1);
    const octets = parseIpv4Octets(ipv4Part);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (side === "") return [];
    const tokens = side.split(":");
    const values: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      values.push(parseInt(token, 16));
    }
    return values;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(doubleColonParts[0]!);
  const right = parseSide(doubleColonParts[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Zwraca `true` dla każdego niepublicznego/zarezerwowanego IPv4/IPv6 oraz
 * dla nierozpoznanego formatu (fail-closed).
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  if (typeof rawIp !== "string") return true;
  let ip = rawIp.trim();
  if (ip.startsWith("[") && ip.endsWith("]")) {
    ip = ip.slice(1, -1).trim();
  }
  if (!ip || ip.includes("%")) return true;

  const ipv4 = parseIpv4Octets(ip);
  if (ipv4) {
    return isPrivateOrReservedIpv4Octets(ipv4[0], ipv4[1], ipv4[2], ipv4[3]);
  }

  const g = parseIpv6Groups(ip);
  if (!g) return true; // Fail-closed przy nierozpoznanym formacie.

  // :: (unspecified) i ::1 (loopback)
  const firstSevenZero =
    g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0;
  if (firstSevenZero && (g[7] === 0 || g[7] === 1)) return true;

  // ::ffff:0:0/96 (IPv4-mapped IPv6 — zarówno kropkowe, jak i szesnastkowe)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    const a = (g[6]! >>> 8) & 0xff;
    const b = g[6]! & 0xff;
    const c = (g[7]! >>> 8) & 0xff;
    const d = g[7]! & 0xff;
    return isPrivateOrReservedIpv4Octets(a, b, c, d);
  }

  // ::/96 (deprecated IPv4-compatible)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return true;

  // 64:ff9b::/96 (NAT64 well-known prefix — zweryfikuj wbudowane IPv4)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    const a = (g[6]! >>> 8) & 0xff;
    const b = g[6]! & 0xff;
    const c = (g[7]! >>> 8) & 0xff;
    const d = g[7]! & 0xff;
    return isPrivateOrReservedIpv4Octets(a, b, c, d);
  }

  // fc00::/7 (Unique Local Address)
  if ((g[0]! & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-local)
  if ((g[0]! & 0xffc0) === 0xfe80) return true;
  // fec0::/10 (deprecated site-local)
  if ((g[0]! & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (Multicast)
  if ((g[0]! & 0xff00) === 0xff00) return true;
  // 2001:db8::/32 (Documentation)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  // 100::/64 (Discard-Only)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;

  return false;
}

/**
 * Walidacja URL zewnętrznego zdjęcia prasowego: wyłącznie `https:`, brak credentials,
 * wyłącznie domyślny port `443`, weryfikacja literalnych IP i wszystkich rekordów DNS (fail-closed).
 */
export async function validatePressImageUrl(
  rawUrl: string,
  opts: ValidatePressImageUrlOptions = {}
): Promise<URL> {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new Error("URL obrazu nie może być pusty");
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Nieprawidłowy format URL obrazu");
  }

  if (parsed.protocol !== "https:") {
    throw new Error(`Niedozwolony protokół URL obrazu: ${parsed.protocol} (wymagany https:)`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("URL obrazu nie może zawierać danych uwierzytelniających");
  }
  if (parsed.port !== "" && parsed.port !== "443") {
    throw new Error(`Niedozwolony port w URL obrazu: ${parsed.port} (dozwolony wyłącznie 443)`);
  }

  const rawHost = parsed.hostname.trim();
  if (!rawHost) {
    throw new Error("URL obrazu musi zawierać host");
  }

  const isBracketedIpv6 = rawHost.startsWith("[") && rawHost.endsWith("]");
  const host = isBracketedIpv6 ? rawHost.slice(1, -1) : rawHost;
  const hostLower = host.toLowerCase();

  if (hostLower === "localhost" || hostLower.endsWith(".localhost")) {
    throw new Error("Zablokowany host obrazu (SSRF: localhost)");
  }

  if (isBracketedIpv6 || isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error(`Zablokowany adres IP obrazu (SSRF): ${host}`);
    }
    return parsed;
  }

  const lookup = opts.lookup ?? defaultDnsLookup;
  let records: DnsLookupAddress[];
  try {
    records = await lookup(host, { all: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Błąd rozwiązywania DNS dla hosta ${host}: ${detail}`);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`Brak rekordów DNS dla hosta ${host} (fail-closed)`);
  }

  for (const record of records) {
    if (!record || typeof record.address !== "string" || isPrivateOrReservedIp(record.address)) {
      throw new Error(`Zablokowany adres IP z DNS dla ${host} (SSRF): ${record?.address ?? "(brak)"}`);
    }
  }

  return parsed;
}

function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

/**
 * Streamingowe pobieranie obrazu wyłącznie w pamięci RAM (zero plików tymczasowych).
 * Ręczna pętla przekierowań z pełną walidacją SSRF/DNS na każdym hopie,
 * wspólny deadline `AbortController`, ścisła kontrola `Content-Type` i limit bajtów chunk-by-chunk.
 */
export async function fetchExternalImageBuffer(
  rawUrl: string,
  opts: FetchExternalImageOptions = {}
): Promise<Buffer> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? PRESS_IMAGE_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? MAX_PRESS_IMAGE_BYTES;
  const maxRedirects = opts.maxRedirects ?? PRESS_IMAGE_MAX_REDIRECTS;

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`Timeout pobierania obrazu (${timeoutMs}ms)`, "AbortError"));
  }, timeoutMs);

  try {
    let currentUrl = (await validatePressImageUrl(rawUrl, { lookup: opts.lookup })).href;

    for (let hop = 0; hop <= maxRedirects; hop++) {
      let response: Response;
      try {
        response = await fetchImpl(currentUrl, {
          method: "GET",
          redirect: "manual",
          headers: {
            Accept: "image/avif,image/webp,image/png,image/jpeg,*/*;q=0.1",
            "User-Agent": "kombain-media-fetcher/1.0",
          },
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) {
          throw new Error(`Timeout pobierania obrazu (${timeoutMs}ms)`);
        }
        throw error;
      }

      if (isRedirectStatus(response.status)) {
        await response.body?.cancel().catch(() => {});
        const location = response.headers.get("location");
        if (!location || location.trim().length === 0) {
          throw new Error(`Przekierowanie HTTP ${response.status} bez nagłówka Location`);
        }
        if (hop >= maxRedirects) {
          throw new Error(`Za dużo przekierowań przy pobieraniu obrazu (maks. ${maxRedirects})`);
        }
        let nextRawUrl: string;
        try {
          nextRawUrl = new URL(location.trim(), currentUrl).href;
        } catch {
          throw new Error("Nieprawidłowy adres przekierowania (Location)");
        }
        currentUrl = (await validatePressImageUrl(nextRawUrl, { lookup: opts.lookup })).href;
        continue;
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`Błąd HTTP ${response.status} podczas pobierania obrazu`);
      }

      const rawContentType = response.headers.get("content-type");
      const mimeType = rawContentType ? rawContentType.split(";")[0]!.trim().toLowerCase() : "";
      if (!mimeType || !ALLOWED_PRESS_MIME_TYPES.has(mimeType)) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`Niedozwolony Content-Type obrazu: ${mimeType || "(brak)"}`);
      }

      const rawContentLength = response.headers.get("content-length");
      if (rawContentLength !== null && rawContentLength.trim().length > 0) {
        const declaredBytes = Number(rawContentLength.trim());
        if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
          await response.body?.cancel().catch(() => {});
          throw new Error(
            `Obraz przekracza maksymalny rozmiar ${maxBytes} B (Content-Length: ${declaredBytes} B)`
          );
        }
      }

      if (!response.body) {
        throw new Error("Brak treści odpowiedzi (pusty strumień obrazu)");
      }

      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;

      try {
        while (true) {
          if (controller.signal.aborted) {
            await reader.cancel().catch(() => {});
            throw new Error(`Timeout pobierania obrazu (${timeoutMs}ms)`);
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;

          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            controller.abort();
            throw new Error(`Obraz przekracza maksymalny rozmiar ${maxBytes} B`);
          }
          chunks.push(value);
        }
      } catch (error) {
        if (controller.signal.aborted && isAbortError(error)) {
          throw new Error(`Timeout pobierania obrazu (${timeoutMs}ms)`);
        }
        throw error;
      } finally {
        reader.releaseLock();
      }

      if (totalBytes === 0) {
        throw new Error("Pobrany obraz jest pusty (0 B)");
      }

      return Buffer.concat(chunks, totalBytes);
    }

    throw new Error(`Za dużo przekierowań przy pobieraniu obrazu (maks. ${maxRedirects})`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Optymalizacja zewnętrznego zdjęcia prasowego do WebP w pamięci RAM:
 * - limit pikseli 50M (`failOn: "error"`),
 * - weryfikacja formatu (`jpeg|png|webp|avif`) oraz efektywnych wymiarów po orientacji EXIF,
 * - wymogi jakościowe poziomej okładki (`>= 800×450`, proporcje `1.1..2.6`),
 * - skalowanie max `1200 px` szerokości bez upscalingu, spłaszczenie alfa na białe tło, `srgb`,
 * - usunięcie metadanych EXIF/IPTC/XMP oraz adaptacyjne kodowanie WebP (q80 → q72 → q64).
 */
export async function optimizePressImageWebp(input: Buffer): Promise<OptimizedPressImage> {
  if (!Buffer.isBuffer(input) || input.byteLength === 0) {
    throw new Error("Pusty bufor wejściowy obrazu");
  }

  let meta: sharp.Metadata;
  try {
    meta = await sharp(input, {
      limitInputPixels: PRESS_IMAGE_LIMIT_INPUT_PIXELS,
      failOn: "error",
    }).metadata();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Nieprawidłowy lub uszkodzony plik obrazu: ${detail}`);
  }

  if (!meta.format || !ALLOWED_SHARP_FORMATS.has(meta.format)) {
    throw new Error(`Nieobsługiwany format zdekodowanego obrazu: ${meta.format ?? "nieznany"}`);
  }

  if (!meta.width || !meta.height || meta.width <= 0 || meta.height <= 0) {
    throw new Error("Nie można odczytać wymiarów obrazu");
  }

  const swapsAxes = meta.orientation !== undefined && meta.orientation >= 5 && meta.orientation <= 8;
  const effectiveWidth = swapsAxes ? meta.height : meta.width;
  const effectiveHeight = swapsAxes ? meta.width : meta.height;

  if (effectiveWidth < PRESS_IMAGE_MIN_WIDTH || effectiveHeight < PRESS_IMAGE_MIN_HEIGHT) {
    throw new Error(
      `Obraz ma za niską rozdzielczość: ${effectiveWidth}×${effectiveHeight} (wymagane min. ${PRESS_IMAGE_MIN_WIDTH}×${PRESS_IMAGE_MIN_HEIGHT})`
    );
  }

  const aspectRatio = effectiveWidth / effectiveHeight;
  if (aspectRatio < PRESS_IMAGE_MIN_ASPECT_RATIO || aspectRatio > PRESS_IMAGE_MAX_ASPECT_RATIO) {
    throw new Error(
      `Nieprawidłowe proporcje obrazu: ${aspectRatio.toFixed(2)} (wymagane ${PRESS_IMAGE_MIN_ASPECT_RATIO}..${PRESS_IMAGE_MAX_ASPECT_RATIO})`
    );
  }

  // Jednokrotne dekodowanie + rotate + resize + flatten + srgb do surowych pikseli
  // gwarantuje usunięcie EXIF/IPTC/XMP i szybkie adaptacyjne re-kodowanie WebP w RAM.
  let prepared = sharp(input, {
    limitInputPixels: PRESS_IMAGE_LIMIT_INPUT_PIXELS,
    failOn: "error",
  })
    .rotate()
    .resize({ width: PRESS_IMAGE_MAX_WIDTH, withoutEnlargement: true });

  if (meta.hasAlpha) {
    prepared = prepared.flatten({ background: { r: 255, g: 255, b: 255 } });
  }

  const { data: rawPixels, info: rawInfo } = await prepared
    .toColorspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });

  const encodeAt = async (quality: number) =>
    sharp(rawPixels, {
      raw: {
        width: rawInfo.width,
        height: rawInfo.height,
        channels: rawInfo.channels,
      },
    })
      .webp({ quality, effort: ADAPTIVE_WEBP_EFFORT })
      .toBuffer({ resolveWithObject: true });

  let quality = ADAPTIVE_WEBP_QUALITY_INITIAL;
  let encoded = await encodeAt(quality);

  if (encoded.data.byteLength > ADAPTIVE_WEBP_THRESHOLD_MEDIUM_BYTES) {
    quality = ADAPTIVE_WEBP_QUALITY_MEDIUM;
    encoded = await encodeAt(quality);
  }

  if (encoded.data.byteLength > ADAPTIVE_WEBP_THRESHOLD_LOW_BYTES) {
    quality = ADAPTIVE_WEBP_QUALITY_LOW;
    encoded = await encodeAt(quality);
  }

  const contentHash8 = createHash("sha256").update(encoded.data).digest("hex").slice(0, 8);

  return {
    buffer: encoded.data,
    width: encoded.info.width,
    height: encoded.info.height,
    bytes: encoded.data.byteLength,
    quality,
    contentHash8,
  };
}

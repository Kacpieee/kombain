import { createHash } from "node:crypto";
import sharp from "sharp";
import type { Category } from "../prompts.js";

export const IMAGE_WIDTH = 1200;
export const IMAGE_HEIGHT = 675;
export const WEBP_QUALITY = 80;

const MEDIA_BASE = "https://media.kombain.pl";

/** Dostawca okładek: natywny Gemini (domyślnie), fal.ai (REST) albo brak generowania. */
export type ImageProvider = "gemini" | "fal" | "off";
export const DEFAULT_IMAGE_PROVIDER: ImageProvider = "gemini";
export const DEFAULT_GEMINI_IMAGE_MODEL = "gemini-3.1-flash-lite-image";
export const DEFAULT_FAL_IMAGE_MODEL = "fal-ai/flux/schnell";
export const DEFAULT_IMAGE_TIMEOUT_MS = 45_000;

const FAL_RUN_BASE = "https://fal.run";
/** Modele fal.ai: `owner/model`, bez URL-i, zapytań i path traversal. */
const FAL_MODEL_PATTERN = /^[a-zA-Z0-9._-]+(\/[a-zA-Z0-9._-]+)+$/;
/** Hosty, z których wolno pobrać wygenerowany obraz (ochrona przed SSRF). */
const FAL_IMAGE_HOSTS = ["fal.media", "fal.ai", "fal.run", "storage.googleapis.com"];
/** Maks. liczba przekierowań przy pobieraniu obrazu — każdy `Location` walidowany od nowa. */
const FAL_IMAGE_MAX_REDIRECTS = 2;

const PROMPT_MAX_TITLE = 140;
const PROMPT_MAX_FIELD = 100;

/** Scena wizualna per kategoria — prompt musi być wizualnie spójny z działem serwisu. */
const CATEGORY_IMAGE_SCENES: Record<Category, string> = {
  "AI i Automatyzacja":
    "autonomous software systems and sensor networks working over farmland, abstract data flows rendered as light, no UI screens",
  "Rolnictwo Precyzyjne":
    "precision agriculture field work: soil sensors, variable-rate machinery, satellite-guided tramlines and aerial field maps",
  "Inteligentne Maszyny i Drony":
    "intelligent field machinery and agricultural drones: RTK-guided tractor, UAV hovering low over crops, LiDAR and camera payloads",
  "Biotechnologia i Nauka":
    "agricultural biotechnology laboratory and field trial plots: tissue culture, gene-editing research glassware, healthy seedlings",
  Agroenergetyka:
    "agrivoltaics and farm-scale renewable energy: solar panels above crops, biogas plant, wind turbine at the field edge",
  "Biznes AgTech i Prawo":
    "modern agribusiness setting: technology handover on a farm, logistics of produce, documents and contracts on a field-facing desk, no readable text",
};

const DEFAULT_IMAGE_SCENE = "modern agriculture technology: machinery, fields and digital systems working together";

const IMAGE_STYLE =
  "Photorealistic editorial AgTech photograph, wide 16:9 panoramic composition, natural daylight, shallow depth of field, clean and credible documentary agriculture photography suitable for a technology news front page.";

const IMAGE_CONSTRAINTS =
  "No text, no letters, no numbers, no logos, no brand names, no watermarks, no split-screen, no close-up human faces.";

const DEFAULT_CATEGORY_SLUGS: Record<Category, string> = {
  "AI i Automatyzacja": "ai-i-automatyzacja",
  "Rolnictwo Precyzyjne": "rolnictwo-precyzyjne",
  "Inteligentne Maszyny i Drony": "inteligentne-maszyny-i-drony",
  "Biotechnologia i Nauka": "biotechnologia-i-nauka",
  Agroenergetyka: "agroenergetyka",
  "Biznes AgTech i Prawo": "biznes-agtech-i-prawo",
};

/** Konfiguracja R2 przekazywana z AppConfig (bez cichego czytania `process.env`). */
export interface R2Config {
  endpoint?: string;
  bucket?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  publicBaseUrl?: string;
}

/** Grafiki domyślne per kategoria (pliki do wgrania na R2 w F3-T2). */
export const DEFAULT_CATEGORY_IMAGES: Record<Category, string> = {
  "AI i Automatyzacja": `${MEDIA_BASE}/defaults/ai-i-automatyzacja.webp`,
  "Rolnictwo Precyzyjne": `${MEDIA_BASE}/defaults/rolnictwo-precyzyjne.webp`,
  "Inteligentne Maszyny i Drony": `${MEDIA_BASE}/defaults/inteligentne-maszyny-i-drony.webp`,
  "Biotechnologia i Nauka": `${MEDIA_BASE}/defaults/biotechnologia-i-nauka.webp`,
  Agroenergetyka: `${MEDIA_BASE}/defaults/agroenergetyka.webp`,
  "Biznes AgTech i Prawo": `${MEDIA_BASE}/defaults/biznes-agtech-i-prawo.webp`,
};

/** Konfiguracja generowania okładki z AppConfig (`IMAGE_*`, `FAL_*`). */
export interface ImageGenerationConfig {
  provider?: ImageProvider;
  geminiModel?: string;
  geminiApiKey?: string;
  falModel?: string;
  falApiKey?: string;
  timeoutMs?: number;
}

export interface ProcessedImage {
  url: string;
  via: "ai" | "default";
}

/** Parametry wywołania `models.generateContent` dla generowania obrazu (testowalne bez API). */
export interface GeminiImageRequestParams {
  model: string;
  contents: string;
  config: {
    responseModalities: string[];
    imageConfig: { aspectRatio: string; imageSize: string };
    abortSignal: AbortSignal;
  };
}

export interface GeminiImageResponsePart {
  inlineData?: { data?: string; mimeType?: string };
  text?: string;
}

/** Odpowiedź SDK zredukowana do tego, czego potrzebuje `generateGeminiImage`. */
export interface GeminiImageResponse {
  candidates?: Array<{ content?: { parts?: GeminiImageResponsePart[] } }>;
}

export type GeminiImageContentGenerator = (params: GeminiImageRequestParams) => Promise<GeminiImageResponse>;

export interface MediaDeps {
  /** Wstrzykiwane w testach; domyślnie wybrany provider (`gemini`/`fal`). */
  generateImage?: (prompt: string) => Promise<Buffer>;
  /** Wstrzykiwane w testach (provider `gemini`); domyślnie `new GoogleGenAI().models.generateContent`. */
  generateGeminiContent?: GeminiImageContentGenerator;
  /** Wstrzykiwane w testach; domyślnie S3 SDK → Cloudflare R2. */
  upload?: (key: string, body: Buffer, contentType: string) => Promise<string>;
  /** Wstrzykiwane w testach (provider `fal`). */
  fetchImpl?: typeof fetch;
}

export function defaultImageFor(category: Category, publicBaseUrl: string = MEDIA_BASE): string {
  return `${publicBaseUrl.replace(/\/$/, "")}/defaults/${DEFAULT_CATEGORY_SLUGS[category]}.webp`;
}

/**
 * Klucz obiektu R2: `articles/{slug}-{hash8}.webp`, gdzie `hash8` to pierwsze 8 znaków SHA-256
 * z `sourceUrl`. Hash eliminuje kolizje przy `Cache-Control: immutable` (ten sam slug, inne tematy).
 */
export function buildArticleImageKey(slug: string, sourceUrl?: string | null): string {
  const normalized = typeof sourceUrl === "string" ? sourceUrl.trim() : "";
  if (!normalized) return `articles/${slug}.webp`;
  const hash8 = createHash("sha256").update(normalized).digest("hex").slice(0, 8);
  return `articles/${slug}-${hash8}.webp`;
}

/**
 * Deterministyczny prompt okładki: temat artykułu + scena kategorii + styl redakcyjny
 * i twarde zakazy (tekst/logo/watermarki). Czyszczony z HTML, znaków kontrolnych i nowych linii.
 */
export function buildEditorialImagePrompt(input: {
  title: string;
  category: Category;
  techSummary?: { podmiot?: string; technologia?: string; cel_wdrozenia?: string } | null;
}): string {
  const scene =
    (CATEGORY_IMAGE_SCENES as Record<string, string | undefined>)[input.category] ?? DEFAULT_IMAGE_SCENE;
  const title = cleanPromptText(input.title, PROMPT_MAX_TITLE);
  const details = [input.techSummary?.podmiot, input.techSummary?.technologia, input.techSummary?.cel_wdrozenia]
    .map((value) => cleanPromptText(value, PROMPT_MAX_FIELD))
    .filter((value) => value.length > 0)
    .join("; ");

  return [
    IMAGE_STYLE,
    `Sector: ${scene}.`,
    `Topic: ${title || "modern agriculture technology"}.`,
    details ? `Key elements: ${details}.` : "",
    IMAGE_CONSTRAINTS,
  ]
    .filter((line) => line.length > 0)
    .join(" ");
}

/** Tekst do promptu: bez HTML, bez znaków kontrolnych/nowych linii, przycięty. */
function cleanPromptText(value: string | undefined, maxLength: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

/**
 * Obraz z natywnego modelu Gemini (`@google/genai`, te same klucze co LLM).
 * Brak obrazu w odpowiedzi (np. safety block) = czytelny błąd — wołający robi graceful fallback.
 */
export async function generateGeminiImage(input: {
  prompt: string;
  model?: string;
  apiKey?: string;
  timeoutMs?: number;
  generateContent?: GeminiImageContentGenerator;
}): Promise<Buffer> {
  const apiKey = (input.apiKey ?? process.env.GEMINI_API_KEY ?? "").trim();
  if (!apiKey) throw new Error("Brak GEMINI_API_KEY");
  const timeoutMs = input.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS;

  const generateContent =
    input.generateContent ??
    (async (params: GeminiImageRequestParams): Promise<GeminiImageResponse> => {
      const { GoogleGenAI } = await import("@google/genai");
      const ai = new GoogleGenAI({ apiKey });
      return ai.models.generateContent(params) as Promise<GeminiImageResponse>;
    });

  const response = await generateContent({
    model: input.model?.trim() || DEFAULT_GEMINI_IMAGE_MODEL,
    contents: input.prompt,
    config: {
      responseModalities: ["IMAGE"],
      imageConfig: { aspectRatio: "16:9", imageSize: "1K" },
      abortSignal: AbortSignal.timeout(timeoutMs),
    },
  });

  for (const part of response.candidates?.[0]?.content?.parts ?? []) {
    const data = part.inlineData?.data;
    if (typeof data !== "string" || data.length === 0) continue;
    const mimeType = part.inlineData?.mimeType;
    if (typeof mimeType === "string" && mimeType.length > 0 && !mimeType.startsWith("image/")) continue;
    const buffer = Buffer.from(data, "base64");
    if (buffer.length > 0) return buffer;
  }
  throw new Error("Gemini nie zwrócił obrazu (pusty results lub safety block)");
}

/**
 * Obraz z fal.ai przez czyste REST API (`fetch`, zero dodatkowych pakietów).
 * Deadline jest wspólny dla POST-a i pobrania pliku, a URL obrazu przechodzi walidację SSRF.
 */
export async function generateFalImage(input: {
  prompt: string;
  model?: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<Buffer> {
  const apiKey = (input.apiKey ?? process.env.FAL_API_KEY ?? "").trim();
  if (!apiKey) throw new Error("Brak FAL_API_KEY");
  const model = input.model?.trim() || DEFAULT_FAL_IMAGE_MODEL;
  if (!isValidFalModel(model)) throw new Error(`Nieprawidłowa nazwa modelu fal.ai: ${model}`);

  const timeoutMs = input.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const fetchImpl = input.fetchImpl ?? fetch;

  const response = await fetchImpl(`${FAL_RUN_BASE}/${model}`, {
    method: "POST",
    // 3xx z modelu też jest odrzucane: bez `manual` fetch poszedłby na nieznany host.
    redirect: "manual",
    headers: { Authorization: `Key ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: input.prompt, image_size: "landscape_16_9", num_images: 1 }),
    signal: AbortSignal.timeout(remainingMs(deadline, timeoutMs)),
  });
  if (!response.ok) throw new Error(`fal.ai HTTP ${response.status} dla modelu ${model}`);

  const payload = (await response.json()) as { images?: Array<{ url?: unknown }> } | null;
  const rawImageUrl = payload?.images?.[0]?.url;
  if (typeof rawImageUrl !== "string" || rawImageUrl.trim().length === 0) {
    throw new Error("fal.ai nie zwrócił URL obrazu");
  }
  const imageUrl = rawImageUrl.trim();
  if (!isTrustedFalImageUrl(imageUrl)) throw new Error("Niezaufany URL obrazu z fal.ai (SSRF)");

  const image = await fetchTrustedImage(imageUrl, fetchImpl, deadline, timeoutMs);
  const buffer = Buffer.from(await image.arrayBuffer());
  if (buffer.length === 0) throw new Error("Pusty obraz z fal.ai");
  return buffer;
}

function isValidFalModel(model: string): boolean {
  return FAL_MODEL_PATTERN.test(model) && !model.includes("..") && !model.includes(":");
}

/**
 * Allowlista URL-i wygenerowanych obrazów: tylko `https`, bez portu, bez credentials.
 * Blokuje SSRF na `http://`, niestandardowe porty i hosty spoza fal.ai/Google Storage.
 */
function isTrustedFalImageUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.port !== "") return false;
  if (url.username !== "" || url.password !== "") return false;
  const host = url.hostname.toLowerCase();
  return FAL_IMAGE_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

/**
 * Pobranie wygenerowanego obrazu z ręczną obsługą przekierowań: każdy `Location` jest
 * rozwiązywany względem bieżącego URL i ponownie walidowany, w ramach wspólnego deadline'u.
 */
async function fetchTrustedImage(
  initialUrl: string,
  fetchImpl: typeof fetch,
  deadline: number,
  timeoutMs: number
): Promise<Response> {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= FAL_IMAGE_MAX_REDIRECTS; hop++) {
    const response = await fetchImpl(currentUrl, {
      redirect: "manual",
      signal: AbortSignal.timeout(remainingMs(deadline, timeoutMs)),
    });

    if (!isRedirectStatus(response.status)) {
      if (!response.ok) throw new Error(`HTTP ${response.status} przy pobieraniu obrazu z fal.ai`);
      return response;
    }

    const location = response.headers.get("location");
    if (!location || hop === FAL_IMAGE_MAX_REDIRECTS) {
      throw new Error("Przekierowanie obrazu z fal.ai odrzucone (brak Location lub za dużo skoków)");
    }
    const nextUrl = resolveTrustedRedirect(currentUrl, location);
    if (!nextUrl) throw new Error("Niezaufany URL obrazu z fal.ai (SSRF)");
    currentUrl = nextUrl;
  }

  throw new Error("Przekierowanie obrazu z fal.ai odrzucone (za dużo skoków)");
}

function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

function resolveTrustedRedirect(currentUrl: string, location: string): string | null {
  let next: URL;
  try {
    next = new URL(location.trim(), currentUrl);
  } catch {
    return null;
  }
  return isTrustedFalImageUrl(next.href) ? next.href : null;
}

function remainingMs(deadline: number, totalMs: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error(`Timeout generowania obrazu (${totalMs}ms)`);
  return remaining;
}

/**
 * Okładka artykułu: **wyłącznie** generowana przez AI (provider `gemini`/`fal`) albo grafika
 * domyślna kategorii (`off`). Cudze `og:image` nigdy nie są pobierane ani hostowane na R2.
 * Każdy błąd (klucz, timeout, safety, sharp, R2) = graceful fallback, publikacja nie pada.
 */
export async function processArticleImage(input: {
  slug: string;
  sourceUrl?: string | null;
  title: string;
  category: Category;
  techSummary?: { podmiot?: string; technologia?: string; cel_wdrozenia?: string } | null;
  image?: ImageGenerationConfig;
  r2?: R2Config;
  deps?: MediaDeps;
}): Promise<ProcessedImage> {
  const fallbackUrl = defaultImageFor(input.category, input.r2?.publicBaseUrl);
  const provider = input.image?.provider ?? DEFAULT_IMAGE_PROVIDER;
  if (provider === "off") return { url: fallbackUrl, via: "default" };

  const timeoutMs = input.image?.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS;
  const prompt = buildEditorialImagePrompt({
    title: input.title,
    category: input.category,
    techSummary: input.techSummary ?? null,
  });
  const upload =
    input.deps?.upload ??
    ((key: string, body: Buffer, contentType: string) => uploadToR2(key, body, contentType, input.r2));

  try {
    const raw = input.deps?.generateImage
      ? await input.deps.generateImage(prompt)
      : provider === "gemini"
        ? await generateGeminiImage({
            prompt,
            model: input.image?.geminiModel,
            apiKey: input.image?.geminiApiKey,
            timeoutMs,
            generateContent: input.deps?.generateGeminiContent,
          })
        : await generateFalImage({
            prompt,
            model: input.image?.falModel,
            apiKey: input.image?.falApiKey,
            timeoutMs,
            fetchImpl: input.deps?.fetchImpl,
          });

    if (!raw || raw.length === 0) throw new Error("Generator obrazu zwrócił pusty bufor");

    const webp = await renderWebp(raw);
    const key = buildArticleImageKey(input.slug, input.sourceUrl);
    const url = await upload(key, webp, "image/webp");
    return { url, via: "ai" };
  } catch {
    return { url: fallbackUrl, via: "default" };
  }
}

/** Konwersja do 1200×675 webp q80 (cover, attention) — bez zapisu na dysk. */
export async function renderWebp(input: Buffer): Promise<Buffer> {
  return sharp(input)
    .resize(IMAGE_WIDTH, IMAGE_HEIGHT, { fit: "cover", position: "attention" })
    .webp({ quality: WEBP_QUALITY })
    .toBuffer();
}

/** Upload do R2 (S3 API) — wspólny dla artykułów i defaultów kategorii. */
export async function uploadToR2(
  key: string,
  body: Buffer,
  contentType: string,
  config: R2Config = {}
): Promise<string> {
  const endpoint = config.endpoint ?? process.env.R2_ENDPOINT;
  const bucket = config.bucket ?? process.env.R2_BUCKET;
  const accessKeyId = config.accessKeyId ?? process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = config.secretAccessKey ?? process.env.R2_SECRET_ACCESS_KEY;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    throw new Error("Brak konfiguracji R2 (R2_ENDPOINT/R2_BUCKET/R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY)");
  }

  const { S3Client, PutObjectCommand } = await import("@aws-sdk/client-s3");
  const client = new S3Client({ region: "auto", endpoint, credentials: { accessKeyId, secretAccessKey } });
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
      CacheControl: "public, max-age=31536000, immutable",
    })
  );

  const base = (config.publicBaseUrl ?? process.env.R2_PUBLIC_BASE_URL ?? MEDIA_BASE).replace(/\/$/, "");
  return `${base}/${key}`;
}

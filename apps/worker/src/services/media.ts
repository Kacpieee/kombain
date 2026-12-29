import { createHash } from "node:crypto";
import * as cheerio from "cheerio";
import pLimit from "p-limit";
import sharp from "sharp";
import {
  VisualSceneBriefSchema,
  VISUAL_SCENE_BRIEF_RESPONSE_SCHEMA,
  buildVisualSceneComposerPrompt,
} from "../prompts.js";
import type { Category, VisualSceneBrief, VisualSceneInlineSlotInput } from "../prompts.js";
import { parseSynthesisJson } from "./ingestion.js";
import {
  DEFAULT_DECISION_MODEL,
  DEFAULT_GEMINI_LITE_MODEL,
  createDecisionGenerator,
  resolveDecisionModel,
} from "./llm.js";
import type { DecisionProvider } from "./llm.js";

export type { VisualSceneBrief, VisualSceneInlineSlotInput } from "../prompts.js";

export const IMAGE_WIDTH = 1200;
export const IMAGE_HEIGHT = 675;
export const WEBP_QUALITY = 80;
export const DEFAULT_ARTICLE_IMAGES_MIN = 2;
export const DEFAULT_ARTICLE_IMAGES_MAX = 3;
export const LONG_ARTICLE_CHARS_THRESHOLD = 3200;

const MEDIA_BASE = "https://media.kombain.pl";
const INLINE_IMAGE_CONCURRENCY = 2;
const INLINE_BLOCK_SELECTOR = "p, h2, h3, ul, ol";
const PROMPT_MAX_SECTION_HEADING = 100;
const PROMPT_MAX_SECTION_EXCERPT = 160;
const ALT_MAX_LENGTH = 140;
const MEDIA_ERROR_MAX_LENGTH = 200;

/** Dostawca okładek: natywny Gemini (domyślnie), fal.ai (REST) albo brak generowania. */
export type ImageProvider = "gemini" | "fal" | "off";
export const DEFAULT_IMAGE_PROVIDER: ImageProvider = "gemini";
export const DEFAULT_GEMINI_IMAGE_MODEL = "gemini-3.1-flash-lite-image";
export const DEFAULT_FAL_IMAGE_MODEL = "fal-ai/flux/schnell";
export const DEFAULT_IMAGE_TIMEOUT_MS = 45_000;
export const DEFAULT_IMAGE_BRIEF_TIMEOUT_MS = 15_000;

const PROMPT_MAX_SCENE = 600;
const NEGATIVE_MOD =
  "(?:visible|readable|printed|written|embedded|corner|company|manufacturer|brand)";
const NEGATIVE_NOUN =
  "(?:logos?|watermarks?|brand\\s+names?|brands?|texts?|letters?|numbers?|signs?|labels?|decals?|emblems?)";
const NEGATIVE_TERM = `(?:${NEGATIVE_MOD}\\s+){0,2}${NEGATIVE_NOUN}`;
const NEGATIVE_ITEM = `(?:(?:no|without|zero)\\s+)?(?:any\\s+)?${NEGATIVE_TERM}`;
const NEGATIVE_LIST_SEP = "(?:,\\s*(?:and|or|nor)\\s+|,\\s*|\\s+(?:and|or|nor)\\s+|\\s*/\\s*)";
const NEGATIVE_SCENE_PHRASES_RE = new RegExp(
  `\\b(?:(?:with|and)\\s+)?(?:no|without|zero)\\s+(?:any\\s+)?${NEGATIVE_TERM}(?:${NEGATIVE_LIST_SEP}${NEGATIVE_ITEM})*\\b`,
  "gi"
);

const FAL_RUN_BASE = "https://fal.run";
/** Modele fal.ai: `owner/model`, bez URL-i, zapytań i path traversal. */
const FAL_MODEL_PATTERN = /^[a-zA-Z0-9._-]+(\/[a-zA-Z0-9._-]+)+$/;
/** Modele fal.ai przyjmujące `aspect_ratio` + `output_format` zamiast `image_size`. */
const FAL_ASPECT_RATIO_MODEL_PATTERN = /^meta\/muse-image-2(?:\/|$)/;
/** Hosty, z których wolno pobrać wygenerowany obraz (ochrona przed SSRF). */
const FAL_IMAGE_HOSTS = ["fal.media", "fal.ai", "fal.run", "storage.googleapis.com"];
/** Maks. liczba przekierowań przy pobieraniu obrazu — każdy `Location` walidowany od nowa. */
const FAL_IMAGE_MAX_REDIRECTS = 2;

const PROMPT_MAX_TITLE = 140;
const PROMPT_MAX_FIELD = 100;
const PROMPT_MAX_HINT = 200;

/** Jednowątkowa, fizycznie spójna scena fotograficzna per kategoria (bez kolaży obiektów i bez triggerów tekstu/logo). */
const CATEGORY_IMAGE_SCENES: Record<Category, string> = {
  "AI i Automatyzacja":
    "single unmarked autonomous field robot with a compact sensor module operating along a straight tramline between parallel rows of green crops",
  "Rolnictwo Precyzyjne":
    "single unmarked tractor in neutral matte finish towing a boom sprayer evenly along straight parallel tramlines across a wide arable field",
  "Inteligentne Maszyny i Drony":
    "single unmarked agricultural quadcopter drone of realistic proportions holding a steady low hover directly above straight parallel rows of green crops",
  "Biotechnologia i Nauka":
    "bright agricultural research greenhouse with neat parallel benches of healthy green seedlings and plain neutral laboratory glassware under natural daylight",
  Agroenergetyka:
    "parallel rows of agrivoltaic solar panels mounted on sturdy vertical steel posts anchored firmly into the soil, all tilted at the same uniform angle between rows of green crops",
  "Biznes AgTech i Prawo":
    "orderly modern farmstead infrastructure with matte steel grain silos and agricultural storage halls bordering a plowed field in clear morning sunlight",
};

const DEFAULT_IMAGE_SCENE =
  "single unmarked modern tractor working steadily along straight parallel crop rows in a sunlit arable field";

const IMAGE_STYLE =
  "Photorealistic editorial AgTech photograph, single wide 16:9 panoramic frame captured from one natural camera viewpoint, authentic documentary agriculture photography in natural daylight with realistic depth of field.";

const IMAGE_SPATIAL_RULES =
  "Strict physical grounding and geometry: one coherent scene from a single natural camera viewpoint. Every ground-based object and structural support rests firmly on its surface with a realistic dark contact shadow directly underneath. Vertical structures and supports are anchored straight into the ground. Repeating rows, lines, and aligned structures run parallel toward the horizon with consistent spacing, uniform orientation, and identical angle. Single consistent sunlight direction casts coherent shadows across the entire frame.";

/** Pozytywny opis czystych, bezmarkowych powierzchni — bez negatywnej litanii prowokującej tokeny logo/tekstu w FLUX. */
const IMAGE_CONSTRAINTS =
  "Unmarked generic equipment and structures finished in neutral matte grey, matte charcoal, matte slate grey, or sand-toned paint with completely smooth, blank, unadorned surfaces, frames, and housings. Clean open sky or calm neutral background with unobstructed, spotless frame edges and corners. Raw unedited documentary camera capture with authentic natural surface textures, balanced realistic framing and natural distance.";

/** Odchudzone ramy dla ścieżki Art Directora EN, aby nie rozmywać konkretnego opisu sceny z LLM. */
const IMAGE_BRIEF_STYLE =
  "Photorealistic 16:9 documentary AgTech photograph in natural daylight, single camera viewpoint.";

const IMAGE_BRIEF_TAIL =
  "Firm ground contact shadows, straight anchored supports, parallel rows at identical angles, consistent natural daylight. Unmarked generic neutral matte surfaces, panels, and housings that are smooth, blank, and unadorned; clean backdrop and spotless, unobstructed frame edges and corners, raw natural textures.";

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

/** Konfiguracja lekkiego kompozytora scen EN (Art Director) opartego na DECISION_PROVIDER. */
export interface ImageBriefConfig {
  provider?: DecisionProvider;
  model?: string;
  geminiLiteModel?: string;
  geminiApiKey?: string;
  deepSeekApiKey?: string;
  deepSeekBaseUrl?: string;
  timeoutMs?: number;
}

/** Wejście do kompozytora scen EN (`podmiot` celowo pomijany przed wysłaniem do LLM). */
export interface ImageBriefInput {
  title: string;
  category: Category;
  techSummary?: { podmiot?: string; technologia?: string; cel_wdrozenia?: string } | null;
  inlineSlots?: VisualSceneInlineSlotInput[];
  promptHint?: string | null;
}

/** Konfiguracja generowania okładki i zdjęć śródtekstowych z AppConfig (`IMAGE_*`, `FAL_*`, `ARTICLE_IMAGES_*`). */
export interface ImageGenerationConfig {
  provider?: ImageProvider;
  geminiModel?: string;
  geminiApiKey?: string;
  falModel?: string;
  falApiKey?: string;
  timeoutMs?: number;
  minImages?: number;
  maxImages?: number;
  brief?: ImageBriefConfig;
}

export interface ProcessedImage {
  url: string;
  via: "ai" | "default";
  fallbackReason?: string;
}

export interface InlineImageSlot {
  slotIndex: number;
  insertAfterBlockIndex: number;
  sectionHeading: string;
  sectionExcerpt: string;
}

export interface ProcessedArticleMedia {
  cover: ProcessedImage;
  contentHtml: string;
  inlineGenerated: number;
  inlineFailed: number;
  inlineErrors: string[];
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

export type R2Uploader = (key: string, body: Buffer, contentType: string) => Promise<string>;

export interface UploadedOptimizedCover {
  key: string;
  url: string;
  contentHash8: string;
}

export interface UploadedOptimizedInline {
  key: string;
  url: string;
  contentHash8: string;
}

export interface GenerateAiCoverOnlyInput {
  slug: string;
  title: string;
  category: Category;
  techSummary?: { podmiot?: string; technologia?: string; cel_wdrozenia?: string } | null;
  promptHint?: string | null;
  /** Gotowa skomponowana scena EN (lub `null` gdy batch compose już nie zwrócił sceny — bez ponownego LLM). */
  composedScene?: string | null;
  image?: ImageGenerationConfig;
  r2?: R2Config;
  deps?: MediaDeps;
}

export interface GeneratedAiCoverResult {
  key: string;
  url: string;
  contentHash8: string;
  bytes: number;
  provider: Exclude<ImageProvider, "off">;
}

export interface GenerateSingleInlineAiImageInput {
  slug: string;
  title: string;
  category: Category;
  slotIndex: number;
  sectionHeading?: string;
  sectionExcerpt?: string;
  techSummary?: { podmiot?: string; technologia?: string; cel_wdrozenia?: string } | null;
  promptHint?: string | null;
  /** Gotowa skomponowana scena EN (lub `null` gdy batch compose już nie zwrócił sceny — bez ponownego LLM). */
  composedScene?: string | null;
  image?: ImageGenerationConfig;
  r2?: R2Config;
  deps?: MediaDeps;
}

export interface GeneratedSingleInlineAiImageResult {
  key: string;
  url: string;
  bytes: number;
  width: number;
  height: number;
  contentHash8: string;
  alt: string;
  provider: Exclude<ImageProvider, "off">;
}

export interface RegenerateAllArticleAiMediaInput {
  slug: string;
  title: string;
  category: Category;
  textContent: string;
  techSummary?: { podmiot?: string; technologia?: string; cel_wdrozenia?: string } | null;
  count?: number;
  promptHint?: string | null;
  image?: ImageGenerationConfig;
  r2?: R2Config;
  deps?: MediaDeps;
}

export interface RegeneratedInlineAiItem extends GeneratedSingleInlineAiImageResult {
  slotIndex: number;
  insertAfterBlockIndex: number;
  sectionHeading: string;
}

export interface RegeneratedAllArticleAiMediaResult {
  cover: GeneratedAiCoverResult;
  textContent: string;
  inline: RegeneratedInlineAiItem[];
  provider: Exclude<ImageProvider, "off">;
}

export interface MediaDeps {
  /** Wstrzykiwane w testach; domyślnie wybrany provider (`gemini`/`fal`). */
  generateImage?: (prompt: string) => Promise<Buffer>;
  /** Wstrzykiwane w testach (provider `gemini`); domyślnie `new GoogleGenAI().models.generateContent`. */
  generateGeminiContent?: GeminiImageContentGenerator;
  /** Wstrzykiwane w testach; domyślnie lekki Art Director EN oparty na `DECISION_PROVIDER`. */
  composeImageBrief?: (input: ImageBriefInput) => Promise<VisualSceneBrief | null>;
  /** Wstrzykiwane w testach; domyślnie S3 SDK → Cloudflare R2. */
  upload?: R2Uploader;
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

function sanitizeCoverSlug(slug: string): string {
  const safe = slug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (!safe) {
    throw new Error("Nieprawidłowy slug dla klucza okładki R2");
  }
  return safe;
}

/**
 * Klucz obiektu R2 z content-hashem finalnego bufora WebP (`articles/{safeSlug}-{contentHash8}.webp`).
 * Zapewnia cache-busting przy `Cache-Control: public, max-age=31536000, immutable` po podmianie okładki.
 */
export function buildContentHashedCoverKey(slug: string, buffer: Buffer): string {
  if (!Buffer.isBuffer(buffer) || buffer.byteLength === 0) {
    throw new Error("Pusty bufor okładki dla klucza R2");
  }
  const safeSlug = sanitizeCoverSlug(slug);
  const contentHash8 = createHash("sha256").update(buffer).digest("hex").slice(0, 8);
  return `articles/${safeSlug}-${contentHash8}.webp`;
}

/**
 * Klucz obiektu R2 zdjęcia śródtekstowego z content-hashem finalnego bufora WebP:
 * `articles/{safeSlug}-inline-{slotIndex}-{contentHash8}.webp`.
 */
export function buildContentHashedInlineKey(slug: string, slotIndex: number, buffer: Buffer): string {
  if (!Number.isInteger(slotIndex) || slotIndex < 1) {
    throw new Error(`Nieprawidłowy slotIndex zdjęcia śródtekstowego: ${String(slotIndex)}`);
  }
  if (!Buffer.isBuffer(buffer) || buffer.byteLength === 0) {
    throw new Error("Pusty bufor zdjęcia inline dla klucza R2");
  }
  const safeSlug = sanitizeCoverSlug(slug);
  const contentHash8 = createHash("sha256").update(buffer).digest("hex").slice(0, 8);
  return `articles/${safeSlug}-inline-${slotIndex}-${contentHash8}.webp`;
}

/**
 * Klucz R2 zdjęcia śródtekstowego: `articles/{slug}-{hash8}-inline-{slotIndex}.webp`
 * (lub bez hasha przy braku `sourceUrl`). Chroni przed kolizją cache immutable z okładką.
 */
export function buildInlineArticleImageKey(
  slug: string,
  sourceUrl: string | null | undefined,
  slotIndex: number
): string {
  if (!Number.isInteger(slotIndex) || slotIndex < 1) {
    throw new Error(`Nieprawidłowy slotIndex zdjęcia śródtekstowego: ${String(slotIndex)}`);
  }
  const normalized = typeof sourceUrl === "string" ? sourceUrl.trim() : "";
  if (!normalized) return `articles/${slug}-inline-${slotIndex}.webp`;
  const hash8 = createHash("sha256").update(normalized).digest("hex").slice(0, 8);
  return `articles/${slug}-${hash8}-inline-${slotIndex}.webp`;
}

/**
 * Planowanie pozycji zdjęć śródtekstowych na drzewie DOM (`cheerio`, bez regexów na HTML).
 * Wybiera wyłącznie pozycje między bezpośrednimi blokami top-level (`p, h2, h3, ul, ol`),
 * nigdy przed pierwszym blokiem i nigdy na samym końcu artykułu.
 */
export function planInlineImageSlots(
  html: string,
  options: { minImages?: number; maxImages?: number } = {}
): InlineImageSlot[] {
  const $ = cheerio.load(html || "", null, false);
  const blocks = $.root().children(INLINE_BLOCK_SELECTOR).toArray();
  if (blocks.length < 2) return [];

  const minImages = options.minImages ?? DEFAULT_ARTICLE_IMAGES_MIN;
  const maxImages = Math.max(minImages, options.maxImages ?? DEFAULT_ARTICLE_IMAGES_MAX);
  const minInline = Math.max(0, minImages - 1);
  const maxInline = Math.max(minInline, maxImages - 1);

  let visibleChars = 0;
  const h2Indices: number[] = [];
  blocks.forEach((block, index) => {
    const tag = block.tagName?.toLowerCase();
    if (tag === "h2") h2Indices.push(index);
    const text = $(block).text().replace(/\s+/g, " ").trim();
    visibleChars += text.length;
  });

  const isLong = visibleChars >= LONG_ARTICLE_CHARS_THRESHOLD && (h2Indices.length >= 2 || blocks.length >= 6);
  const desiredCount = isLong ? maxInline : minInline;
  const targetCount = Math.min(desiredCount, blocks.length - 1);
  if (targetCount <= 0) return [];

  const targetRatios =
    targetCount === 1
      ? [0.48]
      : targetCount === 2
        ? [0.33, 0.68]
        : Array.from({ length: targetCount }, (_, i) => (i + 1) / (targetCount + 1));

  // Wstawiamy tuż przed <h2>, więc kandydatem jest blok poprzedzający (indeks h2 - 1 >= 0).
  const candidateH2After = h2Indices.filter((index) => index >= 1 && index <= blocks.length - 1).map((index) => index - 1);
  const usedAfter = new Set<number>();
  const chosenAfter: number[] = [];

  for (const ratio of targetRatios) {
    const idealAfter = clampBlockAfter(Math.round(ratio * blocks.length) - 1, blocks.length);
    const availableH2 = candidateH2After.filter((after) => !usedAfter.has(after));

    let picked: number | undefined;
    if (availableH2.length > 0) {
      picked = availableH2.reduce((best, candidate) =>
        Math.abs(candidate - idealAfter) < Math.abs(best - idealAfter) ? candidate : best
      );
    } else {
      picked = pickNearestFreeBlockAfter(idealAfter, blocks.length, usedAfter);
    }

    if (picked === undefined) break;
    usedAfter.add(picked);
    chosenAfter.push(picked);
  }

  chosenAfter.sort((a, b) => a - b);

  const tagAt = (index: number): string => blocks[index]?.tagName?.toLowerCase() ?? "";

  const findSectionHeading = (insertAfterBlockIndex: number): string => {
    const next = blocks[insertAfterBlockIndex + 1];
    if (next && tagAt(insertAfterBlockIndex + 1) === "h2") {
      const heading = cleanPromptText($(next).text(), PROMPT_MAX_SECTION_HEADING);
      if (heading) return heading;
    }
    for (let i = insertAfterBlockIndex; i >= 0; i--) {
      const block = blocks[i];
      if (block && tagAt(i) === "h2") {
        const heading = cleanPromptText($(block).text(), PROMPT_MAX_SECTION_HEADING);
        if (heading) return heading;
      }
    }
    return "";
  };

  const findSectionExcerpt = (insertAfterBlockIndex: number): string => {
    for (let i = insertAfterBlockIndex + 1; i < blocks.length; i++) {
      const block = blocks[i];
      if (block && tagAt(i) === "p") {
        const text = cleanPromptText($(block).text(), PROMPT_MAX_SECTION_EXCERPT);
        if (text) return text;
      }
    }
    for (let i = insertAfterBlockIndex; i >= 0; i--) {
      const block = blocks[i];
      if (block && tagAt(i) === "p") {
        const text = cleanPromptText($(block).text(), PROMPT_MAX_SECTION_EXCERPT);
        if (text) return text;
      }
    }
    return "";
  };

  return chosenAfter.map((insertAfterBlockIndex, idx) => ({
    slotIndex: idx + 1,
    insertAfterBlockIndex,
    sectionHeading: findSectionHeading(insertAfterBlockIndex),
    sectionExcerpt: findSectionExcerpt(insertAfterBlockIndex),
  }));
}

function clampBlockAfter(value: number, blockCount: number): number {
  return Math.max(0, Math.min(blockCount - 2, value));
}

function pickNearestFreeBlockAfter(
  ideal: number,
  blockCount: number,
  used: Set<number>
): number | undefined {
  if (!used.has(ideal)) return ideal;
  for (let delta = 1; delta < blockCount; delta++) {
    if (ideal - delta >= 0 && !used.has(ideal - delta)) return ideal - delta;
    if (ideal + delta <= blockCount - 2 && !used.has(ideal + delta)) return ideal + delta;
  }
  return undefined;
}

/**
 * Kontekstowy prompt dla zdjęcia śródtekstowego — zróżnicowane ujęcie względem okładki i innych slotów.
 */
export function buildInlineImagePrompt(input: {
  title: string;
  category: Category;
  techSummary?: { podmiot?: string; technologia?: string; cel_wdrozenia?: string } | null;
  sectionHeading?: string;
  sectionExcerpt?: string;
  slotIndex: number;
  promptHint?: string | null;
}): string {
  const scene =
    (CATEGORY_IMAGE_SCENES as Record<string, string | undefined>)[input.category] ?? DEFAULT_IMAGE_SCENE;
  const title = cleanPromptText(input.title, PROMPT_MAX_TITLE);
  const heading = cleanPromptText(input.sectionHeading, PROMPT_MAX_SECTION_HEADING);
  const excerpt = cleanPromptText(input.sectionExcerpt, PROMPT_MAX_SECTION_EXCERPT);
  const hint = cleanPromptText(input.promptHint ?? undefined, PROMPT_MAX_HINT);
  const details = buildPromptTechDetails(input.techSummary);

  const framing =
    input.slotIndex === 1
      ? "Shot framing: close-up technical detail photograph focusing on the specific equipment, sensor, or field process described in the section."
      : input.slotIndex === 2
        ? "Shot framing: wider documentary field scene showing operational deployment and real-world agricultural scale."
        : "Shot framing: complementary documentary angle of the agricultural technology in active use.";

  return [
    IMAGE_STYLE,
    framing,
    `Sector: ${scene}.`,
    `Topic: ${title || "modern agriculture technology"}.`,
    heading ? `Section focus: ${heading}.` : "",
    excerpt ? `Context: ${excerpt}.` : "",
    details ? `Key elements: ${details}.` : "",
    hint ? `Editorial direction: ${hint}.` : "",
    IMAGE_SPATIAL_RULES,
    IMAGE_CONSTRAINTS,
  ]
    .filter((line) => line.length > 0)
    .join(" ");
}

/**
 * Unikalny, zwięzły atrybut `alt` dla zdjęcia śródtekstowego (różny od samego `title`, <= 140 znaków).
 */
export function buildInlineImageAlt(input: {
  title: string;
  sectionHeading?: string;
  slotIndex: number;
}): string {
  const title = cleanPromptText(input.title, ALT_MAX_LENGTH);
  const heading = cleanPromptText(input.sectionHeading, ALT_MAX_LENGTH);

  if (heading && heading.toLowerCase() !== title.toLowerCase()) {
    const combined = title ? `${heading} — ${title}` : heading;
    return combined.slice(0, ALT_MAX_LENGTH).trim();
  }

  const suffix = ` — ilustracja ${input.slotIndex}`;
  if (title) {
    const base = title.slice(0, Math.max(0, ALT_MAX_LENGTH - suffix.length)).trimEnd();
    return `${base}${suffix}`;
  }
  return `Ilustracja do artykułu (${input.slotIndex})`;
}

/**
 * Idempotentne wstrzykiwanie zdjęć śródtekstowych po wskazanych blokach top-level (`cheerio`).
 * Usuwa istniejące `figure.article-inline-figure`, waliduje URL (`https:` bez credentials)
 * i escapuje atrybuty HTML (`src`, `alt`).
 */
export function injectInlineImages(
  html: string,
  images: Array<{ insertAfterBlockIndex: number; url: string; alt: string }>
): string {
  const $ = cheerio.load(html || "", null, false);
  $("figure.article-inline-figure").remove();

  const blocks = $.root().children(INLINE_BLOCK_SELECTOR).toArray();
  const seenIndices = new Set<number>();
  const valid = images
    .filter((image) => {
      if (!isSafeInlineImageUrl(image.url)) return false;
      if (!Number.isInteger(image.insertAfterBlockIndex)) return false;
      if (image.insertAfterBlockIndex < 0 || image.insertAfterBlockIndex >= blocks.length) return false;
      if (seenIndices.has(image.insertAfterBlockIndex)) return false;
      seenIndices.add(image.insertAfterBlockIndex);
      return true;
    })
    .sort((a, b) => b.insertAfterBlockIndex - a.insertAfterBlockIndex);

  for (const image of valid) {
    const safeSrc = escapeHtmlAttr(image.url.trim());
    const safeAlt = escapeHtmlAttr(cleanPromptText(image.alt, ALT_MAX_LENGTH));
    const figure = `<figure class="article-inline-figure" data-media-kind="ai"><img src="${safeSrc}" alt="${safeAlt}" width="${IMAGE_WIDTH}" height="${IMAGE_HEIGHT}" loading="lazy" decoding="async" /></figure>`;
    $(blocks[image.insertAfterBlockIndex]!).after(figure);
  }

  return $.html();
}

function isSafeInlineImageUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  return true;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Redakcja błędów mediów przed logowaniem JSONL (zamyka DR-7):
 * usuwa jawne sekrety, Basic Auth z URL, query params z kluczami oraz nagłówki `Authorization`/`Key`.
 */
export function redactMediaError(error: unknown, secrets: Array<string | undefined> = []): string {
  let text = error instanceof Error ? error.message : String(error ?? "nieznany błąd");

  const secretValues = Array.from(
    new Set(
      secrets
        .map((secret) => (typeof secret === "string" ? secret.trim() : ""))
        .filter((secret) => secret.length > 0)
    )
  ).sort((a, b) => b.length - a.length);

  for (const secret of secretValues) {
    text = text.split(secret).join("[REDACTED]");
  }

  text = text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@?#]+):([^/\s@?#]+)@/gi, "$1[REDACTED]@")
    .replace(/(authorization\s*[:=]\s*)(?:bearer|key|basic)\s+[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/(authorization\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/(\bKey\s+)[A-Za-z0-9._~:+/=-]{6,}/g, "$1[REDACTED]")
    .replace(/(x-(?:goog-)?api-key\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]")
    .replace(/([?&](?:key|api_key|apikey|token|x-api-key)=)[^&\s#]+/gi, "$1[REDACTED]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!text) return "nieznany błąd";
  return text.length <= MEDIA_ERROR_MAX_LENGTH ? text : text.slice(0, MEDIA_ERROR_MAX_LENGTH).trimEnd();
}

/**
 * Deterministyczny prompt okładki: temat artykułu + jednowątkowa scena kategorii + reguły fizyki/geometrii
 * oraz pozytywny opis czystych, bezmarkowych powierzchni. Czyszczony z HTML, znaków kontrolnych, nowych linii
 * i form prawnych spółek (pole `podmiot` celowo nie trafia do promptu).
 */
export function buildEditorialImagePrompt(input: {
  title: string;
  category: Category;
  techSummary?: { podmiot?: string; technologia?: string; cel_wdrozenia?: string } | null;
  promptHint?: string | null;
}): string {
  const scene =
    (CATEGORY_IMAGE_SCENES as Record<string, string | undefined>)[input.category] ?? DEFAULT_IMAGE_SCENE;
  const title = cleanPromptText(input.title, PROMPT_MAX_TITLE);
  const hint = cleanPromptText(input.promptHint ?? undefined, PROMPT_MAX_HINT);
  const details = buildPromptTechDetails(input.techSummary);

  return [
    IMAGE_STYLE,
    `Sector: ${scene}.`,
    `Topic: ${title || "modern agriculture technology"}.`,
    details ? `Key elements: ${details}.` : "",
    hint ? `Editorial direction: ${hint}.` : "",
    IMAGE_SPATIAL_RULES,
    IMAGE_CONSTRAINTS,
  ]
    .filter((line) => line.length > 0)
    .join(" ");
}

function buildPromptTechDetails(
  techSummary?: { podmiot?: string; technologia?: string; cel_wdrozenia?: string } | null
): string {
  // Celowo pomijamy `podmiot` (nazwy firm/marek prowokują logo w rogu kadru i zastrzeżoną kolorystykę).
  return [techSummary?.technologia, techSummary?.cel_wdrozenia]
    .map((value) => cleanPromptTechDetail(value, PROMPT_MAX_FIELD))
    .filter((value) => value.length > 0)
    .join("; ");
}

function cleanPromptTechDetail(value: string | undefined, maxLength: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(/<[^>]*>/g, " ")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return stripCompanyLegalForms(cleaned).slice(0, maxLength).trim();
}

/** Usuwa oczywiste sufiksy prawne spółek bez naruszania zwykłych terminów technicznych. */
function stripCompanyLegalForms(value: string): string {
  return value
    .replace(
      /(?<=^|[\s,;(\[])(?:sp\.?\s*z\s*o\.?\s*o\.?|s\.a\.|b\.v\.|gmbh|llc|inc\.?|ltd\.?|corp\.?)\s*[,;]?(?=$|[\s,;.)\]])/gi,
      ""
    )
    .replace(/(?<=^|[\s,;(\[])AG\.?\s*[,;]?(?=$|[\s,;.)\]])/g, "")
    .replace(/\(\s*\)/g, "")
    .replace(/\s*[,;]\s*(?=[,;]|$)/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[,;\s]+|[,;\s]+$/g, "")
    .trim();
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

function sanitizeComposedScene(value: string | undefined | null): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(/<[^>]*>/g, " ")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(NEGATIVE_SCENE_PHRASES_RE, " ")
    .replace(/\s+/g, " ")
    .replace(/(?:,\s*|\s+)\b(?:with|and|or|nor)\s*(?=[,.;:]|$)/gi, "")
    .replace(/\s*[,;]\s*(?=[,.;:]|$)/g, "")
    .replace(/\s+([,.;:])/g, "$1")
    .replace(/([,.;:])\1+/g, "$1")
    .replace(/^[,;:\s.]+/, "")
    .replace(/^\s*(?:with|and|or|nor)\b\s*/i, "")
    .trim()
    .slice(0, PROMPT_MAX_SCENE)
    .replace(/[,;:\s]+$/, "")
    .trim();

  if (!/[a-zA-Z0-9]/.test(cleaned)) return "";
  return cleaned;
}

/** Łączy czystą scenę EN z Art Directora ze stałymi regułami stylu, fizyki i czystych powierzchni. */
export function buildPromptFromScene(scene: string, extra?: string): string {
  const cleanScene = sanitizeComposedScene(scene);
  if (!cleanScene) return "";
  const sceneSentence = /[.!?]$/.test(cleanScene) ? cleanScene : `${cleanScene}.`;
  const cleanExtra = extra ? cleanPromptText(extra, PROMPT_MAX_HINT) : "";
  const extraSentence = cleanExtra
    ? /[.!?]$/.test(cleanExtra)
      ? cleanExtra
      : `${cleanExtra}.`
    : "";

  return [IMAGE_BRIEF_STYLE, extraSentence, sceneSentence, IMAGE_BRIEF_TAIL]
    .filter((part) => part.length > 0)
    .join(" ");
}

function hasBriefApiKey(brief?: ImageBriefConfig): boolean {
  if (!brief) return false;
  const provider: DecisionProvider = brief.provider === "gemini" ? "gemini" : "deepseek";
  return provider === "gemini"
    ? Boolean(brief.geminiApiKey?.trim())
    : Boolean(brief.deepSeekApiKey?.trim());
}

function normalizeVisualSceneBrief(
  raw: unknown,
  requestedSlots?: VisualSceneInlineSlotInput[]
): VisualSceneBrief | null {
  const parsed = VisualSceneBriefSchema.safeParse(raw);
  if (!parsed.success) return null;

  const coverScene = sanitizeComposedScene(parsed.data.cover_scene);
  if (!coverScene) return null;

  const allowedSlots =
    requestedSlots && requestedSlots.length > 0
      ? new Set(requestedSlots.map((slot) => slot.slotIndex))
      : null;
  const seenSlots = new Set<number>();
  const inlineScenes: Array<{ slot_index: number; scene: string }> = [];

  for (const item of parsed.data.inline_scenes) {
    if (allowedSlots && !allowedSlots.has(item.slot_index)) continue;
    if (seenSlots.has(item.slot_index)) continue;
    const clean = sanitizeComposedScene(item.scene);
    if (!clean) continue;
    seenSlots.add(item.slot_index);
    inlineScenes.push({ slot_index: item.slot_index, scene: clean });
  }

  return { cover_scene: coverScene, inline_scenes: inlineScenes };
}

/**
 * Lekki kompozytor scen EN (100% fail-open): zamienia kontekst artykułu (bez `techSummary.podmiot`)
 * na czyste, bezmarkowe opisy scen fotograficznych per obraz. Bez `composeImageBrief` i bez `brief`
 * z realnym kluczem API zwraca natychmiast `null` (zero cichego czytania `process.env`, zero sieci).
 */
export async function composeVisualScenePrompts(
  input: ImageBriefInput,
  options: {
    brief?: ImageBriefConfig;
    composeImageBrief?: (input: ImageBriefInput) => Promise<VisualSceneBrief | null>;
  } = {}
): Promise<VisualSceneBrief | null> {
  const safeTechSummary = input.techSummary
    ? {
        technologia: input.techSummary.technologia,
        cel_wdrozenia: input.techSummary.cel_wdrozenia,
      }
    : null;
  const sanitizedInput: ImageBriefInput = {
    title: input.title,
    category: input.category,
    techSummary: safeTechSummary,
    ...(input.inlineSlots !== undefined ? { inlineSlots: input.inlineSlots } : {}),
    ...(input.promptHint !== undefined ? { promptHint: input.promptHint } : {}),
  };

  if (options.composeImageBrief) {
    try {
      const result = await options.composeImageBrief(sanitizedInput);
      return normalizeVisualSceneBrief(result, input.inlineSlots);
    } catch {
      return null;
    }
  }

  const brief = options.brief;
  if (!hasBriefApiKey(brief)) return null;

  try {
    const provider: DecisionProvider = brief!.provider === "gemini" ? "gemini" : "deepseek";
    const model = resolveDecisionModel({
      provider,
      decisionModel: brief!.model?.trim() || DEFAULT_DECISION_MODEL,
      geminiLiteModel: brief!.geminiLiteModel?.trim() || DEFAULT_GEMINI_LITE_MODEL,
    });
    const timeoutMs = brief!.timeoutMs ?? DEFAULT_IMAGE_BRIEF_TIMEOUT_MS;
    const generate = createDecisionGenerator({
      provider,
      geminiApiKey: brief!.geminiApiKey,
      deepSeekApiKey: brief!.deepSeekApiKey,
      baseUrl: brief!.deepSeekBaseUrl,
      timeoutMs,
    });
    const prompt = buildVisualSceneComposerPrompt({
      title: sanitizedInput.title,
      category: sanitizedInput.category,
      techSummary: safeTechSummary,
      inlineSlots: sanitizedInput.inlineSlots,
      promptHint: sanitizedInput.promptHint,
    });
    const raw = await generate({
      model,
      prompt,
      responseSchema: VISUAL_SCENE_BRIEF_RESPONSE_SCHEMA,
    });
    return normalizeVisualSceneBrief(parseSynthesisJson(raw), input.inlineSlots);
  } catch {
    return null;
  }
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
    body: JSON.stringify(buildFalRequestBody(model, input.prompt)),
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

function usesFalAspectRatioPayload(model: string): boolean {
  return FAL_ASPECT_RATIO_MODEL_PATTERN.test(model.trim());
}

/**
 * Buduje body żądania POST do `fal.run` zgodnie z kontraktem modelu:
 * `meta/muse-image-2` (i jego warianty `/...`) przyjmują `aspect_ratio` + `output_format`,
 * a pozostałe modele (np. `fal-ai/flux/*`) zachowują dotychczasowy payload z `image_size`.
 */
export function buildFalRequestBody(model: string, prompt: string): Record<string, unknown> {
  if (usesFalAspectRatioPayload(model)) {
    return { prompt, aspect_ratio: "16:9", num_images: 1, output_format: "webp" };
  }
  return { prompt, image_size: "landscape_16_9", num_images: 1 };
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
  const upload = input.deps?.upload ?? createR2Uploader(input.r2);
  const secrets = collectMediaSecrets(input.image, input.r2);

  try {
    const raw = await generateRawImage({
      prompt,
      provider,
      timeoutMs,
      image: input.image,
      deps: input.deps,
    });
    if (!raw || raw.length === 0) throw new Error("Generator obrazu zwrócił pusty bufor");

    const webp = await renderWebp(raw);
    const key = buildArticleImageKey(input.slug, input.sourceUrl);
    const url = await upload(key, webp, "image/webp");
    return { url, via: "ai" };
  } catch (error) {
    return { url: fallbackUrl, via: "default", fallbackReason: redactMediaError(error, secrets) };
  }
}

/**
 * Pełny zestaw zdjęć artykułu (okładka + skalowane zdjęcia śródtekstowe):
 * - Generuje obrazy przez `p-limit(2)`, z osobnym promptem na każdy slot i poszanowaniem `shouldStop`.
 * - Konwersję `sharp` wykonuje sekwencyjnie (jeden bufor na raz — ochrona RAM na VPS).
 * - Współdzieli jedną instancję `S3Client` dla wszystkich uploadów artykułu.
 * - Przy przejściowym błędzie okładki promuje pierwsze udane zdjęcie śródtekstowe na `cover` bez duplikacji.
 * - Przy permanentnym błędzie konfiguracji/auth (off, brak klucza, brak R2, 401/403) robi fast-fail.
 */
export async function processArticleMedia(input: {
  slug: string;
  sourceUrl?: string | null;
  title: string;
  category: Category;
  contentHtml: string;
  techSummary?: { podmiot?: string; technologia?: string; cel_wdrozenia?: string } | null;
  image?: ImageGenerationConfig;
  r2?: R2Config;
  deps?: MediaDeps;
  shouldStop?: () => boolean;
}): Promise<ProcessedArticleMedia> {
  const fallbackUrl = defaultImageFor(input.category, input.r2?.publicBaseUrl);
  const provider = input.image?.provider ?? DEFAULT_IMAGE_PROVIDER;
  if (provider === "off") {
    return {
      cover: { url: fallbackUrl, via: "default" },
      contentHtml: input.contentHtml,
      inlineGenerated: 0,
      inlineFailed: 0,
      inlineErrors: [],
    };
  }

  const secrets = collectMediaSecrets(input.image, input.r2);
  const preflightError = checkMediaPreflight(provider, input.image, input.r2, input.deps);
  if (preflightError) {
    return {
      cover: { url: fallbackUrl, via: "default", fallbackReason: redactMediaError(preflightError, secrets) },
      contentHtml: input.contentHtml,
      inlineGenerated: 0,
      inlineFailed: 0,
      inlineErrors: [],
    };
  }

  const timeoutMs = input.image?.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS;
  const upload = input.deps?.upload ?? createR2Uploader(input.r2);
  const slots = planInlineImageSlots(input.contentHtml, {
    minImages: input.image?.minImages,
    maxImages: input.image?.maxImages,
  });

  const composedBrief = input.shouldStop?.()
    ? null
    : await composeVisualScenePrompts(
        {
          title: input.title,
          category: input.category,
          techSummary: input.techSummary ?? null,
          inlineSlots: slots.map((slot) => ({
            slotIndex: slot.slotIndex,
            sectionHeading: slot.sectionHeading,
            sectionExcerpt: slot.sectionExcerpt,
          })),
        },
        {
          brief: input.image?.brief,
          composeImageBrief: input.deps?.composeImageBrief,
        }
      );
  const inlineSceneBySlot = new Map<number, string>(
    (composedBrief?.inline_scenes ?? []).map((item) => [item.slot_index, item.scene])
  );

  type MediaTask =
    | { kind: "cover"; key: string; prompt: string }
    | { kind: "inline"; slot: InlineImageSlot; key: string; prompt: string; alt: string };

  const usedAlts = new Set<string>();
  const coverPrompt =
    (composedBrief?.cover_scene ? buildPromptFromScene(composedBrief.cover_scene) : "") ||
    buildEditorialImagePrompt({
      title: input.title,
      category: input.category,
      techSummary: input.techSummary ?? null,
    });
  const tasks: MediaTask[] = [
    {
      kind: "cover",
      key: buildArticleImageKey(input.slug, input.sourceUrl),
      prompt: coverPrompt,
    },
    ...slots.map((slot): MediaTask => {
      let alt = buildInlineImageAlt({
        title: input.title,
        sectionHeading: slot.sectionHeading,
        slotIndex: slot.slotIndex,
      });
      if (usedAlts.has(alt.toLowerCase())) {
        const suffix = ` (${slot.slotIndex})`;
        alt = `${alt.slice(0, Math.max(0, ALT_MAX_LENGTH - suffix.length)).trimEnd()}${suffix}`;
      }
      usedAlts.add(alt.toLowerCase());
      const inlineScene = inlineSceneBySlot.get(slot.slotIndex);
      const inlinePrompt =
        (inlineScene ? buildPromptFromScene(inlineScene) : "") ||
        buildInlineImagePrompt({
          title: input.title,
          category: input.category,
          techSummary: input.techSummary ?? null,
          sectionHeading: slot.sectionHeading,
          sectionExcerpt: slot.sectionExcerpt,
          slotIndex: slot.slotIndex,
        });
      return {
        kind: "inline",
        slot,
        key: buildInlineArticleImageKey(input.slug, input.sourceUrl, slot.slotIndex),
        prompt: inlinePrompt,
        alt,
      };
    }),
  ];

  const coverTask = tasks[0]!;
  const inlineTasks = tasks.slice(1);

  type UploadedResult =
    | { task: MediaTask; ok: true; url: string }
    | { task: MediaTask; ok: false; error: string; permanent: boolean };

  // Najpierw wykonujemy okładkę (generate → sharp → upload), aby błędy konfiguracji/auth (401/403/R2)
  // zrobiły fast-fail bez marnowania wywołań generatora na sloty śródtekstowe.
  let permanentError: string | null = null;
  let coverResult: UploadedResult;
  try {
    const raw = await generateRawImage({
      prompt: coverTask.prompt,
      provider,
      timeoutMs,
      image: input.image,
      deps: input.deps,
    });
    if (!raw || raw.length === 0) throw new Error("Generator obrazu zwrócił pusty bufor");
    const webp = await renderWebp(raw);
    const url = await upload(coverTask.key, webp, "image/webp");
    coverResult = { task: coverTask, ok: true, url };
  } catch (error) {
    const reason = redactMediaError(error, secrets);
    const permanent = isPermanentMediaConfigError(error);
    if (permanent) permanentError = reason;
    coverResult = { task: coverTask, ok: false, error: reason, permanent };
  }

  if (permanentError !== null) {
    return {
      cover: { url: fallbackUrl, via: "default", fallbackReason: permanentError },
      contentHtml: input.contentHtml,
      inlineGenerated: 0,
      inlineFailed: 0,
      inlineErrors: [],
    };
  }

  const limit = pLimit(INLINE_IMAGE_CONCURRENCY);
  type GeneratedResult =
    | { task: MediaTask; ok: true; raw: Buffer }
    | { task: MediaTask; ok: false; error: string; permanent: boolean; skipped?: boolean };

  const generatedInlines = await Promise.all(
    inlineTasks.map((task) =>
      limit(async (): Promise<GeneratedResult> => {
        if (permanentError !== null) {
          return { task, ok: false, error: permanentError, permanent: true, skipped: true };
        }
        if (input.shouldStop?.()) {
          return { task, ok: false, error: "Pominięto zdjęcie śródtekstowe (soft deadline)", permanent: false, skipped: true };
        }
        try {
          const raw = await generateRawImage({
            prompt: task.prompt,
            provider,
            timeoutMs,
            image: input.image,
            deps: input.deps,
          });
          if (!raw || raw.length === 0) throw new Error("Generator obrazu zwrócił pusty bufor");
          return { task, ok: true, raw };
        } catch (error) {
          const reason = redactMediaError(error, secrets);
          const permanent = isPermanentMediaConfigError(error);
          if (permanent && permanentError === null) permanentError = reason;
          return { task, ok: false, error: reason, permanent };
        }
      })
    )
  );

  // Sekwencyjna konwersja sharp + upload R2 (jeden bufor na raz — ochrona RAM).
  const inlineResults: UploadedResult[] = [];
  for (const item of generatedInlines) {
    if (!item.ok) {
      inlineResults.push(item);
      continue;
    }
    if (permanentError !== null) {
      inlineResults.push({ task: item.task, ok: false, error: permanentError, permanent: true });
      continue;
    }
    try {
      const webp = await renderWebp(item.raw);
      const url = await upload(item.task.key, webp, "image/webp");
      inlineResults.push({ task: item.task, ok: true, url });
    } catch (error) {
      const reason = redactMediaError(error, secrets);
      const permanent = isPermanentMediaConfigError(error);
      if (permanent && permanentError === null) permanentError = reason;
      inlineResults.push({ task: item.task, ok: false, error: reason, permanent });
    }
  }

  const inlineErrors: string[] = [];
  let inlineFailed = 0;

  const successfulInlines: Array<{ slot: InlineImageSlot; url: string; alt: string }> = [];
  for (const result of inlineResults) {
    if (result.task.kind !== "inline") continue;
    if (result.ok) {
      successfulInlines.push({ slot: result.task.slot, url: result.url, alt: result.task.alt });
    } else {
      inlineFailed += 1;
      inlineErrors.push(result.error);
    }
  }

  let cover: ProcessedImage;
  let inlinesToInject = successfulInlines;

  if (coverResult.ok) {
    cover = { url: coverResult.url, via: "ai" };
  } else if (!coverResult.permanent && successfulInlines.length > 0) {
    // Promocja okładki (decyzja 4A): pierwsze udane zdjęcie śródtekstowe wchodzi na okładkę bez duplikacji w treści.
    const sorted = [...successfulInlines].sort((a, b) => a.slot.slotIndex - b.slot.slotIndex);
    const promoted = sorted[0]!;
    cover = { url: promoted.url, via: "ai" };
    inlinesToInject = sorted.slice(1);
  } else {
    cover = { url: fallbackUrl, via: "default", fallbackReason: coverResult.error };
  }

  const contentHtml =
    inlinesToInject.length > 0
      ? injectInlineImages(
          input.contentHtml,
          inlinesToInject.map((item) => ({
            insertAfterBlockIndex: item.slot.insertAfterBlockIndex,
            url: item.url,
            alt: item.alt,
          }))
        )
      : input.contentHtml;

  return {
    cover,
    contentHtml,
    inlineGenerated: inlinesToInject.length,
    inlineFailed,
    inlineErrors,
  };
}

async function generateRawImage(input: {
  prompt: string;
  provider: Exclude<ImageProvider, "off">;
  timeoutMs: number;
  image?: ImageGenerationConfig;
  deps?: MediaDeps;
}): Promise<Buffer> {
  if (input.deps?.generateImage) return input.deps.generateImage(input.prompt);
  if (input.provider === "gemini") {
    return generateGeminiImage({
      prompt: input.prompt,
      model: input.image?.geminiModel,
      apiKey: input.image?.geminiApiKey,
      timeoutMs: input.timeoutMs,
      generateContent: input.deps?.generateGeminiContent,
    });
  }
  return generateFalImage({
    prompt: input.prompt,
    model: input.image?.falModel,
    apiKey: input.image?.falApiKey,
    timeoutMs: input.timeoutMs,
    fetchImpl: input.deps?.fetchImpl,
  });
}

function collectMediaSecrets(image?: ImageGenerationConfig, r2?: R2Config): Array<string | undefined> {
  return [
    image?.geminiApiKey,
    image?.falApiKey,
    image?.brief?.deepSeekApiKey,
    image?.brief?.geminiApiKey,
    r2?.accessKeyId,
    r2?.secretAccessKey,
    process.env.GEMINI_API_KEY,
    process.env.FAL_API_KEY,
    process.env.R2_ACCESS_KEY_ID,
    process.env.R2_SECRET_ACCESS_KEY,
  ];
}

function checkMediaPreflight(
  provider: Exclude<ImageProvider, "off">,
  image?: ImageGenerationConfig,
  r2?: R2Config,
  deps?: MediaDeps
): string | null {
  if (!deps?.generateImage) {
    if (provider === "gemini") {
      const apiKey = (image?.geminiApiKey ?? process.env.GEMINI_API_KEY ?? "").trim();
      if (!apiKey) return "Brak GEMINI_API_KEY";
    } else {
      const apiKey = (image?.falApiKey ?? process.env.FAL_API_KEY ?? "").trim();
      if (!apiKey) return "Brak FAL_API_KEY";
      const model = image?.falModel?.trim() || DEFAULT_FAL_IMAGE_MODEL;
      if (!isValidFalModel(model)) return `Nieprawidłowa nazwa modelu fal.ai: ${model}`;
    }
  }
  if (!deps?.upload) {
    const resolved = resolveR2Config(r2);
    if (!resolved) {
      return "Brak konfiguracji R2 (R2_ENDPOINT/R2_BUCKET/R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY)";
    }
  }
  return null;
}

function isPermanentMediaConfigError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const record = error as {
      status?: unknown;
      statusCode?: unknown;
      code?: unknown;
      Code?: unknown;
      name?: unknown;
      $metadata?: { httpStatusCode?: unknown };
    };
    for (const status of [record.status, record.statusCode, record.code, record.$metadata?.httpStatusCode]) {
      if (status === 401 || status === 403) return true;
    }
    const permanentCodePattern =
      /^(?:AccessDenied|InvalidAccessKeyId|SignatureDoesNotMatch|Unauthorized|PERMISSION_DENIED|UNAUTHENTICATED|API_KEY_INVALID)$/i;
    for (const value of [record.name, record.code, record.Code]) {
      if (typeof value === "string" && permanentCodePattern.test(value.trim())) return true;
    }
  }

  const message = error instanceof Error ? error.message : String(error ?? "");
  if (
    /Brak GEMINI_API_KEY|Brak FAL_API_KEY|Brak konfiguracji R2|Nieprawidłowa nazwa modelu fal\.ai/i.test(message)
  ) {
    return true;
  }
  if (/\b(?:HTTP\s*|status[:\s]+|code[:\s]+)(?:401|403)\b/i.test(message)) return true;
  if (/"(?:code|status)"\s*:\s*"?(?:401|403)"?/i.test(message)) return true;
  if (
    /\b(?:401\s+Unauthorized|403\s+Forbidden|Access\s*Denied|InvalidAccessKeyId|SignatureDoesNotMatch|Unauthorized|UNAUTHENTICATED|PERMISSION_DENIED|API_KEY_INVALID)\b/i.test(
      message
    )
  ) {
    return true;
  }
  return false;
}

/** Konwersja do 1200×675 webp q80 (cover, attention) — bez zapisu na dysk. */
export async function renderWebp(input: Buffer): Promise<Buffer> {
  return sharp(input)
    .resize(IMAGE_WIDTH, IMAGE_HEIGHT, { fit: "cover", position: "attention" })
    .webp({ quality: WEBP_QUALITY })
    .toBuffer();
}

function resolveR2Config(config: R2Config = {}) {
  const endpoint = config.endpoint ?? process.env.R2_ENDPOINT;
  const bucket = config.bucket ?? process.env.R2_BUCKET;
  const accessKeyId = config.accessKeyId ?? process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = config.secretAccessKey ?? process.env.R2_SECRET_ACCESS_KEY;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  const base = (config.publicBaseUrl ?? process.env.R2_PUBLIC_BASE_URL ?? MEDIA_BASE).replace(/\/$/, "");
  return { endpoint, bucket, accessKeyId, secretAccessKey, base };
}

/**
 * Tworzy uploader R2 współdzielący jedną instancję `S3Client` dla wszystkich obrazów artykułu.
 */
export function createR2Uploader(
  config: R2Config = {}
): (key: string, body: Buffer, contentType: string) => Promise<string> {
  let clientPromise: Promise<{
    client: { send: (command: unknown) => Promise<unknown> };
    PutObjectCommand: new (input: {
      Bucket: string;
      Key: string;
      Body: Buffer;
      ContentType: string;
      CacheControl: string;
    }) => unknown;
    bucket: string;
    base: string;
  }> | null = null;

  return async (key: string, body: Buffer, contentType: string): Promise<string> => {
    const resolved = resolveR2Config(config);
    if (!resolved) {
      throw new Error("Brak konfiguracji R2 (R2_ENDPOINT/R2_BUCKET/R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY)");
    }
    if (!clientPromise) {
      clientPromise = import("@aws-sdk/client-s3").then(({ S3Client, PutObjectCommand }) => ({
        client: new S3Client({
          region: "auto",
          endpoint: resolved.endpoint,
          credentials: { accessKeyId: resolved.accessKeyId, secretAccessKey: resolved.secretAccessKey },
        }) as unknown as { send: (command: unknown) => Promise<unknown> },
        PutObjectCommand: PutObjectCommand as unknown as new (input: {
          Bucket: string;
          Key: string;
          Body: Buffer;
          ContentType: string;
          CacheControl: string;
        }) => unknown,
        bucket: resolved.bucket,
        base: resolved.base,
      }));
    }

    const { client, PutObjectCommand, bucket, base } = await clientPromise;
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        CacheControl: "public, max-age=31536000, immutable",
      })
    );
    return `${base}/${key}`;
  };
}

/** Upload do R2 (S3 API) — wspólny dla artykułów i defaultów kategorii. */
export async function uploadToR2(
  key: string,
  body: Buffer,
  contentType: string,
  config: R2Config = {}
): Promise<string> {
  return createR2Uploader(config)(key, body, contentType);
}

/**
 * Wgrywa zoptymalizowaną okładkę WebP na R2 pod kluczem z content-hashem (`articles/{slug}-{contentHash8}.webp`)
 * z nagłówkiem `Cache-Control: public, max-age=31536000, immutable`.
 */
export async function uploadOptimizedCoverToR2(
  buffer: Buffer,
  opts: { slug: string; r2?: R2Config; upload?: R2Uploader }
): Promise<UploadedOptimizedCover> {
  if (!Buffer.isBuffer(buffer) || buffer.byteLength === 0) {
    throw new Error("Pusty bufor okładki do wysłania na R2");
  }
  const contentHash8 = createHash("sha256").update(buffer).digest("hex").slice(0, 8);
  const key = buildContentHashedCoverKey(opts.slug, buffer);
  const uploader = opts.upload ?? createR2Uploader(opts.r2);
  const url = await uploader(key, buffer, "image/webp");
  return { key, url, contentHash8 };
}

/**
 * Wgrywa zoptymalizowane zdjęcie śródtekstowe WebP na R2 pod content-hash kluczem
 * (`articles/{safeSlug}-inline-{slotIndex}-{contentHash8}.webp`) z `Cache-Control: immutable`.
 */
export async function uploadOptimizedInlineToR2(
  buffer: Buffer,
  opts: { slug: string; slotIndex: number; r2?: R2Config; upload?: R2Uploader }
): Promise<UploadedOptimizedInline> {
  if (!Buffer.isBuffer(buffer) || buffer.byteLength === 0) {
    throw new Error("Pusty bufor zdjęcia inline do wysłania na R2");
  }
  const contentHash8 = createHash("sha256").update(buffer).digest("hex").slice(0, 8);
  const key = buildContentHashedInlineKey(opts.slug, opts.slotIndex, buffer);
  const uploader = opts.upload ?? createR2Uploader(opts.r2);
  const url = await uploader(key, buffer, "image/webp");
  return { key, url, contentHash8 };
}

/**
 * Awaryjny escape hatch (`generate-ai-media`): generuje WYŁĄCZNIE okładkę przez skonfigurowany
 * `IMAGE_PROVIDER` (`gemini` lub `fal`), bez obrazów śródtekstowych i bez cichego fallbacku na `defaults/*.webp`.
 */
export async function generateAiCoverOnly(input: GenerateAiCoverOnlyInput): Promise<GeneratedAiCoverResult> {
  const provider = input.image?.provider ?? DEFAULT_IMAGE_PROVIDER;
  if (provider === "off") {
    throw new Error("Generowanie okładki AI jest wyłączone (IMAGE_PROVIDER=off)");
  }

  const preflightError = checkMediaPreflight(provider, input.image, input.r2, input.deps);
  if (preflightError) {
    throw new Error(preflightError);
  }

  const timeoutMs = input.image?.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS;
  const coverScene =
    input.composedScene !== undefined
      ? sanitizeComposedScene(input.composedScene)
      : (
          await composeVisualScenePrompts(
            {
              title: input.title,
              category: input.category,
              techSummary: input.techSummary ?? null,
              promptHint: input.promptHint ?? null,
            },
            {
              brief: input.image?.brief,
              composeImageBrief: input.deps?.composeImageBrief,
            }
          )
        )?.cover_scene ?? "";
  const prompt =
    (coverScene ? buildPromptFromScene(coverScene) : "") ||
    buildEditorialImagePrompt({
      title: input.title,
      category: input.category,
      techSummary: input.techSummary ?? null,
      promptHint: input.promptHint ?? null,
    });

  const raw = await generateRawImage({
    prompt,
    provider,
    timeoutMs,
    image: input.image,
    deps: input.deps,
  });
  if (!raw || raw.byteLength === 0) {
    throw new Error("Generator obrazu zwrócił pusty bufor");
  }

  const webp = await renderWebp(raw);
  const uploaded = await uploadOptimizedCoverToR2(webp, {
    slug: input.slug,
    r2: input.r2,
    upload: input.deps?.upload,
  });

  return {
    key: uploaded.key,
    url: uploaded.url,
    contentHash8: uploaded.contentHash8,
    bytes: webp.byteLength,
    provider,
  };
}

/**
 * Fail-closed generacja pojedynczego zdjęcia śródtekstowego AI (np. regeneracja slotu `inline:<N>`):
 * generuje 1 obraz → `renderWebp` 1200×675 q80 → `uploadOptimizedInlineToR2` (content-hash).
 */
export async function generateSingleInlineAiImage(
  input: GenerateSingleInlineAiImageInput
): Promise<GeneratedSingleInlineAiImageResult> {
  if (!Number.isInteger(input.slotIndex) || input.slotIndex < 1) {
    throw new Error(`Nieprawidłowy slotIndex zdjęcia śródtekstowego: ${String(input.slotIndex)}`);
  }

  const provider = input.image?.provider ?? DEFAULT_IMAGE_PROVIDER;
  if (provider === "off") {
    throw new Error("Generowanie zdjęcia inline AI jest wyłączone (IMAGE_PROVIDER=off)");
  }

  const preflightError = checkMediaPreflight(provider, input.image, input.r2, input.deps);
  if (preflightError) {
    throw new Error(preflightError);
  }

  const timeoutMs = input.image?.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS;
  let inlineScene = "";
  if (input.composedScene !== undefined) {
    inlineScene = sanitizeComposedScene(input.composedScene);
  } else {
    const composedBrief = await composeVisualScenePrompts(
      {
        title: input.title,
        category: input.category,
        techSummary: input.techSummary ?? null,
        inlineSlots: [
          {
            slotIndex: input.slotIndex,
            sectionHeading: input.sectionHeading,
            sectionExcerpt: input.sectionExcerpt,
          },
        ],
        promptHint: input.promptHint ?? null,
      },
      {
        brief: input.image?.brief,
        composeImageBrief: input.deps?.composeImageBrief,
      }
    );
    inlineScene =
      composedBrief?.inline_scenes.find((item) => item.slot_index === input.slotIndex)?.scene ?? "";
  }
  const prompt =
    (inlineScene ? buildPromptFromScene(inlineScene) : "") ||
    buildInlineImagePrompt({
      title: input.title,
      category: input.category,
      techSummary: input.techSummary ?? null,
      sectionHeading: input.sectionHeading,
      sectionExcerpt: input.sectionExcerpt,
      slotIndex: input.slotIndex,
      promptHint: input.promptHint ?? null,
    });

  const raw = await generateRawImage({
    prompt,
    provider,
    timeoutMs,
    image: input.image,
    deps: input.deps,
  });
  if (!raw || raw.byteLength === 0) {
    throw new Error("Generator obrazu zwrócił pusty bufor");
  }

  const webp = await renderWebp(raw);
  const uploaded = await uploadOptimizedInlineToR2(webp, {
    slug: input.slug,
    slotIndex: input.slotIndex,
    r2: input.r2,
    upload: input.deps?.upload,
  });

  const alt = buildInlineImageAlt({
    title: input.title,
    sectionHeading: input.sectionHeading,
    slotIndex: input.slotIndex,
  });

  return {
    key: uploaded.key,
    url: uploaded.url,
    bytes: webp.byteLength,
    width: IMAGE_WIDTH,
    height: IMAGE_HEIGHT,
    contentHash8: uploaded.contentHash8,
    alt,
    provider,
  };
}

/**
 * Fail-closed regeneracja pełnego zestawu grafik AI artykułu (okładka + 1..2 inline wg `planInlineImageSlots`
 * i opcjonalnego `count` 1..3). Wszystkie pliki dostają klucze R2 z content-hashem, a figury w HTML
 * otrzymują jawny atrybut `data-media-kind="ai"`.
 */
export async function regenerateAllArticleAiMedia(
  input: RegenerateAllArticleAiMediaInput
): Promise<RegeneratedAllArticleAiMediaResult> {
  if (input.count !== undefined && (!Number.isInteger(input.count) || input.count < 1 || input.count > 3)) {
    throw new Error(`Nieprawidłowa liczba obrazów (count): ${String(input.count)} (dozwolone 1..3)`);
  }

  const provider = input.image?.provider ?? DEFAULT_IMAGE_PROVIDER;
  if (provider === "off") {
    throw new Error("Regeneracja mediów AI jest wyłączona (IMAGE_PROVIDER=off)");
  }

  const preflightError = checkMediaPreflight(provider, input.image, input.r2, input.deps);
  if (preflightError) {
    throw new Error(preflightError);
  }

  const uploader = input.deps?.upload ?? createR2Uploader(input.r2);
  const sharedDeps: MediaDeps = { ...input.deps, upload: uploader };

  // Usuń dotychczasowe <figure class="article-inline-figure"> przed planowaniem slotów.
  const $clean = cheerio.load(input.textContent || "", null, false);
  $clean("figure.article-inline-figure").remove();
  const cleanHtml = $clean.html();

  const slots =
    input.count === 1
      ? []
      : planInlineImageSlots(cleanHtml, {
          minImages: input.count ?? input.image?.minImages ?? DEFAULT_ARTICLE_IMAGES_MIN,
          maxImages: input.count ?? input.image?.maxImages ?? DEFAULT_ARTICLE_IMAGES_MAX,
        });

  const composedBrief = await composeVisualScenePrompts(
    {
      title: input.title,
      category: input.category,
      techSummary: input.techSummary ?? null,
      inlineSlots: slots.map((slot) => ({
        slotIndex: slot.slotIndex,
        sectionHeading: slot.sectionHeading,
        sectionExcerpt: slot.sectionExcerpt,
      })),
      promptHint: input.promptHint ?? null,
    },
    {
      brief: input.image?.brief,
      composeImageBrief: input.deps?.composeImageBrief,
    }
  );
  const inlineSceneBySlot = new Map<number, string>(
    (composedBrief?.inline_scenes ?? []).map((item) => [item.slot_index, item.scene])
  );

  const cover = await generateAiCoverOnly({
    slug: input.slug,
    title: input.title,
    category: input.category,
    techSummary: input.techSummary ?? null,
    promptHint: input.promptHint ?? null,
    composedScene: composedBrief?.cover_scene ?? null,
    image: input.image,
    r2: input.r2,
    deps: sharedDeps,
  });

  const usedAlts = new Set<string>();
  const inlineItems: RegeneratedInlineAiItem[] = [];

  for (const slot of slots) {
    const generated = await generateSingleInlineAiImage({
      slug: input.slug,
      title: input.title,
      category: input.category,
      slotIndex: slot.slotIndex,
      sectionHeading: slot.sectionHeading,
      sectionExcerpt: slot.sectionExcerpt,
      techSummary: input.techSummary ?? null,
      promptHint: input.promptHint ?? null,
      composedScene: inlineSceneBySlot.get(slot.slotIndex) ?? null,
      image: input.image,
      r2: input.r2,
      deps: sharedDeps,
    });

    let alt = generated.alt;
    if (usedAlts.has(alt.toLowerCase())) {
      const suffix = ` (${slot.slotIndex})`;
      alt = `${alt.slice(0, Math.max(0, ALT_MAX_LENGTH - suffix.length)).trimEnd()}${suffix}`;
    }
    usedAlts.add(alt.toLowerCase());

    inlineItems.push({
      ...generated,
      alt,
      slotIndex: slot.slotIndex,
      insertAfterBlockIndex: slot.insertAfterBlockIndex,
      sectionHeading: slot.sectionHeading,
    });
  }

  // Wstrzyknij nowe figury z data-media-kind="ai" (od końca, aby nie przesuwać indeksów).
  const $out = cheerio.load(cleanHtml, null, false);
  const blocks = $out.root().children(INLINE_BLOCK_SELECTOR).toArray();
  const sortedForInject = [...inlineItems].sort((a, b) => b.insertAfterBlockIndex - a.insertAfterBlockIndex);

  for (const item of sortedForInject) {
    if (!isSafeInlineImageUrl(item.url)) {
      throw new Error("Wygenerowany URL zdjęcia inline nie jest bezpiecznym adresem https://");
    }
    const targetBlock = blocks[item.insertAfterBlockIndex];
    if (!targetBlock) continue;
    const safeSrc = escapeHtmlAttr(item.url.trim());
    const safeAlt = escapeHtmlAttr(cleanPromptText(item.alt, ALT_MAX_LENGTH));
    const figureHtml = `<figure class="article-inline-figure" data-media-kind="ai"><img src="${safeSrc}" alt="${safeAlt}" width="${item.width}" height="${item.height}" loading="lazy" decoding="async" /></figure>`;
    $out(targetBlock).after(figureHtml);
  }

  return {
    cover,
    textContent: $out.html(),
    inline: inlineItems,
    provider,
  };
}

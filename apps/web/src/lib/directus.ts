const REQUEST_TIMEOUT_MS = 10_000;

export const SSR_CACHE_CONTROL = "public, s-maxage=3600, stale-while-revalidate=86400";
export const NO_STORE_CACHE_CONTROL = "no-store";

export interface DirectusConfig {
  baseUrl: string;
  token: string;
}

export interface Category {
  id: string;
  name: string;
  slug: string;
  description: string | null;
}

export interface Article {
  id: string;
  title: string;
  slug: string;
  source_url: string;
  image_url: string | null;
  /** Podpis/źródło zdjęcia prasowego wyświetlany pod okładką — tylko na widoku artykułu. */
  image_attribution?: string | null;
  text_content: string | null;
  tldr: unknown;
  tech_summary: unknown;
  published_at: string | null;
  created_at: string;
  category_id: string | null;
  /** JSONB `articles.external_refs` (budowane deterministycznie przez worker) — tylko na widoku artykułu. */
  external_refs?: unknown;
}

/** Rodzaj linku zewnętrznego zapisywanego przez worker (`cluster` → `verified` → `research` → `media`). */
export type ExternalRefKind = "cluster" | "verified" | "research" | "media";

export interface ExternalRef {
  title: string;
  url: string;
  source: string;
  kind: ExternalRefKind | null;
}

export interface TechSummary {
  podmiot: string;
  technologia: string;
  cel_wdrozenia: string;
}

export interface ArticleWithCategory extends Article {
  category: Category | null;
}

export interface ArticleQuery {
  limit?: number;
  offset?: number;
  categoryId?: string;
}

/** Listingi (`/`, `/kategoria/[slug]`) nie ciągną `external_refs` ani `image_attribution` — lżejszy payload. */
const ARTICLE_LIST_FIELDS =
  "id,title,slug,source_url,image_url,text_content,tldr,tech_summary,published_at,created_at,category_id";

const ARTICLE_DETAIL_FIELDS = `${ARTICLE_LIST_FIELDS},external_refs,image_attribution`;

/** Liczba kart na stronę — podzielna przez 3 (desktop), 2 (tablet) i 1 (mobile). */
export const ARTICLES_PER_PAGE = 12;

export interface RelatedArticlesQuery {
  excludeId: string;
  categoryId?: string | null;
  limit?: number;
}

export interface PaginatedArticlesQuery {
  page?: number;
  pageSize?: number;
  categoryId?: string;
}

export interface PaginatedArticles {
  items: Article[];
  page: number;
  pageSize: number;
  totalCount: number;
  totalPages: number;
}

export class DirectusError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "DirectusError";
  }
}

/** Buduje config z env; brak base URL lub tokenu to błąd konfiguracji, nie cichy request bez auth. */
export function resolveConfig(baseUrl: string | undefined, token: string | undefined): DirectusConfig {
  const normalized = baseUrl?.trim().replace(/\/+$/, "") ?? "";
  const trimmedToken = token?.trim() ?? "";
  if (!normalized) throw new Error("Brak DIRECTUS_URL");
  if (!trimmedToken) throw new Error("Brak DIRECTUS_PUBLIC_READ_TOKEN");
  return { baseUrl: normalized, token: trimmedToken };
}

/** Cache brzegowy dla SSR (Dokumentacja §2 / AGENTS §0). */
export function applyCacheHeaders(headers: Headers, cacheControl: string = SSR_CACHE_CONTROL): void {
  headers.set("Cache-Control", cacheControl);
}

export async function fetchCategories(config: DirectusConfig): Promise<Category[]> {
  const body = await request<{ data: Category[] }>(config, "categories", {
    fields: "id,name,slug,description",
    sort: "name",
    limit: 100,
  });
  return body.data;
}

export async function fetchPublishedArticles(
  config: DirectusConfig,
  { limit = 20, offset, categoryId }: ArticleQuery = {}
): Promise<Article[]> {
  const params: Record<string, string | number> = {
    fields: ARTICLE_LIST_FIELDS,
    "filter[status][_eq]": "published",
    sort: "-published_at,-id",
    limit,
  };
  if (typeof offset === "number" && Number.isFinite(offset) && offset > 0) params.offset = Math.floor(offset);
  if (categoryId) params["filter[category_id][_eq]"] = categoryId;

  const body = await request<{ data: Article[] }>(config, "articles", params);
  return body.data;
}

/** Strona listingu z licznikiem `totalCount` (Directus `meta=filter_count`). */
export async function fetchPublishedArticlesPage(
  config: DirectusConfig,
  { page = 1, pageSize = ARTICLES_PER_PAGE, categoryId }: PaginatedArticlesQuery = {}
): Promise<PaginatedArticles> {
  const safePageSize = Number.isFinite(pageSize) ? Math.max(1, Math.floor(pageSize)) : ARTICLES_PER_PAGE;
  const safePage = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;
  const offset = (safePage - 1) * safePageSize;

  const params: Record<string, string | number> = {
    fields: ARTICLE_LIST_FIELDS,
    "filter[status][_eq]": "published",
    sort: "-published_at,-id",
    limit: safePageSize,
    offset,
    meta: "filter_count",
  };
  if (categoryId) params["filter[category_id][_eq]"] = categoryId;

  const body = await request<{ data: Article[]; meta?: { filter_count?: unknown } }>(
    config,
    "articles",
    params
  );
  const items = Array.isArray(body.data) ? body.data : [];
  const totalCount = parseFilterCount(body.meta?.filter_count) ?? offset + items.length;
  const totalPages = totalCount > 0 ? Math.ceil(totalCount / safePageSize) : 0;

  return { items, page: safePage, pageSize: safePageSize, totalCount, totalPages };
}

/** `filter_count` bywa `number` lub numerycznym stringiem z drivera PG — inaczej fallback na `offset + items.length`. */
function parseFilterCount(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : null;
  }
  return null;
}

export interface HomeArticlesQuery {
  page?: number;
  pageSize?: number;
}

export interface HomeArticlesPage {
  /** Hero (artykuł nr 1) — wyłącznie na stronie 1; na stronach 2+ zawsze `null`. */
  hero: Article | null;
  /** Lista „Najnowsze wpisy” bez hero: strona 1 → artykuły nr 2..N+1, strona k → kolejne N pozycji od nr (k-1)·N+2. */
  items: Article[];
  page: number;
  pageSize: number;
  /** Wszystkie opublikowane artykuły (Directus `filter_count`). */
  totalCount: number;
  /** Pozycje listy bez hero (`totalCount - 1`). */
  listCount: number;
  /** Liczba stron listy liczona bez hero — strona 1 mieści hero + N pozycji listy. */
  totalPages: number;
}

/**
 * Strona główna z hero wykluczonym z listy „Najnowsze wpisy” (HERO-1).
 * Strona 1 czyta jedno okno `limit = N+1, offset = 0` (hero + pierwsza strona listy),
 * a strony 2+ czytają `limit = N, offset = 1 + (page-1)·N`, więc lista kontynuuje
 * od artykułu nr N+2 bez duplikatów i pominięć między stronami. Licznik stron
 * liczony jest od `totalCount - 1` (lista bez hero); przy samym hero wychodzi 0 stron
 * listy, czyli strona 1 z pustym stanem zamiast powielenia hero.
 */
export async function fetchHomeArticlesPage(
  config: DirectusConfig,
  { page = 1, pageSize = ARTICLES_PER_PAGE }: HomeArticlesQuery = {}
): Promise<HomeArticlesPage> {
  const safePageSize = Number.isFinite(pageSize) ? Math.max(1, Math.floor(pageSize)) : ARTICLES_PER_PAGE;
  const safePage = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;

  const offset = safePage === 1 ? 0 : 1 + (safePage - 1) * safePageSize;
  const limit = safePage === 1 ? safePageSize + 1 : safePageSize;

  const body = await request<{ data: Article[]; meta?: { filter_count?: unknown } }>(config, "articles", {
    fields: ARTICLE_LIST_FIELDS,
    "filter[status][_eq]": "published",
    sort: "-published_at,-id",
    limit,
    offset,
    meta: "filter_count",
  });

  const fetched = Array.isArray(body.data) ? body.data : [];
  const hero = safePage === 1 ? (fetched[0] ?? null) : null;
  const items = safePage === 1 ? fetched.slice(1) : fetched;

  const totalCount = parseFilterCount(body.meta?.filter_count) ?? offset + fetched.length;
  const listCount = Math.max(0, totalCount - 1);
  const totalPages = listCount > 0 ? Math.ceil(listCount / safePageSize) : 0;

  return { hero, items, page: safePage, pageSize: safePageSize, totalCount, listCount, totalPages };
}

/** Komunikat pustego stanu listy „Najnowsze wpisy”: przy samym hero inny tekst niż przy zerze artykułów. */
export function homeEmptyListMessage(hasHero: boolean): string {
  return hasHero
    ? "Brak kolejnych opublikowanych artykułów. Worker dopiero rozgrzewa kombajn."
    : "Brak opublikowanych artykułów. Worker dopiero rozgrzewa kombajn.";
}

export async function fetchArticleBySlug(config: DirectusConfig, slug: string): Promise<Article | null> {
  const body = await request<{ data: Article[] }>(config, "articles", {
    fields: ARTICLE_DETAIL_FIELDS,
    "filter[status][_eq]": "published",
    "filter[slug][_eq]": slug,
    limit: 1,
  });
  return body.data[0] ?? null;
}

/** Lekki widok artykułu wyłącznie na potrzeby sitemapy — bez treści, mediów i TL;DR. */
export interface SitemapArticle {
  slug: string;
  category_id: string | null;
  published_at: string | null;
  created_at: string;
}

const SITEMAP_ARTICLE_FIELDS = "slug,category_id,published_at,created_at";

/** Rozmiar strony pobierania do sitemapy — Directus domyślnie ucina wyniki, więc przewijamy offsetem. */
export const SITEMAP_FETCH_PAGE_SIZE = 100;

/**
 * Wszystkie opublikowane artykuły do sitemapy, strona po stronie (bez ucinającego limitu):
 * kończymy na krótkiej stronie albo gdy licznik `filter_count` jest już w całości pobrany.
 * Wyłącznie `status=published` — drafty nigdy nie trafiają do sitemapy.
 */
export async function fetchAllPublishedArticlesForSitemap(config: DirectusConfig): Promise<SitemapArticle[]> {
  const collected: SitemapArticle[] = [];
  let offset = 0;

  for (;;) {
    const body = await request<{ data: SitemapArticle[]; meta?: { filter_count?: unknown } }>(
      config,
      "articles",
      {
        fields: SITEMAP_ARTICLE_FIELDS,
        "filter[status][_eq]": "published",
        sort: "-published_at,-id",
        limit: SITEMAP_FETCH_PAGE_SIZE,
        offset,
        meta: "filter_count",
      }
    );
    const items = Array.isArray(body.data) ? body.data : [];
    collected.push(...items);

    const totalCount = parseFilterCount(body.meta?.filter_count);
    if (items.length < SITEMAP_FETCH_PAGE_SIZE) break;
    if (totalCount !== null && collected.length >= totalCount) break;
    offset += SITEMAP_FETCH_PAGE_SIZE;
  }

  return collected;
}

/**
 * Powiązane artykuły do sekcji „Czytaj dalej”: najpierw z tej samej kategorii,
 * w razie niedoboru uzupełnione najnowszymi wpisami z innych działów (wyłącznie `ARTICLE_LIST_FIELDS`).
 */
export async function fetchRelatedArticles(
  config: DirectusConfig,
  { excludeId, categoryId = null, limit = 3 }: RelatedArticlesQuery
): Promise<Article[]> {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 3;
  const seen = new Set<string>([excludeId]);
  const collected: Article[] = [];

  const appendUnique = (items: Article[]) => {
    for (const item of items) {
      if (collected.length >= safeLimit) break;
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      collected.push(item);
    }
  };

  if (categoryId) {
    const sameCategory = await request<{ data: Article[] }>(config, "articles", {
      fields: ARTICLE_LIST_FIELDS,
      "filter[status][_eq]": "published",
      "filter[category_id][_eq]": categoryId,
      "filter[id][_neq]": excludeId,
      sort: "-published_at,-id",
      limit: safeLimit,
    });
    appendUnique(Array.isArray(sameCategory.data) ? sameCategory.data : []);
  }

  if (collected.length < safeLimit) {
    const fallback = await request<{ data: Article[] }>(config, "articles", {
      fields: ARTICLE_LIST_FIELDS,
      "filter[status][_eq]": "published",
      "filter[id][_neq]": excludeId,
      sort: "-published_at,-id",
      limit: safeLimit + collected.length,
    });
    appendUnique(Array.isArray(fallback.data) ? fallback.data : []);
  }

  return collected;
}

export function categoryById(categories: Category[], id: string | null): Category | null {
  if (!id) return null;
  return categories.find((category) => category.id === id) ?? null;
}

export function categoryBySlug(categories: Category[], slug: string): Category | null {
  return categories.find((category) => category.slug === slug) ?? null;
}

export function publishedDate(article: Article): string | null {
  return article.published_at ?? article.created_at ?? null;
}

export function formatDate(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("pl-PL", { dateStyle: "long" }).format(date);
}

export function normalizeTldr(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export function normalizeTechSummary(value: unknown): TechSummary | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const podmiot = typeof record.podmiot === "string" ? record.podmiot.trim() : "";
  const technologia = typeof record.technologia === "string" ? record.technologia.trim() : "";
  const cel = typeof record.cel_wdrozenia === "string" ? record.cel_wdrozenia.trim() : "";
  if (!podmiot || !technologia || !cel) return null;
  return { podmiot, technologia, cel_wdrozenia: cel };
}

/** Tylko http(s) bez Basic Auth — link „Źródło:” doklejany w kodzie, nigdy z LLM. */
export function safeSourceUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** Twardy cap linków zewnętrznych — zgodny z `MAX_EXTERNAL_REFS` w workerze. */
export const MAX_EXTERNAL_REFS = 6;

/** Osobny budżet linków źródeł zdjęć prasowych (`kind: "media"`), wyświetlanych zawsze na końcu listy. */
export const MAX_MEDIA_EXTERNAL_REFS = 6;

const EXTERNAL_REF_MAX_TITLE = 160;
const EXTERNAL_REF_MAX_SOURCE = 80;
const EXTERNAL_REF_KINDS = new Set<ExternalRefKind>(["cluster", "verified", "research", "media"]);

/**
 * Bezpieczna normalizacja JSONB `articles.external_refs` do renderu SSR:
 * tylko http(s) bez Basic Auth, dedup po znormalizowanym URL i wariantach językowych (`/zh/...`),
 * bez URL-a głównego źródła; osobne budżety dla wpisów redakcyjnych (`MAX_EXTERNAL_REFS`)
 * i zdjęć prasowych (`MAX_MEDIA_EXTERNAL_REFS`), z gwarancją kolejności (redakcyjne najpierw,
 * `kind: "media"` zawsze na końcu) oraz priorytetem wpisu redakcyjnego przy kolizji URL.
 */
export function normalizeExternalRefs(value: unknown, excludeUrl?: string | null): ExternalRef[] {
  const list = toExternalRefList(value);
  if (list.length === 0) return [];

  const excludedKey = typeof excludeUrl === "string" ? externalRefKey(excludeUrl) : null;
  const excludedLang = typeof excludeUrl === "string" ? languageVariantKey(excludeUrl) : null;
  const seen = new Set<string>();
  const seenLangKeys = new Map<string, boolean>();
  const editorialRefs: ExternalRef[] = [];
  const mediaRefs: ExternalRef[] = [];

  const collect = (mediaOnly: boolean, target: ExternalRef[], limit: number) => {
    for (const item of list) {
      if (target.length >= limit) break;
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const record = item as Record<string, unknown>;
      if (typeof record.url !== "string") continue;

      const kind =
        typeof record.kind === "string" && EXTERNAL_REF_KINDS.has(record.kind as ExternalRefKind)
          ? (record.kind as ExternalRefKind)
          : null;
      if ((kind === "media") !== mediaOnly) continue;

      const key = externalRefKey(record.url);
      if (!key) continue;
      const safeUrl = safeSourceUrl(record.url.trim());
      if (!safeUrl) continue;
      if (excludedKey !== null && key === excludedKey) continue;

      const lang = languageVariantKey(safeUrl);
      if (
        lang &&
        excludedLang &&
        lang.key === excludedLang.key &&
        (lang.hadLocale || excludedLang.hadLocale)
      ) {
        continue;
      }

      if (seen.has(key)) continue;
      if (lang && seenLangKeys.has(lang.key) && (lang.hadLocale || seenLangKeys.get(lang.key))) {
        continue;
      }

      seen.add(key);
      if (lang) seenLangKeys.set(lang.key, lang.hadLocale || Boolean(seenLangKeys.get(lang.key)));

      const source = trimmedText(record.source, EXTERNAL_REF_MAX_SOURCE) || sourceHost(safeUrl);
      const title = trimmedText(record.title, EXTERNAL_REF_MAX_TITLE) || source;

      target.push({ title: title || "źródło", url: safeUrl, source, kind });
    }
  };

  collect(false, editorialRefs, MAX_EXTERNAL_REFS);
  collect(true, mediaRefs, MAX_MEDIA_EXTERNAL_REFS);

  return [...editorialRefs, ...mediaRefs];
}

const LOCALE_PREFIX_RE =
  /^\/(?:zh(?:-(?:cn|tw|hk|hans|hant))?|en(?:-(?:us|gb|au|ca))?|pt(?:-(?:br|pt))?|es(?:-(?:es|mx|419))?|fr(?:-(?:fr|ca))?|de(?:-(?:de|at|ch))?|pl|it|nl|ru|uk|ja|ko|ar|tr|vi|hi|cs|sk|ro|hu|sv|da|no|fi)(\/.+)$/i;

/** Klucz wykrywania wariantów językowych tego samego artykułu na tym samym hoście (np. `/zh/slug` vs `/slug`). */
function languageVariantKey(rawUrl: string): { key: string; hadLocale: boolean } | null {
  const safeUrl = safeSourceUrl(rawUrl.trim());
  if (!safeUrl) return null;
  try {
    const url = new URL(safeUrl);
    const host = url.hostname.replace(/^www\./i, "").toLowerCase();
    const cleanPath = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
    if (!cleanPath) return null;
    const match = cleanPath.match(LOCALE_PREFIX_RE);
    const canonicalPath = (match ? match[1] : cleanPath).toLowerCase();
    return {
      key: `${host}${canonicalPath}${url.search.toLowerCase()}`,
      hadLocale: Boolean(match),
    };
  } catch {
    return null;
  }
}

/** JSONB bywa tablicą, stringiem JSON (defensywnie) albo śmieciem — zawsze kończymy na tablicy. */
function toExternalRefList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/** Klucz dedup: origin + ścieżka bez końcowego `/` dla roota + query, lowercase. */
function externalRefKey(rawUrl: string): string | null {
  const safeUrl = safeSourceUrl(rawUrl.trim());
  if (!safeUrl) return null;
  try {
    const url = new URL(safeUrl);
    const path = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
    return `${url.origin}${path}${url.search}`.toLowerCase();
  } catch {
    return null;
  }
}

function trimmedText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function sourceHost(value: string): string {
  try {
    return new URL(value).hostname.replace(/^www\./, "");
  } catch {
    return value;
  }
}

export const DEFAULT_MEDIA_BASE_URL = "https://media.kombain.pl";

const KNOWN_CATEGORY_SLUGS = new Set([
  "ai-i-automatyzacja",
  "rolnictwo-precyzyjne",
  "inteligentne-maszyny-i-drony",
  "biotechnologia-i-nauka",
  "agroenergetyka",
  "biznes-agtech-i-prawo",
]);

export interface ResolvedArticleImage {
  src: string;
  isFallback: boolean;
}

export function articleImage(article: Article): string | null {
  return typeof article.image_url === "string" && article.image_url.length > 0 ? article.image_url : null;
}

/** URL domyślnej grafiki kategorii na R2 (defaults/{slug}.webp) dla 6 znanych działów. */
export function categoryDefaultImage(categorySlug: string | null | undefined): string | null {
  if (!categorySlug) return null;
  const normalized = categorySlug.trim().toLowerCase();
  if (!KNOWN_CATEGORY_SLUGS.has(normalized)) return null;
  return `${DEFAULT_MEDIA_BASE_URL}/defaults/${normalized}.webp`;
}

/** Rozwiązuje okładkę artykułu: walidowany URL z artykułu lub fallback na default kategorii. */
export function resolveArticleImage(
  article: Pick<Article, "image_url">,
  categorySlug?: string | null
): ResolvedArticleImage | null {
  if (typeof article.image_url === "string" && article.image_url.trim().length > 0) {
    const safeUrl = safeSourceUrl(article.image_url.trim());
    if (safeUrl) return { src: safeUrl, isFallback: false };
  }
  const fallback = categoryDefaultImage(categorySlug);
  return fallback ? { src: fallback, isFallback: true } : null;
}

/** Sprawdza, czy URL wskazuje na tekstową grafikę domyślną kategorii (defaults/*.webp). */
export function isDefaultCategoryImageUrl(url: string): boolean {
  return /\/defaults\/[^/]+\.webp(?:[?#]|$)/i.test(url);
}

/** Domyślny podpis wyświetlany pod grafikami wygenerowanymi przez AI (okładka i zdjęcia śródtekstowe). */
export const AI_IMAGE_ATTRIBUTION = "Grafika wygenerowana z pomocą AI";

/** Podpis/źródło okładki — zdjęcia prasowe zachowują atrybucję, realne grafiki bez atrybucji dostają podpis AI, a fallback kategorii pozostaje bez podpisu. */
export function resolveHeroAttribution(
  article: Pick<Article, "image_attribution">,
  image: ResolvedArticleImage | null
): string | null {
  if (!image || image.isFallback || isDefaultCategoryImageUrl(image.src)) return null;
  const trimmed = typeof article.image_attribution === "string" ? article.image_attribution.trim() : "";
  return trimmed.length > 0 ? trimmed : AI_IMAGE_ATTRIBUTION;
}

const INLINE_FIGURE_BLOCK_RE = /(<figure\b([^>]*)>)([\s\S]*?)(<\/figure>)/gi;
const CLASS_ATTR_RE = /(?:^|\s)class\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const MEDIA_KIND_ATTR_RE = /(?:^|\s)data-media-kind\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const FIGCAPTION_TAG_RE = /<figcaption\b/i;

/**
 * Dopisuje podpis AI do śródtekstowych `<figure class="article-inline-figure">` bez własnego `<figcaption>`,
 * z wyjątkiem zdjęć prasowych (`data-media-kind="press"`). Operacja jest idempotentna i nie modyfikuje reszty HTML.
 */
export function annotateArticleInlineMediaHtml(html: string | null): string {
  if (!html) return "";
  return html.replace(
    INLINE_FIGURE_BLOCK_RE,
    (fullMatch, openTag: string, attrs: string, inner: string, closeTag: string) => {
      const classMatch = CLASS_ATTR_RE.exec(attrs);
      const classValue = classMatch ? (classMatch[1] ?? classMatch[2] ?? "") : "";
      if (!classValue.split(/\s+/).includes("article-inline-figure")) return fullMatch;

      if (FIGCAPTION_TAG_RE.test(inner)) return fullMatch;

      const kindMatch = MEDIA_KIND_ATTR_RE.exec(attrs);
      const mediaKind = kindMatch ? (kindMatch[1] ?? kindMatch[2] ?? "").trim().toLowerCase() : "";
      if (mediaKind === "press") return fullMatch;

      return `${openTag}${inner}<figcaption>${AI_IMAGE_ATTRIBUTION}</figcaption>${closeTag}`;
    }
  );
}

/** Tło foto-kafelka kategorii: realne zdjęcie najnowszego artykułu w kategorii (pomija tekstowe defaults/*.webp). */
export function resolveCategoryTileImage(
  category: Pick<Category, "id" | "slug">,
  articles: Pick<Article, "category_id" | "image_url">[]
): string | null {
  for (const article of articles) {
    if (article.category_id !== category.id) continue;
    const safeUrl = article.image_url ? safeSourceUrl(article.image_url.trim()) : null;
    if (safeUrl && !isDefaultCategoryImageUrl(safeUrl)) return safeUrl;
  }
  return null;
}

/** Opis SEO artykułu wyłącznie z istniejących danych (TL;DR → zajawka → tytuł). */
export function articleMetaDescription(
  article: Pick<Article, "title" | "text_content">,
  tldr: string[]
): string {
  const firstPoint = tldr[0]?.trim();
  if (firstPoint) return firstPoint;
  const summary = excerpt(article.text_content, 160);
  if (summary) return summary;
  return article.title;
}

/** Poprawna polska odmiana słowa „materiał” dla liczników na listingach. */
export function pluralizeMaterials(count: number): string {
  const abs = Math.abs(count);
  const mod100 = abs % 100;
  const mod10 = abs % 10;
  if (abs === 1) return "materiał";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return "materiały";
  return "materiałów";
}

const WORDS_PER_MINUTE = 200;

function stripHtmlText(html: string | null): string {
  if (!html) return "";
  return html
    .replace(/<figure\b[^>]*>[\s\S]*?<\/figure>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/** Szacowany czas czytania artykułu w minutach (~200 słów/min, 0 dla pustego tekstu). */
export function estimateReadingTime(html: string | null): number {
  const text = stripHtmlText(html);
  if (!text) return 0;
  const words = text.split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.ceil(words / WORDS_PER_MINUTE));
}

export function formatReadingTime(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return "";
  return `${Math.floor(minutes)} min czytania`;
}

/** Zajawka z HTML redaktora; bez tagów, encje basic, cięcie na granicy słowa. */
export function excerpt(html: string | null, max = 160): string {
  const text = stripHtmlText(html);
  if (!text) return "";
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const boundary = cut.lastIndexOf(" ");
  return `${(boundary > max * 0.6 ? cut.slice(0, boundary) : cut).trim()}…`;
}

async function request<T>(
  config: DirectusConfig,
  collection: string,
  params: Record<string, string | number>
): Promise<T> {
  const url = new URL(`${config.baseUrl}/items/${collection}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));

  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${config.token}`,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new DirectusError(response.status, `Directus ${response.status} (${collection})`);
  }

  return (await response.json()) as T;
}

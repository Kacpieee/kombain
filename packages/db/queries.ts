import type { QueryResult, QueryResultRow } from "pg";

// 8 zapytań 1:1 z n8n, wyłącznie parametry dolarowe (Dokumentacja §3 + §4).

export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<R>>;
}

export type SourceType = "rss" | "scraper";
export type ArticleStatus = "published" | "rejected" | "draft" | "scheduled";

export const MEDIA_STATUSES = ["pending_media", "ready", "ai", "default"] as const;
export type MediaStatus = (typeof MEDIA_STATUSES)[number];

export interface SourceRow {
  id: string;
  name: string;
  url: string;
  type: SourceType;
  link_selector: string | null;
  priority: number;
  language: string;
  consecutive_errors: number;
  last_error: string | null;
  fetch_interval_minutes: number;
  last_checked_at: Date | null;
}

export interface TagInput {
  name: string;
  slug: string;
}

export interface TagRow {
  id: string;
  name: string;
  slug: string;
}

export interface InsertArticleInput {
  status: Exclude<ArticleStatus, "rejected">;
  sourceId: string | null;
  categoryId: string;
  title: string;
  slug: string | null;
  sourceUrl: string;
  imageUrl?: string | null;
  imageAttribution?: string | null;
  imageSourceUrl?: string | null;
  mediaStatus?: MediaStatus | null;
  textHtml?: string | null;
  tldr?: unknown;
  techSummary?: unknown;
  rejectionReason?: string | null;
  needsHumanCheck?: boolean;
  externalRefs?: unknown;
}

export interface PendingMediaArticleRow {
  id: string;
  title: string;
  slug: string | null;
  source_url: string;
  tech_summary: unknown;
  created_at: Date;
  category_name: string | null;
}

export interface ArticleForMediaAttachRow {
  id: string;
  slug: string | null;
  title: string;
  source_url: string;
  status: ArticleStatus;
  media_status: MediaStatus | null;
  needs_human_check: boolean;
  tech_summary: unknown;
  category_id: string | null;
  category_name: string | null;
  external_refs?: unknown;
}

export interface UpdateArticleMediaInput {
  articleId: string;
  imageUrl: string | null;
  imageAttribution: string | null;
  imageSourceUrl: string | null;
  mediaStatus: MediaStatus | null;
  externalRefs?: unknown[] | null;
  publish?: boolean;
}

export interface UpdatedArticleMediaRow {
  id: string;
  slug: string | null;
  status: ArticleStatus;
  image_url: string | null;
  image_attribution: string | null;
  image_source_url: string | null;
  media_status: MediaStatus | null;
  needs_human_check: boolean;
  published_at: Date | null;
}

export interface InlineMediaMetaEntry {
  r2_key: string;
  url: string;
  attribution: string;
  source_page_url: string;
  attached_at: string;
}

export interface ListArticlesForMediaOptions {
  status?: "all" | "published" | "draft" | "scheduled";
  limit?: number;
  search?: string;
}

export interface ArticleMediaListRow {
  id: string;
  article_no: number;
  slug: string | null;
  title: string;
  status: Exclude<ArticleStatus, "rejected">;
  media_status: MediaStatus | null;
  needs_human_check: boolean;
  image_url: string | null;
  image_attribution: string | null;
  text_content: string | null;
  category_name: string | null;
  category_slug: string | null;
  published_at: Date | null;
  created_at: Date;
}

export interface ArticleForMediaRow {
  id: string;
  article_no: number;
  slug: string | null;
  title: string;
  source_url: string;
  status: ArticleStatus;
  media_status: MediaStatus | null;
  needs_human_check: boolean;
  image_url: string | null;
  image_attribution: string | null;
  image_source_url: string | null;
  inline_media_meta: InlineMediaMetaEntry[];
  external_refs: unknown;
  text_content: string | null;
  tech_summary: unknown;
  category_id: string | null;
  category_name: string | null;
  category_slug: string | null;
  published_at: Date | null;
  created_at: Date;
}

export interface ArticleMediaMatchSummary {
  id: string;
  article_no: number;
  slug: string | null;
  title: string;
}

export type ResolveArticleForMediaResult =
  | { ok: true; article: ArticleForMediaRow }
  | {
      ok: false;
      reason: "invalid" | "not_found" | "ambiguous";
      matches?: ArticleMediaMatchSummary[];
    };

export interface UpdateArticleMediaContentInput {
  articleId: string;
  imageUrl?: string | null;
  imageAttribution?: string | null;
  imageSourceUrl?: string | null;
  mediaStatus?: MediaStatus | null;
  textContent?: string | null;
  inlineMediaMeta?: InlineMediaMetaEntry[];
  externalRefs?: unknown[] | null;
  publish?: boolean;
}

export interface UpdatedArticleMediaContentRow {
  id: string;
  article_no: number;
  slug: string | null;
  status: ArticleStatus;
  image_url: string | null;
  image_attribution: string | null;
  image_source_url: string | null;
  media_status: MediaStatus | null;
  inline_media_meta: InlineMediaMetaEntry[];
  text_content: string | null;
  needs_human_check: boolean;
  published_at: Date | null;
}

export interface ScheduledArticleRow {
  id: string;
  article_no: number;
  slug: string | null;
  title: string;
  category_slug: string | null;
  media_status: MediaStatus | null;
  needs_human_check: boolean;
  published_at: Date | null;
}

export interface ScheduleArticleResultRow {
  id: string;
  article_no: number;
  slug: string | null;
  title: string;
  status: ArticleStatus;
  category_slug: string | null;
  media_status: MediaStatus | null;
  needs_human_check: boolean;
  published_at: Date | null;
}

export interface PromotedScheduledArticleRow {
  id: string;
  article_no: number;
  slug: string | null;
  title: string;
  category_slug: string | null;
  published_at: Date;
}

export interface BlockedDueScheduledArticleRow {
  id: string;
  article_no: number;
  slug: string | null;
  title: string;
  category_id: string | null;
  category_slug: string | null;
  media_status: MediaStatus | null;
  needs_human_check: boolean;
  published_at: Date;
  missing_reasons: string[];
}

const json = (value: unknown): string | null => (value === undefined || value === null ? null : JSON.stringify(value));

// 1. Aktywne źródła (ingestion.ts) — najdawniej sprawdzone najpierw, potem wg priorytetu.
export async function fetchActiveSources(db: Queryable): Promise<SourceRow[]> {
  const { rows } = await db.query<SourceRow>(
    `SELECT id, name, url, type, link_selector, priority, language, consecutive_errors, last_error,
            fetch_interval_minutes, last_checked_at
     FROM sources
     WHERE is_active = true
     ORDER BY last_checked_at ASC NULLS FIRST, priority DESC, name ASC`
  );
  return rows;
}

/** Healthcheck źródeł: udany przebieg zeruje licznik błędów. */
export async function markSourceChecked(db: Queryable, sourceId: string): Promise<void> {
  await db.query(
    `UPDATE sources SET last_checked_at = NOW(), consecutive_errors = 0, last_error = NULL WHERE id = $1`,
    [sourceId]
  );
}

export interface RecordSourceErrorOptions {
  /**
   * Auto-pauza po tylu kolejnych błędach.
   * Brak opcji albo wartość niefinitywna (`undefined`/`NaN`/`±Infinity`) wyłącza auto-pauzę;
   * każda skończona liczba (w tym `0` lub ujemna) jest obcinana i klamrowana do `>= 1`.
   */
  autoPauseAfter?: number;
}

const SECRET_QUERY_KEYS = ["x-api-key", "api_key", "apikey", "access_token", "token", "key"];
const MAX_SOURCE_ERROR_LENGTH = 2000;

/**
 * Redakcja sekretów przed zapisem do `sources.last_error` (widoczne w Directusie):
 * query stringi, Basic Auth w URL oraz nagłówki `Authorization` / `x-api-key` / `x-goog-api-key`.
 */
function redactSecrets(text: string): string {
  let out = text;
  out = out.replace(/(https?:\/\/)[^/\s:?#@"'`]*:[^/\s?#@"'`]+@/gi, "$1***:***@");
  out = out.replace(/(\bAuthorization["']?\s*:\s*["']?(?:Bearer|Basic|Key)\s+)[^\s"',;}\]]+/gi, "$1***");
  out = out.replace(/(\b(?:x-api-key|x-goog-api-key)["']?\s*:\s*["']?)[^\s"',;}\]]+/gi, "$1***");
  for (const key of SECRET_QUERY_KEYS) {
    const escaped = key.replace(/-/g, "\\-");
    out = out.replace(new RegExp("(" + escaped + "=)[^&\\s]*", "gi"), "$1***");
  }
  return out.slice(0, MAX_SOURCE_ERROR_LENGTH);
}

/**
 * Healthcheck źródeł: inkrementuje licznik błędów w jednym atomowym UPDATE
 * (brak wyścigu dwóch równoległych runów) i opcjonalnie pauzuje źródło po progu.
 * Zwraca nowy stan albo `null` gdy źródło nie istnieje.
 */
export async function recordSourceError(
  db: Queryable,
  sourceId: string,
  error: string,
  options?: RecordSourceErrorOptions
): Promise<{ consecutive_errors: number; is_active: boolean } | null> {
  const rawThreshold = options?.autoPauseAfter;
  const autoPauseAfter =
    typeof rawThreshold === "number" && Number.isFinite(rawThreshold) ? Math.max(1, Math.trunc(rawThreshold)) : null;
  const message = redactSecrets(typeof error === "string" ? error : String(error ?? ""));

  const { rows } = await db.query<{ consecutive_errors: number; is_active: boolean }>(
    `UPDATE sources SET
       last_checked_at = NOW(),
       consecutive_errors = consecutive_errors + 1,
       last_error = $2,
       is_active = CASE
         WHEN $3::int IS NOT NULL AND consecutive_errors + 1 >= $3::int THEN false
         ELSE is_active
       END
     WHERE id = $1
     RETURNING consecutive_errors, is_active`,
    [sourceId, message, autoPauseAfter]
  );
  return rows[0] ?? null;
}

export interface UrlDuplicateOptions {
  /**
   * Wariant A: `true` przepuszcza ponowną próbę `draft` (review/LLM fail),
   * domyślnie `draft` blokuje — chroni crona przed pętlą kosztów.
   */
  allowDraftRetry?: boolean;
}

// 2. Deduplikacja URL przed scrapem (SELECT 1 ... LIMIT 1)
export async function checkUrlDuplicate(
  db: Queryable,
  sourceUrl: string,
  options?: UrlDuplicateOptions
): Promise<boolean> {
  const sql =
    options?.allowDraftRetry === true
      ? `SELECT 1 AS found FROM articles WHERE source_url = $1 AND status IN ('published', 'rejected', 'scheduled') LIMIT 1`
      : `SELECT 1 AS found FROM articles WHERE source_url = $1 LIMIT 1`;
  const result = await db.query(sql, [sourceUrl]);
  return result.rowCount !== null && result.rowCount > 0;
}

export interface BatchKnownUrlsOptions {
  /** Domyślnie `true`: `draft` liczy się jako znany URL (oszczędza koszty LLM). */
  includeDrafts?: boolean;
}

/** Deduplikacja paczki URL-i jednym zapytaniem (fan-out 15 URL × 30–50 źródeł). */
export async function batchCheckKnownUrls(
  db: Queryable,
  urls: string[],
  options?: BatchKnownUrlsOptions
): Promise<Set<string>> {
  const known = new Set<string>();
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const url of urls ?? []) {
    if (typeof url !== "string") continue;
    const candidate = url.trim();
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    unique.push(candidate);
  }
  if (unique.length === 0) return known;

  const includeDrafts = options?.includeDrafts ?? true;
  const sql = includeDrafts
    ? `SELECT source_url FROM articles WHERE source_url = ANY($1::text[])`
    : `SELECT source_url FROM articles WHERE source_url = ANY($1::text[]) AND status IN ('published', 'rejected', 'scheduled')`;
  const { rows } = await db.query<{ source_url: string }>(sql, [unique]);
  for (const row of rows) known.add(row.source_url);
  return known;
}

/** Dzienny cap publikacji (MAX_PUBLISHED_PER_RUN × liczba runów na dobę). */
export async function countPublishedLast24h(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM articles
     WHERE status = 'published'
       AND published_at >= NOW() - INTERVAL '24 hours'
       AND published_at <= NOW()`
  );
  return Number(rows[0]?.count ?? 0);
}

// 3. Kontekst historyczny Bramkarza (30 dni, published + scheduled, twardy limit wierszy)
export const DEFAULT_HISTORY_30D_LIMIT = 100;
export const MAX_HISTORY_30D_LIMIT = 500;

export async function fetchHistoricalContext30d(
  db: Queryable,
  limit: number = DEFAULT_HISTORY_30D_LIMIT
): Promise<Array<{ title: string; tech_summary: unknown }>> {
  const safeLimit = Number.isFinite(limit)
    ? Math.min(MAX_HISTORY_30D_LIMIT, Math.max(1, Math.trunc(limit)))
    : DEFAULT_HISTORY_30D_LIMIT;
  const { rows } = await db.query<{ title: string; tech_summary: unknown }>(
    `SELECT title, tech_summary FROM articles
     WHERE status IN ('published', 'scheduled') AND created_at > NOW() - INTERVAL '30 days'
     ORDER BY created_at DESC
     LIMIT $1`,
    [safeLimit]
  );
  return rows;
}

// 4. Odrzut permanentny (za krótki / gatekeeper) — dedup blokuje ponowienie
export async function insertRejected(
  db: Queryable,
  p: { title: string; sourceUrl: string; reason: string; sourceId: string | null }
): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO articles (title, source_url, status, rejection_reason, source_id)
     VALUES ($1, $2, 'rejected', $3, $4)
     ON CONFLICT (source_url) DO NOTHING
     RETURNING id`,
    [p.title, p.sourceUrl, p.reason, p.sourceId]
  );
  return rows[0]?.id ?? null;
}

// 5. Kategoria po nazwie z enuma Bramkarza
export async function getCategoryId(db: Queryable, name: string): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(`SELECT id FROM categories WHERE name = $1 LIMIT 1`, [name]);
  return rows[0]?.id ?? null;
}

// 6. Zapis published/draft z retry po source_url; rejected jest nieodwracalny
export async function insertArticle(db: Queryable, p: InsertArticleInput): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO articles (
       source_id, category_id, status, title, slug, source_url,
       image_url, text_content, tldr, tech_summary, rejection_reason, needs_human_check, published_at,
       external_refs, image_attribution, image_source_url, media_status
     )
     VALUES (
       $1, $2, $3::varchar, $4, $5, $6,
       $7, $8, $9::jsonb, $10::jsonb, $11, $12,
       CASE WHEN $3::varchar = 'published' THEN NOW() ELSE NULL END,
       $13::jsonb, $14, $15, $16
     )
     ON CONFLICT (source_url) DO UPDATE SET
       source_id = EXCLUDED.source_id,
       category_id = EXCLUDED.category_id,
       status = EXCLUDED.status,
       title = EXCLUDED.title,
       slug = EXCLUDED.slug,
       image_url = EXCLUDED.image_url,
       text_content = EXCLUDED.text_content,
       tldr = EXCLUDED.tldr,
       tech_summary = EXCLUDED.tech_summary,
       rejection_reason = EXCLUDED.rejection_reason,
       needs_human_check = EXCLUDED.needs_human_check,
       external_refs = EXCLUDED.external_refs,
       image_attribution = EXCLUDED.image_attribution,
       image_source_url = EXCLUDED.image_source_url,
       media_status = EXCLUDED.media_status,
       published_at = CASE WHEN EXCLUDED.status = 'published' THEN NOW() ELSE articles.published_at END
     WHERE articles.status <> 'rejected'
     RETURNING id`,
    [
      p.sourceId,
      p.categoryId,
      p.status,
      p.title,
      p.slug,
      p.sourceUrl,
      p.imageUrl ?? null,
      p.textHtml ?? null,
      json(p.tldr),
      json(p.techSummary),
      p.rejectionReason ?? null,
      p.needsHumanCheck ?? false,
      json(p.externalRefs),
      p.imageAttribution ?? null,
      p.imageSourceUrl ?? null,
      p.mediaStatus ?? null,
    ]
  );
  return rows[0]?.id ?? null;
}

export const DEFAULT_PENDING_MEDIA_LIMIT = 20;
export const MAX_PENDING_MEDIA_LIMIT = 50;

/** Szkice oczekujące na dopięcie zdjęcia prasowego (CLI `list-pending-media`). */
export async function fetchPendingMediaArticles(
  db: Queryable,
  limit: number = DEFAULT_PENDING_MEDIA_LIMIT
): Promise<PendingMediaArticleRow[]> {
  const safeLimit = Number.isFinite(limit)
    ? Math.min(MAX_PENDING_MEDIA_LIMIT, Math.max(1, Math.trunc(limit)))
    : DEFAULT_PENDING_MEDIA_LIMIT;
  const { rows } = await db.query<PendingMediaArticleRow>(
    `SELECT a.id, a.title, a.slug, a.source_url, a.tech_summary, a.created_at,
            c.name AS category_name
     FROM articles a
     LEFT JOIN categories c ON c.id = a.category_id
     WHERE a.status = 'draft' AND a.media_status = 'pending_media'
     ORDER BY a.created_at DESC
     LIMIT $1`,
    [safeLimit]
  );
  return rows;
}

/** Odczyt artykułu na potrzeby dopięcia okładki (`attach-media` / `generate-ai-media`). */
export async function fetchArticleForMediaAttach(
  db: Queryable,
  articleId: string
): Promise<ArticleForMediaAttachRow | null> {
  const { rows } = await db.query<ArticleForMediaAttachRow>(
    `SELECT a.id, a.slug, a.title, a.source_url, a.status, a.media_status,
            a.needs_human_check, a.tech_summary, a.category_id, a.external_refs,
            c.name AS category_name
     FROM articles a
     LEFT JOIN categories c ON c.id = a.category_id
     WHERE a.id = $1
     LIMIT 1`,
    [articleId]
  );
  return rows[0] ?? null;
}

/**
 * Aktualizacja mediów artykułu (okładka + podpis + audytowy source URL + media_status + opcjonalnie external_refs).
 * Gdy `publish === true`, dodatkowo publikuje artykuł i zachowuje istniejące `published_at`.
 * W przeciwnym razie nie modyfikuje `status`, `published_at` ani `needs_human_check`.
 */
export async function updateArticleMedia(
  db: Queryable,
  input: UpdateArticleMediaInput
): Promise<UpdatedArticleMediaRow | null> {
  const hasExternalRefs = input.externalRefs !== undefined;
  const sql =
    input.publish === true
      ? `UPDATE articles
         SET image_url = $2,
             image_attribution = $3,
             image_source_url = $4,
             media_status = $5,
             external_refs = CASE WHEN $6::boolean THEN $7::jsonb ELSE external_refs END,
             status = 'published',
             published_at = CASE WHEN published_at IS NOT NULL AND published_at <= NOW() THEN published_at ELSE NOW() END,
             needs_human_check = false
         WHERE id = $1
         RETURNING id, slug, status, image_url, image_attribution, image_source_url,
                   media_status, needs_human_check, published_at`
      : `UPDATE articles
         SET image_url = $2,
             image_attribution = $3,
             image_source_url = $4,
             media_status = $5,
             external_refs = CASE WHEN $6::boolean THEN $7::jsonb ELSE external_refs END
         WHERE id = $1
         RETURNING id, slug, status, image_url, image_attribution, image_source_url,
                   media_status, needs_human_check, published_at`;
  const { rows } = await db.query<UpdatedArticleMediaRow>(sql, [
    input.articleId,
    input.imageUrl,
    input.imageAttribution,
    input.imageSourceUrl,
    input.mediaStatus,
    hasExternalRefs,
    hasExternalRefs ? json(input.externalRefs) : null,
  ]);
  return rows[0] ?? null;
}

function toArticleNo(raw: string | number): number {
  const num = typeof raw === "number" ? raw : Number(raw);
  return Number.isSafeInteger(num) ? num : 0;
}

function normalizeInlineMediaMeta(raw: unknown): InlineMediaMetaEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: InlineMediaMetaEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.r2_key === "string" &&
      typeof rec.url === "string" &&
      typeof rec.attribution === "string" &&
      typeof rec.source_page_url === "string" &&
      typeof rec.attached_at === "string"
    ) {
      entries.push({
        r2_key: rec.r2_key,
        url: rec.url,
        attribution: rec.attribution,
        source_page_url: rec.source_page_url,
        attached_at: rec.attached_at,
      });
    }
  }
  return entries;
}

function escapeLikePattern(term: string): string {
  return term.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

interface RawArticleMediaListRow extends Omit<ArticleMediaListRow, "article_no"> {
  article_no: string | number;
}

interface RawArticleForMediaRow extends Omit<ArticleForMediaRow, "article_no" | "inline_media_meta"> {
  article_no: string | number;
  inline_media_meta: unknown;
}

interface RawUpdatedArticleMediaContentRow
  extends Omit<UpdatedArticleMediaContentRow, "article_no" | "inline_media_meta"> {
  article_no: string | number;
  inline_media_meta: unknown;
}

function mapArticleForMediaRow(row: RawArticleForMediaRow): ArticleForMediaRow {
  return {
    ...row,
    article_no: toArticleNo(row.article_no),
    inline_media_meta: normalizeInlineMediaMeta(row.inline_media_meta),
    external_refs: row.external_refs ?? null,
  };
}

/**
 * Lista artykułów (published/draft/scheduled, nigdy rejected) pod zarządzanie mediami CLI (MEDIA-4).
 * Limit klamrowany do 1..50 (domyślnie 20), opcjonalne wyszukiwanie ILIKE po title lub slug.
 */
export async function listArticlesForMedia(
  db: Queryable,
  opts?: ListArticlesForMediaOptions
): Promise<ArticleMediaListRow[]> {
  const rawLimit = opts?.limit;
  const safeLimit =
    typeof rawLimit === "number" && Number.isFinite(rawLimit)
      ? Math.min(MAX_PENDING_MEDIA_LIMIT, Math.max(1, Math.trunc(rawLimit)))
      : DEFAULT_PENDING_MEDIA_LIMIT;

  const statusFilter =
    opts?.status === "published" || opts?.status === "draft" || opts?.status === "scheduled"
      ? opts.status
      : "all";
  const rawSearch = typeof opts?.search === "string" ? opts.search.trim() : "";
  const searchPattern = rawSearch.length > 0 ? "%" + escapeLikePattern(rawSearch) + "%" : null;

  const { rows } = await db.query<RawArticleMediaListRow>(
    `SELECT a.id, a.article_no, a.slug, a.title, a.status, a.media_status,
            a.needs_human_check, a.image_url, a.image_attribution, a.text_content,
            c.name AS category_name, c.slug AS category_slug,
            a.published_at, a.created_at
     FROM articles a
     LEFT JOIN categories c ON c.id = a.category_id
     WHERE (
       ($1::varchar = 'all' AND a.status IN ('published', 'draft', 'scheduled'))
       OR ($1::varchar IN ('published', 'draft', 'scheduled') AND a.status = $1::varchar)
     )
       AND (
         $2::text IS NULL
         OR a.title ILIKE $2 ESCAPE '\\'
         OR COALESCE(a.slug, '') ILIKE $2 ESCAPE '\\'
       )
     ORDER BY COALESCE(a.published_at, a.created_at) DESC, a.article_no DESC, a.id DESC
     LIMIT $3`,
    [statusFilter, searchPattern, safeLimit]
  );

  return rows.map((row) => ({
    ...row,
    article_no: toArticleNo(row.article_no),
  }));
}

const FULL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH_ARTICLE_NO_RE = /^#([1-9][0-9]*)$/;
const PLAIN_ARTICLE_NO_RE = /^([1-9][0-9]*)$/;
const DASHED_UUID_PREFIX_RE =
  /^[0-9a-f]{8}(?:-[0-9a-f]{0,4}(?:-[0-9a-f]{0,4}(?:-[0-9a-f]{0,4}(?:-[0-9a-f]{0,12})?)?)?)?$/i;
const COMPACT_HEX_PREFIX_RE = /^[0-9a-f]{8,31}$/i;

function extractUuidPrefix(raw: string): string | null {
  const lower = raw.toLowerCase();
  if (lower.includes("-")) {
    if (!DASHED_UUID_PREFIX_RE.test(lower)) return null;
    const hexCount = lower.replace(/-/g, "").length;
    if (hexCount < 8 || hexCount >= 32) return null;
    return lower;
  }
  if (!COMPACT_HEX_PREFIX_RE.test(lower)) return null;
  const parts: string[] = [];
  const cuts = [8, 12, 16, 20, 32];
  let prev = 0;
  for (const cut of cuts) {
    if (lower.length <= prev) break;
    parts.push(lower.slice(prev, cut));
    prev = cut;
  }
  return parts.join("-");
}

const ARTICLE_FOR_MEDIA_SELECT = `SELECT a.id, a.article_no, a.slug, a.title, a.source_url, a.status, a.media_status,
            a.needs_human_check, a.image_url, a.image_attribution, a.image_source_url,
            a.inline_media_meta, a.external_refs, a.text_content, a.tech_summary, a.category_id,
            c.name AS category_name, c.slug AS category_slug,
            a.published_at, a.created_at
     FROM articles a
     LEFT JOIN categories c ON c.id = a.category_id`;

/**
 * Rozwiązuje referencję artykułu w 4 jednoznacznych formach:
 * 1) pełny UUID, 2) numer artykułu (`#14` lub `14`), 3) prefiks UUID (≥8 znaków hex, LIMIT 2), 4) `slug`.
 */
export async function resolveArticleForMedia(
  db: Queryable,
  ref: string
): Promise<ResolveArticleForMediaResult> {
  const trimmed = typeof ref === "string" ? ref.trim() : "";
  if (!trimmed || /\s/.test(trimmed)) {
    return { ok: false, reason: "invalid" };
  }

  // 1. Pełny UUID
  if (FULL_UUID_RE.test(trimmed)) {
    const { rows } = await db.query<RawArticleForMediaRow>(
      ARTICLE_FOR_MEDIA_SELECT + " WHERE a.id = $1::uuid LIMIT 1",
      [trimmed.toLowerCase()]
    );
    if (rows[0]) return { ok: true, article: mapArticleForMediaRow(rows[0]) };
    return { ok: false, reason: "not_found" };
  }

  // 2a. Jawny numer z prefiksem `#` (np. `#14`) — brak fallbacku na slug.
  if (trimmed.startsWith("#")) {
    const match = HASH_ARTICLE_NO_RE.exec(trimmed);
    if (!match) return { ok: false, reason: "invalid" };
    const parsed = Number(match[1]);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return { ok: false, reason: "invalid" };
    }
    const { rows } = await db.query<RawArticleForMediaRow>(
      ARTICLE_FOR_MEDIA_SELECT + " WHERE a.article_no = $1::bigint LIMIT 1",
      [match[1]]
    );
    if (rows[0]) return { ok: true, article: mapArticleForMediaRow(rows[0]) };
    return { ok: false, reason: "not_found" };
  }

  // 2b. Sam numer artykułu bez `#` (np. `14`).
  const plainNoMatch = PLAIN_ARTICLE_NO_RE.exec(trimmed);
  if (plainNoMatch) {
    const parsed = Number(plainNoMatch[1]);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      const { rows } = await db.query<RawArticleForMediaRow>(
        ARTICLE_FOR_MEDIA_SELECT + " WHERE a.article_no = $1::bigint LIMIT 1",
        [plainNoMatch[1]]
      );
      if (rows[0]) return { ok: true, article: mapArticleForMediaRow(rows[0]) };
    }
    if (trimmed.length < 8) {
      return { ok: false, reason: "not_found" };
    }
  } else if (/^0+$/.test(trimmed) && trimmed.length < 8) {
    return { ok: false, reason: "invalid" };
  }

  // 3. Prefiks UUID (≥8 znaków hex, LIMIT 2 → ambiguous gdy > 1).
  const uuidPrefix = extractUuidPrefix(trimmed);
  if (uuidPrefix) {
    const { rows } = await db.query<RawArticleForMediaRow>(
      ARTICLE_FOR_MEDIA_SELECT +
        " WHERE a.id::text LIKE $1 ORDER BY a.article_no DESC, a.id DESC LIMIT 2",
      [uuidPrefix + "%"]
    );
    if (rows.length === 1 && rows[0]) {
      return { ok: true, article: mapArticleForMediaRow(rows[0]) };
    }
    if (rows.length > 1) {
      return {
        ok: false,
        reason: "ambiguous",
        matches: rows.map((row) => ({
          id: row.id,
          article_no: toArticleNo(row.article_no),
          slug: row.slug,
          title: row.title,
        })),
      };
    }
  }

  // 4. Slug artykułu
  const { rows } = await db.query<RawArticleForMediaRow>(
    ARTICLE_FOR_MEDIA_SELECT + " WHERE a.slug = $1 LIMIT 1",
    [trimmed]
  );
  if (rows[0]) return { ok: true, article: mapArticleForMediaRow(rows[0]) };
  return { ok: false, reason: "not_found" };
}

/**
 * Niezależna aktualizacja okładki i/lub treści (`text_content`, `inline_media_meta`)
 * oraz opcjonalnie publikacja (`publish: true`).
 * Twardy warunek `status <> 'rejected'` i zachowanie istniejącego `published_at`.
 */
export async function updateArticleMediaContent(
  db: Queryable,
  input: UpdateArticleMediaContentInput
): Promise<UpdatedArticleMediaContentRow | null> {
  const hasImageUrl = input.imageUrl !== undefined;
  const hasImageAttribution = input.imageAttribution !== undefined;
  const hasImageSourceUrl = input.imageSourceUrl !== undefined;
  const hasMediaStatus = input.mediaStatus !== undefined;
  const hasTextContent = input.textContent !== undefined;
  const hasInlineMediaMeta = input.inlineMediaMeta !== undefined;
  const hasExternalRefs = input.externalRefs !== undefined;
  const shouldPublish = input.publish === true;

  const { rows } = await db.query<RawUpdatedArticleMediaContentRow>(
    `UPDATE articles
     SET image_url = CASE WHEN $2::boolean THEN $3 ELSE image_url END,
         image_attribution = CASE WHEN $4::boolean THEN $5 ELSE image_attribution END,
         image_source_url = CASE WHEN $6::boolean THEN $7 ELSE image_source_url END,
         media_status = CASE WHEN $8::boolean THEN $9::varchar ELSE media_status END,
         text_content = CASE WHEN $10::boolean THEN $11 ELSE text_content END,
         inline_media_meta = CASE WHEN $12::boolean THEN $13::jsonb ELSE inline_media_meta END,
         external_refs = CASE WHEN $14::boolean THEN $15::jsonb ELSE external_refs END,
         status = CASE WHEN $16::boolean THEN 'published' ELSE status END,
         published_at = CASE
           WHEN $16::boolean THEN
             CASE WHEN published_at IS NOT NULL AND published_at <= NOW() THEN published_at ELSE NOW() END
           ELSE published_at
         END,
         needs_human_check = CASE WHEN $16::boolean THEN false ELSE needs_human_check END
     WHERE id = $1 AND status <> 'rejected'
     RETURNING id, article_no, slug, status, image_url, image_attribution, image_source_url,
               media_status, inline_media_meta, text_content, needs_human_check, published_at`,
    [
      input.articleId,
      hasImageUrl,
      hasImageUrl ? input.imageUrl : null,
      hasImageAttribution,
      hasImageAttribution ? input.imageAttribution : null,
      hasImageSourceUrl,
      hasImageSourceUrl ? input.imageSourceUrl : null,
      hasMediaStatus,
      hasMediaStatus ? input.mediaStatus : null,
      hasTextContent,
      hasTextContent ? input.textContent : null,
      hasInlineMediaMeta,
      hasInlineMediaMeta ? JSON.stringify(input.inlineMediaMeta) : null,
      hasExternalRefs,
      hasExternalRefs ? json(input.externalRefs) : null,
      shouldPublish,
    ]
  );

  if (!rows[0]) return null;
  return {
    ...rows[0],
    article_no: toArticleNo(rows[0].article_no),
    inline_media_meta: normalizeInlineMediaMeta(rows[0].inline_media_meta),
  };
}

// 7. Upsert tagów po slug (lowercase + dedupe po slug)
export async function syncTags(db: Queryable, tags: TagInput[]): Promise<TagRow[]> {
  const normalized = new Map<string, string>();
  for (const tag of tags) {
    const slug = tag.slug.trim().toLowerCase();
    if (!slug || normalized.has(slug)) continue;
    normalized.set(slug, tag.name.trim().toLowerCase());
  }

  const result: TagRow[] = [];
  for (const [slug, name] of normalized) {
    const { rows } = await db.query<TagRow>(
      `INSERT INTO tags (name, slug) VALUES ($1, $2)
       ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
       RETURNING id, name, slug`,
      [name, slug]
    );
    if (rows[0]) result.push(rows[0]);
  }
  return result;
}

// 8. Link artykuł–tag (idempotentny po parze, nie po PK)
export async function linkArticleTags(db: Queryable, articleId: string, tagId: string): Promise<void> {
  await db.query(
    `INSERT INTO article_tags (article_id, tag_id) VALUES ($1, $2)
     ON CONFLICT (article_id, tag_id) DO NOTHING`,
    [articleId, tagId]
  );
}

// 9. Planowana publikacja (SCHED-1)

export const DEFAULT_SCHEDULED_LIMIT = 50;
export const MAX_SCHEDULED_LIMIT = 100;

interface RawScheduleArticleResultRow extends Omit<ScheduleArticleResultRow, "article_no"> {
  article_no: string | number;
}

interface RawScheduledArticleRow extends Omit<ScheduledArticleRow, "article_no"> {
  article_no: string | number;
}

interface RawPromotedScheduledArticleRow extends Omit<PromotedScheduledArticleRow, "article_no"> {
  article_no: string | number;
}

interface RawBlockedDueScheduledArticleRow
  extends Omit<BlockedDueScheduledArticleRow, "article_no" | "missing_reasons"> {
  article_no: string | number;
}

function collectBlockedScheduledReasons(row: RawBlockedDueScheduledArticleRow): string[] {
  const reasons: string[] = [];
  if (row.slug === null || row.slug.trim().length === 0) reasons.push("slug");
  if (row.category_id === null) reasons.push("category_id");
  if ((row.media_status ?? "ready") === "pending_media") reasons.push("pending_media");
  if (row.needs_human_check) reasons.push("needs_human_check");
  return reasons;
}

/**
 * Atomowo planuje publikację artykułu (status draft/scheduled -> scheduled) z podaną datą.
 * Wymaga niepustego sluga, przypisanej kategorii, braku pending_media i needs_human_check = false.
 */
export async function scheduleArticle(
  db: Queryable,
  articleId: string,
  publishAt: Date | string
): Promise<ScheduleArticleResultRow | null> {
  const timestamp = publishAt instanceof Date ? publishAt.toISOString() : publishAt;
  const { rows } = await db.query<RawScheduleArticleResultRow>(
    `WITH updated AS (
       UPDATE articles
       SET status = 'scheduled',
           published_at = $2::timestamptz
       WHERE id = $1
         AND status IN ('draft', 'scheduled')
         AND slug IS NOT NULL
         AND btrim(slug) <> ''
         AND category_id IS NOT NULL
         AND COALESCE(media_status, 'ready') <> 'pending_media'
         AND needs_human_check = false
       RETURNING id, article_no, slug, title, status, category_id,
                 media_status, needs_human_check, published_at
     )
     SELECT u.id, u.article_no, u.slug, u.title, u.status,
            c.slug AS category_slug, u.media_status, u.needs_human_check, u.published_at
     FROM updated u
     LEFT JOIN categories c ON c.id = u.category_id`,
    [articleId, timestamp]
  );
  if (!rows[0]) return null;
  return {
    ...rows[0],
    article_no: toArticleNo(rows[0].article_no),
  };
}

/**
 * Atomowo cofa zaplanowany artykuł (status scheduled -> draft, published_at = NULL).
 */
export async function unscheduleArticle(
  db: Queryable,
  articleId: string
): Promise<ScheduleArticleResultRow | null> {
  const { rows } = await db.query<RawScheduleArticleResultRow>(
    `WITH updated AS (
       UPDATE articles
       SET status = 'draft',
           published_at = NULL
       WHERE id = $1
         AND status = 'scheduled'
       RETURNING id, article_no, slug, title, status, category_id,
                 media_status, needs_human_check, published_at
     )
     SELECT u.id, u.article_no, u.slug, u.title, u.status,
            c.slug AS category_slug, u.media_status, u.needs_human_check, u.published_at
     FROM updated u
     LEFT JOIN categories c ON c.id = u.category_id`,
    [articleId]
  );
  if (!rows[0]) return null;
  return {
    ...rows[0],
    article_no: toArticleNo(rows[0].article_no),
  };
}

/**
 * Lista artykułów o statusie scheduled posortowana rosnąco po published_at i id.
 */
export async function listScheduledArticles(
  db: Queryable,
  limit: number = DEFAULT_SCHEDULED_LIMIT
): Promise<ScheduledArticleRow[]> {
  const safeLimit = Number.isFinite(limit)
    ? Math.min(MAX_SCHEDULED_LIMIT, Math.max(1, Math.trunc(limit)))
    : DEFAULT_SCHEDULED_LIMIT;
  const { rows } = await db.query<RawScheduledArticleRow>(
    `SELECT a.id, a.article_no, a.slug, a.title,
            c.slug AS category_slug, a.media_status, a.needs_human_check, a.published_at
     FROM articles a
     LEFT JOIN categories c ON c.id = a.category_id
     WHERE a.status = 'scheduled'
     ORDER BY a.published_at ASC, a.id ASC
     LIMIT $1`,
    [safeLimit]
  );
  return rows.map((row) => ({
    ...row,
    article_no: toArticleNo(row.article_no),
  }));
}

/**
 * Atomowo promuje przeterminowane, kompletne artykuły scheduled do statusu published.
 */
export async function promoteDueScheduledArticles(
  db: Queryable
): Promise<PromotedScheduledArticleRow[]> {
  const { rows } = await db.query<RawPromotedScheduledArticleRow>(
    `WITH promoted AS (
       UPDATE articles
       SET status = 'published'
       WHERE status = 'scheduled'
         AND published_at IS NOT NULL
         AND published_at <= NOW()
         AND slug IS NOT NULL
         AND btrim(slug) <> ''
         AND category_id IS NOT NULL
         AND COALESCE(media_status, 'ready') <> 'pending_media'
         AND needs_human_check = false
       RETURNING id, article_no, slug, title, category_id, published_at
     )
     SELECT p.id, p.article_no, p.slug, p.title,
            c.slug AS category_slug, p.published_at
     FROM promoted p
     LEFT JOIN categories c ON c.id = p.category_id
     ORDER BY p.published_at ASC, p.id ASC`
  );
  return rows.map((row) => ({
    ...row,
    article_no: toArticleNo(row.article_no),
  }));
}

/**
 * Zwraca przeterminowane artykuły scheduled, które nie spełniają warunków promocji.
 */
export async function fetchBlockedDueScheduledArticles(
  db: Queryable
): Promise<BlockedDueScheduledArticleRow[]> {
  const { rows } = await db.query<RawBlockedDueScheduledArticleRow>(
    `SELECT a.id, a.article_no, a.slug, a.title, a.category_id,
            c.slug AS category_slug, a.media_status, a.needs_human_check, a.published_at
     FROM articles a
     LEFT JOIN categories c ON c.id = a.category_id
     WHERE a.status = 'scheduled'
       AND a.published_at IS NOT NULL
       AND a.published_at <= NOW()
       AND (
         a.slug IS NULL
         OR btrim(a.slug) = ''
         OR a.category_id IS NULL
         OR COALESCE(a.media_status, 'ready') = 'pending_media'
         OR a.needs_human_check = true
       )
     ORDER BY a.published_at ASC, a.id ASC`
  );
  return rows.map((row) => ({
    ...row,
    article_no: toArticleNo(row.article_no),
    missing_reasons: collectBlockedScheduledReasons(row),
  }));
}

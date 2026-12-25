import type { QueryResult, QueryResultRow } from "pg";

// 8 zapytań 1:1 z n8n, wyłącznie parametry dolarowe (Dokumentacja §3 + §4).

export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<R>>;
}

export type SourceType = "rss" | "scraper";
export type ArticleStatus = "published" | "rejected" | "draft";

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
}

export interface UpdateArticleMediaInput {
  articleId: string;
  imageUrl: string | null;
  imageAttribution: string | null;
  imageSourceUrl: string | null;
  mediaStatus: MediaStatus | null;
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
      ? `SELECT 1 AS found FROM articles WHERE source_url = $1 AND status IN ('published', 'rejected') LIMIT 1`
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
    : `SELECT source_url FROM articles WHERE source_url = ANY($1::text[]) AND status IN ('published', 'rejected')`;
  const { rows } = await db.query<{ source_url: string }>(sql, [unique]);
  for (const row of rows) known.add(row.source_url);
  return known;
}

/** Dzienny cap publikacji (MAX_PUBLISHED_PER_RUN × liczba runów na dobę). */
export async function countPublishedLast24h(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM articles
     WHERE status = 'published' AND published_at >= NOW() - INTERVAL '24 hours'`
  );
  return Number(rows[0]?.count ?? 0);
}

// 3. Kontekst historyczny Bramkarza (30 dni, tylko published, twardy limit wierszy)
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
     WHERE status = 'published' AND created_at > NOW() - INTERVAL '30 days'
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
            a.needs_human_check, a.tech_summary, a.category_id,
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
 * Aktualizacja mediów artykułu (okładka + podpis + audytowy source URL + media_status).
 * Gdy `publish === true`, dodatkowo publikuje artykuł i zachowuje istniejące `published_at`.
 * W przeciwnym razie nie modyfikuje `status`, `published_at` ani `needs_human_check`.
 */
export async function updateArticleMedia(
  db: Queryable,
  input: UpdateArticleMediaInput
): Promise<UpdatedArticleMediaRow | null> {
  const sql =
    input.publish === true
      ? `UPDATE articles
         SET image_url = $2,
             image_attribution = $3,
             image_source_url = $4,
             media_status = $5,
             status = 'published',
             published_at = COALESCE(published_at, NOW()),
             needs_human_check = false
         WHERE id = $1
         RETURNING id, slug, status, image_url, image_attribution, image_source_url,
                   media_status, needs_human_check, published_at`
      : `UPDATE articles
         SET image_url = $2,
             image_attribution = $3,
             image_source_url = $4,
             media_status = $5
         WHERE id = $1
         RETURNING id, slug, status, image_url, image_attribution, image_source_url,
                   media_status, needs_human_check, published_at`;
  const { rows } = await db.query<UpdatedArticleMediaRow>(sql, [
    input.articleId,
    input.imageUrl,
    input.imageAttribution,
    input.imageSourceUrl,
    input.mediaStatus,
  ]);
  return rows[0] ?? null;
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

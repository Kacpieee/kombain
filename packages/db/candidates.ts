import type { Queryable } from "./queries.js";

// Kolejka kandydatów F4 — wewnętrzna tabela workera (jak article_failures).
// Tanie zbieranie + scoring linków, dopiero potem kosztowny pipeline (scrape + LLM).
// Twarda reguła: ZERO interpolacji SQL — wyłącznie parametry dolarowe.

export type CandidateStatus = "new" | "scored" | "processing" | "done" | "skipped" | "rejected";

export interface CandidateRow {
  id: string;
  source_id: string | null;
  source_url: string;
  original_title: string;
  snippet: string | null;
  pub_date: Date | null;
  status: CandidateStatus;
  score: number | null;
  score_reason: string | null;
  category: string | null;
  cluster_key: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ScoredCandidateRow extends CandidateRow {
  source_priority: number;
}

export interface CandidateInput {
  sourceId?: string | null;
  sourceUrl: string;
  originalTitle: string;
  snippet?: string | null;
  pubDate?: Date | string | null;
}

export interface CandidateScoreInput {
  id: string;
  score?: number | null;
  scoreReason?: string | null;
  category?: string | null;
  clusterKey?: string | null;
  status?: "scored" | "skipped";
}

export type CandidateSelector = { ids: string[] } | { urls: string[] };

export interface FetchNewCandidatesOptions {
  sourceId?: string | null;
}

export interface FetchTopScoredCandidatesOptions {
  sourceId?: string | null;
  category?: string | null;
}

export interface FetchClusterCandidatesOptions {
  sourceId?: string | null;
}

const MAX_TITLE_LENGTH = 500;
const MAX_SNIPPET_LENGTH = 2000;
const MAX_REASON_LENGTH = 1000;
const MAX_CATEGORY_LENGTH = 100;
const MAX_CLUSTER_LENGTH = 120;
const SCORE_MIN = 1;
const SCORE_MAX = 10;

function clampLimit(value: number, fallback: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function normalizeText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().slice(0, maxLength);
  return trimmed ? trimmed : null;
}

function normalizeClusterKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase().slice(0, MAX_CLUSTER_LENGTH);
  return normalized ? normalized : null;
}

function normalizeScore(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(SCORE_MAX, Math.max(SCORE_MIN, Math.trunc(value)));
}

function normalizePubDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === "string") return normalizePubDateString(value);
  return null;
}

function normalizePubDateString(value: string): Date | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function normalizeUuid(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function cleanStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Wsad z ingestii: `ON CONFLICT (source_url) DO NOTHING`, żeby nigdy nie nadpisać
 * już ocenionego/przetwarzanego kandydata i nie zresetować jego stanu.
 */
export async function upsertCandidates(db: Queryable, items: CandidateInput[]): Promise<number> {
  const rows = Array.isArray(items) ? items : [];
  const seen = new Set<string>();
  const sourceIds: Array<string | null> = [];
  const sourceUrls: string[] = [];
  const titles: string[] = [];
  const snippets: Array<string | null> = [];
  const pubDates: Array<Date | null> = [];

  for (const item of rows) {
    if (!item) continue;
    const sourceUrl = normalizeText(item.sourceUrl, 4000);
    const originalTitle = normalizeText(item.originalTitle, MAX_TITLE_LENGTH);
    if (!sourceUrl || !originalTitle || seen.has(sourceUrl)) continue;
    seen.add(sourceUrl);
    sourceIds.push(normalizeUuid(item.sourceId));
    sourceUrls.push(sourceUrl);
    titles.push(originalTitle);
    snippets.push(normalizeText(item.snippet, MAX_SNIPPET_LENGTH));
    pubDates.push(normalizePubDate(item.pubDate));
  }

  if (sourceUrls.length === 0) return 0;

  const result = await db.query(
    `INSERT INTO candidates (source_id, source_url, original_title, snippet, pub_date)
     SELECT * FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::timestamptz[])
     ON CONFLICT (source_url) DO NOTHING`,
    [sourceIds, sourceUrls, titles, snippets, pubDates]
  );
  return result.rowCount ?? 0;
}

/** Kolejka do scoringu: najpierw priorytet źródła, potem świeżość materiału. */
export async function fetchNewCandidates(
  db: Queryable,
  limit = 100,
  options: FetchNewCandidatesOptions = {}
): Promise<ScoredCandidateRow[]> {
  const safeLimit = clampLimit(limit, 100, 1, 500);
  const { rows } = await db.query<ScoredCandidateRow>(
    `SELECT c.id, c.source_id, c.source_url, c.original_title, c.snippet, c.pub_date, c.status, c.score,
            c.score_reason, c.category, c.cluster_key, c.created_at, c.updated_at,
            COALESCE(s.priority, 5) AS source_priority
     FROM candidates c
     LEFT JOIN sources s ON s.id = c.source_id
     WHERE c.status = 'new'
       AND ($2::uuid IS NULL OR c.source_id = $2::uuid)
     ORDER BY COALESCE(s.priority, 5) DESC, c.pub_date DESC NULLS LAST, c.created_at DESC
     LIMIT $1`,
    [safeLimit, normalizeUuid(options.sourceId)]
  );
  return rows;
}

/** Liczba kandydatów oczekujących na triage (`status = 'new'`). */
export async function countNewCandidates(
  db: Queryable,
  options: FetchNewCandidatesOptions = {}
): Promise<number> {
  const { rows } = await db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM candidates
     WHERE status = 'new'
       AND ($1::uuid IS NULL OR source_id = $1::uuid)`,
    [normalizeUuid(options.sourceId)]
  );
  const parsed = Number.parseInt(rows[0]?.count ?? "0", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Zapis ocen Bramkarza. Guard `status IN ('new','scored')` gwarantuje, że nie cofniemy
 * `processing`/`done`/`rejected` (żadna ocena nie wskrzesi zamkniętego kandydata).
 */
export async function saveCandidateScores(db: Queryable, scores: CandidateScoreInput[]): Promise<number> {
  const rows = Array.isArray(scores) ? scores : [];
  const ids: string[] = [];
  const scoreValues: Array<number | null> = [];
  const reasons: Array<string | null> = [];
  const categories: Array<string | null> = [];
  const clusters: Array<string | null> = [];
  const statuses: string[] = [];
  const seen = new Set<string>();

  for (const entry of rows) {
    if (!entry) continue;
    const id = normalizeUuid(entry.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    scoreValues.push(normalizeScore(entry.score));
    reasons.push(normalizeText(entry.scoreReason, MAX_REASON_LENGTH));
    categories.push(normalizeText(entry.category, MAX_CATEGORY_LENGTH));
    clusters.push(normalizeClusterKey(entry.clusterKey));
    statuses.push(entry.status === "skipped" ? "skipped" : "scored");
  }

  if (ids.length === 0) return 0;

  const result = await db.query(
    `UPDATE candidates c SET
       score = v.score,
       score_reason = v.score_reason,
       category = v.category,
       cluster_key = v.cluster_key,
       status = v.status,
       updated_at = NOW()
     FROM unnest($1::uuid[], $2::smallint[], $3::text[], $4::varchar(100)[], $5::varchar(120)[], $6::varchar(20)[])
       AS v(id, score, score_reason, category, cluster_key, status)
     WHERE c.id = v.id AND c.status IN ('new', 'scored')`,
    [ids, scoreValues, reasons, categories, clusters, statuses]
  );
  return result.rowCount ?? 0;
}

/**
 * Najlepsi kandydaci do pipeline'u: max 1 reprezentant na klaster, z pominięciem klastrów,
 * które już mają temat w `processing`/`done` (nie płacimy drugi raz za ten sam temat).
 */
export async function fetchTopScoredCandidates(
  db: Queryable,
  limit = 10,
  options: FetchTopScoredCandidatesOptions = {}
): Promise<ScoredCandidateRow[]> {
  const safeLimit = clampLimit(limit, 10, 1, 100);
  const { rows } = await db.query<ScoredCandidateRow>(
    `SELECT ranked.id, ranked.source_id, ranked.source_url, ranked.original_title, ranked.snippet,
            ranked.pub_date, ranked.status, ranked.score, ranked.score_reason, ranked.category,
            ranked.cluster_key, ranked.created_at, ranked.updated_at, ranked.source_priority
     FROM (
       SELECT DISTINCT ON (COALESCE(c.cluster_key, c.id::text))
              c.id, c.source_id, c.source_url, c.original_title, c.snippet, c.pub_date, c.status, c.score,
              c.score_reason, c.category, c.cluster_key, c.created_at, c.updated_at,
              COALESCE(s.priority, 5) AS source_priority
       FROM candidates c
       LEFT JOIN sources s ON s.id = c.source_id
       WHERE c.status = 'scored'
         AND ($2::uuid IS NULL OR c.source_id = $2::uuid)
         AND ($3::varchar IS NULL OR c.category = $3::varchar)
         AND NOT EXISTS (
           SELECT 1 FROM candidates c2
           WHERE c2.cluster_key IS NOT NULL
             AND c2.cluster_key = c.cluster_key
             AND c2.status IN ('done', 'processing')
         )
       ORDER BY COALESCE(c.cluster_key, c.id::text),
                c.score DESC NULLS LAST,
                COALESCE(s.priority, 5) DESC,
                c.pub_date DESC NULLS LAST,
                c.created_at DESC
     ) AS ranked
     ORDER BY ranked.score DESC NULLS LAST,
              ranked.source_priority DESC,
              ranked.pub_date DESC NULLS LAST,
              ranked.created_at DESC
     LIMIT $1`,
    [safeLimit, normalizeUuid(options.sourceId), normalizeText(options.category, MAX_CATEGORY_LENGTH)]
  );
  return rows;
}

/** Ten sam temat z innych źródeł — materiał na `external_refs` Redaktora. */
export async function fetchClusterCandidates(
  db: Queryable,
  clusterKey: string,
  limit = 3,
  options: FetchClusterCandidatesOptions = {}
): Promise<ScoredCandidateRow[]> {
  const key = normalizeClusterKey(clusterKey);
  if (!key) return [];
  const safeLimit = clampLimit(limit, 3, 1, 20);
  const { rows } = await db.query<ScoredCandidateRow>(
    `SELECT c.id, c.source_id, c.source_url, c.original_title, c.snippet, c.pub_date, c.status, c.score,
            c.score_reason, c.category, c.cluster_key, c.created_at, c.updated_at,
            COALESCE(s.priority, 5) AS source_priority
     FROM candidates c
     LEFT JOIN sources s ON s.id = c.source_id
     WHERE c.cluster_key = $1
       AND c.status = 'scored'
       AND ($3::uuid IS NULL OR c.source_id = $3::uuid)
     ORDER BY c.score DESC NULLS LAST, COALESCE(s.priority, 5) DESC, c.pub_date DESC NULLS LAST, c.created_at DESC
     LIMIT $2`,
    [key, safeLimit, normalizeUuid(options.sourceId)]
  );
  return rows;
}

/**
 * Klastry z ostatnich N godzin — triage dostaje je, żeby ten sam temat z różnych
 * źródeł trafiał w jeden klucz klastra, a nie w kilka wariantów.
 */
export async function fetchRecentClusters(db: Queryable, hours = 48, limit = 50): Promise<string[]> {
  const safeHours = clampLimit(hours, 48, 1, 720);
  const safeLimit = clampLimit(limit, 50, 1, 100);
  const { rows } = await db.query<{ cluster_key: string }>(
    `SELECT cluster_key
     FROM candidates
     WHERE cluster_key IS NOT NULL
       AND status IN ('scored', 'processing', 'done')
       AND updated_at >= NOW() - ($1 || ' hours')::interval
     GROUP BY cluster_key
     ORDER BY MAX(updated_at) DESC
     LIMIT $2`,
    [safeHours, safeLimit]
  );
  return rows.map((row) => row.cluster_key);
}

/** Dyskryminowana unia selektora: po `ids` albo po `urls` (nigdy mieszane). */
export async function updateCandidateStatus(
  db: Queryable,
  selector: CandidateSelector,
  status: CandidateStatus
): Promise<number> {
  if ("ids" in selector) {
    const ids = cleanStrings(selector.ids);
    if (ids.length === 0) return 0;
    const result = await db.query(
      `UPDATE candidates SET status = $1::varchar, updated_at = NOW() WHERE id = ANY($2::uuid[])`,
      [status, ids]
    );
    return result.rowCount ?? 0;
  }

  const urls = cleanStrings(selector.urls);
  if (urls.length === 0) return 0;
  const result = await db.query(
    `UPDATE candidates SET status = $1::varchar, updated_at = NOW() WHERE source_url = ANY($2::text[])`,
    [status, urls]
  );
  return result.rowCount ?? 0;
}

/**
 * Cicha korekta po Bramkarzu: aktualizuje kategorię kandydata i cofa go do `scored`
 * (guard `processing`/`scored`, żeby nie wskrzesić `done`/`rejected`/`skipped`).
 */
export async function requeueCandidateWithCategory(
  db: Queryable,
  id: string,
  actualCategory: string
): Promise<number> {
  const normalizedId = normalizeUuid(id);
  const category = normalizeText(actualCategory, MAX_CATEGORY_LENGTH);
  if (!normalizedId || !category) return 0;
  const result = await db.query(
    `UPDATE candidates
     SET category = $2::varchar, status = 'scored', updated_at = NOW()
     WHERE id = $1::uuid AND status IN ('processing', 'scored')`,
    [normalizedId, category]
  );
  return result.rowCount ?? 0;
}

/** Odzysk po crashu runu: `processing` starsze niż próg wraca do puli ocenionych. */
export async function resetStaleProcessingCandidates(
  db: Queryable,
  olderThanMinutes = 60
): Promise<number> {
  const safeMinutes = clampLimit(olderThanMinutes, 60, 1, 10080);
  const result = await db.query(
    `UPDATE candidates SET status = 'scored', updated_at = NOW()
     WHERE status = 'processing' AND updated_at < NOW() - ($1 || ' minutes')::interval`,
    [safeMinutes]
  );
  return result.rowCount ?? 0;
}

/** Wygaszanie nieocenionych/nieprzetworzonych kandydatów, żeby kolejka nierosła w nieskończoność. */
export async function expireStaleCandidates(db: Queryable, olderThanDays = 14): Promise<number> {
  const safeDays = clampLimit(olderThanDays, 14, 1, 365);
  const result = await db.query(
    `UPDATE candidates SET status = 'skipped', updated_at = NOW()
     WHERE status IN ('new', 'scored') AND created_at < NOW() - ($1 || ' days')::interval`,
    [safeDays]
  );
  return result.rowCount ?? 0;
}

/** Retencja: terminalne kandydaci nie są już potrzebni do dedupu. */
export async function pruneTerminalCandidates(db: Queryable, olderThanDays = 30): Promise<number> {
  const safeDays = clampLimit(olderThanDays, 30, 1, 365);
  const result = await db.query(
    `DELETE FROM candidates
     WHERE status IN ('done', 'skipped', 'rejected') AND updated_at < NOW() - ($1 || ' days')::interval`,
    [safeDays]
  );
  return result.rowCount ?? 0;
}

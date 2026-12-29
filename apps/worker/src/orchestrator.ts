import type { Pool } from "pg";
import pLimit from "p-limit";
import {
  FAILURE_PRUNE_DAYS,
  batchCheckKnownUrls,
  clearFailure,
  countNewCandidates,
  countPublishedLast24h,
  expireStaleCandidates,
  fetchActiveSources,
  fetchClusterCandidates,
  fetchHistoricalContext30d,
  fetchNewCandidates,
  fetchRecentClusters,
  fetchTopScoredCandidates,
  getFailure,
  markSourceChecked,
  pruneExpiredFailures,
  pruneTerminalCandidates,
  recordFailure,
  recordSourceError,
  requeueCandidateWithCategory,
  resetStaleProcessingCandidates,
  saveCandidateScores,
  shouldSkipFailure,
  updateCandidateStatus,
  upsertCandidates,
} from "@kombain/db";
import type { CandidateScoreInput, CandidateStatus, ScoredCandidateRow } from "@kombain/db";
import type { AppConfig } from "./config.js";
import type { Category } from "./prompts.js";
import { processArticle } from "./pipeline.js";
import type { ArticleOutcome } from "./pipeline.js";
import { ingestSource } from "./services/ingestion.js";
import type { RawArticleCandidate, SourceForIngestion } from "./services/ingestion.js";
import { createScrapingAntProvider } from "./services/html-fetcher.js";
import type { HtmlFetchProvider } from "./services/html-fetcher.js";
import { resolveDecisionModel } from "./services/llm.js";
import { triageCandidates } from "./services/triage.js";
import type { TriageCandidateInput, TriageOutcome } from "./services/triage.js";
import { formatRunSummary, shouldAlert } from "./services/notify.js";
import type { CompletionArticleSummary } from "./services/notify.js";
import type { VerifyStats } from "./services/factcheck.js";

/** Tolerancja driftu crona przy filtrze interwału źródeł (F4). */
export const DUE_GRACE_MS = 5 * 60_000;

/** Synteza wieloźródłowa: lider + max 2 dodatkowe źródła tego samego klastra. */
const MAX_CLUSTER_EXTRA_SOURCES = 2;
const RECENT_CLUSTERS_HOURS = 48;
const RECENT_CLUSTERS_LIMIT = 50;

const CANDIDATE_PROCESSING_STALE_MINUTES = 60;
const CANDIDATE_EXPIRE_DAYS = 14;
const CANDIDATE_PRUNE_DAYS = 30;

export interface RunReport {
  started_at: string;
  finished_at: string;
  sources: number;
  links: number;
  processed: number;
  published: number;
  rejected: number;
  draft: number;
  pending_media: number;
  /** `true`, gdy run uruchomiono z flagą `--as-draft`. */
  as_draft?: boolean;
  /** Liczba gotowych szkiców z `--as-draft` (media AI/R2, `needs_human_check=false`). */
  as_draft_ready?: number;
  dry_run: number;
  dropped_silent: number;
  errors: string[];
  fallback_used: number;
  image_fallback_used: number;
  research_failed: number;
  /** Udział `draft / (published + draft)` zaokrąglony do 2 miejsc po przecinku (`0`, gdy brak obu). */
  draft_rate: number;
  source_errors: number;
  verify_confirmed: number;
  verify_refuted: number;
  verify_uncertain: number;
  verify_serp_used: number;
  verify_fetches: number;
  repair_attempts: number;
  repair_success: number;
  repair_failed: number;
  /** Etap 1 (F4): źródła pominięte przez interwał i zapauzowane auto-pauzą. */
  sources_skipped_interval: number;
  sources_paused: number;
  candidates_upserted: number;
  candidates_triaged: number;
  candidates_skipped_triage: number;
  published_last_24h: number;
  daily_cap_reached: boolean;
  /** Lekka lista zapisanych artykułów (bez `text_content` i surowego HTML) dla completion webhooka. */
  articles?: CompletionArticleSummary[];
}

export interface OrchestratorDeps {
  loadSources?: (db: Pool) => Promise<SourceForIngestion[]>;
  ingest?: typeof ingestSource;
  process?: typeof processArticle;
  triage?: typeof triageCandidates;
  log?: (event: Record<string, unknown>) => void;
  now?: () => Date;
  /** Tryb testowy: pipeline bez media/save/reject, Etap 1 bez zapisów. */
  dryRun?: boolean;
  /** Tryb przygotowania gotowych szkiców: media AI/R2 + zapis `draft`, bez limitu `MAX_PUBLISHED_PER_DAY`. */
  asDraft?: boolean;
  /** Tylko jedno źródło (diagnostyka). */
  sourceId?: string;
  /** Tylko wybrana kategoria z enuma `CATEGORIES` (filtr SQL przed LIMIT + cicha korekta po Bramkarzu). */
  category?: Category;
  /** Pojedynczy URL z pominięciem obu etapów. */
  url?: string;
  /** Override limitu linków na źródło (cap 15). */
  maxLinks?: number;
  /** Twardy limit przetworzonych linków w runie (ochrona kosztów). */
  maxProcessed?: number;
  /** Wstrzykiwane w testach. */
  notify?: (text: string) => Promise<unknown>;
  /** Gdy `true`, pomija końcowe podsumowanie przez `deps.notify` (alerty w trakcie runu nadal działają). */
  skipSummaryNotify?: boolean;
  healthcheck?: (state: "start" | "success" | "fail") => Promise<unknown>;
  /** Wstrzykiwane w testach: odczyt historii 30d (domyślnie PG). */
  fetchHistory?: typeof fetchHistoricalContext30d;
  getFailure?: typeof getFailure;
  recordFailure?: typeof recordFailure;
  clearFailure?: typeof clearFailure;
  pruneExpiredFailures?: typeof pruneExpiredFailures;
  markSourceChecked?: typeof markSourceChecked;
  recordSourceError?: typeof recordSourceError;
  batchCheckKnownUrls?: typeof batchCheckKnownUrls;
  upsertCandidates?: typeof upsertCandidates;
  fetchNewCandidates?: typeof fetchNewCandidates;
  saveCandidateScores?: typeof saveCandidateScores;
  fetchTopScoredCandidates?: typeof fetchTopScoredCandidates;
  fetchClusterCandidates?: typeof fetchClusterCandidates;
  fetchRecentClusters?: typeof fetchRecentClusters;
  updateCandidateStatus?: typeof updateCandidateStatus;
  requeueCandidateWithCategory?: typeof requeueCandidateWithCategory;
  countNewCandidates?: typeof countNewCandidates;
  resetStaleProcessingCandidates?: typeof resetStaleProcessingCandidates;
  expireStaleCandidates?: typeof expireStaleCandidates;
  pruneTerminalCandidates?: typeof pruneTerminalCandidates;
  countPublishedLast24h?: typeof countPublishedLast24h;
  /** Wspólny łańcuch fallbacków HTML (ScrapingAnt + przyszły 2. dostawca). */
  htmlProviders?: HtmlFetchProvider[];
}

interface QueueCandidate extends RawArticleCandidate {
  id?: string;
  /** Klaster z triage — po nim dobieramy źródła #2/#3. */
  clusterKey?: string | null;
  /** Dry-run: pozostali członkowie klastra w pamięci (bez zapisu do DB). */
  clusterCandidates?: RawArticleCandidate[];
}

/** Czy źródło jest gotowe do sprawdzenia (interwał z DB + 5 min tolerancji driftu crona). */
export function isSourceDue(
  source: Pick<SourceForIngestion, "last_checked_at" | "fetch_interval_minutes">,
  nowDate: Date
): boolean {
  const interval = Number(source.fetch_interval_minutes);
  if (!source.last_checked_at) return true;
  if (!Number.isFinite(interval) || interval <= 0) return true;

  const lastChecked =
    source.last_checked_at instanceof Date
      ? source.last_checked_at.getTime()
      : new Date(source.last_checked_at).getTime();
  if (!Number.isFinite(lastChecked)) return true;

  return nowDate.getTime() - lastChecked + DUE_GRACE_MS >= interval * 60_000;
}

/**
 * Jeden run w dwóch etapach:
 * 1. ZAWSZE ingestion 30–50 źródeł → kolejka `candidates` → triage (score/kategoria/klaster).
 * 2. Dopiero potem dzienny cap i pipeline TOP klastrów (scrape + LLM).
 * Etap 1 nie jest głodzony przez cap publikacji; `url_duplicate` nie pali slotu `processed`.
 */
export async function runOnce(pool: Pool, config: AppConfig, deps: OrchestratorDeps = {}): Promise<RunReport> {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((event: Record<string, unknown>) => console.log(JSON.stringify(event)));
  const isDry = deps.dryRun === true;
  const isAsDraft = deps.asDraft === true;
  const loadSources = deps.loadSources ?? ((db: Pool) => fetchActiveSources(db));
  const ingest = deps.ingest ?? ingestSource;
  const process = deps.process ?? processArticle;
  const fetchHistory = deps.fetchHistory ?? fetchHistoricalContext30d;
  const triage = deps.triage ?? triageCandidates;

  const db = {
    markSourceChecked: deps.markSourceChecked ?? markSourceChecked,
    recordSourceError: deps.recordSourceError ?? recordSourceError,
    batchCheckKnownUrls: deps.batchCheckKnownUrls ?? batchCheckKnownUrls,
    upsertCandidates: deps.upsertCandidates ?? upsertCandidates,
    fetchNewCandidates: deps.fetchNewCandidates ?? fetchNewCandidates,
    saveCandidateScores: deps.saveCandidateScores ?? saveCandidateScores,
    fetchTopScoredCandidates: deps.fetchTopScoredCandidates ?? fetchTopScoredCandidates,
    fetchClusterCandidates: deps.fetchClusterCandidates ?? fetchClusterCandidates,
    fetchRecentClusters: deps.fetchRecentClusters ?? fetchRecentClusters,
    updateCandidateStatus: deps.updateCandidateStatus ?? updateCandidateStatus,
    requeueCandidateWithCategory: deps.requeueCandidateWithCategory ?? requeueCandidateWithCategory,
    countNewCandidates: deps.countNewCandidates ?? countNewCandidates,
    resetStaleProcessingCandidates: deps.resetStaleProcessingCandidates ?? resetStaleProcessingCandidates,
    expireStaleCandidates: deps.expireStaleCandidates ?? expireStaleCandidates,
    pruneTerminalCandidates: deps.pruneTerminalCandidates ?? pruneTerminalCandidates,
    countPublishedLast24h: deps.countPublishedLast24h ?? countPublishedLast24h,
    getFailure: deps.getFailure ?? getFailure,
    recordFailure: deps.recordFailure ?? recordFailure,
    clearFailure: deps.clearFailure ?? clearFailure,
    pruneExpiredFailures: deps.pruneExpiredFailures ?? pruneExpiredFailures,
  };

  const htmlProviders = resolveHtmlProviders(deps, config);

  // Lazy cache historii 30d: jedno zapytanie na run, unieważniane po publikacji.
  let cachedHistory: Promise<Array<{ title: string; tech_summary: unknown }>> | null = null;
  const history: typeof fetchHistoricalContext30d = (dbPool, limit) => {
    if (!cachedHistory) {
      cachedHistory = fetchHistory(dbPool, limit).catch((error: unknown) => {
        cachedHistory = null;
        throw error;
      });
    }
    return cachedHistory;
  };

  const startedAt = now().toISOString();
  const startedMs = now().getTime();
  const report: RunReport = {
    started_at: startedAt,
    finished_at: startedAt,
    sources: 0,
    links: 0,
    processed: 0,
    published: 0,
    rejected: 0,
    draft: 0,
    pending_media: 0,
    ...(isAsDraft ? { as_draft: true, as_draft_ready: 0 } : {}),
    dry_run: 0,
    dropped_silent: 0,
    errors: [],
    fallback_used: 0,
    image_fallback_used: 0,
    research_failed: 0,
    draft_rate: 0,
    source_errors: 0,
    verify_confirmed: 0,
    verify_refuted: 0,
    verify_uncertain: 0,
    verify_serp_used: 0,
    verify_fetches: 0,
    repair_attempts: 0,
    repair_success: 0,
    repair_failed: 0,
    sources_skipped_interval: 0,
    sources_paused: 0,
    candidates_upserted: 0,
    candidates_triaged: 0,
    candidates_skipped_triage: 0,
    published_last_24h: 0,
    daily_cap_reached: false,
    articles: [],
  };

  const elapsed = (): number => now().getTime() - startedMs;
  const deadlineExceeded = (): boolean => !isDry && elapsed() > config.RUN_TIMEOUT_MS;

  let timeoutRecorded = false;
  const softDeadlinePassed = (out: RunReport): boolean => {
    if (!deadlineExceeded()) return false;
    if (!timeoutRecorded) {
      timeoutRecorded = true;
      out.errors.push(`timeout: soft deadline ${config.RUN_TIMEOUT_MS}ms`);
      log({ event: "run_timeout_soft", elapsedMs: elapsed() });
    }
    return true;
  };

  const maxProcessed = deps.maxProcessed ?? config.MAX_PROCESSED_PER_RUN;

  const pipelineOptions = () =>
    isDry
      ? {
          persist: false,
          ...(isAsDraft ? { asDraft: true } : {}),
          config,
          history,
          verifyMaxAtoms: config.VERIFY_MAX_ATOMS,
          maxRepairAttempts: config.REPAIR_MAX_ATTEMPTS,
          ...(deps.url ? { skipDuplicateCheck: true } : {}),
          ...(deps.category ? { targetCategory: deps.category } : {}),
          htmlProviders,
        }
      : {
          ...(isAsDraft ? { asDraft: true } : {}),
          config,
          history,
          notify: deps.notify,
          verifyMaxAtoms: config.VERIFY_MAX_ATOMS,
          maxRepairAttempts: config.REPAIR_MAX_ATTEMPTS,
          ...(deps.category ? { targetCategory: deps.category } : {}),
          htmlProviders,
          shouldStop: deadlineExceeded,
        };

  const setCandidateStatus = async (candidateId: string | null, status: CandidateStatus): Promise<void> => {
    if (isDry || !candidateId) return;
    try {
      await db.updateCandidateStatus(pool, { ids: [candidateId] }, status);
    } catch (error) {
      log({ event: "candidate_status_error", candidateId, status, error: message(error) });
    }
  };

  const setCandidateStatuses = async (candidateIds: string[], status: CandidateStatus, label?: string): Promise<void> => {
    const ids = candidateIds.filter((id) => typeof id === "string" && id.length > 0);
    if (isDry || ids.length === 0) return;
    try {
      await db.updateCandidateStatus(pool, { ids }, status);
    } catch (error) {
      log({ event: "candidate_status_error", ids, status, label, error: message(error) });
    }
  };

  const requeueWithCategory = async (candidateId: string, actualCategory: Category): Promise<void> => {
    if (isDry) return;
    try {
      await db.requeueCandidateWithCategory(pool, candidateId, actualCategory);
    } catch (error) {
      log({ event: "candidate_status_error", candidateId, status: "scored", actualCategory, error: message(error) });
    }
  };

  /**
   * Źródła #2/#3 tego samego klastra: lider nigdy nie trafia na listę dodatkowych,
   * a źródło w backofcie jest pomijane i oznaczane jako `skipped`.
   */
  const resolveClusterExtras = async (
    candidate: QueueCandidate,
    candidateId: string | null
  ): Promise<{ ids: string[]; candidates: RawArticleCandidate[] }> => {
    if (isDry) {
      return { ids: [], candidates: (candidate.clusterCandidates ?? []).slice(0, MAX_CLUSTER_EXTRA_SOURCES) };
    }
    if (!candidate.clusterKey) return { ids: [], candidates: [] };

    let rows: ScoredCandidateRow[] = [];
    try {
      rows = await db.fetchClusterCandidates(
        pool,
        candidate.clusterKey,
        MAX_CLUSTER_EXTRA_SOURCES + 1,
        deps.sourceId ? { sourceId: deps.sourceId } : undefined
      );
    } catch (error) {
      log({ event: "cluster_fetch_error", clusterKey: candidate.clusterKey, error: message(error) });
      rows = [];
    }

    const picked: ScoredCandidateRow[] = [];
    for (const row of rows) {
      if (picked.length >= MAX_CLUSTER_EXTRA_SOURCES) break;
      if (candidateId && row.id === candidateId) continue;
      if (row.source_url === candidate.sourceUrl) continue;

      let failure: Awaited<ReturnType<typeof getFailure>> = null;
      try {
        failure = await db.getFailure(pool, row.source_url);
      } catch (error) {
        log({ event: "failure_store_error", op: "get_extra", error: message(error) });
      }
      if (shouldSkipFailure(failure)) {
        await setCandidateStatus(row.id, "skipped");
        log({
          event: "dropped",
          reason: "failure_backoff",
          sourceUrl: row.source_url,
          attempts: failure?.attempts ?? null,
        });
        continue;
      }
      picked.push(row);
    }

    const ids = picked.map((row) => row.id);
    // Lider jest już w `processing` (processQueue) — tu przestawiamy wyłącznie źródła dodatkowe.
    if (ids.length > 0) await setCandidateStatuses(ids, "processing", "cluster");

    return { ids, candidates: picked.map(toExtraCandidate) };
  };

  /**
   * Po zakończeniu pipeline'u temat jest zamknięty tylko dla publikacji/draftu/duplikatu
   * semantycznego (Wariant A). Po odrzuceniu lub błędzie lidera źródła wracają do `scored`.
   */
  const applyExtraStatuses = async (ids: string[], outcome: ArticleOutcome): Promise<void> => {
    if (isDry || ids.length === 0) return;
    const closed =
      outcome.status === "published" ||
      outcome.status === "draft" ||
      (outcome.status === "dropped" && outcome.reason === "semantic_duplicate");
    await setCandidateStatuses(ids, closed ? "done" : "scored", "cluster");
  };

  const handleSourceError = async (source: SourceForIngestion, errorText: string): Promise<void> => {
    if (isDry) return;
    try {
      // KRYTYCZNE (DR-3): nigdy nie przekazujemy 0 — 0 = brak auto-pauzy, nie „pauza od razu”.
      const state = await db.recordSourceError(pool, source.id, errorText, {
        ...(config.SOURCE_AUTO_PAUSE_AFTER > 0 ? { autoPauseAfter: config.SOURCE_AUTO_PAUSE_AFTER } : {}),
      });
      if (state && state.is_active === false) {
        report.sources_paused += 1;
        log({
          event: "source_auto_paused",
          sourceId: source.id,
          name: source.name,
          consecutiveErrors: state.consecutive_errors,
        });
      }
    } catch (error) {
      log({ event: "source_health_error", sourceId: source.id, error: message(error) });
    }
  };

  const markChecked = async (source: SourceForIngestion): Promise<void> => {
    if (isDry) return;
    try {
      await db.markSourceChecked(pool, source.id);
    } catch (error) {
      log({ event: "source_health_error", op: "mark_checked", sourceId: source.id, error: message(error) });
    }
  };

  const applyOutcomeStatus = async (
    candidate: QueueCandidate,
    candidateId: string | null,
    outcome: ArticleOutcome
  ): Promise<void> => {
    if (!candidateId) return;

    switch (outcome.status) {
      case "published":
        await setCandidateStatus(candidateId, "done");
        return;
      case "draft":
        // Wariant A: cron nie ponawia draftów ani duplikatu klastra.
        await setCandidateStatus(candidateId, "done");
        return;
      case "dropped":
        if (outcome.reason === "category_mismatch") {
          await requeueWithCategory(candidateId, outcome.actualCategory);
          return;
        }
        await setCandidateStatus(candidateId, outcome.reason === "semantic_duplicate" ? "done" : "skipped");
        return;
      case "rejected":
        // Odrzucenie jednego źródła nie może zablokować tego samego tematu z innego.
        await setCandidateStatus(candidateId, "rejected");
        return;
      case "error": {
        let updated: Awaited<ReturnType<typeof getFailure>> = null;
        try {
          updated = await db.getFailure(pool, candidate.sourceUrl);
        } catch (error) {
          log({ event: "failure_store_error", op: "get_after_record", error: message(error) });
        }
        await setCandidateStatus(candidateId, shouldSkipFailure(updated) ? "skipped" : "scored");
        return;
      }
      default:
        return;
    }
  };

  const processedIds = new Set<string>();

  const processQueue = async (out: RunReport, queue: QueueCandidate[], publishBudget: number): Promise<void> => {
    for (let index = 0; index < queue.length; index++) {
      const candidate = queue[index]!;
      const remaining = queue.length - index;
      const candidateId = typeof candidate.id === "string" ? candidate.id : null;

      if (candidateId && processedIds.has(candidateId)) continue;

      const readyDrafts = out.as_draft_ready ?? 0;
      if (out.published + out.pending_media + (isAsDraft ? readyDrafts : 0) >= publishBudget) {
        log({
          event: "run_limit_reached",
          published: out.published,
          pending_media: out.pending_media,
          ...(isAsDraft ? { as_draft: true, as_draft_ready: readyDrafts } : {}),
          remaining,
        });
        break;
      }
      if (out.processed >= maxProcessed) {
        log({ event: "run_processed_limit", processed: out.processed, remaining });
        break;
      }
      if (softDeadlinePassed(out)) break;

      if (!isDry) {
        let failure: Awaited<ReturnType<typeof getFailure>> = null;
        try {
          failure = await db.getFailure(pool, candidate.sourceUrl);
        } catch (error) {
          log({ event: "failure_store_error", op: "get", error: message(error) });
        }
        if (shouldSkipFailure(failure)) {
          await setCandidateStatus(candidateId, "skipped");
          out.dropped_silent += 1;
          log({
            event: "dropped",
            reason: "failure_backoff",
            sourceUrl: candidate.sourceUrl,
            attempts: failure?.attempts ?? null,
          });
          continue;
        }
        await setCandidateStatus(candidateId, "processing");
      }

      if (candidateId) processedIds.add(candidateId);

      const clusterExtras = await resolveClusterExtras(candidate, candidateId);

      let outcome: ArticleOutcome;
      try {
        outcome = await process(pool, candidate, {
          ...pipelineOptions(),
          additionalCandidates: clusterExtras.candidates,
        });
      } catch (error) {
        outcome = { status: "error", stage: "pipeline", error: message(error) };
      }

      // Naprawa głodzenia: duplikat URL nie pali slotu MAX_PROCESSED_PER_RUN.
      const burnsSlot = !(outcome.status === "dropped" && outcome.reason === "url_duplicate");
      if (burnsSlot) out.processed += 1;
      countOutcome(out, outcome);

      // Świeżo opublikowany artykuł musi wejść do kontekstu kolejnego Bramkarza w tym runie.
      if (outcome.status === "published") cachedHistory = null;

      if (!isDry) {
        try {
          if (outcome.status === "error") {
            await db.recordFailure(pool, {
              sourceUrl: candidate.sourceUrl,
              stage: outcome.stage,
              error: outcome.error,
            });
          } else {
            await db.clearFailure(pool, candidate.sourceUrl);
          }
        } catch (error) {
          log({
            event: "failure_store_error",
            op: outcome.status === "error" ? "record" : "clear",
            error: message(error),
          });
        }

        await applyOutcomeStatus(candidate, candidateId, outcome);
        await applyExtraStatuses(clusterExtras.ids, outcome);
      }

      if (outcome.status === "dry_run") {
        log({
          event: "dry_run",
          wouldBe: outcome.wouldBe,
          ...(isAsDraft || outcome.asDraft ? { asDraft: true } : {}),
          sourceUrl: candidate.sourceUrl,
          reason: outcome.reason,
          stage: outcome.review?.stage ?? null,
          needsHumanCheck: outcome.review?.needsHumanCheck ?? false,
          issues: outcome.review?.issues ?? [],
          repairAttempts: outcome.review?.repairAttempts ?? 0,
          repairedClaims: outcome.review?.repairedClaims ?? [],
        });
      } else if (outcome.status === "dropped") {
        if (outcome.reason === "category_mismatch") {
          log({
            event: "dropped",
            reason: outcome.reason,
            targetCategory: deps.category ?? null,
            actualCategory: outcome.actualCategory,
            sourceUrl: candidate.sourceUrl,
          });
        } else {
          log({ event: "dropped", reason: outcome.reason, sourceUrl: candidate.sourceUrl });
        }
      } else if (outcome.status === "published") {
        const {
          imageFallbackReason,
          inlineImagesGenerated,
          inlineImagesFailed,
          inlineImageErrors,
          ...restOutcome
        } = outcome;
        log({
          event: "article",
          sourceUrl: candidate.sourceUrl,
          ...restOutcome,
          inline_images_generated: inlineImagesGenerated ?? 0,
          inline_images_failed: inlineImagesFailed ?? 0,
          ...(inlineImageErrors && inlineImageErrors.length > 0 ? { inline_image_errors: inlineImageErrors } : {}),
          ...(outcome.imageVia === "default" && imageFallbackReason
            ? { image_fallback_reason: imageFallbackReason }
            : {}),
        });
      } else {
        log({ event: "article", sourceUrl: candidate.sourceUrl, ...outcome });
      }
    }
  };

  const finish = async (out: RunReport): Promise<RunReport> => {
    out.finished_at = now().toISOString();
    out.draft_rate = computeDraftRate(out.published, out.draft);
    log({ event: "run_summary", ...out });

    if (!isDry) {
      const summary = formatRunSummary(out, elapsed());
      const needsAlert = shouldAlert(out) || out.errors.some((error) => error.startsWith("timeout:"));
      if (deps.notify && !deps.skipSummaryNotify) {
        await deps.notify(needsAlert ? `⚠️ ALERT\n${summary}` : summary);
      }
      if (deps.healthcheck) await deps.healthcheck("success");
    }

    return out;
  };

  if (!isDry && deps.healthcheck) {
    await deps.healthcheck("start");
  }

  // ---- Ścieżka diagnostyczna `--url`: zero Etapu 1, zero capu dziennego ----
  if (deps.url) {
    report.links = 1;
    await processQueue(report, [{ sourceId: null, originalTitle: deps.url, sourceUrl: deps.url }], config.MAX_PUBLISHED_PER_RUN);
    return finish(report);
  }

  if (!isDry) {
    const maintenance: Array<[string, () => Promise<unknown>]> = [
      ["resetStaleProcessingCandidates", () => db.resetStaleProcessingCandidates(pool, CANDIDATE_PROCESSING_STALE_MINUTES)],
      ["expireStaleCandidates", () => db.expireStaleCandidates(pool, CANDIDATE_EXPIRE_DAYS)],
      ["pruneTerminalCandidates", () => db.pruneTerminalCandidates(pool, CANDIDATE_PRUNE_DAYS)],
      [
        "pruneExpiredFailures",
        async () => {
          const pruned = await db.pruneExpiredFailures(pool, FAILURE_PRUNE_DAYS);
          if (pruned > 0) log({ event: "failures_pruned", pruned, olderThanDays: FAILURE_PRUNE_DAYS });
        },
      ],
    ];
    for (const [op, run] of maintenance) {
      try {
        await run();
      } catch (error) {
        log({ event: "maintenance_error", op, error: message(error) });
      }
    }
  }

  // ===== ETAP 1: ingestion + kolejka kandydatów — ZAWSZE przed sprawdzeniem capu =====
  const allSources = await loadSources(pool);
  let selected = allSources;
  if (deps.sourceId) {
    selected = allSources.filter((source) => source.id === deps.sourceId);
    if (selected.length === 0) report.errors.push(`persist: nie znaleziono źródła ${deps.sourceId}`);
  }

  let dueSources = selected;
  if (!deps.sourceId) {
    // Diagnostyka `--source-id` celowo pomija interwał — zawsze sprawdza wskazane źródło.
    const nowDate = now();
    dueSources = selected.filter((source) => isSourceDue(source, nowDate));
    report.sources_skipped_interval = selected.length - dueSources.length;
  }
  report.sources = dueSources.length;
  if (isDry && deps.category) {
    log({
      event: "dry_run_category_sources",
      category: deps.category,
      sourcesDue: dueSources.length,
      sourcesSkippedInterval: report.sources_skipped_interval,
    });
  }

  const limit = pLimit(config.FETCH_CONCURRENCY);
  const maxLinks = deps.maxLinks ?? config.MAX_LINKS_PER_SOURCE;
  const perSource = await Promise.all(
    dueSources.map((source) =>
      limit(async (): Promise<RawArticleCandidate[]> => {
        try {
          const result = await ingest(source, {
            maxLinks,
            providers: htmlProviders,
            ...(config.SCRAPINGANT_API_KEY ? { scrapingAntKey: config.SCRAPINGANT_API_KEY } : {}),
            scrapingAntConcurrency: config.SCRAPINGANT_CONCURRENCY,
            now,
          });
          if (result.via && result.via !== "direct") report.fallback_used += 1;
          if (result.error) {
            report.source_errors += 1;
            log({ event: "source_error", sourceId: source.id, name: source.name, error: result.error });
            await handleSourceError(source, result.error);
            return result.candidates;
          }
          await markChecked(source);
          return result.candidates;
        } catch (error) {
          const errorText = message(error);
          report.source_errors += 1;
          log({ event: "source_error", sourceId: source.id, name: source.name, error: errorText });
          await handleSourceError(source, errorText);
          return [];
        }
      })
    )
  );

  const seen = new Set<string>();
  const ingested: RawArticleCandidate[] = [];
  for (const links of perSource) {
    for (const candidate of links) {
      if (seen.has(candidate.sourceUrl)) {
        report.dropped_silent += 1;
        log({ event: "dropped", reason: "run_duplicate", sourceUrl: candidate.sourceUrl });
        continue;
      }
      seen.add(candidate.sourceUrl);
      ingested.push(candidate);
    }
  }

  let knownUrls = new Set<string>();
  try {
    knownUrls = await db.batchCheckKnownUrls(pool, ingested.map((candidate) => candidate.sourceUrl));
  } catch (error) {
    // Fail-open: brak dedupu nie może wyłączyć całego Etapu 1.
    log({ event: "known_urls_error", error: message(error) });
    knownUrls = new Set<string>();
  }

  const newCandidates = ingested.filter((candidate) => {
    if (!knownUrls.has(candidate.sourceUrl)) return true;
    report.dropped_silent += 1;
    log({ event: "dropped", reason: "url_duplicate", sourceUrl: candidate.sourceUrl });
    return false;
  });
  report.links = newCandidates.length;

  let queue: QueueCandidate[] = [];

  function recordTriageCounters(result: TriageOutcome): void {
    report.candidates_triaged = result.scoredCount + result.skippedCount;
    report.candidates_skipped_triage = result.skippedCount;
    for (const error of result.errors) report.errors.push(`triage: ${error}`);
    if (result.missingCount > 0) log({ event: "triage_missing_indices", missing: result.missingCount });
  }

  const persistTriage = async (result: TriageOutcome): Promise<void> => {
    if (result.scores.length > 0) {
      try {
        await db.saveCandidateScores(pool, result.scores);
      } catch (error) {
        log({ event: "candidate_scores_error", error: message(error) });
        report.errors.push(`candidate_scores: ${message(error)}`);
      }
    }
    recordTriageCounters(result);
  };

  if (!isDry) {
    try {
      report.candidates_upserted = await db.upsertCandidates(
        pool,
        newCandidates.map((candidate) => ({
          sourceId: candidate.sourceId,
          sourceUrl: candidate.sourceUrl,
          originalTitle: candidate.originalTitle,
          snippet: candidate.snippet ?? null,
          pubDate: candidate.pubDate ?? null,
        }))
      );
    } catch (error) {
      log({ event: "candidates_upsert_error", error: message(error) });
      report.errors.push(`candidates_upsert: ${message(error)}`);
    }

    if (!deadlineExceeded()) {
      // Spójność klastrów między runami: triage dostaje klucze z ostatnich 48h (fail-open).
      let existingClusters: string[] = [];
      try {
        existingClusters = await db.fetchRecentClusters(pool, RECENT_CLUSTERS_HOURS, RECENT_CLUSTERS_LIMIT);
      } catch (error) {
        log({ event: "recent_clusters_error", error: message(error) });
        existingClusters = [];
      }

      let pending: ScoredCandidateRow[] = [];
      try {
        pending = await db.fetchNewCandidates(
          pool,
          config.TRIAGE_MAX_PER_RUN,
          deps.sourceId ? { sourceId: deps.sourceId } : undefined
        );
      } catch (error) {
        log({ event: "candidates_fetch_error", error: message(error) });
        pending = [];
      }

      if (pending.length > 0) {
        const result = await triage(pending.map(toTriageInput), {
          ...triageDeps(config, deadlineExceeded),
          existingClusters,
        });
        await persistTriage(result);
      }
    }
  } else {
    // DRY-RUN: ZERO zapisów do `sources` i `candidates`; triage tylko w pamięci.
    const sliced = newCandidates.slice(0, config.TRIAGE_MAX_PER_RUN);
    if (sliced.length > 0 && !deadlineExceeded()) {
      const result = await triage(sliced.map(toDryTriageInput), triageDeps(config, deadlineExceeded));
      recordTriageCounters(result);
      queue = buildDryQueue(sliced, result.scores, deps.category);
    }
    if (deps.category && queue.length === 0) {
      log({
        event: "category_queue_empty",
        category: deps.category,
        remainingNew: Math.max(0, newCandidates.length - sliced.length),
      });
    }
  }

  // ===== Dzienny cap — dopiero po Etapie 1 (zero głodzenia kolejki) =====
  let publishBudget: number;
  if (isDry || isAsDraft) {
    publishBudget = config.MAX_PUBLISHED_PER_RUN;
  } else {
    try {
      const publishedLast24h = await db.countPublishedLast24h(pool);
      report.published_last_24h = publishedLast24h;
      publishBudget = Math.min(
        config.MAX_PUBLISHED_PER_RUN,
        Math.max(0, config.MAX_PUBLISHED_PER_DAY - publishedLast24h)
      );
      if (publishBudget === 0) {
        report.daily_cap_reached = true;
        log({ event: "daily_cap_reached", publishedLast24h });
      }
    } catch (error) {
      // Fail-safe: bez wiedzy o dziennym capie nie publikujemy i nie palimy kosztów LLM.
      log({ event: "daily_cap_check_failed", error: message(error) });
      report.errors.push(`daily_cap: ${message(error)}`);
      publishBudget = 0;
    }
  }

  // ===== ETAP 2: pipeline TOP klastrów dnia =====
  // Soft deadline sprawdzamy także przy `publishBudget === 0`: timeout ma trafić do raportu i eventów.
  const timedOut = !isDry && softDeadlinePassed(report);
  if (!isDry && !timedOut && publishBudget > 0) {
    let rows: ScoredCandidateRow[] = [];
    const topOptions = {
      ...(deps.sourceId ? { sourceId: deps.sourceId } : {}),
      ...(deps.category ? { category: deps.category } : {}),
    };
    try {
      rows = await db.fetchTopScoredCandidates(
        pool,
        Math.min(100, Math.max(maxProcessed * 2, 20)),
        Object.keys(topOptions).length > 0 ? topOptions : undefined
      );
    } catch (error) {
      log({ event: "candidates_top_error", error: message(error) });
      rows = [];
    }
    queue = rows.map(toQueueCandidate);
    if (deps.category && queue.length === 0) {
      let remainingNew = 0;
      try {
        remainingNew = await db.countNewCandidates(pool, deps.sourceId ? { sourceId: deps.sourceId } : undefined);
      } catch (error) {
        log({ event: "candidates_count_error", error: message(error) });
      }
      log({ event: "category_queue_empty", category: deps.category, remainingNew });
    }
  }

  await processQueue(report, queue, publishBudget);
  return finish(report);
}

function triageDeps(config: AppConfig, deadlineExceeded: () => boolean) {
  const provider = config.DECISION_PROVIDER;
  return {
    provider,
    model: resolveDecisionModel({
      provider,
      decisionModel: config.DECISION_MODEL,
      geminiLiteModel: config.GEMINI_LITE_MODEL,
    }),
    apiKey: provider === "gemini" ? config.GEMINI_API_KEY : config.DEEPSEEK_API_KEY,
    baseUrl: config.DEEPSEEK_BASE_URL,
    timeoutMs: config.LLM_TIMEOUT_MS,
    batchSize: config.TRIAGE_BATCH_SIZE,
    minScore: config.TRIAGE_MIN_SCORE,
    shouldStop: deadlineExceeded,
  };
}

/** Wspólny łańcuch fallbacków HTML dla obu etapów (pusty = tylko direct-fetch). */
function resolveHtmlProviders(deps: OrchestratorDeps, config: AppConfig): HtmlFetchProvider[] {
  if (deps.htmlProviders) return deps.htmlProviders;
  if (!config.SCRAPINGANT_API_KEY) return [];
  return [
    createScrapingAntProvider({
      apiKey: config.SCRAPINGANT_API_KEY,
      concurrency: config.SCRAPINGANT_CONCURRENCY,
    }),
  ];
}

function toTriageInput(row: ScoredCandidateRow): TriageCandidateInput {
  return {
    id: row.id,
    originalTitle: row.original_title,
    snippet: row.snippet,
    pubDate: row.pub_date,
    sourcePriority: row.source_priority,
  };
}

function toDryTriageInput(candidate: RawArticleCandidate, index: number): TriageCandidateInput {
  return {
    id: `dry-${index}`,
    originalTitle: candidate.originalTitle,
    snippet: candidate.snippet ?? null,
    pubDate: candidate.pubDate ?? null,
  };
}

function toQueueCandidate(row: ScoredCandidateRow): QueueCandidate {
  return {
    id: row.id,
    sourceId: row.source_id,
    originalTitle: row.original_title,
    sourceUrl: row.source_url,
    snippet: row.snippet,
    pubDate: row.pub_date ? row.pub_date.toISOString() : null,
    clusterKey: row.cluster_key,
  };
}

function toExtraCandidate(row: ScoredCandidateRow): RawArticleCandidate {
  return {
    sourceId: row.source_id,
    originalTitle: row.original_title,
    sourceUrl: row.source_url,
    snippet: row.snippet,
    pubDate: row.pub_date ? row.pub_date.toISOString() : null,
  };
}

/**
 * Dry-run: max 1 lider na klaster (malejąco po score), a pozostali członkowie klastra
 * trafiają do lidera jako `clusterCandidates` — synteza 1–3 źródeł bez zapisu do DB.
 * Gdy podano `targetCategory`, lidera wybieramy wyłącznie spośród kandydatów tej kategorii
 * (dodatki klastra mogą pochodzić z różnych kategorii — spójnie z SQL w Etapie 2).
 */
function buildDryQueue(
  candidates: RawArticleCandidate[],
  scores: CandidateScoreInput[],
  targetCategory?: Category
): QueueCandidate[] {
  const byId = new Map<string, RawArticleCandidate>();
  candidates.forEach((candidate, index) => byId.set(`dry-${index}`, candidate));

  const ranked = scores
    .map((score, order) => ({ score, order, candidate: byId.get(score.id) }))
    .filter((entry): entry is { score: CandidateScoreInput; order: number; candidate: RawArticleCandidate } =>
      entry.score.status === "scored" && entry.candidate !== undefined
    )
    .sort((a, b) => (b.score.score ?? 0) - (a.score.score ?? 0) || a.order - b.order);

  const clusters = new Map<
    string,
    Array<{ candidate: RawArticleCandidate; score: number; category: string | null; order: number }>
  >();
  for (const entry of ranked) {
    const key = entry.score.clusterKey ?? `candidate-${entry.order}`;
    const bucket = clusters.get(key);
    const member = {
      candidate: entry.candidate,
      score: entry.score.score ?? 0,
      category: entry.score.category ?? null,
      order: entry.order,
    };
    if (bucket) bucket.push(member);
    else clusters.set(key, [member]);
  }

  const picked: Array<{ item: QueueCandidate; leadScore: number; leadOrder: number }> = [];
  for (const [key, members] of clusters) {
    const eligible = targetCategory ? members.filter((member) => member.category === targetCategory) : members;
    if (eligible.length === 0) continue;
    const [lead] = [...eligible].sort((a, b) => b.score - a.score || a.order - b.order);
    if (!lead) continue;
    const clusterCandidates = [...members]
      .filter((member) => member.order !== lead.order)
      .sort((a, b) => b.score - a.score || a.order - b.order)
      .slice(0, MAX_CLUSTER_EXTRA_SOURCES)
      .map((member) => member.candidate);
    picked.push({
      item: {
        ...lead.candidate,
        clusterKey: key,
        ...(clusterCandidates.length > 0 ? { clusterCandidates } : {}),
      },
      leadScore: lead.score,
      leadOrder: lead.order,
    });
  }
  return picked
    .sort((a, b) => b.leadScore - a.leadScore || a.leadOrder - b.leadOrder)
    .map((entry) => entry.item);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const isFallbackVia = (via: string | null | undefined): boolean => Boolean(via && via !== "direct");

function countVerify(report: RunReport, verify: VerifyStats | undefined): void {
  if (!verify) return;
  report.verify_confirmed += verify.confirmed;
  report.verify_refuted += verify.refuted;
  report.verify_uncertain += verify.uncertain;
  report.verify_serp_used += verify.serp;
  report.verify_fetches += verify.fetches;
}

function countRepair(
  report: RunReport,
  attempts: number | undefined,
  repaired: boolean | undefined,
  published: boolean
): void {
  const count = attempts ?? 0;
  report.repair_attempts += count;
  if (count === 0) return;
  if (repaired && published) report.repair_success += 1;
  else report.repair_failed += 1;
}

function computeDraftRate(published: number, draft: number): number {
  const total = published + draft;
  if (total <= 0) return 0;
  return Math.round((draft / total) * 100) / 100;
}

function countOutcome(report: RunReport, outcome: ArticleOutcome): void {
  switch (outcome.status) {
    case "published":
      report.published += 1;
      if (outcome.articleId && outcome.slug) {
        report.articles ??= [];
        report.articles.push({
          id: outcome.articleId,
          status: "published",
          needs_human_check: outcome.needsHumanCheck ?? false,
          ...(outcome.mediaStatus !== undefined ? { media_status: outcome.mediaStatus } : {}),
          title: outcome.title ?? outcome.slug,
          slug: outcome.slug,
        });
      }
      if (isFallbackVia(outcome.via)) report.fallback_used += 1;
      report.fallback_used += outcome.extraFallbacks ?? 0;
      if (outcome.imageVia === "default") report.image_fallback_used += 1;
      if (outcome.researchFailed) report.research_failed += 1;
      countVerify(report, outcome.verify);
      countRepair(report, outcome.repairAttempts, outcome.repaired, true);
      break;
    case "draft": {
      const isPendingMedia = outcome.pendingMedia === true;
      const isReadyAsDraft = !isPendingMedia && outcome.asDraft === true;
      if (isPendingMedia) {
        report.pending_media += 1;
      } else if (isReadyAsDraft) {
        report.as_draft_ready = (report.as_draft_ready ?? 0) + 1;
      } else {
        report.draft += 1;
      }
      if (outcome.articleId && outcome.slug) {
        report.articles ??= [];
        const mediaStatus = isPendingMedia ? (outcome.mediaStatus ?? "pending_media") : outcome.mediaStatus;
        report.articles.push({
          id: outcome.articleId,
          status: "draft",
          needs_human_check: outcome.needsHumanCheck ?? !isReadyAsDraft,
          ...(mediaStatus !== undefined ? { media_status: mediaStatus } : {}),
          title: outcome.title ?? outcome.slug,
          slug: outcome.slug,
        });
      }
      if (isFallbackVia(outcome.via)) report.fallback_used += 1;
      report.fallback_used += outcome.extraFallbacks ?? 0;
      if (isReadyAsDraft && outcome.imageVia === "default") report.image_fallback_used += 1;
      if (outcome.researchFailed) report.research_failed += 1;
      countVerify(report, outcome.verify);
      countRepair(report, outcome.repairAttempts, outcome.repaired, isPendingMedia || isReadyAsDraft);
      break;
    }
    case "rejected":
      report.rejected += 1;
      if (isFallbackVia(outcome.via)) report.fallback_used += 1;
      break;
    case "dropped":
      report.dropped_silent += 1;
      break;
    case "error":
      report.errors.push(`${outcome.stage}: ${outcome.error}`);
      break;
    case "dry_run":
      report.dry_run += 1;
      if (isFallbackVia(outcome.via)) report.fallback_used += 1;
      report.fallback_used += outcome.extraFallbacks ?? 0;
      if (outcome.researchFailed) report.research_failed += 1;
      countVerify(report, outcome.review?.verify);
      countRepair(
        report,
        outcome.review?.repairAttempts,
        outcome.review?.repaired,
        outcome.wouldBe === "published" || outcome.wouldBe === "pending_media" || outcome.asDraft === true
      );
      break;
  }
}

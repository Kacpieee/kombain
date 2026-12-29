import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { AppConfig } from "./config.js";
import type { IngestionDeps, SourceForIngestion, RawArticleCandidate } from "./services/ingestion.js";
import { isSourceDue, runOnce as runOnceRaw } from "./orchestrator.js";
import type { OrchestratorDeps } from "./orchestrator.js";
import type { CandidateScoreInput, CandidateStatus, ScoredCandidateRow } from "@kombain/db";
import type { TriageCandidateInput } from "./services/triage.js";
import type { ArticleOutcome, PipelineOverrides } from "./pipeline.js";

const POOL = {} as Pool;
const CONFIG: AppConfig = {
  DIRECT_DATABASE_URL: "postgres://x",
  GEMINI_API_KEY: "k",
  GEMINI_LITE_MODEL: "lite",
  GEMINI_PRO_MODEL: "gemini-4-hydrogen",
  DECISION_PROVIDER: "deepseek",
  DECISION_MODEL: "deepseek-flash",
  LLM_TIMEOUT_MS: 90_000,
  MAX_INPUT_CHARS: 20_000,
  HISTORY_30D_LIMIT: 100,
  SCRAPINGANT_API_KEY: undefined,
  DEEPSEEK_API_KEY: undefined,
  DEEPSEEK_BASE_URL: "https://api.deepseek.com",
  SEARCH_PROVIDER: "deepseek",
  VERIFY_PROVIDER: "deepseek",
  VERIFY_MAX_ATOMS: 8,
  REPAIR_MAX_ATTEMPTS: 1,
  MAX_PUBLISHED_PER_RUN: 2,
  MAX_LINKS_PER_SOURCE: 15,
  MAX_PROCESSED_PER_RUN: 10,
  FETCH_CONCURRENCY: 5,
  RUN_TIMEOUT_MS: 1_500_000,
  MAX_PUBLISHED_PER_DAY: 3,
  SOURCE_AUTO_PAUSE_AFTER: 5,
  SCRAPINGANT_CONCURRENCY: 1,
  TRIAGE_BATCH_SIZE: 25,
  TRIAGE_MAX_PER_RUN: 150,
  TRIAGE_MIN_SCORE: 4,
  R2_ENDPOINT: undefined,
  R2_BUCKET: "articles",
  R2_ACCESS_KEY_ID: undefined,
  R2_SECRET_ACCESS_KEY: undefined,
  R2_PUBLIC_BASE_URL: "https://media.kombain.pl",
  PUBLIC_SITE_URL: "https://kombain.pl",
  IMAGE_PROVIDER: "gemini",
  IMAGE_MODEL: "gemini-3.1-flash-lite-image",
  FAL_API_KEY: undefined,
  FAL_IMAGE_MODEL: "fal-ai/flux/schnell",
  IMAGE_TIMEOUT_MS: 45_000,
  ARTICLE_IMAGES_MIN: 2,
  ARTICLE_IMAGES_MAX: 3,
};


type Dep<T extends keyof OrchestratorDeps> = NonNullable<OrchestratorDeps[T]>;

interface FakeCandidateRow extends ScoredCandidateRow {
  order: number;
}

/**
 * In-memory magazyn kandydatów: odwzorowuje kontrakt `packages/db/candidates.ts`
 * (upsert → triage → TOP klastrów) bez bazy i bez sieci.
 */
function fakeStore(options: { publishedLast24h?: number; triageScore?: number } = {}) {
  const rows: FakeCandidateRow[] = [];
  const byUrl = new Map<string, FakeCandidateRow>();
  let seq = 0;

  const upsertCandidates: Dep<"upsertCandidates"> = async (_db, items) => {
    let inserted = 0;
    for (const item of items) {
      if (!item?.sourceUrl || byUrl.has(item.sourceUrl)) continue;
      seq += 1;
      const stamp = new Date();
      const row: FakeCandidateRow = {
        id: `cand-${seq}`,
        source_id: item.sourceId ?? null,
        source_url: item.sourceUrl,
        original_title: item.originalTitle,
        snippet: item.snippet ?? null,
        pub_date: item.pubDate ? new Date(item.pubDate) : null,
        status: "new",
        score: null,
        score_reason: null,
        category: null,
        cluster_key: null,
        created_at: stamp,
        updated_at: stamp,
        source_priority: 5,
        order: seq,
      };
      rows.push(row);
      byUrl.set(row.source_url, row);
      inserted += 1;
    }
    return inserted;
  };

  const strip = ({ order: _order, ...row }: FakeCandidateRow): ScoredCandidateRow => row;

  const fetchNewCandidates: Dep<"fetchNewCandidates"> = async (_db, limit = 100, options) =>
    rows
      .filter((row) => row.status === "new" && (!options?.sourceId || row.source_id === options.sourceId))
      .slice(0, limit)
      .map(strip);

  const countNewCandidates: Dep<"countNewCandidates"> = async (_db, options) =>
    rows.filter((row) => row.status === "new" && (!options?.sourceId || row.source_id === options.sourceId)).length;

  const saveCandidateScores: Dep<"saveCandidateScores"> = async (_db, scores) => {
    let updated = 0;
    for (const score of scores) {
      const row = rows.find((entry) => entry.id === score.id);
      if (!row || (row.status !== "new" && row.status !== "scored")) continue;
      row.score = score.score ?? null;
      row.score_reason = score.scoreReason ?? null;
      row.category = score.category ?? null;
      row.cluster_key = score.clusterKey ?? null;
      row.status = score.status === "skipped" ? "skipped" : "scored";
      updated += 1;
    }
    return updated;
  };

  const fetchTopScoredCandidates: Dep<"fetchTopScoredCandidates"> = async (_db, limit = 10, options) => {
    const clusters = new Set<string>();
    const ranked = rows
      .filter(
        (row) =>
          row.status === "scored" &&
          (!options?.sourceId || row.source_id === options.sourceId) &&
          (!options?.category || row.category === options.category)
      )
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.order - b.order);
    const out: ScoredCandidateRow[] = [];
    for (const row of ranked) {
      const key = row.cluster_key ?? row.id;
      if (clusters.has(key)) continue;
      clusters.add(key);
      out.push(strip(row));
    }
    return out.slice(0, limit);
  };

  const fetchClusterCandidates: Dep<"fetchClusterCandidates"> = async (_db, clusterKey, limit = 3, options) => {
    const key = clusterKey.trim().toLowerCase();
    return rows
      .filter(
        (row) =>
          row.cluster_key === key &&
          row.status === "scored" &&
          (!options?.sourceId || row.source_id === options.sourceId)
      )
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.order - b.order)
      .slice(0, limit)
      .map(strip);
  };

  const updateCandidateStatus: Dep<"updateCandidateStatus"> = async (_db, selector, status) => {
    const targets =
      "ids" in selector
        ? rows.filter((row) => selector.ids.includes(row.id))
        : rows.filter((row) => selector.urls.includes(row.source_url));
    for (const row of targets) row.status = status as CandidateStatus;
    return targets.length;
  };

  const requeueCandidateWithCategory: Dep<"requeueCandidateWithCategory"> = async (_db, id, actualCategory) => {
    const row = rows.find((entry) => entry.id === id);
    if (!row || (row.status !== "processing" && row.status !== "scored")) return 0;
    row.category = actualCategory;
    row.status = "scored";
    return 1;
  };

  const seed = (input: {
    sourceId: string | null;
    sourceUrl: string;
    status: CandidateStatus;
    score?: number;
    category?: string | null;
    originalTitle?: string;
    clusterKey?: string | null;
  }): FakeCandidateRow => {
    seq += 1;
    const stamp = new Date();
    const row: FakeCandidateRow = {
      id: `cand-${seq}`,
      source_id: input.sourceId,
      source_url: input.sourceUrl,
      original_title: input.originalTitle ?? `T ${input.sourceUrl}`,
      snippet: null,
      pub_date: null,
      status: input.status,
      score: input.score ?? null,
      score_reason: "seed",
      category: input.category ?? null,
      cluster_key: input.clusterKey ?? null,
      created_at: stamp,
      updated_at: stamp,
      source_priority: 5,
      order: seq,
    };
    rows.push(row);
    byUrl.set(row.source_url, row);
    return row;
  };

  return {
    rows,
    seed,
    publishedLast24h: options.publishedLast24h ?? 0,
    triageScore: options.triageScore ?? 7,
    deps: {
      upsertCandidates,
      fetchNewCandidates,
      countNewCandidates,
      saveCandidateScores,
      fetchTopScoredCandidates,
      fetchClusterCandidates,
      updateCandidateStatus,
      requeueCandidateWithCategory,
    },
  };
}

/** Domyślna infrastruktura testowa: zero DB, zero LLM, zero sieci. */
function defaultInfra(store = fakeStore()): OrchestratorDeps {
  return {
    ...store.deps,
    countPublishedLast24h: async () => store.publishedLast24h,
    batchCheckKnownUrls: async () => new Set<string>(),
    markSourceChecked: async () => {},
    recordSourceError: async () => ({ consecutive_errors: 1, is_active: true }),
    fetchRecentClusters: async () => [],
    resetStaleProcessingCandidates: async () => 0,
    expireStaleCandidates: async () => 0,
    pruneTerminalCandidates: async () => 0,
    pruneExpiredFailures: async () => 0,
    triage: async (items: TriageCandidateInput[]) => ({
      scores: items.map<CandidateScoreInput>((item) => ({
        id: item.id,
        score: store.triageScore,
        scoreReason: "fake",
        category: null,
        clusterKey: null,
        status: "scored",
      })),
      scoredCount: items.length,
      skippedCount: 0,
      missingCount: 0,
      clusters: [],
      errors: [],
    }),
  };
}

/** Każde wywołanie dostaje świeży magazyn — stare testy zachowują semantykę „jednego runu”. */
const runOnce: typeof runOnceRaw = (pool, config, deps = {}) =>
  runOnceRaw(pool, config, { ...defaultInfra(), ...deps });

const SOURCES: SourceForIngestion[] = [
  { id: "s1", name: "A", url: "https://a.example/feed", type: "rss", link_selector: null },
  { id: "s2", name: "B", url: "https://b.example/feed", type: "rss", link_selector: null },
];

const candidate = (id: string, url: string) => ({ sourceId: id, originalTitle: `T ${url}`, sourceUrl: url });

function published(): ArticleOutcome {
  return { status: "published", articleId: "a", slug: "s", via: "direct", imageVia: "ai" };
}
function draft(): ArticleOutcome {
  return { status: "draft", articleId: "d", slug: "s", via: "scrapingant" };
}

describe("runOnce", () => {
  it("deduplikuje URL w obrębie runu (między źródłami)", async () => {
    const ingest = vi.fn(async (source: SourceForIngestion) =>
      source.id === "s1"
        ? { sourceId: "s1", type: "rss" as const, candidates: [candidate("s1", "https://x/1"), candidate("s1", "https://x/2")], error: null }
        : { sourceId: "s2", type: "rss" as const, candidates: [candidate("s2", "https://x/1")], error: null }
    );
    const process = vi.fn(async () => published());

    const report = await runOnce(POOL, CONFIG, { loadSources: async () => SOURCES, ingest, process, log: () => {} });

    expect(process).toHaveBeenCalledTimes(2);
    expect(report.links).toBe(2);
    expect(report.dropped_silent).toBe(1);
  });

  it("zatrzymuje run po MAX_PUBLISHED_PER_RUN", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1"), candidate("s1", "https://x/2"), candidate("s1", "https://x/3")],
      error: null,
    }));
    const process = vi.fn(async () => published());

    const report = await runOnce(POOL, CONFIG, { loadSources: async () => [SOURCES[0]!], ingest, process, log: () => {} });

    expect(process).toHaveBeenCalledTimes(2);
    expect(report.published).toBe(2);
  });

  it("agreguje liczniki i fallback_used", async () => {
    const outcomes: ArticleOutcome[] = [
      published(),
      draft(),
      { status: "rejected", articleId: "r", via: "direct" },
      { status: "dropped", reason: "semantic_duplicate" },
      { status: "error", stage: "gate", error: "429" },
    ];
    let index = 0;
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: outcomes.map((_, i) => candidate("s1", `https://x/${i}`)),
      error: null,
    }));
    const process = vi.fn(async () => outcomes[index++]!);

    const report = await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process,
      log: () => {},
    });

    expect(report.published).toBe(1);
    expect(report.draft).toBe(1);
    expect(report.rejected).toBe(1);
    expect(report.dropped_silent).toBe(1);
    expect(report.errors).toEqual(["gate: 429"]);
    expect(report.fallback_used).toBe(1);
  });

  it("błąd źródła nie przerywa runu i jest liczony", async () => {
    const ingest = vi.fn(async (source: SourceForIngestion) => {
      if (source.id === "s1") throw new Error("RSS down");
      return { sourceId: "s2", type: "rss" as const, candidates: [candidate("s2", "https://x/9")], error: null };
    });
    const process = vi.fn(async () => published());
    const events: Array<Record<string, unknown>> = [];

    const report = await runOnce(POOL, CONFIG, {
      loadSources: async () => SOURCES,
      ingest,
      process,
      log: (event) => events.push(event),
    });

    expect(report.source_errors).toBe(1);
    expect(report.published).toBe(1);
    expect(events.some((event) => event.event === "source_error")).toBe(true);
    expect(events.some((event) => event.event === "run_summary")).toBe(true);
  });

  it("wyjątek w pipeline → error zamiast wywalenia runu", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1")],
      error: null,
    }));
    const process = vi.fn(async () => {
      throw new Error("boom");
    });

    const report = await runOnce(POOL, CONFIG, { loadSources: async () => [SOURCES[0]!], ingest, process, log: () => {} });

    expect(report.errors).toEqual(["pipeline: boom"]);
    expect(report.published).toBe(0);
  });

  it("źródło z error w wyniku ingestu też jest liczone", async () => {
    const ingest = vi.fn(async (source: SourceForIngestion) => ({
      sourceId: source.id,
      type: "rss" as const,
      candidates: [],
      error: source.id === "s1" ? "ECONNRESET" : null,
    }));

    const report = await runOnce(POOL, CONFIG, {
      loadSources: async () => SOURCES,
      ingest,
      process: vi.fn(async () => published()),
      log: () => {},
    });

    expect(report.source_errors).toBe(1);
    expect(report.links).toBe(0);
  });

  it("przekazuje MAX_LINKS_PER_SOURCE do ingestion", async () => {
    const ingest = vi.fn(async () => ({ sourceId: "s1", type: "rss" as const, candidates: [], error: null }));
    await runOnce(POOL, { ...CONFIG, MAX_LINKS_PER_SOURCE: 5 }, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process: vi.fn(async () => published()),
      log: () => {},
    });

    expect(ingest).toHaveBeenCalledWith(
      expect.objectContaining({ id: "s1" }),
      expect.objectContaining({ maxLinks: 5, scrapingAntConcurrency: 1 })
    );
  });

  it("loguje ciche porzucenia (JSONL) z powodem", async () => {
    const events: Array<Record<string, unknown>> = [];
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1")],
      error: null,
    }));

    await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process: vi.fn(async (): Promise<ArticleOutcome> => ({ status: "dropped", reason: "semantic_duplicate" })),
      log: (event) => events.push(event),
    });

    expect(events.some((event) => event.event === "dropped" && event.reason === "semantic_duplicate")).toBe(true);
  });

  it("liczy image_fallback_used", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1")],
      error: null,
    }));

    const report = await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process: vi.fn(
        async (): Promise<ArticleOutcome> => ({
          status: "published",
          articleId: "a",
          slug: "s",
          via: "direct",
          imageVia: "default",
        })
      ),
      log: () => {},
    });

    expect(report.image_fallback_used).toBe(1);
  });

  it("--url: pomija źródła i przetwarza pojedynczy link", async () => {
    const loadSources = vi.fn(async () => SOURCES);
    const process = vi.fn(
      async (
        _pool: Pool,
        _candidate: RawArticleCandidate,
        _options?: { notify?: unknown; verifyMaxAtoms?: number; skipDuplicateCheck?: boolean }
      ) => published()
    );

    const report = await runOnce(POOL, CONFIG, {
      loadSources,
      url: "https://example.com/jeden",
      process,
      log: () => {},
    });

    expect(loadSources).not.toHaveBeenCalled();
    expect(process).toHaveBeenCalledTimes(1);
    expect(process.mock.calls[0]?.[1]).toMatchObject({ sourceUrl: "https://example.com/jeden", sourceId: null });
    expect(process.mock.calls[0]?.[2]).not.toHaveProperty("skipDuplicateCheck");
    expect(report.links).toBe(1);
  });

  it("sourceId filtruje źródła przed ingestion", async () => {
    const ingest = vi.fn(async (source: SourceForIngestion) => ({
      sourceId: source.id,
      type: "rss" as const,
      candidates: [],
      error: null,
    }));

    await runOnce(POOL, CONFIG, {
      loadSources: async () => SOURCES,
      ingest,
      process: vi.fn(async () => published()),
      sourceId: "s2",
      log: () => {},
    });

    expect(ingest).toHaveBeenCalledTimes(1);
    expect(ingest.mock.calls[0]?.[0]).toMatchObject({ id: "s2" });
  });

  it("nieznany sourceId → error, bez ingestion", async () => {
    const ingest = vi.fn(async () => ({ sourceId: "x", type: "rss" as const, candidates: [], error: null }));

    const report = await runOnce(POOL, CONFIG, {
      loadSources: async () => SOURCES,
      ingest,
      process: vi.fn(async () => published()),
      sourceId: "nie-ma",
      log: () => {},
    });

    expect(ingest).not.toHaveBeenCalled();
    expect(report.errors.join(" ")).toContain("nie-ma");
  });

  it("maxProcessed zatrzymuje run niezależnie od publikacji", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1"), candidate("s1", "https://x/2"), candidate("s1", "https://x/3")],
      error: null,
    }));
    const process = vi.fn(
      async (): Promise<ArticleOutcome> => ({ status: "draft", articleId: "d", slug: "s", via: "direct" })
    );
    const events: Array<Record<string, unknown>> = [];

    const report = await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process,
      maxProcessed: 2,
      log: (event) => events.push(event),
    });

    expect(process).toHaveBeenCalledTimes(2);
    expect(report.processed).toBe(2);
    expect(events.some((event) => event.event === "run_processed_limit")).toBe(true);
  });

  it("dryRun przekazuje persist:false i liczy dry_run", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1")],
      error: null,
    }));
    const process = vi.fn(
      async (_pool: Pool, _candidate: RawArticleCandidate, _options?: { persist?: boolean }): Promise<ArticleOutcome> => ({
        status: "dry_run",
        wouldBe: "published",
        via: "direct",
      })
    );
    const events: Array<Record<string, unknown>> = [];

    const report = await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process,
      dryRun: true,
      log: (event) => events.push(event),
    });

    expect(process.mock.calls[0]?.[2]).toMatchObject({
      persist: false,
      verifyMaxAtoms: CONFIG.VERIFY_MAX_ATOMS,
      maxRepairAttempts: CONFIG.REPAIR_MAX_ATTEMPTS,
    });
    expect(report.dry_run).toBe(1);
  });

  it("dry-run --url przekazuje skipDuplicateCheck", async () => {
    const process = vi.fn(
      async (
        _pool: Pool,
        _candidate: RawArticleCandidate,
        _options?: { persist?: boolean; skipDuplicateCheck?: boolean }
      ): Promise<ArticleOutcome> => ({
        status: "dry_run",
        wouldBe: "draft",
        via: "direct",
      })
    );

    await runOnce(POOL, CONFIG, {
      url: "https://example.com/jeden",
      process,
      dryRun: true,
      log: () => {},
    });

    expect(process.mock.calls[0]?.[2]).toMatchObject({ persist: false, skipDuplicateCheck: true });
  });

  it("dry_run zlicza verify_* z review", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1")],
      error: null,
    }));
    const process = vi.fn(
      async (): Promise<ArticleOutcome> =>
        ({
          status: "dry_run",
          wouldBe: "draft",
          via: "direct",
          review: {
            verify: { searches: 2, serp: 1, fetches: 0, confirmed: 0, refuted: 1, uncertain: 1 },
          },
        }) as unknown as ArticleOutcome
    );

    const report = await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process,
      dryRun: true,
      log: () => {},
    });

    expect(report).toMatchObject({
      dry_run: 1,
      verify_refuted: 1,
      verify_uncertain: 1,
      verify_serp_used: 1,
    });
  });

  it("dry_run loguje etap i powody review (diagnostyka draftu)", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1")],
      error: null,
    }));
    const events: Array<Record<string, unknown>> = [];

    await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process: vi.fn(
        async (): Promise<ArticleOutcome> => ({
          status: "dry_run",
          wouldBe: "draft",
          via: "direct",
          review: {
            status: "draft",
            needsHumanCheck: true,
            stage: "R3",
            issues: ["uncertain: firma X ma 40% rynku"],
            cleanedHtml: "<p>x</p>",
            removedInferences: [],
            external: [],
            article: {
              title: "T",
              content_html: "<p>x</p>",
              tldr: ["a", "b", "c"],
              tags: ["t"],
              tech_summary: { podmiot: "p", technologia: "t", cel_wdrozenia: "c" },
              slug: "t",
              external_refs: [],
              needs_real_photo: false,
            },
          },
        })
      ),
      dryRun: true,
      log: (event) => events.push(event),
    });

    const dry = events.find((event) => event.event === "dry_run");
    expect(dry).toMatchObject({ wouldBe: "draft", stage: "R3", needsHumanCheck: true });
    expect(dry?.issues).toEqual(["uncertain: firma X ma 40% rynku"]);
  });

  it("agreguje statystyki verify w run_summary", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1")],
      error: null,
    }));
    const verify = { searches: 2, serp: 1, fetches: 1, confirmed: 1, refuted: 0, uncertain: 0 };

    const report = await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process: vi.fn(
        async (): Promise<ArticleOutcome> => ({
          status: "published",
          articleId: "a",
          slug: "s",
          via: "direct",
          imageVia: "ai",
          verify,
        })
      ),
      getFailure: async () => null,
      recordFailure: async () => {},
      clearFailure: async () => {},
      notify: async () => true,
      healthcheck: async () => true,
      log: () => {},
    });

    expect(report).toMatchObject({
      verify_confirmed: 1,
      verify_serp_used: 1,
      verify_fetches: 1,
    });
  });

  it("draft również agreguje statystyki verify (uncertain)", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1")],
      error: null,
    }));

    const report = await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process: vi.fn(
        async (): Promise<ArticleOutcome> => ({
          status: "draft",
          articleId: "a",
          slug: "s",
          via: "direct",
          verify: { searches: 1, serp: 0, fetches: 1, confirmed: 0, refuted: 0, uncertain: 1 },
        })
      ),
      getFailure: async () => null,
      recordFailure: async () => {},
      clearFailure: async () => {},
      notify: async () => true,
      healthcheck: async () => true,
      log: () => {},
    });

    expect(report).toMatchObject({
      draft: 1,
      verify_uncertain: 1,
      verify_fetches: 1,
      verify_confirmed: 0,
    });
  });

  it("liczy repair_* dla published i draft", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1"), candidate("s1", "https://x/2")],
      error: null,
    }));
    let call = 0;
    const process = vi.fn(async (): Promise<ArticleOutcome> => {
      call += 1;
      if (call === 1) {
        return {
          status: "published",
          articleId: "a1",
          slug: "s1",
          via: "direct",
          imageVia: "ai",
          repairAttempts: 1,
          repaired: true,
        };
      }
      return {
        status: "draft",
        articleId: "a2",
        slug: "s2",
        via: "direct",
        repairAttempts: 1,
        repaired: true,
      };
    });

    const report = await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process,
      getFailure: async () => null,
      recordFailure: async () => {},
      clearFailure: async () => {},
      notify: async () => true,
      healthcheck: async () => true,
      log: () => {},
    });

    expect(report).toMatchObject({
      repair_attempts: 2,
      repair_success: 1,
      repair_failed: 1,
    });
  });

  it("dry_run liczy repair_success z review", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1")],
      error: null,
    }));
    const process = vi.fn(
      async (): Promise<ArticleOutcome> =>
        ({
          status: "dry_run",
          wouldBe: "published",
          via: "direct",
          review: { repairAttempts: 1, repaired: true },
        }) as unknown as ArticleOutcome
    );

    const report = await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process,
      dryRun: true,
      log: () => {},
    });

    expect(report).toMatchObject({
      repair_attempts: 1,
      repair_success: 1,
      repair_failed: 0,
    });
  });

  it("dry_run wouldBe=draft z repaired=true liczy repair_failed", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1")],
      error: null,
    }));
    const process = vi.fn(
      async (): Promise<ArticleOutcome> =>
        ({
          status: "dry_run",
          wouldBe: "draft",
          via: "direct",
          review: { repairAttempts: 1, repaired: true },
        }) as unknown as ArticleOutcome
    );

    const report = await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process,
      dryRun: true,
      log: () => {},
    });

    expect(report).toMatchObject({
      repair_attempts: 1,
      repair_success: 0,
      repair_failed: 1,
    });
  });

  it("realny run przekazuje notify do pipeline, dry-run tylko persist:false", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1")],
      error: null,
    }));
    const notify = vi.fn(async (_text: string) => true);
    const process = vi.fn(
      async (
        _pool: Pool,
        _candidate: RawArticleCandidate,
        _options?: { persist?: boolean; notify?: unknown; history?: HistoryReader }
      ) => published()
    );
    const infra = {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process,
      getFailure: async () => null,
      recordFailure: async () => {},
      clearFailure: async () => {},
      notify,
      healthcheck: async () => true,
      log: () => {},
    };

    await runOnce(POOL, CONFIG, infra);
    expect(process.mock.calls[0]?.[2]).toMatchObject({
      notify,
      config: CONFIG,
      verifyMaxAtoms: CONFIG.VERIFY_MAX_ATOMS,
      maxRepairAttempts: CONFIG.REPAIR_MAX_ATTEMPTS,
    });
    expect(process.mock.calls[0]?.[2]?.history).toBeTypeOf("function");

    process.mockClear();
    await runOnce(POOL, CONFIG, { ...infra, dryRun: true });
    expect(process.mock.calls[0]?.[2]).toMatchObject({
      persist: false,
      config: CONFIG,
      verifyMaxAtoms: CONFIG.VERIFY_MAX_ATOMS,
      maxRepairAttempts: CONFIG.REPAIR_MAX_ATTEMPTS,
    });
  });

  it("backoff: link po 3 próbach jest pomijany bez pipeline", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/backoff")],
      error: null,
    }));
    const process = vi.fn(async () => published());
    const events: Array<Record<string, unknown>> = [];

    const report = await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process,
      getFailure: async () => ({
        source_url: "https://x/backoff",
        attempts: 3,
        last_stage: "gate",
        last_error: "429",
        first_seen_at: new Date(),
        last_seen_at: new Date(),
      }),
      recordFailure: async () => {},
      clearFailure: async () => {},
      notify: async () => true,
      healthcheck: async () => true,
      log: (event) => events.push(event),
    });

    expect(process).not.toHaveBeenCalled();
    expect(report.dropped_silent).toBe(1);
    expect(events.some((event) => event.event === "dropped" && event.reason === "failure_backoff")).toBe(true);
  });

  it("błąd pipeline zapisuje porażkę, sukces czyści", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1")],
      error: null,
    }));
    const recordFailure = vi.fn(async () => {});
    const clearFailure = vi.fn(async () => {});
    const infra = {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      getFailure: async () => null,
      recordFailure,
      clearFailure,
      notify: async () => true,
      healthcheck: async () => true,
      log: () => {},
    };

    await runOnce(POOL, CONFIG, {
      ...infra,
      process: vi.fn(async (): Promise<ArticleOutcome> => ({ status: "error", stage: "gate", error: "429" })),
    });
    expect(recordFailure).toHaveBeenCalledWith(POOL, {
      sourceUrl: "https://x/1",
      stage: "gate",
      error: "429",
    });

    await runOnce(POOL, CONFIG, { ...infra, process: vi.fn(async () => published()) });
    expect(clearFailure).toHaveBeenCalledWith(POOL, "https://x/1");
  });

  it("wysyła jedno podsumowanie i pinguje healthcheck start/success", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1")],
      error: null,
    }));
    const notifySpy = vi.fn(async (_text: string) => true);
    const hc: string[] = [];

    await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process: vi.fn(async () => published()),
      getFailure: async () => null,
      recordFailure: async () => {},
      clearFailure: async () => {},
      notify: notifySpy,
      healthcheck: async (state) => {
        hc.push(state);
        return true;
      },
      log: () => {},
    });

    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(notifySpy.mock.calls[0]?.[0]).toContain("published: 1");
    expect(hc).toEqual(["start", "success"]);
  });

  it("alert trafia do tej samej wiadomości przy 3+ błędach", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [1, 2, 3].map((i) => candidate("s1", `https://x/${i}`)),
      error: null,
    }));
    const notifySpy = vi.fn(async (_text: string) => true);

    await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process: vi.fn(async (): Promise<ArticleOutcome> => ({ status: "error", stage: "gate", error: "429" })),
      getFailure: async () => null,
      recordFailure: async () => {},
      clearFailure: async () => {},
      notify: notifySpy,
      healthcheck: async () => true,
      log: () => {},
    });

    expect(notifySpy.mock.calls[0]?.[0]).toContain("ALERT");
  });

  it("dry-run nie woła notify/healthcheck/failure store", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1")],
      error: null,
    }));
    const notifySpy = vi.fn(async (_text: string) => true);
    const hcSpy = vi.fn(async () => true);
    const getFailureSpy = vi.fn(async () => null);

    await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process: vi.fn(async (): Promise<ArticleOutcome> => ({ status: "dry_run", wouldBe: "published", via: "direct" })),
      dryRun: true,
      getFailure: getFailureSpy,
      notify: notifySpy,
      healthcheck: hcSpy,
      log: () => {},
    });

    expect(notifySpy).not.toHaveBeenCalled();
    expect(hcSpy).not.toHaveBeenCalled();
    expect(getFailureSpy).not.toHaveBeenCalled();
  });

  it("soft timeout zatrzymuje run przed pipeline", async () => {
    let tick = 0;
    const base = 1_700_000_000_000;
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1")],
      error: null,
    }));
    const process = vi.fn(async () => published());

    const report = await runOnce(POOL, { ...CONFIG, RUN_TIMEOUT_MS: 60_000 }, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process,
      getFailure: async () => null,
      recordFailure: async () => {},
      clearFailure: async () => {},
      notify: async () => true,
      healthcheck: async () => true,
      now: () => new Date(base + tick++ * 120_000),
      log: () => {},
    });

    expect(process).not.toHaveBeenCalled();
    expect(report.errors.join(" ")).toContain("timeout");
  });

  it("błąd failure-store nie wywala runu (event + licznik błędu)", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1")],
      error: null,
    }));
    const events: Array<Record<string, unknown>> = [];

    const report = await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process: vi.fn(async (): Promise<ArticleOutcome> => ({ status: "error", stage: "gate", error: "429" })),
      getFailure: async () => null,
      recordFailure: async () => {
        throw new Error("permission denied for table article_failures");
      },
      clearFailure: async () => {},
      notify: async () => true,
      healthcheck: async () => true,
      log: (event) => events.push(event),
    });

    expect(report.errors).toEqual(["gate: 429"]);
    expect(events.some((event) => event.event === "failure_store_error" && event.op === "record")).toBe(true);
  });

  it("MAX_PROCESSED_PER_RUN pochodzi z configu (bez deps.maxProcessed)", async () => {
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1"), candidate("s1", "https://x/2")],
      error: null,
    }));
    const process = vi.fn(
      async (): Promise<ArticleOutcome> => ({ status: "draft", articleId: "d", slug: "s", via: "direct" })
    );
    const events: Array<Record<string, unknown>> = [];

    const report = await runOnce(POOL, { ...CONFIG, MAX_PROCESSED_PER_RUN: 1 }, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process,
      getFailure: async () => null,
      recordFailure: async () => {},
      clearFailure: async () => {},
      notify: async () => true,
      healthcheck: async () => true,
      log: (event) => events.push(event),
    });

    expect(process).toHaveBeenCalledTimes(1);
    expect(report.processed).toBe(1);
    expect(events.some((event) => event.event === "run_processed_limit")).toBe(true);
  });
});

type HistoryReader = (db: never, limit?: number) => Promise<Array<{ title: string; tech_summary: unknown }>>;

function historyIngest(urls: string[]) {
  return vi.fn(async () => ({
    sourceId: "s1",
    type: "rss" as const,
    candidates: urls.map((url) => candidate("s1", url)),
    error: null,
  }));
}

describe("runOnce — lazy cache historii 30d", () => {
  it("nie odpytuje historii, gdy każdy link odpada na duplikacie URL", async () => {
    const fetchHistory = vi.fn(async () => [{ title: "Historia", tech_summary: null }]);
    const process = vi.fn(async (): Promise<ArticleOutcome> => ({ status: "dropped", reason: "url_duplicate" }));

    const report = await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest: historyIngest(["https://x/1", "https://x/2"]),
      process,
      fetchHistory,
      log: () => {},
    });

    expect(report.dropped_silent).toBe(2);
    expect(fetchHistory).not.toHaveBeenCalled();
  });

  it("jedno zapytanie na run dla wielu artykułów bez publikacji", async () => {
    const fetchHistory = vi.fn<(db: unknown, limit?: number) => Promise<Array<{ title: string; tech_summary: unknown }>>>(
      async () => [{ title: "Historia", tech_summary: null }]
    );
    const process = vi.fn(async (_pool: Pool, _candidate: RawArticleCandidate, options?: { history?: HistoryReader }) => {
      await options!.history!(POOL as never);
      await options!.history!(POOL as never);
      return { status: "draft", articleId: "d", slug: "s", via: "direct" } as ArticleOutcome;
    });

    const report = await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest: historyIngest(["https://x/1", "https://x/2", "https://x/3"]),
      process,
      fetchHistory,
      getFailure: async () => null,
      recordFailure: async () => {},
      clearFailure: async () => {},
      notify: async () => true,
      healthcheck: async () => true,
      log: () => {},
    });

    expect(report.processed).toBe(3);
    expect(fetchHistory).toHaveBeenCalledTimes(1);
    expect(fetchHistory.mock.calls[0]?.[0]).toBe(POOL);
  });

  it("invaliduje cache po publikacji (kolejny artykuł widzi świeży tekst)", async () => {
    const fetchHistory = vi.fn(async () => [{ title: "Historia", tech_summary: null }]);
    const outcomes: ArticleOutcome[] = [
      { status: "published", articleId: "a", slug: "s", via: "direct", imageVia: "ai" },
      { status: "draft", articleId: "d", slug: "s", via: "direct" },
    ];
    let index = 0;
    const process = vi.fn(async (_pool: Pool, _candidate: RawArticleCandidate, options?: { history?: HistoryReader }) => {
      await options!.history!(POOL as never);
      return outcomes[index++]!;
    });

    await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest: historyIngest(["https://x/1", "https://x/2"]),
      process,
      fetchHistory,
      getFailure: async () => null,
      recordFailure: async () => {},
      clearFailure: async () => {},
      notify: async () => true,
      healthcheck: async () => true,
      log: () => {},
    });

    expect(fetchHistory).toHaveBeenCalledTimes(2);
  });

  it("nie cache'uje odrzuconego Promise (kolejny artykuł ponawia odczyt)", async () => {
    const fetchHistory = vi
      .fn<() => Promise<Array<{ title: string; tech_summary: unknown }>>>()
      .mockRejectedValueOnce(new Error("permission denied for table articles"))
      .mockResolvedValueOnce([{ title: "Historia", tech_summary: null }]);
    const errors: string[] = [];
    const process = vi.fn(async (_pool: Pool, _candidate: RawArticleCandidate, options?: { history?: HistoryReader }) => {
      try {
        await options!.history!(POOL as never);
        return { status: "draft", articleId: "d", slug: "s", via: "direct" } as ArticleOutcome;
      } catch (error) {
        return { status: "error", stage: "gate", error: (error as Error).message } as ArticleOutcome;
      }
    });

    const report = await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest: historyIngest(["https://x/1", "https://x/2"]),
      process,
      fetchHistory,
      getFailure: async () => null,
      recordFailure: async () => {},
      clearFailure: async () => {},
      notify: async () => true,
      healthcheck: async () => true,
      log: () => {},
    });

    errors.push(...report.errors);
    expect(fetchHistory).toHaveBeenCalledTimes(2);
    expect(errors.join(" ")).toContain("permission denied");
    expect(report.draft).toBe(1);
  });
});

function failureRow(attempts: number) {
  return {
    source_url: "https://x/1",
    attempts,
    last_stage: "gate",
    last_error: "429",
    first_seen_at: new Date(),
    last_seen_at: new Date(),
  };
}

function ingestUrls(urls: string[]) {
  return vi.fn(async (_source: SourceForIngestion, _deps?: IngestionDeps) => ({
    sourceId: "s1",
    type: "rss" as const,
    candidates: urls.map((url) => candidate("s1", url)),
    error: null,
  }));
}

describe("runOnce — Etap 1 (F4-T3): brak głodzenia kolejki", () => {
  it("Etap 1 działa mimo wyczerpanego dziennego capu, Etap 2 ma zero wywołań", async () => {
    const store = fakeStore({ publishedLast24h: 3 });
    const ingest = ingestUrls(["https://x/1", "https://x/2"]);
    const process = vi.fn(async () => published());
    const events: Array<Record<string, unknown>> = [];

    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(store),
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process,
      log: (event) => events.push(event),
    });

    expect(ingest).toHaveBeenCalledTimes(1);
    expect(report.candidates_upserted).toBe(2);
    expect(report.candidates_triaged).toBe(2);
    expect(process).not.toHaveBeenCalled();
    expect(report.daily_cap_reached).toBe(true);
    expect(report.published_last_24h).toBe(3);
    expect(events.some((event) => event.event === "daily_cap_reached")).toBe(true);
  });

  it("efektywny budżet = min(MAX_PUBLISHED_PER_RUN, MAX_PUBLISHED_PER_DAY - last24h)", async () => {
    const store = fakeStore({ publishedLast24h: 2 });
    const process = vi.fn(async () => published());

    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(store),
      loadSources: async () => [SOURCES[0]!],
      ingest: ingestUrls(["https://x/1", "https://x/2", "https://x/3"]),
      process,
      log: () => {},
    });

    // per_day 3 - 2 = 1 < per_run 2
    expect(process).toHaveBeenCalledTimes(1);
    expect(report.published).toBe(1);
    expect(report.daily_cap_reached).toBe(false);
  });

  it("błąd countPublishedLast24h → fail-safe: brak publikacji i błąd w raporcie", async () => {
    const process = vi.fn(async () => published());

    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(),
      countPublishedLast24h: async () => {
        throw new Error("permission denied for table articles");
      },
      loadSources: async () => [SOURCES[0]!],
      ingest: ingestUrls(["https://x/1"]),
      process,
      log: () => {},
    });

    expect(process).not.toHaveBeenCalled();
    expect(report.errors.join(" ")).toContain("permission denied");
    expect(report.candidates_upserted).toBe(1);
  });

  it("url_duplicate nie pali slotu processed — kolejny kandydat jest przetwarzany", async () => {
    let call = 0;
    const process = vi.fn(async (): Promise<ArticleOutcome> => {
      call += 1;
      return call === 1 ? { status: "dropped", reason: "url_duplicate" } : published();
    });

    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(),
      loadSources: async () => [SOURCES[0]!],
      ingest: ingestUrls(["https://x/1", "https://x/2"]),
      process,
      log: () => {},
    });

    expect(report.processed).toBe(1);
    expect(report.published).toBe(1);
    expect(report.dropped_silent).toBe(1);
  });

  it("znany URL z articles nie trafia do kolejki (dropped url_duplicate przed Etapem 2)", async () => {
    const store = fakeStore();
    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(store),
      batchCheckKnownUrls: async () => new Set(["https://x/1"]),
      loadSources: async () => [SOURCES[0]!],
      ingest: ingestUrls(["https://x/1", "https://x/2"]),
      process: vi.fn(async () => published()),
      log: () => {},
    });

    expect(report.links).toBe(1);
    expect(report.dropped_silent).toBe(1);
    expect(report.candidates_upserted).toBe(1);
  });

  it("błąd batchCheckKnownUrls nie wyłącza Etapu 1 (fail-open)", async () => {
    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(),
      batchCheckKnownUrls: async () => {
        throw new Error("permission denied for table articles");
      },
      loadSources: async () => [SOURCES[0]!],
      ingest: ingestUrls(["https://x/1"]),
      process: vi.fn(async () => published()),
      log: () => {},
    });

    expect(report.candidates_upserted).toBe(1);
    expect(report.published).toBe(1);
    expect(report.errors).toEqual([]);
  });

  it("błędy triage lądują w raporcie, a kandydaci zostają w kolejce", async () => {
    const store = fakeStore();
    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(store),
      triage: async () => ({
        scores: [],
        scoredCount: 0,
        skippedCount: 0,
        missingCount: 2,
        clusters: [],
        errors: ["Walidacja odpowiedzi triage: items: Required"],
      }),
      loadSources: async () => [SOURCES[0]!],
      ingest: ingestUrls(["https://x/1", "https://x/2"]),
      process: vi.fn(async () => published()),
      log: () => {},
    });

    expect(report.errors.some((error) => error.startsWith("triage: "))).toBe(true);
    expect(report.candidates_upserted).toBe(2);
    expect(report.candidates_triaged).toBe(0);
  });

  it("triagedCount i skippedCount trafiają do raportu", async () => {
    const store = fakeStore();
    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(store),
      triage: async (items) => ({
        scores: items.map((item, index) => ({
          id: item.id,
          score: index === 0 ? 8 : 2,
          status: index === 0 ? ("scored" as const) : ("skipped" as const),
        })),
        scoredCount: 1,
        skippedCount: items.length - 1,
        missingCount: 0,
        clusters: [],
        errors: [],
      }),
      loadSources: async () => [SOURCES[0]!],
      ingest: ingestUrls(["https://x/1", "https://x/2"]),
      process: vi.fn(async () => published()),
      log: () => {},
    });

    expect(report.candidates_triaged).toBe(2);
    expect(report.candidates_skipped_triage).toBe(1);
    expect(store.rows.filter((row) => row.status === "skipped")).toHaveLength(1);
  });
});

describe("runOnce — maszyna stanów kandydatów (F4-T3)", () => {
  const cases: Array<{ name: string; outcome: () => ArticleOutcome; status: CandidateStatus }> = [
    { name: "published → done", outcome: published, status: "done" },
    { name: "draft → done (Wariant A)", outcome: draft, status: "done" },
    {
      name: "rejected → rejected (nie blokuje klastra)",
      outcome: () => ({ status: "rejected", articleId: "r", via: "direct" }),
      status: "rejected",
    },
    {
      name: "dropped semantic_duplicate → done",
      outcome: () => ({ status: "dropped", reason: "semantic_duplicate" }),
      status: "done",
    },
    {
      name: "dropped url_duplicate → skipped",
      outcome: () => ({ status: "dropped", reason: "url_duplicate" }),
      status: "skipped",
    },
  ];

  for (const testCase of cases) {
    it(testCase.name, async () => {
      const store = fakeStore();
      await runOnce(POOL, CONFIG, {
        ...defaultInfra(store),
        loadSources: async () => [SOURCES[0]!],
        ingest: ingestUrls(["https://x/1"]),
        process: vi.fn(async () => testCase.outcome()),
        log: () => {},
      });

      expect(store.rows[0]?.status).toBe(testCase.status);
    });
  }

  it("error 1. próba → scored (temat nie ginie)", async () => {
    const store = fakeStore();
    let attempts = 0;

    await runOnce(POOL, CONFIG, {
      ...defaultInfra(store),
      loadSources: async () => [SOURCES[0]!],
      ingest: ingestUrls(["https://x/1"]),
      process: vi.fn(async (): Promise<ArticleOutcome> => ({ status: "error", stage: "gate", error: "429" })),
      getFailure: async () => (attempts > 0 ? failureRow(attempts) : null),
      recordFailure: async () => {
        attempts += 1;
      },
      log: () => {},
    });

    expect(attempts).toBe(1);
    expect(store.rows[0]?.status).toBe("scored");
  });

  it("error 3. próba → skipped (backoff bez blokowania kolejki na 7 dni)", async () => {
    const store = fakeStore();
    let attempts = 2;

    await runOnce(POOL, CONFIG, {
      ...defaultInfra(store),
      loadSources: async () => [SOURCES[0]!],
      ingest: ingestUrls(["https://x/1"]),
      process: vi.fn(async (): Promise<ArticleOutcome> => ({ status: "error", stage: "gate", error: "429" })),
      getFailure: async () => (attempts >= 3 ? failureRow(attempts) : null),
      recordFailure: async () => {
        attempts += 1;
      },
      log: () => {},
    });

    expect(attempts).toBe(3);
    expect(store.rows[0]?.status).toBe("skipped");
  });

  it("backoff przed pipeline oznacza kandydata jako skipped", async () => {
    const store = fakeStore();
    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(store),
      loadSources: async () => [SOURCES[0]!],
      ingest: ingestUrls(["https://x/backoff"]),
      process: vi.fn(async () => published()),
      getFailure: async () => failureRow(3),
      log: () => {},
    });

    expect(report.dropped_silent).toBe(1);
    expect(store.rows[0]?.status).toBe("skipped");
  });

  it("błąd updateCandidateStatus nie przerywa runu", async () => {
    const store = fakeStore();
    const events: Array<Record<string, unknown>> = [];
    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(store),
      updateCandidateStatus: async () => {
        throw new Error("permission denied for table candidates");
      },
      loadSources: async () => [SOURCES[0]!],
      ingest: ingestUrls(["https://x/1"]),
      process: vi.fn(async () => published()),
      log: (event) => events.push(event),
    });

    expect(report.published).toBe(1);
    expect(events.some((event) => event.event === "candidate_status_error")).toBe(true);
  });
});

describe("isSourceDue — interwał źródeł (F4-T3)", () => {
  const nowDate = new Date("2026-05-01T12:00:00.000Z");
  const minutesAgo = (minutes: number) => new Date(nowDate.getTime() - minutes * 60_000);

  it("brak last_checked_at lub brak/zerowy interwał → zawsze due", () => {
    expect(isSourceDue({ last_checked_at: null, fetch_interval_minutes: 60 }, nowDate)).toBe(true);
    expect(isSourceDue({ last_checked_at: minutesAgo(1), fetch_interval_minutes: 0 }, nowDate)).toBe(true);
    expect(isSourceDue({ last_checked_at: minutesAgo(1) }, nowDate)).toBe(true);
    expect(isSourceDue({ last_checked_at: "nie-data", fetch_interval_minutes: 60 }, nowDate)).toBe(true);
  });

  it("grace 5 min: 54 min temu → nie sprawdzaj, 56 min temu → sprawdź", () => {
    expect(isSourceDue({ last_checked_at: minutesAgo(54), fetch_interval_minutes: 60 }, nowDate)).toBe(false);
    expect(isSourceDue({ last_checked_at: minutesAgo(56), fetch_interval_minutes: 60 }, nowDate)).toBe(true);
    expect(isSourceDue({ last_checked_at: minutesAgo(55), fetch_interval_minutes: 60 }, nowDate)).toBe(true);
  });

  it("akceptuje datę jako string ISO", () => {
    expect(isSourceDue({ last_checked_at: minutesAgo(30).toISOString(), fetch_interval_minutes: 60 }, nowDate)).toBe(false);
  });
});

describe("runOnce — filtr interwału i zdrowie źródeł (F4-T3)", () => {
  const notDue = { ...SOURCES[0]!, last_checked_at: new Date(), fetch_interval_minutes: 120 };
  const due = { ...SOURCES[1]!, last_checked_at: new Date(Date.now() - 5 * 60 * 60_000), fetch_interval_minutes: 60 };

  it("pomija źródła poza interwałem i liczy je w raporcie", async () => {
    const ingest = vi.fn(async (_source: SourceForIngestion) => ({
      sourceId: "s2",
      type: "rss" as const,
      candidates: [],
      error: null,
    }));

    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(),
      loadSources: async () => [notDue, due],
      ingest,
      process: vi.fn(async () => published()),
      log: () => {},
    });

    expect(ingest).toHaveBeenCalledTimes(1);
    expect(ingest.mock.calls[0]?.[0]).toMatchObject({ id: "s2" });
    expect(report.sources).toBe(1);
    expect(report.sources_skipped_interval).toBe(1);
  });

  it("--source-id pomija filtr interwału i sprawdza wskazane źródło", async () => {
    const ingest = vi.fn(async () => ({ sourceId: "s1", type: "rss" as const, candidates: [], error: null }));

    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(),
      loadSources: async () => [notDue, due],
      ingest,
      process: vi.fn(async () => published()),
      sourceId: "s1",
      log: () => {},
    });

    expect(ingest).toHaveBeenCalledTimes(1);
    expect(report.sources_skipped_interval).toBe(0);
  });

  it("--source-id filtruje triage i kolejkę Etapu 2 po source_id", async () => {
    const store = fakeStore();
    // s2 ma już ocenionego kandydata z WYŻSZYM score — musiałby wygrać Etap 2, gdyby filtr nie działał.
    const s2Scored = store.seed({ sourceId: "s2", sourceUrl: "https://x/seed-s2-scored", status: "scored", score: 10 });
    const s2New = store.seed({ sourceId: "s2", sourceUrl: "https://x/seed-s2-new", status: "new" });
    const saveCandidateScores = vi.fn(store.deps.saveCandidateScores);
    const process = vi.fn(async (_pool: Pool, _candidate: RawArticleCandidate) => published());

    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(store),
      saveCandidateScores,
      loadSources: async () => [SOURCES[0]!, SOURCES[1]!],
      ingest: vi.fn(async (source: SourceForIngestion) => ({
        sourceId: source.id,
        type: "rss" as const,
        candidates: [candidate(source.id, `https://x/${source.id}`)],
        error: null,
      })),
      process,
      sourceId: "s1",
      log: () => {},
    });

    const s1Row = store.rows.find((row) => row.source_url === "https://x/s1")!;
    const triagedIds = saveCandidateScores.mock.calls.flatMap(([, scores]) => scores.map((score) => score.id));
    expect(triagedIds).toContain(s1Row.id);
    expect(triagedIds).not.toContain(s2New.id);

    expect(process).toHaveBeenCalledTimes(1);
    expect(process.mock.calls[0]?.[1]).toMatchObject({ sourceId: "s1" });
    expect(report.published).toBe(1);
    expect(s2Scored.status).toBe("scored");
  });

  it("sukces → markSourceChecked, błąd → recordSourceError bez autoPauseAfter (SOURCE_AUTO_PAUSE_AFTER=0)", async () => {
    const markSourceChecked = vi.fn(async () => {});
    const recordSourceError = vi.fn(async () => ({ consecutive_errors: 5, is_active: false }));

    const report = await runOnce(POOL, { ...CONFIG, SOURCE_AUTO_PAUSE_AFTER: 0 }, {
      ...defaultInfra(),
      loadSources: async () => SOURCES,
      ingest: vi.fn(async (source: SourceForIngestion) =>
        source.id === "s1"
          ? { sourceId: "s1", type: "rss" as const, candidates: [], error: "ECONNRESET" }
          : { sourceId: "s2", type: "rss" as const, candidates: [], error: null }
      ),
      process: vi.fn(async () => published()),
      markSourceChecked,
      recordSourceError,
      log: () => {},
    });

    expect(recordSourceError).toHaveBeenCalledWith(POOL, "s1", "ECONNRESET", {});
    expect(markSourceChecked).toHaveBeenCalledWith(POOL, "s2");
    expect(report.sources_paused).toBe(1);
  });

  it("SOURCE_AUTO_PAUSE_AFTER > 0 przekazuje próg do recordSourceError", async () => {
    const recordSourceError = vi.fn(async () => ({ consecutive_errors: 1, is_active: true }));

    await runOnce(POOL, CONFIG, {
      ...defaultInfra(),
      loadSources: async () => [SOURCES[0]!],
      ingest: vi.fn(async () => ({ sourceId: "s1", type: "rss" as const, candidates: [], error: "HTTP 500" })),
      process: vi.fn(async () => published()),
      recordSourceError,
      log: () => {},
    });

    expect(recordSourceError).toHaveBeenCalledWith(POOL, "s1", "HTTP 500", { autoPauseAfter: 5 });
  });

  it("fallback źródła (via=scrapingant) podbija fallback_used", async () => {
    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(),
      loadSources: async () => [SOURCES[0]!],
      ingest: vi.fn(async () => ({
        sourceId: "s1",
        type: "scraper" as const,
        candidates: [candidate("s1", "https://x/1")],
        error: null,
        via: "scrapingant",
      })),
      process: vi.fn(async () => published()),
      log: () => {},
    });

    expect(report.fallback_used).toBe(1);
  });
});

describe("runOnce — wspólny łańcuch htmlProviders (F4-T3)", () => {
  const ENV_KEY = "SCRAPINGANT_API_KEY";

  it("brak klucza w config → do Etapu 2 trafia jawne htmlProviders: []", async () => {
    const previous = process.env[ENV_KEY];
    process.env[ENV_KEY] = "env-key-nie-do-uzycia";
    try {
      const process = vi.fn(async (_pool: Pool, _candidate: RawArticleCandidate, _options?: PipelineOverrides) =>
        published()
      );
      const ingest = ingestUrls(["https://x/1"]);

      await runOnce(POOL, CONFIG, {
        ...defaultInfra(),
        loadSources: async () => [SOURCES[0]!],
        ingest,
        process,
        log: () => {},
      });

      expect(process.mock.calls[0]?.[2]).toHaveProperty("htmlProviders");
      expect(process.mock.calls[0]?.[2]?.htmlProviders).toEqual([]);
      // Etap 1 nie może zbudować providera z process.env — klucz pochodzi wyłącznie z AppConfig.
      const ingestDeps = ingest.mock.calls[0]?.[1];
      expect(ingestDeps?.providers).toEqual([]);
      expect(ingestDeps?.scrapingAntKey).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env[ENV_KEY];
      else process.env[ENV_KEY] = previous;
    }
  });

  it("jawne deps.htmlProviders: [] jest przekazywane bez zmian (także gdy config ma klucz)", async () => {
    const process = vi.fn(async (_pool: Pool, _candidate: RawArticleCandidate, _options?: PipelineOverrides) =>
      published()
    );

    await runOnce(POOL, { ...CONFIG, SCRAPINGANT_API_KEY: "config-key" }, {
      ...defaultInfra(),
      htmlProviders: [],
      loadSources: async () => [SOURCES[0]!],
      ingest: ingestUrls(["https://x/1"]),
      process,
      log: () => {},
    });

    expect(process.mock.calls[0]?.[2]?.htmlProviders).toEqual([]);
  });

  it("klucz w config buduje jeden provider ScrapingAnt dla obu etapów", async () => {
    const process = vi.fn(async (_pool: Pool, _candidate: RawArticleCandidate, _options?: PipelineOverrides) =>
      published()
    );
    const ingest = ingestUrls(["https://x/1"]);

    await runOnce(POOL, { ...CONFIG, SCRAPINGANT_API_KEY: "config-key", SCRAPINGANT_CONCURRENCY: 2 }, {
      ...defaultInfra(),
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process,
      log: () => {},
    });

    const pipelineProviders = process.mock.calls[0]?.[2]?.htmlProviders ?? [];
    const ingestProviders = ingest.mock.calls[0]?.[1]?.providers ?? [];
    for (const list of [pipelineProviders, ingestProviders]) {
      expect(list).toHaveLength(1);
      expect(list[0]?.name).toBe("scrapingant");
    }
  });
});

describe("runOnce — soft deadline przy dziennym capie (F4-T3)", () => {
  it("timeout zapisany w raporcie także gdy publishBudget === 0", async () => {
    let tick = 0;
    const base = 1_700_000_000_000;
    const events: Array<Record<string, unknown>> = [];
    const process = vi.fn(async () => published());

    const report = await runOnce(POOL, { ...CONFIG, RUN_TIMEOUT_MS: 60_000 }, {
      ...defaultInfra(fakeStore({ publishedLast24h: 3 })),
      loadSources: async () => [SOURCES[0]!],
      ingest: ingestUrls(["https://x/1"]),
      process,
      now: () => new Date(base + tick++ * 120_000),
      log: (event) => events.push(event),
    });

    expect(process).not.toHaveBeenCalled();
    expect(report.daily_cap_reached).toBe(true);
    expect(report.errors.some((error) => error.startsWith("timeout: soft deadline"))).toBe(true);
    expect(events.some((event) => event.event === "run_timeout_soft")).toBe(true);
  });
});

describe("runOnce — dry-run i --url (F4-T3)", () => {
  it("--dry-run: zero zapisów do DB, cap dzienny nie blokuje diagnostyki", async () => {
    const store = fakeStore({ publishedLast24h: 99 });
    const upsert = vi.fn(store.deps.upsertCandidates);
    const saveScores = vi.fn(store.deps.saveCandidateScores);
    const updateStatus = vi.fn(store.deps.updateCandidateStatus);
    const markSourceChecked = vi.fn(async () => {});
    const recordSourceError = vi.fn(async () => ({ consecutive_errors: 1, is_active: true }));
    const process = vi.fn(
      async (): Promise<ArticleOutcome> => ({ status: "dry_run", wouldBe: "published", via: "direct" })
    );

    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(store),
      upsertCandidates: upsert,
      saveCandidateScores: saveScores,
      updateCandidateStatus: updateStatus,
      markSourceChecked,
      recordSourceError,
      loadSources: async () => [SOURCES[0]!],
      ingest: ingestUrls(["https://x/1", "https://x/2"]),
      process,
      dryRun: true,
      log: () => {},
    });

    expect(upsert).not.toHaveBeenCalled();
    expect(saveScores).not.toHaveBeenCalled();
    expect(updateStatus).not.toHaveBeenCalled();
    expect(markSourceChecked).not.toHaveBeenCalled();
    expect(recordSourceError).not.toHaveBeenCalled();
    expect(report.daily_cap_reached).toBe(false);
    expect(report.dry_run).toBe(2);
    expect(process).toHaveBeenCalledTimes(2);
    expect(store.rows).toHaveLength(0);
  });

  it("--dry-run: max 1 kandydat na klaster w kolejce diagnostycznej", async () => {
    const process = vi.fn(
      async (): Promise<ArticleOutcome> => ({ status: "dry_run", wouldBe: "published", via: "direct" })
    );

    await runOnce(POOL, CONFIG, {
      ...defaultInfra(),
      triage: async (items) => ({
        scores: items.map((item, index) => ({
          id: item.id,
          score: 8 - index,
          clusterKey: "ten-sam-klaster",
          status: "scored" as const,
        })),
        scoredCount: items.length,
        skippedCount: 0,
        missingCount: 0,
        clusters: ["ten-sam-klaster"],
        errors: [],
      }),
      loadSources: async () => [SOURCES[0]!],
      ingest: ingestUrls(["https://x/1", "https://x/2"]),
      process,
      dryRun: true,
      log: () => {},
    });

    expect(process).toHaveBeenCalledTimes(1);
  });

  it("--url pomija Etap 1 i dzienny cap", async () => {
    const loadSources = vi.fn(async () => SOURCES);
    const countPublishedLast24h = vi.fn(async () => 99);
    const process = vi.fn(async () => published());

    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(),
      loadSources,
      countPublishedLast24h,
      url: "https://example.com/jeden",
      process,
      log: () => {},
    });

    expect(loadSources).not.toHaveBeenCalled();
    expect(countPublishedLast24h).not.toHaveBeenCalled();
    expect(process).toHaveBeenCalledTimes(1);
    expect(report.published).toBe(1);
    expect(report.links).toBe(1);
  });
});

describe("runOnce — spójność klastrów (F4-T4)", () => {
  const triageScores = (items: TriageCandidateInput[]): { scores: CandidateScoreInput[]; clusters: string[] } => ({
    scores: items.map<CandidateScoreInput>((item) => ({
      id: item.id,
      score: 8,
      scoreReason: "fake",
      category: null,
      clusterKey: null,
      status: "scored",
    })),
    clusters: [],
  });

  it("fetchRecentClusters trafia do triage jako existingClusters", async () => {
    const seen: Array<string[] | undefined> = [];
    const triage: Dep<"triage"> = async (items, deps) => {
      seen.push(deps?.existingClusters);
      const { scores, clusters } = triageScores(items);
      return { scores, scoredCount: items.length, skippedCount: 0, missingCount: 0, clusters, errors: [] };
    };

    await runOnce(POOL, CONFIG, {
      ...defaultInfra(),
      fetchRecentClusters: async (_db, hours, limit) => {
        expect(hours).toBe(48);
        expect(limit).toBe(50);
        return ["agri-pv", "drony-rtk"];
      },
      triage,
      loadSources: async () => [SOURCES[0]!],
      ingest: ingestUrls(["https://x/1"]),
      process: vi.fn(async () => published()),
      log: () => {},
    });

    expect(seen[0]).toEqual(["agri-pv", "drony-rtk"]);
  });

  it("błąd fetchRecentClusters → fail-open ([] + event recent_clusters_error)", async () => {
    const events: Array<Record<string, unknown>> = [];
    const seen: Array<string[] | undefined> = [];
    const triage: Dep<"triage"> = async (items, deps) => {
      seen.push(deps?.existingClusters);
      const { scores, clusters } = triageScores(items);
      return { scores, scoredCount: items.length, skippedCount: 0, missingCount: 0, clusters, errors: [] };
    };

    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(),
      fetchRecentClusters: async () => {
        throw new Error("permission denied for table candidates");
      },
      triage,
      loadSources: async () => [SOURCES[0]!],
      ingest: ingestUrls(["https://x/1"]),
      process: vi.fn(async () => published()),
      log: (event) => events.push(event),
    });

    expect(report.published).toBe(1);
    expect(seen[0]).toEqual([]);
    expect(events.some((event) => event.event === "recent_clusters_error")).toBe(true);
  });
});

describe("runOnce — synteza 1–3 źródeł (F4-T4)", () => {
  function clusterStore() {
    const store = fakeStore();
    const leader = store.seed({ sourceId: "s1", sourceUrl: "https://x/lead", status: "scored", score: 9, clusterKey: "agri-pv" });
    const e1 = store.seed({ sourceId: "s2", sourceUrl: "https://x/e1", status: "scored", score: 7, clusterKey: "agri-pv" });
    const e2 = store.seed({ sourceId: "s3", sourceUrl: "https://x/e2", status: "scored", score: 6, clusterKey: "agri-pv" });
    const e3 = store.seed({ sourceId: "s4", sourceUrl: "https://x/e3", status: "scored", score: 5, clusterKey: "agri-pv" });
    return { store, leader, extras: [e1, e2, e3] };
  }

  function additionalFrom(process: ReturnType<typeof vi.fn>): RawArticleCandidate[] {
    return (process.mock.calls[0]?.[2]?.additionalCandidates ?? []) as RawArticleCandidate[];
  }

  it("lider + max 2 różne źródła klastra, bez duplikacji lidera", async () => {
    const { store, leader, extras } = clusterStore();
    const process = vi.fn(
      async (_pool: Pool, _candidate: RawArticleCandidate, _options?: PipelineOverrides) => published()
    );

    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(store),
      loadSources: async () => [],
      process,
      log: () => {},
    });

    expect(process).toHaveBeenCalledTimes(1);
    expect(additionalFrom(process).map((entry) => entry.sourceUrl)).toEqual(["https://x/e1", "https://x/e2"]);
    expect(additionalFrom(process).some((entry) => entry.sourceUrl === leader.source_url)).toBe(false);
    // Wariant A: temat zamknięty → lider i źródła dodatkowe w stanie 'done', reszta klastra nietknięta
    expect(leader.status).toBe("done");
    expect(extras[0]!.status).toBe("done");
    expect(extras[1]!.status).toBe("done");
    expect(extras[2]!.status).toBe("scored");
    expect(report.published).toBe(1);
  });

  it("klaster z jednym źródłem: 'processing' ustawiane dokładnie raz (bez podwójnego UPDATE)", async () => {
    const store = fakeStore();
    store.seed({ sourceId: "s1", sourceUrl: "https://x/lead", status: "scored", score: 9, clusterKey: "agri-pv" });
    const updateStatus = vi.fn(store.deps.updateCandidateStatus);
    const process = vi.fn(
      async (_pool: Pool, _candidate: RawArticleCandidate, _options?: PipelineOverrides) => published()
    );

    await runOnce(POOL, CONFIG, {
      ...defaultInfra(store),
      updateCandidateStatus: updateStatus,
      loadSources: async () => [],
      process,
      log: () => {},
    });

    const processingCalls = updateStatus.mock.calls.filter((call) => call[2] === "processing");
    expect(processingCalls).toHaveLength(1);
    expect(processingCalls[0]?.[1]).toEqual({ ids: ["cand-1"] });
  });

  it("źródła dodatkowe dostają własne 'processing' (lider nie jest powtarzany)", async () => {
    const { store } = clusterStore();
    const updateStatus = vi.fn(store.deps.updateCandidateStatus);
    const process = vi.fn(
      async (_pool: Pool, _candidate: RawArticleCandidate, _options?: PipelineOverrides) => published()
    );

    await runOnce(POOL, CONFIG, {
      ...defaultInfra(store),
      updateCandidateStatus: updateStatus,
      loadSources: async () => [],
      process,
      log: () => {},
    });

    const processingSelectors = updateStatus.mock.calls
      .filter((call) => call[2] === "processing")
      .map((call) => call[1]);
    expect(processingSelectors).toEqual([{ ids: ["cand-1"] }, { ids: ["cand-2", "cand-3"] }]);
  });

  it("--source-id filtruje dodatkowe źródła do wskazanego źródła", async () => {
    const store = fakeStore();
    store.seed({ sourceId: "s1", sourceUrl: "https://x/lead", status: "scored", score: 9, clusterKey: "agri-pv" });
    store.seed({ sourceId: "s1", sourceUrl: "https://x/e1", status: "scored", score: 7, clusterKey: "agri-pv" });
    const other = store.seed({ sourceId: "s2", sourceUrl: "https://x/e2", status: "scored", score: 6, clusterKey: "agri-pv" });
    const process = vi.fn(
      async (_pool: Pool, _candidate: RawArticleCandidate, _options?: PipelineOverrides) => published()
    );

    await runOnce(POOL, CONFIG, {
      ...defaultInfra(store),
      sourceId: "s1",
      loadSources: async () => [SOURCES[0]!],
      process,
      log: () => {},
    });

    expect(additionalFrom(process).map((entry) => entry.sourceUrl)).toEqual(["https://x/e1"]);
    expect(other.status).toBe("scored");
  });

  it("źródło dodatkowe w failure_backoff → skipped i pominięte", async () => {
    const { store, extras } = clusterStore();
    const process = vi.fn(
      async (_pool: Pool, _candidate: RawArticleCandidate, _options?: PipelineOverrides) => published()
    );

    await runOnce(POOL, CONFIG, {
      ...defaultInfra(store),
      loadSources: async () => [],
      process,
      getFailure: async (_db, sourceUrl) => (sourceUrl === "https://x/e1" ? failureRow(3) : null),
      log: () => {},
    });

    // Backoff usuwa e1 z listy, więc lider dostaje dwa kolejne zdrowe źródła (limit 2).
    expect(additionalFrom(process).map((entry) => entry.sourceUrl)).toEqual(["https://x/e2", "https://x/e3"]);
    expect(extras[0]!.status).toBe("skipped");
    expect(extras[1]!.status).toBe("done");
    expect(extras[2]!.status).toBe("done");
  });

  it("błąd fetchClusterCandidates → fail-open (bez dodatkowych źródeł, event cluster_fetch_error)", async () => {
    const { store } = clusterStore();
    const events: Array<Record<string, unknown>> = [];
    const process = vi.fn(
      async (_pool: Pool, _candidate: RawArticleCandidate, _options?: PipelineOverrides) => published()
    );

    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(store),
      fetchClusterCandidates: async () => {
        throw new Error("permission denied for table candidates");
      },
      loadSources: async () => [],
      process,
      log: (event) => events.push(event),
    });

    expect(additionalFrom(process)).toEqual([]);
    expect(report.published).toBe(1);
    expect(events.some((event) => event.event === "cluster_fetch_error")).toBe(true);
  });

  const stateCases: Array<{ name: string; outcome: () => ArticleOutcome; expected: CandidateStatus }> = [
    { name: "published → done", outcome: published, expected: "done" },
    { name: "draft → done", outcome: draft, expected: "done" },
    {
      name: "dropped semantic_duplicate → done",
      outcome: () => ({ status: "dropped", reason: "semantic_duplicate" }),
      expected: "done",
    },
    {
      name: "rejected → scored (klaster nie zablokowany)",
      outcome: () => ({ status: "rejected", articleId: "r", via: "direct" }),
      expected: "scored",
    },
    {
      name: "error → scored",
      outcome: () => ({ status: "error", stage: "gate", error: "429" }),
      expected: "scored",
    },
    {
      name: "dropped url_duplicate → scored",
      outcome: () => ({ status: "dropped", reason: "url_duplicate" }),
      expected: "scored",
    },
  ];

  for (const testCase of stateCases) {
    it(`extraIds: ${testCase.name}`, async () => {
      const { store, extras } = clusterStore();

      await runOnce(POOL, CONFIG, {
        ...defaultInfra(store),
        loadSources: async () => [],
        process: vi.fn(async () => testCase.outcome()),
        getFailure: async () => null,
        recordFailure: async () => {},
        clearFailure: async () => {},
        log: () => {},
      });

      expect(extras[0]!.status).toBe(testCase.expected);
      expect(extras[1]!.status).toBe(testCase.expected);
    });
  }

  it("--dry-run: lider dostaje max 2 clusterCandidates w pamięci, zero zapisów do DB", async () => {
    const store = fakeStore();
    const upsert = vi.fn(store.deps.upsertCandidates);
    const updateStatus = vi.fn(store.deps.updateCandidateStatus);
    const process = vi.fn(
      async (_pool: Pool, _candidate: RawArticleCandidate, _options?: PipelineOverrides): Promise<ArticleOutcome> => ({
        status: "dry_run",
        wouldBe: "published",
        via: "direct",
      })
    );

    await runOnce(POOL, CONFIG, {
      ...defaultInfra(store),
      upsertCandidates: upsert,
      updateCandidateStatus: updateStatus,
      triage: async (items) => ({
        scores: items.map<CandidateScoreInput>((item) => ({
          id: item.id,
          score: 8,
          scoreReason: "fake",
          category: null,
          clusterKey: "agri-pv",
          status: "scored",
        })),
        scoredCount: items.length,
        skippedCount: 0,
        missingCount: 0,
        clusters: ["agri-pv"],
        errors: [],
      }),
      loadSources: async () => [SOURCES[0]!],
      ingest: ingestUrls(["https://x/1", "https://x/2", "https://x/3", "https://x/4"]),
      process,
      dryRun: true,
      log: () => {},
    });

    expect(process).toHaveBeenCalledTimes(1);
    const additional = (process.mock.calls[0]?.[2]?.additionalCandidates ?? []) as RawArticleCandidate[];
    expect(additional).toHaveLength(2);
    expect(process.mock.calls[0]?.[2]?.persist).toBe(false);
    expect(updateStatus).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it("extraFallbacks doliczane do report.fallback_used", async () => {
    const { store } = clusterStore();
    const process = vi.fn(
      async (_pool: Pool, _candidate: RawArticleCandidate, _options?: PipelineOverrides): Promise<ArticleOutcome> => ({
        status: "published",
        articleId: "a",
        slug: "s",
        via: "direct",
        imageVia: "ai",
        extraFallbacks: 2,
      })
    );

    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(store),
      loadSources: async () => [],
      process,
      log: () => {},
    });

    expect(report.fallback_used).toBe(2);
    expect(report.published).toBe(1);
  });

  it("loguje JSONL z inline_images_generated/failed, inline_image_errors, image_fallback_reason (bez duplikatów camelCase) i przekazuje shouldStop", async () => {
    const events: Array<Record<string, unknown>> = [];
    const ingest = vi.fn(async () => ({
      sourceId: "s1",
      type: "rss" as const,
      candidates: [candidate("s1", "https://x/1")],
      error: null,
    }));
    const process = vi.fn(
      async (_pool: Pool, _candidate: RawArticleCandidate, _options?: PipelineOverrides): Promise<ArticleOutcome> => ({
        status: "published",
        articleId: "a1",
        slug: "s1",
        via: "direct",
        imageVia: "default",
        imageFallbackReason: "fal.ai HTTP 401 [REDACTED]",
        inlineImagesGenerated: 1,
        inlineImagesFailed: 1,
        inlineImageErrors: ["timeout 45s [REDACTED]"],
      })
    );

    await runOnce(POOL, CONFIG, {
      loadSources: async () => [SOURCES[0]!],
      ingest,
      process,
      log: (event) => events.push(event),
    });

    expect(typeof process.mock.calls[0]?.[2]?.shouldStop).toBe("function");
    const articleEvent = events.find((event) => event.event === "article");
    expect(articleEvent).toMatchObject({
      status: "published",
      imageVia: "default",
      image_fallback_reason: "fal.ai HTTP 401 [REDACTED]",
      inline_images_generated: 1,
      inline_images_failed: 1,
      inline_image_errors: ["timeout 45s [REDACTED]"],
    });
    expect(articleEvent).not.toHaveProperty("imageFallbackReason");
    expect(articleEvent).not.toHaveProperty("inlineImagesGenerated");
    expect(articleEvent).not.toHaveProperty("inlineImagesFailed");
    expect(articleEvent).not.toHaveProperty("inlineImageErrors");
  });

  it("maintenance: pruneExpiredFailures działa w zwykłym runie (loguje > 0), pomijane w dryRun, błąd izolowany", async () => {
    const events: Array<Record<string, unknown>> = [];
    const pruneOk = vi.fn(async () => 3);
    const report1 = await runOnce(POOL, CONFIG, {
      ...defaultInfra(),
      loadSources: async () => [],
      pruneExpiredFailures: pruneOk,
      log: (event) => events.push(event),
    });
    expect(pruneOk).toHaveBeenCalledWith(POOL, 30);
    expect(events).toContainEqual({ event: "failures_pruned", pruned: 3, olderThanDays: 30 });
    expect(report1.errors).toEqual([]);

    const eventsZero: Array<Record<string, unknown>> = [];
    await runOnce(POOL, CONFIG, {
      ...defaultInfra(),
      loadSources: async () => [],
      pruneExpiredFailures: async () => 0,
      log: (event) => eventsZero.push(event),
    });
    expect(eventsZero.some((event) => event.event === "failures_pruned")).toBe(false);

    const pruneDry = vi.fn(async () => 5);
    await runOnce(POOL, CONFIG, {
      ...defaultInfra(),
      dryRun: true,
      loadSources: async () => [],
      pruneExpiredFailures: pruneDry,
      log: () => {},
    });
    expect(pruneDry).not.toHaveBeenCalled();

    const eventsErr: Array<Record<string, unknown>> = [];
    const reportErr = await runOnce(POOL, CONFIG, {
      ...defaultInfra(),
      loadSources: async () => [],
      pruneExpiredFailures: async () => {
        throw new Error("PG timeout");
      },
      log: (event) => eventsErr.push(event),
    });
    expect(eventsErr).toContainEqual({
      event: "maintenance_error",
      op: "pruneExpiredFailures",
      error: "PG timeout",
    });
    expect(reportErr.errors).toEqual([]);
  });

  it("run_summary zlicza research_failed i wylicza draft_rate (published vs draft)", async () => {
    const events: Array<Record<string, unknown>> = [];
    const responses: ArticleOutcome[] = [
      { status: "published", articleId: "a1", slug: "s1", via: "direct", imageVia: "ai", researchFailed: true },
      { status: "draft", articleId: "a2", slug: "s2", via: "direct", researchFailed: true },
    ];
    let idx = 0;

    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(),
      loadSources: async () => [SOURCES[0]!],
      ingest: async () => ({
        sourceId: "s1",
        type: "rss" as const,
        candidates: [candidate("s1", "https://x/1"), candidate("s1", "https://x/2")],
        error: null,
      }),
      process: async () => responses[idx++]!,
      log: (event) => events.push(event),
    });

    expect(report.research_failed).toBe(2);
    expect(report.draft_rate).toBe(0.5);
    const summary = events.find((event) => event.event === "run_summary");
    expect(summary).toMatchObject({ research_failed: 2, draft_rate: 0.5 });

    const emptyReport = await runOnce(POOL, CONFIG, {
      ...defaultInfra(),
      loadSources: async () => [],
      log: () => {},
    });
    expect(emptyReport.research_failed).toBe(0);
    expect(emptyReport.draft_rate).toBe(0);
  });

  it("articles[] zbiera lekkie podsumowania published i draft bez text_content oraz respektuje skipSummaryNotify", async () => {
    const sent: string[] = [];
    const responses: ArticleOutcome[] = [
      {
        status: "published",
        articleId: "a1",
        slug: "drony-rtk",
        title: "Drony RTK",
        needsHumanCheck: false,
        via: "direct",
        imageVia: "ai",
      },
      {
        status: "draft",
        articleId: "a2",
        slug: "agri-pv",
        title: "Agri-PV",
        needsHumanCheck: true,
        via: "direct",
      },
    ];
    let idx = 0;

    const report = await runOnce(POOL, CONFIG, {
      ...defaultInfra(),
      loadSources: async () => [SOURCES[0]!],
      ingest: async () => ({
        sourceId: "s1",
        type: "rss" as const,
        candidates: [candidate("s1", "https://x/1"), candidate("s1", "https://x/2")],
        error: null,
      }),
      process: async () => responses[idx++]!,
      notify: async (text) => {
        sent.push(text);
      },
      skipSummaryNotify: true,
      log: () => {},
    });

    expect(report.articles).toEqual([
      { id: "a1", status: "published", needs_human_check: false, title: "Drony RTK", slug: "drony-rtk" },
      { id: "a2", status: "draft", needs_human_check: true, title: "Agri-PV", slug: "agri-pv" },
    ]);
    expect(JSON.stringify(report.articles)).not.toContain("text_content");
    expect(sent).toEqual([]);
  });

  it("pending_media: osobny licznik, nie podbija draft/draft_rate, liczy repair_success i dopisuje media_status do articles[]", async () => {
    const clearFailureSpy = vi.fn(async () => {});
    const store = fakeStore();
    const lead = store.seed({
      sourceId: "s1",
      sourceUrl: "https://x/lead",
      status: "scored",
      score: 9,
      clusterKey: "jd-9rx",
    });
    const extra = store.seed({
      sourceId: "s2",
      sourceUrl: "https://x/extra",
      status: "scored",
      score: 7,
      clusterKey: "jd-9rx",
    });

    const report = await runOnceRaw(POOL, { ...CONFIG, MAX_PUBLISHED_PER_RUN: 2 }, {
      ...defaultInfra(store),
      loadSources: async () => [],
      getFailure: async () => null,
      clearFailure: clearFailureSpy,
      process: async (): Promise<ArticleOutcome> => ({
        status: "draft",
        articleId: "pm-1",
        slug: "john-deere-9rx",
        title: "John Deere 9RX",
        needsHumanCheck: true,
        mediaStatus: "pending_media",
        pendingMedia: true,
        via: "direct",
        repairAttempts: 1,
        repaired: true,
        repairedClaims: ["parametr"],
      }),
      log: () => {},
    });

    expect(report.pending_media).toBe(1);
    expect(report.draft).toBe(0);
    expect(report.published).toBe(0);
    expect(report.draft_rate).toBe(0);
    expect(report.image_fallback_used).toBe(0);
    expect(report.repair_attempts).toBe(1);
    expect(report.repair_success).toBe(1);
    expect(report.repair_failed).toBe(0);
    expect(clearFailureSpy).toHaveBeenCalledWith(POOL, "https://x/lead");
    expect(store.rows.find((row) => row.id === lead.id)?.status).toBe("done");
    expect(store.rows.find((row) => row.id === extra.id)?.status).toBe("done");
    expect(report.articles).toEqual([
      {
        id: "pm-1",
        status: "draft",
        needs_human_check: true,
        media_status: "pending_media",
        title: "John Deere 9RX",
        slug: "john-deere-9rx",
      },
    ]);
  });

  it("pending_media: budżet publishBudget = published + pending_media zatrzymuje pętlę po osiągnięciu limitu", async () => {
    const processedUrls: string[] = [];
    const responses: ArticleOutcome[] = [
      {
        status: "draft",
        articleId: "pm-1",
        slug: "maszyna-1",
        title: "Maszyna 1",
        needsHumanCheck: true,
        mediaStatus: "pending_media",
        pendingMedia: true,
        via: "direct",
      },
      {
        status: "published",
        articleId: "pub-2",
        slug: "saas-2",
        title: "SaaS 2",
        needsHumanCheck: false,
        mediaStatus: "ai",
        via: "direct",
        imageVia: "ai",
      },
      {
        status: "draft",
        articleId: "pm-3",
        slug: "maszyna-3",
        title: "Maszyna 3",
        needsHumanCheck: true,
        mediaStatus: "pending_media",
        pendingMedia: true,
        via: "direct",
      },
    ];
    let idx = 0;

    // Limit 1: jeden pending_media zamyka budżet i nie przepuszcza kolejnych 2 kandydatów
    const reportLimit1 = await runOnce(POOL, { ...CONFIG, MAX_PUBLISHED_PER_RUN: 1 }, {
      loadSources: async () => [SOURCES[0]!],
      ingest: async () => ({
        sourceId: "s1",
        type: "rss" as const,
        candidates: [
          candidate("s1", "https://x/1"),
          candidate("s1", "https://x/2"),
          candidate("s1", "https://x/3"),
        ],
        error: null,
      }),
      process: async (_pool, cand) => {
        processedUrls.push(cand.sourceUrl);
        return responses[idx++]!;
      },
      log: () => {},
    });

    expect(processedUrls).toEqual(["https://x/1"]);
    expect(reportLimit1.pending_media).toBe(1);
    expect(reportLimit1.published).toBe(0);
    expect(reportLimit1.processed).toBe(1);

    // Limit 2: 1 pending_media + 1 published zamyka budżet, trzeci kandydat nie rusza
    processedUrls.length = 0;
    idx = 0;
    const reportLimit2 = await runOnce(POOL, { ...CONFIG, MAX_PUBLISHED_PER_RUN: 2 }, {
      loadSources: async () => [SOURCES[0]!],
      ingest: async () => ({
        sourceId: "s1",
        type: "rss" as const,
        candidates: [
          candidate("s1", "https://x/1"),
          candidate("s1", "https://x/2"),
          candidate("s1", "https://x/3"),
        ],
        error: null,
      }),
      process: async (_pool, cand) => {
        processedUrls.push(cand.sourceUrl);
        return responses[idx++]!;
      },
      log: () => {},
    });

    expect(processedUrls).toEqual(["https://x/1", "https://x/2"]);
    expect(reportLimit2.pending_media).toBe(1);
    expect(reportLimit2.published).toBe(1);
    expect(reportLimit2.draft).toBe(0);
    expect(reportLimit2.draft_rate).toBe(0);
  });

  it("dry-run z wouldBe='pending_media' po czystym repairze liczy repair_success (nie repair_failed)", async () => {
    const report = await runOnce(POOL, CONFIG, {
      dryRun: true,
      url: "https://x/tractor",
      process: async (): Promise<ArticleOutcome> => ({
        status: "dry_run",
        wouldBe: "pending_media",
        via: "direct",
        review: {
          status: "published",
          needsHumanCheck: false,
          stage: null,
          issues: [],
          cleanedHtml: "<p>ok</p>",
          removedInferences: [],
          external: [],
          repairAttempts: 1,
          repaired: true,
          repairedClaims: ["claim"],
          article: {
            title: "Ciągnik X",
            content_html: "<p>ok</p>",
            tldr: ["a", "b", "c"],
            tags: ["maszyny"],
            tech_summary: { podmiot: "X", technologia: "ciągnik", cel_wdrozenia: "praca" },
            slug: "ciagnik-x",
            external_refs: [],
            needs_real_photo: true,
          },
        },
      }),
      log: () => {},
    });

    expect(report.dry_run).toBe(1);
    expect(report.repair_attempts).toBe(1);
    expect(report.repair_success).toBe(1);
    expect(report.repair_failed).toBe(0);
  });

  it("CAT-1 + DR-4: przekazuje category i sourceId do SQL (bez filtra category w fetchClusterCandidates)", async () => {
    const store = fakeStore();
    const leader = store.seed({
      sourceId: "s1",
      sourceUrl: "https://x/agro-lead",
      status: "scored",
      score: 9,
      category: "Agroenergetyka",
      clusterKey: "biogaz-1",
    });
    store.seed({
      sourceId: "s1",
      sourceUrl: "https://x/agro-extra",
      status: "scored",
      score: 7,
      category: "AI i Automatyzacja",
      clusterKey: "biogaz-1",
    });
    const fetchNewSpy = vi.fn(store.deps.fetchNewCandidates!);
    const fetchTopSpy = vi.fn(store.deps.fetchTopScoredCandidates!);
    const fetchClusterSpy = vi.fn(store.deps.fetchClusterCandidates!);
    const process = vi.fn(async (): Promise<ArticleOutcome> => published());

    await runOnce(POOL, CONFIG, {
      ...store.deps,
      sourceId: "s1",
      category: "Agroenergetyka",
      loadSources: async () => [SOURCES[0]!],
      ingest: async (source) => ({ sourceId: source.id, type: "rss", candidates: [], error: null }),
      fetchNewCandidates: fetchNewSpy,
      fetchTopScoredCandidates: fetchTopSpy,
      fetchClusterCandidates: fetchClusterSpy,
      process,
      log: () => {},
    });

    expect(fetchNewSpy).toHaveBeenCalledWith(POOL, CONFIG.TRIAGE_MAX_PER_RUN, { sourceId: "s1" });
    expect(fetchTopSpy).toHaveBeenCalledWith(POOL, 20, { sourceId: "s1", category: "Agroenergetyka" });
    expect(fetchClusterSpy).toHaveBeenCalledWith(POOL, "biogaz-1", 3, { sourceId: "s1" });
    expect(process).toHaveBeenCalledWith(
      POOL,
      expect.objectContaining({ id: leader.id }),
      expect.objectContaining({
        targetCategory: "Agroenergetyka",
        additionalCandidates: [expect.objectContaining({ sourceUrl: "https://x/agro-extra" })],
      })
    );
  });

  it("CAT-1: category_mismatch aktualizuje kategorię lidera, cofa klaster do scored, nie liczy rejected ani budżetu i nie pętli", async () => {
    const store = fakeStore();
    const mismatchLead = store.seed({
      sourceId: "s1",
      sourceUrl: "https://x/mismatch",
      status: "scored",
      score: 9,
      category: "Agroenergetyka",
      clusterKey: "cl-mismatch",
    });
    const extra = store.seed({
      sourceId: "s2",
      sourceUrl: "https://x/mismatch-extra",
      status: "scored",
      score: 7,
      category: "Agroenergetyka",
      clusterKey: "cl-mismatch",
    });
    const valid = store.seed({
      sourceId: "s1",
      sourceUrl: "https://x/valid-agro",
      status: "scored",
      score: 8,
      category: "Agroenergetyka",
    });
    const events: Array<Record<string, unknown>> = [];
    const seenUrls: string[] = [];

    const report = await runOnce(POOL, { ...CONFIG, MAX_PUBLISHED_PER_RUN: 1 }, {
      ...store.deps,
      category: "Agroenergetyka",
      loadSources: async () => [],
      process: async (_pool, cand): Promise<ArticleOutcome> => {
        seenUrls.push(cand.sourceUrl);
        if (cand.sourceUrl === mismatchLead.source_url) {
          return { status: "dropped", reason: "category_mismatch", actualCategory: "AI i Automatyzacja" };
        }
        return published();
      },
      // Symuluje duplikat ID zwrócony z kolejki — guard processedIds nie może przetworzyć go drugi raz.
      fetchTopScoredCandidates: async () => [
        { ...mismatchLead },
        { ...mismatchLead },
        { ...valid },
      ],
      log: (event) => events.push(event),
    });

    expect(seenUrls).toEqual(["https://x/mismatch", "https://x/valid-agro"]);
    expect(mismatchLead.status).toBe("scored");
    expect(mismatchLead.category).toBe("AI i Automatyzacja");
    expect(extra.status).toBe("scored");
    expect(valid.status).toBe("done");
    expect(report.rejected).toBe(0);
    expect(report.published).toBe(1);
    expect(report.dropped_silent).toBe(1);
    expect(
      events.some(
        (event) =>
          event.event === "dropped" &&
          event.reason === "category_mismatch" &&
          event.targetCategory === "Agroenergetyka" &&
          event.actualCategory === "AI i Automatyzacja"
      )
    ).toBe(true);
  });

  it("CAT-1: pusta kolejka scored dla kategorii loguje category_queue_empty z licznikiem remainingNew", async () => {
    const store = fakeStore();
    store.seed({ sourceId: "s1", sourceUrl: "https://x/new-1", status: "new" });
    store.seed({ sourceId: "s1", sourceUrl: "https://x/new-2", status: "new" });
    store.seed({
      sourceId: "s1",
      sourceUrl: "https://x/other-cat",
      status: "scored",
      score: 9,
      category: "AI i Automatyzacja",
    });
    const events: Array<Record<string, unknown>> = [];

    const report = await runOnce(POOL, CONFIG, {
      ...store.deps,
      category: "Agroenergetyka",
      loadSources: async () => [],
      triage: async () => ({
        scores: [],
        scoredCount: 0,
        skippedCount: 0,
        missingCount: 2,
        clusters: [],
        errors: [],
      }),
      log: (event) => events.push(event),
    });

    expect(report.processed).toBe(0);
    expect(
      events.some(
        (event) =>
          event.event === "category_queue_empty" &&
          event.category === "Agroenergetyka" &&
          event.remainingNew === 2
      )
    ).toBe(true);
  });

  it("CAT-1: --dry-run --category respektuje isSourceDue i filtruje buildDryQueue po docelowej kategorii", async () => {
    const nowDate = new Date("2026-12-29T12:00:00.000Z");
    const freshSource: SourceForIngestion = {
      ...SOURCES[0]!,
      last_checked_at: new Date("2026-12-29T11:30:00.000Z"),
      fetch_interval_minutes: 360,
    };
    const dueSource: SourceForIngestion = {
      ...SOURCES[1]!,
      last_checked_at: new Date("2026-12-29T01:00:00.000Z"),
      fetch_interval_minutes: 360,
    };
    const ingest = vi.fn(async (source: SourceForIngestion) => ({
      sourceId: source.id,
      type: "rss" as const,
      candidates: [
        candidate(source.id, "https://x/ai"),
        candidate(source.id, "https://x/agro-lead"),
        candidate(source.id, "https://x/agro-extra"),
      ],
      error: null,
    }));
    const process = vi.fn(async (): Promise<ArticleOutcome> => ({
      status: "dry_run",
      wouldBe: "published",
      via: "direct",
    }));
    const events: Array<Record<string, unknown>> = [];

    const report = await runOnce(POOL, CONFIG, {
      dryRun: true,
      category: "Agroenergetyka",
      now: () => nowDate,
      loadSources: async () => [freshSource, dueSource],
      ingest,
      triage: async (items) => ({
        scores: [
          { id: items[0]!.id, score: 10, category: "AI i Automatyzacja", clusterKey: "cl-ai", status: "scored" },
          { id: items[1]!.id, score: 8, category: "Agroenergetyka", clusterKey: "cl-agro", status: "scored" },
          { id: items[2]!.id, score: 9, category: "AI i Automatyzacja", clusterKey: "cl-agro", status: "scored" },
        ],
        scoredCount: 3,
        skippedCount: 0,
        missingCount: 0,
        clusters: ["cl-ai", "cl-agro"],
        errors: [],
      }),
      process,
      log: (event) => events.push(event),
    });

    expect(ingest).toHaveBeenCalledTimes(1);
    expect(ingest).toHaveBeenCalledWith(dueSource, expect.anything());
    expect(report.sources).toBe(1);
    expect(report.sources_skipped_interval).toBe(1);
    expect(process).toHaveBeenCalledTimes(1);
    expect(process).toHaveBeenCalledWith(
      POOL,
      expect.objectContaining({ sourceUrl: "https://x/agro-lead" }),
      expect.objectContaining({
        targetCategory: "Agroenergetyka",
        additionalCandidates: [expect.objectContaining({ sourceUrl: "https://x/agro-extra" })],
      })
    );
    expect(
      events.some(
        (event) =>
          event.event === "dry_run_category_sources" &&
          event.category === "Agroenergetyka" &&
          event.sourcesDue === 1 &&
          event.sourcesSkippedInterval === 1
      )
    ).toBe(true);
  });

  it("CAT-2: asDraft=true nie blokuje przez MAX_PUBLISHED_PER_DAY i respektuje limit (asDraft + pending_media)", async () => {
    const store = fakeStore({ publishedLast24h: 10 });
    store.seed({ sourceId: "s1", sourceUrl: "https://x/1", status: "scored", score: 10 });
    store.seed({ sourceId: "s1", sourceUrl: "https://x/2", status: "scored", score: 9 });
    store.seed({ sourceId: "s1", sourceUrl: "https://x/3", status: "scored", score: 8 });
    const countPublished = vi.fn(async () => 10);
    const seenUrls: string[] = [];
    const events: Array<Record<string, unknown>> = [];

    const report = await runOnce(POOL, { ...CONFIG, MAX_PUBLISHED_PER_RUN: 2, MAX_PUBLISHED_PER_DAY: 3 }, {
      ...store.deps,
      asDraft: true,
      countPublishedLast24h: countPublished,
      loadSources: async () => [],
      process: vi.fn(async (_db, cand, opts): Promise<ArticleOutcome> => {
        expect(opts?.asDraft).toBe(true);
        seenUrls.push(cand.sourceUrl);
        if (cand.sourceUrl.endsWith("/1")) {
          return {
            status: "draft",
            articleId: "d-1",
            slug: "ready-1",
            title: "Ready 1",
            needsHumanCheck: false,
            mediaStatus: "ai",
            asDraft: true,
            via: "direct",
            imageVia: "ai",
          };
        }
        return {
          status: "draft",
          articleId: "pm-1",
          slug: "pm-1",
          title: "PM 1",
          needsHumanCheck: true,
          mediaStatus: "pending_media",
          pendingMedia: true,
          via: "direct",
        };
      }),
      log: (event) => events.push(event),
    });

    expect(countPublished).not.toHaveBeenCalled();
    expect(seenUrls).toEqual(["https://x/1", "https://x/2"]);
    expect(report.daily_cap_reached).toBe(false);
    expect(report.as_draft).toBe(true);
    expect(report.as_draft_ready).toBe(1);
    expect(report.pending_media).toBe(1);
    expect(report.draft).toBe(0);
    expect(report.draft_rate).toBe(0);
    expect(report.articles).toEqual([
      { id: "d-1", status: "draft", needs_human_check: false, media_status: "ai", title: "Ready 1", slug: "ready-1" },
      { id: "pm-1", status: "draft", needs_human_check: true, media_status: "pending_media", title: "PM 1", slug: "pm-1" },
    ]);
    expect(
      events.some(
        (event) =>
          event.event === "run_limit_reached" &&
          event.as_draft === true &&
          event.as_draft_ready === 1 &&
          event.pending_media === 1
      )
    ).toBe(true);
  });

  it("CAT-2: --dry-run --as-draft nie blokuje przez daily_cap_reached i loguje asDraft: true", async () => {
    const events: Array<Record<string, unknown>> = [];
    const report = await runOnce(POOL, { ...CONFIG, MAX_PUBLISHED_PER_RUN: 1 }, {
      dryRun: true,
      asDraft: true,
      countPublishedLast24h: async () => 99,
      loadSources: async () => [SOURCES[0]!],
      ingest: async () => ({
        sourceId: "s1",
        type: "rss" as const,
        candidates: [candidate("s1", "https://x/dry-as-draft")],
        error: null,
      }),
      process: vi.fn(async (_db, _cand, opts): Promise<ArticleOutcome> => {
        expect(opts?.asDraft).toBe(true);
        return {
          status: "dry_run",
          wouldBe: "draft",
          asDraft: true,
          via: "direct",
        };
      }),
      log: (event) => events.push(event),
    });

    expect(report.daily_cap_reached).toBe(false);
    expect(report.as_draft).toBe(true);
    expect(events.some((event) => event.event === "dry_run" && event.asDraft === true && event.wouldBe === "draft")).toBe(true);
    expect(events.some((event) => event.event === "run_summary" && event.as_draft === true)).toBe(true);
  });
});

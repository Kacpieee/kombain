import type { Pool } from "pg";
import {
  checkUrlDuplicate,
  fetchHistoricalContext30d,
  rejectArticle,
  saveArticle,
} from "@kombain/db";
import type { AppConfig } from "./config.js";
import type { RawArticleCandidate } from "./services/ingestion.js";
import { classifyArticle, resolveDecisionModel, synthesizeArticle } from "./services/llm.js";
import type { EditorDeps, GatekeeperDeps } from "./services/llm.js";
import { processArticleImage } from "./services/media.js";
import { researchTopic } from "./services/research.js";
import type { ResearchDeps } from "./services/research.js";
import { reviewArticle } from "./services/review.js";
import { scrapeArticle } from "./services/scraper.js";
import type { HtmlFetchProvider } from "./services/html-fetcher.js";
import type { ReviewOutcome, ReviewDeps } from "./services/review.js";
import type { VerifyStats } from "./services/factcheck.js";
import type { EditorFeedback, EditorOut } from "./prompts.js";

export const DEFAULT_MAX_INPUT_CHARS = 20_000;
/** Próg scrapera — cap tekstu nigdy nie może zejść poniżej tej długości. */
export const MIN_TEXT_LENGTH = 800;

export type ArticleOutcome =
  | {
      status: "published";
      articleId: string;
      slug: string;
      via: string | null;
      imageVia: "r2" | "default";
      verify?: VerifyStats;
      repairAttempts?: number;
      repaired?: boolean;
      repairedClaims?: string[];
    }
  | {
      status: "draft";
      articleId: string;
      slug: string;
      via: string | null;
      imageVia?: "r2" | "default";
      verify?: VerifyStats;
      repairAttempts?: number;
      repaired?: boolean;
      repairedClaims?: string[];
    }
  | { status: "rejected"; articleId: string | null; via: string | null }
  | { status: "dropped"; reason: "url_duplicate" | "semantic_duplicate" | "rejected_exists" }
  | { status: "error"; stage: "scrape" | "gate" | "editor" | "review" | "persist" | "pipeline"; error: string }
  | {
      status: "dry_run";
      wouldBe: "published" | "draft" | "rejected";
      article?: EditorOut;
      review?: ReviewOutcome;
      reason?: string;
      via: string | null;
    };

export interface PipelineOverrides {
  /** `false` = dry-run: bez media, bez save/reject (tylko odczyt DB). */
  persist?: boolean;
  /** Pełna konfiguracja runu: pipeline nie czyta wtedy `process.env`. */
  config?: AppConfig;
  /** Alert (np. research fallback) — wstrzykiwany przez orchestrator. */
  notify?: (text: string) => Promise<unknown>;
  duplicateCheck?: (link: string) => Promise<boolean>;
  /** Diagnostyka `--dry-run --url`: pozwala przetworzyć URL już zapisany w DB. */
  skipDuplicateCheck?: boolean;
  /** Limit atomów R3 z AppConfig. */
  verifyMaxAtoms?: number;
  /** Limit napraw Redaktora z AppConfig (0 wyłącza). */
  maxRepairAttempts?: number;
  scrape?: typeof scrapeArticle;
  /** Wspólny łańcuch fallbacków HTML z orchestratora (ScrapingAnt + przyszły 2. dostawca). */
  htmlProviders?: HtmlFetchProvider[];
  history?: typeof fetchHistoricalContext30d;
  classify?: typeof classifyArticle;
  synthesize?: typeof synthesizeArticle;
  research?: typeof researchTopic;
  review?: typeof reviewArticle;
  media?: typeof processArticleImage;
  save?: typeof saveArticle;
  reject?: typeof rejectArticle;
}

/**
 * Pojedynczy link (Dokumentacja §4 KROKI 2-5):
 * dedup URL → scrape → Bramkarz → Redaktor → review R1/R2/R3 → media → persist.
 */
export async function processArticle(
  pool: Pool,
  candidate: RawArticleCandidate,
  overrides: PipelineOverrides = {}
): Promise<ArticleOutcome> {
  const duplicateCheck = overrides.duplicateCheck ?? ((link: string) => checkUrlDuplicate(pool, link));
  const scrape = overrides.scrape ?? scrapeArticle;
  const history = overrides.history ?? ((...args: Parameters<typeof fetchHistoricalContext30d>) => fetchHistoricalContext30d(...args));
  const classify = overrides.classify ?? classifyArticle;
  const synthesize = overrides.synthesize ?? synthesizeArticle;
  const research = overrides.research ?? researchTopic;
  const review = overrides.review ?? reviewArticle;
  const media = overrides.media ?? processArticleImage;
  const save = overrides.save ?? saveArticle;
  const reject = overrides.reject ?? rejectArticle;

  const config = overrides.config;
  const maxInputChars = config?.MAX_INPUT_CHARS ?? envInt("MAX_INPUT_CHARS", DEFAULT_MAX_INPUT_CHARS);
  const verifyMaxAtoms = overrides.verifyMaxAtoms ?? config?.VERIFY_MAX_ATOMS;
  const maxRepairAttempts = overrides.maxRepairAttempts ?? config?.REPAIR_MAX_ATTEMPTS;

  // Model decyzyjny wyznaczony raz z AppConfig — Bramkarz, dystylacja i sędzia R3 muszą dostać ten sam.
  const decisionModel = config ? decisionModelFrom(config) : undefined;

  // Config podany = zero czytania `process.env` w dół łańcucha; brak = stare zachowanie (testy/CLI preview).
  const gateDeps = config && decisionModel ? gatekeeperDeps(config, decisionModel) : undefined;
  const editorDeps = config ? editorDepsFrom(config) : undefined;
  const researchDeps = config && decisionModel ? researchDepsFrom(config, decisionModel) : undefined;

  const callClassify = (input: Parameters<typeof classifyArticle>[0]) =>
    gateDeps ? classify(input, gateDeps) : classify(input);
  const callSynthesize = (input: Parameters<typeof synthesizeArticle>[0]) =>
    editorDeps ? synthesize(input, editorDeps) : synthesize(input);
  const callResearch = (input: Parameters<typeof researchTopic>[0]) =>
    researchDeps ? research(input, researchDeps) : research(input);

  if (!overrides.skipDuplicateCheck && (await duplicateCheck(candidate.sourceUrl))) {
    return { status: "dropped", reason: "url_duplicate" };
  }

  const scraped = await scrape(candidate.sourceUrl, scrapeDeps(overrides, config));
  const via =
    scraped.status === "error" ? null : scraped.status === "ok" ? scraped.article.fetchedVia : scraped.fetchedVia;
  const persist = overrides.persist ?? true;

  if (scraped.status === "error") {
    return { status: "error", stage: "scrape", error: scraped.error };
  }
  if (scraped.status === "rejected") {
    if (!persist) return { status: "dry_run", wouldBe: "rejected", reason: scraped.reason, via };

    const result = await reject(pool, {
      title: scraped.title || candidate.originalTitle,
      sourceUrl: candidate.sourceUrl,
      reason: scraped.reason,
      sourceId: candidate.sourceId,
    });
    return { status: "rejected", articleId: result.articleId, via };
  }

  // Jedno przycięcie na cały artykuł: Bramkarz, research, Redaktor i review widzą ten sam tekst.
  const sourceText = truncateSourceText(scraped.article.text, maxInputChars);
  const historyRows = config ? await history(pool, config.HISTORY_30D_LIMIT) : await history(pool);
  const gate = await callClassify({
    title: scraped.article.title || candidate.originalTitle,
    text: sourceText,
    sourceUrl: candidate.sourceUrl,
    history: historyRows,
  });

  if (gate.status === "error") {
    return { status: "error", stage: "gate", error: gate.error };
  }
  if (gate.status === "rejected") {
    // Duplikat semantyczny = ciche porzucenie (AGENTS §2.8); nieistotny temat = rejected.
    if (gate.decision.is_duplicate) return { status: "dropped", reason: "semantic_duplicate" };
    if (!persist) return { status: "dry_run", wouldBe: "rejected", reason: gate.reason, via };

    const result = await reject(pool, {
      title: scraped.article.title || candidate.originalTitle,
      sourceUrl: candidate.sourceUrl,
      reason: gate.reason,
      sourceId: candidate.sourceId,
    });
    return { status: "rejected", articleId: result.articleId, via };
  }

  const category = gate.decision.category;
  const originalTitle = scraped.article.title || candidate.originalTitle;
  const brief = await callResearch({ title: originalTitle, text: sourceText, category });
  const researchFacts = brief.status === "ok" ? brief.facts : [];
  if (brief.status === "error" && persist && overrides.notify) {
    await overrides.notify(`⚠️ research fallback: ${brief.error}`);
  }
  const editorInput = {
    category,
    originalTitle,
    articleText: sourceText,
    researchBrief: researchFacts,
  };
  const edited = await callSynthesize(editorInput);

  if (edited.status === "error") {
    // Błąd Redaktora nie może zgubić tematu: zapisujemy draft do ręcznej korekty (AGENTS §2.8).
    if (!persist) {
      return { status: "dry_run", wouldBe: "draft", reason: `Błąd Redaktora: ${edited.error}`, via };
    }

    const saved = await save(pool, {
      status: "draft",
      sourceId: candidate.sourceId,
      sourceUrl: candidate.sourceUrl,
      categoryName: category,
      title: fallbackTitle(originalTitle),
      contentHtml: `<p>${escapeHtml(sourceText.slice(0, 2000))}</p>`,
      tldr: null,
      techSummary: null,
      imageUrl: null,
      tags: [],
      rejectionReason: `Błąd Redaktora: ${edited.error}`,
      needsHumanCheck: true,
    });

    if (saved.status === "draft") {
      return { status: "draft", articleId: saved.articleId, slug: saved.slug, via };
    }
    return persistFailure(saved.status, "reason" in saved ? saved.reason : undefined);
  }

  const reviewed = await review(edited.article, sourceText, {
    researchBrief: researchFacts,
    verifyMaxAtoms,
    maxRepairAttempts,
    ...(config && decisionModel ? reviewDepsFrom(config, decisionModel) : {}),
    regenerate: async (issues: string[], previousArticle: EditorOut): Promise<EditorOut> => {
      const retry = await callSynthesize({
        ...editorInput,
        feedback: {
          previousArticle,
          issues: issues.map((issue) => ({ stage: "R1", claim: issue, verdict: "technical" })),
        },
      });
      if (retry.status === "error") throw new Error(`Retry Redaktora nieudany (${issues.length} uwag): ${retry.error}`);
      return retry.article;
    },
    repair: async (feedback: EditorFeedback): Promise<EditorOut> => {
      const retry = await callSynthesize({ ...editorInput, feedback });
      if (retry.status === "error") throw new Error(`Repair Redaktora nieudany: ${retry.error}`);
      return retry.article;
    },
  });

  if (reviewed.status === "draft") {
    if (!persist) {
      return { status: "dry_run", wouldBe: "draft", article: reviewed.article, review: reviewed, via };
    }

    const saved = await save(pool, {
      status: "draft",
      sourceId: candidate.sourceId,
      sourceUrl: candidate.sourceUrl,
      categoryName: category,
      title: reviewed.article.title,
      contentHtml: reviewed.cleanedHtml,
      tldr: reviewed.article.tldr,
      techSummary: reviewed.article.tech_summary,
      imageUrl: null,
      tags: reviewed.article.tags,
      rejectionReason: reviewed.issues.join("; ") || `Review ${reviewed.stage}`,
      needsHumanCheck: reviewed.needsHumanCheck || reviewed.stage !== null,
    });

    if (saved.status === "draft") {
      return {
        status: "draft",
        articleId: saved.articleId,
        slug: saved.slug,
        via,
        verify: reviewed.verify,
        repairAttempts: reviewed.repairAttempts,
        repaired: reviewed.repaired,
        repairedClaims: reviewed.repairedClaims,
      };
    }
    return persistFailure(saved.status);
  }

  if (!persist) {
    return { status: "dry_run", wouldBe: "published", article: reviewed.article, review: reviewed, via };
  }

  const image = await media({
    slug: reviewed.article.slug,
    ogImage: scraped.article.ogImage,
    category,
    ...(config ? { r2: r2OptionsFrom(config) } : {}),
  });

  const saved = await save(pool, {
    status: "published",
    sourceId: candidate.sourceId,
    sourceUrl: candidate.sourceUrl,
    categoryName: category,
    title: reviewed.article.title,
    contentHtml: reviewed.cleanedHtml,
    tldr: reviewed.article.tldr,
    techSummary: reviewed.article.tech_summary,
    imageUrl: image.url,
    tags: reviewed.article.tags,
  });

  if (saved.status === "published") {
    return {
      status: "published",
      articleId: saved.articleId,
      slug: saved.slug,
      via,
      imageVia: image.via,
      verify: reviewed.verify,
      repairAttempts: reviewed.repairAttempts,
      repaired: reviewed.repaired,
      repairedClaims: reviewed.repairedClaims,
    };
  }
  return persistFailure(saved.status);
}

function persistFailure(status: "published" | "draft" | "blocked" | "dropped", reason?: string): ArticleOutcome {
  if (status === "dropped") return { status: "dropped", reason: "rejected_exists" };
  return { status: "error", stage: "persist", error: reason ?? `Nieoczekiwany status zapisu: ${status}` };
}

/**
 * Górny cap tekstu źródłowego (kontrola kosztów LLM). Cięcie kaskadowe: akapit → zdanie → słowo → twarde.
 * Nigdy nie schodzi poniżej `maxChars * 0.7`, więc przy `maxChars >= 2000` tekst trzyma próg scrapera (800).
 */
export function truncateSourceText(text: string, maxChars: number): string {
  const limit = Math.max(1, Math.trunc(maxChars));
  if (text.length <= limit) return text;

  const floor = Math.floor(limit * 0.7);

  const paragraph = text.lastIndexOf("\n\n", limit);
  if (paragraph >= floor) return text.slice(0, paragraph).trimEnd();

  const sentence = lastSentenceBoundary(text, limit);
  if (sentence >= floor) return text.slice(0, sentence).trimEnd();

  const word = text.lastIndexOf(" ", limit);
  if (word >= floor) return text.slice(0, word).trimEnd();

  return text.slice(0, limit);
}

function lastSentenceBoundary(text: string, limit: number): number {
  let best = -1;
  for (const match of text.slice(0, limit).matchAll(/[.!?…](?=\s)/g)) best = (match.index ?? 0) + 1;
  return best;
}

function decisionModelFrom(config: AppConfig): string {
  return resolveDecisionModel({
    provider: config.DECISION_PROVIDER,
    decisionModel: config.DECISION_MODEL,
    geminiLiteModel: config.GEMINI_LITE_MODEL,
  });
}

function gatekeeperDeps(config: AppConfig, decisionModel: string): GatekeeperDeps {
  return {
    provider: config.DECISION_PROVIDER,
    model: decisionModel,
    apiKey: config.GEMINI_API_KEY,
    deepSeekApiKey: config.DEEPSEEK_API_KEY,
    deepSeekBaseUrl: config.DEEPSEEK_BASE_URL,
    timeoutMs: config.LLM_TIMEOUT_MS,
  };
}

function editorDepsFrom(config: AppConfig): EditorDeps {
  return {
    model: config.GEMINI_PRO_MODEL,
    apiKey: config.GEMINI_API_KEY,
    timeoutMs: config.LLM_TIMEOUT_MS,
  };
}

function researchDepsFrom(config: AppConfig, decisionModel: string): ResearchDeps {
  return {
    provider: config.SEARCH_PROVIDER,
    decisionProvider: config.DECISION_PROVIDER,
    decisionModel,
    geminiModel: config.GEMINI_PRO_MODEL,
    geminiApiKey: config.GEMINI_API_KEY,
    deepSeekApiKey: config.DEEPSEEK_API_KEY,
    deepSeekBaseUrl: config.DEEPSEEK_BASE_URL,
    scrapingAntKey: config.SCRAPINGANT_API_KEY,
    timeoutMs: config.LLM_TIMEOUT_MS,
  };
}

function reviewDepsFrom(config: AppConfig, decisionModel: string): ReviewDeps {
  return {
    model: config.GEMINI_PRO_MODEL,
    judgeModel: decisionModel,
    decisionProvider: config.DECISION_PROVIDER,
    verifyProvider: config.VERIFY_PROVIDER,
    geminiApiKey: config.GEMINI_API_KEY,
    deepSeekApiKey: config.DEEPSEEK_API_KEY,
    deepSeekBaseUrl: config.DEEPSEEK_BASE_URL,
    scrapingAntKey: config.SCRAPINGANT_API_KEY,
    timeoutMs: config.LLM_TIMEOUT_MS,
  };
}

function r2OptionsFrom(config: AppConfig): {
  endpoint?: string;
  bucket?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  publicBaseUrl?: string;
} {
  return {
    endpoint: config.R2_ENDPOINT,
    bucket: config.R2_BUCKET,
    accessKeyId: config.R2_ACCESS_KEY_ID,
    secretAccessKey: config.R2_SECRET_ACCESS_KEY,
    publicBaseUrl: config.R2_PUBLIC_BASE_URL,
  };
}

function envInt(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function fallbackTitle(title: string): string {
  return title.slice(0, 60);
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Deps scrapera z runu: klucz/limiter z configu + wspólne providery (jeśli podano). */
function scrapeDeps(
  overrides: PipelineOverrides,
  config: AppConfig | undefined
): Parameters<typeof scrapeArticle>[1] {
  return {
    ...(config && config.SCRAPINGANT_API_KEY ? { scrapingAntKey: config.SCRAPINGANT_API_KEY } : {}),
    ...(config ? { scrapingAntConcurrency: config.SCRAPINGANT_CONCURRENCY } : {}),
    ...(overrides.htmlProviders ? { providers: overrides.htmlProviders } : {}),
  };
}

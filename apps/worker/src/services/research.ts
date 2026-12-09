import { DistillSchema, ResearchSchema, buildResearchPrompt, buildDistillPrompt } from "../prompts.js";
import type { Category, DistillFact, ResearchFact, ResearchInput } from "../prompts.js";
import { DEFAULT_EDITOR_MODEL, createDecisionGenerator, createGenerator, decisionProviderFromEnv, formatLlmError, resolveDecisionModel } from "./llm.js";
import type { DecisionProvider, GenerateFn } from "./llm.js";
import { parseSynthesisJson } from "./ingestion.js";
import { buildClaimQuery } from "./search/query.js";
import { deepseekSearch, serpSearch } from "./search/deepseek.js";
import type { SearchResult } from "./search/deepseek.js";

export const MAX_RESEARCH_FACTS = 10;
const MAX_RESULTS_FOR_DISTILL = 15;

export const RESEARCH_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    facts: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          claim: { type: "STRING" },
          url: { type: "STRING" },
          source_type: { type: "STRING" },
        },
        required: ["claim", "url", "source_type"],
      },
    },
  },
  required: ["facts"],
} as const;

const DISTILL_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    facts: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: { claim: { type: "STRING" }, source_index: { type: "INTEGER" } },
        required: ["claim", "source_index"],
      },
    },
  },
  required: ["facts"],
} as const;

export type ResearchProvider = "deepseek" | "gemini" | "off";

/**
 * Angielskie terminy kategorii — kwerenda #2 musi trafiać w źródła globalne,
 * nie tylko polskie (tytuł oryginału bywa w PL, a search po EN zwraca więcej).
 */
export const CATEGORY_SEARCH_TERMS_EN: Record<Category, string> = {
  "AI i Automatyzacja": "agricultural AI automation farm",
  "Rolnictwo Precyzyjne": "precision agriculture telemetry IoT",
  "Inteligentne Maszyny i Drony": "agricultural robotics autonomous tractor drone",
  "Biotechnologia i Nauka": "agricultural biotechnology crop science",
  Agroenergetyka: "agrivoltaics farm biogas renewable energy",
  "Biznes AgTech i Prawo": "agtech funding regulation market",
};

const MAX_RESEARCH_QUERY_LENGTH = 128;

export interface ResearchDeps {
  generate?: GenerateFn;
  model?: string;
  provider?: ResearchProvider;
  /** Dostawca modelu decyzyjnego (dystylacja) — DeepSeek lub rollback Gemini. */
  decisionProvider?: DecisionProvider;
  /** Model dystylacji z AppConfig (zamiast DECISION_MODEL / GEMINI_LITE_MODEL). */
  decisionModel?: string;
  /** Model ścieżki grounding z AppConfig (zamiast GEMINI_PRO_MODEL). */
  geminiModel?: string;
  geminiApiKey?: string;
  deepSeekApiKey?: string;
  deepSeekBaseUrl?: string;
  scrapingAntKey?: string;
  timeoutMs?: number;
  /** Zegar runu (rok w `after:YYYY` nie może być zaszyty na sztywno). */
  now?: () => Date;
  /** Wstrzykiwane w testach. */
  search?: (query: string) => Promise<SearchResult[]>;
  serp?: (query: string) => Promise<SearchResult[]>;
}

export type ResearchOutcome = { status: "ok"; facts: ResearchFact[] } | { status: "error"; error: string };

/**
 * Research: DeepSeek Search + distylacja Flash-Lite (główna ścieżka),
 * fallback SERP (DuckDuckGo przez ScrapingAnt), a przy `gemini` — stary grounding Pro.
 */
export async function researchTopic(input: ResearchInput, deps: ResearchDeps = {}): Promise<ResearchOutcome> {
  const provider = deps.provider ?? (process.env.SEARCH_PROVIDER as ResearchProvider | undefined) ?? "deepseek";
  if (provider === "off") return { status: "ok", facts: [] };
  if (provider === "gemini") return researchWithGemini(input, deps);

  try {
    return { status: "ok", facts: await searchAndDistill(input, deps) };
  } catch (primaryError) {
    try {
      return { status: "ok", facts: await searchAndDistill(input, deps, true) };
    } catch (fallbackError) {
      return {
        status: "error",
        error: `search: ${message(primaryError)} | serp: ${message(fallbackError)}`,
      };
    }
  }
}

/**
 * Dwie krótkie kwerendy: tytuł oraz EN terminy kategorii + encje/liczby z tytułu i początku tekstu.
 * Rok w `after:` liczony z daty runu — research nie może gubić świeżych źródeł po zmianie roku.
 */
export function buildResearchQueries(
  input: Pick<ResearchInput, "title" | "text" | "category">,
  nowDate: Date = new Date()
): string[] {
  const title = truncate(input.title, 120);
  const claimQuery = buildClaimQuery(`${input.title}. ${truncate(input.text, 400)}`);
  const minYear = nowDate.getUTCFullYear() - 1;
  const suffix = ` after:${minYear}`;
  const terms = CATEGORY_SEARCH_TERMS_EN[input.category] ?? input.category;
  const base = truncateAtWord(`${terms} ${claimQuery}`.trim(), MAX_RESEARCH_QUERY_LENGTH - suffix.length);
  const second = `${base || terms}${suffix}`;
  return [title, second].filter((query) => query.trim().length > 3);
}

export function factsFromDistill(facts: DistillFact[], results: SearchResult[]): ResearchFact[] {
  const seen = new Set<string>();
  const output: ResearchFact[] = [];

  for (const fact of facts) {
    const claim = fact.claim.trim().replace(/\s+/g, " ");
    const source = results[fact.source_index];
    if (!source || claim.length < 10) continue;
    if (!/^https?:\/\//i.test(source.url)) continue;

    const key = claim.toLowerCase();
    if (seen.has(key)) continue;

    seen.add(key);
    const sourceTitle = typeof source.title === "string" ? source.title.trim().slice(0, 200) : "";
    output.push({
      claim,
      url: source.url,
      source_type: source.site_name ? `search:${source.site_name}` : "search",
      ...(sourceTitle ? { title: sourceTitle } : {}),
    });
    if (output.length >= MAX_RESEARCH_FACTS) break;
  }

  return output;
}

async function searchAndDistill(input: ResearchInput, deps: ResearchDeps, useSerp = false): Promise<ResearchFact[]> {
  const searches = buildResearchQueries(input, deps.now?.());
  // `timeoutMs` z AppConfig dotyczy wyłącznie LLM — search/SERP trzymają własne krótkie limity (10 s / 15 s).
  const search = useSerp
    ? deps.serp ?? ((query: string) => serpSearch(query, { scrapingAntKey: deps.scrapingAntKey }))
    : deps.search ??
      ((query: string) =>
        deepseekSearch(query, {
          apiKey: deps.deepSeekApiKey,
          baseUrl: deps.deepSeekBaseUrl,
        }));

  const batches = await Promise.allSettled(searches.map((query) => search(query)));
  const fulfilled = batches.flatMap((batch) => (batch.status === "fulfilled" ? batch.value : []));
  if (fulfilled.length === 0) {
    const rejected = batches.find((batch) => batch.status === "rejected");
    if (rejected && rejected.status === "rejected") throw rejected.reason;
    throw new Error("brak wyników wyszukiwania");
  }

  const results = dedupeResults(fulfilled).slice(0, MAX_RESULTS_FOR_DISTILL);
  if (results.length === 0) throw new Error("brak wyników wyszukiwania");

  const provider = deps.decisionProvider ?? decisionProviderFromEnv();
  const generate =
    deps.generate ??
    createDecisionGenerator({
      provider,
      geminiApiKey: deps.geminiApiKey,
      deepSeekApiKey: deps.deepSeekApiKey,
      baseUrl: deps.deepSeekBaseUrl,
      timeoutMs: deps.timeoutMs,
    });
  const model = deps.model ?? deps.decisionModel ?? resolveDecisionModel({ provider });
  const raw = await generate({
    model,
    prompt: buildDistillPrompt(
      results.map((result) => ({
        title: result.title,
        url: result.url,
        summary: result.summary || result.snippet,
        site_name: result.site_name,
        authority: result.authority,
      }))
    ),
    responseSchema: DISTILL_RESPONSE_SCHEMA,
  });

  const parsed = DistillSchema.parse(parseSynthesisJson(raw));
  const facts = factsFromDistill(parsed.facts, results);
  if (facts.length === 0) throw new Error("dystylacja nie zwróciła faktów");
  return facts;
}

/** Stara ścieżka: Gemini Pro + search grounding (rollback przez SEARCH_PROVIDER=gemini). */
async function researchWithGemini(input: ResearchInput, deps: ResearchDeps): Promise<ResearchOutcome> {
  const generate = deps.generate ?? createGenerator(deps.geminiApiKey, { timeoutMs: deps.timeoutMs });
  const model = deps.model ?? deps.geminiModel ?? process.env.GEMINI_PRO_MODEL ?? DEFAULT_EDITOR_MODEL;

  try {
    const raw = await generate({
      model,
      prompt: buildResearchPrompt(input),
      responseSchema: RESEARCH_RESPONSE_SCHEMA,
      search: true,
    });
    return { status: "ok", facts: normalizeFacts(ResearchSchema.parse(parseSynthesisJson(raw)).facts) };
  } catch (error) {
    return { status: "error", error: formatLlmError(error, "Research") };
  }
}

export function normalizeFacts(facts: ResearchFact[]): ResearchFact[] {
  const seen = new Set<string>();
  const result: ResearchFact[] = [];

  for (const fact of facts) {
    const claim = fact.claim.trim().replace(/\s+/g, " ");
    const url = fact.url.trim();
    if (claim.length < 10 || !/^https?:\/\//i.test(url)) continue;

    const key = claim.toLowerCase();
    if (seen.has(key)) continue;

    seen.add(key);
    result.push({ claim, url, source_type: fact.source_type.trim() || "other" });
    if (result.length >= MAX_RESEARCH_FACTS) break;
  }

  return result;
}

function dedupeResults(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>();
  return results
    .filter((result) => {
      if (seen.has(result.url)) return false;
      seen.add(result.url);
      return true;
    })
    .sort((a, b) => b.authority - a.authority || b.rerank_score - a.rerank_score);
}

function truncate(value: string, max: number): string {
  return value.trim().slice(0, max);
}

/** Cięcie na granicy słowa — nie zostawia urwanego tokenu w zapytaniu. */
function truncateAtWord(value: string, max: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  const cut = trimmed.slice(0, max);
  const boundary = cut.lastIndexOf(" ");
  return (boundary > max * 0.5 ? cut.slice(0, boundary) : cut).trim();
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

import type { CandidateScoreInput } from "@kombain/db";
import { slugify } from "@kombain/db/slug";
import { CATEGORIES, TRIAGE_RESPONSE_SCHEMA, TriageBatchSchema, buildTriagePrompt } from "../prompts.js";
import type { TriageCandidateForPrompt } from "../prompts.js";
import {
  createDecisionGenerator,
  decisionProviderFromEnv,
  formatLlmError,
  resolveDecisionModel,
} from "./llm.js";
import type { DecisionProvider, GenerateFn } from "./llm.js";
import { parseSynthesisJson } from "./ingestion.js";

export const DEFAULT_TRIAGE_BATCH_SIZE = 25;
export const DEFAULT_TRIAGE_MIN_SCORE = 4;
const MAX_KNOWN_CLUSTERS = 50;
const MAX_CLUSTER_LENGTH = 120;

export interface TriageCandidateInput {
  id: string;
  originalTitle: string;
  snippet?: string | null;
  pubDate?: Date | string | null;
  sourcePriority?: number;
  language?: string | null;
}

export interface TriageDeps {
  generate?: GenerateFn;
  provider?: DecisionProvider;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  batchSize?: number;
  minScore?: number;
  existingClusters?: string[];
  /** Twardy stop (np. soft deadline runu) — kolejne paczki nie są już wołane. */
  shouldStop?: () => boolean;
}

export interface TriageOutcome {
  scores: CandidateScoreInput[];
  scoredCount: number;
  skippedCount: number;
  missingCount: number;
  clusters: string[];
  errors: string[];
}

/**
 * Triage etapu 1: paczki po `batchSize` kandydatów → ocena redakcyjna (score 1–10),
 * kategoria z enuma i klucz klastra wspólny dla tego samego wydarzenia.
 * Błąd jednej paczki nie przerywa runu — kandydaci zostają w DB w stanie `new`.
 */
export async function triageCandidates(
  candidates: TriageCandidateInput[],
  deps: TriageDeps = {}
): Promise<TriageOutcome> {
  const provider = deps.provider ?? decisionProviderFromEnv();
  const model = deps.model ?? resolveDecisionModel({ provider });
  const generate =
    deps.generate ??
    createDecisionGenerator({
      provider,
      geminiApiKey: deps.apiKey,
      deepSeekApiKey: deps.apiKey,
      baseUrl: deps.baseUrl,
      timeoutMs: deps.timeoutMs,
    });
  const batchSize = clampInt(deps.batchSize, DEFAULT_TRIAGE_BATCH_SIZE, 1, 50);
  const minScore = clampInt(deps.minScore, DEFAULT_TRIAGE_MIN_SCORE, 1, 10);
  const outcome: TriageOutcome = {
    scores: [],
    scoredCount: 0,
    skippedCount: 0,
    missingCount: 0,
    clusters: [],
    errors: [],
  };

  const knownClusters = new Set<string>((deps.existingClusters ?? []).filter((key) => typeof key === "string" && key.trim()));
  const list = Array.isArray(candidates) ? candidates : [];

  for (let offset = 0; offset < list.length; offset += batchSize) {
    if (deps.shouldStop?.()) break;

    const batch = list.slice(offset, offset + batchSize);
    try {
      const raw = await generate({
        model,
        prompt: buildTriagePrompt(batch.map((candidate, index) => toPromptItem(candidate, index)), [...knownClusters]),
        responseSchema: TRIAGE_RESPONSE_SCHEMA,
      });
      const parsed = TriageBatchSchema.parse(parseSynthesisJson(raw));
      const seen = new Set<number>();
      let mapped = 0;

      for (const item of parsed.items) {
        const index = item.index;
        if (!Number.isInteger(index) || index < 0 || index >= batch.length || seen.has(index)) continue;
        seen.add(index);
        mapped += 1;

        const candidate = batch[index]!;
        const clusterKey = normalizeClusterKey(item.cluster_key);
        const status: "scored" | "skipped" = !item.relevant || item.score < minScore ? "skipped" : "scored";

        // Odrzucony kandydat nie może zatruwać listy klastrów kolejnych paczek.
        if (status === "scored" && clusterKey && !knownClusters.has(clusterKey) && knownClusters.size < MAX_KNOWN_CLUSTERS) {
          knownClusters.add(clusterKey);
        }

        outcome.scores.push({
          id: candidate.id,
          score: item.score,
          scoreReason: item.reason || null,
          category: status === "scored" ? normalizeCategory(item.category) : null,
          clusterKey,
          status,
        });
        if (status === "scored") outcome.scoredCount += 1;
        else outcome.skippedCount += 1;
      }

      outcome.missingCount += Math.max(0, batch.length - mapped);
    } catch (error) {
      outcome.errors.push(formatLlmError(error, "triage"));
    }
  }

  outcome.clusters = [...knownClusters];
  return outcome;
}

function toPromptItem(candidate: TriageCandidateInput, index: number): TriageCandidateForPrompt {
  return {
    index,
    title: candidate.originalTitle,
    snippet: candidate.snippet ?? null,
    sourcePriority: candidate.sourcePriority,
    language: candidate.language ?? null,
    pubDate: toIsoString(candidate.pubDate),
  };
}

function toIsoString(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function normalizeClusterKey(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const slug = slugify(raw, MAX_CLUSTER_LENGTH).slice(0, MAX_CLUSTER_LENGTH);
  return slug ? slug : null;
}

function normalizeCategory(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  return (CATEGORIES as readonly string[]).includes(raw) ? raw : null;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

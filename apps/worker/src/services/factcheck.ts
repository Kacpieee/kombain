import { JudgeSchema, R3Schema, buildJudgePrompt, buildR3Prompt } from "../prompts.js";
import type { EvidenceItem, R2Atom, R3Result } from "../prompts.js";
import { DEFAULT_EDITOR_MODEL, decisionProviderFromEnv, formatLlmError, resolveDecisionModel } from "./llm.js";
import type { DecisionProvider, GenerateFn } from "./llm.js";
import { parseSynthesisJson } from "./ingestion.js";
import { deepseekFetch, deepseekSearch, serpSearch } from "./search/deepseek.js";
import type { SearchResult } from "./search/deepseek.js";
import {
  buildVerifyQuery,
  extractClaimEntities,
  isAcronym,
  significantWords,
  stem,
} from "./search/query.js";
import type { ClaimEntities } from "./search/query.js";

export { buildClaimQuery, buildVerifyQuery, extractClaimEntities } from "./search/query.js";

export const R3_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    results: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          claim: { type: "STRING" },
          verdict: { type: "STRING", enum: ["confirmed", "refuted", "uncertain"] },
          evidence_url: { type: "STRING" },
        },
        required: ["claim", "verdict", "evidence_url"],
      },
    },
  },
  required: ["results"],
} as const;

const JUDGE_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    results: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          claim: { type: "STRING" },
          verdict: { type: "STRING", enum: ["confirmed", "refuted", "uncertain"] },
          source_index: { type: "INTEGER", nullable: true },
        },
        required: ["claim", "verdict", "source_index"],
      },
    },
  },
  required: ["results"],
} as const;

export type VerifyProvider = "deepseek" | "gemini";

export type VerifyReason =
  | "confirmed"
  | "refuted"
  | "no_evidence"
  | "judge_uncertain"
  | "search_error"
  | "max_atoms_cap";

export type FactcheckVerdict = R3Result["results"][number] & {
  reason?: VerifyReason;
  /** Tytuł strony-dowodu (źródło dla `articles.external_refs`). */
  evidence_title?: string;
};

export interface FactcheckResult {
  results: FactcheckVerdict[];
}

export interface VerifyStats {
  searches: number;
  serp: number;
  fetches: number;
  confirmed: number;
  refuted: number;
  uncertain: number;
}

export interface FactcheckDeps {
  /** Generator Gemini (R3 rollback z groundingiem). */
  generate: GenerateFn;
  /** Generator sędziego R3 (DeepSeek); brak = `generate`. */
  judgeGenerate?: GenerateFn;
  /** Model ścieżki gemini (grounding); domyślnie GEMINI_PRO_MODEL. */
  model?: string;
  /** Model sędziego DeepSeek; domyślnie DECISION_MODEL. */
  judgeModel?: string;
  provider?: VerifyProvider;
  verifyProvider?: VerifyProvider;
  decisionProvider?: DecisionProvider;
  geminiApiKey?: string;
  deepSeekApiKey?: string;
  deepSeekBaseUrl?: string;
  scrapingAntKey?: string;
  /** Wstrzykiwane w testach. */
  search?: (query: string) => Promise<SearchResult[]>;
  serp?: (query: string) => Promise<SearchResult[]>;
  fetchPage?: (url: string) => Promise<string>;
  maxAtoms?: number;
}

export type FactcheckErrorCode = "search_error" | "llm_error";

export type FactcheckOutcome =
  | { status: "ok"; result: FactcheckResult; stats?: VerifyStats }
  | { status: "error"; code: FactcheckErrorCode; error: string; stats?: VerifyStats };

const DEFAULT_MAX_ATOMS = 8;

/** R3: weryfikacja atomów `external`. DeepSeek Search+Fetch+Flash-Lite (domyślnie) albo Gemini grounding. */
export async function verifyExternalAtoms(atoms: R2Atom[], deps: FactcheckDeps): Promise<FactcheckOutcome> {
  if (atoms.length === 0) return { status: "ok", result: { results: [] }, stats: emptyStats() };

  const provider = deps.verifyProvider ?? deps.provider ?? (process.env.VERIFY_PROVIDER as VerifyProvider | undefined) ?? "deepseek";
  if (provider === "gemini") return verifyWithGemini(atoms, deps);
  return verifyWithSearch(atoms, deps);
}

/** Dowód pasuje, gdy zawiera liczbę/rok/cytat z claimu, akronim lub ≥2 nazwy własne albo ≥2 wspólne rdzenie słów. */
export function isRelevantEvidence(claim: string, evidence: EvidenceItem): boolean {
  const text = `${evidence.title} ${evidence.summary}`.toLowerCase();
  const entities = extractClaimEntities(claim);

  if (entities.quoted.some((quoted) => text.includes(quoted.toLowerCase()))) return true;
  // Ten sam fakt liczbowy zapisany po angielsku („250 mln USD” ↔ „$250 million”, „3,5%” ↔ „3.5 percent”).
  if (entities.numeric.some((numeric) => numericEvidenceMatches(numeric, text, entities))) return true;

  const properHits = entities.proper.filter((proper) => text.includes(proper.toLowerCase()));
  if (properHits.length >= 2) return true;
  if (properHits.some(isAcronym)) return true;

  const claimStems = new Set(significantWords(claim).map(stem));
  const evidenceStems = new Set(significantWords(`${evidence.title} ${evidence.summary}`).map(stem));
  let shared = 0;
  for (const word of claimStems) if (evidenceStems.has(word)) shared += 1;
  return shared >= 2;
}

async function verifyWithSearch(atoms: R2Atom[], deps: FactcheckDeps): Promise<FactcheckOutcome> {
  const maxAtoms = deps.maxAtoms ?? parseMaxAtoms(process.env.VERIFY_MAX_ATOMS);
  const judgeGenerate = deps.judgeGenerate ?? deps.generate;
  const model = deps.judgeModel ?? resolveDecisionModel({ provider: deps.decisionProvider ?? decisionProviderFromEnv() });
  // Search/Fetch/SERP trzymają własne krótkie timeouty (10 s / 15 s) — LLM_TIMEOUT_MS ich nie nadpisuje.
  const search =
    deps.search ??
    ((query: string) => deepseekSearch(query, { apiKey: deps.deepSeekApiKey, baseUrl: deps.deepSeekBaseUrl }));
  const serp = deps.serp ?? ((query: string) => serpSearch(query, { scrapingAntKey: deps.scrapingAntKey }));
  const fetchPage =
    deps.fetchPage ??
    ((url: string) => deepseekFetch(url, { apiKey: deps.deepSeekApiKey, baseUrl: deps.deepSeekBaseUrl }));

  const results: FactcheckVerdict[] = [];
  const stats = emptyStats();

  for (const [index, atom] of atoms.entries()) {
    if (index >= maxAtoms) {
      stats.uncertain += 1;
      results.push({ claim: atom.text, verdict: "uncertain", evidence_url: "", reason: "max_atoms_cap" });
      continue;
    }

    const query = buildVerifyQuery(atom.text);

    let raw: EvidenceItem[] = [];
    let primaryFailed = false;
    try {
      stats.searches += 1;
      raw = pickEvidence(await search(query));
    } catch {
      // DeepSeek padł — spróbujemy SERP niżej.
      primaryFailed = true;
    }

    if (raw.length > 0) await fillEvidence(atom.text, raw, fetchPage, stats);

    let relevant = raw
      .filter((evidence) => evidence.summary.trim().length > 0)
      .filter((evidence) => isRelevantEvidence(atom.text, evidence));

    // SERP to wyłącznie fallback awaryjny: brak trafień przy zdrowej odpowiedzi DeepSeek NIE woła SERP.
    if (relevant.length === 0 && primaryFailed) {
      try {
        stats.serp += 1;
        const serpRaw = pickEvidence(await serp(query));
        if (serpRaw.length > 0) await fillEvidence(atom.text, serpRaw, fetchPage, stats);
        relevant = serpRaw
          .filter((evidence) => evidence.summary.trim().length > 0)
          .filter((evidence) => isRelevantEvidence(atom.text, evidence));
      } catch (error) {
        return { status: "error", code: "search_error", error: `verify: ${message(error)}`, stats };
      }
    }

    if (relevant.length === 0) {
      stats.uncertain += 1;
      results.push({
        claim: atom.text,
        verdict: "uncertain",
        evidence_url: "",
        reason: primaryFailed ? "search_error" : "no_evidence",
      });
      continue;
    }

    try {
      const judge = await judgeGenerate({
        model,
        prompt: buildJudgePrompt([atom.text], relevant),
        responseSchema: JUDGE_RESPONSE_SCHEMA,
      });
      const judged = JudgeSchema.parse(parseSynthesisJson(judge)).results[0];
      const verdict = reconcile(atom.text, judged, relevant);
      if (verdict.verdict === "confirmed") stats.confirmed += 1;
      else if (verdict.verdict === "refuted") stats.refuted += 1;
      else stats.uncertain += 1;
      results.push(verdict);
    } catch (error) {
      return { status: "error", code: "llm_error", error: formatLlmError(error, "R3"), stats };
    }
  }

  return { status: "ok", result: { results }, stats };
}

async function fillEvidence(
  claim: string,
  evidence: EvidenceItem[],
  fetchPage: (url: string) => Promise<string>,
  stats: VerifyStats
): Promise<void> {
  if (evidence.length === 0) return;

  const emptyIndex = evidence.findIndex((item) => item.summary.trim().length === 0);
  const index = emptyIndex >= 0 ? emptyIndex : needsFetch(claim, evidence) ? 0 : -1;
  if (index < 0) return;

  try {
    const content = await fetchPage(evidence[index]!.url);
    stats.fetches += 1;
    evidence[index] = { ...evidence[index]!, summary: content.slice(0, 1200) };
  } catch {
    // brak treści — zostają summary
  }
}

function needsFetch(claim: string, evidence: EvidenceItem[]): boolean {
  if (evidence.every((item) => item.summary.trim().length === 0)) return true;
  const digits = extractClaimEntities(claim).numeric;
  if (digits.length === 0) return false;
  const top = `${evidence[0]!.title} ${evidence[0]!.summary}`.toLowerCase();
  return !digits.some((digit) => top.includes(digit.toLowerCase()));
}

type NumericUnitFamily = "million" | "billion" | "thousand" | "percent" | "hectare" | "usd" | "eur";

/** Rodziny jednostek PL/EN — mała liczba bez pasującej jednostki w dowodzie nie może dać trafienia. */
const NUMERIC_UNIT_FAMILIES: Array<[NumericUnitFamily, RegExp]> = [
  ["million", /\b(?:mln|million|millions)\b|(?:^|[^\d])\d+\s?m\b/i],
  ["billion", /\b(?:mld|billion|billions)\b|(?:^|[^\d])\d+\s?b\b/i],
  ["thousand", /\b(?:tys|thousand|thousands)\b|(?:^|[^\d])\d+\s?k\b/i],
  ["percent", /%|\b(?:percent|procent)\b/i],
  ["hectare", /\b(?:ha|hectares?|hektar\w*)\b/i],
  ["usd", /\$|\b(?:usd|dollars?)\b/i],
  ["eur", /€|\b(?:eur|euros?)\b/i],
];

/**
 * Liczba z claimu vs dowód. Duże liczby (rok, ≥3 cyfry całkowite, ułamek) decydują same,
 * a małe („2 mln USD”, „3%”, „5 ha”) wymagają w dowodzie tej samej rodziny jednostki
 * albo nazwy własnej/akronimu z claimu — inaczej goła cyfra dawałaby fałszywe trafienie.
 */
function numericEvidenceMatches(numeric: string, evidenceText: string, entities: ClaimEntities): boolean {
  const needle = numeric.trim().toLowerCase();
  if (!needle) return false;

  const core = extractNumericCore(needle);
  if (!core) return evidenceText.includes(needle);

  const large = core.fractional || core.digits.length >= 3 || /^(?:19|20)\d{2}$/.test(core.digits);
  const matchesCore = numericCoreMatches(core, evidenceText);
  if (large) return evidenceText.includes(needle) || matchesCore;

  if (!matchesCore && !evidenceText.includes(needle)) return false;
  if (entities.proper.some((proper) => evidenceText.includes(proper.toLowerCase()))) return true;

  const family = numericUnitFamily(needle);
  return family !== null && evidenceHasUnitFamily(evidenceText, family);
}

function numericUnitFamily(value: string): NumericUnitFamily | null {
  for (const [family, pattern] of NUMERIC_UNIT_FAMILIES) {
    if (pattern.test(value)) return family;
  }
  return null;
}

function evidenceHasUnitFamily(evidenceText: string, family: NumericUnitFamily): boolean {
  const entry = NUMERIC_UNIT_FAMILIES.find(([name]) => name === family);
  return entry ? entry[1].test(evidenceText) : false;
}

/** Separator tysięcy dopuszczony w dowodzie w każdym miejscu grupy („1500” ↔ „1,500” ↔ „1 500”). */
function groupedDigitsPattern(digits: string): string {
  const groups: string[] = [];
  let rest = digits;
  while (rest.length > 3) {
    groups.unshift(rest.slice(-3));
    rest = rest.slice(0, -3);
  }
  groups.unshift(rest);
  return groups.join("[.,\\s]?");
}

function numericCoreMatches(core: { digits: string; fractional: boolean }, evidenceText: string): boolean {
  const pattern = core.fractional
    ? new RegExp(`(^|[^\\d])${core.digits.replace(".", "[.,]")}(?![\\d])`)
    : new RegExp(`(^|[^\\d])${groupedDigitsPattern(core.digits)}(?![\\d])`);
  return pattern.test(evidenceText);
}

/**
 * Rdzeń liczby: separatory tysięcy („250,000”, „1 500”, „1.500.000”, „1,500,000”) → pełna liczba
 * całkowita, a prawdziwe ułamki („3,5”, „12.75”, „0,25”) → `digits` z kropką i `fractional: true`.
 */
function extractNumericCore(value: string): { digits: string; fractional: boolean } | null {
  const raw = /(\d[\d.,\s]*\d|\d)/.exec(value)?.[1] ?? "";
  const cleaned = raw.replace(/^[.,\s]+|[.,\s]+$/g, "");
  if (!cleaned) return null;

  const groups = cleaned.split(/[.,\s]+/).filter(Boolean);
  if (groups.length === 0) return null;
  if (groups.length === 1) return { digits: groups[0]!, fractional: false };

  const tail = groups.slice(1);
  // Pierwsza grupa 1–3 cyfr bez wiodącego zera i każda kolejna dokładnie 3 cyfry → separator tysięcy, nie ułamek.
  if (/^[1-9]\d{0,2}$/.test(groups[0]!) && tail.every((group) => group.length === 3)) {
    return { digits: groups.join(""), fractional: false };
  }
  if (groups.length === 2) return { digits: `${groups[0]}.${groups[1]}`, fractional: true };
  return { digits: groups.join(""), fractional: false };
}

function parseMaxAtoms(raw: string | undefined): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_MAX_ATOMS;
  return Math.min(parsed, 20);
}

function pickEvidence(results: SearchResult[]): EvidenceItem[] {
  return [...results]
    .sort((a, b) => b.authority - a.authority || b.rerank_score - a.rerank_score)
    .slice(0, 5)
    .map((result) => ({
      title: result.title,
      url: result.url,
      summary: result.summary || result.snippet,
      authority: result.authority,
    }));
}

function reconcile(
  claim: string,
  judged: { verdict: "confirmed" | "refuted" | "uncertain"; source_index: number | null } | undefined,
  evidence: EvidenceItem[]
): FactcheckVerdict {
  if (!judged || judged.verdict === "uncertain" || judged.source_index === null) {
    return { claim, verdict: "uncertain", evidence_url: "", reason: "judge_uncertain" };
  }

  const source = evidence[judged.source_index];
  if (!source || !/^https?:\/\//i.test(source.url) || source.summary.trim().length === 0) {
    return { claim, verdict: "uncertain", evidence_url: "", reason: "judge_uncertain" };
  }
  const title = source.title.trim().slice(0, 160);
  return {
    claim,
    verdict: judged.verdict,
    evidence_url: source.url,
    reason: judged.verdict,
    ...(judged.verdict === "confirmed" && title ? { evidence_title: title } : {}),
  };
}

async function verifyWithGemini(atoms: R2Atom[], deps: FactcheckDeps): Promise<FactcheckOutcome> {
  const stats = emptyStats();
  try {
    const raw = await deps.generate({
      model: deps.model ?? process.env.GEMINI_PRO_MODEL ?? DEFAULT_EDITOR_MODEL,
      prompt: buildR3Prompt(atoms),
      responseSchema: R3_RESPONSE_SCHEMA,
      search: true,
    });
    const result = R3Schema.parse(parseSynthesisJson(raw));
    for (const item of result.results) {
      if (item.verdict === "confirmed") stats.confirmed += 1;
      else if (item.verdict === "refuted") stats.refuted += 1;
      else stats.uncertain += 1;
    }
    return { status: "ok", result, stats };
  } catch (error) {
    return { status: "error", code: "llm_error", error: formatLlmError(error, "R3"), stats };
  }
}

function emptyStats(): VerifyStats {
  return { searches: 0, serp: 0, fetches: 0, confirmed: 0, refuted: 0, uncertain: 0 };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

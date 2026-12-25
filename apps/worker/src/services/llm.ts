import type { Schema } from "@google/genai";
import { ZodError } from "zod";
import { CATEGORIES, EditorSchema, GatekeeperSchema, buildEditorPrompt, buildGatekeeperPrompt } from "../prompts.js";
import type {
  EditorOut,
  EditorPromptInput,
  GatekeeperDecision,
  GatekeeperPromptInput,
} from "../prompts.js";
import { parseSynthesisJson } from "./ingestion.js";
import { slugify } from "./ingestion.js";

export const DEFAULT_DECISION_PROVIDER = "deepseek";
export const DEFAULT_DECISION_MODEL = "deepseek-flash";
export const DEFAULT_GEMINI_LITE_MODEL = "gemini-3.1-flash-lite";
export const DEFAULT_GATEKEEPER_MODEL = DEFAULT_DECISION_MODEL;
export const DEFAULT_EDITOR_MODEL = "gemini-4-hydrogen";
export const DEFAULT_LLM_TIMEOUT_MS = 90_000;

/** Model decyzyjny (Bramkarz, dystylacja researchu, sędzia R3) — DeepSeek albo rollback Gemini. */
export type DecisionProvider = "deepseek" | "gemini";

/** JSON Schema dla Gemini Structured Outputs — 1:1 z GatekeeperSchema (Zod waliduje odpowiedź). */
export const GATEKEEPER_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    is_duplicate: {
      type: "BOOLEAN",
      description: "True, jeśli ten sam podmiot i technologia istnieją w bazie wiedzy z 30 dni.",
    },
    is_relevant: {
      type: "BOOLEAN",
      description: "True tylko dla twardego AgTech (AI, IoT, autonomia, drony, robotyka, biotech, agroenergetyka).",
    },
    reason: { type: "STRING", description: "Krótkie uzasadnienie decyzji." },
    category: {
      type: "STRING",
      enum: [...CATEGORIES],
      description: "Dokładna nazwa kategorii ze sztywnej listy sześciu działów.",
    },
  },
  required: ["is_duplicate", "is_relevant", "reason", "category"],
} as const;

export type GenerateFn = (input: {
  model: string;
  prompt: string;
  responseSchema?: unknown;
  search?: boolean;
}) => Promise<string>;

export interface GatekeeperDeps {
  generate?: GenerateFn;
  model?: string;
  /** Klucz Gemini (rollback `DECISION_PROVIDER=gemini`). */
  apiKey?: string;
  provider?: DecisionProvider;
  deepSeekApiKey?: string;
  deepSeekBaseUrl?: string;
  timeoutMs?: number;
}

export interface EditorDeps {
  generate?: GenerateFn;
  model?: string;
  apiKey?: string;
  timeoutMs?: number;
}

export type EditorOutcome = { status: "ok"; article: EditorOut } | { status: "error"; error: string };

export type GatekeeperOutcome =
  | { status: "accepted"; decision: GatekeeperDecision }
  | { status: "rejected"; reason: string; decision: GatekeeperDecision }
  | { status: "error"; error: string };

/**
 * Bramkarz (Dokumentacja §4 KROK 3): dedup semantyczny + hard filter + kategoria.
 * Błąd modelu lub kategoria spoza enuma = `error` (blokada persist, nie `rejected`).
 */
export async function classifyArticle(
  input: GatekeeperPromptInput,
  deps: GatekeeperDeps = {}
): Promise<GatekeeperOutcome> {
  const provider = deps.provider ?? decisionProviderFromEnv();
  const model = deps.model ?? resolveDecisionModel({ provider });
  const generate =
    deps.generate ??
    createDecisionGenerator({
      provider,
      geminiApiKey: deps.apiKey,
      deepSeekApiKey: deps.deepSeekApiKey,
      baseUrl: deps.deepSeekBaseUrl,
      timeoutMs: deps.timeoutMs,
    });

  try {
    const raw = await generate({
      model,
      prompt: buildGatekeeperPrompt(input),
      responseSchema: GATEKEEPER_RESPONSE_SCHEMA,
    });
    const decision = GatekeeperSchema.parse(parseSynthesisJson(raw));

    if (decision.is_duplicate || !decision.is_relevant) {
      return { status: "rejected", reason: decision.reason, decision };
    }
    return { status: "accepted", decision };
  } catch (error) {
    return { status: "error", error: formatLlmError(error) };
  }
}

export const EDITOR_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    title: { type: "STRING" },
    content_html: { type: "STRING" },
    tldr: { type: "ARRAY", items: { type: "STRING" } },
    tags: { type: "ARRAY", items: { type: "STRING" } },
    tech_summary: {
      type: "OBJECT",
      properties: {
        podmiot: { type: "STRING" },
        technologia: { type: "STRING" },
        cel_wdrozenia: { type: "STRING" },
      },
      required: ["podmiot", "technologia", "cel_wdrozenia"],
    },
    slug: { type: "STRING" },
    external_refs: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          claim: { type: "STRING" },
          type: { type: "STRING", enum: ["external", "supported"] },
          source: { type: "STRING" },
        },
        required: ["claim", "type", "source"],
      },
    },
    needs_real_photo: { type: "BOOLEAN" },
  },
  required: ["title", "content_html", "tldr", "tags", "tech_summary", "slug", "external_refs", "needs_real_photo"],
} as const;

/** Redaktor (Dokumentacja §4 KROK 4): 1 szablon × persona działu, walidacja Zod, normalizacja metadanych. */
export async function synthesizeArticle(input: EditorPromptInput, deps: EditorDeps = {}): Promise<EditorOutcome> {
  const apiKey = deps.apiKey ?? process.env.GEMINI_API_KEY ?? "";
  const model = deps.model ?? process.env.GEMINI_PRO_MODEL ?? DEFAULT_EDITOR_MODEL;
  const generate = deps.generate ?? createGenerator(apiKey, { timeoutMs: deps.timeoutMs });

  try {
    const raw = await generate({
      model,
      prompt: buildEditorPrompt(input),
      responseSchema: EDITOR_RESPONSE_SCHEMA,
    });
    const parsed = EditorSchema.parse(parseSynthesisJson(raw));
    return { status: "ok", article: EditorSchema.parse(normalizeEditorOutput(parsed)) };
  } catch (error) {
    return { status: "error", error: formatLlmError(error) };
  }
}

export function normalizeEditorOutput(article: EditorOut): EditorOut {
  const tags = [...new Set(article.tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean))].slice(0, 4);
  const title = article.title.trim();
  const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(article.slug) ? article.slug : slugify(title);

  return {
    ...article,
    title,
    slug,
    tags,
    tldr: article.tldr.map((item) => item.trim()).filter(Boolean),
    tech_summary: {
      podmiot: article.tech_summary.podmiot.trim(),
      technologia: article.tech_summary.technologia.trim(),
      cel_wdrozenia: article.tech_summary.cel_wdrozenia.trim(),
    },
    external_refs: article.external_refs
      .map((ref) => ({ claim: ref.claim.trim(), type: ref.type, source: ref.source.trim() }))
      .filter((ref) => ref.claim.length > 0),
    needs_real_photo: article.needs_real_photo ?? false,
  };
}

export interface GeneratorOptions {
  timeoutMs?: number;
  /** Wstrzykiwane w testach: jedno wywołanie Gemini z gotowym `abortSignal`. */
  callContent?: (request: GeminiRequest, signal: AbortSignal) => Promise<string>;
}

export interface GeminiRequest {
  model: string;
  prompt: string;
  responseSchema?: unknown;
  search?: boolean;
}

function defaultGenerate(apiKey: string, options: GeneratorOptions = {}): GenerateFn {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;

  return async ({ model, prompt, responseSchema, search }) => {
    if (!apiKey) throw new Error("Brak GEMINI_API_KEY");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const text = await (options.callContent ?? ((request, signal) => callGemini(apiKey, request, signal)))(
        { model, prompt, responseSchema, search },
        controller.signal
      );
      if (!text) throw new Error("Pusta odpowiedź modelu (brak text)");
      return text;
    } catch (error) {
      // Timeout = przerwany sygnał bez odpowiedzi modelu; komunikat musi wskazywać limit czasu.
      if (controller.signal.aborted) throw new Error(`Gemini LLM timeout (${timeoutMs}ms)`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
}

async function callGemini(apiKey: string, request: GeminiRequest, signal: AbortSignal): Promise<string> {
  const { GoogleGenAI } = await import("@google/genai");
  const ai = new GoogleGenAI({ apiKey });
  const response = await ai.models.generateContent({
    model: request.model,
    contents: request.prompt,
    config: {
      responseMimeType: "application/json",
      responseSchema: request.responseSchema as Schema | undefined,
      temperature: 0,
      abortSignal: signal,
      ...(request.search ? { tools: [{ googleSearch: {} }] } : {}),
    },
  });
  if (String(response.candidates?.[0]?.finishReason ?? "") === "MAX_TOKENS") {
    throw new NonRetryableLlmError("Gemini LLM: odpowiedź obcięta (finishReason=MAX_TOKENS)");
  }
  return response.text ?? "";
}

export function createGenerator(
  apiKey: string = process.env.GEMINI_API_KEY ?? "",
  options: GeneratorOptions = {}
): GenerateFn {
  return defaultGenerate(apiKey, options);
}

export interface DeepSeekGeneratorOptions {
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  retryDelayMs?: number;
  fetchImpl?: typeof fetch;
}

/** Błąd bez retry (HTTP 4xx, obcięta/pusta odpowiedź) — nie mylić z błędem przejściowym sieci. */
export class NonRetryableLlmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NonRetryableLlmError";
  }
}

const DEEPSEEK_SYSTEM_PROMPT =
  "Odpowiadasz wyłącznie poprawnym obiektem JSON zgodnym z instrukcją w komunikacie użytkownika.";

/**
 * Model decyzyjny przez DeepSeek (`POST /v1/chat/completions`, `response_format: json_object`).
 * Bez `responseSchema` — DeepSeek nie zna formatu Gemini Schema. 1 retry tylko dla błędów przejściowych.
 */
export function createDeepSeekGenerator(options: DeepSeekGeneratorOptions = {}): GenerateFn {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
  const retryDelayMs = options.retryDelayMs ?? 500;

  return async ({ model, prompt }) => {
    const apiKey = options.apiKey ?? process.env.DEEPSEEK_API_KEY ?? "";
    if (!apiKey) throw new Error("Brak DEEPSEEK_API_KEY");

    const baseUrl = (options.baseUrl ?? process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com").replace(
      /\/$/,
      ""
    );
    const fetchImpl = options.fetchImpl ?? fetch;
    const body = JSON.stringify({
      model: model || DEFAULT_DECISION_MODEL,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: DEEPSEEK_SYSTEM_PROMPT },
        { role: "user", content: prompt },
      ],
    });

    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;

      try {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);

        const response = await fetchImpl(`${baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body,
          signal: controller.signal,
        });

        if (response.status === 408 || response.status === 429 || response.status >= 500) {
          if (attempt === 0) {
            await delay(retryDelayMs);
            continue;
          }
          throw new NonRetryableLlmError(`DeepSeek LLM: HTTP ${response.status}`);
        }
        if (!response.ok) throw new NonRetryableLlmError(`DeepSeek LLM: HTTP ${response.status}`);

        // Odczyt body w tym samym try/finally: zwis przy pobieraniu body przerywa ten sam timeout.
        const payload = (await response.json()) as {
          choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }>;
        };
        const choice = Array.isArray(payload.choices) ? payload.choices[0] : undefined;

        if (choice?.finish_reason === "length") {
          throw new NonRetryableLlmError("DeepSeek LLM: odpowiedź obcięta (finish_reason=length)");
        }
        const content = choice?.message?.content;
        if (typeof content !== "string" || content.trim().length === 0) {
          throw new NonRetryableLlmError("DeepSeek LLM: pusta odpowiedź (brak choices[0].message.content)");
        }
        return content;
      } catch (error) {
        if (timedOut) throw new Error(`DeepSeek LLM timeout (${timeoutMs}ms)`);
        if (error instanceof NonRetryableLlmError) throw error;
        if (attempt === 0) {
          await delay(retryDelayMs);
          continue;
        }
        throw new Error(`DeepSeek LLM: ${redact(message(error), apiKey)}`);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    throw new Error("DeepSeek LLM: wyczerpano próby");
  };
}

export interface DecisionGeneratorOptions extends DeepSeekGeneratorOptions {
  provider?: DecisionProvider;
  geminiApiKey?: string;
  deepSeekApiKey?: string;
  /** Wstrzykiwane w testach: wywołanie Gemini dla rollbacku (zero realnej sieci). */
  callContent?: (request: GeminiRequest, signal: AbortSignal) => Promise<string>;
}

/** Wybór dostawcy modelu decyzyjnego: DeepSeek (domyślnie) albo rollback Gemini Lite. */
export function createDecisionGenerator(options: DecisionGeneratorOptions = {}): GenerateFn {
  const provider = options.provider ?? decisionProviderFromEnv();
  if (provider === "gemini") {
    return createGenerator(options.geminiApiKey, { timeoutMs: options.timeoutMs, callContent: options.callContent });
  }
  return createDeepSeekGenerator({
    apiKey: options.deepSeekApiKey ?? options.apiKey,
    baseUrl: options.baseUrl,
    timeoutMs: options.timeoutMs,
    retryDelayMs: options.retryDelayMs,
    fetchImpl: options.fetchImpl,
  });
}

export function resolveDecisionModel(
  options: { provider?: DecisionProvider; decisionModel?: string; geminiLiteModel?: string } = {}
): string {
  const provider = options.provider ?? decisionProviderFromEnv();
  if (provider === "gemini") {
    return options.geminiLiteModel ?? process.env.GEMINI_LITE_MODEL ?? DEFAULT_GEMINI_LITE_MODEL;
  }
  return options.decisionModel ?? process.env.DECISION_MODEL ?? DEFAULT_DECISION_MODEL;
}

export function decisionProviderFromEnv(env: NodeJS.ProcessEnv = process.env): DecisionProvider {
  return env.DECISION_PROVIDER === "gemini" ? "gemini" : DEFAULT_DECISION_PROVIDER;
}

export function formatLlmError(error: unknown, label = "Bramkarza"): string {
  if (error instanceof ZodError) {
    const issues = error.issues.map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`).join("; ");
    return `Walidacja odpowiedzi ${label}: ${issues}`;
  }
  return error instanceof Error ? error.message : String(error);
}

// Strażnicy typów dla calle LLM (runtime woła @google/genai; tu parsing/walidacja, testowalne bez API).
export function validateGate(raw: unknown): GatekeeperDecision {
  return GatekeeperSchema.parse(raw);
}

export function validateEditor(rawText: string): EditorOut {
  return EditorSchema.parse(parseSynthesisJson(rawText));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Klucz API nigdy nie może wyciec w komunikacie błędu (log JSONL trafia do Telegrama). */
function redact(text: string, secret: string): string {
  return secret ? text.split(secret).join("[redacted]") : text;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

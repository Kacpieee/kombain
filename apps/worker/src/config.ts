import { z } from "zod";
import { DEFAULT_PUBLIC_SITE_URL } from "./services/cf-cache.js";
import { DEFAULT_DECISION_MODEL } from "./services/llm.js";
import {
  DEFAULT_ARTICLE_IMAGES_MAX,
  DEFAULT_ARTICLE_IMAGES_MIN,
  DEFAULT_FAL_IMAGE_MODEL,
  DEFAULT_GEMINI_IMAGE_MODEL,
  DEFAULT_IMAGE_PROVIDER,
  DEFAULT_IMAGE_TIMEOUT_MS,
} from "./services/media.js";

const optionalHeaderSecret = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z
    .string()
    .trim()
    .min(1)
    .refine((val) => !/[\r\n]/.test(val), {
      message: "Wartość nagłówka nie może zawierać znaków CR/LF",
    })
    .optional()
);

const optionalWebhookUrl = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z
    .string()
    .trim()
    .superRefine((raw, ctx) => {
      let parsed: URL;
      try {
        parsed = new URL(raw);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "COMPLETION_WEBHOOK_URL musi być poprawnym adresem URL",
        });
        return;
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "COMPLETION_WEBHOOK_URL musi używać protokołu http lub https",
        });
        return;
      }
      if (parsed.username !== "" || parsed.password !== "") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "COMPLETION_WEBHOOK_URL nie może zawierać danych uwierzytelniających (Basic Auth)",
        });
      }
    })
    .optional()
);

const envSchema = z.object({
  DIRECT_DATABASE_URL: z.string().min(1),
  GEMINI_API_KEY: z.string().min(1),
  GEMINI_LITE_MODEL: z.string().default("gemini-3.1-flash-lite"),
  GEMINI_PRO_MODEL: z.string().default("gemini-4-hydrogen"),
  DECISION_PROVIDER: z.enum(["deepseek", "gemini"]).default("deepseek"),
  DECISION_MODEL: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().trim().min(1).default(DEFAULT_DECISION_MODEL)
  ),
  LLM_TIMEOUT_MS: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(10_000).max(300_000).default(90_000)
  ),
  MAX_INPUT_CHARS: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(2_000).max(100_000).default(20_000)
  ),
  HISTORY_30D_LIMIT: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(1).max(500).default(100)
  ),
  SCRAPINGANT_API_KEY: z.string().optional(),
  DEEPSEEK_API_KEY: z.string().optional(),
  DEEPSEEK_BASE_URL: z.string().default("https://api.deepseek.com"),
  SEARCH_PROVIDER: z.enum(["deepseek", "gemini", "off"]).default("deepseek"),
  VERIFY_PROVIDER: z.enum(["deepseek", "gemini"]).default("deepseek"),
  VERIFY_MAX_ATOMS: z.coerce.number().int().min(1).max(20).catch(8),
  REPAIR_MAX_ATTEMPTS: z.preprocess(
    (value) => (value === "" ? 1 : value),
    z.coerce.number().int().min(0).max(2).default(1)
  ),
  MAX_PUBLISHED_PER_RUN: z.coerce.number().int().min(1).max(2).default(2),
  MAX_LINKS_PER_SOURCE: z.coerce.number().int().min(1).max(15).default(15),
  MAX_PROCESSED_PER_RUN: z.coerce.number().int().min(1).max(20).default(10),
  FETCH_CONCURRENCY: z.coerce.number().int().min(1).max(5).default(5),
  RUN_TIMEOUT_MS: z.coerce.number().int().min(60_000).default(1_500_000),
  // Etap 1 (F4): kolejka kandydatów + auto-pauza źródeł + limiter ScrapingAnt.
  MAX_PUBLISHED_PER_DAY: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(1).max(10).default(3)
  ),
  SOURCE_AUTO_PAUSE_AFTER: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(0).max(50).default(5)
  ),
  SCRAPINGANT_CONCURRENCY: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(1).max(2).default(1)
  ),
  TRIAGE_BATCH_SIZE: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(5).max(50).default(25)
  ),
  TRIAGE_MAX_PER_RUN: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(10).max(500).default(150)
  ),
  TRIAGE_MIN_SCORE: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(1).max(10).default(4)
  ),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHAT_ID: z.string().optional(),
  HEALTHCHECKS_PING_URL: z.string().optional(),
  // Opcjonalny completion webhook (np. ZeroClaw: POST /sop/kombain-done) — wyłącznie z env.
  COMPLETION_WEBHOOK_URL: optionalWebhookUrl,
  COMPLETION_WEBHOOK_SECRET: optionalHeaderSecret,
  COMPLETION_WEBHOOK_BEARER_TOKEN: optionalHeaderSecret,
  // Okładki: wyłącznie generowane przez AI (gemini/fal) albo grafika domyślna kategorii (off).
  IMAGE_PROVIDER: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.enum(["gemini", "fal", "off"]).default(DEFAULT_IMAGE_PROVIDER)
  ),
  IMAGE_MODEL: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().trim().min(1).default(DEFAULT_GEMINI_IMAGE_MODEL)
  ),
  FAL_API_KEY: z.string().optional(),
  FAL_IMAGE_MODEL: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().trim().min(1).default(DEFAULT_FAL_IMAGE_MODEL)
  ),
  IMAGE_TIMEOUT_MS: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(10_000).max(120_000).default(DEFAULT_IMAGE_TIMEOUT_MS)
  ),
  ARTICLE_IMAGES_MIN: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.coerce.number().int().min(1).max(3).default(DEFAULT_ARTICLE_IMAGES_MIN)
  ),
  ARTICLE_IMAGES_MAX: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.coerce.number().int().min(1).max(3).default(DEFAULT_ARTICLE_IMAGES_MAX)
  ),
  R2_ENDPOINT: z.string().optional(),
  R2_BUCKET: z.string().default("articles"),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_PUBLIC_BASE_URL: z.string().default("https://media.kombain.pl"),
  // Opcjonalny, fail-open Cloudflare URL Cache Purge dla opublikowanych artykułów.
  CF_ZONE_ID: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().trim().min(1).optional()
  ),
  CF_CACHE_PURGE_TOKEN: optionalHeaderSecret,
  PUBLIC_SITE_URL: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z
      .string()
      .trim()
      .superRefine((raw, ctx) => {
        let parsed: URL;
        try {
          parsed = new URL(raw);
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "PUBLIC_SITE_URL musi być poprawnym adresem URL",
          });
          return;
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "PUBLIC_SITE_URL musi używać protokołu http lub https",
          });
          return;
        }
        if (parsed.username !== "" || parsed.password !== "") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "PUBLIC_SITE_URL nie może zawierać danych uwierzytelniających (Basic Auth)",
          });
        }
      })
      .transform((raw) => raw.replace(/\/+$/, ""))
      .default(DEFAULT_PUBLIC_SITE_URL)
  ),
}).refine((cfg) => cfg.ARTICLE_IMAGES_MIN <= cfg.ARTICLE_IMAGES_MAX, {
  message: "ARTICLE_IMAGES_MIN nie może przekraczać ARTICLE_IMAGES_MAX",
  path: ["ARTICLE_IMAGES_MIN"],
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return envSchema.parse(env);
}

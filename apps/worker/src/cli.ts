import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_PENDING_MEDIA_LIMIT,
  MAX_PENDING_MEDIA_LIMIT,
  createPool,
  fetchArticleForMediaAttach,
  fetchPendingMediaArticles,
  updateArticleMedia,
} from "@kombain/db";
import type { ArticleForMediaAttachRow } from "@kombain/db";
import type { Pool } from "pg";
import {
  CATEGORIES,
  buildEditorPrompt,
  buildGatekeeperPrompt,
  buildR1Prompt,
  buildR2Prompt,
  buildR3Prompt,
  buildTriagePrompt,
} from "./prompts.js";
import type { Category, EditorOut } from "./prompts.js";
import { loadConfig } from "./config.js";
import { runOnce } from "./orchestrator.js";
import type { RunReport } from "./orchestrator.js";
import { DEFAULT_DECISION_MODEL } from "./services/llm.js";
import {
  DEFAULT_ARTICLE_IMAGES_MAX,
  DEFAULT_ARTICLE_IMAGES_MIN,
  DEFAULT_FAL_IMAGE_MODEL,
  DEFAULT_GEMINI_IMAGE_MODEL,
  DEFAULT_IMAGE_PROVIDER,
  DEFAULT_IMAGE_TIMEOUT_MS,
  generateAiCoverOnly,
  redactMediaError,
  uploadOptimizedCoverToR2,
} from "./services/media.js";
import type { ImageGenerationConfig, ImageProvider, R2Config } from "./services/media.js";
import { fetchExternalImageBuffer, optimizePressImageWebp } from "./services/press-image.js";
import {
  completionWebhookConfigFromConfig,
  formatRunSummary,
  notify,
  notifyDepsFromConfig,
  pingHealthcheck,
  redactText,
  sendCompletionWebhook,
  sendTelegramMessage,
  shouldAlert,
} from "./services/notify.js";
import type { CompletionWebhookPayload, NotifyMode, RunTrigger } from "./services/notify.js";

type PreviewKind = "gate" | "editor" | "r1" | "r2" | "r3" | "triage";

const PREVIEW_KINDS: PreviewKind[] = ["gate", "editor", "r1", "r2", "r3", "triage"];
const RUN_TRIGGERS: RunTrigger[] = ["cron", "zeroclaw", "manual"];
const NOTIFY_MODES: NotifyMode[] = ["telegram", "webhook", "both", "auto"];
const IMAGE_PROVIDERS: ImageProvider[] = ["gemini", "fal", "off"];
const RUN_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ATTRIBUTION_LENGTH = 200;
const MEDIA_CLI_COMMANDS = new Set(["list-pending-media", "attach-media", "generate-ai-media"]);

export type CliArgs =
  | {
      command: "run";
      dryRun: boolean;
      json: boolean;
      limit?: number;
      maxLinks?: number;
      sourceId?: string;
      url?: string;
      runId?: string;
      trigger: RunTrigger;
      notifyMode: NotifyMode;
    }
  | { command: "preview-prompt"; kind: PreviewKind; category: Category; title: string; textFile?: string }
  | { command: "check-env"; json: boolean }
  | { command: "list-pending-media"; limit: number; json: boolean }
  | {
      command: "attach-media";
      articleId: string;
      imageUrl: string;
      attribution: string;
      sourcePageUrl: string;
      publish: boolean;
      force: boolean;
      json: boolean;
    }
  | {
      command: "generate-ai-media";
      articleId: string;
      publish: boolean;
      force: boolean;
      json: boolean;
    }
  | { command: "help" };

export class CliUsageError extends Error {}

export function parseArgs(argv: string[]): CliArgs {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help") return { command: "help" };

  if (command === "run") {
    const args: Extract<CliArgs, { command: "run" }> = {
      command: "run",
      dryRun: false,
      json: false,
      trigger: "manual",
      notifyMode: "telegram",
    };
    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i]!;
      switch (flag) {
        case "--dry-run":
          args.dryRun = true;
          break;
        case "--json":
          args.json = true;
          break;
        case "--limit":
          args.limit = intValue(rest[++i], "--limit", 1, 2);
          break;
        case "--max-links":
          args.maxLinks = intValue(rest[++i], "--max-links", 1, 15);
          break;
        case "--source-id":
          args.sourceId = value(rest[++i], "--source-id");
          break;
        case "--url":
          args.url = value(rest[++i], "--url");
          break;
        case "--run-id": {
          const raw = value(rest[++i], "--run-id");
          if (!RUN_ID_RE.test(raw)) {
            throw new CliUsageError("--run-id musi pasować do /^[A-Za-z0-9._:-]{1,128}$/");
          }
          args.runId = raw;
          break;
        }
        case "--trigger": {
          const raw = value(rest[++i], "--trigger");
          if (!RUN_TRIGGERS.includes(raw as RunTrigger)) {
            throw new CliUsageError(`Nieznany --trigger: ${raw}`);
          }
          args.trigger = raw as RunTrigger;
          break;
        }
        case "--notify-mode": {
          const raw = value(rest[++i], "--notify-mode");
          if (!NOTIFY_MODES.includes(raw as NotifyMode)) {
            throw new CliUsageError(`Nieznany --notify-mode: ${raw}`);
          }
          args.notifyMode = raw as NotifyMode;
          break;
        }
        default:
          throw new CliUsageError(`Nieznana flaga: ${flag}`);
      }
    }
    return args;
  }

  if (command === "preview-prompt") {
    let kind: PreviewKind = "editor";
    let category: Category = CATEGORIES[0];
    let title = "Przykładowy tytuł artykułu";
    let textFile: string | undefined;

    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i]!;
      if (flag === "--kind") {
        const raw = value(rest[++i], "--kind");
        if (!PREVIEW_KINDS.includes(raw as PreviewKind)) throw new CliUsageError(`Nieznany --kind: ${raw}`);
        kind = raw as PreviewKind;
      } else if (flag === "--category") {
        const raw = value(rest[++i], "--category");
        if (!CATEGORIES.includes(raw as Category)) throw new CliUsageError(`Kategoria spoza enuma: ${raw}`);
        category = raw as Category;
      } else if (flag === "--title") {
        title = value(rest[++i], "--title");
      } else if (flag === "--text-file") {
        textFile = value(rest[++i], "--text-file");
      } else {
        throw new CliUsageError(`Nieznana flaga: ${flag}`);
      }
    }
    return { command: "preview-prompt", kind, category, title, textFile };
  }

  if (command === "check-env") {
    return { command: "check-env", json: rest.includes("--json") };
  }

  if (command === "list-pending-media") {
    let limit = DEFAULT_PENDING_MEDIA_LIMIT;
    let json = false;
    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i]!;
      if (flag === "--limit") {
        limit = intValue(rest[++i], "--limit", 1, MAX_PENDING_MEDIA_LIMIT);
      } else if (flag === "--json") {
        json = true;
      } else {
        throw new CliUsageError(`Nieznana flaga: ${flag}`);
      }
    }
    return { command: "list-pending-media", limit, json };
  }

  if (command === "attach-media") {
    let articleId: string | undefined;
    let imageUrl: string | undefined;
    let attribution: string | undefined;
    let sourcePageUrl: string | undefined;
    let publish = false;
    let force = false;
    let json = false;

    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i]!;
      switch (flag) {
        case "--article-id":
          articleId = uuidValue(rest[++i], "--article-id");
          break;
        case "--image-url":
          imageUrl = httpsUrlValue(rest[++i], "--image-url");
          break;
        case "--attribution":
          attribution = attributionValue(rest[++i], "--attribution");
          break;
        case "--source-page-url":
          sourcePageUrl = httpsUrlValue(rest[++i], "--source-page-url");
          break;
        case "--publish":
          publish = true;
          break;
        case "--force":
          force = true;
          break;
        case "--json":
          json = true;
          break;
        default:
          throw new CliUsageError(`Nieznana flaga: ${flag}`);
      }
    }

    if (!articleId) throw new CliUsageError("Wymagana flaga --article-id <uuid>");
    if (!imageUrl) throw new CliUsageError("Wymagana flaga --image-url <https-url>");
    if (!attribution) throw new CliUsageError('Wymagana flaga --attribution "<tekst>"');
    if (!sourcePageUrl) throw new CliUsageError("Wymagana flaga --source-page-url <https-url>");

    return {
      command: "attach-media",
      articleId,
      imageUrl,
      attribution,
      sourcePageUrl,
      publish,
      force,
      json,
    };
  }

  if (command === "generate-ai-media") {
    let articleId: string | undefined;
    let publish = false;
    let force = false;
    let json = false;

    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i]!;
      switch (flag) {
        case "--article-id":
          articleId = uuidValue(rest[++i], "--article-id");
          break;
        case "--publish":
          publish = true;
          break;
        case "--force":
          force = true;
          break;
        case "--json":
          json = true;
          break;
        default:
          throw new CliUsageError(`Nieznana flaga: ${flag}`);
      }
    }

    if (!articleId) throw new CliUsageError("Wymagana flaga --article-id <uuid>");

    return {
      command: "generate-ai-media",
      articleId,
      publish,
      force,
      json,
    };
  }

  throw new CliUsageError(`Nieznana komenda: ${command}`);
}

export function renderPreview(args: Extract<CliArgs, { command: "preview-prompt" }>, text: string): string {
  const sampleArticle: EditorOut = {
    title: args.title,
    content_html: `<h2>Wstęp</h2><p>${text.slice(0, 300)}</p>`,
    tldr: ["a", "b", "c"],
    tags: ["agtech"],
    tech_summary: { podmiot: "Firma", technologia: "technologia", cel_wdrozenia: "cel" },
    slug: "przykladowy-tytul",
    external_refs: [],
    needs_real_photo: false,
  };

  switch (args.kind) {
    case "gate":
      return buildGatekeeperPrompt({ title: args.title, text, sourceUrl: "https://example.com/preview", history: [] });
    case "editor":
      return buildEditorPrompt({ category: args.category, originalTitle: args.title, articleText: text });
    case "r1":
      return buildR1Prompt(sampleArticle);
    case "r2":
      return buildR2Prompt(sampleArticle, text);
    case "r3":
      return buildR3Prompt([{ text: "Firma X ma 40% rynku.", type: "external", evidence: "" }]);
    case "triage":
      return buildTriagePrompt(
        [
          {
            index: 0,
            title: args.title,
            snippet: text.slice(0, 300),
            sourcePriority: 8,
            language: "en",
            pubDate: "2026-04-01T10:00:00.000Z",
          },
          { index: 1, title: "Raport cen płodów rolnych", snippet: null, sourcePriority: 3, language: "pl", pubDate: null },
        ],
        ["john-deere-autonomous-9rx"]
      );
  }
}

/** Maskowany health-check env — nigdy nie wypisuje wartości sekretów. */
export function maskEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const secret = (name: string): string => (env[name] ? `set(len=${env[name]!.length})` : "not set");
  const dbHost = (() => {
    const url = env.DIRECT_DATABASE_URL;
    if (!url) return "not set";
    try {
      const parsed = new URL(url);
      return `set(host=${parsed.hostname}:${parsed.port || "5432"}${parsed.pathname})`;
    } catch {
      return "set(nieparsowalny URL)";
    }
  })();

  return {
    DIRECT_DATABASE_URL: dbHost,
    GEMINI_API_KEY: secret("GEMINI_API_KEY"),
    GEMINI_LITE_MODEL: env.GEMINI_LITE_MODEL ?? "gemini-3.1-flash-lite",
    GEMINI_PRO_MODEL: env.GEMINI_PRO_MODEL ?? "gemini-4-hydrogen",
    DECISION_PROVIDER: env.DECISION_PROVIDER ?? "deepseek",
    DECISION_MODEL: env.DECISION_MODEL?.trim() || DEFAULT_DECISION_MODEL,
    SCRAPINGANT_API_KEY: secret("SCRAPINGANT_API_KEY"),
    DEEPSEEK_API_KEY: secret("DEEPSEEK_API_KEY"),
    DEEPSEEK_BASE_URL: env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com",
    LLM_TIMEOUT_MS: env.LLM_TIMEOUT_MS ?? "90000",
    MAX_INPUT_CHARS: env.MAX_INPUT_CHARS ?? "20000",
    HISTORY_30D_LIMIT: env.HISTORY_30D_LIMIT ?? "100",
    SEARCH_PROVIDER: env.SEARCH_PROVIDER ?? "deepseek",
    VERIFY_PROVIDER: env.VERIFY_PROVIDER ?? "deepseek",
    VERIFY_MAX_ATOMS: env.VERIFY_MAX_ATOMS ?? "8",
    REPAIR_MAX_ATTEMPTS: env.REPAIR_MAX_ATTEMPTS ?? "1",
    TELEGRAM_BOT_TOKEN: secret("TELEGRAM_BOT_TOKEN"),
    TELEGRAM_CHAT_ID: secret("TELEGRAM_CHAT_ID"),
    HEALTHCHECKS_PING_URL: secret("HEALTHCHECKS_PING_URL"),
    COMPLETION_WEBHOOK_URL: maskWebhookUrl(env.COMPLETION_WEBHOOK_URL),
    COMPLETION_WEBHOOK_SECRET: secret("COMPLETION_WEBHOOK_SECRET"),
    COMPLETION_WEBHOOK_BEARER_TOKEN: secret("COMPLETION_WEBHOOK_BEARER_TOKEN"),
    R2_ENDPOINT: secret("R2_ENDPOINT"),
    R2_BUCKET: env.R2_BUCKET ?? "articles",
    IMAGE_PROVIDER: env.IMAGE_PROVIDER?.trim() || DEFAULT_IMAGE_PROVIDER,
    IMAGE_MODEL: env.IMAGE_MODEL?.trim() || DEFAULT_GEMINI_IMAGE_MODEL,
    FAL_API_KEY: secret("FAL_API_KEY"),
    FAL_IMAGE_MODEL: env.FAL_IMAGE_MODEL?.trim() || DEFAULT_FAL_IMAGE_MODEL,
    IMAGE_TIMEOUT_MS: env.IMAGE_TIMEOUT_MS || String(DEFAULT_IMAGE_TIMEOUT_MS),
    ARTICLE_IMAGES_MIN: env.ARTICLE_IMAGES_MIN?.trim() || String(DEFAULT_ARTICLE_IMAGES_MIN),
    ARTICLE_IMAGES_MAX: env.ARTICLE_IMAGES_MAX?.trim() || String(DEFAULT_ARTICLE_IMAGES_MAX),
    MAX_PUBLISHED_PER_RUN: env.MAX_PUBLISHED_PER_RUN ?? "2",
    MAX_LINKS_PER_SOURCE: env.MAX_LINKS_PER_SOURCE ?? "15",
    FETCH_CONCURRENCY: env.FETCH_CONCURRENCY ?? "5",
    MAX_PUBLISHED_PER_DAY: env.MAX_PUBLISHED_PER_DAY ?? "3",
    SOURCE_AUTO_PAUSE_AFTER: env.SOURCE_AUTO_PAUSE_AFTER ?? "5",
    SCRAPINGANT_CONCURRENCY: env.SCRAPINGANT_CONCURRENCY ?? "1",
    TRIAGE_BATCH_SIZE: env.TRIAGE_BATCH_SIZE ?? "25",
    TRIAGE_MAX_PER_RUN: env.TRIAGE_MAX_PER_RUN ?? "150",
    TRIAGE_MIN_SCORE: env.TRIAGE_MIN_SCORE ?? "4",
  };
}

export interface CliDeps {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  stdout?: (line: string) => void;
  /** Wstrzykiwane w testach (bez DB). */
  runOnce?: typeof runOnce;
  createPool?: typeof createPool;
  sendCompletionWebhook?: typeof sendCompletionWebhook;
  sendTelegramMessage?: typeof sendTelegramMessage;
  notify?: typeof notify;
  pingHealthcheck?: typeof pingHealthcheck;
  fetchPendingMediaArticles?: typeof fetchPendingMediaArticles;
  fetchArticleForMediaAttach?: typeof fetchArticleForMediaAttach;
  updateArticleMedia?: typeof updateArticleMedia;
  fetchExternalImageBuffer?: typeof fetchExternalImageBuffer;
  optimizePressImageWebp?: typeof optimizePressImageWebp;
  uploadOptimizedCoverToR2?: typeof uploadOptimizedCoverToR2;
  generateAiCoverOnly?: typeof generateAiCoverOnly;
}

export function resolveEffectiveNotifyMode(
  mode: NotifyMode,
  webhookUrl?: string
): "telegram" | "webhook" | "both" {
  if (mode === "auto") return webhookUrl?.trim() ? "webhook" : "telegram";
  return mode;
}

/** Mapowanie flag CLI → config/opcje orchestratora (testowalne bez DB). */
export function buildRunOptions(
  args: Extract<CliArgs, { command: "run" }>,
  config: ReturnType<typeof loadConfig>
): { config: ReturnType<typeof loadConfig>; options: Parameters<typeof runOnce>[2] } {
  const limit = args.limit ?? config.MAX_PUBLISHED_PER_RUN;
  return {
    config: { ...config, MAX_PUBLISHED_PER_RUN: limit },
    options: {
      dryRun: args.dryRun,
      sourceId: args.sourceId,
      url: args.url,
      maxLinks: args.maxLinks ?? config.MAX_LINKS_PER_SOURCE,
      maxProcessed: args.dryRun ? limit : undefined,
    },
  };
}

export async function runCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((line: string) => console.log(line));

  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch (error) {
    const isMediaJson = MEDIA_CLI_COMMANDS.has(argv[0] ?? "") && argv.includes("--json");
    const safeMessage = redactCliError(error, env);
    stdout(isMediaJson ? JSON.stringify({ ok: false, error: safeMessage, code: 2 }) : safeMessage);
    return 2;
  }

  if (args.command === "help") {
    stdout(
      [
        "Użycie:",
        "  run [--dry-run] [--limit 1..2] [--max-links 1..15] [--source-id UUID] [--url URL] [--run-id ID] [--trigger cron|zeroclaw|manual] [--notify-mode telegram|webhook|both|auto] [--json]",
        "  preview-prompt --kind gate|editor|r1|r2|r3|triage [--category ...] [--title ...] [--text-file PATH]",
        "  check-env [--json]",
        "  list-pending-media [--limit 1..50] [--json]",
        '  attach-media --article-id UUID --image-url HTTPS_URL --attribution "<tekst>" --source-page-url HTTPS_URL [--publish] [--force] [--json]',
        "  generate-ai-media --article-id UUID [--publish] [--force] [--json]",
      ].join("\n")
    );
    return 0;
  }

  if (args.command === "check-env") {
    const masked = maskEnv(env);
    stdout(args.json ? JSON.stringify(masked, null, 2) : Object.entries(masked).map(([k, v]) => `${k}=${v}`).join("\n"));
    return 0;
  }

  if (args.command === "preview-prompt") {
    let text = "Przykładowa treść źródłowa o technologii AgTech. ".repeat(10);
    if (args.textFile) {
      try {
        text = readFileSync(args.textFile, "utf8");
      } catch (error) {
        stdout(`Nie mogę odczytać ${args.textFile}: ${error instanceof Error ? error.message : String(error)}`);
        return 2;
      }
    }
    stdout(renderPreview(args, text));
    return 0;
  }

  if (args.command === "list-pending-media") {
    return runListPendingMedia(args, env, stdout, deps);
  }

  if (args.command === "attach-media") {
    return runAttachMedia(args, env, stdout, deps);
  }

  if (args.command === "generate-ai-media") {
    return runGenerateAiMedia(args, env, stdout, deps);
  }

  const sendAlert = deps.notify ?? notify;
  const sendTelegram = deps.sendTelegramMessage ?? sendTelegramMessage;
  const sendWebhook = deps.sendCompletionWebhook ?? sendCompletionWebhook;
  const sendHealthcheck = deps.pingHealthcheck ?? pingHealthcheck;

  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig(env);
  } catch (error) {
    if (!args.dryRun) {
      try {
        await sendHealthcheck("fail", { url: env.HEALTHCHECKS_PING_URL ?? "" });
      } catch {
        // Nie maskuj błędu konfiguracji.
      }
    }
    throw error;
  }
  const { config: runConfig, options } = buildRunOptions(args, config);
  if (args.url && !args.dryRun) {
    stdout("UWAGA: --url bez --dry-run wykona normalny zapis (source_id = NULL). Rozważ --dry-run.");
  }

  const effectiveMode = resolveEffectiveNotifyMode(args.notifyMode, runConfig.COMPLETION_WEBHOOK_URL);
  const usesWebhook = effectiveMode === "webhook" || effectiveMode === "both";
  const runId = args.runId ?? randomUUID();
  const trigger = args.trigger;
  const startedMs = Date.now();

  const notifyDeps = notifyDepsFromConfig(runConfig);
  const webhookConfig = completionWebhookConfigFromConfig(runConfig);
  const healthcheckUrl = runConfig.HEALTHCHECKS_PING_URL ?? "";

  const deliverCompletion = async (payload: CompletionWebhookPayload): Promise<void> => {
    const webhookResult = await sendWebhook(webhookConfig, payload);
    if (effectiveMode === "both") {
      const telegramText = webhookResult.ok
        ? payload.summary_text
        : `${payload.summary_text}\n[webhook fallback: ${webhookResult.reason}]`;
      await sendTelegram(telegramText, notifyDeps);
    } else if (!webhookResult.ok) {
      await sendTelegram(`${payload.summary_text}\n[webhook fallback: ${webhookResult.reason}]`, notifyDeps);
    }
  };

  const makePool = deps.createPool ?? createPool;
  const run = deps.runOnce ?? runOnce;
  const humanLog = (event: Record<string, unknown>) => {
    const { event: name, ...rest } = event;
    stdout(`${String(name)} ${JSON.stringify(rest)}`);
  };

  let report: RunReport;
  let pool: Pool | null = null;
  try {
    pool = makePool(runConfig.DIRECT_DATABASE_URL);
    report = await run(pool, runConfig, {
      ...options,
      log: args.json ? undefined : humanLog,
      ...(args.dryRun
        ? {}
        : {
            notify: (text: string) => sendAlert(text, notifyDeps),
            ...(usesWebhook ? { skipSummaryNotify: true } : {}),
            healthcheck: (state: "start" | "success" | "fail") =>
              sendHealthcheck(state, { url: healthcheckUrl }),
          }),
    });
  } catch (error) {
    const rawError = error instanceof Error ? error.message || error.name : String(error);
    const safeError = redactText(rawError, notifyDeps.secrets ?? []);
    if (usesWebhook) {
      const durationSec = Math.max(0, Math.round((Date.now() - startedMs) / 1000));
      const prefix = args.dryRun ? "[DRY-RUN] " : "";
      const summaryText = redactText(
        `${prefix}Worker błąd krytyczny po ${durationSec}s (run_id=${runId}): ${safeError}`,
        notifyDeps.secrets ?? []
      );
      const errorPayload: CompletionWebhookPayload = {
        event: "kombain_run_finished",
        run_id: runId,
        trigger,
        status: "error",
        dry_run: args.dryRun,
        duration_sec: durationSec,
        exit_code: 1,
        summary: {
          sources: 0,
          source_errors: 0,
          processed: 0,
          published: 0,
          draft: 0,
          pending_media: 0,
          rejected: 0,
          dropped_silent: 0,
          errors: [safeError],
        },
        summary_text: summaryText,
        articles: [],
        error: safeError,
      };
      try {
        await deliverCompletion(errorPayload);
      } catch {
        // Nie maskuj błędu głównego runu.
      }
    } else if (!args.dryRun) {
      try {
        await sendTelegram(`❌ worker_fatal: ${safeError}`, notifyDeps);
      } catch {
        // Nie maskuj błędu głównego runu.
      }
    }
    if (!args.dryRun) {
      try {
        await sendHealthcheck("fail", { url: healthcheckUrl });
      } catch {
        // Nie maskuj błędu głównego runu.
      }
    }
    throw error;
  } finally {
    await pool?.end();
  }

  if (usesWebhook) {
    const durationMs = Math.max(0, Date.now() - startedMs);
    const durationSec = Math.round(durationMs / 1000);
    await deliverCompletion(
      buildSuccessWebhookPayload({
        report,
        runId,
        trigger,
        dryRun: args.dryRun,
        durationMs,
        durationSec,
      })
    );
  }

  if (args.dryRun) {
    stdout(
      JSON.stringify({
        event: "dry_run_done",
        processed: report.processed,
        dryRunOutcomes: report.dry_run,
        errors: report.errors,
      })
    );
  }
  return 0;
}

function buildSuccessWebhookPayload(input: {
  report: RunReport;
  runId: string;
  trigger: RunTrigger;
  dryRun: boolean;
  durationMs: number;
  durationSec: number;
}): CompletionWebhookPayload {
  const { report, runId, trigger, dryRun, durationMs, durationSec } = input;
  const rawSummary = formatRunSummary(report, durationMs, dryRun);
  const prefixedSummary =
    dryRun && !rawSummary.startsWith("DRY-RUN") && !rawSummary.startsWith("[DRY-RUN]")
      ? `[DRY-RUN] ${rawSummary}`
      : rawSummary;
  const needsAlert = shouldAlert(report) || report.errors.some((error) => error.startsWith("timeout:"));
  const summaryText = needsAlert ? `⚠️ ALERT\n${prefixedSummary}` : prefixedSummary;

  return {
    event: "kombain_run_finished",
    run_id: runId,
    trigger,
    status: "ok",
    dry_run: dryRun,
    duration_sec: durationSec,
    exit_code: 0,
    summary: {
      sources: report.sources,
      source_errors: report.source_errors,
      processed: report.processed,
      published: report.published,
      draft: report.draft,
      pending_media: report.pending_media,
      rejected: report.rejected,
      dropped_silent: report.dropped_silent,
      errors: report.errors,
      started_at: report.started_at,
      finished_at: report.finished_at,
      research_failed: report.research_failed,
      draft_rate: report.draft_rate,
      fallback_used: report.fallback_used,
      image_fallback_used: report.image_fallback_used,
      sources_skipped_interval: report.sources_skipped_interval,
      sources_paused: report.sources_paused,
      candidates_upserted: report.candidates_upserted,
      candidates_triaged: report.candidates_triaged,
      published_last_24h: report.published_last_24h,
      daily_cap_reached: report.daily_cap_reached,
    },
    summary_text: summaryText,
    articles: report.articles ?? [],
  };
}

function maskWebhookUrl(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return "not set";
  try {
    const parsed = new URL(trimmed);
    return `set(${parsed.origin}${parsed.pathname})`;
  } catch {
    return "set(nieparsowalny URL)";
  }
}

async function runListPendingMedia(
  args: Extract<CliArgs, { command: "list-pending-media" }>,
  env: NodeJS.ProcessEnv,
  stdout: (line: string) => void,
  deps: CliDeps
): Promise<number> {
  const makePool = deps.createPool ?? createPool;
  const fetchPending = deps.fetchPendingMediaArticles ?? fetchPendingMediaArticles;
  let pool: Pool | null = null;

  try {
    const dbUrl = requireDbUrl(env);
    pool = makePool(dbUrl);
    const items = await fetchPending(pool, args.limit);
    if (args.json) {
      stdout(JSON.stringify({ ok: true, count: items.length, items }));
    } else if (items.length === 0) {
      stdout("Brak artykułów oczekujących na zdjęcia (pending_media).");
    } else {
      stdout(
        items
          .map(
            (item) =>
              `${item.id} | ${item.category_name ?? "-"} | ${item.slug ?? "-"} | ${item.title} | ${item.source_url}`
          )
          .join("\n")
      );
    }
    return 0;
  } catch (error) {
    return emitMediaError(stdout, args.json, error, env, 1);
  } finally {
    await pool?.end();
  }
}

async function runAttachMedia(
  args: Extract<CliArgs, { command: "attach-media" }>,
  env: NodeJS.ProcessEnv,
  stdout: (line: string) => void,
  deps: CliDeps
): Promise<number> {
  const makePool = deps.createPool ?? createPool;
  const fetchArticle = deps.fetchArticleForMediaAttach ?? fetchArticleForMediaAttach;
  const updateMedia = deps.updateArticleMedia ?? updateArticleMedia;
  const fetchImage = deps.fetchExternalImageBuffer ?? fetchExternalImageBuffer;
  const optimizeImage = deps.optimizePressImageWebp ?? optimizePressImageWebp;
  const uploadCover = deps.uploadOptimizedCoverToR2 ?? uploadOptimizedCoverToR2;
  let pool: Pool | null = null;

  try {
    const dbUrl = requireDbUrl(env);
    pool = makePool(dbUrl);
    const article = await fetchArticle(pool, args.articleId);
    const stateError = validateArticleForMediaAttach(article, {
      publish: args.publish,
      force: args.force,
    });
    if (stateError) {
      return emitMediaError(stdout, args.json, stateError, env, 2);
    }

    const rawBuffer = await fetchImage(args.imageUrl);
    const optimized = await optimizeImage(rawBuffer);
    const coverSlug = article!.slug?.trim() || article!.id;
    const uploaded = await uploadCover(optimized.buffer, {
      slug: coverSlug,
      r2: r2ConfigFromEnv(env),
    });

    const updated = await updateMedia(pool, {
      articleId: args.articleId,
      imageUrl: uploaded.url,
      imageAttribution: args.attribution,
      imageSourceUrl: args.sourcePageUrl,
      mediaStatus: "ready",
      publish: args.publish,
    });
    if (!updated) {
      throw new Error("Nie udało się zaktualizować rekordu artykułu w bazie");
    }

    if (args.json) {
      stdout(
        JSON.stringify({
          ok: true,
          command: "attach-media",
          article: updated,
          image: {
            key: uploaded.key,
            url: uploaded.url,
            width: optimized.width,
            height: optimized.height,
            bytes: optimized.bytes,
            quality: optimized.quality,
            contentHash8: uploaded.contentHash8,
          },
        })
      );
    } else {
      stdout(
        `OK attach-media id=${updated.id} status=${updated.status} media_status=${updated.media_status ?? "-"} needs_human_check=${updated.needs_human_check} url=${uploaded.url} (${optimized.width}x${optimized.height}, ${optimized.bytes} B, q${optimized.quality})`
      );
    }
    return 0;
  } catch (error) {
    return emitMediaError(stdout, args.json, error, env, 1);
  } finally {
    await pool?.end();
  }
}

async function runGenerateAiMedia(
  args: Extract<CliArgs, { command: "generate-ai-media" }>,
  env: NodeJS.ProcessEnv,
  stdout: (line: string) => void,
  deps: CliDeps
): Promise<number> {
  const makePool = deps.createPool ?? createPool;
  const fetchArticle = deps.fetchArticleForMediaAttach ?? fetchArticleForMediaAttach;
  const updateMedia = deps.updateArticleMedia ?? updateArticleMedia;
  const generateAiCover = deps.generateAiCoverOnly ?? generateAiCoverOnly;
  let pool: Pool | null = null;

  try {
    const dbUrl = requireDbUrl(env);
    pool = makePool(dbUrl);
    const article = await fetchArticle(pool, args.articleId);
    const stateError = validateArticleForMediaAttach(article, {
      publish: args.publish,
      force: args.force,
    });
    if (stateError) {
      return emitMediaError(stdout, args.json, stateError, env, 2);
    }

    const coverSlug = article!.slug?.trim() || article!.id;
    const generated = await generateAiCover({
      slug: coverSlug,
      title: article!.title,
      category: resolveArticleCategory(article!.category_name),
      techSummary: extractTechSummary(article!.tech_summary),
      image: imageConfigFromEnv(env),
      r2: r2ConfigFromEnv(env),
    });

    const updated = await updateMedia(pool, {
      articleId: args.articleId,
      imageUrl: generated.url,
      imageAttribution: null,
      imageSourceUrl: null,
      mediaStatus: "ai",
      publish: args.publish,
    });
    if (!updated) {
      throw new Error("Nie udało się zaktualizować rekordu artykułu w bazie");
    }

    if (args.json) {
      stdout(
        JSON.stringify({
          ok: true,
          command: "generate-ai-media",
          article: updated,
          image: {
            key: generated.key,
            url: generated.url,
            bytes: generated.bytes,
            contentHash8: generated.contentHash8,
            provider: generated.provider,
          },
        })
      );
    } else {
      stdout(
        `OK generate-ai-media id=${updated.id} status=${updated.status} media_status=${updated.media_status ?? "-"} needs_human_check=${updated.needs_human_check} provider=${generated.provider} url=${generated.url} (${generated.bytes} B)`
      );
    }
    return 0;
  } catch (error) {
    return emitMediaError(stdout, args.json, error, env, 1);
  } finally {
    await pool?.end();
  }
}

function validateArticleForMediaAttach(
  article: ArticleForMediaAttachRow | null,
  opts: { publish: boolean; force: boolean }
): string | null {
  if (!article) {
    return "Nie znaleziono artykułu o podanym --article-id";
  }
  if (article.status === "rejected") {
    return "Odmowa: nie wolno modyfikować odrzuconego artykułu (status=rejected)";
  }
  if (article.status === "published" && !opts.force) {
    return "Odmowa: artykuł jest już opublikowany (status=published); podaj jawnie --force";
  }
  if (opts.publish) {
    if (!article.slug || article.slug.trim().length === 0) {
      return "Odmowa: publikacja (--publish) wymaga niepustego pola slug";
    }
    if (!article.category_id || article.category_id.trim().length === 0) {
      return "Odmowa: publikacja (--publish) wymaga przypisanego category_id";
    }
  }
  return null;
}

function requireDbUrl(env: NodeJS.ProcessEnv): string {
  const url = env.DIRECT_DATABASE_URL?.trim();
  if (!url) throw new Error("Brak DIRECT_DATABASE_URL");
  return url;
}

function r2ConfigFromEnv(env: NodeJS.ProcessEnv): R2Config {
  return {
    endpoint: env.R2_ENDPOINT ?? "",
    bucket: env.R2_BUCKET?.trim() || "articles",
    accessKeyId: env.R2_ACCESS_KEY_ID ?? "",
    secretAccessKey: env.R2_SECRET_ACCESS_KEY ?? "",
    publicBaseUrl: env.R2_PUBLIC_BASE_URL?.trim() || "https://media.kombain.pl",
  };
}

function imageConfigFromEnv(env: NodeJS.ProcessEnv): ImageGenerationConfig {
  const rawProvider = env.IMAGE_PROVIDER?.trim() || DEFAULT_IMAGE_PROVIDER;
  if (!IMAGE_PROVIDERS.includes(rawProvider as ImageProvider)) {
    throw new Error(`Nieprawidłowy IMAGE_PROVIDER: ${rawProvider}`);
  }
  let timeoutMs = DEFAULT_IMAGE_TIMEOUT_MS;
  if (env.IMAGE_TIMEOUT_MS && env.IMAGE_TIMEOUT_MS.trim() !== "") {
    const parsed = Number(env.IMAGE_TIMEOUT_MS.trim());
    if (!Number.isInteger(parsed) || parsed < 10_000 || parsed > 120_000) {
      throw new Error(`Nieprawidłowy IMAGE_TIMEOUT_MS: ${env.IMAGE_TIMEOUT_MS}`);
    }
    timeoutMs = parsed;
  }
  return {
    provider: rawProvider as ImageProvider,
    geminiModel: env.IMAGE_MODEL?.trim() || DEFAULT_GEMINI_IMAGE_MODEL,
    geminiApiKey: env.GEMINI_API_KEY ?? "",
    falModel: env.FAL_IMAGE_MODEL?.trim() || DEFAULT_FAL_IMAGE_MODEL,
    falApiKey: env.FAL_API_KEY ?? "",
    timeoutMs,
  };
}

function resolveArticleCategory(categoryName: string | null): Category {
  if (categoryName && CATEGORIES.includes(categoryName as Category)) {
    return categoryName as Category;
  }
  return CATEGORIES[0];
}

function extractTechSummary(
  raw: unknown
): { podmiot?: string; technologia?: string; cel_wdrozenia?: string } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const podmiot = typeof record.podmiot === "string" ? record.podmiot : undefined;
  const technologia = typeof record.technologia === "string" ? record.technologia : undefined;
  const cel_wdrozenia = typeof record.cel_wdrozenia === "string" ? record.cel_wdrozenia : undefined;
  if (!podmiot && !technologia && !cel_wdrozenia) return null;
  return { podmiot, technologia, cel_wdrozenia };
}

function collectCliSecrets(env: NodeJS.ProcessEnv): string[] {
  const secrets: Array<string | undefined> = [
    env.GEMINI_API_KEY,
    env.FAL_API_KEY,
    env.R2_ACCESS_KEY_ID,
    env.R2_SECRET_ACCESS_KEY,
    env.SCRAPINGANT_API_KEY,
    env.DEEPSEEK_API_KEY,
    env.TELEGRAM_BOT_TOKEN,
    env.HEALTHCHECKS_PING_URL,
    env.COMPLETION_WEBHOOK_SECRET,
    env.COMPLETION_WEBHOOK_BEARER_TOKEN,
  ];
  if (env.DIRECT_DATABASE_URL) {
    try {
      const parsed = new URL(env.DIRECT_DATABASE_URL);
      if (parsed.password) secrets.push(decodeURIComponent(parsed.password), parsed.password);
    } catch {
      // Nieparsowalny URL zostanie zredagowany wzorcem Basic Auth.
    }
  }
  return secrets.filter((value): value is string => typeof value === "string" && value.trim().length > 0);
}

function redactCliError(error: unknown, env: NodeJS.ProcessEnv): string {
  const secrets = collectCliSecrets(env);
  const redactedMedia = redactMediaError(error, secrets);
  return redactText(redactedMedia, secrets);
}

function emitMediaError(
  stdout: (line: string) => void,
  json: boolean,
  error: unknown,
  env: NodeJS.ProcessEnv,
  code: 1 | 2
): number {
  const safeError = redactCliError(error, env);
  stdout(json ? JSON.stringify({ ok: false, error: safeError, code }) : `Błąd: ${safeError}`);
  return code;
}

function value(raw: string | undefined, flag: string): string {
  if (!raw || raw.startsWith("--")) throw new CliUsageError(`Brak wartości dla ${flag}`);
  return raw;
}

function uuidValue(raw: string | undefined, flag: string): string {
  const v = value(raw, flag).trim();
  if (!UUID_RE.test(v)) {
    throw new CliUsageError(`${flag} musi być poprawnym UUID`);
  }
  return v;
}

function httpsUrlValue(raw: string | undefined, flag: string): string {
  const v = value(raw, flag).trim();
  let parsed: URL;
  try {
    parsed = new URL(v);
  } catch {
    throw new CliUsageError(`${flag} musi być poprawnym adresem URL`);
  }
  if (parsed.protocol !== "https:") {
    throw new CliUsageError(`${flag} musi używać protokołu https:`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new CliUsageError(`${flag} nie może zawierać danych uwierzytelniających`);
  }
  if (!parsed.hostname.trim()) {
    throw new CliUsageError(`${flag} musi zawierać host`);
  }
  return parsed.href;
}

function attributionValue(raw: string | undefined, flag: string): string {
  const v = value(raw, flag).trim();
  if (v.length === 0) {
    throw new CliUsageError(`${flag} nie może być pusty`);
  }
  if (v.length > MAX_ATTRIBUTION_LENGTH) {
    throw new CliUsageError(`${flag} może mieć maksymalnie ${MAX_ATTRIBUTION_LENGTH} znaków`);
  }
  if (/[<>]/.test(v)) {
    throw new CliUsageError(`${flag} nie może zawierać znaków HTML (< ani >)`);
  }
  if (/[\u0000-\u001f\u007f]/.test(v)) {
    throw new CliUsageError(`${flag} nie może zawierać znaków kontrolnych`);
  }
  return v;
}

function intValue(raw: string | undefined, flag: string, min: number, max: number): number {
  const parsed = Number(value(raw, flag));
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new CliUsageError(`${flag} musi być liczbą ${min}..${max}`);
  }
  return parsed;
}

const entry = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (import.meta.url === entry) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(redactText(error instanceof Error ? error.message : String(error)));
      process.exitCode = 1;
    });
}

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_PENDING_MEDIA_LIMIT,
  DEFAULT_SCHEDULED_LIMIT,
  MAX_PENDING_MEDIA_LIMIT,
  MAX_SCHEDULED_LIMIT,
  createPool,
  fetchArticleForMediaAttach,
  fetchBlockedDueScheduledArticles,
  fetchPendingMediaArticles,
  listArticlesForMedia,
  listScheduledArticles,
  promoteDueScheduledArticles,
  resolveArticleForMedia,
  scheduleArticle,
  unscheduleArticle,
  updateArticleMedia,
  updateArticleMediaContent,
} from "@kombain/db";
import type {
  ArticleForMediaAttachRow,
  ArticleForMediaRow,
  ArticleStatus,
  BlockedDueScheduledArticleRow,
  InlineMediaMetaEntry,
  MediaStatus,
  PromotedScheduledArticleRow,
  ResolveArticleForMediaResult,
  ScheduledArticleRow,
} from "@kombain/db";
import type { Pool } from "pg";
import {
  CATEGORIES,
  CATEGORY_SLUGS,
  buildEditorPrompt,
  buildGatekeeperPrompt,
  buildR1Prompt,
  buildR2Prompt,
  buildR3Prompt,
  buildTriagePrompt,
  resolveCategoryInput,
} from "./prompts.js";
import type { Category, EditorOut } from "./prompts.js";
import { loadConfig } from "./config.js";
import { runOnce } from "./orchestrator.js";
import type { RunReport } from "./orchestrator.js";
import { DEFAULT_DECISION_MODEL, DEFAULT_GEMINI_LITE_MODEL } from "./services/llm.js";
import {
  DEFAULT_PUBLIC_SITE_URL,
  buildArticlePurgeUrls,
  purgeCloudflareUrls,
} from "./services/cf-cache.js";
import {
  DEFAULT_ARTICLE_IMAGES_MAX,
  DEFAULT_ARTICLE_IMAGES_MIN,
  DEFAULT_FAL_IMAGE_MODEL,
  DEFAULT_GEMINI_IMAGE_MODEL,
  DEFAULT_IMAGE_BRIEF_TIMEOUT_MS,
  DEFAULT_IMAGE_PROVIDER,
  DEFAULT_IMAGE_TIMEOUT_MS,
  buildInlineImageAlt,
  generateAiCoverOnly,
  generateSingleInlineAiImage,
  redactMediaError,
  regenerateAllArticleAiMedia,
  uploadOptimizedCoverToR2,
  uploadOptimizedInlineToR2,
} from "./services/media.js";
import type { ImageGenerationConfig, ImageProvider, R2Config } from "./services/media.js";
import {
  extractInlineSlotContext,
  insertInlineFigure,
  inspectArticleMediaHtml,
  reconcileInlineMediaMeta,
  removeInlineFigures,
  replaceInlineFigure,
} from "./services/inline-media.js";
import type { InlineFigureSpec, InlineInsertPlacement, InlineRemoveSelector } from "./services/inline-media.js";
import {
  fetchExternalImageBuffer,
  optimizePressImageWebp,
  validatePressImageUrl,
} from "./services/press-image.js";
import {
  countPressMediaExternalRefs,
  reconcilePressMediaExternalRefs,
} from "./services/press-media-refs.js";
import type { ReconcilePressMediaExternalRefsResult } from "./services/press-media-refs.js";
import {
  completionWebhookConfigFromConfig,
  formatRunSummary,
  formatScheduledPublishMessage,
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
const LIST_ARTICLES_STATUSES = ["all", "published", "draft", "scheduled"] as const;
type ListArticlesStatus = (typeof LIST_ARTICLES_STATUSES)[number];
const RUN_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INLINE_TARGET_RE = /^inline:([1-9][0-9]*)$/;
const ISO_WITH_TZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))$/;
const MAX_ATTRIBUTION_LENGTH = 200;
const MAX_ALT_LENGTH = 200;
const MAX_PROMPT_HINT_LENGTH = 200;
const MAX_SEARCH_LENGTH = 200;
const MAX_ARTICLE_REF_LENGTH = 256;
const MEDIA_CLI_COMMANDS = new Set([
  "list-pending-media",
  "list-articles",
  "inspect-media",
  "attach-media",
  "attach-inline-media",
  "remove-inline-media",
  "generate-ai-media",
  "regenerate-ai-media",
]);
const SCHEDULE_CLI_COMMANDS = new Set([
  "schedule-article",
  "unschedule-article",
  "list-scheduled",
  "publish-scheduled",
]);

export type AttachInlinePlacement =
  | { mode: "replace"; slot: number }
  | { mode: "after-section"; sectionIndex: number }
  | { mode: "auto" };

export type RegenerateAiTarget =
  | { kind: "cover"; raw: "cover" }
  | { kind: "all"; raw: "all" }
  | { kind: "inline"; slot: number; raw: `inline:${number}` };

export type CliArgs =
  | {
      command: "run";
      dryRun: boolean;
      asDraft: boolean;
      json: boolean;
      limit?: number;
      maxLinks?: number;
      sourceId?: string;
      category?: Category;
      url?: string;
      runId?: string;
      trigger: RunTrigger;
      notifyMode: NotifyMode;
    }
  | { command: "preview-prompt"; kind: PreviewKind; category: Category; title: string; textFile?: string }
  | { command: "check-env"; json: boolean }
  | { command: "list-pending-media"; limit: number; json: boolean }
  | {
      command: "list-articles";
      status: ListArticlesStatus;
      limit: number;
      search?: string;
      json: boolean;
    }
  | {
      command: "inspect-media";
      articleRef: string;
      json: boolean;
    }
  | {
      command: "attach-media";
      articleId: string;
      imageUrl: string;
      attribution: string;
      sourcePageUrl: string;
      publish: boolean;
      force: boolean;
      clearInlineAi?: boolean;
      json: boolean;
    }
  | {
      command: "attach-inline-media";
      articleRef: string;
      imageUrl: string;
      attribution: string;
      sourcePageUrl: string;
      alt?: string;
      placement: AttachInlinePlacement;
      force: boolean;
      json: boolean;
    }
  | {
      command: "remove-inline-media";
      articleRef: string;
      selector: InlineRemoveSelector;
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
  | {
      command: "regenerate-ai-media";
      articleRef: string;
      target: RegenerateAiTarget;
      promptHint?: string;
      count?: number;
      force: boolean;
      json: boolean;
    }
  | {
      command: "schedule-article";
      articleRef: string;
      atRaw: string;
      at: Date;
      json: boolean;
    }
  | {
      command: "unschedule-article";
      articleRef: string;
      json: boolean;
    }
  | {
      command: "list-scheduled";
      limit: number;
      json: boolean;
    }
  | {
      command: "publish-scheduled";
      dryRun: boolean;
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
      asDraft: false,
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
        case "--as-draft":
          args.asDraft = true;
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
        case "--category": {
          const raw = value(rest[++i], "--category");
          const resolved = resolveCategoryInput(raw);
          if (!resolved) {
            const allowed = CATEGORIES.map((category) => `${CATEGORY_SLUGS[category]} | "${category}"`).join(", ");
            throw new CliUsageError(`Nieznana kategoria --category: ${raw} (dozwolone: ${allowed})`);
          }
          args.category = resolved;
          break;
        }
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
    if (args.category && args.url) {
      throw new CliUsageError("Nie można łączyć flag --category i --url");
    }
    if (args.asDraft && args.trigger !== "manual") {
      throw new CliUsageError("Flaga --as-draft jest dozwolona wyłącznie przy --trigger manual");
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

  if (command === "list-articles") {
    let status: ListArticlesStatus = "all";
    let limit = DEFAULT_PENDING_MEDIA_LIMIT;
    let search: string | undefined;
    let json = false;
    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i]!;
      switch (flag) {
        case "--status": {
          const raw = value(rest[++i], "--status");
          if (!LIST_ARTICLES_STATUSES.includes(raw as ListArticlesStatus)) {
            throw new CliUsageError(`Nieznany --status: ${raw} (dozwolone: all|published|draft|scheduled)`);
          }
          status = raw as ListArticlesStatus;
          break;
        }
        case "--limit":
          limit = intValue(rest[++i], "--limit", 1, MAX_PENDING_MEDIA_LIMIT);
          break;
        case "--search":
          search = searchQueryValue(rest[++i], "--search");
          break;
        case "--json":
          json = true;
          break;
        default:
          throw new CliUsageError(`Nieznana flaga: ${flag}`);
      }
    }
    return {
      command: "list-articles",
      status,
      limit,
      ...(search !== undefined ? { search } : {}),
      json,
    };
  }

  if (command === "inspect-media") {
    let articleRef: string | undefined;
    let json = false;
    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i]!;
      switch (flag) {
        case "--article":
        case "--article-id":
          if (articleRef !== undefined) {
            throw new CliUsageError("Podaj tylko jedną flagę --article lub --article-id");
          }
          articleRef = articleRefValue(rest[++i], flag);
          break;
        case "--json":
          json = true;
          break;
        default:
          throw new CliUsageError(`Nieznana flaga: ${flag}`);
      }
    }
    if (!articleRef) {
      throw new CliUsageError("Wymagana flaga --article <ref> (lub alias --article-id <ref>)");
    }
    return { command: "inspect-media", articleRef, json };
  }

  if (command === "attach-media") {
    let articleId: string | undefined;
    let imageUrl: string | undefined;
    let attribution: string | undefined;
    let sourcePageUrl: string | undefined;
    let publish = false;
    let force = false;
    let clearInlineAi = false;
    let json = false;

    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i]!;
      switch (flag) {
        case "--article":
          if (articleId !== undefined) {
            throw new CliUsageError("Podaj tylko jedną flagę --article lub --article-id");
          }
          articleId = articleRefValue(rest[++i], "--article");
          break;
        case "--article-id":
          if (articleId !== undefined) {
            throw new CliUsageError("Podaj tylko jedną flagę --article lub --article-id");
          }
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
        case "--clear-inline-ai":
          clearInlineAi = true;
          break;
        case "--json":
          json = true;
          break;
        default:
          throw new CliUsageError(`Nieznana flaga: ${flag}`);
      }
    }

    if (!articleId) throw new CliUsageError("Wymagana flaga --article <ref> (lub --article-id <uuid>)");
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
      ...(clearInlineAi ? { clearInlineAi: true } : {}),
      json,
    };
  }

  if (command === "attach-inline-media") {
    let articleRef: string | undefined;
    let imageUrl: string | undefined;
    let attribution: string | undefined;
    let sourcePageUrl: string | undefined;
    let alt: string | undefined;
    let placement: AttachInlinePlacement | undefined;
    let force = false;
    let json = false;

    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i]!;
      switch (flag) {
        case "--article":
        case "--article-id":
          if (articleRef !== undefined) {
            throw new CliUsageError("Podaj tylko jedną flagę --article lub --article-id");
          }
          articleRef = articleRefValue(rest[++i], flag);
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
        case "--alt":
          alt = safePlainTextValue(rest[++i], "--alt", MAX_ALT_LENGTH);
          break;
        case "--replace":
          if (placement !== undefined) {
            throw new CliUsageError("Flagi --replace, --after-section i --position wzajemnie się wykluczają");
          }
          placement = { mode: "replace", slot: positiveIntValue(rest[++i], "--replace") };
          break;
        case "--after-section":
          if (placement !== undefined) {
            throw new CliUsageError("Flagi --replace, --after-section i --position wzajemnie się wykluczają");
          }
          placement = { mode: "after-section", sectionIndex: positiveIntValue(rest[++i], "--after-section") };
          break;
        case "--position": {
          if (placement !== undefined) {
            throw new CliUsageError("Flagi --replace, --after-section i --position wzajemnie się wykluczają");
          }
          const pos = value(rest[++i], "--position");
          if (pos !== "auto") {
            throw new CliUsageError(`Nieprawidłowe --position: ${pos} (dozwolone wyłącznie: auto)`);
          }
          placement = { mode: "auto" };
          break;
        }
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

    if (!articleRef) throw new CliUsageError("Wymagana flaga --article <ref> (lub alias --article-id <ref>)");
    if (!imageUrl) throw new CliUsageError("Wymagana flaga --image-url <https-url>");
    if (!attribution) throw new CliUsageError('Wymagana flaga --attribution "<tekst>"');
    if (!sourcePageUrl) throw new CliUsageError("Wymagana flaga --source-page-url <https-url>");

    return {
      command: "attach-inline-media",
      articleRef,
      imageUrl,
      attribution,
      sourcePageUrl,
      ...(alt !== undefined ? { alt } : {}),
      placement: placement ?? { mode: "auto" },
      force,
      json,
    };
  }

  if (command === "remove-inline-media") {
    let articleRef: string | undefined;
    let selector: InlineRemoveSelector | undefined;
    let force = false;
    let json = false;

    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i]!;
      switch (flag) {
        case "--article":
        case "--article-id":
          if (articleRef !== undefined) {
            throw new CliUsageError("Podaj tylko jedną flagę --article lub --article-id");
          }
          articleRef = articleRefValue(rest[++i], flag);
          break;
        case "--slot":
          if (selector !== undefined) {
            throw new CliUsageError("Podaj dokładnie jedną flagę spośród: --slot <N>, --all, --ai-only");
          }
          selector = { mode: "slot", slot: positiveIntValue(rest[++i], "--slot") };
          break;
        case "--all":
          if (selector !== undefined) {
            throw new CliUsageError("Podaj dokładnie jedną flagę spośród: --slot <N>, --all, --ai-only");
          }
          selector = { mode: "all" };
          break;
        case "--ai-only":
          if (selector !== undefined) {
            throw new CliUsageError("Podaj dokładnie jedną flagę spośród: --slot <N>, --all, --ai-only");
          }
          selector = { mode: "ai-only" };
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

    if (!articleRef) throw new CliUsageError("Wymagana flaga --article <ref> (lub alias --article-id <ref>)");
    if (!selector) {
      throw new CliUsageError("Wymagana dokładnie jedna flaga: --slot <1..N>, --all lub --ai-only");
    }

    return {
      command: "remove-inline-media",
      articleRef,
      selector,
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
        case "--article":
          if (articleId !== undefined) {
            throw new CliUsageError("Podaj tylko jedną flagę --article lub --article-id");
          }
          articleId = articleRefValue(rest[++i], "--article");
          break;
        case "--article-id":
          if (articleId !== undefined) {
            throw new CliUsageError("Podaj tylko jedną flagę --article lub --article-id");
          }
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

    if (!articleId) throw new CliUsageError("Wymagana flaga --article <ref> (lub --article-id <uuid>)");

    return {
      command: "generate-ai-media",
      articleId,
      publish,
      force,
      json,
    };
  }

  if (command === "regenerate-ai-media") {
    let articleRef: string | undefined;
    let target: RegenerateAiTarget | undefined;
    let promptHint: string | undefined;
    let count: number | undefined;
    let force = false;
    let json = false;

    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i]!;
      switch (flag) {
        case "--article":
        case "--article-id":
          if (articleRef !== undefined) {
            throw new CliUsageError("Podaj tylko jedną flagę --article lub --article-id");
          }
          articleRef = articleRefValue(rest[++i], flag);
          break;
        case "--target":
          target = parseRegenerateTarget(rest[++i]);
          break;
        case "--prompt-hint":
          promptHint = promptHintValue(rest[++i], "--prompt-hint");
          break;
        case "--count":
          count = intValue(rest[++i], "--count", 1, 3);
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

    if (!articleRef) throw new CliUsageError("Wymagana flaga --article <ref> (lub alias --article-id <ref>)");
    if (!target) throw new CliUsageError("Wymagana flaga --target <cover|inline:N|all>");
    if (count !== undefined && target.kind !== "all") {
      throw new CliUsageError("Flaga --count jest dozwolona wyłącznie dla --target all");
    }

    return {
      command: "regenerate-ai-media",
      articleRef,
      target,
      ...(promptHint !== undefined ? { promptHint } : {}),
      ...(count !== undefined ? { count } : {}),
      force,
      json,
    };
  }

  if (command === "schedule-article") {
    let articleRef: string | undefined;
    let parsedAt: { raw: string; date: Date } | undefined;
    let json = false;

    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i]!;
      switch (flag) {
        case "--article":
          if (articleRef !== undefined) {
            throw new CliUsageError("Podaj tylko jedną flagę --article");
          }
          articleRef = articleRefValue(rest[++i], "--article");
          break;
        case "--at":
          if (parsedAt !== undefined) {
            throw new CliUsageError("Podaj tylko jedną flagę --at");
          }
          parsedAt = parseIsoWithTimezone(rest[++i], "--at");
          break;
        case "--json":
          json = true;
          break;
        default:
          throw new CliUsageError(`Nieznana flaga: ${flag}`);
      }
    }

    if (!articleRef) throw new CliUsageError("Wymagana flaga --article <nr|id|slug>");
    if (!parsedAt) throw new CliUsageError("Wymagana flaga --at <ISO-8601 z Z lub ±HH:MM>");

    return {
      command: "schedule-article",
      articleRef,
      atRaw: parsedAt.raw,
      at: parsedAt.date,
      json,
    };
  }

  if (command === "unschedule-article") {
    let articleRef: string | undefined;
    let json = false;

    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i]!;
      switch (flag) {
        case "--article":
          if (articleRef !== undefined) {
            throw new CliUsageError("Podaj tylko jedną flagę --article");
          }
          articleRef = articleRefValue(rest[++i], "--article");
          break;
        case "--json":
          json = true;
          break;
        default:
          throw new CliUsageError(`Nieznana flaga: ${flag}`);
      }
    }

    if (!articleRef) throw new CliUsageError("Wymagana flaga --article <nr|id|slug>");

    return {
      command: "unschedule-article",
      articleRef,
      json,
    };
  }

  if (command === "list-scheduled") {
    let limit = DEFAULT_SCHEDULED_LIMIT;
    let json = false;

    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i]!;
      switch (flag) {
        case "--limit":
          limit = intValue(rest[++i], "--limit", 1, MAX_SCHEDULED_LIMIT);
          break;
        case "--json":
          json = true;
          break;
        default:
          throw new CliUsageError(`Nieznana flaga: ${flag}`);
      }
    }

    return {
      command: "list-scheduled",
      limit,
      json,
    };
  }

  if (command === "publish-scheduled") {
    let dryRun = false;
    let json = false;

    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i]!;
      switch (flag) {
        case "--dry-run":
          dryRun = true;
          break;
        case "--json":
          json = true;
          break;
        default:
          throw new CliUsageError(`Nieznana flaga: ${flag}`);
      }
    }

    return {
      command: "publish-scheduled",
      dryRun,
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
    CF_ZONE_ID: secret("CF_ZONE_ID"),
    CF_CACHE_PURGE_TOKEN: secret("CF_CACHE_PURGE_TOKEN"),
    PUBLIC_SITE_URL: env.PUBLIC_SITE_URL?.trim() || DEFAULT_PUBLIC_SITE_URL,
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
  listArticlesForMedia?: typeof listArticlesForMedia;
  resolveArticleForMedia?: typeof resolveArticleForMedia;
  fetchArticleForMediaAttach?: typeof fetchArticleForMediaAttach;
  updateArticleMedia?: typeof updateArticleMedia;
  updateArticleMediaContent?: typeof updateArticleMediaContent;
  validatePressImageUrl?: typeof validatePressImageUrl;
  fetchExternalImageBuffer?: typeof fetchExternalImageBuffer;
  optimizePressImageWebp?: typeof optimizePressImageWebp;
  uploadOptimizedCoverToR2?: typeof uploadOptimizedCoverToR2;
  uploadOptimizedInlineToR2?: typeof uploadOptimizedInlineToR2;
  generateAiCoverOnly?: typeof generateAiCoverOnly;
  generateSingleInlineAiImage?: typeof generateSingleInlineAiImage;
  regenerateAllArticleAiMedia?: typeof regenerateAllArticleAiMedia;
  purgeCache?: typeof purgeCloudflareUrls;
  scheduleArticle?: typeof scheduleArticle;
  unscheduleArticle?: typeof unscheduleArticle;
  listScheduledArticles?: typeof listScheduledArticles;
  promoteDueScheduledArticles?: typeof promoteDueScheduledArticles;
  fetchBlockedDueScheduledArticles?: typeof fetchBlockedDueScheduledArticles;
  now?: () => Date;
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
      ...(args.asDraft ? { asDraft: true } : {}),
      sourceId: args.sourceId,
      ...(args.category ? { category: args.category } : {}),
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
    const cmd = argv[0] ?? "";
    const isJsonErr = (MEDIA_CLI_COMMANDS.has(cmd) || SCHEDULE_CLI_COMMANDS.has(cmd)) && argv.includes("--json");
    const safeMessage = redactCliError(error, env);
    stdout(isJsonErr ? JSON.stringify({ ok: false, error: safeMessage, code: 2 }) : safeMessage);
    return 2;
  }

  if (args.command === "help") {
    stdout(
      [
        "Użycie:",
        "  run [--dry-run] [--as-draft] [--limit 1..2] [--max-links 1..15] [--source-id UUID] [--category SLUG|NAZWA] [--url URL] [--run-id ID] [--trigger cron|zeroclaw|manual] [--notify-mode telegram|webhook|both|auto] [--json]",
        "  preview-prompt --kind gate|editor|r1|r2|r3|triage [--category ...] [--title ...] [--text-file PATH]",
        "  check-env [--json]",
        "  list-pending-media [--limit 1..50] [--json]",
        '  list-articles [--status all|published|draft|scheduled] [--limit 1..50] [--search "<fraza>"] [--json]',
        "  inspect-media --article <ref> [--json]",
        '  attach-media --article <ref> --image-url HTTPS_URL --attribution "<tekst>" --source-page-url HTTPS_URL [--clear-inline-ai] [--publish] [--force] [--json]',
        '  attach-inline-media --article <ref> --image-url HTTPS_URL --attribution "<tekst>" --source-page-url HTTPS_URL [--alt "<opis>"] [--replace <1..N> | --after-section <1..M> | --position auto] [--force] [--json]',
        "  remove-inline-media --article <ref> (--slot <1..N> | --all | --ai-only) [--force] [--json]",
        "  generate-ai-media --article <ref> [--publish] [--force] [--json]",
        '  regenerate-ai-media --article <ref> --target <cover|inline:N|all> [--prompt-hint "<≤200 zn.>"] [--count <1..3>] [--force] [--json]',
        "  schedule-article --article <nr|id|slug> --at <ISO-8601 z Z lub ±HH:MM> [--json]",
        "  unschedule-article --article <nr|id|slug> [--json]",
        "  list-scheduled [--limit 1..100] [--json]",
        "  publish-scheduled [--dry-run] [--json]",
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

  if (args.command === "list-articles") {
    return runListArticles(args, env, stdout, deps);
  }

  if (args.command === "inspect-media") {
    return runInspectMedia(args, env, stdout, deps);
  }

  if (args.command === "attach-media") {
    return runAttachMedia(args, env, stdout, deps);
  }

  if (args.command === "attach-inline-media") {
    return runAttachInlineMedia(args, env, stdout, deps);
  }

  if (args.command === "remove-inline-media") {
    return runRemoveInlineMedia(args, env, stdout, deps);
  }

  if (args.command === "generate-ai-media") {
    return runGenerateAiMedia(args, env, stdout, deps);
  }

  if (args.command === "regenerate-ai-media") {
    return runRegenerateAiMedia(args, env, stdout, deps);
  }

  if (args.command === "schedule-article") {
    return runScheduleArticle(args, env, stdout, deps);
  }

  if (args.command === "unschedule-article") {
    return runUnscheduleArticle(args, env, stdout, deps);
  }

  if (args.command === "list-scheduled") {
    return runListScheduled(args, env, stdout, deps);
  }

  if (args.command === "publish-scheduled") {
    return runPublishScheduled(args, env, stdout, deps);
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
        ...(args.asDraft ? { asDraft: true } : {}),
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

async function runListArticles(
  args: Extract<CliArgs, { command: "list-articles" }>,
  env: NodeJS.ProcessEnv,
  stdout: (line: string) => void,
  deps: CliDeps
): Promise<number> {
  const makePool = deps.createPool ?? createPool;
  const listArticles = deps.listArticlesForMedia ?? listArticlesForMedia;
  let pool: Pool | null = null;

  try {
    const dbUrl = requireDbUrl(env);
    pool = makePool(dbUrl);
    const rows = await listArticles(pool, {
      status: args.status,
      limit: args.limit,
      search: args.search,
    });
    const items = rows.map((row) => {
      const inspected = inspectArticleMediaHtml(row.text_content ?? "");
      const inlineAiCount = inspected.figures.filter((f) => f.kind === "ai").length;
      const inlinePressCount = inspected.figures.filter((f) => f.kind === "press").length;
      const hasCover = Boolean(row.image_url && row.image_url.trim().length > 0);
      return {
        id: row.id,
        article_no: row.article_no,
        slug: row.slug,
        title: row.title,
        status: row.status,
        media_status: row.media_status,
        needs_human_check: row.needs_human_check,
        has_cover: hasCover,
        image_url: row.image_url,
        image_attribution: row.image_attribution,
        inline_count: inspected.figures.length,
        inline_ai_count: inlineAiCount,
        inline_press_count: inlinePressCount,
        category_name: row.category_name,
        published_at: row.published_at,
        created_at: row.created_at,
      };
    });

    if (args.json) {
      stdout(JSON.stringify({ ok: true, command: "list-articles", count: items.length, items }));
    } else if (items.length === 0) {
      stdout("Brak artykułów spełniających kryteria.");
    } else {
      stdout(
        items
          .map(
            (item) =>
              `#${item.article_no} | ${item.status} | ${item.media_status ?? "-"} | cover=${item.has_cover ? "yes" : "no"} | inline=${item.inline_count}(ai:${item.inline_ai_count},press:${item.inline_press_count}) | ${item.slug ?? "-"} | ${item.title}`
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

async function runInspectMedia(
  args: Extract<CliArgs, { command: "inspect-media" }>,
  env: NodeJS.ProcessEnv,
  stdout: (line: string) => void,
  deps: CliDeps
): Promise<number> {
  const makePool = deps.createPool ?? createPool;
  const resolveArticle = deps.resolveArticleForMedia ?? resolveArticleForMedia;
  let pool: Pool | null = null;

  try {
    const dbUrl = requireDbUrl(env);
    pool = makePool(dbUrl);
    const resolved = await resolveArticle(pool, args.articleRef);
    if (!resolved.ok) {
      return emitMediaError(stdout, args.json, formatArticleResolveError(resolved), env, 2);
    }

    const row = resolved.article;
    const inspected = inspectArticleMediaHtml(row.text_content ?? "");
    const metaByUrl = new Map<string, string>();
    for (const entry of row.inline_media_meta) {
      metaByUrl.set(entry.url.trim(), entry.source_page_url);
    }

    const article = {
      id: row.id,
      article_no: row.article_no,
      slug: row.slug,
      title: row.title,
      status: row.status,
      media_status: row.media_status,
      needs_human_check: row.needs_human_check,
      category_name: row.category_name,
      published_at: row.published_at,
      created_at: row.created_at,
    };

    const cover = {
      url: row.image_url,
      kind: resolveCoverKind(row.image_url, row.image_attribution, row.media_status),
      attribution: row.image_attribution,
      source_page_url: row.image_source_url,
    };

    const inline = inspected.figures.map((fig) => ({
      ...fig,
      source_page_url: metaByUrl.get(fig.src.trim()) ?? null,
    }));

    const sections = inspected.sections;
    const inlineMediaMeta = row.inline_media_meta;

    if (args.json) {
      stdout(
        JSON.stringify({
          ok: true,
          command: "inspect-media",
          article,
          cover,
          inline,
          sections,
          inline_media_meta: inlineMediaMeta,
        })
      );
    } else {
      const lines = [
        `#${article.article_no} (${article.id}) | ${article.status} | media_status=${article.media_status ?? "-"} | ${article.title}`,
        `Cover [${cover.kind}]: ${cover.url ?? "(brak)"}${cover.attribution ? ` | ${cover.attribution}` : ""}`,
        `Inline (${inline.length}):`,
        ...inline.map(
          (fig) =>
            `  [${fig.slot}] ${fig.kind} | ${fig.width ?? "?"}x${fig.height ?? "?"} | ${fig.nearestHeading || "-"} | ${fig.src}`
        ),
        `Sections (${sections.length}):`,
        ...sections.map((sec) => `  [${sec.index}] ${sec.heading}`),
      ];
      stdout(lines.join("\n"));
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
  const fetchImage = deps.fetchExternalImageBuffer ?? fetchExternalImageBuffer;
  const optimizeImage = deps.optimizePressImageWebp ?? optimizePressImageWebp;
  const uploadCover = deps.uploadOptimizedCoverToR2 ?? uploadOptimizedCoverToR2;
  let pool: Pool | null = null;

  try {
    const dbUrl = requireDbUrl(env);
    pool = makePool(dbUrl);
    const resolved = await resolveArticleWithCompat(pool, args.articleId, deps);
    if (!resolved.ok) {
      return emitMediaError(stdout, args.json, formatArticleResolveError(resolved), env, 2);
    }

    const article = resolved.article;
    const stateError = validateArticleForMediaMutation(article, {
      publish: args.publish,
      force: args.force,
    });
    if (stateError) {
      return emitMediaError(stdout, args.json, stateError, env, 2);
    }

    const rawBuffer = await fetchImage(args.imageUrl);
    const optimized = await optimizeImage(rawBuffer);
    const coverSlug = article.slug?.trim() || article.id;
    const uploaded = await uploadCover(optimized.buffer, {
      slug: coverSlug,
      r2: r2ConfigFromEnv(env),
    });

    let clearedInlineAiCount = 0;
    let nextTextContent: string | undefined;
    let nextInlineMediaMeta: InlineMediaMetaEntry[] | undefined;

    if (args.clearInlineAi) {
      const removed = removeInlineFigures(article.text_content ?? "", { mode: "ai-only" });
      clearedInlineAiCount = removed.removedCount;
      if (removed.removedCount > 0) {
        nextTextContent = removed.html;
        nextInlineMediaMeta = reconcileInlineMediaMeta(article.inline_media_meta, removed.html);
      }
    }

    const reconciledRefs = reconcilePressMediaExternalRefs({
      existingExternalRefs: article.external_refs,
      primarySourceUrl: article.source_url,
      cover: {
        sourcePageUrl: args.sourcePageUrl,
        attribution: args.attribution,
      },
      inlineMediaMeta: nextInlineMediaMeta ?? article.inline_media_meta,
    });
    const mediaExternalRefs = toMediaExternalRefsSummary(reconciledRefs);

    const updated = await persistCoverMediaWithCompat(
      pool,
      {
        articleId: article.id,
        imageUrl: uploaded.url,
        imageAttribution: args.attribution,
        imageSourceUrl: args.sourcePageUrl,
        mediaStatus: "ready",
        ...(nextTextContent !== undefined ? { textContent: nextTextContent } : {}),
        ...(nextInlineMediaMeta !== undefined ? { inlineMediaMeta: nextInlineMediaMeta } : {}),
        externalRefs: reconciledRefs.externalRefs,
        publish: args.publish,
      },
      Boolean(args.clearInlineAi),
      deps
    );
    if (!updated) {
      throw new Error("Nie udało się zaktualizować rekordu artykułu w bazie");
    }

    const articleSummary = toArticleMediaSummary(updated, article.article_no);
    const cachePurge = await maybePurgePublishedArticleCache(
      {
        status: articleSummary.status,
        slug: articleSummary.slug ?? article.slug,
        categorySlug: article.category_slug,
      },
      env,
      deps
    );

    if (args.json) {
      stdout(
        JSON.stringify({
          ok: true,
          command: "attach-media",
          article: articleSummary,
          clearedInlineAiCount,
          image: {
            key: uploaded.key,
            url: uploaded.url,
            width: optimized.width,
            height: optimized.height,
            bytes: optimized.bytes,
            quality: optimized.quality,
            contentHash8: uploaded.contentHash8,
          },
          mediaExternalRefs,
          cachePurge,
        })
      );
    } else {
      stdout(
        `OK attach-media #${articleSummary.article_no} id=${articleSummary.id} status=${articleSummary.status} media_status=${articleSummary.media_status ?? "-"} needs_human_check=${articleSummary.needs_human_check} cleared_inline_ai=${clearedInlineAiCount} cache_purge=${formatCachePurgeLabel(cachePurge)} url=${uploaded.url} (${optimized.width}x${optimized.height}, ${optimized.bytes} B, q${optimized.quality})`
      );
    }
    return 0;
  } catch (error) {
    return emitMediaError(stdout, args.json, error, env, 1);
  } finally {
    await pool?.end();
  }
}

async function runAttachInlineMedia(
  args: Extract<CliArgs, { command: "attach-inline-media" }>,
  env: NodeJS.ProcessEnv,
  stdout: (line: string) => void,
  deps: CliDeps
): Promise<number> {
  const makePool = deps.createPool ?? createPool;
  const resolveArticle = deps.resolveArticleForMedia ?? resolveArticleForMedia;
  const updateContent = deps.updateArticleMediaContent ?? updateArticleMediaContent;
  const fetchImage = deps.fetchExternalImageBuffer ?? fetchExternalImageBuffer;
  const optimizeImage = deps.optimizePressImageWebp ?? optimizePressImageWebp;
  const uploadInline = deps.uploadOptimizedInlineToR2 ?? uploadOptimizedInlineToR2;
  let pool: Pool | null = null;

  try {
    const dbUrl = requireDbUrl(env);
    pool = makePool(dbUrl);
    const resolved = await resolveArticle(pool, args.articleRef);
    if (!resolved.ok) {
      return emitMediaError(stdout, args.json, formatArticleResolveError(resolved), env, 2);
    }

    const article = resolved.article;
    const stateError = validateArticleForMediaMutation(article, {
      publish: false,
      force: args.force,
    });
    if (stateError) {
      return emitMediaError(stdout, args.json, stateError, env, 2);
    }

    // Fail-fast walidacja slotu/sekcji/miejsca wstawienia PRZED pobraniem z sieci i uploadem na R2.
    const currentHtml = article.text_content ?? "";
    const inspected = inspectArticleMediaHtml(currentHtml);
    let plannedSlotIndex: number;
    let targetSectionHeading = "";

    if (args.placement.mode === "replace") {
      if (args.placement.slot > inspected.figures.length) {
        return emitMediaError(
          stdout,
          args.json,
          `Slot inline #${args.placement.slot} nie istnieje (artykuł zawiera ${inspected.figures.length} zdjęć inline)`,
          env,
          2
        );
      }
      plannedSlotIndex = args.placement.slot;
      targetSectionHeading = inspected.figures[args.placement.slot - 1]!.nearestHeading;
    } else {
      if (args.placement.mode === "after-section" && args.placement.sectionIndex > inspected.sections.length) {
        return emitMediaError(
          stdout,
          args.json,
          `Sekcja #${args.placement.sectionIndex} nie istnieje (artykuł zawiera ${inspected.sections.length} nagłówków h2)`,
          env,
          2
        );
      }

      const previewPlacement: InlineInsertPlacement = args.placement;
      const previewUrl = "https://preview.invalid/slot-check.webp";
      let previewHtml: string;
      try {
        previewHtml = insertInlineFigure(currentHtml, previewPlacement, {
          src: previewUrl,
          alt: "slot-check",
          width: 1200,
          height: 675,
          kind: "press",
        });
      } catch (error) {
        return emitMediaError(stdout, args.json, error, env, 2);
      }

      const previewFigure = inspectArticleMediaHtml(previewHtml).figures.find(
        (fig) => fig.src === previewUrl
      );
      plannedSlotIndex = previewFigure?.slot ?? inspected.figures.length + 1;
      targetSectionHeading =
        (args.placement.mode === "after-section"
          ? inspected.sections[args.placement.sectionIndex - 1]?.heading
          : undefined) ||
        previewFigure?.nearestHeading ||
        "";
    }

    if (deps.validatePressImageUrl) {
      await deps.validatePressImageUrl(args.imageUrl);
    }
    const rawBuffer = await fetchImage(args.imageUrl);
    const optimized = await optimizeImage(rawBuffer);
    const inlineSlug = article.slug?.trim() || article.id;
    const uploaded = await uploadInline(optimized.buffer, {
      slug: inlineSlug,
      slotIndex: plannedSlotIndex,
      r2: r2ConfigFromEnv(env),
    });

    const resolvedAlt =
      args.alt ??
      buildInlineImageAlt({
        title: article.title,
        sectionHeading: targetSectionHeading,
        slotIndex: plannedSlotIndex,
      });

    const figureSpec: InlineFigureSpec = {
      src: uploaded.url,
      alt: resolvedAlt,
      width: optimized.width,
      height: optimized.height,
      kind: "press",
      caption: args.attribution,
    };

    const nextHtml =
      args.placement.mode === "replace"
        ? replaceInlineFigure(currentHtml, args.placement.slot, figureSpec)
        : insertInlineFigure(currentHtml, args.placement, figureSpec);

    const finalFigures = inspectArticleMediaHtml(nextHtml).figures;
    const finalSlot =
      args.placement.mode === "replace"
        ? args.placement.slot
        : (finalFigures.find((fig) => fig.src.trim() === uploaded.url.trim())?.slot ?? plannedSlotIndex);

    const newMetaEntry: InlineMediaMetaEntry = {
      r2_key: uploaded.key,
      url: uploaded.url,
      attribution: args.attribution,
      source_page_url: args.sourcePageUrl,
      attached_at: new Date().toISOString(),
    };
    const mergedMeta = [
      ...article.inline_media_meta.filter((entry) => entry.url.trim() !== uploaded.url.trim()),
      newMetaEntry,
    ];
    const reconciledMeta = reconcileInlineMediaMeta(mergedMeta, nextHtml);
    const reconciledRefs = reconcilePressMediaExternalRefs({
      existingExternalRefs: article.external_refs,
      primarySourceUrl: article.source_url,
      cover: {
        sourcePageUrl: article.image_source_url,
        attribution: article.image_attribution,
      },
      inlineMediaMeta: reconciledMeta,
    });
    const mediaExternalRefs = toMediaExternalRefsSummary(reconciledRefs);

    const updated = await updateContent(pool, {
      articleId: article.id,
      textContent: nextHtml,
      inlineMediaMeta: reconciledMeta,
      externalRefs: reconciledRefs.externalRefs,
    });
    if (!updated) {
      throw new Error("Nie udało się zaktualizować rekordu artykułu w bazie");
    }

    const articleSummary = toArticleMediaSummary(updated, article.article_no);
    const cachePurge = await maybePurgePublishedArticleCache(
      {
        status: articleSummary.status,
        slug: articleSummary.slug ?? article.slug,
        categorySlug: article.category_slug,
      },
      env,
      deps
    );

    if (args.json) {
      stdout(
        JSON.stringify({
          ok: true,
          command: "attach-inline-media",
          article: articleSummary,
          mode: args.placement.mode,
          slot: finalSlot,
          image: {
            key: uploaded.key,
            url: uploaded.url,
            width: optimized.width,
            height: optimized.height,
            bytes: optimized.bytes,
            quality: optimized.quality,
            contentHash8: uploaded.contentHash8,
          },
          inlineCount: finalFigures.length,
          mediaExternalRefs,
          cachePurge,
        })
      );
    } else {
      stdout(
        `OK attach-inline-media #${articleSummary.article_no} mode=${args.placement.mode} slot=${finalSlot} inlineCount=${finalFigures.length} cache_purge=${formatCachePurgeLabel(cachePurge)} url=${uploaded.url} (${optimized.width}x${optimized.height}, ${optimized.bytes} B, q${optimized.quality})`
      );
    }
    return 0;
  } catch (error) {
    return emitMediaError(stdout, args.json, error, env, 1);
  } finally {
    await pool?.end();
  }
}

async function runRemoveInlineMedia(
  args: Extract<CliArgs, { command: "remove-inline-media" }>,
  env: NodeJS.ProcessEnv,
  stdout: (line: string) => void,
  deps: CliDeps
): Promise<number> {
  const makePool = deps.createPool ?? createPool;
  const resolveArticle = deps.resolveArticleForMedia ?? resolveArticleForMedia;
  const updateContent = deps.updateArticleMediaContent ?? updateArticleMediaContent;
  let pool: Pool | null = null;

  try {
    const dbUrl = requireDbUrl(env);
    pool = makePool(dbUrl);
    const resolved = await resolveArticle(pool, args.articleRef);
    if (!resolved.ok) {
      return emitMediaError(stdout, args.json, formatArticleResolveError(resolved), env, 2);
    }

    const article = resolved.article;
    const stateError = validateArticleForMediaMutation(article, {
      publish: false,
      force: args.force,
    });
    if (stateError) {
      return emitMediaError(stdout, args.json, stateError, env, 2);
    }

    const currentHtml = article.text_content ?? "";
    if (args.selector.mode === "slot") {
      const inspected = inspectArticleMediaHtml(currentHtml);
      if (args.selector.slot > inspected.figures.length) {
        return emitMediaError(
          stdout,
          args.json,
          `Slot inline #${args.selector.slot} nie istnieje (artykuł zawiera ${inspected.figures.length} zdjęć inline)`,
          env,
          2
        );
      }
    }

    const removed = removeInlineFigures(currentHtml, args.selector);
    const reconciledMeta = reconcileInlineMediaMeta(article.inline_media_meta, removed.html);
    const remainingInlineCount = inspectArticleMediaHtml(removed.html).figures.length;

    let mediaExternalRefs: CliMediaExternalRefsSummary = {
      count: countPressMediaExternalRefs(article.external_refs),
      added: 0,
      removed: 0,
    };
    let articleSummary = toArticleMediaSummary(article, article.article_no);
    if (removed.removedCount > 0) {
      const reconciledRefs = reconcilePressMediaExternalRefs({
        existingExternalRefs: article.external_refs,
        primarySourceUrl: article.source_url,
        cover: {
          sourcePageUrl: article.image_source_url,
          attribution: article.image_attribution,
        },
        inlineMediaMeta: reconciledMeta,
      });
      mediaExternalRefs = toMediaExternalRefsSummary(reconciledRefs);
      const updated = await updateContent(pool, {
        articleId: article.id,
        textContent: removed.html,
        inlineMediaMeta: reconciledMeta,
        externalRefs: reconciledRefs.externalRefs,
      });
      if (!updated) {
        throw new Error("Nie udało się zaktualizować rekordu artykułu w bazie");
      }
      articleSummary = toArticleMediaSummary(updated, article.article_no);
    }

    const cachePurge = await maybePurgePublishedArticleCache(
      {
        status: articleSummary.status,
        slug: articleSummary.slug ?? article.slug,
        categorySlug: article.category_slug,
        changed: removed.removedCount > 0,
      },
      env,
      deps
    );

    if (args.json) {
      stdout(
        JSON.stringify({
          ok: true,
          command: "remove-inline-media",
          article: articleSummary,
          mode: args.selector.mode,
          removedCount: removed.removedCount,
          remainingInlineCount,
          mediaExternalRefs,
          cachePurge,
        })
      );
    } else {
      stdout(
        `OK remove-inline-media #${articleSummary.article_no} mode=${args.selector.mode} removed=${removed.removedCount} remaining=${remainingInlineCount} cache_purge=${formatCachePurgeLabel(cachePurge)}`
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
  const generateAiCover = deps.generateAiCoverOnly ?? generateAiCoverOnly;
  let pool: Pool | null = null;

  try {
    const dbUrl = requireDbUrl(env);
    pool = makePool(dbUrl);
    const resolved = await resolveArticleWithCompat(pool, args.articleId, deps);
    if (!resolved.ok) {
      return emitMediaError(stdout, args.json, formatArticleResolveError(resolved), env, 2);
    }

    const article = resolved.article;
    const stateError = validateArticleForMediaMutation(article, {
      publish: args.publish,
      force: args.force,
    });
    if (stateError) {
      return emitMediaError(stdout, args.json, stateError, env, 2);
    }

    const coverSlug = article.slug?.trim() || article.id;
    const generated = await generateAiCover({
      slug: coverSlug,
      title: article.title,
      category: resolveArticleCategory(article.category_name),
      techSummary: extractTechSummary(article.tech_summary),
      image: imageConfigFromEnv(env),
      r2: r2ConfigFromEnv(env),
    });

    const reconciledRefs = reconcilePressMediaExternalRefs({
      existingExternalRefs: article.external_refs,
      primarySourceUrl: article.source_url,
      cover: {
        sourcePageUrl: null,
        attribution: null,
      },
      inlineMediaMeta: article.inline_media_meta,
    });
    const mediaExternalRefs = toMediaExternalRefsSummary(reconciledRefs);

    const updated = await persistCoverMediaWithCompat(
      pool,
      {
        articleId: article.id,
        imageUrl: generated.url,
        imageAttribution: null,
        imageSourceUrl: null,
        mediaStatus: "ai",
        externalRefs: reconciledRefs.externalRefs,
        publish: args.publish,
      },
      false,
      deps
    );
    if (!updated) {
      throw new Error("Nie udało się zaktualizować rekordu artykułu w bazie");
    }

    const articleSummary = toArticleMediaSummary(updated, article.article_no);
    const cachePurge = await maybePurgePublishedArticleCache(
      {
        status: articleSummary.status,
        slug: articleSummary.slug ?? article.slug,
        categorySlug: article.category_slug,
      },
      env,
      deps
    );

    if (args.json) {
      stdout(
        JSON.stringify({
          ok: true,
          command: "generate-ai-media",
          article: articleSummary,
          image: {
            key: generated.key,
            url: generated.url,
            bytes: generated.bytes,
            contentHash8: generated.contentHash8,
            provider: generated.provider,
          },
          mediaExternalRefs,
          cachePurge,
        })
      );
    } else {
      stdout(
        `OK generate-ai-media #${articleSummary.article_no} id=${articleSummary.id} status=${articleSummary.status} media_status=${articleSummary.media_status ?? "-"} needs_human_check=${articleSummary.needs_human_check} provider=${generated.provider} cache_purge=${formatCachePurgeLabel(cachePurge)} url=${generated.url} (${generated.bytes} B)`
      );
    }
    return 0;
  } catch (error) {
    return emitMediaError(stdout, args.json, error, env, 1);
  } finally {
    await pool?.end();
  }
}

async function runRegenerateAiMedia(
  args: Extract<CliArgs, { command: "regenerate-ai-media" }>,
  env: NodeJS.ProcessEnv,
  stdout: (line: string) => void,
  deps: CliDeps
): Promise<number> {
  const makePool = deps.createPool ?? createPool;
  const resolveArticle = deps.resolveArticleForMedia ?? resolveArticleForMedia;
  const updateContent = deps.updateArticleMediaContent ?? updateArticleMediaContent;
  const generateAiCover = deps.generateAiCoverOnly ?? generateAiCoverOnly;
  const generateSingleInline = deps.generateSingleInlineAiImage ?? generateSingleInlineAiImage;
  const regenerateAll = deps.regenerateAllArticleAiMedia ?? regenerateAllArticleAiMedia;
  let pool: Pool | null = null;

  try {
    const dbUrl = requireDbUrl(env);
    pool = makePool(dbUrl);
    const resolved = await resolveArticle(pool, args.articleRef);
    if (!resolved.ok) {
      return emitMediaError(stdout, args.json, formatArticleResolveError(resolved), env, 2);
    }

    const article = resolved.article;
    const stateError = validateArticleForMediaMutation(article, {
      publish: false,
      force: args.force,
    });
    if (stateError) {
      return emitMediaError(stdout, args.json, stateError, env, 2);
    }

    const currentHtml = article.text_content ?? "";
    if (args.target.kind === "inline") {
      const inspected = inspectArticleMediaHtml(currentHtml);
      if (args.target.slot > inspected.figures.length) {
        return emitMediaError(
          stdout,
          args.json,
          `Slot inline #${args.target.slot} nie istnieje (artykuł zawiera ${inspected.figures.length} zdjęć inline)`,
          env,
          2
        );
      }
    }

    const slug = article.slug?.trim() || article.id;
    const category = resolveArticleCategory(article.category_name);
    const techSummary = extractTechSummary(article.tech_summary);
    const image = imageConfigFromEnv(env);
    const r2 = r2ConfigFromEnv(env);

    if (args.target.kind === "cover") {
      const generated = await generateAiCover({
        slug,
        title: article.title,
        category,
        techSummary,
        promptHint: args.promptHint ?? null,
        image,
        r2,
      });

      const reconciledRefs = reconcilePressMediaExternalRefs({
        existingExternalRefs: article.external_refs,
        primarySourceUrl: article.source_url,
        cover: {
          sourcePageUrl: null,
          attribution: null,
        },
        inlineMediaMeta: article.inline_media_meta,
      });
      const mediaExternalRefs = toMediaExternalRefsSummary(reconciledRefs);

      const updated = await updateContent(pool, {
        articleId: article.id,
        imageUrl: generated.url,
        imageAttribution: null,
        imageSourceUrl: null,
        mediaStatus: "ai",
        externalRefs: reconciledRefs.externalRefs,
      });
      if (!updated) {
        throw new Error("Nie udało się zaktualizować rekordu artykułu w bazie");
      }

      const articleSummary = toArticleMediaSummary(updated, article.article_no);
      const cachePurge = await maybePurgePublishedArticleCache(
        {
          status: articleSummary.status,
          slug: articleSummary.slug ?? article.slug,
          categorySlug: article.category_slug,
        },
        env,
        deps
      );
      const coverPayload = {
        key: generated.key,
        url: generated.url,
        bytes: generated.bytes,
        contentHash8: generated.contentHash8,
      };

      if (args.json) {
        stdout(
          JSON.stringify({
            ok: true,
            command: "regenerate-ai-media",
            target: args.target.raw,
            article: articleSummary,
            provider: generated.provider,
            cover: coverPayload,
            mediaExternalRefs,
            cachePurge,
          })
        );
      } else {
        stdout(
          `OK regenerate-ai-media #${articleSummary.article_no} target=cover provider=${generated.provider} cache_purge=${formatCachePurgeLabel(cachePurge)} url=${generated.url} (${generated.bytes} B)`
        );
      }
      return 0;
    }

    if (args.target.kind === "inline") {
      const ctx = extractInlineSlotContext(currentHtml, args.target.slot);
      const generated = await generateSingleInline({
        slug,
        title: article.title,
        category,
        slotIndex: args.target.slot,
        sectionHeading: ctx.sectionHeading,
        sectionExcerpt: ctx.sectionExcerpt,
        techSummary,
        promptHint: args.promptHint ?? null,
        image,
        r2,
      });

      const nextHtml = replaceInlineFigure(currentHtml, args.target.slot, {
        src: generated.url,
        alt: generated.alt,
        width: generated.width,
        height: generated.height,
        kind: "ai",
        caption: null,
      });
      const reconciledMeta = reconcileInlineMediaMeta(article.inline_media_meta, nextHtml);
      const reconciledRefs = reconcilePressMediaExternalRefs({
        existingExternalRefs: article.external_refs,
        primarySourceUrl: article.source_url,
        cover: {
          sourcePageUrl: article.image_source_url,
          attribution: article.image_attribution,
        },
        inlineMediaMeta: reconciledMeta,
      });
      const mediaExternalRefs = toMediaExternalRefsSummary(reconciledRefs);

      const updated = await updateContent(pool, {
        articleId: article.id,
        textContent: nextHtml,
        inlineMediaMeta: reconciledMeta,
        externalRefs: reconciledRefs.externalRefs,
      });
      if (!updated) {
        throw new Error("Nie udało się zaktualizować rekordu artykułu w bazie");
      }

      const articleSummary = toArticleMediaSummary(updated, article.article_no);
      const cachePurge = await maybePurgePublishedArticleCache(
        {
          status: articleSummary.status,
          slug: articleSummary.slug ?? article.slug,
          categorySlug: article.category_slug,
        },
        env,
        deps
      );
      const inlinePayload = [
        {
          slot: args.target.slot,
          key: generated.key,
          url: generated.url,
          width: generated.width,
          height: generated.height,
          bytes: generated.bytes,
          contentHash8: generated.contentHash8,
          alt: generated.alt,
        },
      ];

      if (args.json) {
        stdout(
          JSON.stringify({
            ok: true,
            command: "regenerate-ai-media",
            target: args.target.raw,
            article: articleSummary,
            provider: generated.provider,
            inline: inlinePayload,
            mediaExternalRefs,
            cachePurge,
          })
        );
      } else {
        stdout(
          `OK regenerate-ai-media #${articleSummary.article_no} target=${args.target.raw} provider=${generated.provider} cache_purge=${formatCachePurgeLabel(cachePurge)} url=${generated.url} (${generated.bytes} B)`
        );
      }
      return 0;
    }

    // target.kind === "all"
    const regenerated = await regenerateAll({
      slug,
      title: article.title,
      category,
      textContent: currentHtml,
      techSummary,
      count: args.count,
      promptHint: args.promptHint ?? null,
      image,
      r2,
    });

    const reconciledRefs = reconcilePressMediaExternalRefs({
      existingExternalRefs: article.external_refs,
      primarySourceUrl: article.source_url,
      cover: {
        sourcePageUrl: null,
        attribution: null,
      },
      inlineMediaMeta: [],
    });
    const mediaExternalRefs = toMediaExternalRefsSummary(reconciledRefs);

    const updated = await updateContent(pool, {
      articleId: article.id,
      imageUrl: regenerated.cover.url,
      imageAttribution: null,
      imageSourceUrl: null,
      mediaStatus: "ai",
      textContent: regenerated.textContent,
      inlineMediaMeta: [],
      externalRefs: reconciledRefs.externalRefs,
    });
    if (!updated) {
      throw new Error("Nie udało się zaktualizować rekordu artykułu w bazie");
    }

    const articleSummary = toArticleMediaSummary(updated, article.article_no);
    const cachePurge = await maybePurgePublishedArticleCache(
      {
        status: articleSummary.status,
        slug: articleSummary.slug ?? article.slug,
        categorySlug: article.category_slug,
      },
      env,
      deps
    );
    const coverPayload = {
      key: regenerated.cover.key,
      url: regenerated.cover.url,
      bytes: regenerated.cover.bytes,
      contentHash8: regenerated.cover.contentHash8,
    };
    const inlinePayload = regenerated.inline.map((item) => ({
      slot: item.slotIndex,
      key: item.key,
      url: item.url,
      width: item.width,
      height: item.height,
      bytes: item.bytes,
      contentHash8: item.contentHash8,
      alt: item.alt,
    }));

    if (args.json) {
      stdout(
        JSON.stringify({
          ok: true,
          command: "regenerate-ai-media",
          target: args.target.raw,
          article: articleSummary,
          provider: regenerated.provider,
          cover: coverPayload,
          inline: inlinePayload,
          mediaExternalRefs,
          cachePurge,
        })
      );
    } else {
      stdout(
        `OK regenerate-ai-media #${articleSummary.article_no} target=all provider=${regenerated.provider} cache_purge=${formatCachePurgeLabel(cachePurge)} cover=${regenerated.cover.url} inline=${inlinePayload.length}`
      );
    }
    return 0;
  } catch (error) {
    return emitMediaError(stdout, args.json, error, env, 1);
  } finally {
    await pool?.end();
  }
}

async function runScheduleArticle(
  args: Extract<CliArgs, { command: "schedule-article" }>,
  env: NodeJS.ProcessEnv,
  stdout: (line: string) => void,
  deps: CliDeps
): Promise<number> {
  const now = (deps.now ?? (() => new Date()))();
  if (args.at.getTime() <= now.getTime()) {
    return emitMediaError(
      stdout,
      args.json,
      "Odmowa: data --at musi być w przyszłości (późniejsza niż obecny czas)",
      env,
      2
    );
  }

  const makePool = deps.createPool ?? createPool;
  const resolveArticle = deps.resolveArticleForMedia ?? resolveArticleForMedia;
  const schedule = deps.scheduleArticle ?? scheduleArticle;
  let pool: Pool | null = null;

  try {
    const dbUrl = requireDbUrl(env);
    pool = makePool(dbUrl);
    const resolved = await resolveArticle(pool, args.articleRef);
    if (!resolved.ok) {
      return emitMediaError(stdout, args.json, formatArticleResolveError(resolved), env, 2);
    }

    const article = resolved.article;
    const updated = await schedule(pool, article.id, args.at);
    if (!updated) {
      const reasons = collectScheduleRefusalReasons(article);
      return emitMediaError(
        stdout,
        args.json,
        `Odmowa zaplanowania artykułu #${article.article_no}: ${reasons.join(", ")}`,
        env,
        2
      );
    }

    const dual = formatDualTimestamp(updated.published_at ?? args.at);
    const summary = {
      id: updated.id,
      article_no: updated.article_no,
      slug: updated.slug,
      title: updated.title,
      status: updated.status,
      category_slug: updated.category_slug,
      media_status: updated.media_status,
      needs_human_check: updated.needs_human_check,
      published_at: dual?.utc ?? args.at.toISOString(),
      published_at_utc: dual?.utc ?? args.at.toISOString(),
      published_at_warsaw: dual?.warsaw ?? null,
    };

    if (args.json) {
      stdout(JSON.stringify({ ok: true, command: "schedule-article", article: summary }));
    } else {
      stdout(
        `OK schedule-article #${summary.article_no} (${summary.slug ?? "-"}) | UTC: ${summary.published_at_utc} | Europe/Warsaw: ${summary.published_at_warsaw ?? "-"}`
      );
    }
    return 0;
  } catch (error) {
    return emitMediaError(stdout, args.json, error, env, 1);
  } finally {
    await pool?.end();
  }
}

async function runUnscheduleArticle(
  args: Extract<CliArgs, { command: "unschedule-article" }>,
  env: NodeJS.ProcessEnv,
  stdout: (line: string) => void,
  deps: CliDeps
): Promise<number> {
  const makePool = deps.createPool ?? createPool;
  const resolveArticle = deps.resolveArticleForMedia ?? resolveArticleForMedia;
  const unschedule = deps.unscheduleArticle ?? unscheduleArticle;
  let pool: Pool | null = null;

  try {
    const dbUrl = requireDbUrl(env);
    pool = makePool(dbUrl);
    const resolved = await resolveArticle(pool, args.articleRef);
    if (!resolved.ok) {
      return emitMediaError(stdout, args.json, formatArticleResolveError(resolved), env, 2);
    }

    const article = resolved.article;
    const updated = await unschedule(pool, article.id);
    if (!updated) {
      const reason =
        article.status !== "scheduled"
          ? `artykuł ma status=${article.status} (dozwolone wyłącznie scheduled)`
          : "stan artykułu zmienił się równolegle";
      return emitMediaError(
        stdout,
        args.json,
        `Odmowa cofnięcia planu publikacji artykułu #${article.article_no}: ${reason}`,
        env,
        2
      );
    }

    const summary = {
      id: updated.id,
      article_no: updated.article_no,
      slug: updated.slug,
      title: updated.title,
      status: updated.status,
      category_slug: updated.category_slug,
      media_status: updated.media_status,
      needs_human_check: updated.needs_human_check,
      published_at: null,
    };

    if (args.json) {
      stdout(JSON.stringify({ ok: true, command: "unschedule-article", article: summary }));
    } else {
      stdout(
        `OK unschedule-article #${summary.article_no} (${summary.slug ?? "-"}) -> status=draft, published_at=NULL`
      );
    }
    return 0;
  } catch (error) {
    return emitMediaError(stdout, args.json, error, env, 1);
  } finally {
    await pool?.end();
  }
}

async function runListScheduled(
  args: Extract<CliArgs, { command: "list-scheduled" }>,
  env: NodeJS.ProcessEnv,
  stdout: (line: string) => void,
  deps: CliDeps
): Promise<number> {
  const makePool = deps.createPool ?? createPool;
  const listScheduled = deps.listScheduledArticles ?? listScheduledArticles;
  let pool: Pool | null = null;

  try {
    const dbUrl = requireDbUrl(env);
    pool = makePool(dbUrl);
    const rows = await listScheduled(pool, args.limit);
    const items = rows.map(formatScheduledListItem);

    if (args.json) {
      stdout(JSON.stringify({ ok: true, command: "list-scheduled", count: items.length, items }));
    } else if (items.length === 0) {
      stdout("Brak zaplanowanych artykułów (status=scheduled).");
    } else {
      stdout(
        items
          .map(
            (item) =>
              `#${item.article_no} | UTC: ${item.published_at_utc ?? "-"} | Europe/Warsaw: ${item.published_at_warsaw ?? "-"} | ${item.category_slug ?? "-"} | ${item.slug ?? "-"} | ${item.title}`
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

async function runPublishScheduled(
  args: Extract<CliArgs, { command: "publish-scheduled" }>,
  env: NodeJS.ProcessEnv,
  stdout: (line: string) => void,
  deps: CliDeps
): Promise<number> {
  const makePool = deps.createPool ?? createPool;
  const listScheduled = deps.listScheduledArticles ?? listScheduledArticles;
  const promote = deps.promoteDueScheduledArticles ?? promoteDueScheduledArticles;
  const fetchBlocked = deps.fetchBlockedDueScheduledArticles ?? fetchBlockedDueScheduledArticles;
  const sendTelegram = deps.sendTelegramMessage ?? sendTelegramMessage;
  const now = (deps.now ?? (() => new Date()))();
  let pool: Pool | null = null;

  try {
    const dbUrl = requireDbUrl(env);
    pool = makePool(dbUrl);

    if (args.dryRun) {
      const [scheduledRows, blockedRows] = await Promise.all([
        listScheduled(pool, MAX_SCHEDULED_LIMIT),
        fetchBlocked(pool),
      ]);
      const blockedIds = new Set(blockedRows.map((row) => row.id));
      const wouldPromote = scheduledRows
        .filter((row) => {
          if (blockedIds.has(row.id) || !row.published_at) return false;
          const ts = new Date(row.published_at).getTime();
          if (Number.isNaN(ts) || ts > now.getTime()) return false;
          if (!row.slug || row.slug.trim().length === 0) return false;
          if ((row.media_status ?? "ready") === "pending_media") return false;
          if (row.needs_human_check) return false;
          return true;
        })
        .map(formatScheduledListItem);
      const blocked = blockedRows.map(formatBlockedScheduledItem);

      if (args.json) {
        stdout(
          JSON.stringify({
            ok: true,
            command: "publish-scheduled",
            dryRun: true,
            wouldPromote,
            blocked,
          })
        );
      } else {
        const lines = [
          `DRY-RUN publish-scheduled: wouldPromote=${wouldPromote.length} blocked=${blocked.length}`,
          ...wouldPromote.map(
            (item) =>
              `  [wouldPromote] #${item.article_no} | ${item.slug ?? "-"} | UTC: ${item.published_at_utc ?? "-"} | Europe/Warsaw: ${item.published_at_warsaw ?? "-"}`
          ),
          ...blocked.map(
            (item) =>
              `  [blocked] #${item.article_no} | ${item.slug ?? "-"} | powody: ${item.missing_reasons.join(", ")}`
          ),
        ];
        stdout(lines.join("\n"));
      }
      return 0;
    }

    const promotedRows = await promote(pool);
    const blockedRows = await fetchBlocked(pool);

    const cachePurge: Array<{
      id: string;
      article_no: number;
      slug: string | null;
      attempted: boolean;
      purged: boolean;
      reason?: string;
    }> = [];

    for (const item of promotedRows) {
      const purgeRes = await maybePurgePublishedArticleCache(
        {
          status: "published",
          slug: item.slug,
          categorySlug: item.category_slug,
        },
        env,
        deps
      );
      cachePurge.push({
        id: item.id,
        article_no: item.article_no,
        slug: item.slug,
        ...purgeRes,
      });
    }

    let telegramNotified = false;
    let telegramSent = false;
    if (promotedRows.length > 0 || blockedRows.length > 0) {
      telegramNotified = true;
      const text = formatScheduledPublishMessage({
        promoted: promotedRows,
        blocked: blockedRows,
      });
      try {
        telegramSent = await sendTelegram(text, notifyDepsFromConfig(env));
      } catch {
        telegramSent = false;
      }
    }

    const promoted = promotedRows.map(formatPromotedScheduledItem);
    const blocked = blockedRows.map(formatBlockedScheduledItem);

    if (args.json) {
      stdout(
        JSON.stringify({
          ok: true,
          command: "publish-scheduled",
          dryRun: false,
          promoted,
          blocked,
          cachePurge,
          telegramNotified,
          telegramSent,
        })
      );
    } else if (promoted.length === 0 && blocked.length === 0) {
      stdout("Brak zaplanowanych artykułów gotowych do publikacji.");
    } else {
      const purgeById = new Map(cachePurge.map((p) => [p.id, p]));
      const lines = [
        `OK publish-scheduled: promoted=${promoted.length} blocked=${blocked.length} telegram=${telegramNotified ? (telegramSent ? "sent" : "failed") : "skipped"}`,
        ...promoted.map((item) => {
          const p = purgeById.get(item.id);
          const label = p ? formatCachePurgeLabel(p) : "skipped";
          return `  [promoted] #${item.article_no} | ${item.slug ?? "-"} | cache_purge=${label}`;
        }),
        ...blocked.map(
          (item) =>
            `  [blocked] #${item.article_no} | ${item.slug ?? "-"} | powody: ${item.missing_reasons.join(", ")}`
        ),
      ];
      stdout(lines.join("\n"));
    }
    return 0;
  } catch (error) {
    return emitMediaError(stdout, args.json, error, env, 1);
  } finally {
    await pool?.end();
  }
}

const WARSAW_FORMATTER = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Warsaw",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
  timeZoneName: "shortOffset",
});

function formatDualTimestamp(value: Date | string | null): { utc: string; warsaw: string } | null {
  if (value === null) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = WARSAW_FORMATTER.formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? "";
  const rawHour = pick("hour");
  const hour = rawHour === "24" ? "00" : rawHour;
  const tzName = pick("timeZoneName");
  return {
    utc: date.toISOString(),
    warsaw: `${pick("year")}-${pick("month")}-${pick("day")} ${hour}:${pick("minute")}:${pick("second")}${tzName ? ` ${tzName}` : ""}`,
  };
}

function collectScheduleRefusalReasons(
  article: Pick<ArticleForMediaRow, "status" | "slug" | "category_id" | "media_status" | "needs_human_check">
): string[] {
  const reasons: string[] = [];
  if (article.status === "rejected" || article.status === "published") {
    reasons.push(`status=${article.status}`);
  }
  if (!article.slug || article.slug.trim().length === 0) {
    reasons.push("brak slug");
  }
  if (!article.category_id || article.category_id.trim().length === 0) {
    reasons.push("brak category_id");
  }
  if ((article.media_status ?? "ready") === "pending_media") {
    reasons.push("media_status=pending_media");
  }
  if (article.needs_human_check) {
    reasons.push("needs_human_check=true");
  }
  if (reasons.length === 0) {
    reasons.push("stan artykułu nie pozwala na zaplanowanie (możliwa równoległa zmiana)");
  }
  return reasons;
}

function formatScheduledListItem(row: ScheduledArticleRow) {
  const dual = formatDualTimestamp(row.published_at);
  return {
    id: row.id,
    article_no: row.article_no,
    slug: row.slug,
    title: row.title,
    category_slug: row.category_slug,
    media_status: row.media_status,
    needs_human_check: row.needs_human_check,
    published_at: dual?.utc ?? null,
    published_at_utc: dual?.utc ?? null,
    published_at_warsaw: dual?.warsaw ?? null,
  };
}

function formatPromotedScheduledItem(row: PromotedScheduledArticleRow) {
  const dual = formatDualTimestamp(row.published_at);
  return {
    id: row.id,
    article_no: row.article_no,
    slug: row.slug,
    title: row.title,
    category_slug: row.category_slug,
    published_at: dual?.utc ?? null,
    published_at_utc: dual?.utc ?? null,
    published_at_warsaw: dual?.warsaw ?? null,
  };
}

function formatBlockedScheduledItem(row: BlockedDueScheduledArticleRow) {
  const dual = formatDualTimestamp(row.published_at);
  return {
    id: row.id,
    article_no: row.article_no,
    slug: row.slug,
    title: row.title,
    category_id: row.category_id,
    category_slug: row.category_slug,
    media_status: row.media_status,
    needs_human_check: row.needs_human_check,
    published_at: dual?.utc ?? null,
    published_at_utc: dual?.utc ?? null,
    published_at_warsaw: dual?.warsaw ?? null,
    missing_reasons: row.missing_reasons,
  };
}

function parseIsoWithTimezone(raw: string | undefined, flag: string): { raw: string; date: Date } {
  const v = value(raw, flag).trim();
  const match = ISO_WITH_TZ_RE.exec(v);
  if (!match) {
    throw new CliUsageError(
      `${flag} musi być datą ISO-8601 z jawnym offsetem strefy czasowej (Z lub ±HH:MM), np. 2026-12-30T10:00:00+01:00`
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new CliUsageError(`${flag} zawiera nieprawidłową datę lub godzinę`);
  }
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    throw new CliUsageError(`${flag} zawiera nieistniejącą datę kalendarzową`);
  }
  if (match[8] !== "Z") {
    const tzHour = Number(match[10]);
    const tzMinute = Number(match[11]);
    if (tzHour > 23 || tzMinute > 59) {
      throw new CliUsageError(`${flag} zawiera nieprawidłowy offset strefy czasowej`);
    }
  }
  const parsed = new Date(v);
  if (Number.isNaN(parsed.getTime())) {
    throw new CliUsageError(`${flag} nie jest poprawną datą ISO-8601`);
  }
  return { raw: v, date: parsed };
}

async function resolveArticleWithCompat(
  pool: Pool,
  ref: string,
  deps: CliDeps
): Promise<ResolveArticleForMediaResult> {
  if (deps.resolveArticleForMedia) {
    return deps.resolveArticleForMedia(pool, ref);
  }
  if (deps.fetchArticleForMediaAttach) {
    const legacy = await deps.fetchArticleForMediaAttach(pool, ref);
    if (!legacy) return { ok: false, reason: "not_found" };
    return {
      ok: true,
      article: adaptLegacyArticleForMedia(legacy),
    };
  }
  return resolveArticleForMedia(pool, ref);
}

function adaptLegacyArticleForMedia(row: ArticleForMediaAttachRow): ArticleForMediaRow {
  return {
    id: row.id,
    article_no: 0,
    slug: row.slug,
    title: row.title,
    source_url: row.source_url,
    status: row.status,
    media_status: row.media_status,
    needs_human_check: row.needs_human_check,
    image_url: null,
    image_attribution: null,
    image_source_url: null,
    inline_media_meta: [],
    external_refs: row.external_refs ?? null,
    text_content: null,
    tech_summary: row.tech_summary,
    category_id: row.category_id,
    category_name: row.category_name,
    category_slug: null,
    published_at: null,
    created_at: new Date(0),
  };
}

async function persistCoverMediaWithCompat(
  pool: Pool,
  input: {
    articleId: string;
    imageUrl: string | null;
    imageAttribution: string | null;
    imageSourceUrl: string | null;
    mediaStatus: MediaStatus | null;
    textContent?: string | null;
    inlineMediaMeta?: InlineMediaMetaEntry[];
    externalRefs?: unknown[] | null;
    publish?: boolean;
  },
  requireContentUpdate: boolean,
  deps: CliDeps
) {
  if (requireContentUpdate || deps.updateArticleMediaContent) {
    const updateContent = deps.updateArticleMediaContent ?? updateArticleMediaContent;
    return updateContent(pool, input);
  }
  if (deps.updateArticleMedia) {
    return deps.updateArticleMedia(pool, {
      articleId: input.articleId,
      imageUrl: input.imageUrl,
      imageAttribution: input.imageAttribution,
      imageSourceUrl: input.imageSourceUrl,
      mediaStatus: input.mediaStatus,
      ...(input.externalRefs !== undefined ? { externalRefs: input.externalRefs } : {}),
      publish: input.publish,
    });
  }
  return updateArticleMediaContent(pool, input);
}

function formatArticleResolveError(
  result: Extract<ResolveArticleForMediaResult, { ok: false }>
): string {
  if (result.reason === "ambiguous") {
    const matches = (result.matches ?? [])
      .map((m) => `#${m.article_no} (${m.id.slice(0, 8)}…, ${m.slug ?? "-"}: ${m.title})`)
      .join("; ");
    return matches
      ? `Niejednoznaczna referencja artykułu — pasuje wiele wpisów: ${matches}`
      : "Niejednoznaczna referencja artykułu — podaj pełny UUID, numer #article_no lub dokładny slug";
  }
  if (result.reason === "invalid") {
    return "Nieprawidłowa referencja artykułu (podaj UUID, #numer, prefiks UUID ≥8 hex lub slug)";
  }
  return "Nie znaleziono artykułu dla podanej referencji";
}

function validateArticleForMediaMutation(
  article: Pick<ArticleForMediaRow, "status" | "slug" | "category_id">,
  opts: { publish: boolean; force: boolean }
): string | null {
  if (article.status === "rejected") {
    return "Odmowa: nie wolno modyfikować odrzuconego artykułu (status=rejected)";
  }
  if (article.status === "published" && !opts.force) {
    return "Odmowa: artykuł jest już opublikowany (status=published); podaj jawnie --force";
  }
  if (article.status === "scheduled" && !opts.force) {
    return "Odmowa: artykuł jest zaplanowany do publikacji (status=scheduled); podaj jawnie --force";
  }
  if (opts.publish) {
    if (article.status === "scheduled") {
      return "Odmowa: nie można użyć --publish na artykule ze status=scheduled (najpierw użyj unschedule-article)";
    }
    if (!article.slug || article.slug.trim().length === 0) {
      return "Odmowa: publikacja (--publish) wymaga niepustego pola slug";
    }
    if (!article.category_id || article.category_id.trim().length === 0) {
      return "Odmowa: publikacja (--publish) wymaga przypisanego category_id";
    }
  }
  return null;
}

function resolveCoverKind(
  imageUrl: string | null,
  imageAttribution: string | null,
  mediaStatus: MediaStatus | null
): "press" | "ai" | "default" | "missing" {
  const url = imageUrl?.trim() ?? "";
  if (!url) return "missing";
  if (url.includes("/defaults/") || mediaStatus === "default") return "default";
  if ((imageAttribution && imageAttribution.trim().length > 0) || mediaStatus === "ready") {
    return "press";
  }
  return "ai";
}

function toArticleMediaSummary(
  row: {
    id: string;
    article_no?: number;
    slug: string | null;
    status: ArticleStatus;
    image_url: string | null;
    image_attribution: string | null;
    image_source_url: string | null;
    media_status: MediaStatus | null;
    needs_human_check: boolean;
    published_at: Date | null;
  },
  fallbackArticleNo: number
) {
  return {
    id: row.id,
    article_no: row.article_no ?? fallbackArticleNo,
    slug: row.slug,
    status: row.status,
    image_url: row.image_url,
    image_attribution: row.image_attribution,
    image_source_url: row.image_source_url,
    media_status: row.media_status,
    needs_human_check: row.needs_human_check,
    published_at: row.published_at,
  };
}

export interface CliMediaExternalRefsSummary {
  count: number;
  added: number;
  removed: number;
}

function toMediaExternalRefsSummary(
  result: Pick<ReconcilePressMediaExternalRefsResult, "count" | "added" | "removed">
): CliMediaExternalRefsSummary {
  return {
    count: result.count,
    added: result.added,
    removed: result.removed,
  };
}

export interface CliCachePurgeSummary {
  attempted: boolean;
  purged: boolean;
  reason?: string;
}

async function maybePurgePublishedArticleCache(
  input: {
    status: ArticleStatus;
    slug: string | null;
    categorySlug: string | null;
    changed?: boolean;
  },
  env: NodeJS.ProcessEnv,
  deps: CliDeps
): Promise<CliCachePurgeSummary> {
  if (input.status !== "published") {
    return { attempted: false, purged: false, reason: "not_published" };
  }
  if (input.changed === false) {
    return { attempted: false, purged: false, reason: "no_changes" };
  }
  const urls = buildArticlePurgeUrls({
    siteUrl: env.PUBLIC_SITE_URL,
    slug: input.slug,
    categorySlug: input.categorySlug,
  });
  const purge = deps.purgeCache ?? purgeCloudflareUrls;
  try {
    const result = await purge(urls, {
      zoneId: env.CF_ZONE_ID,
      apiToken: env.CF_CACHE_PURGE_TOKEN,
    });
    return {
      attempted: result.attempted,
      purged: result.purged,
      ...(result.reason ? { reason: redactCliError(result.reason, env) } : {}),
    };
  } catch (error) {
    return {
      attempted: true,
      purged: false,
      reason: redactCliError(error, env),
    };
  }
}

function formatCachePurgeLabel(summary: CliCachePurgeSummary): string {
  if (summary.purged) return "purged";
  if (!summary.attempted) return `skipped(${summary.reason ?? "not_attempted"})`;
  return `failed(${summary.reason ?? "unknown"})`;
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
  let minImages: number | undefined;
  if (env.ARTICLE_IMAGES_MIN && env.ARTICLE_IMAGES_MIN.trim() !== "") {
    const parsed = Number(env.ARTICLE_IMAGES_MIN.trim());
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3) {
      throw new Error(`Nieprawidłowy ARTICLE_IMAGES_MIN: ${env.ARTICLE_IMAGES_MIN}`);
    }
    minImages = parsed;
  }
  let maxImages: number | undefined;
  if (env.ARTICLE_IMAGES_MAX && env.ARTICLE_IMAGES_MAX.trim() !== "") {
    const parsed = Number(env.ARTICLE_IMAGES_MAX.trim());
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3) {
      throw new Error(`Nieprawidłowy ARTICLE_IMAGES_MAX: ${env.ARTICLE_IMAGES_MAX}`);
    }
    maxImages = parsed;
  }
  if (minImages !== undefined && maxImages !== undefined && minImages > maxImages) {
    throw new Error("ARTICLE_IMAGES_MIN nie może przekraczać ARTICLE_IMAGES_MAX");
  }
  return {
    provider: rawProvider as ImageProvider,
    geminiModel: env.IMAGE_MODEL?.trim() || DEFAULT_GEMINI_IMAGE_MODEL,
    geminiApiKey: env.GEMINI_API_KEY ?? "",
    falModel: env.FAL_IMAGE_MODEL?.trim() || DEFAULT_FAL_IMAGE_MODEL,
    falApiKey: env.FAL_API_KEY ?? "",
    timeoutMs,
    ...(minImages !== undefined ? { minImages } : {}),
    ...(maxImages !== undefined ? { maxImages } : {}),
    brief: {
      provider: env.DECISION_PROVIDER === "gemini" ? "gemini" : "deepseek",
      model: env.DECISION_MODEL?.trim() || DEFAULT_DECISION_MODEL,
      geminiLiteModel: env.GEMINI_LITE_MODEL?.trim() || DEFAULT_GEMINI_LITE_MODEL,
      geminiApiKey: env.GEMINI_API_KEY ?? "",
      deepSeekApiKey: env.DEEPSEEK_API_KEY ?? "",
      deepSeekBaseUrl: env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com",
      timeoutMs: DEFAULT_IMAGE_BRIEF_TIMEOUT_MS,
    },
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
    env.CF_CACHE_PURGE_TOKEN,
  ];
  for (const dbUrl of [env.DIRECT_DATABASE_URL, env.DATABASE_URL]) {
    if (!dbUrl) continue;
    try {
      const parsed = new URL(dbUrl);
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

function articleRefValue(raw: string | undefined, flag: string): string {
  const v = value(raw, flag).trim();
  if (v.length === 0) {
    throw new CliUsageError(`${flag} nie może być pusty`);
  }
  if (v.length > MAX_ARTICLE_REF_LENGTH) {
    throw new CliUsageError(`${flag} może mieć maksymalnie ${MAX_ARTICLE_REF_LENGTH} znaków`);
  }
  if (/[\s\u0000-\u001f\u007f]/.test(v)) {
    throw new CliUsageError(`${flag} nie może zawierać białych znaków ani znaków kontrolnych`);
  }
  return v;
}

function positiveIntValue(raw: string | undefined, flag: string): number {
  const v = value(raw, flag).trim();
  if (!/^[1-9][0-9]*$/.test(v)) {
    throw new CliUsageError(`${flag} musi być dodatnią liczbą całkowitą (>= 1)`);
  }
  const parsed = Number(v);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new CliUsageError(`${flag} musi być dodatnią liczbą całkowitą (>= 1)`);
  }
  return parsed;
}

function safePlainTextValue(raw: string | undefined, flag: string, maxLength: number): string {
  const rawVal = value(raw, flag);
  if (/[\u0000-\u001f\u007f]/.test(rawVal)) {
    throw new CliUsageError(`${flag} nie może zawierać znaków kontrolnych`);
  }
  const v = rawVal.trim();
  if (v.length === 0) {
    throw new CliUsageError(`${flag} nie może być pusty`);
  }
  if (v.length > maxLength) {
    throw new CliUsageError(`${flag} może mieć maksymalnie ${maxLength} znaków`);
  }
  if (/[<>]/.test(v)) {
    throw new CliUsageError(`${flag} nie może zawierać znaków HTML (< ani >)`);
  }
  return v;
}

function promptHintValue(raw: string | undefined, flag: string): string {
  const rawVal = value(raw, flag);
  if (/[\u0000-\u001f\u007f]/.test(rawVal)) {
    throw new CliUsageError(`${flag} nie może zawierać znaków kontrolnych`);
  }
  const v = rawVal.replace(/\s+/g, " ").trim();
  if (v.length === 0) {
    throw new CliUsageError(`${flag} nie może być pusty`);
  }
  if (v.length > MAX_PROMPT_HINT_LENGTH) {
    throw new CliUsageError(`${flag} może mieć maksymalnie ${MAX_PROMPT_HINT_LENGTH} znaków`);
  }
  return v;
}

function searchQueryValue(raw: string | undefined, flag: string): string {
  const rawVal = value(raw, flag);
  if (/[\u0000-\u001f\u007f]/.test(rawVal)) {
    throw new CliUsageError(`${flag} nie może zawierać znaków kontrolnych`);
  }
  const v = rawVal.trim();
  if (v.length === 0) {
    throw new CliUsageError(`${flag} nie może być pusty`);
  }
  if (v.length > MAX_SEARCH_LENGTH) {
    throw new CliUsageError(`${flag} może mieć maksymalnie ${MAX_SEARCH_LENGTH} znaków`);
  }
  return v;
}

function parseRegenerateTarget(raw: string | undefined): RegenerateAiTarget {
  const v = value(raw, "--target").trim();
  if (v === "cover") return { kind: "cover", raw: "cover" };
  if (v === "all") return { kind: "all", raw: "all" };
  const match = INLINE_TARGET_RE.exec(v);
  if (match) {
    const slot = Number(match[1]);
    if (Number.isSafeInteger(slot) && slot >= 1) {
      return { kind: "inline", slot, raw: `inline:${slot}` };
    }
  }
  throw new CliUsageError(`Nieprawidłowy --target: ${v} (dozwolone: cover, all lub inline:<N>)`);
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
  return safePlainTextValue(raw, flag, MAX_ATTRIBUTION_LENGTH);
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

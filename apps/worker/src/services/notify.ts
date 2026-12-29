import type { MediaStatus } from "@kombain/db";

export interface SummaryReport {
  sources: number;
  processed: number;
  published: number;
  draft: number;
  pending_media?: number;
  as_draft?: boolean;
  as_draft_ready?: number;
  rejected: number;
  dry_run: number;
  dropped_silent: number;
  errors: string[];
  source_errors: number;
  fallback_used: number;
  image_fallback_used: number;
  research_failed?: number;
  draft_rate?: number;
  /** Etap 1 (F4) — opcjonalne, żeby stare raporty dalej się formatowały. */
  sources_skipped_interval?: number;
  sources_paused?: number;
  candidates_upserted?: number;
  candidates_triaged?: number;
  published_last_24h?: number;
  daily_cap_reached?: boolean;
}

export interface NotifyDeps {
  token?: string;
  chatId?: string;
  send?: (text: string) => Promise<void>;
  now?: () => number;
  secrets?: string[];
}

/** Podzbiór AppConfig potrzebny do Telegrama i webhooka — bez czytania `process.env` w runtime. */
export interface NotifyConfig {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  HEALTHCHECKS_PING_URL?: string;
  GEMINI_API_KEY?: string;
  SCRAPINGANT_API_KEY?: string;
  DEEPSEEK_API_KEY?: string;
  FAL_API_KEY?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  COMPLETION_WEBHOOK_URL?: string;
  COMPLETION_WEBHOOK_SECRET?: string;
  COMPLETION_WEBHOOK_BEARER_TOKEN?: string;
  CF_CACHE_PURGE_TOKEN?: string;
}

export type RunTrigger = "cron" | "zeroclaw" | "manual";
export type NotifyMode = "telegram" | "webhook" | "both" | "auto";

export interface CompletionArticleSummary {
  id: string;
  status: "published" | "draft";
  needs_human_check: boolean;
  media_status?: MediaStatus | null;
  title: string;
  slug: string;
}

export interface CompletionWebhookPayload {
  event: "kombain_run_finished";
  run_id: string;
  trigger: RunTrigger;
  status: "ok" | "error";
  dry_run: boolean;
  duration_sec: number;
  exit_code: number;
  summary: {
    sources: number;
    source_errors: number;
    processed: number;
    published: number;
    draft: number;
    pending_media?: number;
    rejected: number;
    dropped_silent: number;
    errors: string[];
    started_at?: string;
    finished_at?: string;
    research_failed?: number;
    draft_rate?: number;
    fallback_used?: number;
    image_fallback_used?: number;
    sources_skipped_interval?: number;
    sources_paused?: number;
    candidates_upserted?: number;
    candidates_triaged?: number;
    published_last_24h?: number;
    daily_cap_reached?: boolean;
  };
  summary_text: string;
  articles: CompletionArticleSummary[];
  error?: string;
}

export interface CompletionWebhookConfig {
  completionWebhookUrl?: string;
  completionWebhookSecret?: string;
  completionWebhookBearerToken?: string;
  secrets?: string[];
}

export type CompletionWebhookResult =
  | { ok: true; status: number }
  | { ok: false; status?: number; reason: string };

function collectConfigSecrets(config: NotifyConfig): string[] {
  const hcUrl = config.HEALTHCHECKS_PING_URL;
  return [
    config.GEMINI_API_KEY,
    config.SCRAPINGANT_API_KEY,
    config.DEEPSEEK_API_KEY,
    config.FAL_API_KEY,
    config.TELEGRAM_BOT_TOKEN,
    hcUrl,
    hcUrl ? hcUrl.replace(/\/+$/, "") : undefined,
    config.R2_ACCESS_KEY_ID,
    config.R2_SECRET_ACCESS_KEY,
    config.COMPLETION_WEBHOOK_SECRET,
    config.COMPLETION_WEBHOOK_BEARER_TOKEN,
    config.CF_CACHE_PURGE_TOKEN,
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
}

/** Deps Telegrama z AppConfig: token/chat_id + lista sekretów do redakcji. */
export function notifyDepsFromConfig(config: NotifyConfig): NotifyDeps {
  return {
    token: config.TELEGRAM_BOT_TOKEN,
    chatId: config.TELEGRAM_CHAT_ID,
    secrets: collectConfigSecrets(config),
  };
}

/** Konfiguracja osobnego kanału completion webhooka z AppConfig. */
export function completionWebhookConfigFromConfig(config: NotifyConfig): CompletionWebhookConfig {
  return {
    completionWebhookUrl: config.COMPLETION_WEBHOOK_URL,
    completionWebhookSecret: config.COMPLETION_WEBHOOK_SECRET,
    completionWebhookBearerToken: config.COMPLETION_WEBHOOK_BEARER_TOKEN,
    secrets: collectConfigSecrets(config),
  };
}

let lastSentAt = 0;
const MIN_INTERVAL_MS = 60_000;

export function resetNotifyRateLimit(): void {
  lastSentAt = 0;
}

export function formatRunSummary(report: SummaryReport, durationMs: number, dryRun = false): string {
  const seconds = Math.round(durationMs / 1000);
  const skippedInterval = report.sources_skipped_interval ?? 0;
  const paused = report.sources_paused ?? 0;
  const sourceSuffix = [
    skippedInterval > 0 ? `interwał: ${skippedInterval}` : "",
    paused > 0 ? `auto-pauza: ${paused}` : "",
  ].filter(Boolean);

  const draftTotal = report.published + report.draft;
  const draftRate =
    typeof report.draft_rate === "number" && Number.isFinite(report.draft_rate)
      ? report.draft_rate
      : draftTotal > 0
        ? report.draft / draftTotal
        : 0;
  const draftRateSuffix = draftTotal > 0 ? ` | draft rate: ${Math.round(draftRate * 100)}%` : "";
  const pendingMedia = report.pending_media ?? 0;
  const asDraftSuffix = report.as_draft ? ` | as_draft_ready: ${report.as_draft_ready ?? 0}` : "";
  const researchFailed = report.research_failed ?? 0;

  const lines = [
    `${dryRun ? "DRY-RUN" : "Worker"} zakończony w ${seconds}s`,
    `źródła: ${report.sources} (błędy: ${report.source_errors})${sourceSuffix.length ? ` | ${sourceSuffix.join(" | ")}` : ""}`,
    `przetworzone: ${report.processed}`,
    `published: ${report.published} | draft: ${report.draft} | pending_media: ${pendingMedia} | rejected: ${report.rejected}${asDraftSuffix}${draftRateSuffix}`,
    `pominięte: ${report.dropped_silent}${report.dry_run > 0 ? ` | dry-run: ${report.dry_run}` : ""}`,
    `fallback scrape: ${report.fallback_used} | fallback obraz: ${report.image_fallback_used}${researchFailed > 0 ? ` | research fail: ${researchFailed}` : ""}`,
  ];

  const upserted = report.candidates_upserted ?? 0;
  const triaged = report.candidates_triaged ?? 0;
  if (upserted > 0 || triaged > 0) {
    lines.push(`kandydaci: nowe ${upserted} | ocenione ${triaged}`);
  }
  if (report.daily_cap_reached) {
    lines.push(`dzienny cap publikacji osiągnięty (24h: ${report.published_last_24h ?? 0})`);
  }
  if (report.errors.length > 0) lines.push(`błędy: ${report.errors.slice(0, 3).join("; ")}`);
  return lines.join("\n");
}

export interface ScheduledPublishNotificationInput {
  promoted: Array<{
    article_no?: number;
    title: string;
    slug: string | null;
  }>;
  blocked: Array<{
    article_no?: number;
    title: string;
    slug: string | null;
    missing_reasons: string[];
  }>;
}

/** Zwięzły komunikat Telegram dla `publish-scheduled` (wypromowane i/lub zablokowane). */
export function formatScheduledPublishMessage(input: ScheduledPublishNotificationInput): string {
  const lines: string[] = [];
  if (input.promoted.length > 0) {
    lines.push(`Opublikowano zaplanowane artykuły (${input.promoted.length}):`);
    for (const item of input.promoted) {
      const ref = item.article_no ? `#${item.article_no} ` : "";
      const slugPart = item.slug ? ` (${item.slug})` : "";
      lines.push(`- ${ref}${item.title}${slugPart}`);
    }
  }
  if (input.blocked.length > 0) {
    lines.push(`Zablokowane zaplanowane publikacje (${input.blocked.length}):`);
    for (const item of input.blocked) {
      const ref = item.article_no ? `#${item.article_no} ` : "";
      const reasons = item.missing_reasons.length > 0 ? item.missing_reasons.join(", ") : "unknown";
      lines.push(`- ${ref}${item.title} [powody: ${reasons}]`);
    }
  }
  return lines.join("\n");
}

/** Alert tylko przy realnym ryzyku: lawina błędów, padnięte źródła albo auto-pauzy. */
export function shouldAlert(report: SummaryReport): boolean {
  if (report.errors.length >= 3) return true;
  if (report.sources > 0 && report.source_errors === report.sources) return true;
  if (report.source_errors >= 5) return true;
  if (report.source_errors >= 2 && report.sources > 0 && report.source_errors / report.sources >= 0.2) return true;
  if ((report.sources_paused ?? 0) > 0) return true;
  return false;
}

/** Wysyłka końcowego podsumowania / fallbacku webhooka na Telegram — bez 60s rate-limitu `notify()`. */
export async function sendTelegramMessage(text: string, deps: NotifyDeps = {}): Promise<boolean> {
  const token = deps.token ?? process.env.TELEGRAM_BOT_TOKEN ?? "";
  const chatId = deps.chatId ?? process.env.TELEGRAM_CHAT_ID ?? "";
  if (!token || !chatId) return false;

  const safe = redactText(text, deps.secrets ?? envSecrets());

  try {
    if (deps.send) {
      await deps.send(safe);
      return true;
    }
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: safe, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function notify(text: string, deps: NotifyDeps = {}): Promise<boolean> {
  const token = deps.token ?? process.env.TELEGRAM_BOT_TOKEN ?? "";
  const chatId = deps.chatId ?? process.env.TELEGRAM_CHAT_ID ?? "";
  if (!token || !chatId) return false;

  const now = (deps.now ?? Date.now)();
  if (now - lastSentAt < MIN_INTERVAL_MS) return false;
  lastSentAt = now;

  return sendTelegramMessage(text, deps);
}

/** Osobny kanał completion webhooka (np. ZeroClaw) — całkowicie niezależny od rate-limitu Telegrama. */
export async function sendCompletionWebhook(
  config: CompletionWebhookConfig,
  payload: CompletionWebhookPayload,
  fetchFn: typeof fetch = fetch
): Promise<CompletionWebhookResult> {
  const url = config.completionWebhookUrl?.trim() ?? "";
  if (!url) {
    return { ok: false, reason: "missing_webhook_url" };
  }

  const secrets = [
    ...(config.secrets ?? envSecrets()),
    ...(config.completionWebhookSecret ? [config.completionWebhookSecret] : []),
    ...(config.completionWebhookBearerToken ? [config.completionWebhookBearerToken] : []),
  ].filter((value) => typeof value === "string" && value.length > 0);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Idempotency-Key": payload.run_id,
  };
  if (config.completionWebhookSecret) {
    headers["X-Webhook-Secret"] = config.completionWebhookSecret;
  }
  if (config.completionWebhookBearerToken) {
    headers.Authorization = `Bearer ${config.completionWebhookBearerToken}`;
  }

  const hasCrlf = [
    headers["X-Idempotency-Key"],
    headers["X-Webhook-Secret"],
    headers.Authorization,
  ].some((val) => typeof val === "string" && /[\r\n]/.test(val));
  if (hasCrlf) {
    return { ok: false, reason: "invalid_header_value" };
  }

  const safePayload = redactCompletionPayload(payload, secrets);

  try {
    const response = await fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify(safePayload),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) {
      return { ok: true, status: response.status };
    }
    return {
      ok: false,
      status: response.status,
      reason: redactWebhookReason(`http_${response.status}`, url, secrets),
    };
  } catch (error) {
    const rawReason = error instanceof Error ? error.message || error.name : String(error);
    return {
      ok: false,
      reason: redactWebhookReason(rawReason || "network_error", url, secrets),
    };
  }
}

export interface HealthcheckDeps {
  url?: string;
  fetchImpl?: typeof fetch;
}

/** healthchecks.io: start/success/fail; bez URL = no-op. Błędy połykane. */
export async function pingHealthcheck(state: "start" | "success" | "fail", deps: HealthcheckDeps = {}): Promise<boolean> {
  const base = deps.url ?? process.env.HEALTHCHECKS_PING_URL ?? "";
  if (!base) return false;

  const target = state === "start" ? `${base.replace(/\/$/, "")}/start` : state === "fail" ? `${base.replace(/\/$/, "")}/fail` : base;
  try {
    const response = await (deps.fetchImpl ?? fetch)(target, { signal: AbortSignal.timeout(5000) });
    return response.ok;
  } catch {
    return false;
  }
}

function envSecrets(): string[] {
  const hcUrl = process.env.HEALTHCHECKS_PING_URL;
  return [
    process.env.GEMINI_API_KEY,
    process.env.SCRAPINGANT_API_KEY,
    process.env.DEEPSEEK_API_KEY,
    process.env.FAL_API_KEY,
    process.env.TELEGRAM_BOT_TOKEN,
    hcUrl,
    hcUrl ? hcUrl.replace(/\/+$/, "") : undefined,
    process.env.R2_ACCESS_KEY_ID,
    process.env.R2_SECRET_ACCESS_KEY,
    process.env.COMPLETION_WEBHOOK_SECRET,
    process.env.COMPLETION_WEBHOOK_BEARER_TOKEN,
    process.env.CF_CACHE_PURGE_TOKEN,
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
}

const SENSITIVE_PARAM_NAME_RE = /(token|secret|key|auth|sig|password|bearer|jwt|pass)/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Redaguje sekrety w postaci surowej oraz `encodeURIComponent(...)` jednoprzebiegowo (najdłuższe najpierw). */
export function redactText(text: string, secrets: string[] = envSecrets()): string {
  const tokens = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    tokens.add(secret);
    const encoded = encodeURIComponent(secret);
    if (encoded) tokens.add(encoded);
  }
  if (tokens.size === 0) return text;
  const ordered = [...tokens].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(ordered.map(escapeRegExp).join("|"), "g");
  return text.replace(pattern, "[redacted]");
}

/** Redaguje powód błędu webhooka — ukrywa query string, fragment, userinfo i wrażliwe wartości parametrów URL. */
function redactWebhookReason(rawReason: string, webhookUrl: string, secrets: string[]): string {
  let text = rawReason;
  const urlSecrets = [...secrets];

  try {
    const parsed = new URL(webhookUrl);
    const hasUserinfo = Boolean(parsed.username || parsed.password);
    const hasSensitiveSuffix = Boolean(parsed.search || parsed.hash);
    if (hasUserinfo) {
      if (parsed.username && parsed.password) {
        urlSecrets.push(`${parsed.username}:${parsed.password}`);
      }
      if (parsed.username && parsed.username.length >= 4) urlSecrets.push(parsed.username);
      if (parsed.password && parsed.password.length >= 3) urlSecrets.push(parsed.password);
    }
    if (hasUserinfo || hasSensitiveSuffix) {
      const safeOriginPath = `${parsed.origin}${parsed.pathname}`;
      text = text.split(webhookUrl).join(safeOriginPath);
      const encodedUrl = encodeURIComponent(webhookUrl);
      if (encodedUrl !== webhookUrl) {
        text = text.split(encodedUrl).join("[redacted]");
      }
      if (hasUserinfo && hasSensitiveSuffix) {
        const noAuthUrl = `${parsed.origin}${parsed.pathname}${parsed.search}${parsed.hash}`;
        text = text.split(noAuthUrl).join(safeOriginPath);
      }
    }
    if (parsed.search) {
      urlSecrets.push(parsed.search);
      const queryBody = parsed.search.slice(1);
      if (queryBody.length >= 6) urlSecrets.push(queryBody);
    }
    if (parsed.hash) {
      urlSecrets.push(parsed.hash);
      const hashBody = parsed.hash.slice(1);
      if (hashBody.length >= 6) urlSecrets.push(hashBody);
    }
    for (const [key, val] of parsed.searchParams.entries()) {
      if (key && val) {
        urlSecrets.push(`${key}=${val}`);
        urlSecrets.push(`${encodeURIComponent(key)}=${encodeURIComponent(val)}`);
        urlSecrets.push(`${key}=${encodeURIComponent(val)}`);
      }
      if (val && (val.length >= 6 || (SENSITIVE_PARAM_NAME_RE.test(key) && val.length >= 3))) {
        urlSecrets.push(val);
      }
    }
  } catch {
    if (webhookUrl) urlSecrets.push(webhookUrl);
  }

  return redactText(text, urlSecrets);
}

function redactCompletionPayload(
  payload: CompletionWebhookPayload,
  secrets: string[]
): CompletionWebhookPayload {
  const s = payload.summary;
  const summary: CompletionWebhookPayload["summary"] = {
    sources: s.sources,
    source_errors: s.source_errors,
    processed: s.processed,
    published: s.published,
    draft: s.draft,
    ...(s.pending_media !== undefined ? { pending_media: s.pending_media } : {}),
    rejected: s.rejected,
    dropped_silent: s.dropped_silent,
    errors: (s.errors ?? []).map((err) => redactText(err, secrets)),
    ...(s.started_at !== undefined ? { started_at: s.started_at } : {}),
    ...(s.finished_at !== undefined ? { finished_at: s.finished_at } : {}),
    ...(s.research_failed !== undefined ? { research_failed: s.research_failed } : {}),
    ...(s.draft_rate !== undefined ? { draft_rate: s.draft_rate } : {}),
    ...(s.fallback_used !== undefined ? { fallback_used: s.fallback_used } : {}),
    ...(s.image_fallback_used !== undefined ? { image_fallback_used: s.image_fallback_used } : {}),
    ...(s.sources_skipped_interval !== undefined ? { sources_skipped_interval: s.sources_skipped_interval } : {}),
    ...(s.sources_paused !== undefined ? { sources_paused: s.sources_paused } : {}),
    ...(s.candidates_upserted !== undefined ? { candidates_upserted: s.candidates_upserted } : {}),
    ...(s.candidates_triaged !== undefined ? { candidates_triaged: s.candidates_triaged } : {}),
    ...(s.published_last_24h !== undefined ? { published_last_24h: s.published_last_24h } : {}),
    ...(s.daily_cap_reached !== undefined ? { daily_cap_reached: s.daily_cap_reached } : {}),
  };

  const articles: CompletionArticleSummary[] = (payload.articles ?? []).map((article) => ({
    id: article.id,
    status: article.status,
    needs_human_check: Boolean(article.needs_human_check),
    ...(article.media_status !== undefined ? { media_status: article.media_status } : {}),
    title: redactText(article.title, secrets),
    slug: redactText(article.slug, secrets),
  }));

  return {
    event: payload.event,
    run_id: payload.run_id,
    trigger: payload.trigger,
    status: payload.status,
    dry_run: payload.dry_run,
    duration_sec: payload.duration_sec,
    exit_code: payload.exit_code,
    summary,
    summary_text: redactText(payload.summary_text, secrets),
    articles,
    ...(payload.error !== undefined ? { error: redactText(payload.error, secrets) } : {}),
  };
}

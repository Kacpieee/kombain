export interface SummaryReport {
  sources: number;
  processed: number;
  published: number;
  draft: number;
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

/** Podzbiór AppConfig potrzebny do Telegrama — bez czytania `process.env` w runtime. */
export interface NotifyConfig {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  GEMINI_API_KEY?: string;
  SCRAPINGANT_API_KEY?: string;
  DEEPSEEK_API_KEY?: string;
  FAL_API_KEY?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
}

/** Deps Telegrama z AppConfig: token/chat_id + lista sekretów do redakcji. */
export function notifyDepsFromConfig(config: NotifyConfig): NotifyDeps {
  return {
    token: config.TELEGRAM_BOT_TOKEN,
    chatId: config.TELEGRAM_CHAT_ID,
    secrets: [
      config.GEMINI_API_KEY,
      config.SCRAPINGANT_API_KEY,
      config.DEEPSEEK_API_KEY,
      config.FAL_API_KEY,
      config.TELEGRAM_BOT_TOKEN,
      config.R2_ACCESS_KEY_ID,
      config.R2_SECRET_ACCESS_KEY,
    ].filter((value): value is string => typeof value === "string" && value.length > 0),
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
  const researchFailed = report.research_failed ?? 0;

  const lines = [
    `${dryRun ? "DRY-RUN" : "Worker"} zakończony w ${seconds}s`,
    `źródła: ${report.sources} (błędy: ${report.source_errors})${sourceSuffix.length ? ` | ${sourceSuffix.join(" | ")}` : ""}`,
    `przetworzone: ${report.processed}`,
    `published: ${report.published} | draft: ${report.draft} | rejected: ${report.rejected}${draftRateSuffix}`,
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

/** Alert tylko przy realnym ryzyku: lawina błędów, padnięte źródła albo auto-pauzy. */
export function shouldAlert(report: SummaryReport): boolean {
  if (report.errors.length >= 3) return true;
  if (report.sources > 0 && report.source_errors === report.sources) return true;
  if (report.source_errors >= 5) return true;
  if (report.source_errors >= 2 && report.sources > 0 && report.source_errors / report.sources >= 0.2) return true;
  if ((report.sources_paused ?? 0) > 0) return true;
  return false;
}

export async function notify(text: string, deps: NotifyDeps = {}): Promise<boolean> {
  const token = deps.token ?? process.env.TELEGRAM_BOT_TOKEN ?? "";
  const chatId = deps.chatId ?? process.env.TELEGRAM_CHAT_ID ?? "";
  if (!token || !chatId) return false;

  const now = (deps.now ?? Date.now)();
  if (now - lastSentAt < MIN_INTERVAL_MS) return false;
  lastSentAt = now;

  const safe = redact(text, deps.secrets ?? envSecrets());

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
  return [
    process.env.GEMINI_API_KEY,
    process.env.SCRAPINGANT_API_KEY,
    process.env.DEEPSEEK_API_KEY,
    process.env.FAL_API_KEY,
    process.env.TELEGRAM_BOT_TOKEN,
    process.env.R2_ACCESS_KEY_ID,
    process.env.R2_SECRET_ACCESS_KEY,
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
}

function redact(text: string, secrets: string[]): string {
  return secrets.reduce((acc, secret) => acc.split(secret).join("[redacted]"), text);
}

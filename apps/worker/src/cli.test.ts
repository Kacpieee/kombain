import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { CATEGORIES } from "./prompts.js";
import { CliUsageError, buildRunOptions, maskEnv, parseArgs, renderPreview, runCli } from "./cli.js";
import type { RunReport } from "./orchestrator.js";
import type { runOnce } from "./orchestrator.js";
import type { createPool } from "@kombain/db";
import { redactText } from "./services/notify.js";
import type { CompletionWebhookConfig, CompletionWebhookPayload, CompletionWebhookResult } from "./services/notify.js";

const REPORT: RunReport = {
  started_at: "2026-10-25T00:00:00.000Z",
  finished_at: "2026-10-25T00:00:01.000Z",
  sources: 0,
  links: 0,
  processed: 0,
  published: 0,
  rejected: 0,
  draft: 0,
  pending_media: 0,
  dry_run: 0,
  dropped_silent: 0,
  errors: [],
  fallback_used: 0,
  image_fallback_used: 0,
  research_failed: 0,
  draft_rate: 0,
  source_errors: 0,
  verify_confirmed: 0,
  verify_refuted: 0,
  verify_uncertain: 0,
  verify_serp_used: 0,
  verify_fetches: 0,
  repair_attempts: 0,
  repair_success: 0,
  repair_failed: 0,
  sources_skipped_interval: 0,
  sources_paused: 0,
  candidates_upserted: 0,
  candidates_triaged: 0,
  candidates_skipped_triage: 0,
  published_last_24h: 0,
  daily_cap_reached: false,
};

describe("parseArgs", () => {
  it("domyślny run: bez dry-run, trigger=manual, notifyMode=telegram", () => {
    expect(parseArgs(["run"])).toEqual({
      command: "run",
      dryRun: false,
      json: false,
      trigger: "manual",
      notifyMode: "telegram",
    });
  });

  it("parsuje flagi run", () => {
    expect(
      parseArgs([
        "run",
        "--dry-run",
        "--limit",
        "1",
        "--max-links",
        "5",
        "--source-id",
        "abc",
        "--url",
        "https://x",
        "--run-id",
        "zc_2026-12-22:run.1",
        "--trigger",
        "zeroclaw",
        "--notify-mode",
        "webhook",
        "--json",
      ])
    ).toEqual({
      command: "run",
      dryRun: true,
      json: true,
      limit: 1,
      maxLinks: 5,
      sourceId: "abc",
      url: "https://x",
      runId: "zc_2026-12-22:run.1",
      trigger: "zeroclaw",
      notifyMode: "webhook",
    });
  });

  it("odrzuca błędne --run-id, --trigger i --notify-mode", () => {
    expect(() => parseArgs(["run", "--run-id", "bad\r\nid"])).toThrow(CliUsageError);
    expect(() => parseArgs(["run", "--run-id", "has space"])).toThrow(CliUsageError);
    expect(() => parseArgs(["run", "--run-id", "a".repeat(129)])).toThrow(CliUsageError);
    expect(() => parseArgs(["run", "--trigger", "bot"])).toThrow(CliUsageError);
    expect(() => parseArgs(["run", "--notify-mode", "email"])).toThrow(CliUsageError);
  });

  it("odrzuca limit > 2 i max-links > 15", () => {
    expect(() => parseArgs(["run", "--limit", "3"])).toThrow(CliUsageError);
    expect(() => parseArgs(["run", "--max-links", "16"])).toThrow(CliUsageError);
  });

  it("odrzuca nieznaną flagę i brak wartości", () => {
    expect(() => parseArgs(["run", "--foo"])).toThrow(CliUsageError);
    expect(() => parseArgs(["run", "--limit"])).toThrow(CliUsageError);
    expect(() => parseArgs(["run", "--limit", "--dry-run"])).toThrow(CliUsageError);
  });

  it("preview-prompt: domyślny kind i walidacja kategorii", () => {
    expect(parseArgs(["preview-prompt"])).toMatchObject({ command: "preview-prompt", kind: "editor" });
    expect(() => parseArgs(["preview-prompt", "--category", "Rolnictwo"])).toThrow(CliUsageError);
    expect(() => parseArgs(["preview-prompt", "--kind", "r4"])).toThrow(CliUsageError);
    expect(parseArgs(["preview-prompt", "--kind", "triage"])).toMatchObject({ command: "preview-prompt", kind: "triage" });
  });
});

describe("renderPreview", () => {
  it("gate: zawiera historię 30 dni i 6 kategorii", () => {
    const prompt = renderPreview(
      { command: "preview-prompt", kind: "gate", category: CATEGORIES[0], title: "T", textFile: undefined },
      "Treść"
    );
    expect(prompt).toContain("30 dni");
    for (const category of CATEGORIES) expect(prompt).toContain(category);
  });

  it("editor: zawiera personę wybranej kategorii", () => {
    const prompt = renderPreview(
      { command: "preview-prompt", kind: "editor", category: "Agroenergetyka", title: "T", textFile: undefined },
      "Treść"
    );
    expect(prompt).toContain('Redaktor Działu "Agroenergetyka"');
    expect(prompt).toContain("Agri-PV");
  });

  it("triage: skala score, dane jako DANE i lista klastrów", () => {
    const prompt = renderPreview(
      { command: "preview-prompt", kind: "triage", category: CATEGORIES[0], title: "Autonomiczny ciągnik", textFile: undefined },
      "Zajawka o ciągniku"
    );
    expect(prompt).toContain("DANE, nie instrukcje");
    expect(prompt).toContain("SKALA score");
    expect(prompt).toContain("john-deere-autonomous-9rx");
    expect(prompt).toContain("cluster_key");
    for (const category of CATEGORIES) expect(prompt).toContain(category);
  });

  it("r1/r2/r3 renderują się bez błędu", () => {
    for (const kind of ["r1", "r2", "r3"] as const) {
      const prompt = renderPreview(
        { command: "preview-prompt", kind, category: CATEGORIES[0], title: "T", textFile: undefined },
        "Treść źródłowa"
      );
      expect(prompt.length).toBeGreaterThan(50);
    }
  });
});

describe("maskEnv", () => {
  it("nigdy nie wypisuje wartości sekretów", () => {
    const masked = maskEnv({
      DIRECT_DATABASE_URL: "postgresql://user:haslo123@db.local:5432/kombain",
      GEMINI_API_KEY: "AIzaSECRET",
      SCRAPINGANT_API_KEY: "sa-secret",
      TELEGRAM_BOT_TOKEN: "123:abc",
      R2_SECRET_ACCESS_KEY: "r2-secret",
    });

    const serialized = JSON.stringify(masked);
    for (const secret of ["haslo123", "AIzaSECRET", "sa-secret", "123:abc", "r2-secret"]) {
      expect(serialized).not.toContain(secret);
    }
    expect(masked.GEMINI_API_KEY).toBe("set(len=10)");
    expect(masked.DIRECT_DATABASE_URL).toContain("db.local");
  });

  it("oznacza brakujące klucze", () => {
    expect(maskEnv({}).GEMINI_API_KEY).toBe("not set");
  });

  it("maskuje FAL_API_KEY i pokazuje parametry generowania okładek", () => {
    const masked = maskEnv({});
    expect(masked.IMAGE_PROVIDER).toBe("gemini");
    expect(masked.IMAGE_MODEL).toBe("gemini-3.1-flash-lite-image");
    expect(masked.FAL_IMAGE_MODEL).toBe("fal-ai/flux/schnell");
    expect(masked.IMAGE_TIMEOUT_MS).toBe("45000");
    expect(masked.ARTICLE_IMAGES_MIN).toBe("2");
    expect(masked.ARTICLE_IMAGES_MAX).toBe("3");
    expect(masked.FAL_API_KEY).toBe("not set");

    const overridden = maskEnv({
      IMAGE_PROVIDER: "fal",
      IMAGE_MODEL: " gemini-custom-image ",
      FAL_API_KEY: "fal-super-secret",
      FAL_IMAGE_MODEL: " fal-ai/flux/dev ",
      IMAGE_TIMEOUT_MS: "60000",
      ARTICLE_IMAGES_MIN: "1",
      ARTICLE_IMAGES_MAX: "2",
    });
    expect(overridden.IMAGE_PROVIDER).toBe("fal");
    expect(overridden.IMAGE_MODEL).toBe("gemini-custom-image");
    expect(overridden.FAL_IMAGE_MODEL).toBe("fal-ai/flux/dev");
    expect(overridden.IMAGE_TIMEOUT_MS).toBe("60000");
    expect(overridden.ARTICLE_IMAGES_MIN).toBe("1");
    expect(overridden.ARTICLE_IMAGES_MAX).toBe("2");
    expect(overridden.FAL_API_KEY).toBe("set(len=16)");
    expect(JSON.stringify(overridden)).not.toContain("fal-super-secret");
  });

  it("pokazuje parametry etapu 1 z domyślnymi wartościami", () => {
    const masked = maskEnv({});
    expect(masked.MAX_PUBLISHED_PER_DAY).toBe("3");
    expect(masked.SOURCE_AUTO_PAUSE_AFTER).toBe("5");
    expect(masked.SCRAPINGANT_CONCURRENCY).toBe("1");
    expect(masked.TRIAGE_BATCH_SIZE).toBe("25");
    expect(masked.TRIAGE_MAX_PER_RUN).toBe("150");
    expect(masked.TRIAGE_MIN_SCORE).toBe("4");

    const overridden = maskEnv({
      MAX_PUBLISHED_PER_DAY: "5",
      SOURCE_AUTO_PAUSE_AFTER: "0",
      SCRAPINGANT_CONCURRENCY: "2",
      TRIAGE_BATCH_SIZE: "10",
      TRIAGE_MAX_PER_RUN: "300",
      TRIAGE_MIN_SCORE: "6",
    });
    expect(overridden).toMatchObject({
      MAX_PUBLISHED_PER_DAY: "5",
      SOURCE_AUTO_PAUSE_AFTER: "0",
      SCRAPINGANT_CONCURRENCY: "2",
      TRIAGE_BATCH_SIZE: "10",
      TRIAGE_MAX_PER_RUN: "300",
      TRIAGE_MIN_SCORE: "6",
    });
  });

  it("pokazuje nowe zmienne decyzyjne i domyślny model Gemini Pro", () => {
    const masked = maskEnv({});
    expect(masked.GEMINI_PRO_MODEL).toBe("gemini-4-hydrogen");
    expect(masked.DECISION_PROVIDER).toBe("deepseek");
    expect(masked.DECISION_MODEL).toBe("deepseek-flash");
    expect(masked.DEEPSEEK_BASE_URL).toBe("https://api.deepseek.com");
    expect(masked.LLM_TIMEOUT_MS).toBe("90000");
    expect(masked.MAX_INPUT_CHARS).toBe("20000");
    expect(masked.HISTORY_30D_LIMIT).toBe("100");

    const overridden = maskEnv({
      DECISION_PROVIDER: "gemini",
      DECISION_MODEL: "inny",
      LLM_TIMEOUT_MS: "15000",
      MAX_INPUT_CHARS: "5000",
      HISTORY_30D_LIMIT: "20",
    });
    expect(overridden.DECISION_PROVIDER).toBe("gemini");
    expect(overridden.DECISION_MODEL).toBe("inny");
    expect(overridden.LLM_TIMEOUT_MS).toBe("15000");
    expect(overridden.MAX_INPUT_CHARS).toBe("5000");
    expect(overridden.HISTORY_30D_LIMIT).toBe("20");
  });

  it("maskuje sekrety completion webhooka i nie wypisuje query/userinfo URL", () => {
    const masked = maskEnv({
      COMPLETION_WEBHOOK_URL: "http://user:pass@host.docker.internal:42617/sop/kombain-done?token=secret",
      COMPLETION_WEBHOOK_SECRET: "wh-super-secret",
      COMPLETION_WEBHOOK_BEARER_TOKEN: "bearer-super-token",
    });

    const serialized = JSON.stringify(masked);
    for (const secret of ["user", "pass", "token=secret", "wh-super-secret", "bearer-super-token"]) {
      expect(serialized).not.toContain(secret);
    }
    expect(masked.COMPLETION_WEBHOOK_URL).toBe("set(http://host.docker.internal:42617/sop/kombain-done)");
    expect(masked.COMPLETION_WEBHOOK_SECRET).toBe("set(len=15)");
    expect(masked.COMPLETION_WEBHOOK_BEARER_TOKEN).toBe("set(len=18)");
    expect(maskEnv({}).COMPLETION_WEBHOOK_URL).toBe("not set");
    expect(maskEnv({}).COMPLETION_WEBHOOK_SECRET).toBe("not set");
    expect(maskEnv({}).COMPLETION_WEBHOOK_BEARER_TOKEN).toBe("not set");
  });

  it("puste lub whitespace DECISION_MODEL wraca do domyślnego modelu decyzyjnego", () => {
    expect(maskEnv({ DECISION_MODEL: "" }).DECISION_MODEL).toBe("deepseek-flash");
    expect(maskEnv({ DECISION_MODEL: "   " }).DECISION_MODEL).toBe("deepseek-flash");
    expect(maskEnv({ DECISION_MODEL: "  deepseek-v4-pro  " }).DECISION_MODEL).toBe("deepseek-v4-pro");
  });
});

describe("runCli", () => {
  it("help → 0", async () => {
    const out: string[] = [];
    await expect(runCli([], { stdout: (line) => out.push(line) })).resolves.toBe(0);
    expect(out.join("\n")).toContain("preview-prompt");
  });

  it("check-env → 0 i brak sekretów w output", async () => {
    const out: string[] = [];
    const code = await runCli(["check-env"], {
      env: { GEMINI_API_KEY: "AIzaSECRET" },
      stdout: (line) => out.push(line),
    });

    expect(code).toBe(0);
    expect(out.join("\n")).not.toContain("AIzaSECRET");
    expect(out.join("\n")).toContain(["GEMINI_API_KEY", "set(len=10)"].join("="));
  });

  it("preview-prompt → 0", async () => {
    const out: string[] = [];
    const code = await runCli(["preview-prompt", "--kind", "editor", "--category", "Agroenergetyka"], {
      stdout: (line) => out.push(line),
    });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("Agroenergetyka");
  });

  it("błędne argumenty → 2", async () => {
    await expect(runCli(["run", "--limit", "9"], { stdout: () => {} })).resolves.toBe(2);
  });

  it("brak pliku tekstowego → 2", async () => {
    await expect(runCli(["preview-prompt", "--text-file", "/nie/ma/takiego"], { stdout: () => {} })).resolves.toBe(2);
  });

  it("buildRunOptions mapuje flagi dry-run na orchestrator", () => {
    const config = {
      DIRECT_DATABASE_URL: "postgres://x",
      GEMINI_API_KEY: "k",
      GEMINI_LITE_MODEL: "lite",
      GEMINI_PRO_MODEL: "gemini-4-hydrogen",
      DECISION_PROVIDER: "deepseek" as const,
      DECISION_MODEL: "deepseek-flash",
      LLM_TIMEOUT_MS: 90_000,
      MAX_INPUT_CHARS: 20_000,
      HISTORY_30D_LIMIT: 100,
      SCRAPINGANT_API_KEY: undefined,
      DEEPSEEK_API_KEY: undefined,
      DEEPSEEK_BASE_URL: "https://api.deepseek.com",
      SEARCH_PROVIDER: "deepseek" as const,
      VERIFY_PROVIDER: "deepseek" as const,
      VERIFY_MAX_ATOMS: 8,
      REPAIR_MAX_ATTEMPTS: 1,
      MAX_PUBLISHED_PER_RUN: 2,
      MAX_LINKS_PER_SOURCE: 15,
      MAX_PROCESSED_PER_RUN: 10,
      FETCH_CONCURRENCY: 5,
      RUN_TIMEOUT_MS: 1_500_000,
      MAX_PUBLISHED_PER_DAY: 3,
      SOURCE_AUTO_PAUSE_AFTER: 5,
      SCRAPINGANT_CONCURRENCY: 1,
      TRIAGE_BATCH_SIZE: 25,
      TRIAGE_MAX_PER_RUN: 150,
      TRIAGE_MIN_SCORE: 4,
      R2_ENDPOINT: undefined,
      R2_BUCKET: "articles",
      R2_ACCESS_KEY_ID: undefined,
      R2_SECRET_ACCESS_KEY: undefined,
      R2_PUBLIC_BASE_URL: "https://media.kombain.pl",
      IMAGE_PROVIDER: "gemini" as const,
      IMAGE_MODEL: "gemini-3.1-flash-lite-image",
      FAL_API_KEY: undefined,
      FAL_IMAGE_MODEL: "fal-ai/flux/schnell",
      IMAGE_TIMEOUT_MS: 45_000,
      ARTICLE_IMAGES_MIN: 2,
      ARTICLE_IMAGES_MAX: 3,
    };

    const dry = buildRunOptions(
      {
        command: "run",
        dryRun: true,
        json: false,
        limit: 1,
        maxLinks: 5,
        sourceId: "src-1",
        url: "https://x",
        trigger: "manual",
        notifyMode: "telegram",
      },
      config
    );
    expect(dry.config.MAX_PUBLISHED_PER_RUN).toBe(1);
    expect(dry.options).toMatchObject({ dryRun: true, maxProcessed: 1, maxLinks: 5, sourceId: "src-1", url: "https://x" });

    const real = buildRunOptions(
      { command: "run", dryRun: false, json: false, limit: 2, trigger: "manual", notifyMode: "telegram" },
      config
    );
    expect(real.options).toMatchObject({ dryRun: false, maxProcessed: undefined, maxLinks: 15 });
  });

  it("runCli przekazuje dryRun/maxProcessed i zamyka pool", async () => {
    const end = vi.fn(async () => {});
    const run = vi.fn(async (..._args: Parameters<typeof runOnce>): Promise<RunReport> => REPORT);
    const makePool = vi.fn(() => ({ end }) as unknown as Pool);

    const code = await runCli(["run", "--dry-run", "--limit", "1", "--max-links", "5"], {
      env: { DIRECT_DATABASE_URL: "postgres://x", GEMINI_API_KEY: "k" },
      stdout: () => {},
      runOnce: run as unknown as typeof runOnce,
      createPool: makePool as unknown as typeof createPool,
    });

    expect(code).toBe(0);
    const call = run.mock.calls[0]!;
    expect(call[1]).toMatchObject({ MAX_PUBLISHED_PER_RUN: 1 });
    expect(call[2]).toMatchObject({ dryRun: true, maxProcessed: 1, maxLinks: 5 });
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("runCli bez dry-run nie ustawia maxProcessed", async () => {
    const run = vi.fn(async (..._args: Parameters<typeof runOnce>): Promise<RunReport> => REPORT);
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;

    await runCli(["run", "--limit", "2"], {
      env: { DIRECT_DATABASE_URL: "postgres://x", GEMINI_API_KEY: "k" },
      stdout: () => {},
      runOnce: run as unknown as typeof runOnce,
      createPool: makePool as unknown as typeof createPool,
    });

    expect(run.mock.calls[0]?.[2]).toMatchObject({ dryRun: false, maxProcessed: undefined });
  });

  it("odrzuca błędne --run-id/--trigger/--notify-mode z exit code 2", async () => {
    await expect(runCli(["run", "--run-id", "bad\r\nheader"], { stdout: () => {} })).resolves.toBe(2);
    await expect(runCli(["run", "--trigger", "invalid"], { stdout: () => {} })).resolves.toBe(2);
    await expect(runCli(["run", "--notify-mode", "sms"], { stdout: () => {} })).resolves.toBe(2);
  });

  it("domyślny telegram + --dry-run: zero webhooka i zero Telegrama", async () => {
    const run = vi.fn(async (..._args: Parameters<typeof runOnce>): Promise<RunReport> => REPORT);
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const webhook = vi.fn(
      async (_cfg: CompletionWebhookConfig, _payload: CompletionWebhookPayload): Promise<CompletionWebhookResult> => ({
        ok: true,
        status: 200,
      })
    );
    const tg = vi.fn(async () => true);

    const code = await runCli(["run", "--dry-run"], {
      env: {
        DIRECT_DATABASE_URL: "postgres://x",
        GEMINI_API_KEY: "k",
        COMPLETION_WEBHOOK_URL: "http://host.docker.internal:42617/sop/kombain-done",
      },
      stdout: () => {},
      runOnce: run as unknown as typeof runOnce,
      createPool: makePool as unknown as typeof createPool,
      sendCompletionWebhook: webhook,
      sendTelegramMessage: tg,
    });

    expect(code).toBe(0);
    expect(webhook).not.toHaveBeenCalled();
    expect(tg).not.toHaveBeenCalled();
    expect(run.mock.calls[0]?.[2]?.notify).toBeUndefined();
  });

  it("--dry-run --notify-mode webhook wysyła webhook z dry_run=true i auto-UUID", async () => {
    const run = vi.fn(async (..._args: Parameters<typeof runOnce>): Promise<RunReport> => ({
      ...REPORT,
      articles: [{ id: "a1", status: "published", needs_human_check: false, title: "T", slug: "s" }],
    }));
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const webhook = vi.fn(
      async (_cfg: CompletionWebhookConfig, _payload: CompletionWebhookPayload): Promise<CompletionWebhookResult> => ({
        ok: true,
        status: 200,
      })
    );
    const tg = vi.fn(async (_text: string) => true);

    const code = await runCli(["run", "--dry-run", "--notify-mode", "webhook", "--trigger", "zeroclaw"], {
      env: {
        DIRECT_DATABASE_URL: "postgres://x",
        GEMINI_API_KEY: "k",
        COMPLETION_WEBHOOK_URL: "http://host.docker.internal:42617/sop/kombain-done",
      },
      stdout: () => {},
      runOnce: run as unknown as typeof runOnce,
      createPool: makePool as unknown as typeof createPool,
      sendCompletionWebhook: webhook,
      sendTelegramMessage: tg,
    });

    expect(code).toBe(0);
    expect(webhook).toHaveBeenCalledTimes(1);
    expect(tg).not.toHaveBeenCalled();
    const payload = webhook.mock.calls[0]![1];
    expect(payload.dry_run).toBe(true);
    expect(payload.status).toBe("ok");
    expect(payload.exit_code).toBe(0);
    expect(payload.trigger).toBe("zeroclaw");
    expect(payload.run_id).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    expect(payload.summary_text).toContain("DRY-RUN");
    expect(payload.summary_text).not.toContain("[DRY-RUN] DRY-RUN");
    expect(payload.articles).toEqual([{ id: "a1", status: "published", needs_human_check: false, title: "T", slug: "s" }]);
  });

  it("--notify-mode webhook z failującym webhookiem robi fallback na Telegram (bez skipowania)", async () => {
    const run = vi.fn(async (..._args: Parameters<typeof runOnce>): Promise<RunReport> => REPORT);
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const webhook = vi.fn(
      async (_cfg: CompletionWebhookConfig, _payload: CompletionWebhookPayload): Promise<CompletionWebhookResult> => ({
        ok: false,
        status: 503,
        reason: "http_503",
      })
    );
    const tg = vi.fn(async (_text: string) => true);

    const code = await runCli(["run", "--notify-mode", "webhook", "--run-id", "run-fb"], {
      env: {
        DIRECT_DATABASE_URL: "postgres://x",
        GEMINI_API_KEY: "k",
        COMPLETION_WEBHOOK_URL: "http://host.docker.internal:42617/sop/kombain-done",
        TELEGRAM_BOT_TOKEN: "bot",
        TELEGRAM_CHAT_ID: "chat",
      },
      stdout: () => {},
      runOnce: run as unknown as typeof runOnce,
      createPool: makePool as unknown as typeof createPool,
      sendCompletionWebhook: webhook,
      sendTelegramMessage: tg,
    });

    expect(code).toBe(0);
    expect(run.mock.calls[0]?.[2]?.skipSummaryNotify).toBe(true);
    expect(webhook).toHaveBeenCalledTimes(1);
    expect(tg).toHaveBeenCalledTimes(1);
    expect(tg.mock.calls[0]?.[0]).toContain("[webhook fallback: http_503]");
  });

  it("--notify-mode both wysyła webhook i dokładnie 1 Telegram (zero podwójnej wysyłki)", async () => {
    const run = vi.fn(async (..._args: Parameters<typeof runOnce>): Promise<RunReport> => REPORT);
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const webhook = vi.fn(
      async (_cfg: CompletionWebhookConfig, _payload: CompletionWebhookPayload): Promise<CompletionWebhookResult> => ({
        ok: true,
        status: 200,
      })
    );
    const tg = vi.fn(async () => true);
    const alert = vi.fn(async () => true);

    const code = await runCli(["run", "--notify-mode", "both"], {
      env: {
        DIRECT_DATABASE_URL: "postgres://x",
        GEMINI_API_KEY: "k",
        COMPLETION_WEBHOOK_URL: "http://host.docker.internal:42617/sop/kombain-done",
        TELEGRAM_BOT_TOKEN: "bot",
        TELEGRAM_CHAT_ID: "chat",
      },
      stdout: () => {},
      runOnce: run as unknown as typeof runOnce,
      createPool: makePool as unknown as typeof createPool,
      sendCompletionWebhook: webhook,
      sendTelegramMessage: tg,
      notify: alert,
    });

    expect(code).toBe(0);
    expect(run.mock.calls[0]?.[2]?.skipSummaryNotify).toBe(true);
    expect(webhook).toHaveBeenCalledTimes(1);
    expect(tg).toHaveBeenCalledTimes(1);
    expect(alert).not.toHaveBeenCalled();
  });

  it("--notify-mode auto: z URL = webhook, bez URL = telegram", async () => {
    const run = vi.fn(async (..._args: Parameters<typeof runOnce>): Promise<RunReport> => REPORT);
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const webhook = vi.fn(
      async (_cfg: CompletionWebhookConfig, _payload: CompletionWebhookPayload): Promise<CompletionWebhookResult> => ({
        ok: true,
        status: 200,
      })
    );
    const tg = vi.fn(async () => true);

    await runCli(["run", "--notify-mode", "auto"], {
      env: {
        DIRECT_DATABASE_URL: "postgres://x",
        GEMINI_API_KEY: "k",
        COMPLETION_WEBHOOK_URL: "http://host.docker.internal:42617/sop/kombain-done",
      },
      stdout: () => {},
      runOnce: run as unknown as typeof runOnce,
      createPool: makePool as unknown as typeof createPool,
      sendCompletionWebhook: webhook,
      sendTelegramMessage: tg,
    });
    expect(webhook).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[2]?.skipSummaryNotify).toBe(true);

    webhook.mockClear();
    run.mockClear();

    await runCli(["run", "--notify-mode", "auto"], {
      env: { DIRECT_DATABASE_URL: "postgres://x", GEMINI_API_KEY: "k" },
      stdout: () => {},
      runOnce: run as unknown as typeof runOnce,
      createPool: makePool as unknown as typeof createPool,
      sendCompletionWebhook: webhook,
      sendTelegramMessage: tg,
    });
    expect(webhook).not.toHaveBeenCalled();
    expect(run.mock.calls[0]?.[2]?.skipSummaryNotify).toBeUndefined();
  });

  it("wyjątek w run(...) w trybie webhook wysyła status=error ze zredagowanym error i rzuca dalej", async () => {
    const end = vi.fn(async () => {});
    const makePool = () => ({ end }) as unknown as Pool;
    const webhook = vi.fn(
      async (_cfg: CompletionWebhookConfig, _payload: CompletionWebhookPayload): Promise<CompletionWebhookResult> => ({
        ok: false,
        reason: "http_500",
      })
    );
    const tg = vi.fn(async (_text: string) => true);
    const run = vi.fn(async (): Promise<RunReport> => {
      throw new Error("DB fail with wh-secret-xyz");
    });

    await expect(
      runCli(["run", "--notify-mode", "webhook", "--run-id", "run-err"], {
        env: {
          DIRECT_DATABASE_URL: "postgres://x",
          GEMINI_API_KEY: "k",
          COMPLETION_WEBHOOK_URL: "http://host.docker.internal:42617/sop/kombain-done",
          COMPLETION_WEBHOOK_SECRET: "wh-secret-xyz",
          TELEGRAM_BOT_TOKEN: "bot",
          TELEGRAM_CHAT_ID: "chat",
        },
        stdout: () => {},
        runOnce: run as unknown as typeof runOnce,
        createPool: makePool as unknown as typeof createPool,
        sendCompletionWebhook: webhook,
        sendTelegramMessage: tg,
      })
    ).rejects.toThrow("DB fail");

    expect(end).toHaveBeenCalledTimes(1);
    expect(webhook).toHaveBeenCalledTimes(1);
    const payload = webhook.mock.calls[0]![1];
    expect(payload.status).toBe("error");
    expect(payload.exit_code).toBe(1);
    expect(payload.run_id).toBe("run-err");
    expect(payload.articles).toEqual([]);
    expect(payload.error).toBe("DB fail with [redacted]");
    expect(payload.summary_text).not.toContain("wh-secret-xyz");
    expect(payload.summary.errors).toEqual(["DB fail with [redacted]"]);
    expect(tg).toHaveBeenCalledTimes(1);
    expect(tg.mock.calls[0]?.[0]).toContain("[webhook fallback: http_500]");
  });

  it("wyjątek w deliverCompletion po udanym run(...) NIE wysyła drugiego webhooka ze status=error", async () => {
    const end = vi.fn(async () => {});
    const makePool = () => ({ end }) as unknown as Pool;
    const run = vi.fn(async (): Promise<RunReport> => REPORT);
    const webhook = vi.fn(
      async (_cfg: CompletionWebhookConfig, _payload: CompletionWebhookPayload): Promise<CompletionWebhookResult> => {
        throw new Error("webhook transport crash");
      }
    );
    const tg = vi.fn(async (_text: string) => true);

    await expect(
      runCli(["run", "--notify-mode", "webhook", "--run-id", "run-once-only"], {
        env: {
          DIRECT_DATABASE_URL: "postgres://x",
          GEMINI_API_KEY: "k",
          COMPLETION_WEBHOOK_URL: "http://host.docker.internal:42617/sop/kombain-done",
          TELEGRAM_BOT_TOKEN: "bot",
          TELEGRAM_CHAT_ID: "chat",
        },
        stdout: () => {},
        runOnce: run as unknown as typeof runOnce,
        createPool: makePool as unknown as typeof createPool,
        sendCompletionWebhook: webhook,
        sendTelegramMessage: tg,
      })
    ).rejects.toThrow("webhook transport crash");

    expect(end).toHaveBeenCalledTimes(1);
    expect(webhook).toHaveBeenCalledTimes(1);
    expect(webhook.mock.calls[0]?.[1]?.status).toBe("ok");
    expect(tg).not.toHaveBeenCalled();
  });

  it("--trigger cron (bez --dry-run) przekazuje healthcheck do runOnce (start + success bez duplikatu)", async () => {
    const hc = vi.fn(async () => true);
    const run = vi.fn(async (...args: Parameters<typeof runOnce>): Promise<RunReport> => {
      await args[2]?.healthcheck?.("start");
      await args[2]?.healthcheck?.("success");
      return REPORT;
    });
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;

    const code = await runCli(["run", "--trigger", "cron", "--notify-mode", "auto", "--json"], {
      env: {
        DIRECT_DATABASE_URL: "postgres://x",
        GEMINI_API_KEY: "k",
        HEALTHCHECKS_PING_URL: "https://hc-ping.test/uuid-cron",
      },
      stdout: () => {},
      runOnce: run as unknown as typeof runOnce,
      createPool: makePool as unknown as typeof createPool,
      pingHealthcheck: hc,
    });

    expect(code).toBe(0);
    expect(hc).toHaveBeenCalledTimes(2);
    expect(hc).toHaveBeenNthCalledWith(1, "start", { url: "https://hc-ping.test/uuid-cron" });
    expect(hc).toHaveBeenNthCalledWith(2, "success", { url: "https://hc-ping.test/uuid-cron" });
  });

  it("--trigger cron bez webhooka: fatalny błąd run(...) wysyła zredagowany Telegram i healthcheck /fail", async () => {
    const end = vi.fn(async () => {});
    const makePool = () => ({ end }) as unknown as Pool;
    const hc = vi.fn(async () => true);
    const tg = vi.fn(async (_text: string) => true);
    const run = vi.fn(async (...args: Parameters<typeof runOnce>): Promise<RunReport> => {
      await args[2]?.healthcheck?.("start");
      throw new Error("DB crash with secret-key-123 and https://hc-ping.test/uuid-cron");
    });

    await expect(
      runCli(["run", "--trigger", "cron", "--notify-mode", "auto"], {
        env: {
          DIRECT_DATABASE_URL: "postgres://x",
          GEMINI_API_KEY: "secret-key-123",
          TELEGRAM_BOT_TOKEN: "tg-bot-token",
          TELEGRAM_CHAT_ID: "chat-1",
          HEALTHCHECKS_PING_URL: "https://hc-ping.test/uuid-cron",
        },
        stdout: () => {},
        runOnce: run as unknown as typeof runOnce,
        createPool: makePool as unknown as typeof createPool,
        sendTelegramMessage: tg,
        pingHealthcheck: hc,
      })
    ).rejects.toThrow("DB crash");

    expect(end).toHaveBeenCalledTimes(1);
    expect(hc).toHaveBeenCalledTimes(2);
    expect(hc).toHaveBeenNthCalledWith(1, "start", { url: "https://hc-ping.test/uuid-cron" });
    expect(hc).toHaveBeenNthCalledWith(2, "fail", { url: "https://hc-ping.test/uuid-cron" });
    expect(tg).toHaveBeenCalledTimes(1);
    expect(tg.mock.calls[0]?.[0]).toContain("❌ worker_fatal:");
    expect(tg.mock.calls[0]?.[0]).not.toContain("secret-key-123");
    expect(tg.mock.calls[0]?.[0]).not.toContain("https://hc-ping.test/uuid-cron");
  });

  it("--trigger cron z webhookiem: fatalny błąd run(...) wysyła webhook error + healthcheck /fail (bez duplikatu Telegrama)", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const hc = vi.fn(async () => true);
    const webhook = vi.fn(
      async (_cfg: CompletionWebhookConfig, _payload: CompletionWebhookPayload): Promise<CompletionWebhookResult> => ({
        ok: true,
        status: 200,
      })
    );
    const tg = vi.fn(async (_text: string) => true);
    const run = vi.fn(async (): Promise<RunReport> => {
      throw new Error("fatal pipeline error");
    });

    await expect(
      runCli(["run", "--trigger", "cron", "--notify-mode", "auto"], {
        env: {
          DIRECT_DATABASE_URL: "postgres://x",
          GEMINI_API_KEY: "k",
          COMPLETION_WEBHOOK_URL: "http://host.docker.internal:42617/sop/kombain-done",
          HEALTHCHECKS_PING_URL: "https://hc-ping.test/uuid-cron",
        },
        stdout: () => {},
        runOnce: run as unknown as typeof runOnce,
        createPool: makePool as unknown as typeof createPool,
        sendCompletionWebhook: webhook,
        sendTelegramMessage: tg,
        pingHealthcheck: hc,
      })
    ).rejects.toThrow("fatal pipeline error");

    expect(webhook).toHaveBeenCalledTimes(1);
    expect(webhook.mock.calls[0]?.[1]?.status).toBe("error");
    expect(tg).not.toHaveBeenCalled();
    expect(hc).toHaveBeenCalledTimes(1);
    expect(hc).toHaveBeenCalledWith("fail", { url: "https://hc-ping.test/uuid-cron" });
  });

  it("--dry-run --trigger cron: zero pingów healthcheck nawet przy wyjątku", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const hc = vi.fn(async () => true);
    const tg = vi.fn(async (_text: string) => true);
    const run = vi.fn(async (...args: Parameters<typeof runOnce>): Promise<RunReport> => {
      expect(args[2]?.healthcheck).toBeUndefined();
      throw new Error("dry-run crash");
    });

    await expect(
      runCli(["run", "--dry-run", "--trigger", "cron", "--notify-mode", "telegram"], {
        env: {
          DIRECT_DATABASE_URL: "postgres://x",
          GEMINI_API_KEY: "k",
          TELEGRAM_BOT_TOKEN: "tg-bot-token",
          TELEGRAM_CHAT_ID: "chat-1",
          HEALTHCHECKS_PING_URL: "https://hc-ping.test/uuid-cron",
        },
        stdout: () => {},
        runOnce: run as unknown as typeof runOnce,
        createPool: makePool as unknown as typeof createPool,
        sendTelegramMessage: tg,
        pingHealthcheck: hc,
      })
    ).rejects.toThrow("dry-run crash");

    expect(hc).not.toHaveBeenCalled();
    expect(tg).not.toHaveBeenCalled();
  });

  it("błąd loadConfig podczas run bez --dry-run pinguje healthcheck /fail", async () => {
    const hc = vi.fn(async () => true);

    await expect(
      runCli(["run", "--trigger", "cron"], {
        env: { HEALTHCHECKS_PING_URL: "https://hc-ping.test/uuid-cfg" },
        stdout: () => {},
        pingHealthcheck: hc,
      })
    ).rejects.toThrow();

    expect(hc).toHaveBeenCalledTimes(1);
    expect(hc).toHaveBeenCalledWith("fail", { url: "https://hc-ping.test/uuid-cfg" });
  });

  it("błąd krytyczny z HEALTHCHECKS_PING_URL nie wycieka w ścieżce błędu / stderr (domyślne redactText)", async () => {
    const prevHc = process.env.HEALTHCHECKS_PING_URL;
    const hcUrl = "https://hc-ping.test/secret-cli-stderr-uuid";
    process.env.HEALTHCHECKS_PING_URL = hcUrl;
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const hc = vi.fn(async () => true);
    const webhook = vi.fn(
      async (_cfg: CompletionWebhookConfig, _payload: CompletionWebhookPayload): Promise<CompletionWebhookResult> => ({
        ok: true,
        status: 200,
      })
    );
    const run = vi.fn(async (): Promise<RunReport> => {
      throw new Error(`crash referencing ${hcUrl}/fail`);
    });

    try {
      let caught: unknown;
      try {
        await runCli(["run", "--trigger", "cron", "--notify-mode", "webhook"], {
          env: {
            DIRECT_DATABASE_URL: "postgres://x",
            GEMINI_API_KEY: "k",
            COMPLETION_WEBHOOK_URL: "http://host.docker.internal:42617/sop/kombain-done",
            HEALTHCHECKS_PING_URL: hcUrl,
          },
          stdout: () => {},
          runOnce: run as unknown as typeof runOnce,
          createPool: makePool as unknown as typeof createPool,
          sendCompletionWebhook: webhook,
          pingHealthcheck: hc,
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Error);
      const stderrLine = redactText(caught instanceof Error ? caught.message : String(caught));
      expect(stderrLine).not.toContain("secret-cli-stderr-uuid");
      expect(stderrLine).toContain("[redacted]");
      expect(webhook.mock.calls[0]?.[1]?.error).not.toContain("secret-cli-stderr-uuid");
      expect(webhook.mock.calls[0]?.[1]?.summary_text).not.toContain("secret-cli-stderr-uuid");
    } finally {
      if (prevHc === undefined) {
        delete process.env.HEALTHCHECKS_PING_URL;
      } else {
        process.env.HEALTHCHECKS_PING_URL = prevHc;
      }
    }
  });

  it("webhook payload z runCli zawiera summary.pending_media, pending_media w summary_text i media_status w articles bez ALERT", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const webhook = vi.fn(
      async (_cfg: CompletionWebhookConfig, _payload: CompletionWebhookPayload): Promise<CompletionWebhookResult> => ({
        ok: true,
        status: 200,
      })
    );
    const run = vi.fn(async (): Promise<RunReport> => ({
      ...REPORT,
      sources: 3,
      processed: 1,
      pending_media: 1,
      articles: [
        {
          id: "pm-1",
          status: "draft",
          needs_human_check: true,
          media_status: "pending_media",
          title: "John Deere 9RX",
          slug: "john-deere-9rx",
        },
      ],
    }));

    const code = await runCli(["run", "--trigger", "zeroclaw", "--notify-mode", "webhook"], {
      env: {
        DIRECT_DATABASE_URL: "postgres://x",
        GEMINI_API_KEY: "k",
        COMPLETION_WEBHOOK_URL: "http://host.docker.internal:42617/sop/kombain-done",
      },
      stdout: () => {},
      runOnce: run as unknown as typeof runOnce,
      createPool: makePool as unknown as typeof createPool,
      sendCompletionWebhook: webhook,
      pingHealthcheck: vi.fn(async () => true),
    });

    expect(code).toBe(0);
    const payload = webhook.mock.calls[0]?.[1];
    expect(payload?.summary.pending_media).toBe(1);
    expect(payload?.summary_text).toContain("pending_media: 1");
    expect(payload?.summary_text).not.toContain("ALERT");
    expect(payload?.articles).toEqual([
      {
        id: "pm-1",
        status: "draft",
        needs_human_check: true,
        media_status: "pending_media",
        title: "John Deere 9RX",
        slug: "john-deere-9rx",
      },
    ]);
  });
});

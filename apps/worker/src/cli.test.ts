import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { CATEGORIES } from "./prompts.js";
import { CliUsageError, buildRunOptions, maskEnv, parseArgs, renderPreview, runCli } from "./cli.js";
import type { RunReport } from "./orchestrator.js";
import type { runOnce } from "./orchestrator.js";
import type {
  ArticleForMediaAttachRow,
  ArticleForMediaRow,
  ArticleMediaListRow,
  PendingMediaArticleRow,
  UpdateArticleMediaContentInput,
  UpdatedArticleMediaContentRow,
  UpdatedArticleMediaRow,
  createPool,
} from "@kombain/db";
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
  it("domyślny run: bez dry-run, bez as-draft, trigger=manual, notifyMode=telegram", () => {
    expect(parseArgs(["run"])).toEqual({
      command: "run",
      dryRun: false,
      asDraft: false,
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
      asDraft: false,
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

  it("run --as-draft: dozwolony wyłącznie z domyślnym lub jawnym --trigger manual", () => {
    expect(parseArgs(["run", "--as-draft"])).toMatchObject({
      command: "run",
      asDraft: true,
      trigger: "manual",
    });
    expect(parseArgs(["run", "--as-draft", "--trigger", "manual"])).toMatchObject({
      command: "run",
      asDraft: true,
      trigger: "manual",
    });
    expect(() => parseArgs(["run", "--as-draft", "--trigger", "cron"])).toThrow(CliUsageError);
    expect(() => parseArgs(["run", "--as-draft", "--trigger", "zeroclaw"])).toThrow(CliUsageError);
  });

  it("odrzuca błędne --run-id, --trigger i --notify-mode", () => {
    expect(() => parseArgs(["run", "--run-id", "bad\r\nid"])).toThrow(CliUsageError);
    expect(() => parseArgs(["run", "--run-id", "has space"])).toThrow(CliUsageError);
    expect(() => parseArgs(["run", "--run-id", "a".repeat(129)])).toThrow(CliUsageError);
    expect(() => parseArgs(["run", "--trigger", "bot"])).toThrow(CliUsageError);
    expect(() => parseArgs(["run", "--notify-mode", "email"])).toThrow(CliUsageError);
  });

  it("run --category: akceptuje slug i pełną nazwę, odrzuca błędną wartość i kolizję z --url", () => {
    expect(parseArgs(["run", "--category", "agroenergetyka"])).toMatchObject({
      command: "run",
      category: "Agroenergetyka",
    });
    expect(parseArgs(["run", "--category", "  ai i automatyzacja  "])).toMatchObject({
      command: "run",
      category: "AI i Automatyzacja",
    });
    expect(parseArgs(["run", "--category", "Biznes AgTech i Prawo"])).toMatchObject({
      command: "run",
      category: "Biznes AgTech i Prawo",
    });
    expect(() => parseArgs(["run", "--category", "nie-ma"])).toThrow(CliUsageError);
    expect(() => parseArgs(["run", "--category", "agroenergetyka", "--url", "https://x"])).toThrow(CliUsageError);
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

  it("maskuje CF_ZONE_ID oraz CF_CACHE_PURGE_TOKEN i pokazuje PUBLIC_SITE_URL", () => {
    const empty = maskEnv({});
    expect(empty.CF_ZONE_ID).toBe("not set");
    expect(empty.CF_CACHE_PURGE_TOKEN).toBe("not set");
    expect(empty.PUBLIC_SITE_URL).toBe("https://kombain.pl");

    const configured = maskEnv({
      CF_ZONE_ID: "zone-id-secret-123",
      CF_CACHE_PURGE_TOKEN: "cf-purge-super-secret-token",
      PUBLIC_SITE_URL: "https://staging.kombain.pl",
    });
    const serialized = JSON.stringify(configured);
    expect(serialized).not.toContain("zone-id-secret-123");
    expect(serialized).not.toContain("cf-purge-super-secret-token");
    expect(configured.CF_ZONE_ID).toBe("set(len=18)");
    expect(configured.CF_CACHE_PURGE_TOKEN).toBe("set(len=27)");
    expect(configured.PUBLIC_SITE_URL).toBe("https://staging.kombain.pl");
  });
});

describe("runCli", () => {
  it("help → 0", async () => {
    const out: string[] = [];
    await expect(runCli([], { stdout: (line) => out.push(line) })).resolves.toBe(0);
    expect(out.join("\n")).toContain("preview-prompt");
    expect(out.join("\n")).toContain("--category SLUG|NAZWA");
    expect(out.join("\n")).toContain("--as-draft");
  });

  it("run --as-draft z --trigger cron lub zeroclaw → exit 2", async () => {
    await expect(runCli(["run", "--as-draft", "--trigger", "cron"], { stdout: () => {} })).resolves.toBe(2);
    await expect(runCli(["run", "--as-draft", "--trigger", "zeroclaw"], { stdout: () => {} })).resolves.toBe(2);
  });

  it("run --as-draft przekazuje asDraft do orchestratora i wypisuje asDraft w dry_run_done", async () => {
    const end = vi.fn(async () => {});
    const run = vi.fn(async (..._args: Parameters<typeof runOnce>): Promise<RunReport> => ({
      ...REPORT,
      as_draft: true,
      as_draft_ready: 0,
      dry_run: 1,
    }));
    const makePool = vi.fn(() => ({ end }) as unknown as Pool);
    const out: string[] = [];

    const code = await runCli(["run", "--dry-run", "--as-draft", "--limit", "1"], {
      env: { DIRECT_DATABASE_URL: "postgres://x", GEMINI_API_KEY: "k" },
      stdout: (line) => out.push(line),
      runOnce: run as unknown as typeof runOnce,
      createPool: makePool as unknown as typeof createPool,
    });

    expect(code).toBe(0);
    expect(run.mock.calls[0]?.[2]).toMatchObject({ dryRun: true, asDraft: true, maxProcessed: 1 });
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ event: "dry_run_done", asDraft: true });
  });

  it("run --category z błędną kategorią lub z --url → exit 2", async () => {
    await expect(runCli(["run", "--category", "invalid"], { stdout: () => {} })).resolves.toBe(2);
    await expect(
      runCli(["run", "--category", "agroenergetyka", "--url", "https://example.com/a"], { stdout: () => {} })
    ).resolves.toBe(2);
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
      PUBLIC_SITE_URL: "https://kombain.pl",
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
        asDraft: false,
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
      {
        command: "run",
        dryRun: false,
        asDraft: true,
        json: false,
        limit: 2,
        category: "Agroenergetyka",
        trigger: "manual",
        notifyMode: "telegram",
      },
      config
    );
    expect(real.options).toMatchObject({
      dryRun: false,
      asDraft: true,
      maxProcessed: undefined,
      maxLinks: 15,
      category: "Agroenergetyka",
    });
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

const SAMPLE_UUID = "11111111-2222-4333-8444-555555555555";
const SAMPLE_CATEGORY_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function makeAttachArticle(overrides: Partial<ArticleForMediaAttachRow> = {}): ArticleForMediaAttachRow {
  return {
    id: SAMPLE_UUID,
    slug: "john-deere-9rx",
    title: "John Deere 9RX 830 na testach polowych",
    source_url: "https://example.com/news/9rx",
    status: "draft",
    media_status: "pending_media",
    needs_human_check: true,
    tech_summary: { podmiot: "John Deere", technologia: "ciągnik 9RX 830", cel_wdrozenia: "uprawa wielkoobszarowa" },
    category_id: SAMPLE_CATEGORY_ID,
    category_name: "Inteligentne Maszyny i Drony",
    ...overrides,
  };
}

describe("CLI media — parseArgs (list-pending-media, attach-media, generate-ai-media)", () => {
  it("parsuje list-pending-media z domyślnym limitem 20 i odrzuca limit spoza 1..50", () => {
    expect(parseArgs(["list-pending-media"])).toEqual({ command: "list-pending-media", limit: 20, json: false });
    expect(parseArgs(["list-pending-media", "--limit", "50", "--json"])).toEqual({
      command: "list-pending-media",
      limit: 50,
      json: true,
    });
    expect(() => parseArgs(["list-pending-media", "--limit", "0"])).toThrow(CliUsageError);
    expect(() => parseArgs(["list-pending-media", "--limit", "51"])).toThrow(CliUsageError);
    expect(() => parseArgs(["list-pending-media", "--unknown"])).toThrow(CliUsageError);
  });

  it("waliduje argumenty attach-media (UUID, https bez credentials, attribution bez HTML i <=200 znaków)", () => {
    const valid = parseArgs([
      "attach-media",
      "--article-id",
      SAMPLE_UUID,
      "--image-url",
      "https://press.example.com/9rx.jpg",
      "--attribution",
      "  Fot. John Deere (materiały prasowe)  ",
      "--source-page-url",
      "https://press.example.com/newsroom/9rx",
      "--json",
    ]);
    expect(valid).toEqual({
      command: "attach-media",
      articleId: SAMPLE_UUID,
      imageUrl: "https://press.example.com/9rx.jpg",
      attribution: "Fot. John Deere (materiały prasowe)",
      sourcePageUrl: "https://press.example.com/newsroom/9rx",
      publish: false,
      force: false,
      json: true,
    });

    const base = [
      "attach-media",
      "--article-id",
      SAMPLE_UUID,
      "--image-url",
      "https://press.example.com/9rx.jpg",
      "--attribution",
      "Fot. John Deere",
      "--source-page-url",
      "https://press.example.com/newsroom/9rx",
    ];
    expect(() => parseArgs(["attach-media", "--article-id", "not-a-uuid", ...base.slice(3)])).toThrow(CliUsageError);
    expect(() =>
      parseArgs(["attach-media", "--article-id", SAMPLE_UUID, "--image-url", "http://press.example.com/9rx.jpg", ...base.slice(5)])
    ).toThrow(CliUsageError);
    expect(() =>
      parseArgs([
        "attach-media",
        "--article-id",
        SAMPLE_UUID,
        "--image-url",
        "https://user:pass@press.example.com/9rx.jpg",
        ...base.slice(5),
      ])
    ).toThrow(CliUsageError);
    expect(() =>
      parseArgs([
        "attach-media",
        "--article-id",
        SAMPLE_UUID,
        "--image-url",
        "https://press.example.com/9rx.jpg",
        "--attribution",
        "   ",
        "--source-page-url",
        "https://press.example.com/newsroom",
      ])
    ).toThrow(CliUsageError);
    expect(() =>
      parseArgs([
        "attach-media",
        "--article-id",
        SAMPLE_UUID,
        "--image-url",
        "https://press.example.com/9rx.jpg",
        "--attribution",
        "a".repeat(201),
        "--source-page-url",
        "https://press.example.com/newsroom",
      ])
    ).toThrow(CliUsageError);
    expect(() =>
      parseArgs([
        "attach-media",
        "--article-id",
        SAMPLE_UUID,
        "--image-url",
        "https://press.example.com/9rx.jpg",
        "--attribution",
        "<b>Fot.</b>",
        "--source-page-url",
        "https://press.example.com/newsroom",
      ])
    ).toThrow(CliUsageError);
    expect(() =>
      parseArgs([
        "attach-media",
        "--article-id",
        SAMPLE_UUID,
        "--image-url",
        "https://press.example.com/9rx.jpg",
        "--attribution",
        "Fot. Producent",
        "--source-page-url",
        "http://press.example.com/newsroom",
      ])
    ).toThrow(CliUsageError);
    expect(() => parseArgs(["attach-media", "--article-id", SAMPLE_UUID])).toThrow(CliUsageError);
  });

  it("waliduje argumenty generate-ai-media", () => {
    expect(parseArgs(["generate-ai-media", "--article-id", SAMPLE_UUID, "--publish", "--force", "--json"])).toEqual({
      command: "generate-ai-media",
      articleId: SAMPLE_UUID,
      publish: true,
      force: true,
      json: true,
    });
    expect(() => parseArgs(["generate-ai-media"])).toThrow(CliUsageError);
    expect(() => parseArgs(["generate-ai-media", "--article-id", "bad-id"])).toThrow(CliUsageError);
  });
});

describe("CLI media — runCli (list-pending-media, attach-media, generate-ai-media)", () => {
  it("help zawiera wszystkie 3 komendy mediowe", async () => {
    const out: string[] = [];
    const code = await runCli(["help"], { stdout: (line) => out.push(line) });
    expect(code).toBe(0);
    const help = out.join("\n");
    expect(help).toContain("list-pending-media");
    expect(help).toContain("attach-media");
    expect(help).toContain("generate-ai-media");
  });

  it("list-pending-media --json zwraca { ok: true, count, items } i zamyka pool", async () => {
    const end = vi.fn(async () => {});
    const makePool = vi.fn(() => ({ end }) as unknown as Pool);
    const items: PendingMediaArticleRow[] = [
      {
        id: SAMPLE_UUID,
        title: "John Deere 9RX",
        slug: "john-deere-9rx",
        source_url: "https://example.com/9rx",
        tech_summary: { podmiot: "John Deere" },
        created_at: new Date("2026-12-25T10:00:00.000Z"),
        category_name: "Inteligentne Maszyny i Drony",
      },
    ];
    const fetchPending = vi.fn(async () => items);
    const out: string[] = [];

    const code = await runCli(["list-pending-media", "--limit", "10", "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://user:secret@db:5432/kombain" },
      stdout: (line) => out.push(line),
      createPool: makePool as unknown as typeof createPool,
      fetchPendingMediaArticles: fetchPending,
    });

    expect(code).toBe(0);
    expect(fetchPending).toHaveBeenCalledWith(expect.anything(), 10);
    expect(end).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(out.join("\n")) as { ok: boolean; count: number; items: unknown[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.count).toBe(1);
    expect(parsed.items).toHaveLength(1);
  });

  it("attach-media happy path (domyślnie draft — Wariant A, media_status=ready, czysty JSON)", async () => {
    const end = vi.fn(async () => {});
    const makePool = vi.fn(() => ({ end }) as unknown as Pool);
    const fetchArticle = vi.fn(async () => makeAttachArticle());
    const fetchImg = vi.fn(async () => Buffer.from("raw-jpeg"));
    const optimizeImg = vi.fn(async () => ({
      buffer: Buffer.from("webp-bytes"),
      width: 1200,
      height: 675,
      bytes: 95_000,
      quality: 80,
      contentHash8: "a1b2c3d4",
    }));
    const uploadCover = vi.fn(async () => ({
      key: "articles/john-deere-9rx-a1b2c3d4.webp",
      url: "https://media.kombain.pl/articles/john-deere-9rx-a1b2c3d4.webp",
      contentHash8: "a1b2c3d4",
    }));
    const updatedRow: UpdatedArticleMediaRow = {
      id: SAMPLE_UUID,
      slug: "john-deere-9rx",
      status: "draft",
      image_url: "https://media.kombain.pl/articles/john-deere-9rx-a1b2c3d4.webp",
      image_attribution: "Fot. John Deere (materiały prasowe)",
      image_source_url: "https://press.deere.com/newsroom/9rx",
      media_status: "ready",
      needs_human_check: true,
      published_at: null,
    };
    const updateMedia = vi.fn(async () => updatedRow);
    const out: string[] = [];

    const code = await runCli(
      [
        "attach-media",
        "--article-id",
        SAMPLE_UUID,
        "--image-url",
        "https://press.deere.com/media/9rx.jpg",
        "--attribution",
        "Fot. John Deere (materiały prasowe)",
        "--source-page-url",
        "https://press.deere.com/newsroom/9rx",
        "--json",
      ],
      {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
        stdout: (line) => out.push(line),
        createPool: makePool as unknown as typeof createPool,
        fetchArticleForMediaAttach: fetchArticle,
        fetchExternalImageBuffer: fetchImg,
        optimizePressImageWebp: optimizeImg,
        uploadOptimizedCoverToR2: uploadCover,
        updateArticleMedia: updateMedia,
      }
    );

    expect(code).toBe(0);
    expect(end).toHaveBeenCalledTimes(1);
    expect(updateMedia).toHaveBeenCalledWith(expect.anything(), {
      articleId: SAMPLE_UUID,
      imageUrl: "https://media.kombain.pl/articles/john-deere-9rx-a1b2c3d4.webp",
      imageAttribution: "Fot. John Deere (materiały prasowe)",
      imageSourceUrl: "https://press.deere.com/newsroom/9rx",
      mediaStatus: "ready",
      externalRefs: [
        {
          title: "Materiały prasowe: John Deere",
          url: "https://press.deere.com/newsroom/9rx",
          source: "press.deere.com",
          kind: "media",
        },
      ],
      publish: false,
    });
    const payload = JSON.parse(out.join("\n")) as {
      ok: boolean;
      article: UpdatedArticleMediaRow;
      image: { contentHash8: string; width: number; height: number };
    };
    expect(payload.ok).toBe(true);
    expect(payload.article.status).toBe("draft");
    expect(payload.article.needs_human_check).toBe(true);
    expect(payload.article.media_status).toBe("ready");
    expect(payload.image.contentHash8).toBe("a1b2c3d4");
  });

  it("attach-media z --publish publikuje poprawny szkic, a --force pozwala podmienić okładkę na published", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const updateMedia = vi.fn(
      async (_db: unknown, input: { publish?: boolean }): Promise<UpdatedArticleMediaRow> => ({
        id: SAMPLE_UUID,
        slug: "john-deere-9rx",
        status: input.publish ? "published" : "published",
        image_url: "https://media.kombain.pl/articles/john-deere-9rx-12345678.webp",
        image_attribution: "Fot. John Deere",
        image_source_url: "https://press.deere.com/news",
        media_status: "ready",
        needs_human_check: false,
        published_at: new Date("2026-12-25T12:00:00.000Z"),
      })
    );
    const commonDeps = {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: () => {},
      createPool: makePool as unknown as typeof createPool,
      fetchExternalImageBuffer: vi.fn(async () => Buffer.from("raw")),
      optimizePressImageWebp: vi.fn(async () => ({
        buffer: Buffer.from("webp"),
        width: 1200,
        height: 675,
        bytes: 80_000,
        quality: 80,
        contentHash8: "12345678",
      })),
      uploadOptimizedCoverToR2: vi.fn(async () => ({
        key: "articles/john-deere-9rx-12345678.webp",
        url: "https://media.kombain.pl/articles/john-deere-9rx-12345678.webp",
        contentHash8: "12345678",
      })),
      updateArticleMedia: updateMedia,
    };

    const publishCode = await runCli(
      [
        "attach-media",
        "--article-id",
        SAMPLE_UUID,
        "--image-url",
        "https://press.deere.com/a.jpg",
        "--attribution",
        "Fot. John Deere",
        "--source-page-url",
        "https://press.deere.com/news",
        "--publish",
      ],
      { ...commonDeps, fetchArticleForMediaAttach: vi.fn(async () => makeAttachArticle()) }
    );
    expect(publishCode).toBe(0);
    expect(updateMedia).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ publish: true }));

    const forceCode = await runCli(
      [
        "attach-media",
        "--article-id",
        SAMPLE_UUID,
        "--image-url",
        "https://press.deere.com/a.jpg",
        "--attribution",
        "Fot. John Deere",
        "--source-page-url",
        "https://press.deere.com/news",
        "--force",
      ],
      {
        ...commonDeps,
        fetchArticleForMediaAttach: vi.fn(async () => makeAttachArticle({ status: "published" })),
      }
    );
    expect(forceCode).toBe(0);
  });

  it("attach-media odmawia (exit 2, zero sieci/R2/DB) dla: braku rekordu, rejected (nawet z --force), published bez --force, braku slug/category_id przy --publish", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const baseArgs = [
      "attach-media",
      "--article-id",
      SAMPLE_UUID,
      "--image-url",
      "https://press.deere.com/a.jpg",
      "--attribution",
      "Fot. John Deere",
      "--source-page-url",
      "https://press.deere.com/news",
      "--json",
    ];

    const scenarios: Array<{ name: string; extraArgs: string[]; article: ArticleForMediaAttachRow | null }> = [
      { name: "brak rekordu", extraArgs: [], article: null },
      { name: "rejected nawet z --force", extraArgs: ["--force"], article: makeAttachArticle({ status: "rejected" }) },
      { name: "published bez --force", extraArgs: [], article: makeAttachArticle({ status: "published" }) },
      { name: "--publish bez slug", extraArgs: ["--publish"], article: makeAttachArticle({ slug: null }) },
      { name: "--publish bez category_id", extraArgs: ["--publish"], article: makeAttachArticle({ category_id: null }) },
    ];

    for (const scenario of scenarios) {
      const fetchImg = vi.fn(async () => Buffer.from("x"));
      const uploadCover = vi.fn(async () => ({ key: "k", url: "https://media.kombain.pl/k", contentHash8: "00000000" }));
      const updateMedia = vi.fn(async () => null);
      const out: string[] = [];

      const code = await runCli([...baseArgs, ...scenario.extraArgs], {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
        stdout: (line) => out.push(line),
        createPool: makePool as unknown as typeof createPool,
        fetchArticleForMediaAttach: vi.fn(async () => scenario.article),
        fetchExternalImageBuffer: fetchImg,
        uploadOptimizedCoverToR2: uploadCover,
        updateArticleMedia: updateMedia,
      });

      expect(code, scenario.name).toBe(2);
      expect(fetchImg, scenario.name).not.toHaveBeenCalled();
      expect(uploadCover, scenario.name).not.toHaveBeenCalled();
      expect(updateMedia, scenario.name).not.toHaveBeenCalled();
      const json = JSON.parse(out.join("\n")) as { ok: boolean; code: number; error: string };
      expect(json.ok).toBe(false);
      expect(json.code).toBe(2);
    }
  });

  it("attach-media błąd sieci przerywa przed updateArticleMedia (exit 1, zero zapisu DB, redakcja sekretów)", async () => {
    const end = vi.fn(async () => {});
    const makePool = () => ({ end }) as unknown as Pool;
    const updateMedia = vi.fn(async () => null);
    const out: string[] = [];

    const code = await runCli(
      [
        "attach-media",
        "--article-id",
        SAMPLE_UUID,
        "--image-url",
        "https://press.deere.com/a.jpg",
        "--attribution",
        "Fot. John Deere",
        "--source-page-url",
        "https://press.deere.com/news",
        "--json",
      ],
      {
        env: {
          DIRECT_DATABASE_URL: "postgres://user:db-pass-secret@db/kombain",
          R2_SECRET_ACCESS_KEY: "r2-super-secret",
        },
        stdout: (line) => out.push(line),
        createPool: makePool as unknown as typeof createPool,
        fetchArticleForMediaAttach: vi.fn(async () => makeAttachArticle()),
        fetchExternalImageBuffer: vi.fn(async () => {
          throw new Error("Błąd HTTP 403 przy kluczu r2-super-secret i db-pass-secret");
        }),
        updateArticleMedia: updateMedia,
      }
    );

    expect(code).toBe(1);
    expect(updateMedia).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledTimes(1);
    const rawOut = out.join("\n");
    expect(rawOut).not.toContain("r2-super-secret");
    expect(rawOut).not.toContain("db-pass-secret");
    const json = JSON.parse(rawOut) as { ok: boolean; code: number; error: string };
    expect(json.ok).toBe(false);
    expect(json.code).toBe(1);
  });

  it("attach-media błędna walidacja wejścia z --json zwraca exit 2 bez otwierania poola", async () => {
    const makePool = vi.fn();
    const out: string[] = [];

    const code = await runCli(
      [
        "attach-media",
        "--article-id",
        "bad-uuid",
        "--image-url",
        "https://press.deere.com/a.jpg",
        "--attribution",
        "Fot. X",
        "--source-page-url",
        "https://press.deere.com/news",
        "--json",
      ],
      {
        stdout: (line) => out.push(line),
        createPool: makePool as unknown as typeof createPool,
      }
    );

    expect(code).toBe(2);
    expect(makePool).not.toHaveBeenCalled();
    const json = JSON.parse(out.join("\n")) as { ok: boolean; code: number };
    expect(json.ok).toBe(false);
    expect(json.code).toBe(2);
  });

  it("generate-ai-media (escape hatch): generuje tylko okładkę, zeruje attribution/source_url do null i ustawia media_status=ai (domyślnie draft)", async () => {
    const end = vi.fn(async () => {});
    const makePool = () => ({ end }) as unknown as Pool;
    const generateAi = vi.fn(async () => ({
      key: "articles/john-deere-9rx-deadbeef.webp",
      url: "https://media.kombain.pl/articles/john-deere-9rx-deadbeef.webp",
      contentHash8: "deadbeef",
      bytes: 72_000,
      provider: "gemini" as const,
    }));
    const updateMedia = vi.fn(
      async (): Promise<UpdatedArticleMediaRow> => ({
        id: SAMPLE_UUID,
        slug: "john-deere-9rx",
        status: "draft",
        image_url: "https://media.kombain.pl/articles/john-deere-9rx-deadbeef.webp",
        image_attribution: null,
        image_source_url: null,
        media_status: "ai",
        needs_human_check: true,
        published_at: null,
      })
    );
    const out: string[] = [];

    const code = await runCli(["generate-ai-media", "--article-id", SAMPLE_UUID, "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain", IMAGE_PROVIDER: "gemini", GEMINI_API_KEY: "k" },
      stdout: (line) => out.push(line),
      createPool: makePool as unknown as typeof createPool,
      fetchArticleForMediaAttach: vi.fn(async () => makeAttachArticle()),
      generateAiCoverOnly: generateAi,
      updateArticleMedia: updateMedia,
    });

    expect(code).toBe(0);
    expect(end).toHaveBeenCalledTimes(1);
    expect(generateAi).toHaveBeenCalledTimes(1);
    expect(generateAi).toHaveBeenCalledWith(
      expect.objectContaining({
        image: expect.objectContaining({
          brief: {
            provider: "deepseek",
            model: "deepseek-flash",
            geminiLiteModel: "gemini-3.1-flash-lite",
            geminiApiKey: "k",
            deepSeekApiKey: "",
            deepSeekBaseUrl: "https://api.deepseek.com",
            timeoutMs: 15_000,
          },
        }),
      })
    );
    expect(updateMedia).toHaveBeenCalledWith(expect.anything(), {
      articleId: SAMPLE_UUID,
      imageUrl: "https://media.kombain.pl/articles/john-deere-9rx-deadbeef.webp",
      imageAttribution: null,
      imageSourceUrl: null,
      mediaStatus: "ai",
      externalRefs: [],
      publish: false,
    });
    const parsed = JSON.parse(out.join("\n")) as {
      ok: boolean;
      article: UpdatedArticleMediaRow;
      image: { provider: string; contentHash8: string };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.article.media_status).toBe("ai");
    expect(parsed.article.image_attribution).toBeNull();
    expect(parsed.article.image_source_url).toBeNull();
    expect(parsed.article.status).toBe("draft");
    expect(parsed.article.needs_human_check).toBe(true);
    expect(parsed.image.contentHash8).toBe("deadbeef");
  });

  it("generate-ai-media egzekwuje strażniki (rejected/published/publish bez slug) oraz fail-closed dla IMAGE_PROVIDER=off", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;

    const genSpy = vi.fn();
    const updSpy = vi.fn();
    const rejectedCode = await runCli(["generate-ai-media", "--article-id", SAMPLE_UUID, "--force"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: () => {},
      createPool: makePool as unknown as typeof createPool,
      fetchArticleForMediaAttach: vi.fn(async () => makeAttachArticle({ status: "rejected" })),
      generateAiCoverOnly: genSpy,
      updateArticleMedia: updSpy,
    });
    expect(rejectedCode).toBe(2);
    expect(genSpy).not.toHaveBeenCalled();
    expect(updSpy).not.toHaveBeenCalled();

    const publishedCode = await runCli(["generate-ai-media", "--article-id", SAMPLE_UUID], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: () => {},
      createPool: makePool as unknown as typeof createPool,
      fetchArticleForMediaAttach: vi.fn(async () => makeAttachArticle({ status: "published" })),
      generateAiCoverOnly: genSpy,
      updateArticleMedia: updSpy,
    });
    expect(publishedCode).toBe(2);
    expect(genSpy).not.toHaveBeenCalled();

    // Realny generateAiCoverOnly z IMAGE_PROVIDER=off → exit 1, zero zapisu DB
    const out: string[] = [];
    const offCode = await runCli(["generate-ai-media", "--article-id", SAMPLE_UUID, "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain", IMAGE_PROVIDER: "off" },
      stdout: (line) => out.push(line),
      createPool: makePool as unknown as typeof createPool,
      fetchArticleForMediaAttach: vi.fn(async () => makeAttachArticle()),
      updateArticleMedia: updSpy,
    });
    expect(offCode).toBe(1);
    expect(updSpy).not.toHaveBeenCalled();
    const parsed = JSON.parse(out.join("\n")) as { ok: boolean; code: number; error: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe(1);
    expect(parsed.error).toContain("IMAGE_PROVIDER=off");
  });
});

const SAMPLE_HTML_WITH_FIGURES = [
  "<h2>Konstrukcja napędu</h2>",
  "<p>Nowy układ napędowy zapewnia większy moment obrotowy w ciężkiej uprawie.</p>",
  '<figure class="article-inline-figure" data-media-kind="ai"><img src="https://media.kombain.pl/articles/john-deere-9rx-inline-1-aaaaaaaa.webp" alt="Napęd AI" width="1200" height="675" loading="lazy" decoding="async" /></figure>',
  "<h2>Systemy autonomiczne</h2>",
  "<p>Kamery stereo i odbiornik RTK pozwalają prowadzić maszynę z dokładnością do 2 cm.</p>",
  '<figure class="article-inline-figure" data-media-kind="press"><img src="https://media.kombain.pl/articles/john-deere-9rx-inline-2-bbbbbbbb.webp" alt="Kabina 9RX" width="1200" height="675" loading="lazy" decoding="async" /><figcaption>Fot. John Deere (materiały prasowe)</figcaption></figure>',
  "<p>Źródło: <a href=\"https://example.com/news/9rx\">example.com</a></p>",
].join("");

function makeFullMediaArticle(overrides: Partial<ArticleForMediaRow> = {}): ArticleForMediaRow {
  return {
    id: SAMPLE_UUID,
    article_no: 14,
    slug: "john-deere-9rx",
    title: "John Deere 9RX 830 na testach polowych",
    source_url: "https://example.com/news/9rx",
    status: "draft",
    media_status: "pending_media",
    needs_human_check: true,
    image_url: "https://media.kombain.pl/articles/john-deere-9rx-oldcover.webp",
    image_attribution: null,
    image_source_url: null,
    inline_media_meta: [
      {
        r2_key: "articles/john-deere-9rx-inline-2-bbbbbbbb.webp",
        url: "https://media.kombain.pl/articles/john-deere-9rx-inline-2-bbbbbbbb.webp",
        attribution: "Fot. John Deere (materiały prasowe)",
        source_page_url: "https://press.deere.com/newsroom/9rx-kabina",
        attached_at: "2026-12-25T10:00:00.000Z",
      },
    ],
    external_refs: null,
    text_content: SAMPLE_HTML_WITH_FIGURES,
    tech_summary: { podmiot: "John Deere", technologia: "ciągnik 9RX 830", cel_wdrozenia: "uprawa wielkoobszarowa" },
    category_id: SAMPLE_CATEGORY_ID,
    category_name: "Inteligentne Maszyny i Drony",
    category_slug: "inteligentne-maszyny-i-drony",
    published_at: null,
    created_at: new Date("2026-12-25T09:00:00.000Z"),
    ...overrides,
  };
}

function makeUpdatedContentRow(
  article: ArticleForMediaRow,
  overrides: Partial<UpdatedArticleMediaContentRow> = {}
): UpdatedArticleMediaContentRow {
  return {
    id: article.id,
    article_no: article.article_no,
    slug: article.slug,
    status: article.status,
    image_url: article.image_url,
    image_attribution: article.image_attribution,
    image_source_url: article.image_source_url,
    media_status: article.media_status,
    inline_media_meta: article.inline_media_meta,
    text_content: article.text_content,
    needs_human_check: article.needs_human_check,
    published_at: article.published_at,
    ...overrides,
  };
}

describe("CLI media v2 (MEDIA-5) — parseArgs", () => {
  it("parsuje list-articles i odrzuca błędne flagi", () => {
    expect(parseArgs(["list-articles"])).toEqual({
      command: "list-articles",
      status: "all",
      limit: 20,
      json: false,
    });
    expect(
      parseArgs(["list-articles", "--status", "published", "--limit", "50", "--search", "  Deere  ", "--json"])
    ).toEqual({
      command: "list-articles",
      status: "published",
      limit: 50,
      search: "Deere",
      json: true,
    });
    expect(() => parseArgs(["list-articles", "--status", "rejected"])).toThrow(CliUsageError);
    expect(() => parseArgs(["list-articles", "--limit", "0"])).toThrow(CliUsageError);
    expect(() => parseArgs(["list-articles", "--limit", "51"])).toThrow(CliUsageError);
    expect(() => parseArgs(["list-articles", "--search", "   "])).toThrow(CliUsageError);
    expect(() => parseArgs(["list-articles", "--search", "abc\ndef"])).toThrow(CliUsageError);
    expect(() => parseArgs(["list-articles", "--unknown"])).toThrow(CliUsageError);
  });

  it("parsuje inspect-media z --article i aliasem --article-id", () => {
    expect(parseArgs(["inspect-media", "--article", "#14", "--json"])).toEqual({
      command: "inspect-media",
      articleRef: "#14",
      json: true,
    });
    expect(parseArgs(["inspect-media", "--article-id", "john-deere-9rx"])).toEqual({
      command: "inspect-media",
      articleRef: "john-deere-9rx",
      json: false,
    });
    expect(() => parseArgs(["inspect-media"])).toThrow(CliUsageError);
    expect(() => parseArgs(["inspect-media", "--article", "#14", "--article-id", SAMPLE_UUID])).toThrow(CliUsageError);
    expect(() => parseArgs(["inspect-media", "--article", "has space"])).toThrow(CliUsageError);
  });

  it("parsuje rozszerzone attach-media (--article, --clear-inline-ai) oraz generate-ai-media (--article)", () => {
    expect(
      parseArgs([
        "attach-media",
        "--article",
        "#14",
        "--image-url",
        "https://press.deere.com/9rx.jpg",
        "--attribution",
        "Fot. John Deere",
        "--source-page-url",
        "https://press.deere.com/newsroom",
        "--clear-inline-ai",
        "--json",
      ])
    ).toEqual({
      command: "attach-media",
      articleId: "#14",
      imageUrl: "https://press.deere.com/9rx.jpg",
      attribution: "Fot. John Deere",
      sourcePageUrl: "https://press.deere.com/newsroom",
      publish: false,
      force: false,
      clearInlineAi: true,
      json: true,
    });
    expect(() =>
      parseArgs([
        "attach-media",
        "--article",
        "#14",
        "--article-id",
        SAMPLE_UUID,
        "--image-url",
        "https://press.deere.com/9rx.jpg",
        "--attribution",
        "Fot. John Deere",
        "--source-page-url",
        "https://press.deere.com/newsroom",
      ])
    ).toThrow(CliUsageError);

    expect(parseArgs(["generate-ai-media", "--article", "#14", "--json"])).toEqual({
      command: "generate-ai-media",
      articleId: "#14",
      publish: false,
      force: false,
      json: true,
    });
    expect(() => parseArgs(["generate-ai-media", "--article", "#14", "--article-id", SAMPLE_UUID])).toThrow(
      CliUsageError
    );
  });

  it("parsuje i waliduje attach-inline-media (wzajemnie wykluczające się pozycje, URL, attribution, alt)", () => {
    const base = [
      "attach-inline-media",
      "--article",
      "#14",
      "--image-url",
      "https://press.deere.com/kabina.jpg",
      "--attribution",
      "Fot. John Deere",
      "--source-page-url",
      "https://press.deere.com/newsroom/9rx",
    ];
    expect(parseArgs(base)).toEqual({
      command: "attach-inline-media",
      articleRef: "#14",
      imageUrl: "https://press.deere.com/kabina.jpg",
      attribution: "Fot. John Deere",
      sourcePageUrl: "https://press.deere.com/newsroom/9rx",
      placement: { mode: "auto" },
      force: false,
      json: false,
    });
    expect(parseArgs([...base, "--replace", "2", "--alt", "Widok kabiny 9RX", "--force", "--json"])).toEqual({
      command: "attach-inline-media",
      articleRef: "#14",
      imageUrl: "https://press.deere.com/kabina.jpg",
      attribution: "Fot. John Deere",
      sourcePageUrl: "https://press.deere.com/newsroom/9rx",
      alt: "Widok kabiny 9RX",
      placement: { mode: "replace", slot: 2 },
      force: true,
      json: true,
    });
    expect(parseArgs([...base, "--after-section", "1"])).toMatchObject({
      placement: { mode: "after-section", sectionIndex: 1 },
    });
    expect(parseArgs([...base, "--position", "auto"])).toMatchObject({
      placement: { mode: "auto" },
    });

    // Wzajemnie wykluczające się flagi pozycji
    expect(() => parseArgs([...base, "--replace", "1", "--after-section", "1"])).toThrow(CliUsageError);
    expect(() => parseArgs([...base, "--replace", "1", "--position", "auto"])).toThrow(CliUsageError);
    expect(() => parseArgs([...base, "--after-section", "1", "--position", "auto"])).toThrow(CliUsageError);
    expect(() => parseArgs([...base, "--replace", "0"])).toThrow(CliUsageError);
    expect(() => parseArgs([...base, "--after-section", "-1"])).toThrow(CliUsageError);
    expect(() => parseArgs([...base, "--position", "top"])).toThrow(CliUsageError);
    expect(() => parseArgs([...base, "--alt", "<b>alt</b>"])).toThrow(CliUsageError);
    expect(() => parseArgs([...base, "--alt", "a".repeat(201)])).toThrow(CliUsageError);
    expect(() =>
      parseArgs([
        "attach-inline-media",
        "--article",
        "#14",
        "--image-url",
        "https://user:pass@press.deere.com/a.jpg",
        "--attribution",
        "Fot. JD",
        "--source-page-url",
        "https://press.deere.com/news",
      ])
    ).toThrow(CliUsageError);
  });

  it("parsuje i waliduje remove-inline-media (dokładnie jeden tryb)", () => {
    expect(parseArgs(["remove-inline-media", "--article", "#14", "--slot", "1", "--force", "--json"])).toEqual({
      command: "remove-inline-media",
      articleRef: "#14",
      selector: { mode: "slot", slot: 1 },
      force: true,
      json: true,
    });
    expect(parseArgs(["remove-inline-media", "--article-id", SAMPLE_UUID, "--all"])).toMatchObject({
      articleRef: SAMPLE_UUID,
      selector: { mode: "all" },
    });
    expect(parseArgs(["remove-inline-media", "--article", "14", "--ai-only"])).toMatchObject({
      selector: { mode: "ai-only" },
    });

    expect(() => parseArgs(["remove-inline-media", "--article", "#14"])).toThrow(CliUsageError);
    expect(() => parseArgs(["remove-inline-media", "--article", "#14", "--slot", "1", "--all"])).toThrow(CliUsageError);
    expect(() => parseArgs(["remove-inline-media", "--article", "#14", "--all", "--ai-only"])).toThrow(CliUsageError);
    expect(() => parseArgs(["remove-inline-media", "--article", "#14", "--slot", "0"])).toThrow(CliUsageError);
  });

  it("parsuje i waliduje regenerate-ai-media (--target, --count tylko dla all, --prompt-hint <= 200, bez --publish)", () => {
    expect(parseArgs(["regenerate-ai-media", "--article", "#14", "--target", "cover", "--json"])).toEqual({
      command: "regenerate-ai-media",
      articleRef: "#14",
      target: { kind: "cover", raw: "cover" },
      force: false,
      json: true,
    });
    expect(
      parseArgs([
        "regenerate-ai-media",
        "--article",
        "#14",
        "--target",
        "inline:2",
        "--prompt-hint",
        "  Zbliżenie na   czujnik LiDAR  ",
        "--force",
      ])
    ).toEqual({
      command: "regenerate-ai-media",
      articleRef: "#14",
      target: { kind: "inline", slot: 2, raw: "inline:2" },
      promptHint: "Zbliżenie na czujnik LiDAR",
      force: true,
      json: false,
    });
    expect(
      parseArgs(["regenerate-ai-media", "--article-id", "#14", "--target", "all", "--count", "3", "--json"])
    ).toEqual({
      command: "regenerate-ai-media",
      articleRef: "#14",
      target: { kind: "all", raw: "all" },
      count: 3,
      force: false,
      json: true,
    });

    expect(() => parseArgs(["regenerate-ai-media", "--article", "#14"])).toThrow(CliUsageError);
    expect(() => parseArgs(["regenerate-ai-media", "--article", "#14", "--target", "inline:0"])).toThrow(CliUsageError);
    expect(() => parseArgs(["regenerate-ai-media", "--article", "#14", "--target", "inline:01"])).toThrow(CliUsageError);
    expect(() => parseArgs(["regenerate-ai-media", "--article", "#14", "--target", "body"])).toThrow(CliUsageError);
    expect(() => parseArgs(["regenerate-ai-media", "--article", "#14", "--target", "cover", "--count", "2"])).toThrow(
      CliUsageError
    );
    expect(() => parseArgs(["regenerate-ai-media", "--article", "#14", "--target", "inline:1", "--count", "1"])).toThrow(
      CliUsageError
    );
    expect(() => parseArgs(["regenerate-ai-media", "--article", "#14", "--target", "all", "--count", "4"])).toThrow(
      CliUsageError
    );
    expect(() =>
      parseArgs(["regenerate-ai-media", "--article", "#14", "--target", "cover", "--prompt-hint", "   "])
    ).toThrow(CliUsageError);
    expect(() =>
      parseArgs(["regenerate-ai-media", "--article", "#14", "--target", "cover", "--prompt-hint", "a".repeat(201)])
    ).toThrow(CliUsageError);
    expect(() =>
      parseArgs(["regenerate-ai-media", "--article", "#14", "--target", "cover", "--prompt-hint", "a\nb"])
    ).toThrow(CliUsageError);
    expect(() => parseArgs(["regenerate-ai-media", "--article", "#14", "--target", "cover", "--publish"])).toThrow(
      CliUsageError
    );
  });
});

describe("CLI media v2 (MEDIA-5) — runCli", () => {
  it("help zawiera wszystkie nowe komendy mediowe", async () => {
    const out: string[] = [];
    const code = await runCli(["help"], { stdout: (line) => out.push(line) });
    expect(code).toBe(0);
    const help = out.join("\n");
    for (const cmd of [
      "list-articles",
      "inspect-media",
      "attach-media",
      "--clear-inline-ai",
      "attach-inline-media",
      "remove-inline-media",
      "generate-ai-media",
      "regenerate-ai-media",
    ]) {
      expect(help).toContain(cmd);
    }
  });

  it("list-articles --json zwraca zwięzłe pola z licznikami inline i ZERO text_content", async () => {
    const end = vi.fn(async () => {});
    const makePool = vi.fn(() => ({ end }) as unknown as Pool);
    const rows: ArticleMediaListRow[] = [
      {
        id: SAMPLE_UUID,
        article_no: 14,
        slug: "john-deere-9rx",
        title: "John Deere 9RX 830",
        status: "published",
        media_status: "ready",
        needs_human_check: false,
        image_url: "https://media.kombain.pl/articles/john-deere-9rx-12345678.webp",
        image_attribution: "Fot. John Deere",
        text_content: SAMPLE_HTML_WITH_FIGURES,
        category_name: "Inteligentne Maszyny i Drony",
        category_slug: "inteligentne-maszyny-i-drony",
        published_at: new Date("2026-12-25T11:00:00.000Z"),
        created_at: new Date("2026-12-25T09:00:00.000Z"),
      },
    ];
    const listMock = vi.fn(async () => rows);
    const out: string[] = [];

    const code = await runCli(["list-articles", "--status", "published", "--limit", "10", "--search", "Deere", "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: (line) => out.push(line),
      createPool: makePool as unknown as typeof createPool,
      listArticlesForMedia: listMock,
    });

    expect(code).toBe(0);
    expect(end).toHaveBeenCalledTimes(1);
    expect(listMock).toHaveBeenCalledWith(expect.anything(), {
      status: "published",
      limit: 10,
      search: "Deere",
    });
    const parsed = JSON.parse(out.join("\n")) as {
      ok: boolean;
      command: string;
      count: number;
      items: Array<Record<string, unknown>>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.command).toBe("list-articles");
    expect(parsed.count).toBe(1);
    expect(parsed.items[0]).toMatchObject({
      id: SAMPLE_UUID,
      article_no: 14,
      slug: "john-deere-9rx",
      title: "John Deere 9RX 830",
      status: "published",
      media_status: "ready",
      needs_human_check: false,
      has_cover: true,
      inline_count: 2,
      inline_ai_count: 1,
      inline_press_count: 1,
      category_name: "Inteligentne Maszyny i Drony",
    });
    expect(parsed.items[0]).not.toHaveProperty("text_content");
  });

  it("inspect-media zwraca manifest z cover.kind (press/ai/default/missing), inline wzbogaconym o source_page_url oraz sections", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;

    // 1. cover.kind = press + inline wzbogacony o source_page_url
    const outPress: string[] = [];
    const codePress = await runCli(["inspect-media", "--article", "#14", "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: (line) => outPress.push(line),
      createPool: makePool as unknown as typeof createPool,
      resolveArticleForMedia: vi.fn(async () => ({
        ok: true as const,
        article: makeFullMediaArticle({
          media_status: "ready",
          image_attribution: "Fot. John Deere",
          image_source_url: "https://press.deere.com/newsroom/9rx",
        }),
      })),
    });

    expect(codePress).toBe(0);
    const manifest = JSON.parse(outPress.join("\n")) as {
      ok: boolean;
      command: string;
      article: Record<string, unknown>;
      cover: { url: string | null; kind: string; attribution: string | null; source_page_url: string | null };
      inline: Array<{ slot: number; kind: string; source_page_url: string | null }>;
      sections: Array<{ index: number; heading: string; blockIndex: number }>;
      inline_media_meta: unknown[];
    };
    expect(manifest.ok).toBe(true);
    expect(manifest.command).toBe("inspect-media");
    expect(manifest.article.article_no).toBe(14);
    expect(manifest.article).not.toHaveProperty("text_content");
    expect(manifest.cover).toEqual({
      url: "https://media.kombain.pl/articles/john-deere-9rx-oldcover.webp",
      kind: "press",
      attribution: "Fot. John Deere",
      source_page_url: "https://press.deere.com/newsroom/9rx",
    });
    expect(manifest.inline).toHaveLength(2);
    expect(manifest.inline[0]).toMatchObject({ slot: 1, kind: "ai", source_page_url: null });
    expect(manifest.inline[1]).toMatchObject({
      slot: 2,
      kind: "press",
      source_page_url: "https://press.deere.com/newsroom/9rx-kabina",
    });
    expect(manifest.sections).toEqual([
      { index: 1, heading: "Konstrukcja napędu", blockIndex: 0 },
      { index: 2, heading: "Systemy autonomiczne", blockIndex: 2 },
    ]);
    expect(manifest.inline_media_meta).toHaveLength(1);

    // 2. Pozostałe warianty cover.kind: missing, default, ai
    const variants: Array<{
      name: string;
      patch: Partial<ArticleForMediaRow>;
      expectedKind: string;
    }> = [
      { name: "missing", patch: { image_url: null, media_status: "pending_media" }, expectedKind: "missing" },
      {
        name: "default via url",
        patch: { image_url: "https://media.kombain.pl/defaults/agroenergetyka.webp", media_status: "ai" },
        expectedKind: "default",
      },
      {
        name: "default via status",
        patch: { image_url: "https://media.kombain.pl/articles/x.webp", media_status: "default" },
        expectedKind: "default",
      },
      {
        name: "ai",
        patch: { image_url: "https://media.kombain.pl/articles/x.webp", media_status: "ai", image_attribution: null },
        expectedKind: "ai",
      },
    ];
    for (const v of variants) {
      const out: string[] = [];
      const code = await runCli(["inspect-media", "--article-id", "#14", "--json"], {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
        stdout: (line) => out.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({
          ok: true as const,
          article: makeFullMediaArticle(v.patch),
        })),
      });
      expect(code, v.name).toBe(0);
      const parsed = JSON.parse(out.join("\n")) as { cover: { kind: string } };
      expect(parsed.cover.kind, v.name).toBe(v.expectedKind);
    }
  });

  it("niejednoznaczny prefiks UUID zwraca exit 2 i wypisuje skróty dopasowanych artykułów", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const out: string[] = [];
    const code = await runCli(["inspect-media", "--article", "11111111", "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: (line) => out.push(line),
      createPool: makePool as unknown as typeof createPool,
      resolveArticleForMedia: vi.fn(async () => ({
        ok: false as const,
        reason: "ambiguous" as const,
        matches: [
          { id: "11111111-aaaa-4333-8444-555555555551", article_no: 14, slug: "art-14", title: "Artykuł czternasty" },
          { id: "11111111-bbbb-4333-8444-555555555552", article_no: 15, slug: "art-15", title: "Artykuł piętnasty" },
        ],
      })),
    });

    expect(code).toBe(2);
    const parsed = JSON.parse(out.join("\n")) as { ok: boolean; code: number; error: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe(2);
    expect(parsed.error).toContain("#14");
    expect(parsed.error).toContain("#15");
    expect(parsed.error).toContain("art-14");
    expect(parsed.error).toContain("art-15");
  });

  it("attach-media --article #14 --clear-inline-ai atomowo usuwa tylko grafiki AI i zachowuje prasowe", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const article = makeFullMediaArticle();
    const updateContent = vi.fn(async (_db: unknown, input: { textContent?: string | null; inlineMediaMeta?: unknown[] }) =>
      makeUpdatedContentRow(article, {
        image_url: "https://media.kombain.pl/articles/john-deere-9rx-deadbeef.webp",
        image_attribution: "Fot. John Deere (materiały prasowe)",
        image_source_url: "https://press.deere.com/newsroom/9rx",
        media_status: "ready",
        text_content: input.textContent ?? article.text_content,
      })
    );
    const out: string[] = [];

    const code = await runCli(
      [
        "attach-media",
        "--article",
        "#14",
        "--image-url",
        "https://press.deere.com/media/9rx.jpg",
        "--attribution",
        "Fot. John Deere (materiały prasowe)",
        "--source-page-url",
        "https://press.deere.com/newsroom/9rx",
        "--clear-inline-ai",
        "--json",
      ],
      {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
        stdout: (line) => out.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article })),
        fetchExternalImageBuffer: vi.fn(async () => Buffer.from("raw")),
        optimizePressImageWebp: vi.fn(async () => ({
          buffer: Buffer.from("webp"),
          width: 1200,
          height: 675,
          bytes: 85_000,
          quality: 80,
          contentHash8: "deadbeef",
        })),
        uploadOptimizedCoverToR2: vi.fn(async () => ({
          key: "articles/john-deere-9rx-deadbeef.webp",
          url: "https://media.kombain.pl/articles/john-deere-9rx-deadbeef.webp",
          contentHash8: "deadbeef",
        })),
        updateArticleMediaContent: updateContent,
      }
    );

    expect(code).toBe(0);
    expect(updateContent).toHaveBeenCalledTimes(1);
    const updateInput = updateContent.mock.calls[0]![1] as {
      articleId: string;
      textContent?: string;
      inlineMediaMeta?: Array<{ url: string }>;
    };
    expect(updateInput.articleId).toBe(SAMPLE_UUID);
    expect(updateInput.textContent).not.toContain("john-deere-9rx-inline-1-aaaaaaaa.webp");
    expect(updateInput.textContent).toContain("john-deere-9rx-inline-2-bbbbbbbb.webp");
    expect(updateInput.inlineMediaMeta).toHaveLength(1);
    expect(updateInput.inlineMediaMeta?.[0]?.url).toContain("bbbbbbbb.webp");

    const parsed = JSON.parse(out.join("\n")) as {
      ok: boolean;
      article: { article_no: number };
      clearedInlineAiCount: number;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.article.article_no).toBe(14);
    expect(parsed.clearedInlineAiCount).toBe(1);
  });

  it("attach-inline-media --after-section 2 wstawia figurę press bez wycieku source_page_url w HTML i dopisuje audit trail", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const publishedAt = new Date("2026-12-20T08:30:00.000Z");
    const article = makeFullMediaArticle({ status: "published", published_at: publishedAt });
    const updateContent = vi.fn(
      async (_db: unknown, _input: UpdateArticleMediaContentInput) => makeUpdatedContentRow(article)
    );
    const uploadInline = vi.fn(async () => ({
      key: "articles/john-deere-9rx-inline-2-cafebabe.webp",
      url: "https://media.kombain.pl/articles/john-deere-9rx-inline-2-cafebabe.webp",
      contentHash8: "cafebabe",
    }));
    const out: string[] = [];

    const code = await runCli(
      [
        "attach-inline-media",
        "--article",
        "#14",
        "--image-url",
        "https://press.deere.com/media/rtk-antenna.jpg",
        "--attribution",
        "Fot. John Deere (press kit)",
        "--source-page-url",
        "https://press.deere.com/secret-pressroom/rtk-kit",
        "--after-section",
        "2",
        "--force",
        "--json",
      ],
      {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
        stdout: (line) => out.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article })),
        fetchExternalImageBuffer: vi.fn(async () => Buffer.from("raw-jpg")),
        optimizePressImageWebp: vi.fn(async () => ({
          buffer: Buffer.from("webp-inline"),
          width: 1200,
          height: 675,
          bytes: 91_000,
          quality: 80,
          contentHash8: "cafebabe",
        })),
        uploadOptimizedInlineToR2: uploadInline,
        updateArticleMediaContent: updateContent,
      }
    );

    expect(code).toBe(0);
    expect(uploadInline).toHaveBeenCalledTimes(1);
    expect(updateContent).toHaveBeenCalledTimes(1);
    const saved = updateContent.mock.calls[0]![1] as {
      articleId: string;
      textContent: string;
      inlineMediaMeta: Array<{ r2_key: string; url: string; attribution: string; source_page_url: string }>;
      publish?: boolean;
    };
    expect(saved.articleId).toBe(SAMPLE_UUID);
    expect(saved.publish).toBeUndefined();
    expect(saved.textContent).toContain('data-media-kind="press"');
    expect(saved.textContent).toContain("cafebabe.webp");
    expect(saved.textContent).toContain("<figcaption>Fot. John Deere (press kit)</figcaption>");
    // ZERO source_page_url w HTML
    expect(saved.textContent).not.toContain("secret-pressroom");
    expect(saved.textContent).not.toContain("https://press.deere.com/secret-pressroom/rtk-kit");
    // Audit trail zawiera source_page_url
    expect(saved.inlineMediaMeta).toHaveLength(2);
    expect(saved.inlineMediaMeta).toContainEqual(
      expect.objectContaining({
        r2_key: "articles/john-deere-9rx-inline-2-cafebabe.webp",
        url: "https://media.kombain.pl/articles/john-deere-9rx-inline-2-cafebabe.webp",
        attribution: "Fot. John Deere (press kit)",
        source_page_url: "https://press.deere.com/secret-pressroom/rtk-kit",
      })
    );

    const parsed = JSON.parse(out.join("\n")) as {
      ok: boolean;
      command: string;
      article: { status: string; published_at: string };
      mode: string;
      slot: number;
      inlineCount: number;
      image: { contentHash8: string };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.command).toBe("attach-inline-media");
    expect(parsed.mode).toBe("after-section");
    expect(parsed.inlineCount).toBe(3);
    expect(parsed.article.status).toBe("published");
    expect(parsed.article.published_at).toBe(publishedAt.toISOString());
    expect(parsed.image.contentHash8).toBe("cafebabe");
  });

  it("attach-inline-media --replace 2 podmienia slot i usuwa stary wpis z inline_media_meta", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const article = makeFullMediaArticle();
    const updateContent = vi.fn(
      async (_db: unknown, _input: UpdateArticleMediaContentInput) => makeUpdatedContentRow(article)
    );
    const out: string[] = [];

    const code = await runCli(
      [
        "attach-inline-media",
        "--article",
        "#14",
        "--image-url",
        "https://press.deere.com/media/nowa-kabina.jpg",
        "--attribution",
        "Fot. John Deere 2026",
        "--source-page-url",
        "https://press.deere.com/newsroom/2026",
        "--replace",
        "2",
        "--json",
      ],
      {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
        stdout: (line) => out.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article })),
        fetchExternalImageBuffer: vi.fn(async () => Buffer.from("raw")),
        optimizePressImageWebp: vi.fn(async () => ({
          buffer: Buffer.from("webp"),
          width: 1200,
          height: 675,
          bytes: 80_000,
          quality: 80,
          contentHash8: "99998888",
        })),
        uploadOptimizedInlineToR2: vi.fn(async () => ({
          key: "articles/john-deere-9rx-inline-2-99998888.webp",
          url: "https://media.kombain.pl/articles/john-deere-9rx-inline-2-99998888.webp",
          contentHash8: "99998888",
        })),
        updateArticleMediaContent: updateContent,
      }
    );

    expect(code).toBe(0);
    const saved = updateContent.mock.calls[0]![1] as {
      textContent: string;
      inlineMediaMeta: Array<{ url: string }>;
    };
    expect(saved.textContent).not.toContain("bbbbbbbb.webp");
    expect(saved.textContent).toContain("99998888.webp");
    expect(saved.textContent).not.toContain("https://press.deere.com/newsroom/2026");
    expect(saved.inlineMediaMeta).toHaveLength(1);
    expect(saved.inlineMediaMeta[0]?.url).toContain("99998888.webp");
    const parsed = JSON.parse(out.join("\n")) as { mode: string; slot: number; inlineCount: number };
    expect(parsed.mode).toBe("replace");
    expect(parsed.slot).toBe(2);
    expect(parsed.inlineCount).toBe(2);
  });

  it("attach-inline-media fail-fast przed siecią i R2 (exit 2) przy: rejected, published bez --force, błędnym slocie --replace i sekcji --after-section", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const base = [
      "attach-inline-media",
      "--article",
      "#14",
      "--image-url",
      "https://press.deere.com/a.jpg",
      "--attribution",
      "Fot. John Deere",
      "--source-page-url",
      "https://press.deere.com/news",
      "--json",
    ];

    const cases: Array<{ name: string; extra: string[]; article: ArticleForMediaRow }> = [
      { name: "rejected nawet z --force", extra: ["--force"], article: makeFullMediaArticle({ status: "rejected" }) },
      { name: "published bez --force", extra: [], article: makeFullMediaArticle({ status: "published" }) },
      { name: "błędny slot --replace 9", extra: ["--replace", "9"], article: makeFullMediaArticle() },
      { name: "błędna sekcja --after-section 9", extra: ["--after-section", "9"], article: makeFullMediaArticle() },
    ];

    for (const c of cases) {
      const fetchImg = vi.fn();
      const uploadInline = vi.fn();
      const updateContent = vi.fn();
      const out: string[] = [];
      const code = await runCli([...base, ...c.extra], {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
        stdout: (line) => out.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: c.article })),
        fetchExternalImageBuffer: fetchImg,
        uploadOptimizedInlineToR2: uploadInline,
        updateArticleMediaContent: updateContent,
      });

      expect(code, c.name).toBe(2);
      expect(fetchImg, c.name).not.toHaveBeenCalled();
      expect(uploadInline, c.name).not.toHaveBeenCalled();
      expect(updateContent, c.name).not.toHaveBeenCalled();
      const parsed = JSON.parse(out.join("\n")) as { ok: boolean; code: number };
      expect(parsed.ok, c.name).toBe(false);
      expect(parsed.code, c.name).toBe(2);
    }
  });

  it("attach-inline-media redaguje sekrety przy błędzie R2/sieci (exit 1, zero zapisu DB)", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const updateContent = vi.fn();
    const out: string[] = [];

    const code = await runCli(
      [
        "attach-inline-media",
        "--article",
        "#14",
        "--image-url",
        "https://press.deere.com/a.jpg",
        "--attribution",
        "Fot. John Deere",
        "--source-page-url",
        "https://press.deere.com/news",
        "--json",
      ],
      {
        env: {
          DIRECT_DATABASE_URL: "postgres://user:pg-secret-999@db/kombain",
          R2_SECRET_ACCESS_KEY: "r2-secret-999",
        },
        stdout: (line) => out.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: makeFullMediaArticle() })),
        fetchExternalImageBuffer: vi.fn(async () => {
          throw new Error("R2/network fail with r2-secret-999 and pg-secret-999");
        }),
        updateArticleMediaContent: updateContent,
      }
    );

    expect(code).toBe(1);
    expect(updateContent).not.toHaveBeenCalled();
    const raw = out.join("\n");
    expect(raw).not.toContain("r2-secret-999");
    expect(raw).not.toContain("pg-secret-999");
    const parsed = JSON.parse(raw) as { ok: boolean; code: number };
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe(1);
  });

  it("remove-inline-media: --slot, --ai-only, no-op bez zapisu DB oraz blokady rejected/published/slot-out-of-range", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const publishedAt = new Date("2026-12-21T10:00:00.000Z");

    // 1. --slot 2 na published z --force usuwa figurę press i czyści inline_media_meta, zachowując published_at
    const pubArticle = makeFullMediaArticle({ status: "published", published_at: publishedAt });
    const updSlot = vi.fn(
      async (_db: unknown, _input: UpdateArticleMediaContentInput) => makeUpdatedContentRow(pubArticle)
    );
    const outSlot: string[] = [];
    const codeSlot = await runCli(["remove-inline-media", "--article", "#14", "--slot", "2", "--force", "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: (line) => outSlot.push(line),
      createPool: makePool as unknown as typeof createPool,
      resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: pubArticle })),
      updateArticleMediaContent: updSlot,
    });
    expect(codeSlot).toBe(0);
    expect(updSlot).toHaveBeenCalledTimes(1);
    const slotSaved = updSlot.mock.calls[0]![1] as { textContent: string; inlineMediaMeta: unknown[] };
    expect(slotSaved.textContent).not.toContain("bbbbbbbb.webp");
    expect(slotSaved.textContent).toContain("aaaaaaaa.webp");
    expect(slotSaved.inlineMediaMeta).toEqual([]);
    const parsedSlot = JSON.parse(outSlot.join("\n")) as {
      ok: boolean;
      mode: string;
      removedCount: number;
      remainingInlineCount: number;
      article: { status: string; published_at: string };
    };
    expect(parsedSlot).toMatchObject({ ok: true, mode: "slot", removedCount: 1, remainingInlineCount: 1 });
    expect(parsedSlot.article.status).toBe("published");
    expect(parsedSlot.article.published_at).toBe(publishedAt.toISOString());

    // 2. --ai-only usuwa wyłącznie figury AI i zostawia prasowe oraz ich inline_media_meta
    const aiMixArticle = makeFullMediaArticle();
    const updAiOnly = vi.fn(
      async (_db: unknown, _input: UpdateArticleMediaContentInput) => makeUpdatedContentRow(aiMixArticle)
    );
    const outAiOnly: string[] = [];
    const codeAiOnly = await runCli(["remove-inline-media", "--article", "#14", "--ai-only", "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: (line) => outAiOnly.push(line),
      createPool: makePool as unknown as typeof createPool,
      resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: aiMixArticle })),
      updateArticleMediaContent: updAiOnly,
    });
    expect(codeAiOnly).toBe(0);
    expect(updAiOnly).toHaveBeenCalledTimes(1);
    const aiOnlySaved = updAiOnly.mock.calls[0]![1];
    expect(aiOnlySaved.textContent).not.toContain("aaaaaaaa.webp");
    expect(aiOnlySaved.textContent).toContain("bbbbbbbb.webp");
    expect(aiOnlySaved.inlineMediaMeta).toHaveLength(1);
    expect(JSON.parse(outAiOnly.join("\n"))).toMatchObject({
      ok: true,
      mode: "ai-only",
      removedCount: 1,
      remainingInlineCount: 1,
    });

    // 3. --all przy 0 figur: exit 0 i BRAK zapisu DB
    const noFiguresArticle = makeFullMediaArticle({ text_content: "<h2>Sekcja</h2><p>Tekst bez obrazów.</p>", inline_media_meta: [] });
    const updNoop = vi.fn();
    const outNoop: string[] = [];
    const codeNoop = await runCli(["remove-inline-media", "--article", "#14", "--all", "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: (line) => outNoop.push(line),
      createPool: makePool as unknown as typeof createPool,
      resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: noFiguresArticle })),
      updateArticleMediaContent: updNoop,
    });
    expect(codeNoop).toBe(0);
    expect(updNoop).not.toHaveBeenCalled();
    expect(JSON.parse(outNoop.join("\n"))).toMatchObject({ ok: true, removedCount: 0, remainingInlineCount: 0 });

    // 3. Blokady exit 2: rejected z --force, published bez --force, --slot poza zakresem
    for (const scenario of [
      { args: ["remove-inline-media", "--article", "#14", "--all", "--force", "--json"], art: makeFullMediaArticle({ status: "rejected" }) },
      { args: ["remove-inline-media", "--article", "#14", "--all", "--json"], art: makeFullMediaArticle({ status: "published" }) },
      { args: ["remove-inline-media", "--article", "#14", "--slot", "5", "--json"], art: makeFullMediaArticle() },
    ]) {
      const upd = vi.fn();
      const code = await runCli(scenario.args, {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
        stdout: () => {},
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: scenario.art })),
        updateArticleMediaContent: upd,
      });
      expect(code).toBe(2);
      expect(upd).not.toHaveBeenCalled();
    }
  });

  it("regenerate-ai-media: --target cover, --target inline:2 i --target all działają selektywnie bez naruszania pozostałych mediów", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const publishedAt = new Date("2026-12-22T07:00:00.000Z");

    // 1. --target cover: nie rusza text_content, zeruje attribution/source_url, przekazuje promptHint
    const artCover = makeFullMediaArticle({ status: "published", published_at: publishedAt });
    const genCover = vi.fn(async () => ({
      key: "articles/john-deere-9rx-11223344.webp",
      url: "https://media.kombain.pl/articles/john-deere-9rx-11223344.webp",
      contentHash8: "11223344",
      bytes: 70_000,
      provider: "gemini" as const,
    }));
    const updCover = vi.fn(async () =>
      makeUpdatedContentRow(artCover, {
        image_url: "https://media.kombain.pl/articles/john-deere-9rx-11223344.webp",
        image_attribution: null,
        image_source_url: null,
        media_status: "ai",
      })
    );
    const outCover: string[] = [];
    const codeCover = await runCli(
      ["regenerate-ai-media", "--article", "#14", "--target", "cover", "--prompt-hint", "Złota godzina na polu", "--force", "--json"],
      {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain", IMAGE_PROVIDER: "gemini", GEMINI_API_KEY: "k" },
        stdout: (line) => outCover.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: artCover })),
        generateAiCoverOnly: genCover,
        updateArticleMediaContent: updCover,
      }
    );
    expect(codeCover).toBe(0);
    expect(genCover).toHaveBeenCalledWith(expect.objectContaining({ promptHint: "Złota godzina na polu" }));
    expect(updCover).toHaveBeenCalledWith(expect.anything(), {
      articleId: SAMPLE_UUID,
      imageUrl: "https://media.kombain.pl/articles/john-deere-9rx-11223344.webp",
      imageAttribution: null,
      imageSourceUrl: null,
      mediaStatus: "ai",
      externalRefs: [
        {
          title: "Materiały prasowe: John Deere",
          url: "https://press.deere.com/newsroom/9rx-kabina",
          source: "press.deere.com",
          kind: "media",
        },
      ],
    });
    const parsedCover = JSON.parse(outCover.join("\n")) as {
      ok: boolean;
      target: string;
      provider: string;
      cover: { contentHash8: string };
      article: { status: string; published_at: string };
    };
    expect(parsedCover).toMatchObject({ ok: true, target: "cover", provider: "gemini" });
    expect(parsedCover.cover.contentHash8).toBe("11223344");
    expect(parsedCover.article.status).toBe("published");
    expect(parsedCover.article.published_at).toBe(publishedAt.toISOString());

    // 2. --target inline:2: nie rusza okładki, podmienia figurę na AI bez figcaption, uzgadnia inline_media_meta
    const artInline = makeFullMediaArticle();
    const genInline = vi.fn(async () => ({
      key: "articles/john-deere-9rx-inline-2-55667788.webp",
      url: "https://media.kombain.pl/articles/john-deere-9rx-inline-2-55667788.webp",
      bytes: 68_000,
      width: 1200,
      height: 675,
      contentHash8: "55667788",
      alt: "Systemy autonomiczne — John Deere 9RX 830",
      provider: "gemini" as const,
    }));
    const updInline = vi.fn(
      async (_db: unknown, _input: UpdateArticleMediaContentInput) => makeUpdatedContentRow(artInline)
    );
    const outInline: string[] = [];
    const codeInline = await runCli(
      ["regenerate-ai-media", "--article", "#14", "--target", "inline:2", "--prompt-hint", "Kamery stereo na dachu", "--json"],
      {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain", IMAGE_PROVIDER: "gemini", GEMINI_API_KEY: "k" },
        stdout: (line) => outInline.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: artInline })),
        generateSingleInlineAiImage: genInline,
        updateArticleMediaContent: updInline,
      }
    );
    expect(codeInline).toBe(0);
    expect(genInline).toHaveBeenCalledWith(
      expect.objectContaining({
        slotIndex: 2,
        sectionHeading: "Systemy autonomiczne",
        promptHint: "Kamery stereo na dachu",
      })
    );
    const savedInline = updInline.mock.calls[0]![1] as {
      imageUrl?: string;
      textContent: string;
      inlineMediaMeta: unknown[];
    };
    expect(savedInline.imageUrl).toBeUndefined();
    expect(savedInline.textContent).toContain("55667788.webp");
    expect(savedInline.textContent).not.toContain("bbbbbbbb.webp");
    expect(savedInline.textContent).not.toContain("<figcaption>");
    expect(savedInline.inlineMediaMeta).toEqual([]);
    expect(JSON.parse(outInline.join("\n"))).toMatchObject({
      ok: true,
      target: "inline:2",
      provider: "gemini",
      inline: [expect.objectContaining({ slot: 2, contentHash8: "55667788" })],
    });

    // 3. --target all --count 2: zapisuje okładkę, HTML i czyści inline_media_meta: []
    const artAll = makeFullMediaArticle();
    const regenAll = vi.fn(async () => ({
      cover: {
        key: "articles/john-deere-9rx-aaaa1111.webp",
        url: "https://media.kombain.pl/articles/john-deere-9rx-aaaa1111.webp",
        contentHash8: "aaaa1111",
        bytes: 71_000,
        provider: "fal" as const,
      },
      textContent: '<h2>Konstrukcja napędu</h2><p>Tekst</p><figure class="article-inline-figure" data-media-kind="ai"><img src="https://media.kombain.pl/articles/john-deere-9rx-inline-1-bbbb2222.webp" alt="A" width="1200" height="675" /></figure>',
      inline: [
        {
          slotIndex: 1,
          insertAfterBlockIndex: 1,
          sectionHeading: "Konstrukcja napędu",
          key: "articles/john-deere-9rx-inline-1-bbbb2222.webp",
          url: "https://media.kombain.pl/articles/john-deere-9rx-inline-1-bbbb2222.webp",
          bytes: 66_000,
          width: 1200,
          height: 675,
          contentHash8: "bbbb2222",
          alt: "A",
          provider: "fal" as const,
        },
      ],
      provider: "fal" as const,
    }));
    const updAll = vi.fn(async () =>
      makeUpdatedContentRow(artAll, {
        image_url: "https://media.kombain.pl/articles/john-deere-9rx-aaaa1111.webp",
        image_attribution: null,
        image_source_url: null,
        media_status: "ai",
        inline_media_meta: [],
      })
    );
    const outAll: string[] = [];
    const codeAll = await runCli(
      ["regenerate-ai-media", "--article", "#14", "--target", "all", "--count", "2", "--json"],
      {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain", IMAGE_PROVIDER: "fal", FAL_API_KEY: "fal-k" },
        stdout: (line) => outAll.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: artAll })),
        regenerateAllArticleAiMedia: regenAll,
        updateArticleMediaContent: updAll,
      }
    );
    expect(codeAll).toBe(0);
    expect(regenAll).toHaveBeenCalledWith(expect.objectContaining({ count: 2 }));
    expect(updAll).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        articleId: SAMPLE_UUID,
        imageUrl: "https://media.kombain.pl/articles/john-deere-9rx-aaaa1111.webp",
        imageAttribution: null,
        imageSourceUrl: null,
        mediaStatus: "ai",
        inlineMediaMeta: [],
      })
    );
    expect(JSON.parse(outAll.join("\n"))).toMatchObject({
      ok: true,
      target: "all",
      provider: "fal",
      cover: expect.objectContaining({ contentHash8: "aaaa1111" }),
      inline: [expect.objectContaining({ slot: 1, contentHash8: "bbbb2222" })],
    });
  });

  it("regenerate-ai-media: fail-fast przed AI dla błędnego inline:N / rejected / published bez --force (exit 2) oraz redakcja sekretów przy błędzie AI (exit 1)", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;

    // Fail-fast exit 2
    for (const c of [
      { args: ["regenerate-ai-media", "--article", "#14", "--target", "inline:9", "--json"], art: makeFullMediaArticle() },
      { args: ["regenerate-ai-media", "--article", "#14", "--target", "cover", "--force", "--json"], art: makeFullMediaArticle({ status: "rejected" }) },
      { args: ["regenerate-ai-media", "--article", "#14", "--target", "all", "--json"], art: makeFullMediaArticle({ status: "published" }) },
    ]) {
      const genCover = vi.fn();
      const genInline = vi.fn();
      const regenAll = vi.fn();
      const upd = vi.fn();
      const code = await runCli(c.args, {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
        stdout: () => {},
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: c.art })),
        generateAiCoverOnly: genCover,
        generateSingleInlineAiImage: genInline,
        regenerateAllArticleAiMedia: regenAll,
        updateArticleMediaContent: upd,
      });
      expect(code).toBe(2);
      expect(genCover).not.toHaveBeenCalled();
      expect(genInline).not.toHaveBeenCalled();
      expect(regenAll).not.toHaveBeenCalled();
      expect(upd).not.toHaveBeenCalled();
    }

    // Redakcja sekretu w błędzie AI (exit 1)
    const outErr: string[] = [];
    const updErr = vi.fn();
    const errCode = await runCli(["regenerate-ai-media", "--article", "#14", "--target", "cover", "--json"], {
      env: {
        DIRECT_DATABASE_URL: "postgres://user:db-top-secret@db/kombain",
        GEMINI_API_KEY: "AIza-super-secret-key",
      },
      stdout: (line) => outErr.push(line),
      createPool: makePool as unknown as typeof createPool,
      resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: makeFullMediaArticle() })),
      generateAiCoverOnly: vi.fn(async () => {
        throw new Error("Gemini 500 with AIza-super-secret-key and db-top-secret");
      }),
      updateArticleMediaContent: updErr,
    });
    expect(errCode).toBe(1);
    expect(updErr).not.toHaveBeenCalled();
    const rawErr = outErr.join("\n");
    expect(rawErr).not.toContain("AIza-super-secret-key");
    expect(rawErr).not.toContain("db-top-secret");
    expect(JSON.parse(rawErr)).toMatchObject({ ok: false, code: 1 });
  });

  it("generate-ai-media --article #14 działa przez resolveArticleForMedia i zwraca article_no", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const article = makeFullMediaArticle();
    const upd = vi.fn(async () =>
      makeUpdatedContentRow(article, {
        image_url: "https://media.kombain.pl/articles/john-deere-9rx-faceb00c.webp",
        image_attribution: null,
        image_source_url: null,
        media_status: "ai",
      })
    );
    const out: string[] = [];

    const code = await runCli(["generate-ai-media", "--article", "#14", "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: (line) => out.push(line),
      createPool: makePool as unknown as typeof createPool,
      resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article })),
      generateAiCoverOnly: vi.fn(async () => ({
        key: "articles/john-deere-9rx-faceb00c.webp",
        url: "https://media.kombain.pl/articles/john-deere-9rx-faceb00c.webp",
        contentHash8: "faceb00c",
        bytes: 69_000,
        provider: "gemini" as const,
      })),
      updateArticleMediaContent: upd,
    });

    expect(code).toBe(0);
    expect(upd).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ articleId: SAMPLE_UUID }));
    expect(JSON.parse(out.join("\n"))).toMatchObject({
      ok: true,
      command: "generate-ai-media",
      article: expect.objectContaining({ id: SAMPLE_UUID, article_no: 14, media_status: "ai" }),
    });
  });
});

describe("CLI media (MEDIA-6) — Cloudflare URL Cache Purge i maskowanie check-env", () => {
  it("check-env --json maskuje CF_CACHE_PURGE_TOKEN i CF_ZONE_ID bez wycieku wartości", async () => {
    const out: string[] = [];
    const code = await runCli(["check-env", "--json"], {
      env: {
        CF_ZONE_ID: "cf-zone-99999",
        CF_CACHE_PURGE_TOKEN: "cf-purge-token-top-secret",
        PUBLIC_SITE_URL: "https://kombain.pl",
      },
      stdout: (line) => out.push(line),
    });

    expect(code).toBe(0);
    const raw = out.join("\n");
    expect(raw).not.toContain("cf-zone-99999");
    expect(raw).not.toContain("cf-purge-token-top-secret");
    const parsed = JSON.parse(raw) as Record<string, string>;
    expect(parsed.CF_ZONE_ID).toBe("set(len=13)");
    expect(parsed.CF_CACHE_PURGE_TOKEN).toBe("set(len=25)");
    expect(parsed.PUBLIC_SITE_URL).toBe("https://kombain.pl");
  });

  it("draft w komendach mutujących media NIE wywołuje purgeCache i zwraca cachePurge.reason=not_published", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const draftArticle = makeFullMediaArticle({ status: "draft", published_at: null });
    const purgeSpy = vi.fn();

    const env = {
      DIRECT_DATABASE_URL: "postgres://db/kombain",
      CF_ZONE_ID: "zone-1",
      CF_CACHE_PURGE_TOKEN: "cf-tok-secret",
    };

    // 1. attach-media (draft bez --publish)
    const outAttach: string[] = [];
    expect(
      await runCli(
        [
          "attach-media",
          "--article",
          "#14",
          "--image-url",
          "https://press.deere.com/9rx.jpg",
          "--attribution",
          "Fot. John Deere",
          "--source-page-url",
          "https://press.deere.com/newsroom",
          "--json",
        ],
        {
          env,
          stdout: (line) => outAttach.push(line),
          createPool: makePool as unknown as typeof createPool,
          resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: draftArticle })),
          fetchExternalImageBuffer: vi.fn(async () => Buffer.from("raw")),
          optimizePressImageWebp: vi.fn(async () => ({
            buffer: Buffer.from("webp"),
            width: 1200,
            height: 675,
            bytes: 80_000,
            quality: 80,
            contentHash8: "a1b2c3d4",
          })),
          uploadOptimizedCoverToR2: vi.fn(async () => ({
            key: "articles/john-deere-9rx-a1b2c3d4.webp",
            url: "https://media.kombain.pl/articles/john-deere-9rx-a1b2c3d4.webp",
            contentHash8: "a1b2c3d4",
          })),
          updateArticleMediaContent: vi.fn(async () => makeUpdatedContentRow(draftArticle)),
          purgeCache: purgeSpy,
        }
      )
    ).toBe(0);
    expect(JSON.parse(outAttach.join("\n")).cachePurge).toEqual({
      attempted: false,
      purged: false,
      reason: "not_published",
    });

    // 2. attach-inline-media (draft)
    const outInline: string[] = [];
    expect(
      await runCli(
        [
          "attach-inline-media",
          "--article",
          "#14",
          "--image-url",
          "https://press.deere.com/kabina.jpg",
          "--attribution",
          "Fot. John Deere",
          "--source-page-url",
          "https://press.deere.com/newsroom",
          "--replace",
          "1",
          "--json",
        ],
        {
          env,
          stdout: (line) => outInline.push(line),
          createPool: makePool as unknown as typeof createPool,
          resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: draftArticle })),
          fetchExternalImageBuffer: vi.fn(async () => Buffer.from("raw")),
          optimizePressImageWebp: vi.fn(async () => ({
            buffer: Buffer.from("webp"),
            width: 1200,
            height: 675,
            bytes: 80_000,
            quality: 80,
            contentHash8: "11223344",
          })),
          uploadOptimizedInlineToR2: vi.fn(async () => ({
            key: "articles/john-deere-9rx-inline-1-11223344.webp",
            url: "https://media.kombain.pl/articles/john-deere-9rx-inline-1-11223344.webp",
            contentHash8: "11223344",
          })),
          updateArticleMediaContent: vi.fn(async () => makeUpdatedContentRow(draftArticle)),
          purgeCache: purgeSpy,
        }
      )
    ).toBe(0);
    expect(JSON.parse(outInline.join("\n")).cachePurge).toEqual({
      attempted: false,
      purged: false,
      reason: "not_published",
    });

    // 3. remove-inline-media (draft)
    const outRemove: string[] = [];
    expect(
      await runCli(["remove-inline-media", "--article", "#14", "--slot", "1", "--json"], {
        env,
        stdout: (line) => outRemove.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: draftArticle })),
        updateArticleMediaContent: vi.fn(async () => makeUpdatedContentRow(draftArticle)),
        purgeCache: purgeSpy,
      })
    ).toBe(0);
    expect(JSON.parse(outRemove.join("\n")).cachePurge).toEqual({
      attempted: false,
      purged: false,
      reason: "not_published",
    });

    // 4. generate-ai-media (draft bez --publish)
    const outGen: string[] = [];
    expect(
      await runCli(["generate-ai-media", "--article", "#14", "--json"], {
        env,
        stdout: (line) => outGen.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: draftArticle })),
        generateAiCoverOnly: vi.fn(async () => ({
          key: "articles/john-deere-9rx-faceb00c.webp",
          url: "https://media.kombain.pl/articles/john-deere-9rx-faceb00c.webp",
          contentHash8: "faceb00c",
          bytes: 70_000,
          provider: "gemini" as const,
        })),
        updateArticleMediaContent: vi.fn(async () => makeUpdatedContentRow(draftArticle)),
        purgeCache: purgeSpy,
      })
    ).toBe(0);
    expect(JSON.parse(outGen.join("\n")).cachePurge).toEqual({
      attempted: false,
      purged: false,
      reason: "not_published",
    });

    // 5. regenerate-ai-media (draft)
    const outRegen: string[] = [];
    expect(
      await runCli(["regenerate-ai-media", "--article", "#14", "--target", "cover", "--json"], {
        env,
        stdout: (line) => outRegen.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: draftArticle })),
        generateAiCoverOnly: vi.fn(async () => ({
          key: "articles/john-deere-9rx-beefcafe.webp",
          url: "https://media.kombain.pl/articles/john-deere-9rx-beefcafe.webp",
          contentHash8: "beefcafe",
          bytes: 70_000,
          provider: "gemini" as const,
        })),
        updateArticleMediaContent: vi.fn(async () => makeUpdatedContentRow(draftArticle)),
        purgeCache: purgeSpy,
      })
    ).toBe(0);
    expect(JSON.parse(outRegen.join("\n")).cachePurge).toEqual({
      attempted: false,
      purged: false,
      reason: "not_published",
    });

    expect(purgeSpy).not.toHaveBeenCalled();
  });

  it("published (--force) oraz --publish wywołują purgeCache z URL-ami artykułu i dołączają cachePurge do JSON", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const expectedUrls = [
      "https://kombain.pl/artykul/john-deere-9rx",
      "https://kombain.pl/",
      "https://kombain.pl/kategoria/inteligentne-maszyny-i-drony",
      "https://kombain.pl/sitemap.xml",
    ];
    const env = {
      DIRECT_DATABASE_URL: "postgres://db/kombain",
      CF_ZONE_ID: "zone-prod",
      CF_CACHE_PURGE_TOKEN: "cf-secret-prod",
      PUBLIC_SITE_URL: "https://kombain.pl",
    };

    // 1. attach-media --publish (draft → published)
    const purgePublish = vi.fn(async (urls: string[]) => ({ attempted: true, purged: true, urls }));
    const draftArticle = makeFullMediaArticle({ status: "draft" });
    const outPublish: string[] = [];
    const codePublish = await runCli(
      [
        "attach-media",
        "--article",
        "#14",
        "--image-url",
        "https://press.deere.com/9rx.jpg",
        "--attribution",
        "Fot. John Deere",
        "--source-page-url",
        "https://press.deere.com/newsroom",
        "--publish",
        "--json",
      ],
      {
        env,
        stdout: (line) => outPublish.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: draftArticle })),
        fetchExternalImageBuffer: vi.fn(async () => Buffer.from("raw")),
        optimizePressImageWebp: vi.fn(async () => ({
          buffer: Buffer.from("webp"),
          width: 1200,
          height: 675,
          bytes: 80_000,
          quality: 80,
          contentHash8: "1234abcd",
        })),
        uploadOptimizedCoverToR2: vi.fn(async () => ({
          key: "articles/john-deere-9rx-1234abcd.webp",
          url: "https://media.kombain.pl/articles/john-deere-9rx-1234abcd.webp",
          contentHash8: "1234abcd",
        })),
        updateArticleMediaContent: vi.fn(async () =>
          makeUpdatedContentRow(draftArticle, {
            status: "published",
            needs_human_check: false,
            published_at: new Date("2026-12-25T14:00:00.000Z"),
          })
        ),
        purgeCache: purgePublish,
      }
    );
    expect(codePublish).toBe(0);
    expect(purgePublish).toHaveBeenCalledTimes(1);
    expect(purgePublish).toHaveBeenCalledWith(expectedUrls, {
      zoneId: "zone-prod",
      apiToken: "cf-secret-prod",
    });
    expect(JSON.parse(outPublish.join("\n")).cachePurge).toEqual({ attempted: true, purged: true });

    // 2. regenerate-ai-media --target inline:1 --force na published
    const pubArticle = makeFullMediaArticle({
      status: "published",
      published_at: new Date("2026-12-20T08:00:00.000Z"),
    });
    const purgeRegen = vi.fn(async (urls: string[]) => ({ attempted: true, purged: true, urls }));
    const outRegen: string[] = [];
    const codeRegen = await runCli(
      ["regenerate-ai-media", "--article", "#14", "--target", "inline:1", "--force", "--json"],
      {
        env,
        stdout: (line) => outRegen.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: pubArticle })),
        generateSingleInlineAiImage: vi.fn(async () => ({
          key: "articles/john-deere-9rx-inline-1-abcd5678.webp",
          url: "https://media.kombain.pl/articles/john-deere-9rx-inline-1-abcd5678.webp",
          bytes: 67_000,
          width: 1200,
          height: 675,
          contentHash8: "abcd5678",
          alt: "Napęd",
          provider: "gemini" as const,
        })),
        updateArticleMediaContent: vi.fn(async () => makeUpdatedContentRow(pubArticle)),
        purgeCache: purgeRegen,
      }
    );
    expect(codeRegen).toBe(0);
    expect(purgeRegen).toHaveBeenCalledTimes(1);
    expect(purgeRegen).toHaveBeenCalledWith(expectedUrls, {
      zoneId: "zone-prod",
      apiToken: "cf-secret-prod",
    });
    expect(JSON.parse(outRegen.join("\n")).cachePurge).toEqual({ attempted: true, purged: true });

    // 3. remove-inline-media --all na published bez figur (no-op) NIE woła purgeCache
    const pubNoFig = makeFullMediaArticle({
      status: "published",
      published_at: new Date("2026-12-20T08:00:00.000Z"),
      text_content: "<h2>Sekcja</h2><p>Brak obrazów.</p>",
      inline_media_meta: [],
    });
    const purgeNoop = vi.fn();
    const outNoop: string[] = [];
    const codeNoop = await runCli(["remove-inline-media", "--article", "#14", "--all", "--force", "--json"], {
      env,
      stdout: (line) => outNoop.push(line),
      createPool: makePool as unknown as typeof createPool,
      resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: pubNoFig })),
      updateArticleMediaContent: vi.fn(),
      purgeCache: purgeNoop,
    });
    expect(codeNoop).toBe(0);
    expect(purgeNoop).not.toHaveBeenCalled();
    expect(JSON.parse(outNoop.join("\n")).cachePurge).toEqual({
      attempted: false,
      purged: false,
      reason: "no_changes",
    });
  });

  it("fail-open: błąd lub wyjątek purgeCache po zapisie DB zachowuje exit 0 i redaguje CF_CACHE_PURGE_TOKEN", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const pubArticle = makeFullMediaArticle({
      status: "published",
      published_at: new Date("2026-12-20T08:00:00.000Z"),
    });
    const env = {
      DIRECT_DATABASE_URL: "postgres://db/kombain",
      CF_ZONE_ID: "zone-prod",
      CF_CACHE_PURGE_TOKEN: "cf-ultra-secret-token-777",
    };

    // 1. Zwrócony błąd fail-open
    const outFail: string[] = [];
    const codeFail = await runCli(
      ["remove-inline-media", "--article", "#14", "--slot", "1", "--force", "--json"],
      {
        env,
        stdout: (line) => outFail.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: pubArticle })),
        updateArticleMediaContent: vi.fn(async () => makeUpdatedContentRow(pubArticle)),
        purgeCache: vi.fn(async (urls: string[]) => ({
          attempted: true,
          purged: false,
          reason: "http_403",
          urls,
        })),
      }
    );
    expect(codeFail).toBe(0);
    expect(JSON.parse(outFail.join("\n")).cachePurge).toEqual({
      attempted: true,
      purged: false,
      reason: "http_403",
    });

    // 2. Niespodziewany wyjątek z tokenem — nadal exit 0 i zero wycieku tokenu
    const outThrow: string[] = [];
    const codeThrow = await runCli(
      ["generate-ai-media", "--article", "#14", "--force", "--json"],
      {
        env,
        stdout: (line) => outThrow.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: pubArticle })),
        generateAiCoverOnly: vi.fn(async () => ({
          key: "articles/john-deere-9rx-dead1234.webp",
          url: "https://media.kombain.pl/articles/john-deere-9rx-dead1234.webp",
          contentHash8: "dead1234",
          bytes: 71_000,
          provider: "gemini" as const,
        })),
        updateArticleMediaContent: vi.fn(async () => makeUpdatedContentRow(pubArticle)),
        purgeCache: vi.fn(async () => {
          throw new Error("Unexpected purge error with cf-ultra-secret-token-777");
        }),
      }
    );
    expect(codeThrow).toBe(0);
    const rawThrow = outThrow.join("\n");
    expect(rawThrow).not.toContain("cf-ultra-secret-token-777");
    const parsedThrow = JSON.parse(rawThrow) as {
      ok: boolean;
      cachePurge: { attempted: boolean; purged: boolean; reason?: string };
    };
    expect(parsedThrow.ok).toBe(true);
    expect(parsedThrow.cachePurge.attempted).toBe(true);
    expect(parsedThrow.cachePurge.purged).toBe(false);
    expect(parsedThrow.cachePurge.reason).toContain("[REDACTED]");
  });
});

describe("CLI media (MEDIA-7) — deterministyczny reconcile kind: 'media' w external_refs", () => {
  const EDITORIAL_VERIFIED = {
    title: "Oficjalna specyfikacja",
    url: "https://specs.example/9rx",
    source: "specs.example",
    kind: "verified",
  };
  const MANUAL_REF = {
    title: "Ręczny link redakcji",
    url: "https://redakcja.example/notatka",
    source: "redakcja.example",
    kind: null,
  };

  it("attach-media: dopisuje źródło okładki, podmienia stare kind:media i chroni wpisy redakcyjne/ręczne oraz źródła inline", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const article = makeFullMediaArticle({
      image_source_url: "https://press.deere.com/newsroom/old-cover",
      image_attribution: "Fot. John Deere",
      external_refs: [
        EDITORIAL_VERIFIED,
        MANUAL_REF,
        {
          title: "Materiały prasowe: John Deere",
          url: "https://press.deere.com/newsroom/old-cover",
          source: "press.deere.com",
          kind: "media",
        },
        {
          title: "Materiały prasowe: John Deere",
          url: "https://press.deere.com/newsroom/9rx-kabina",
          source: "press.deere.com",
          kind: "media",
        },
      ],
    });
    const updateContent = vi.fn(
      async (_db: unknown, _input: UpdateArticleMediaContentInput) => makeUpdatedContentRow(article)
    );
    const out: string[] = [];

    const code = await runCli(
      [
        "attach-media",
        "--article",
        "#14",
        "--image-url",
        "https://press.deere.com/media/new-cover.jpg",
        "--attribution",
        "Fot. John Deere (materiały prasowe)",
        "--source-page-url",
        "https://press.deere.com/newsroom/new-cover?utm_source=press",
        "--json",
      ],
      {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
        stdout: (line) => out.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article })),
        fetchExternalImageBuffer: vi.fn(async () => Buffer.from("raw")),
        optimizePressImageWebp: vi.fn(async () => ({
          buffer: Buffer.from("webp"),
          width: 1200,
          height: 675,
          bytes: 80_000,
          quality: 80,
          contentHash8: "1122aabb",
        })),
        uploadOptimizedCoverToR2: vi.fn(async () => ({
          key: "articles/john-deere-9rx-1122aabb.webp",
          url: "https://media.kombain.pl/articles/john-deere-9rx-1122aabb.webp",
          contentHash8: "1122aabb",
        })),
        updateArticleMediaContent: updateContent,
      }
    );

    expect(code).toBe(0);
    const saved = updateContent.mock.calls[0]![1];
    expect(saved.externalRefs).toEqual([
      EDITORIAL_VERIFIED,
      MANUAL_REF,
      {
        title: "Materiały prasowe: John Deere",
        url: "https://press.deere.com/newsroom/new-cover",
        source: "press.deere.com",
        kind: "media",
      },
      {
        title: "Materiały prasowe: John Deere",
        url: "https://press.deere.com/newsroom/9rx-kabina",
        source: "press.deere.com",
        kind: "media",
      },
    ]);
    const parsed = JSON.parse(out.join("\n")) as {
      mediaExternalRefs: { count: number; added: number; removed: number };
    };
    expect(parsed.mediaExternalRefs).toEqual({ count: 2, added: 1, removed: 1 });
  });

  it("attach-inline-media: deduplikuje współdzielony URL z okładką i podmienia źródło przy --replace", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const sharedUrl = "https://press.deere.com/newsroom/9rx-shared";

    // 1. Współdzielony URL z okładką (wariant z www/utm) → brak duplikatu (count=1, added=0, removed=0)
    const artShared = makeFullMediaArticle({
      image_attribution: "Fot. John Deere (materiały prasowe)",
      image_source_url: sharedUrl,
      inline_media_meta: [],
      text_content: "<h2>Sekcja 1</h2><p>Akapit opisowy maszyny.</p><h2>Sekcja 2</h2><p>Drugi akapit.</p>",
      external_refs: [
        EDITORIAL_VERIFIED,
        {
          title: "Materiały prasowe: John Deere",
          url: sharedUrl,
          source: "press.deere.com",
          kind: "media",
        },
      ],
    });
    const updShared = vi.fn(
      async (_db: unknown, _input: UpdateArticleMediaContentInput) => makeUpdatedContentRow(artShared)
    );
    const outShared: string[] = [];

    const codeShared = await runCli(
      [
        "attach-inline-media",
        "--article",
        "#14",
        "--image-url",
        "https://press.deere.com/media/kabina.jpg",
        "--attribution",
        "Fot. John Deere",
        "--source-page-url",
        "https://www.press.deere.com/newsroom/9rx-shared/?utm_medium=social",
        "--after-section",
        "1",
        "--json",
      ],
      {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
        stdout: (line) => outShared.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: artShared })),
        fetchExternalImageBuffer: vi.fn(async () => Buffer.from("raw")),
        optimizePressImageWebp: vi.fn(async () => ({
          buffer: Buffer.from("webp"),
          width: 1200,
          height: 675,
          bytes: 82_000,
          quality: 80,
          contentHash8: "aa11bb22",
        })),
        uploadOptimizedInlineToR2: vi.fn(async () => ({
          key: "articles/john-deere-9rx-inline-1-aa11bb22.webp",
          url: "https://media.kombain.pl/articles/john-deere-9rx-inline-1-aa11bb22.webp",
          contentHash8: "aa11bb22",
        })),
        updateArticleMediaContent: updShared,
      }
    );

    expect(codeShared).toBe(0);
    expect(updShared.mock.calls[0]![1].externalRefs).toEqual([
      EDITORIAL_VERIFIED,
      {
        title: "Materiały prasowe: John Deere",
        url: sharedUrl,
        source: "press.deere.com",
        kind: "media",
      },
    ]);
    expect(JSON.parse(outShared.join("\n")).mediaExternalRefs).toEqual({ count: 1, added: 0, removed: 0 });

    // 2. --replace 2 podmienia stary inline press na nowy press → stary link znika, nowy wchodzi
    const artReplace = makeFullMediaArticle({
      external_refs: [
        MANUAL_REF,
        {
          title: "Materiały prasowe: John Deere",
          url: "https://press.deere.com/newsroom/9rx-kabina",
          source: "press.deere.com",
          kind: "media",
        },
      ],
    });
    const updReplace = vi.fn(
      async (_db: unknown, _input: UpdateArticleMediaContentInput) => makeUpdatedContentRow(artReplace)
    );
    const outReplace: string[] = [];

    const codeReplace = await runCli(
      [
        "attach-inline-media",
        "--article",
        "#14",
        "--image-url",
        "https://press.claas.com/media/new.jpg",
        "--attribution",
        "Zdjęcie: Claas / Pressroom",
        "--source-page-url",
        "https://press.claas.com/newsroom/2026",
        "--replace",
        "2",
        "--json",
      ],
      {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
        stdout: (line) => outReplace.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: artReplace })),
        fetchExternalImageBuffer: vi.fn(async () => Buffer.from("raw")),
        optimizePressImageWebp: vi.fn(async () => ({
          buffer: Buffer.from("webp"),
          width: 1200,
          height: 675,
          bytes: 82_000,
          quality: 80,
          contentHash8: "cc33dd44",
        })),
        uploadOptimizedInlineToR2: vi.fn(async () => ({
          key: "articles/john-deere-9rx-inline-2-cc33dd44.webp",
          url: "https://media.kombain.pl/articles/john-deere-9rx-inline-2-cc33dd44.webp",
          contentHash8: "cc33dd44",
        })),
        updateArticleMediaContent: updReplace,
      }
    );

    expect(codeReplace).toBe(0);
    expect(updReplace.mock.calls[0]![1].externalRefs).toEqual([
      MANUAL_REF,
      {
        title: "Materiały prasowe: Claas",
        url: "https://press.claas.com/newsroom/2026",
        source: "press.claas.com",
        kind: "media",
      },
    ]);
    expect(JSON.parse(outReplace.join("\n")).mediaExternalRefs).toEqual({ count: 1, added: 1, removed: 1 });
  });

  it("remove-inline-media: zachowuje wspólny link okładki, sprząta unikalny link inline i zachowuje no-op bez zapisu DB", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;

    // 1. Wspólny URL z okładką: usunięcie inline slot 2 zostawia link w external_refs
    const sharedCoverUrl = "https://press.deere.com/newsroom/9rx-kabina";
    const artShared = makeFullMediaArticle({
      image_attribution: "Fot. John Deere (materiały prasowe)",
      image_source_url: sharedCoverUrl,
      external_refs: [
        EDITORIAL_VERIFIED,
        {
          title: "Materiały prasowe: John Deere",
          url: sharedCoverUrl,
          source: "press.deere.com",
          kind: "media",
        },
      ],
    });
    const updShared = vi.fn(
      async (_db: unknown, _input: UpdateArticleMediaContentInput) => makeUpdatedContentRow(artShared)
    );
    const outShared: string[] = [];
    const codeShared = await runCli(["remove-inline-media", "--article", "#14", "--slot", "2", "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: (line) => outShared.push(line),
      createPool: makePool as unknown as typeof createPool,
      resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: artShared })),
      updateArticleMediaContent: updShared,
    });
    expect(codeShared).toBe(0);
    expect(updShared.mock.calls[0]![1].externalRefs).toEqual([
      EDITORIAL_VERIFIED,
      {
        title: "Materiały prasowe: John Deere",
        url: sharedCoverUrl,
        source: "press.deere.com",
        kind: "media",
      },
    ]);
    expect(JSON.parse(outShared.join("\n")).mediaExternalRefs).toEqual({ count: 1, added: 0, removed: 0 });

    // 2. Unikalny URL inline (brak źródła na okładce): usunięcie slot 2 sprząta kind:media, chroni wpisy redakcyjne
    const artUnique = makeFullMediaArticle({
      image_source_url: null,
      external_refs: [
        EDITORIAL_VERIFIED,
        MANUAL_REF,
        {
          title: "Materiały prasowe: John Deere",
          url: "https://press.deere.com/newsroom/9rx-kabina",
          source: "press.deere.com",
          kind: "media",
        },
      ],
    });
    const updUnique = vi.fn(
      async (_db: unknown, _input: UpdateArticleMediaContentInput) => makeUpdatedContentRow(artUnique)
    );
    const outUnique: string[] = [];
    const codeUnique = await runCli(["remove-inline-media", "--article", "#14", "--slot", "2", "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: (line) => outUnique.push(line),
      createPool: makePool as unknown as typeof createPool,
      resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: artUnique })),
      updateArticleMediaContent: updUnique,
    });
    expect(codeUnique).toBe(0);
    expect(updUnique.mock.calls[0]![1].externalRefs).toEqual([EDITORIAL_VERIFIED, MANUAL_REF]);
    expect(JSON.parse(outUnique.join("\n")).mediaExternalRefs).toEqual({ count: 0, added: 0, removed: 1 });

    // 3. No-op (--ai-only gdy brak figur AI): zero zapisu DB, zachowany licznik istniejących kind:media
    const artNoop = makeFullMediaArticle({
      text_content: "<h2>Sekcja</h2><p>Tekst bez obrazów AI.</p>",
      external_refs: [
        EDITORIAL_VERIFIED,
        {
          title: "Materiały prasowe: John Deere",
          url: sharedCoverUrl,
          source: "press.deere.com",
          kind: "media",
        },
      ],
    });
    const updNoop = vi.fn();
    const outNoop: string[] = [];
    const codeNoop = await runCli(["remove-inline-media", "--article", "#14", "--ai-only", "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: (line) => outNoop.push(line),
      createPool: makePool as unknown as typeof createPool,
      resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: artNoop })),
      updateArticleMediaContent: updNoop,
    });
    expect(codeNoop).toBe(0);
    expect(updNoop).not.toHaveBeenCalled();
    expect(JSON.parse(outNoop.join("\n")).mediaExternalRefs).toEqual({ count: 1, added: 0, removed: 0 });
  });

  it("generate-ai-media: sprząta źródło okładki prasowej, zachowuje źródła inline oraz wpisy redakcyjne/ręczne", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const article = makeFullMediaArticle({
      image_attribution: "Fot. Claas",
      image_source_url: "https://press.claas.com/cover-page",
      external_refs: [
        EDITORIAL_VERIFIED,
        MANUAL_REF,
        {
          title: "Materiały prasowe: Claas",
          url: "https://press.claas.com/cover-page",
          source: "press.claas.com",
          kind: "media",
        },
        {
          title: "Materiały prasowe: John Deere",
          url: "https://press.deere.com/newsroom/9rx-kabina",
          source: "press.deere.com",
          kind: "media",
        },
      ],
    });
    const upd = vi.fn(
      async (_db: unknown, _input: UpdateArticleMediaContentInput) =>
        makeUpdatedContentRow(article, {
          image_url: "https://media.kombain.pl/articles/john-deere-9rx-face0001.webp",
          image_attribution: null,
          image_source_url: null,
          media_status: "ai",
        })
    );
    const out: string[] = [];

    const code = await runCli(["generate-ai-media", "--article", "#14", "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: (line) => out.push(line),
      createPool: makePool as unknown as typeof createPool,
      resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article })),
      generateAiCoverOnly: vi.fn(async () => ({
        key: "articles/john-deere-9rx-face0001.webp",
        url: "https://media.kombain.pl/articles/john-deere-9rx-face0001.webp",
        contentHash8: "face0001",
        bytes: 69_000,
        provider: "gemini" as const,
      })),
      updateArticleMediaContent: upd,
    });

    expect(code).toBe(0);
    expect(upd.mock.calls[0]![1].externalRefs).toEqual([
      EDITORIAL_VERIFIED,
      MANUAL_REF,
      {
        title: "Materiały prasowe: John Deere",
        url: "https://press.deere.com/newsroom/9rx-kabina",
        source: "press.deere.com",
        kind: "media",
      },
    ]);
    expect(JSON.parse(out.join("\n")).mediaExternalRefs).toEqual({ count: 1, added: 0, removed: 1 });
  });

  it("regenerate-ai-media: target cover, inline:2 oraz all deterministycznie sprzątają wyłącznie zastąpione media", async () => {
    const makePool = () => ({ end: async () => {} }) as unknown as Pool;
    const baseArticle = makeFullMediaArticle({
      image_attribution: "Fot. Claas",
      image_source_url: "https://press.claas.com/cover-only",
      external_refs: [
        EDITORIAL_VERIFIED,
        MANUAL_REF,
        {
          title: "Materiały prasowe: Claas",
          url: "https://press.claas.com/cover-only",
          source: "press.claas.com",
          kind: "media",
        },
        {
          title: "Materiały prasowe: John Deere",
          url: "https://press.deere.com/newsroom/9rx-kabina",
          source: "press.deere.com",
          kind: "media",
        },
      ],
    });

    // 1. --target cover: znika źródło okładki, zostaje źródło inline + redakcyjne
    const updCover = vi.fn(
      async (_db: unknown, _input: UpdateArticleMediaContentInput) => makeUpdatedContentRow(baseArticle)
    );
    const outCover: string[] = [];
    expect(
      await runCli(["regenerate-ai-media", "--article", "#14", "--target", "cover", "--json"], {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
        stdout: (line) => outCover.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: baseArticle })),
        generateAiCoverOnly: vi.fn(async () => ({
          key: "articles/john-deere-9rx-11112222.webp",
          url: "https://media.kombain.pl/articles/john-deere-9rx-11112222.webp",
          contentHash8: "11112222",
          bytes: 70_000,
          provider: "gemini" as const,
        })),
        updateArticleMediaContent: updCover,
      })
    ).toBe(0);
    expect(updCover.mock.calls[0]![1].externalRefs).toEqual([
      EDITORIAL_VERIFIED,
      MANUAL_REF,
      {
        title: "Materiały prasowe: John Deere",
        url: "https://press.deere.com/newsroom/9rx-kabina",
        source: "press.deere.com",
        kind: "media",
      },
    ]);
    expect(JSON.parse(outCover.join("\n")).mediaExternalRefs).toEqual({ count: 1, added: 0, removed: 1 });

    // 2. --target inline:2: znika źródło slotu 2, zostaje źródło okładki + redakcyjne
    const updInline = vi.fn(
      async (_db: unknown, _input: UpdateArticleMediaContentInput) => makeUpdatedContentRow(baseArticle)
    );
    const outInline: string[] = [];
    expect(
      await runCli(["regenerate-ai-media", "--article", "#14", "--target", "inline:2", "--json"], {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
        stdout: (line) => outInline.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: baseArticle })),
        generateSingleInlineAiImage: vi.fn(async () => ({
          key: "articles/john-deere-9rx-inline-2-33334444.webp",
          url: "https://media.kombain.pl/articles/john-deere-9rx-inline-2-33334444.webp",
          bytes: 68_000,
          width: 1200,
          height: 675,
          contentHash8: "33334444",
          alt: "Kabina",
          provider: "gemini" as const,
        })),
        updateArticleMediaContent: updInline,
      })
    ).toBe(0);
    expect(updInline.mock.calls[0]![1].externalRefs).toEqual([
      EDITORIAL_VERIFIED,
      MANUAL_REF,
      {
        title: "Materiały prasowe: Claas",
        url: "https://press.claas.com/cover-only",
        source: "press.claas.com",
        kind: "media",
      },
    ]);
    expect(JSON.parse(outInline.join("\n")).mediaExternalRefs).toEqual({ count: 1, added: 0, removed: 1 });

    // 3. --target all: znikają oba źródła prasowe, zostają wyłącznie wpisy redakcyjne i ręczne
    const updAll = vi.fn(
      async (_db: unknown, _input: UpdateArticleMediaContentInput) => makeUpdatedContentRow(baseArticle)
    );
    const outAll: string[] = [];
    expect(
      await runCli(["regenerate-ai-media", "--article", "#14", "--target", "all", "--json"], {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
        stdout: (line) => outAll.push(line),
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: baseArticle })),
        regenerateAllArticleAiMedia: vi.fn(async () => ({
          cover: {
            key: "articles/john-deere-9rx-55556666.webp",
            url: "https://media.kombain.pl/articles/john-deere-9rx-55556666.webp",
            contentHash8: "55556666",
            bytes: 71_000,
            provider: "gemini" as const,
          },
          textContent: "<h2>Konstrukcja</h2><p>Tekst</p>",
          inline: [],
          provider: "gemini" as const,
        })),
        updateArticleMediaContent: updAll,
      })
    ).toBe(0);
    expect(updAll.mock.calls[0]![1].externalRefs).toEqual([EDITORIAL_VERIFIED, MANUAL_REF]);
    expect(JSON.parse(outAll.join("\n")).mediaExternalRefs).toEqual({ count: 0, added: 0, removed: 2 });
  });
});

describe("SCHED-2: komendy CLI schedule-article, unschedule-article, list-scheduled, publish-scheduled oraz scheduled w media CLI", () => {
  const FIXED_NOW = new Date("2026-12-29T18:00:00.000Z");

  function makePool() {
    return { end: vi.fn(async () => {}) };
  }

  it("parseArgs obsługuje nowe komendy, --status scheduled oraz odrzuca błędne daty ISO-8601", () => {
    expect(parseArgs(["list-articles", "--status", "scheduled"])).toEqual({
      command: "list-articles",
      status: "scheduled",
      limit: 20,
      json: false,
    });

    const withZ = parseArgs(["schedule-article", "--article", "#14", "--at", "2026-12-30T10:00:00Z", "--json"]);
    expect(withZ).toEqual({
      command: "schedule-article",
      articleRef: "#14",
      atRaw: "2026-12-30T10:00:00Z",
      at: new Date("2026-12-30T10:00:00.000Z"),
      json: true,
    });

    const withOffset = parseArgs(["schedule-article", "--article", "moj-slug", "--at", "2026-12-30T11:00:00+01:00"]);
    expect(withOffset).toEqual({
      command: "schedule-article",
      articleRef: "moj-slug",
      atRaw: "2026-12-30T11:00:00+01:00",
      at: new Date("2026-12-30T10:00:00.000Z"),
      json: false,
    });

    expect(() =>
      parseArgs(["schedule-article", "--article", "#14", "--at", "2026-12-30T10:00:00"])
    ).toThrow(CliUsageError);
    expect(() =>
      parseArgs(["schedule-article", "--article", "#14", "--at", "2026-12-30T10:00:00+0100"])
    ).toThrow(CliUsageError);
    expect(() =>
      parseArgs(["schedule-article", "--article", "#14", "--at", "2026-02-30T10:00:00Z"])
    ).toThrow(CliUsageError);
    expect(() =>
      parseArgs(["schedule-article", "--article", "#14", "--at", "nie-data"])
    ).toThrow(CliUsageError);

    expect(parseArgs(["unschedule-article", "--article", "#14", "--json"])).toEqual({
      command: "unschedule-article",
      articleRef: "#14",
      json: true,
    });

    expect(parseArgs(["list-scheduled", "--limit", "10", "--json"])).toEqual({
      command: "list-scheduled",
      limit: 10,
      json: true,
    });
    expect(() => parseArgs(["list-scheduled", "--limit", "0"])).toThrow(CliUsageError);
    expect(() => parseArgs(["list-scheduled", "--limit", "101"])).toThrow(CliUsageError);

    expect(parseArgs(["publish-scheduled", "--dry-run", "--json"])).toEqual({
      command: "publish-scheduled",
      dryRun: true,
      json: true,
    });
  });

  it("schedule-article: sukces (UTC + Europe/Warsaw), odrzucenie przeszłości i odmowa dla niekompletnego artykułu", async () => {
    const draftArticle = makeFullMediaArticle({ status: "draft", media_status: "ready", needs_human_check: false });
    const outPast: string[] = [];
    const pastCode = await runCli(
      ["schedule-article", "--article", "#14", "--at", "2026-12-29T17:59:59Z", "--json"],
      {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
        stdout: (line) => outPast.push(line),
        now: () => FIXED_NOW,
        createPool: makePool as unknown as typeof createPool,
      }
    );
    expect(pastCode).toBe(2);
    expect(JSON.parse(outPast.join("\n"))).toMatchObject({ ok: false, code: 2 });

    const outNoTz: string[] = [];
    const noTzCode = await runCli(
      ["schedule-article", "--article", "#14", "--at", "2026-12-30T10:00:00", "--json"],
      {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
        stdout: (line) => outNoTz.push(line),
        now: () => FIXED_NOW,
      }
    );
    expect(noTzCode).toBe(2);
    expect(JSON.parse(outNoTz.join("\n"))).toMatchObject({ ok: false, code: 2 });

    const outOk: string[] = [];
    const scheduleMock = vi.fn(async () => ({
      id: draftArticle.id,
      article_no: draftArticle.article_no,
      slug: draftArticle.slug,
      title: draftArticle.title,
      status: "scheduled" as const,
      category_slug: "inteligentne-maszyny-i-drony",
      media_status: "ready" as const,
      needs_human_check: false,
      published_at: new Date("2026-12-30T09:00:00.000Z"),
    }));
    const okCode = await runCli(
      ["schedule-article", "--article", "#14", "--at", "2026-12-30T10:00:00+01:00", "--json"],
      {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
        stdout: (line) => outOk.push(line),
        now: () => FIXED_NOW,
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: draftArticle })),
        scheduleArticle: scheduleMock,
      }
    );
    expect(okCode).toBe(0);
    expect(scheduleMock).toHaveBeenCalledTimes(1);
    const okPayload = JSON.parse(outOk.join("\n"));
    expect(okPayload.article.published_at_utc).toBe("2026-12-30T09:00:00.000Z");
    expect(okPayload.article.published_at_warsaw).toContain("2026-12-30 10:00:00");
    expect(okPayload.article.published_at_warsaw).toContain("GMT+1");

    const incomplete = makeFullMediaArticle({
      status: "draft",
      slug: null,
      media_status: "pending_media",
      needs_human_check: true,
    });
    const outRefuse: string[] = [];
    const refuseCode = await runCli(
      ["schedule-article", "--article", "#14", "--at", "2026-12-30T10:00:00Z", "--json"],
      {
        env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
        stdout: (line) => outRefuse.push(line),
        now: () => FIXED_NOW,
        createPool: makePool as unknown as typeof createPool,
        resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: incomplete })),
        scheduleArticle: vi.fn(async () => null),
      }
    );
    expect(refuseCode).toBe(2);
    const refusePayload = JSON.parse(outRefuse.join("\n"));
    expect(refusePayload.error).toContain("brak slug");
    expect(refusePayload.error).toContain("pending_media");
    expect(refusePayload.error).toContain("needs_human_check=true");
  });

  it("unschedule-article: sukces i odmowa dla statusu innego niż scheduled", async () => {
    const scheduled = makeFullMediaArticle({ status: "scheduled", media_status: "ready" });
    const outOk: string[] = [];
    const okCode = await runCli(["unschedule-article", "--article", "#14", "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: (line) => outOk.push(line),
      createPool: makePool as unknown as typeof createPool,
      resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: scheduled })),
      unscheduleArticle: vi.fn(async () => ({
        id: scheduled.id,
        article_no: scheduled.article_no,
        slug: scheduled.slug,
        title: scheduled.title,
        status: "draft" as const,
        category_slug: "inteligentne-maszyny-i-drony",
        media_status: "ready" as const,
        needs_human_check: false,
        published_at: null,
      })),
    });
    expect(okCode).toBe(0);
    expect(JSON.parse(outOk.join("\n")).article).toMatchObject({ status: "draft", published_at: null });

    const draft = makeFullMediaArticle({ status: "draft" });
    const outRefuse: string[] = [];
    const refuseCode = await runCli(["unschedule-article", "--article", "#14", "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: (line) => outRefuse.push(line),
      createPool: makePool as unknown as typeof createPool,
      resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: draft })),
      unscheduleArticle: vi.fn(async () => null),
    });
    expect(refuseCode).toBe(2);
    expect(JSON.parse(outRefuse.join("\n")).error).toContain("status=draft");
  });

  it("list-scheduled zwraca listę z limitem oraz czasem UTC i Europe/Warsaw", async () => {
    const listMock = vi.fn(async () => [
      {
        id: SAMPLE_UUID,
        article_no: 14,
        slug: "john-deere-9rx",
        title: "John Deere 9RX",
        category_slug: "inteligentne-maszyny-i-drony",
        media_status: "ready" as const,
        needs_human_check: false,
        published_at: new Date("2026-07-01T09:00:00.000Z"),
      },
    ]);
    const out: string[] = [];
    const code = await runCli(["list-scheduled", "--limit", "5", "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: (line) => out.push(line),
      createPool: makePool as unknown as typeof createPool,
      listScheduledArticles: listMock,
    });
    expect(code).toBe(0);
    expect(listMock).toHaveBeenCalledWith(expect.anything(), 5);
    const parsed = JSON.parse(out.join("\n"));
    expect(parsed.count).toBe(1);
    expect(parsed.items[0].published_at_utc).toBe("2026-07-01T09:00:00.000Z");
    expect(parsed.items[0].published_at_warsaw).toContain("2026-07-01 11:00:00");
    expect(parsed.items[0].published_at_warsaw).toContain("GMT+2");
  });

  it("publish-scheduled: --dry-run bez mutacji/purge/Telegram; normalny 0/0 cicho; promoted+blocked z purge /sitemap.xml i Telegramem", async () => {
    const promoteMock = vi.fn();
    const purgeMock = vi.fn(async (urls: string[]) => ({ attempted: true, purged: true, urls }));
    const tgMock = vi.fn(async (_text: string) => true);

    // 1. --dry-run
    const outDry: string[] = [];
    const dryCode = await runCli(["publish-scheduled", "--dry-run", "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain", CF_ZONE_ID: "z", CF_CACHE_PURGE_TOKEN: "t" },
      stdout: (line) => outDry.push(line),
      now: () => FIXED_NOW,
      createPool: makePool as unknown as typeof createPool,
      listScheduledArticles: vi.fn(async () => [
        {
          id: "due-ok",
          article_no: 10,
          slug: "due-ok",
          title: "Gotowy",
          category_slug: "agroenergetyka",
          media_status: "ready" as const,
          needs_human_check: false,
          published_at: new Date("2026-12-29T17:55:00.000Z"),
        },
        {
          id: "future-ok",
          article_no: 11,
          slug: "future-ok",
          title: "Przyszły",
          category_slug: "agroenergetyka",
          media_status: "ready" as const,
          needs_human_check: false,
          published_at: new Date("2026-12-30T10:00:00.000Z"),
        },
      ]),
      fetchBlockedDueScheduledArticles: vi.fn(async () => [
        {
          id: "due-blocked",
          article_no: 12,
          slug: null,
          title: "Zablokowany",
          category_id: "cat-1",
          category_slug: "agroenergetyka",
          media_status: "pending_media" as const,
          needs_human_check: true,
          published_at: new Date("2026-12-29T17:50:00.000Z"),
          missing_reasons: ["slug", "pending_media", "needs_human_check"],
        },
      ]),
      promoteDueScheduledArticles: promoteMock,
      purgeCache: purgeMock,
      sendTelegramMessage: tgMock,
    });
    expect(dryCode).toBe(0);
    expect(promoteMock).not.toHaveBeenCalled();
    expect(purgeMock).not.toHaveBeenCalled();
    expect(tgMock).not.toHaveBeenCalled();
    const dryPayload = JSON.parse(outDry.join("\n"));
    expect(dryPayload.dryRun).toBe(true);
    expect(dryPayload.wouldPromote.map((x: { id: string }) => x.id)).toEqual(["due-ok"]);
    expect(dryPayload.blocked.map((x: { id: string }) => x.id)).toEqual(["due-blocked"]);

    // 2. Normalny 0/0 — całkowicie cicho
    const outEmpty: string[] = [];
    const emptyCode = await runCli(["publish-scheduled", "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: (line) => outEmpty.push(line),
      createPool: makePool as unknown as typeof createPool,
      promoteDueScheduledArticles: vi.fn(async () => []),
      fetchBlockedDueScheduledArticles: vi.fn(async () => []),
      purgeCache: purgeMock,
      sendTelegramMessage: tgMock,
    });
    expect(emptyCode).toBe(0);
    expect(purgeMock).not.toHaveBeenCalled();
    expect(tgMock).not.toHaveBeenCalled();
    expect(JSON.parse(outEmpty.join("\n")).telegramNotified).toBe(false);

    // 3. Promoted > 0 — purge (w tym /sitemap.xml) + Telegram
    const tgFailMock = vi.fn(async () => {
      throw new Error("telegram down");
    });
    const outPromoted: string[] = [];
    const promotedCode = await runCli(["publish-scheduled", "--json"], {
      env: {
        DIRECT_DATABASE_URL: "postgres://db/kombain",
        CF_ZONE_ID: "zone-1",
        CF_CACHE_PURGE_TOKEN: "tok-1",
        TELEGRAM_BOT_TOKEN: "bot",
        TELEGRAM_CHAT_ID: "chat",
      },
      stdout: (line) => outPromoted.push(line),
      createPool: makePool as unknown as typeof createPool,
      promoteDueScheduledArticles: vi.fn(async () => [
        {
          id: "p1",
          article_no: 21,
          slug: "nowy-robot",
          title: "Nowy robot",
          category_slug: "ai-i-automatyzacja",
          published_at: new Date("2026-12-29T17:55:00.000Z"),
        },
      ]),
      fetchBlockedDueScheduledArticles: vi.fn(async () => []),
      purgeCache: purgeMock,
      sendTelegramMessage: tgFailMock,
    });
    expect(promotedCode).toBe(0);
    expect(purgeMock).toHaveBeenCalledWith(
      [
        "https://kombain.pl/artykul/nowy-robot",
        "https://kombain.pl/",
        "https://kombain.pl/kategoria/ai-i-automatyzacja",
        "https://kombain.pl/sitemap.xml",
      ],
      { zoneId: "zone-1", apiToken: "tok-1" }
    );
    expect(tgFailMock).toHaveBeenCalledTimes(1);
    const promotedPayload = JSON.parse(outPromoted.join("\n"));
    expect(promotedPayload.promoted).toHaveLength(1);
    expect(promotedPayload.telegramNotified).toBe(true);
    expect(promotedPayload.telegramSent).toBe(false);

    // 4. Tylko blocked > 0 — wysyła Telegram bez purge
    purgeMock.mockClear();
    const outBlocked: string[] = [];
    const blockedCode = await runCli(["publish-scheduled", "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: (line) => outBlocked.push(line),
      createPool: makePool as unknown as typeof createPool,
      promoteDueScheduledArticles: vi.fn(async () => []),
      fetchBlockedDueScheduledArticles: vi.fn(async () => [
        {
          id: "b1",
          article_no: 22,
          slug: "zablokowany",
          title: "Zablokowany",
          category_id: "cat-1",
          category_slug: "agroenergetyka",
          media_status: "pending_media" as const,
          needs_human_check: false,
          published_at: new Date("2026-12-29T17:50:00.000Z"),
          missing_reasons: ["pending_media"],
        },
      ]),
      purgeCache: purgeMock,
      sendTelegramMessage: tgMock,
    });
    expect(blockedCode).toBe(0);
    expect(purgeMock).not.toHaveBeenCalled();
    expect(tgMock).toHaveBeenCalledTimes(1);
    expect(tgMock.mock.calls[0]![0]).toContain("pending_media");
  });

  it("list-articles --status scheduled przekazuje filtr status=scheduled", async () => {
    const listMock = vi.fn(async () => []);
    const out: string[] = [];
    const code = await runCli(["list-articles", "--status", "scheduled", "--json"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: (line) => out.push(line),
      createPool: makePool as unknown as typeof createPool,
      listArticlesForMedia: listMock,
    });
    expect(code).toBe(0);
    expect(listMock).toHaveBeenCalledWith(expect.anything(), {
      status: "scheduled",
      limit: 20,
      search: undefined,
    });
  });

  it("mutacja mediów na artykule status=scheduled wymaga --force, blokuje --publish, zachowuje status/published_at i NIE wyzwala purge", async () => {
    const scheduledAt = new Date("2026-12-30T10:00:00.000Z");
    const scheduledArticle = makeFullMediaArticle({
      status: "scheduled",
      published_at: scheduledAt,
      media_status: "ready",
    });
    const fetchMock = vi.fn(async () => Buffer.from("img"));
    const optimizeMock = vi.fn(async () => ({
      buffer: Buffer.from("webp"),
      width: 1200,
      height: 675,
      bytes: 70_000,
      quality: 80,
      contentHash8: "deadbeef",
    }));
    const uploadMock = vi.fn(async () => ({
      key: "articles/john-deere-9rx-deadbeef.webp",
      url: "https://media.kombain.pl/articles/john-deere-9rx-deadbeef.webp",
      contentHash8: "deadbeef",
    }));
    const purgeMock = vi.fn(async (urls: string[]) => ({ attempted: true, purged: true, urls }));

    const baseArgs = [
      "attach-media",
      "--article",
      "#14",
      "--image-url",
      "https://press.deere.com/photo.jpg",
      "--attribution",
      "Fot. John Deere",
      "--source-page-url",
      "https://press.deere.com/news",
      "--json",
    ];

    // Bez --force → exit 2, zero sieci
    const outNoForce: string[] = [];
    const noForceCode = await runCli(baseArgs, {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: (line) => outNoForce.push(line),
      createPool: makePool as unknown as typeof createPool,
      resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: scheduledArticle })),
      fetchExternalImageBuffer: fetchMock,
      purgeCache: purgeMock,
    });
    expect(noForceCode).toBe(2);
    expect(JSON.parse(outNoForce.join("\n")).error).toContain("status=scheduled");
    expect(fetchMock).not.toHaveBeenCalled();

    // Z --publish → exit 2 (nie można przedwcześnie publikować)
    const outPublish: string[] = [];
    const publishCode = await runCli([...baseArgs, "--force", "--publish"], {
      env: { DIRECT_DATABASE_URL: "postgres://db/kombain" },
      stdout: (line) => outPublish.push(line),
      createPool: makePool as unknown as typeof createPool,
      resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: scheduledArticle })),
      fetchExternalImageBuffer: fetchMock,
      purgeCache: purgeMock,
    });
    expect(publishCode).toBe(2);
    expect(JSON.parse(outPublish.join("\n")).error).toContain("--publish");
    expect(fetchMock).not.toHaveBeenCalled();

    // Z --force (bez --publish) → sukces, zachowuje status=scheduled i published_at, bez Cloudflare purge
    const updMock = vi.fn(async (_db: unknown, _input: UpdateArticleMediaContentInput) =>
      makeUpdatedContentRow(scheduledArticle, {
        status: "scheduled",
        published_at: scheduledAt,
      })
    );
    const outForced: string[] = [];
    const forcedCode = await runCli([...baseArgs, "--force"], {
      env: {
        DIRECT_DATABASE_URL: "postgres://db/kombain",
        CF_ZONE_ID: "zone-1",
        CF_CACHE_PURGE_TOKEN: "tok-1",
      },
      stdout: (line) => outForced.push(line),
      createPool: makePool as unknown as typeof createPool,
      resolveArticleForMedia: vi.fn(async () => ({ ok: true as const, article: scheduledArticle })),
      fetchExternalImageBuffer: fetchMock,
      optimizePressImageWebp: optimizeMock,
      uploadOptimizedCoverToR2: uploadMock,
      updateArticleMediaContent: updMock,
      purgeCache: purgeMock,
    });
    expect(forcedCode).toBe(0);
    expect(updMock.mock.calls[0]![1].publish).toBe(false);
    expect(purgeMock).not.toHaveBeenCalled();
    const forcedPayload = JSON.parse(outForced.join("\n"));
    expect(forcedPayload.article.status).toBe("scheduled");
    expect(forcedPayload.article.published_at).toBe(scheduledAt.toISOString());
    expect(forcedPayload.cachePurge).toEqual({
      attempted: false,
      purged: false,
      reason: "not_published",
    });
  });
});

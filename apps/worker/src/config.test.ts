import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const BASE = { DIRECT_DATABASE_URL: "postgres://u:p@localhost/db", GEMINI_API_KEY: "key" };

describe("loadConfig", () => {
  it("ustawia domyślne limity i modele", () => {
    const config = loadConfig(BASE as NodeJS.ProcessEnv);

    expect(config.MAX_PUBLISHED_PER_RUN).toBe(2);
    expect(config.MAX_LINKS_PER_SOURCE).toBe(15);
    expect(config.MAX_PROCESSED_PER_RUN).toBe(10);
    expect(config.RUN_TIMEOUT_MS).toBe(1_500_000);
    expect(config.FETCH_CONCURRENCY).toBe(5);
    expect(config.GEMINI_LITE_MODEL).toBe("gemini-3.1-flash-lite");
    expect(config.GEMINI_PRO_MODEL).toBe("gemini-4-hydrogen");
    expect(config.DECISION_PROVIDER).toBe("deepseek");
    expect(config.DECISION_MODEL).toBe("deepseek-flash");
    expect(config.LLM_TIMEOUT_MS).toBe(90_000);
    expect(config.MAX_INPUT_CHARS).toBe(20_000);
    expect(config.HISTORY_30D_LIMIT).toBe(100);
    expect(config.R2_BUCKET).toBe("articles");
    expect(config.REPAIR_MAX_ATTEMPTS).toBe(1);
  });

  it("koercuje repair attempts i dopuszcza 0", () => {
    expect(loadConfig({ ...BASE, REPAIR_MAX_ATTEMPTS: "0" } as NodeJS.ProcessEnv).REPAIR_MAX_ATTEMPTS).toBe(0);
    expect(loadConfig({ ...BASE, REPAIR_MAX_ATTEMPTS: "2" } as NodeJS.ProcessEnv).REPAIR_MAX_ATTEMPTS).toBe(2);
    expect(loadConfig({ ...BASE, REPAIR_MAX_ATTEMPTS: "" } as NodeJS.ProcessEnv).REPAIR_MAX_ATTEMPTS).toBe(1);
    expect(() => loadConfig({ ...BASE, REPAIR_MAX_ATTEMPTS: "3" } as NodeJS.ProcessEnv)).toThrow();
  });

  it("koercuje liczby z env", () => {
    const config = loadConfig({ ...BASE, MAX_PUBLISHED_PER_RUN: "1", FETCH_CONCURRENCY: "2" } as NodeJS.ProcessEnv);
    expect(config.MAX_PUBLISHED_PER_RUN).toBe(1);
    expect(config.FETCH_CONCURRENCY).toBe(2);
  });

  it("brak wymaganego klucza = błąd", () => {
    expect(() => loadConfig({ GEMINI_API_KEY: "key" } as NodeJS.ProcessEnv)).toThrow();
    expect(() => loadConfig({ DIRECT_DATABASE_URL: "postgres://x" } as NodeJS.ProcessEnv)).toThrow();
  });

  it("odrzuca limit publikacji > 10", () => {
    expect(() => loadConfig({ ...BASE, MAX_PUBLISHED_PER_RUN: "11" } as NodeJS.ProcessEnv)).toThrow();
  });

  it("puste stringi nowych zmiennych wracają do domyślnych", () => {
    const config = loadConfig({
      ...BASE,
      LLM_TIMEOUT_MS: "",
      MAX_INPUT_CHARS: "",
      HISTORY_30D_LIMIT: "",
    } as NodeJS.ProcessEnv);

    expect(config.LLM_TIMEOUT_MS).toBe(90_000);
    expect(config.MAX_INPUT_CHARS).toBe(20_000);
    expect(config.HISTORY_30D_LIMIT).toBe(100);
  });

  it("puste lub whitespace DECISION_MODEL wraca do domyślnego, wartość trimowana zostaje", () => {
    expect(loadConfig({ ...BASE, DECISION_MODEL: "" } as NodeJS.ProcessEnv).DECISION_MODEL).toBe("deepseek-flash");
    expect(loadConfig({ ...BASE, DECISION_MODEL: "   " } as NodeJS.ProcessEnv).DECISION_MODEL).toBe("deepseek-flash");
    expect(
      loadConfig({ ...BASE, DECISION_MODEL: "  deepseek-v4-pro  " } as NodeJS.ProcessEnv).DECISION_MODEL
    ).toBe("deepseek-v4-pro");
  });

  it("waliduje granice nowych zmiennych", () => {
    const config = loadConfig({
      ...BASE,
      LLM_TIMEOUT_MS: "300000",
      MAX_INPUT_CHARS: "100000",
      HISTORY_30D_LIMIT: "500",
    } as NodeJS.ProcessEnv);
    expect(config.LLM_TIMEOUT_MS).toBe(300_000);
    expect(config.MAX_INPUT_CHARS).toBe(100_000);
    expect(config.HISTORY_30D_LIMIT).toBe(500);

    expect(() => loadConfig({ ...BASE, LLM_TIMEOUT_MS: "5000" } as NodeJS.ProcessEnv)).toThrow();
    expect(() => loadConfig({ ...BASE, LLM_TIMEOUT_MS: "300001" } as NodeJS.ProcessEnv)).toThrow();
    expect(() => loadConfig({ ...BASE, MAX_INPUT_CHARS: "1999" } as NodeJS.ProcessEnv)).toThrow();
    expect(() => loadConfig({ ...BASE, MAX_INPUT_CHARS: "100001" } as NodeJS.ProcessEnv)).toThrow();
    expect(() => loadConfig({ ...BASE, HISTORY_30D_LIMIT: "0" } as NodeJS.ProcessEnv)).toThrow();
    expect(() => loadConfig({ ...BASE, HISTORY_30D_LIMIT: "501" } as NodeJS.ProcessEnv)).toThrow();
  });

  it("DECISION_PROVIDER przyjmuje tylko deepseek albo gemini", () => {
    expect(loadConfig({ ...BASE, DECISION_PROVIDER: "gemini" } as NodeJS.ProcessEnv).DECISION_PROVIDER).toBe("gemini");
    expect(loadConfig({ ...BASE, DECISION_MODEL: "inny-model" } as NodeJS.ProcessEnv).DECISION_MODEL).toBe("inny-model");
    expect(() => loadConfig({ ...BASE, DECISION_PROVIDER: "openai" } as NodeJS.ProcessEnv)).toThrow();
  });

  it("ustawia domyślne parametry etapu 1 (F4)", () => {
    const config = loadConfig(BASE as NodeJS.ProcessEnv);

    expect(config.MAX_PUBLISHED_PER_DAY).toBe(3);
    expect(config.SOURCE_AUTO_PAUSE_AFTER).toBe(5);
    expect(config.SCRAPINGANT_CONCURRENCY).toBe(1);
    expect(config.TRIAGE_BATCH_SIZE).toBe(25);
    expect(config.TRIAGE_MAX_PER_RUN).toBe(150);
    expect(config.TRIAGE_MIN_SCORE).toBe(4);
  });

  it("puste stringi nowych zmiennych etapu 1 wracają do domyślnych (nie 0!)", () => {
    const config = loadConfig({
      ...BASE,
      MAX_PUBLISHED_PER_DAY: "",
      SOURCE_AUTO_PAUSE_AFTER: "",
      SCRAPINGANT_CONCURRENCY: "",
      TRIAGE_BATCH_SIZE: "",
      TRIAGE_MAX_PER_RUN: "",
      TRIAGE_MIN_SCORE: "",
    } as NodeJS.ProcessEnv);

    expect(config.MAX_PUBLISHED_PER_DAY).toBe(3);
    expect(config.SOURCE_AUTO_PAUSE_AFTER).toBe(5);
    expect(config.SCRAPINGANT_CONCURRENCY).toBe(1);
    expect(config.TRIAGE_BATCH_SIZE).toBe(25);
    expect(config.TRIAGE_MAX_PER_RUN).toBe(150);
    expect(config.TRIAGE_MIN_SCORE).toBe(4);
  });

  it("SOURCE_AUTO_PAUSE_AFTER=0 wyłącza auto-pauzę (dozwolone)", () => {
    expect(loadConfig({ ...BASE, SOURCE_AUTO_PAUSE_AFTER: "0" } as NodeJS.ProcessEnv).SOURCE_AUTO_PAUSE_AFTER).toBe(0);
    expect(loadConfig({ ...BASE, SOURCE_AUTO_PAUSE_AFTER: "50" } as NodeJS.ProcessEnv).SOURCE_AUTO_PAUSE_AFTER).toBe(50);
    expect(() => loadConfig({ ...BASE, SOURCE_AUTO_PAUSE_AFTER: "51" } as NodeJS.ProcessEnv)).toThrow();
    expect(() => loadConfig({ ...BASE, SOURCE_AUTO_PAUSE_AFTER: "-1" } as NodeJS.ProcessEnv)).toThrow();
  });

  it("waliduje granice nowych zmiennych etapu 1", () => {
    expect(loadConfig({ ...BASE, MAX_PUBLISHED_PER_DAY: "10" } as NodeJS.ProcessEnv).MAX_PUBLISHED_PER_DAY).toBe(10);
    expect(() => loadConfig({ ...BASE, MAX_PUBLISHED_PER_DAY: "11" } as NodeJS.ProcessEnv)).toThrow();
    expect(() => loadConfig({ ...BASE, MAX_PUBLISHED_PER_DAY: "0" } as NodeJS.ProcessEnv)).toThrow();
    expect(loadConfig({ ...BASE, SCRAPINGANT_CONCURRENCY: "2" } as NodeJS.ProcessEnv).SCRAPINGANT_CONCURRENCY).toBe(2);
    expect(() => loadConfig({ ...BASE, SCRAPINGANT_CONCURRENCY: "3" } as NodeJS.ProcessEnv)).toThrow();
    expect(loadConfig({ ...BASE, TRIAGE_BATCH_SIZE: "50" } as NodeJS.ProcessEnv).TRIAGE_BATCH_SIZE).toBe(50);
    expect(() => loadConfig({ ...BASE, TRIAGE_BATCH_SIZE: "4" } as NodeJS.ProcessEnv)).toThrow();
    expect(() => loadConfig({ ...BASE, TRIAGE_MAX_PER_RUN: "9" } as NodeJS.ProcessEnv)).toThrow();
    expect(loadConfig({ ...BASE, TRIAGE_MAX_PER_RUN: "500" } as NodeJS.ProcessEnv).TRIAGE_MAX_PER_RUN).toBe(500);
    expect(() => loadConfig({ ...BASE, TRIAGE_MIN_SCORE: "0" } as NodeJS.ProcessEnv)).toThrow();
    expect(() => loadConfig({ ...BASE, TRIAGE_MIN_SCORE: "11" } as NodeJS.ProcessEnv)).toThrow();
  });

  it("DEEPSEEK_API_KEY jest opcjonalny (błąd dopiero przy wywołaniu API)", () => {
    expect(loadConfig(BASE as NodeJS.ProcessEnv).DEEPSEEK_API_KEY).toBeUndefined();
  });

  it("ustawia domyślne parametry generowania okładek (Etap B)", () => {
    const config = loadConfig(BASE as NodeJS.ProcessEnv);

    expect(config.IMAGE_PROVIDER).toBe("gemini");
    expect(config.IMAGE_MODEL).toBe("gemini-3.1-flash-lite-image");
    expect(config.FAL_IMAGE_MODEL).toBe("fal-ai/flux/schnell");
    expect(config.IMAGE_TIMEOUT_MS).toBe(45_000);
    expect(config.FAL_API_KEY).toBeUndefined();
  });

  it("puste lub whitespace wartości obrazów wracają do domyślnych", () => {
    const config = loadConfig({
      ...BASE,
      IMAGE_PROVIDER: "",
      IMAGE_MODEL: "   ",
      FAL_IMAGE_MODEL: "  ",
      IMAGE_TIMEOUT_MS: "",
    } as NodeJS.ProcessEnv);

    expect(config.IMAGE_PROVIDER).toBe("gemini");
    expect(config.IMAGE_MODEL).toBe("gemini-3.1-flash-lite-image");
    expect(config.FAL_IMAGE_MODEL).toBe("fal-ai/flux/schnell");
    expect(config.IMAGE_TIMEOUT_MS).toBe(45_000);
  });

  it("IMAGE_PROVIDER przyjmuje tylko gemini, fal albo off", () => {
    for (const provider of ["gemini", "fal", "off"] as const) {
      expect(loadConfig({ ...BASE, IMAGE_PROVIDER: provider } as NodeJS.ProcessEnv).IMAGE_PROVIDER).toBe(provider);
    }
    expect(() => loadConfig({ ...BASE, IMAGE_PROVIDER: "openai" } as NodeJS.ProcessEnv)).toThrow();
  });

  it("IMAGE_MODEL i FAL_IMAGE_MODEL są trimowane, IMAGE_TIMEOUT_MS waliduje granice", () => {
    expect(
      loadConfig({ ...BASE, IMAGE_MODEL: "  gemini-custom-image  " } as NodeJS.ProcessEnv).IMAGE_MODEL
    ).toBe("gemini-custom-image");
    expect(
      loadConfig({ ...BASE, FAL_IMAGE_MODEL: " fal-ai/flux/dev " } as NodeJS.ProcessEnv).FAL_IMAGE_MODEL
    ).toBe("fal-ai/flux/dev");

    expect(loadConfig({ ...BASE, IMAGE_TIMEOUT_MS: "10000" } as NodeJS.ProcessEnv).IMAGE_TIMEOUT_MS).toBe(10_000);
    expect(loadConfig({ ...BASE, IMAGE_TIMEOUT_MS: "120000" } as NodeJS.ProcessEnv).IMAGE_TIMEOUT_MS).toBe(120_000);
    expect(() => loadConfig({ ...BASE, IMAGE_TIMEOUT_MS: "9999" } as NodeJS.ProcessEnv)).toThrow();
    expect(() => loadConfig({ ...BASE, IMAGE_TIMEOUT_MS: "120001" } as NodeJS.ProcessEnv)).toThrow();
  });

  it("ustawia domyślne ARTICLE_IMAGES_MIN=2 i ARTICLE_IMAGES_MAX=3, puste stringi wracają do domyślnych", () => {
    const config = loadConfig(BASE as NodeJS.ProcessEnv);
    expect(config.ARTICLE_IMAGES_MIN).toBe(2);
    expect(config.ARTICLE_IMAGES_MAX).toBe(3);

    const empty = loadConfig({
      ...BASE,
      ARTICLE_IMAGES_MIN: "",
      ARTICLE_IMAGES_MAX: "   ",
    } as NodeJS.ProcessEnv);
    expect(empty.ARTICLE_IMAGES_MIN).toBe(2);
    expect(empty.ARTICLE_IMAGES_MAX).toBe(3);
  });

  it("waliduje zakres 1..3 oraz regułę ARTICLE_IMAGES_MIN <= ARTICLE_IMAGES_MAX", () => {
    expect(
      loadConfig({ ...BASE, ARTICLE_IMAGES_MIN: "1", ARTICLE_IMAGES_MAX: "1" } as NodeJS.ProcessEnv)
    ).toMatchObject({ ARTICLE_IMAGES_MIN: 1, ARTICLE_IMAGES_MAX: 1 });
    expect(
      loadConfig({ ...BASE, ARTICLE_IMAGES_MIN: "3", ARTICLE_IMAGES_MAX: "3" } as NodeJS.ProcessEnv)
    ).toMatchObject({ ARTICLE_IMAGES_MIN: 3, ARTICLE_IMAGES_MAX: 3 });

    expect(() => loadConfig({ ...BASE, ARTICLE_IMAGES_MIN: "0" } as NodeJS.ProcessEnv)).toThrow();
    expect(() => loadConfig({ ...BASE, ARTICLE_IMAGES_MAX: "4" } as NodeJS.ProcessEnv)).toThrow();
    expect(() =>
      loadConfig({ ...BASE, ARTICLE_IMAGES_MIN: "3", ARTICLE_IMAGES_MAX: "2" } as NodeJS.ProcessEnv)
    ).toThrow(/ARTICLE_IMAGES_MIN nie może przekraczać ARTICLE_IMAGES_MAX/);
  });

  it("COMPLETION_WEBHOOK_*: puste stringi i brak dają undefined", () => {
    const emptyDefaults = loadConfig(BASE as NodeJS.ProcessEnv);
    expect(emptyDefaults.COMPLETION_WEBHOOK_URL).toBeUndefined();
    expect(emptyDefaults.COMPLETION_WEBHOOK_SECRET).toBeUndefined();
    expect(emptyDefaults.COMPLETION_WEBHOOK_BEARER_TOKEN).toBeUndefined();

    const blanks = loadConfig({
      ...BASE,
      COMPLETION_WEBHOOK_URL: "   ",
      COMPLETION_WEBHOOK_SECRET: "",
      COMPLETION_WEBHOOK_BEARER_TOKEN: "  ",
    } as NodeJS.ProcessEnv);
    expect(blanks.COMPLETION_WEBHOOK_URL).toBeUndefined();
    expect(blanks.COMPLETION_WEBHOOK_SECRET).toBeUndefined();
    expect(blanks.COMPLETION_WEBHOOK_BEARER_TOKEN).toBeUndefined();
  });

  it("COMPLETION_WEBHOOK_URL akceptuje http://host.docker.internal i trimuje wartości", () => {
    const config = loadConfig({
      ...BASE,
      COMPLETION_WEBHOOK_URL: "  http://host.docker.internal:42617/sop/kombain-done  ",
      COMPLETION_WEBHOOK_SECRET: "  sec-123  ",
      COMPLETION_WEBHOOK_BEARER_TOKEN: "  tok-456  ",
    } as NodeJS.ProcessEnv);

    expect(config.COMPLETION_WEBHOOK_URL).toBe("http://host.docker.internal:42617/sop/kombain-done");
    expect(config.COMPLETION_WEBHOOK_SECRET).toBe("sec-123");
    expect(config.COMPLETION_WEBHOOK_BEARER_TOKEN).toBe("tok-456");
  });

  it("COMPLETION_WEBHOOK_URL odrzuca zły protokół, nieparsowalny URL i Basic Auth", () => {
    expect(() =>
      loadConfig({ ...BASE, COMPLETION_WEBHOOK_URL: "ftp://example.com/hook" } as NodeJS.ProcessEnv)
    ).toThrow();
    expect(() =>
      loadConfig({ ...BASE, COMPLETION_WEBHOOK_URL: "javascript:alert(1)" } as NodeJS.ProcessEnv)
    ).toThrow();
    expect(() =>
      loadConfig({
        ...BASE,
        COMPLETION_WEBHOOK_URL: "http://user:pass@host.docker.internal:42617/sop/kombain-done",
      } as NodeJS.ProcessEnv)
    ).toThrow();
    expect(() =>
      loadConfig({ ...BASE, COMPLETION_WEBHOOK_URL: "not-a-url" } as NodeJS.ProcessEnv)
    ).toThrow();
  });

  it("COMPLETION_WEBHOOK_SECRET i BEARER_TOKEN odrzucają znaki CR/LF", () => {
    expect(() =>
      loadConfig({ ...BASE, COMPLETION_WEBHOOK_SECRET: "sec\r\ninjected" } as NodeJS.ProcessEnv)
    ).toThrow();
    expect(() =>
      loadConfig({ ...BASE, COMPLETION_WEBHOOK_SECRET: "sec\ninjected" } as NodeJS.ProcessEnv)
    ).toThrow();
    expect(() =>
      loadConfig({ ...BASE, COMPLETION_WEBHOOK_BEARER_TOKEN: "tok\rinjected" } as NodeJS.ProcessEnv)
    ).toThrow();
  });

  it("CF_ZONE_ID, CF_CACHE_PURGE_TOKEN i PUBLIC_SITE_URL mają opcjonalne/domyślne wartości i walidację", () => {
    const defaults = loadConfig(BASE as NodeJS.ProcessEnv);
    expect(defaults.CF_ZONE_ID).toBeUndefined();
    expect(defaults.CF_CACHE_PURGE_TOKEN).toBeUndefined();
    expect(defaults.PUBLIC_SITE_URL).toBe("https://kombain.pl");

    const blanks = loadConfig({
      ...BASE,
      CF_ZONE_ID: "   ",
      CF_CACHE_PURGE_TOKEN: "",
      PUBLIC_SITE_URL: "   ",
    } as NodeJS.ProcessEnv);
    expect(blanks.CF_ZONE_ID).toBeUndefined();
    expect(blanks.CF_CACHE_PURGE_TOKEN).toBeUndefined();
    expect(blanks.PUBLIC_SITE_URL).toBe("https://kombain.pl");

    const custom = loadConfig({
      ...BASE,
      CF_ZONE_ID: "  zone-123  ",
      CF_CACHE_PURGE_TOKEN: "  cf-tok-secret  ",
      PUBLIC_SITE_URL: "  https://staging.kombain.pl///  ",
    } as NodeJS.ProcessEnv);
    expect(custom.CF_ZONE_ID).toBe("zone-123");
    expect(custom.CF_CACHE_PURGE_TOKEN).toBe("cf-tok-secret");
    expect(custom.PUBLIC_SITE_URL).toBe("https://staging.kombain.pl");

    expect(() =>
      loadConfig({ ...BASE, CF_CACHE_PURGE_TOKEN: "tok\r\ninjected" } as NodeJS.ProcessEnv)
    ).toThrow();
    expect(() =>
      loadConfig({ ...BASE, PUBLIC_SITE_URL: "ftp://kombain.pl" } as NodeJS.ProcessEnv)
    ).toThrow();
    expect(() =>
      loadConfig({ ...BASE, PUBLIC_SITE_URL: "https://user:pass@kombain.pl" } as NodeJS.ProcessEnv)
    ).toThrow();
  });
});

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
    expect(config.DECISION_MODEL).toBe("deepseek-v4-1-flash-1017");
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

  it("DEEPSEEK_API_KEY jest opcjonalny (błąd dopiero przy wywołaniu API)", () => {
    expect(loadConfig(BASE as NodeJS.ProcessEnv).DEEPSEEK_API_KEY).toBeUndefined();
  });
});

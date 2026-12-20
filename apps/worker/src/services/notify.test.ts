import { describe, expect, it, vi } from "vitest";
import {
  formatRunSummary,
  notify,
  notifyDepsFromConfig,
  pingHealthcheck,
  resetNotifyRateLimit,
  shouldAlert,
} from "./notify.js";

const REPORT = {
  sources: 2,
  processed: 3,
  published: 1,
  draft: 1,
  rejected: 2,
  dry_run: 0,
  dropped_silent: 4,
  errors: ["gate: 429"],
  source_errors: 1,
  fallback_used: 2,
  image_fallback_used: 1,
};

describe("formatRunSummary", () => {
  it("zawiera liczniki i czas", () => {
    const text = formatRunSummary(REPORT, 125_000);
    expect(text).toContain("Worker zakończony w 125s");
    expect(text).toContain("published: 1");
    expect(text).toContain("draft: 1");
    expect(text).toContain("rejected: 2");
    expect(text).toContain("fallback scrape: 2");
    expect(text).toContain("gate: 429");
  });

  it("dry-run ma własny nagłówek", () => {
    expect(formatRunSummary(REPORT, 1000, true)).toContain("DRY-RUN");
  });
});

describe("shouldAlert", () => {
  it("alert przy 3+ błędach", () => {
    expect(shouldAlert(REPORT)).toBe(false);
    expect(shouldAlert({ ...REPORT, errors: ["a", "b", "c"] })).toBe(true);
  });

  it("alert gdy padły wszystkie źródła", () => {
    expect(shouldAlert({ ...REPORT, sources: 2, source_errors: 2 })).toBe(true);
    expect(shouldAlert({ ...REPORT, sources: 2, source_errors: 1 })).toBe(false);
  });
});


describe("shouldAlert — macierz Etapu 1 (F4)", () => {
  it.each([
    { sources: 1, source_errors: 1, expected: true, label: "1 źródło / 1 błąd → padły wszystkie" },
    { sources: 2, source_errors: 1, expected: false, label: "2 źródła / 1 błąd → 50% ale <2 błędy" },
    { sources: 2, source_errors: 2, expected: true, label: "2/2 → padły wszystkie" },
    { sources: 5, source_errors: 1, expected: false, label: "5/1 → 20% ale <2 błędy" },
    { sources: 10, source_errors: 2, expected: true, label: "10/2 → 20% i >=2" },
    { sources: 20, source_errors: 3, expected: false, label: "20/3 → 15%" },
    { sources: 20, source_errors: 4, expected: true, label: "20/4 → 20% i >=2" },
    { sources: 30, source_errors: 4, expected: false, label: "30/4 → 13,3% i <5" },
    { sources: 30, source_errors: 5, expected: true, label: "30/5 → >=5 błędów" },
    { sources: 50, source_errors: 5, expected: true, label: "50/5 → >=5 błędów" },
    { sources: 10, source_errors: 0, sources_paused: 1, expected: true, label: "10/0 + auto-pauza" },
  ])("$label → alert=$expected", ({ sources, source_errors, sources_paused, expected }) => {
    expect(shouldAlert({ ...REPORT, sources, source_errors, sources_paused: sources_paused ?? 0 })).toBe(expected);
  });
});

describe("formatRunSummary — nowe liczniki", () => {
  it("dopisuje pominięte interwałem i auto-pauzy przy źródłach", () => {
    const text = formatRunSummary({ ...REPORT, sources_skipped_interval: 7, sources_paused: 2 }, 1000);
    expect(text).toContain("interwał: 7");
    expect(text).toContain("auto-pauza: 2");
  });

  it("nie zaśmieca linii źródeł, gdy liczniki są zerowe", () => {
    const text = formatRunSummary({ ...REPORT, sources_skipped_interval: 0, sources_paused: 0 }, 1000);
    expect(text).not.toContain("interwał");
    expect(text).not.toContain("auto-pauza");
  });

  it("dodaje linię kandydatów tylko przy niezerowych licznikach", () => {
    expect(formatRunSummary({ ...REPORT, candidates_upserted: 12, candidates_triaged: 30 }, 1000)).toContain(
      "kandydaci: nowe 12 | ocenione 30"
    );
    expect(formatRunSummary(REPORT, 1000)).not.toContain("kandydaci:");
  });

  it("adnotuje osiągnięty dzienny cap", () => {
    const text = formatRunSummary({ ...REPORT, daily_cap_reached: true, published_last_24h: 3 }, 1000);
    expect(text).toContain("dzienny cap publikacji osiągnięty (24h: 3)");
  });

  it("stary raport (bez nowych pól) formatuje się bez zmian", () => {
    const text = formatRunSummary(REPORT, 1000);
    expect(text).toContain("fallback scrape: 2 | fallback obraz: 1");
    expect(text).not.toContain("research fail");
  });

  it("pokazuje draft rate (%) oraz research fail przy niezerowych wartościach", () => {
    const text = formatRunSummary({ ...REPORT, published: 1, draft: 1, draft_rate: 0.5, research_failed: 2 }, 1000);
    expect(text).toContain("draft rate: 50%");
    expect(text).toContain("research fail: 2");

    const zero = formatRunSummary({ ...REPORT, published: 0, draft: 0, draft_rate: 0, research_failed: 0 }, 1000);
    expect(zero).not.toContain("draft rate:");
    expect(zero).not.toContain("research fail");
  });
});

describe("notify (Telegram)", () => {
  it("bez tokenu/chat_id = no-op (bez sieci)", async () => {
    const send = vi.fn(async () => {});
    await expect(notify("test", { token: "", chatId: "", send })).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("wysyła przez wstrzyknięty send i redaguje sekrety", async () => {
    resetNotifyRateLimit();
    let sent = "";
    const ok = await notify("klucz=SECRET-123", {
      token: "t",
      chatId: "c",
      now: () => 1_000_000,
      secrets: ["SECRET-123"],
      send: async (text) => {
        sent = text;
      },
    });

    expect(ok).toBe(true);
    expect(sent).toBe("klucz=[redacted]");
  });

  it("rate-limit: druga wiadomość w minucie jest pomijana", async () => {
    resetNotifyRateLimit();
    const send = vi.fn(async () => {});
    const deps = { token: "t", chatId: "c", now: () => 5_000_000, send };

    await expect(notify("1", deps)).resolves.toBe(true);
    await expect(notify("2", deps)).resolves.toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("błąd wysyłki nie rzuca", async () => {
    resetNotifyRateLimit();
    const ok = await notify("x", {
      token: "t",
      chatId: "c",
      now: () => 9_000_000,
      send: async () => {
        throw new Error("network");
      },
    });
    expect(ok).toBe(false);
  });
});

describe("pingHealthcheck", () => {
  it("bez URL = no-op", async () => {
    await expect(pingHealthcheck("start", { url: "" })).resolves.toBe(false);
  });

  it("woła /start, base i /fail", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return { ok: true } as Response;
    }) as unknown as typeof fetch;

    await pingHealthcheck("start", { url: "https://hc-ping.com/uuid", fetchImpl });
    await pingHealthcheck("success", { url: "https://hc-ping.com/uuid", fetchImpl });
    await pingHealthcheck("fail", { url: "https://hc-ping.com/uuid", fetchImpl });

    expect(urls).toEqual(["https://hc-ping.com/uuid/start", "https://hc-ping.com/uuid", "https://hc-ping.com/uuid/fail"]);
  });

  it("błąd sieci nie rzuca", async () => {
    const fetchImpl = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    await expect(pingHealthcheck("fail", { url: "https://hc/x", fetchImpl })).resolves.toBe(false);
  });
});

describe("notifyDepsFromConfig", () => {
  it("przekazuje token/chat_id i redaguje wszystkie sekrety z AppConfig", async () => {
    const deps = notifyDepsFromConfig({
      TELEGRAM_BOT_TOKEN: "bot-token",
      TELEGRAM_CHAT_ID: "chat-1",
      GEMINI_API_KEY: "gemini-secret",
      SCRAPINGANT_API_KEY: "sa-secret",
      DEEPSEEK_API_KEY: "deepseek-secret",
      R2_ACCESS_KEY_ID: "r2-access-id",
      R2_SECRET_ACCESS_KEY: "r2-secret",
    });

    expect(deps.token).toBe("bot-token");
    expect(deps.chatId).toBe("chat-1");
    for (const secret of [
      "gemini-secret",
      "sa-secret",
      "deepseek-secret",
      "r2-access-id",
      "r2-secret",
      "bot-token",
    ]) {
      expect(deps.secrets).toContain(secret);
    }
  });

  it("redaguje DEEPSEEK_API_KEY i R2_ACCESS_KEY_ID w treści wiadomości", async () => {
    resetNotifyRateLimit();
    const sent: string[] = [];
    const deps = notifyDepsFromConfig({
      TELEGRAM_BOT_TOKEN: "bot-token",
      TELEGRAM_CHAT_ID: "chat-1",
      DEEPSEEK_API_KEY: "deepseek-secret",
      R2_ACCESS_KEY_ID: "r2-access-id",
    });

    const ok = await notify("błąd: deepseek-secret + r2-access-id", {
      ...deps,
      now: () => 1_000_000,
      send: async (text) => {
        sent.push(text);
      },
    });

    expect(ok).toBe(true);
    expect(sent.join(" ")).not.toContain("deepseek-secret");
    expect(sent.join(" ")).not.toContain("r2-access-id");
    expect(sent.join(" ")).toContain("[redacted]");
  });

  it("pomija puste sekrety", () => {
    const deps = notifyDepsFromConfig({ GEMINI_API_KEY: "", DEEPSEEK_API_KEY: undefined });
    expect(deps.secrets).toEqual([]);
  });

  it("redaguje FAL_API_KEY z AppConfig (Etap B)", async () => {
    resetNotifyRateLimit();
    const sent: string[] = [];
    const deps = notifyDepsFromConfig({
      TELEGRAM_BOT_TOKEN: "bot-token",
      TELEGRAM_CHAT_ID: "chat-1",
      FAL_API_KEY: "fal-secret-key",
    });

    expect(deps.secrets).toContain("fal-secret-key");

    const ok = await notify("błąd generowania: fal-secret-key", {
      ...deps,
      now: () => 1_000_000,
      send: async (text) => {
        sent.push(text);
      },
    });

    expect(ok).toBe(true);
    expect(sent.join(" ")).not.toContain("fal-secret-key");
    expect(sent.join(" ")).toContain("[redacted]");
  });

  it("redaguje FAL_API_KEY także przez domyślne envSecrets()", async () => {
    resetNotifyRateLimit();
    const saved = {
      token: process.env.TELEGRAM_BOT_TOKEN,
      chat: process.env.TELEGRAM_CHAT_ID,
      fal: process.env.FAL_API_KEY,
    };
    process.env.TELEGRAM_BOT_TOKEN = "bot-token";
    process.env.TELEGRAM_CHAT_ID = "chat-1";
    process.env.FAL_API_KEY = "fal-env-secret";

    try {
      const sent: string[] = [];
      const ok = await notify("błąd: fal-env-secret", {
        now: () => 2_000_000,
        send: async (text) => {
          sent.push(text);
        },
      });

      expect(ok).toBe(true);
      expect(sent.join(" ")).not.toContain("fal-env-secret");
      expect(sent.join(" ")).toContain("[redacted]");
    } finally {
      restore("TELEGRAM_BOT_TOKEN", saved.token);
      restore("TELEGRAM_CHAT_ID", saved.chat);
      restore("FAL_API_KEY", saved.fal);
    }
  });
});

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

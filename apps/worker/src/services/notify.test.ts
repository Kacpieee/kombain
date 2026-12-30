import { describe, expect, it, vi } from "vitest";
import {
  completionWebhookConfigFromConfig,
  formatRunSummary,
  formatScheduledPublishMessage,
  notify,
  notifyDepsFromConfig,
  pingHealthcheck,
  redactText,
  resetNotifyRateLimit,
  sendCompletionWebhook,
  sendTelegramMessage,
  shouldAlert,
} from "./notify.js";
import type { CompletionWebhookPayload } from "./notify.js";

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

  it("pokazuje pending_media obok published/draft/rejected i nie wywołuje fałszywego alertu", () => {
    const reportWithPending = {
      ...REPORT,
      errors: [],
      source_errors: 0,
      published: 0,
      draft: 0,
      pending_media: 2,
      rejected: 1,
    };
    const text = formatRunSummary(reportWithPending, 1000);
    expect(text).toContain("published: 0 | draft: 0 | pending_media: 2 | rejected: 1");
    expect(shouldAlert(reportWithPending)).toBe(false);
  });

  it("pokazuje as_draft_ready wyłącznie dla as_draft=true i nie wywołuje fałszywego alertu", () => {
    const asDraftReport = {
      ...REPORT,
      errors: [],
      source_errors: 0,
      published: 0,
      draft: 0,
      pending_media: 0,
      as_draft: true,
      as_draft_ready: 2,
      rejected: 0,
    };
    const text = formatRunSummary(asDraftReport, 1000);
    expect(text).toContain("published: 0 | draft: 0 | pending_media: 0 | rejected: 0 | as_draft_ready: 2");
    expect(shouldAlert(asDraftReport)).toBe(false);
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

const WEBHOOK_PAYLOAD: CompletionWebhookPayload = {
  event: "kombain_run_finished",
  run_id: "run-123",
  trigger: "zeroclaw",
  status: "ok",
  dry_run: false,
  duration_sec: 42,
  exit_code: 0,
  summary: {
    sources: 3,
    source_errors: 0,
    processed: 2,
    published: 1,
    draft: 1,
    rejected: 0,
    dropped_silent: 0,
    errors: [],
  },
  summary_text: "Worker zakończony w 42s",
  articles: [
    {
      id: "art-1",
      status: "published",
      needs_human_check: false,
      title: "Drony RTK",
      slug: "drony-rtk",
    },
  ],
};

describe("completion webhook i redakcja sekretów", () => {
  it("bez URL zwraca missing_webhook_url bez wywołania fetch", async () => {
    const fetchFn = vi.fn(async () => ({ ok: true, status: 200 }) as Response);
    const result = await sendCompletionWebhook({}, WEBHOOK_PAYLOAD, fetchFn as unknown as typeof fetch);

    expect(result).toEqual({ ok: false, reason: "missing_webhook_url" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("ustawia wymagane nagłówki oraz warunkowe sekrety (i pomija je gdy puste)", async () => {
    let seenHeaders: Record<string, string> = {};
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      return { ok: true, status: 202 } as Response;
    });

    const withAuth = await sendCompletionWebhook(
      {
        completionWebhookUrl: "http://host.docker.internal:42617/sop/kombain-done",
        completionWebhookSecret: "wh-sec+1",
        completionWebhookBearerToken: "bearer/tok=2",
      },
      WEBHOOK_PAYLOAD,
      fetchFn as unknown as typeof fetch
    );
    expect(withAuth).toEqual({ ok: true, status: 202 });
    expect(seenHeaders["Content-Type"]).toBe("application/json");
    expect(seenHeaders["X-Idempotency-Key"]).toBe("run-123");
    expect(seenHeaders["X-Webhook-Secret"]).toBe("wh-sec+1");
    expect(seenHeaders.Authorization).toBe("Bearer bearer/tok=2");

    const withoutAuth = await sendCompletionWebhook(
      { completionWebhookUrl: "http://host.docker.internal:42617/sop/kombain-done" },
      WEBHOOK_PAYLOAD,
      fetchFn as unknown as typeof fetch
    );
    expect(withoutAuth).toEqual({ ok: true, status: 202 });
    expect(seenHeaders["X-Webhook-Secret"]).toBeUndefined();
    expect(seenHeaders.Authorization).toBeUndefined();
  });

  it("redaguje sekrety raw i URL-encoded w polach tekstowych i nie wysyła text_content", async () => {
    const secret = "sec/val+1=2";
    const encoded = encodeURIComponent(secret);
    const bearer = "tok/abc+9";
    const encodedBearer = encodeURIComponent(bearer);
    let sentBody = "";

    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      sentBody = String(init?.body ?? "");
      return { ok: true, status: 200 } as Response;
    });

    const payloadWithExtras = {
      ...WEBHOOK_PAYLOAD,
      status: "error" as const,
      exit_code: 1,
      summary: {
        ...WEBHOOK_PAYLOAD.summary,
        errors: [`raw=${secret}`, `enc=${encoded}`],
      },
      summary_text: `summary ${bearer} ${encodedBearer}`,
      articles: [
        {
          id: "art-1",
          status: "draft" as const,
          needs_human_check: true,
          title: `Tytuł ${secret}`,
          slug: `slug-${encoded}`,
          text_content: "SUROWY TEKST ARTYKULU NIE MOZE WYJSC",
        },
      ],
      error: `err=${secret} enc=${encodedBearer}`,
    } as unknown as CompletionWebhookPayload;

    const result = await sendCompletionWebhook(
      {
        completionWebhookUrl: "http://host.docker.internal:42617/sop/kombain-done",
        completionWebhookSecret: secret,
        completionWebhookBearerToken: bearer,
      },
      payloadWithExtras,
      fetchFn as unknown as typeof fetch
    );

    expect(result).toEqual({ ok: true, status: 200 });
    for (const leaked of [secret, encoded, bearer, encodedBearer, "text_content", "SUROWY TEKST"]) {
      expect(sentBody).not.toContain(leaked);
    }
    const parsed = JSON.parse(sentBody) as CompletionWebhookPayload;
    expect(parsed.summary.errors).toEqual(["raw=[redacted]", "enc=[redacted]"]);
    expect(parsed.summary_text).toBe("summary [redacted] [redacted]");
    expect(parsed.articles[0]?.title).toBe("Tytuł [redacted]");
    expect(parsed.articles[0]?.slug).toBe("slug-[redacted]");
    expect(parsed.error).toBe("err=[redacted] enc=[redacted]");
  });

  it("notifyDepsFromConfig, envSecrets i redactText obejmują sekrety webhooka", () => {
    const deps = notifyDepsFromConfig({
      COMPLETION_WEBHOOK_SECRET: "wh-sec-1",
      COMPLETION_WEBHOOK_BEARER_TOKEN: "wh-tok-2",
    });
    expect(deps.secrets).toContain("wh-sec-1");
    expect(deps.secrets).toContain("wh-tok-2");

    const whCfg = completionWebhookConfigFromConfig({
      COMPLETION_WEBHOOK_URL: "http://host.docker.internal:42617/sop/kombain-done",
      COMPLETION_WEBHOOK_SECRET: "wh-sec-1",
      COMPLETION_WEBHOOK_BEARER_TOKEN: "wh-tok-2",
    });
    expect(whCfg.completionWebhookUrl).toBe("http://host.docker.internal:42617/sop/kombain-done");
    expect(whCfg.secrets).toContain("wh-sec-1");
    expect(whCfg.secrets).toContain("wh-tok-2");

    const savedSec = process.env.COMPLETION_WEBHOOK_SECRET;
    const savedTok = process.env.COMPLETION_WEBHOOK_BEARER_TOKEN;
    process.env.COMPLETION_WEBHOOK_SECRET = "env-wh/sec";
    process.env.COMPLETION_WEBHOOK_BEARER_TOKEN = "env-wh/tok";
    try {
      const redacted = redactText(
        `a=env-wh/sec b=${encodeURIComponent("env-wh/sec")} c=${encodeURIComponent("env-wh/tok")}`
      );
      expect(redacted).toBe("a=[redacted] b=[redacted] c=[redacted]");
    } finally {
      restore("COMPLETION_WEBHOOK_SECRET", savedSec);
      restore("COMPLETION_WEBHOOK_BEARER_TOKEN", savedTok);
    }
  });

  it("nie jest blokowany przez 60s rate-limit Telegrama (i sendTelegramMessage też nie)", async () => {
    resetNotifyRateLimit();
    const sentTg: string[] = [];
    const tgDeps = {
      token: "bot",
      chatId: "chat",
      now: () => 10_000_000,
      send: async (text: string) => {
        sentTg.push(text);
      },
    };

    await expect(notify("research fallback", tgDeps)).resolves.toBe(true);
    // Drugi zwykły alert w tej samej minucie nadal jest blokowany:
    await expect(notify("second alert", tgDeps)).resolves.toBe(false);

    const fetchFn = vi.fn(async () => ({ ok: true, status: 200 }) as Response);
    const wh = await sendCompletionWebhook(
      { completionWebhookUrl: "http://host.docker.internal:42617/sop/kombain-done" },
      WEBHOOK_PAYLOAD,
      fetchFn as unknown as typeof fetch
    );
    expect(wh).toEqual({ ok: true, status: 200 });
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // Fallback na Telegram zaraz po alercie <60s również wychodzi bez blokady:
    await expect(sendTelegramMessage("fallback summary", tgDeps)).resolves.toBe(true);
    expect(sentTg).toEqual(["research fallback", "fallback summary"]);
  });

  it("HTTP 500 / timeout / błąd sieci zwracają ok=false bez rzutu wyjątku", async () => {
    const http500 = await sendCompletionWebhook(
      { completionWebhookUrl: "http://host.docker.internal:42617/sop/kombain-done" },
      WEBHOOK_PAYLOAD,
      (async () => ({ ok: false, status: 500 }) as Response) as unknown as typeof fetch
    );
    expect(http500).toEqual({ ok: false, status: 500, reason: "http_500" });

    const timeout = await sendCompletionWebhook(
      { completionWebhookUrl: "http://host.docker.internal:42617/sop/kombain-done" },
      WEBHOOK_PAYLOAD,
      (async () => {
        const err = new Error("The operation timed out");
        err.name = "TimeoutError";
        throw err;
      }) as unknown as typeof fetch
    );
    expect(timeout.ok).toBe(false);
    if (!timeout.ok) expect(timeout.reason).toContain("timed out");

    const network = await sendCompletionWebhook(
      {
        completionWebhookUrl: "http://host.docker.internal:42617/sop/kombain-done",
        completionWebhookSecret: "secret-in-err",
      },
      WEBHOOK_PAYLOAD,
      (async () => {
        throw new Error("ECONNREFUSED secret-in-err");
      }) as unknown as typeof fetch
    );
    expect(network.ok).toBe(false);
    if (!network.ok) {
      expect(network.reason).not.toContain("secret-in-err");
      expect(network.reason).toContain("[redacted]");
    }
  });

  it("redaguje query string i fragment URL w błędzie fetch", async () => {
    const url = "https://example.test/sop?token=SUPER_SECRET#frag";
    const result = await sendCompletionWebhook(
      { completionWebhookUrl: url },
      WEBHOOK_PAYLOAD,
      (async () => {
        throw new Error(`request failed for ${url}`);
      }) as unknown as typeof fetch
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).not.toContain("SUPER_SECRET");
      expect(result.reason).not.toContain("?token=");
      expect(result.reason).not.toContain("#frag");
      expect(result.reason).toContain("https://example.test/sop");
    }

    const partial = await sendCompletionWebhook(
      { completionWebhookUrl: url },
      WEBHOOK_PAYLOAD,
      (async () => {
        throw new Error("bad query ?token=SUPER_SECRET and tail SUPER_SECRET");
      }) as unknown as typeof fetch
    );

    expect(partial.ok).toBe(false);
    if (!partial.ok) {
      expect(partial.reason).not.toContain("SUPER_SECRET");
      expect(partial.reason).not.toContain("?token=");
      expect(partial.reason).toContain("[redacted]");
    }
  });

  it("krótkie parametry URL (v=10, mode=re, #1) nie psują błędów sieciowych ani markera [redacted]", async () => {
    const url = "https://example.test/sop?v=10&mode=re#1";
    const result = await sendCompletionWebhook(
      { completionWebhookUrl: url },
      WEBHOOK_PAYLOAD,
      (async () => {
        throw new Error(`connect ECONNREFUSED 172.18.0.1:42617 after 10s for ${url}`);
      }) as unknown as typeof fetch
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain("172.18.0.1:42617");
      expect(result.reason).toContain("10s");
      expect(result.reason).not.toContain("?v=10&mode=re#1");
      expect(result.reason).not.toContain("[[redacted]");
      expect(result.reason).not.toContain("redact[redacted]");
    }

    const partial = await sendCompletionWebhook(
      { completionWebhookUrl: url },
      WEBHOOK_PAYLOAD,
      (async () => {
        throw new Error("172.18.0.1:42617 timeout 10s query ?v=10&mode=re tail #1");
      }) as unknown as typeof fetch
    );

    expect(partial.ok).toBe(false);
    if (!partial.ok) {
      expect(partial.reason).toContain("172.18.0.1:42617");
      expect(partial.reason).toContain("10s");
      expect(partial.reason).not.toContain("?v=10&mode=re");
      expect(partial.reason).not.toContain("#1");
      expect(partial.reason).not.toContain("[[redacted]");
      expect(partial.reason).not.toContain("redact[redacted]");
    }
  });

  it("redactText działa jednoprzebiegowo — krótkie tokeny 're'/'ed' nie korumpują [redacted]", () => {
    const out = redactText("err=LONG_SECRET+1 short=re tail=ed", ["LONG_SECRET+1", "re", "ed"]);
    expect(out).toBe("err=[redacted] short=[redacted] tail=[redacted]");
    expect(out).not.toContain("[[redacted]");
    expect(out).not.toContain("redact[redacted]");
  });

  it("domyślne redactText() i helpery z configu redagują HEALTHCHECKS_PING_URL", () => {
    const prev = process.env.HEALTHCHECKS_PING_URL;
    const hcUrl = "https://hc-ping.test/secret-check-uuid-123/";
    process.env.HEALTHCHECKS_PING_URL = hcUrl;
    try {
      const stderrLine = redactText(
        `fatal: ping failed for ${hcUrl} and ${hcUrl}fail encoded=${encodeURIComponent(hcUrl)}`
      );
      expect(stderrLine).not.toContain("secret-check-uuid-123");
      expect(stderrLine).not.toContain(encodeURIComponent("secret-check-uuid-123"));
      expect(stderrLine).toContain("[redacted]");
    } finally {
      if (prev === undefined) {
        delete process.env.HEALTHCHECKS_PING_URL;
      } else {
        process.env.HEALTHCHECKS_PING_URL = prev;
      }
    }

    const notifyDeps = notifyDepsFromConfig({ HEALTHCHECKS_PING_URL: hcUrl });
    const webhookCfg = completionWebhookConfigFromConfig({ HEALTHCHECKS_PING_URL: hcUrl });
    expect(redactText(`err ${hcUrl}fail`, notifyDeps.secrets)).not.toContain("secret-check-uuid-123");
    expect(redactText(`err ${hcUrl}`, webhookCfg.secrets)).not.toContain("secret-check-uuid-123");
  });

  it("odrzuca CR/LF w X-Idempotency-Key, X-Webhook-Secret i Authorization bez wywołania fetch", async () => {
    const fetchFn = vi.fn(async () => ({ ok: true, status: 200 }) as Response);

    const badRunId = await sendCompletionWebhook(
      { completionWebhookUrl: "https://example.test/sop" },
      { ...WEBHOOK_PAYLOAD, run_id: "run\r\nX-Evil: 1" },
      fetchFn as unknown as typeof fetch
    );
    expect(badRunId).toEqual({ ok: false, reason: "invalid_header_value" });

    const badSecret = await sendCompletionWebhook(
      { completionWebhookUrl: "https://example.test/sop", completionWebhookSecret: "sec\nval" },
      WEBHOOK_PAYLOAD,
      fetchFn as unknown as typeof fetch
    );
    expect(badSecret).toEqual({ ok: false, reason: "invalid_header_value" });

    const badBearer = await sendCompletionWebhook(
      { completionWebhookUrl: "https://example.test/sop", completionWebhookBearerToken: "tok\rval" },
      WEBHOOK_PAYLOAD,
      fetchFn as unknown as typeof fetch
    );
    expect(badBearer).toEqual({ ok: false, reason: "invalid_header_value" });

    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("przekazuje summary.pending_media oraz articles[].media_status w completion webhooku", async () => {
    let sentBody = "";
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      sentBody = String(init?.body ?? "");
      return { ok: true, status: 200 } as Response;
    });

    const payload: CompletionWebhookPayload = {
      ...WEBHOOK_PAYLOAD,
      summary: { ...WEBHOOK_PAYLOAD.summary, pending_media: 2 },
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
    };

    const result = await sendCompletionWebhook(
      { completionWebhookUrl: "https://example.test/sop" },
      payload,
      fetchFn as unknown as typeof fetch
    );

    expect(result).toEqual({ ok: true, status: 200 });
    const parsed = JSON.parse(sentBody) as CompletionWebhookPayload;
    expect(parsed.summary.pending_media).toBe(2);
    expect(parsed.articles).toEqual([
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

  it("DR-15: redaguje CF_CACHE_PURGE_TOKEN w config helperach i domyślnym envSecrets()", () => {
    const cfToken = "cf-purge-secret-token-xyz";
    const notifyDeps = notifyDepsFromConfig({ CF_CACHE_PURGE_TOKEN: cfToken });
    const whCfg = completionWebhookConfigFromConfig({ CF_CACHE_PURGE_TOKEN: cfToken });
    expect(notifyDeps.secrets).toContain(cfToken);
    expect(whCfg.secrets).toContain(cfToken);
    expect(redactText(`err ${cfToken}`, notifyDeps.secrets)).toBe("err [redacted]");

    const prev = process.env.CF_CACHE_PURGE_TOKEN;
    process.env.CF_CACHE_PURGE_TOKEN = "cf-env/purge+tok";
    try {
      const out = redactText(`raw=cf-env/purge+tok enc=${encodeURIComponent("cf-env/purge+tok")}`);
      expect(out).toBe("raw=[redacted] enc=[redacted]");
    } finally {
      restore("CF_CACHE_PURGE_TOKEN", prev);
    }
  });
});

describe("formatScheduledPublishMessage", () => {
  it("formatuje wypromowane i zablokowane artykuły", () => {
    const text = formatScheduledPublishMessage({
      promoted: [{ article_no: 14, title: "Nowy opryskiwacz", slug: "nowy-opryskiwacz" }],
      blocked: [
        {
          article_no: 15,
          title: "Ciągnik bez sluga",
          slug: null,
          missing_reasons: ["slug", "pending_media"],
        },
      ],
    });
    expect(text).toContain("Opublikowano zaplanowane artykuły (1):");
    expect(text).toContain("- #14 Nowy opryskiwacz (nowy-opryskiwacz)");
    expect(text).toContain("Zablokowane zaplanowane publikacje (1):");
    expect(text).toContain("- #15 Ciągnik bez sluga [powody: slug, pending_media]");
  });

  it("zwraca tylko właściwą sekcję dla samych promoted lub samych blocked oraz pusty string dla 0/0", () => {
    const onlyPromoted = formatScheduledPublishMessage({
      promoted: [{ title: "Test A", slug: "test-a" }],
      blocked: [],
    });
    expect(onlyPromoted).toContain("Opublikowano");
    expect(onlyPromoted).not.toContain("Zablokowane");

    const onlyBlocked = formatScheduledPublishMessage({
      promoted: [],
      blocked: [{ title: "Test B", slug: "test-b", missing_reasons: ["needs_human_check"] }],
    });
    expect(onlyBlocked).not.toContain("Opublikowano");
    expect(onlyBlocked).toContain("Zablokowane");
    expect(onlyBlocked).toContain("needs_human_check");

    expect(formatScheduledPublishMessage({ promoted: [], blocked: [] })).toBe("");
  });
});

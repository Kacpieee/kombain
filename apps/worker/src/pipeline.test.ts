import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { EditorOut } from "./prompts.js";
import type { AppConfig } from "./config.js";
import { MIN_TEXT_LENGTH, processArticle, truncateSourceText } from "./pipeline.js";
import type { PipelineOverrides } from "./pipeline.js";
import type { GatekeeperOutcome, EditorOutcome } from "./services/llm.js";
import type { ScrapeOutcome } from "./services/scraper.js";

const POOL = {} as Pool;
const CANDIDATE = { sourceId: "s1", originalTitle: "Oryginalny tytuł", sourceUrl: "https://example.com/a" };

const ARTICLE: EditorOut = {
  title: "Drony RTK",
  content_html: "<h2>Wstęp</h2><p>Treść</p>",
  tldr: ["a", "b", "c"],
  tags: ["drony"],
  tech_summary: { podmiot: "Firma", technologia: "drony", cel_wdrozenia: "oszczędność" },
  slug: "drony-rtk",
  external_refs: [],
};

const SCRAPED_OK: ScrapeOutcome = {
  status: "ok",
  article: {
    sourceUrl: CANDIDATE.sourceUrl,
    title: "Drony RTK",
    text: "Długi tekst źródłowy ".repeat(60),
    contentHtml: "<p>treść</p>",
    ogImage: "https://cdn.example.com/a.jpg",
    charCount: 1200,
    fetchedVia: "direct",
  },
};

const GATE_OK = {
  status: "accepted" as const,
  decision: {
    is_duplicate: false,
    is_relevant: true,
    reason: "ok",
    category: "Inteligentne Maszyny i Drony" as const,
  },
};

function base(overrides: PipelineOverrides = {}): PipelineOverrides {
  return {
    duplicateCheck: vi.fn(async () => false),
    scrape: vi.fn(async () => SCRAPED_OK),
    history: vi.fn(async () => []),
    classify: vi.fn(async () => GATE_OK),
    synthesize: vi.fn(async () => ({ status: "ok" as const, article: ARTICLE })),
    research: vi.fn(async () => ({ status: "ok" as const, facts: [] })),
    review: vi.fn(async () => ({
      status: "published" as const,
      needsHumanCheck: false,
      stage: null,
      issues: [],
      cleanedHtml: ARTICLE.content_html,
      removedInferences: [],
      external: [],
      article: ARTICLE,
    })),
    media: vi.fn(async () => ({ url: "https://media.kombain.pl/articles/drony-rtk.webp", via: "r2" as const })),
    save: vi.fn(async () => ({ status: "published" as const, articleId: "art-1", slug: "drony-rtk" })),
    reject: vi.fn(async () => ({ status: "rejected" as const, articleId: "rej-1", dropped: false })),
    ...overrides,
  };
}

describe("processArticle — ścieżki", () => {
  it("duplikat URL → dropped, bez scrapowania", async () => {
    const deps = base({ duplicateCheck: vi.fn(async () => true) });
    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result).toEqual({ status: "dropped", reason: "url_duplicate" });
    expect(deps.scrape).not.toHaveBeenCalled();
  });

  it("błąd scrape → error stage scrape", async () => {
    const deps = base({ scrape: vi.fn(async (): Promise<ScrapeOutcome> => ({ status: "error", sourceUrl: CANDIDATE.sourceUrl, error: "403", fetchedVia: null })) });
    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result).toMatchObject({ status: "error", stage: "scrape" });
  });

  it("tekst < 800 → rejected przez rejectArticle", async () => {
    const deps = base({
      scrape: vi.fn(async (): Promise<ScrapeOutcome> => ({
        status: "rejected",
        sourceUrl: CANDIDATE.sourceUrl,
        title: "Krótki",
        reason: "Tekst zbyt krótki (<800 znaków)",
        charCount: 100,
        text: "krótki",
        fetchedVia: "direct",
      })),
    });
    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result).toMatchObject({ status: "rejected", articleId: "rej-1" });
    expect(deps.reject).toHaveBeenCalledWith(POOL, expect.objectContaining({ reason: "Tekst zbyt krótki (<800 znaków)" }));
  });

  it("błąd Bramkarza → error gate, bez wiersza", async () => {
    const deps = base({ classify: vi.fn(async (): Promise<GatekeeperOutcome> => ({ status: "error", error: "429" })) });
    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result).toMatchObject({ status: "error", stage: "gate" });
    expect(deps.save).not.toHaveBeenCalled();
    expect(deps.reject).not.toHaveBeenCalled();
  });

  it("is_relevant=false → rejected z powodem", async () => {
    const deps = base({
      classify: vi.fn(async (): Promise<GatekeeperOutcome> => ({
        status: "rejected",
        reason: "Ceny płodów rolnych",
        decision: { is_duplicate: false, is_relevant: false, reason: "Ceny płodów rolnych", category: "Agroenergetyka" },
      })),
    });
    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result.status).toBe("rejected");
    expect(deps.reject).toHaveBeenCalledWith(POOL, expect.objectContaining({ reason: "Ceny płodów rolnych" }));
  });

  it("is_duplicate=true → ciche porzucenie (bez wiersza)", async () => {
    const deps = base({
      classify: vi.fn(async (): Promise<GatekeeperOutcome> => ({
        status: "rejected",
        reason: "ten sam podmiot",
        decision: { is_duplicate: true, is_relevant: true, reason: "ten sam podmiot", category: "Agroenergetyka" },
      })),
    });
    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result).toEqual({ status: "dropped", reason: "semantic_duplicate" });
    expect(deps.reject).not.toHaveBeenCalled();
    expect(deps.save).not.toHaveBeenCalled();
  });

  it("błąd Redaktora → draft z needs_human_check (temat nie ginie)", async () => {
    const deps = base({ synthesize: vi.fn(async (): Promise<EditorOutcome> => ({ status: "error", error: "timeout" })) });
    deps.save = vi.fn(async () => ({ status: "draft" as const, articleId: "draft-1", slug: "draft" }));
    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result).toMatchObject({ status: "draft", articleId: "draft-1" });
    expect(deps.save).toHaveBeenCalledWith(
      POOL,
      expect.objectContaining({ status: "draft", needsHumanCheck: true, categoryName: "Inteligentne Maszyny i Drony" })
    );
  });

  it("review=draft → zapis draft z powodami i needs_human_check", async () => {
    const deps = base({
      review: vi.fn(async () => ({
        status: "draft" as const,
        needsHumanCheck: true,
        stage: "R3" as const,
        issues: ["uncertain: fakt"],
        cleanedHtml: ARTICLE.content_html,
        removedInferences: [],
        external: [],
        article: ARTICLE,
      })),
    });
    deps.save = vi.fn(async () => ({ status: "draft" as const, articleId: "draft-2", slug: "drony-rtk" }));
    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result).toMatchObject({ status: "draft", articleId: "draft-2" });
    expect(deps.save).toHaveBeenCalledWith(
      POOL,
      expect.objectContaining({ status: "draft", needsHumanCheck: true, rejectionReason: "uncertain: fakt" })
    );
  });

  it("review=published → media + zapis published z tagami i obrazem", async () => {
    const deps = base();
    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result).toMatchObject({ status: "published", articleId: "art-1", via: "direct" });
    expect(deps.media).toHaveBeenCalledWith(
      expect.objectContaining({ slug: "drony-rtk", ogImage: "https://cdn.example.com/a.jpg" })
    );
    expect(deps.save).toHaveBeenCalledWith(
      POOL,
      expect.objectContaining({
        status: "published",
        imageUrl: "https://media.kombain.pl/articles/drony-rtk.webp",
        tags: ["drony"],
        title: "Drony RTK",
      })
    );
  });

  it("save=blocked → error persist", async () => {
    const deps = base();
    deps.save = vi.fn(async () => ({ status: "blocked" as const, reason: "Kategoria spoza enuma" }));
    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result).toMatchObject({ status: "error", stage: "persist" });
  });

  it("save=dropped → dropped rejected_exists", async () => {
    const deps = base();
    deps.save = vi.fn(async () => ({ status: "dropped" as const, reason: "rejected" }));
    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result).toEqual({ status: "dropped", reason: "rejected_exists" });
  });

  it("przekazuje regenerate do review (retry Redaktora z feedbackiem)", async () => {
    let retried = 0;
    const deps = base();
    deps.review = vi.fn(async (_article, _text, options) => {
      if (!options?.regenerate) throw new Error("brak regenerate");
      const rebuilt = await options.regenerate(["popraw tytuł"], ARTICLE);
      expect(rebuilt).toBe(ARTICLE);
      retried += 1;
      return {
        status: "published" as const,
        needsHumanCheck: false,
        stage: null,
        issues: [],
        cleanedHtml: ARTICLE.content_html,
        removedInferences: [],
        external: [],
        article: rebuilt,
      };
    });

    const result = await processArticle(POOL, CANDIDATE, deps);
    expect(result.status).toBe("published");
    expect(retried).toBe(1);
    expect(deps.synthesize).toHaveBeenCalledTimes(2);
    expect(vi.mocked(deps.synthesize!).mock.calls[1]?.[0]).toMatchObject({
      feedback: {
        previousArticle: ARTICLE,
        issues: [{ stage: "R1", claim: "popraw tytuł", verdict: "technical" }],
      },
    });
  });

  it("skipDuplicateCheck pozwala przepuścić URL już zapisany w DB", async () => {
    const deps = base({ duplicateCheck: vi.fn(async () => true), skipDuplicateCheck: true });
    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result.status).toBe("published");
    expect(deps.duplicateCheck).not.toHaveBeenCalled();
    expect(deps.save).toHaveBeenCalled();
  });

  it("przekazuje verifyMaxAtoms i maxRepairAttempts do review", async () => {
    const reviewSpy = vi.fn(base().review!);
    const deps = base({ review: reviewSpy, verifyMaxAtoms: 3, maxRepairAttempts: 1 });

    await processArticle(POOL, CANDIDATE, deps);

    expect(reviewSpy.mock.calls[0]?.[2]).toMatchObject({ verifyMaxAtoms: 3, maxRepairAttempts: 1 });
  });

  it("przenosi repairAttempts/repaired/repairedClaims do wyniku", async () => {
    const deps = base({
      review: vi.fn(async () => ({
        status: "published" as const,
        needsHumanCheck: false,
        stage: null,
        issues: [],
        cleanedHtml: ARTICLE.content_html,
        removedInferences: [],
        external: [],
        repairAttempts: 1,
        repaired: true,
        repairedClaims: ["Firma X ma 40% rynku."],
        article: ARTICLE,
      })),
    });

    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result).toMatchObject({
      status: "published",
      repairAttempts: 1,
      repaired: true,
      repairedClaims: ["Firma X ma 40% rynku."],
    });
  });

  it("przenosi statystyki verify z review do wyniku", async () => {
    const verify = { searches: 2, serp: 1, fetches: 1, confirmed: 1, refuted: 0, uncertain: 0 };
    const deps = base({
      review: vi.fn(async () => ({
        status: "published" as const,
        needsHumanCheck: false,
        stage: null,
        issues: [],
        cleanedHtml: ARTICLE.content_html,
        removedInferences: [],
        external: [],
        verify,
        article: ARTICLE,
      })),
    });

    const result = await processArticle(POOL, CANDIDATE, deps);
    expect(result).toMatchObject({ status: "published", verify });
  });

  it("dry-run: published bez media i bez zapisu", async () => {
    const deps = base({ persist: false });
    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result).toMatchObject({ status: "dry_run", wouldBe: "published" });
    expect(deps.media).not.toHaveBeenCalled();
    expect(deps.save).not.toHaveBeenCalled();
    expect(deps.reject).not.toHaveBeenCalled();
  });

  it("dry-run: review=draft bez zapisu", async () => {
    const deps = base({
      persist: false,
      review: vi.fn(async () => ({
        status: "draft" as const,
        needsHumanCheck: true,
        stage: "R3" as const,
        issues: ["uncertain"],
        cleanedHtml: ARTICLE.content_html,
        removedInferences: [],
        external: [],
        article: ARTICLE,
      })),
    });
    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result).toMatchObject({ status: "dry_run", wouldBe: "draft" });
    expect(deps.save).not.toHaveBeenCalled();
  });

  it("dry-run: scrape < 800 nie tworzy rejected w DB", async () => {
    const deps = base({
      persist: false,
      scrape: vi.fn(async (): Promise<ScrapeOutcome> => ({
        status: "rejected",
        sourceUrl: CANDIDATE.sourceUrl,
        title: "Krótki",
        reason: "Tekst zbyt krótki (<800 znaków)",
        charCount: 100,
        text: "krótki",
        fetchedVia: "direct",
      })),
    });
    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result).toMatchObject({ status: "dry_run", wouldBe: "rejected" });
    expect(deps.reject).not.toHaveBeenCalled();
  });

  it("dry-run: błąd Redaktora → wouldBe draft bez zapisu", async () => {
    const deps = base({
      persist: false,
      synthesize: vi.fn(async (): Promise<EditorOutcome> => ({ status: "error", error: "timeout" })),
    });
    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result).toMatchObject({ status: "dry_run", wouldBe: "draft" });
    expect(deps.save).not.toHaveBeenCalled();
  });

  it("dry-run: Bramkarz odrzuca temat bez zapisu rejected", async () => {
    const deps = base({
      persist: false,
      classify: vi.fn(
        async (): Promise<GatekeeperOutcome> => ({
          status: "rejected",
          reason: "Ceny płodów rolnych",
          decision: { is_duplicate: false, is_relevant: false, reason: "Ceny płodów rolnych", category: "Agroenergetyka" },
        })
      ),
    });
    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result).toMatchObject({ status: "dry_run", wouldBe: "rejected", reason: "Ceny płodów rolnych" });
    expect(deps.reject).not.toHaveBeenCalled();
    expect(deps.save).not.toHaveBeenCalled();
    expect(deps.media).not.toHaveBeenCalled();
  });

  it("dry-run: błąd Bramkarza → error bez zapisu", async () => {
    const deps = base({
      persist: false,
      classify: vi.fn(async (): Promise<GatekeeperOutcome> => ({ status: "error", error: "429" })),
    });
    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result).toMatchObject({ status: "error", stage: "gate" });
    expect(deps.save).not.toHaveBeenCalled();
    expect(deps.reject).not.toHaveBeenCalled();
  });

  it("przekazuje research brief do Redaktora i review", async () => {
    const facts = [{ claim: "Rynek dronów wzrósł o 20% w 2025.", url: "https://example.com/raport", source_type: "research" }];
    const deps = base({ research: vi.fn(async () => ({ status: "ok" as const, facts })) });

    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result.status).toBe("published");
    expect(deps.synthesize).toHaveBeenCalledWith(
      expect.objectContaining({ researchBrief: facts, category: "Inteligentne Maszyny i Drony" })
    );
    expect(deps.review).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      expect.objectContaining({ researchBrief: facts })
    );
  });

  it("błąd researchu nie blokuje artykułu (brief pusty)", async () => {
    const deps = base({
      research: vi.fn(async () => ({ status: "error" as const, error: "402" })),
    });

    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result.status).toBe("published");
    expect(deps.synthesize).toHaveBeenCalledWith(expect.objectContaining({ researchBrief: [] }));
  });

  it("błąd researchu w realnym runie wysyła alert, w dry-run nie", async () => {
    const notify = vi.fn(async (_text: string) => true);
    const deps = base({
      research: vi.fn(async () => ({ status: "error" as const, error: "402 insufficient balance" })),
      notify,
    });

    await processArticle(POOL, CANDIDATE, deps);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]?.[0]).toContain("research fallback");

    notify.mockClear();
    await processArticle(POOL, CANDIDATE, { ...deps, persist: false });
    expect(notify).not.toHaveBeenCalled();
  });

  it("research jest wołany po Bramkarzu, przed Redaktorem", async () => {
    const deps = base();
    const order: string[] = [];
    deps.classify = vi.fn(async () => {
      order.push("gate");
      return GATE_OK;
    });
    deps.research = vi.fn(async () => {
      order.push("research");
      return { status: "ok" as const, facts: [] };
    });
    deps.synthesize = vi.fn(async () => {
      order.push("editor");
      return { status: "ok" as const, article: ARTICLE };
    });

    await processArticle(POOL, CANDIDATE, deps);
    expect(order).toEqual(["gate", "research", "editor"]);
  });
});

describe("truncateSourceText", () => {
  const text = (paragraphs: string[], newline = "\n\n"): string => paragraphs.join(newline);

  it("tekst krótszy lub równy limitowi wraca bez zmian", () => {
    const short = "Krótki tekst źródłowy.";
    expect(truncateSourceText(short, 2_000)).toBe(short);
    expect(truncateSourceText("x".repeat(2_000), 2_000)).toHaveLength(2_000);
  });

  it("cina po granicy akapitu, gdy jest w oknie 70% limitu", () => {
    const body = text([`A ${"a".repeat(1_499)}`, `B ${"b".repeat(3_000)}`]);
    const cut = truncateSourceText(body, 2_000);

    expect(cut.endsWith("a")).toBe(true);
    expect(cut).not.toContain("B ");
    expect(cut.length).toBe(1_501);
  });

  it("bez akapitów cina po granicy zdania", () => {
    const body = `${"Zdanie pierwsze. ".repeat(100)}${"x".repeat(2_000)}`;
    const cut = truncateSourceText(body, 2_000);

    expect(cut.endsWith(".")).toBe(true);
    expect(cut.length).toBe(1_699);
    expect(cut).not.toContain(" x");
  });

  it("bez kropek cina po granicy słowa", () => {
    const body = `${"słowo ".repeat(600)}koniec`;
    const cut = truncateSourceText(body, 2_000);

    expect(cut.endsWith("słowo")).toBe(true);
    expect(cut.length).toBeLessThanOrEqual(2_000);
  });

  it("gwarantuje długość >= MIN_TEXT_LENGTH (800) dla capu >= 2000", () => {
    const body = "z".repeat(10_000);
    const cut = truncateSourceText(body, 2_000);

    expect(cut.length).toBeGreaterThanOrEqual(MIN_TEXT_LENGTH);
    expect(cut.length).toBeLessThanOrEqual(2_000);
  });

  it("nie schodzi poniżej 70% capu przy cięciu na granicy", () => {
    const body = `${"a".repeat(1_399)} ${"b".repeat(1_000)}`;
    const cut = truncateSourceText(body, 2_000);

    expect(cut.length).toBeGreaterThanOrEqual(Math.floor(2_000 * 0.7));
  });
});

describe("processArticle — propagacja AppConfig i cap tekstu", () => {
  const CONFIG: AppConfig = {
    DIRECT_DATABASE_URL: "postgres://x",
    GEMINI_API_KEY: "gemini-key",
    GEMINI_LITE_MODEL: "gemini-3.1-flash-lite",
    GEMINI_PRO_MODEL: "gemini-4-hydrogen",
    DECISION_PROVIDER: "deepseek",
    DECISION_MODEL: "deepseek-v4-1-flash-1017",
    LLM_TIMEOUT_MS: 90_000,
    MAX_INPUT_CHARS: 2_000,
    HISTORY_30D_LIMIT: 100,
    SCRAPINGANT_API_KEY: "sa-key",
    DEEPSEEK_API_KEY: "ds-key",
    DEEPSEEK_BASE_URL: "https://api.deepseek.com",
    SEARCH_PROVIDER: "deepseek",
    VERIFY_PROVIDER: "deepseek",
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
    TELEGRAM_BOT_TOKEN: undefined,
    TELEGRAM_CHAT_ID: undefined,
    HEALTHCHECKS_PING_URL: undefined,
    R2_ENDPOINT: "https://r2.example.com",
    R2_BUCKET: "articles",
    R2_ACCESS_KEY_ID: "r2-key",
    R2_SECRET_ACCESS_KEY: "r2-secret",
    R2_PUBLIC_BASE_URL: "https://media.kombain.pl",
  };

  const longText = `${"Akapit o dronach RTK. ".repeat(400)}`;

  function depsFor(config: AppConfig): { deps: PipelineOverrides; texts: { seen: string[] } } {
    const seen: string[] = [];
    const deps = base({
      config,
      scrape: vi.fn(async (): Promise<ScrapeOutcome> => ({
        status: "ok",
        article: {
          sourceUrl: CANDIDATE.sourceUrl,
          title: "Drony RTK",
          text: longText,
          contentHtml: "<p>treść</p>",
          ogImage: "https://cdn.example.com/a.jpg",
          charCount: longText.length,
          fetchedVia: "direct",
        },
      })),
      classify: vi.fn(async (input: { text: string }) => {
        seen.push(input.text);
        return GATE_OK;
      }),
      research: vi.fn(async (input: { text: string }) => {
        seen.push(input.text);
        return { status: "ok" as const, facts: [] };
      }),
      synthesize: vi.fn(async (input: { articleText: string }) => {
        seen.push(input.articleText);
        return { status: "ok" as const, article: ARTICLE };
      }),
      review: vi.fn(async (_article, sourceText: string) => {
        seen.push(sourceText);
        return {
          status: "published" as const,
          needsHumanCheck: false,
          stage: null,
          issues: [],
          cleanedHtml: ARTICLE.content_html,
          removedInferences: [],
          external: [],
          article: ARTICLE,
        };
      }),
    });
    return { deps, texts: { seen } };
  }

  it("classify/research/synthesize/review dostają ten sam przycięty tekst", async () => {
    const { deps, texts } = depsFor(CONFIG);
    const result = await processArticle(POOL, CANDIDATE, deps);

    expect(result.status).toBe("published");
    expect(texts.seen).toHaveLength(4);
    for (const text of texts.seen) {
      expect(text.length).toBeLessThanOrEqual(CONFIG.MAX_INPUT_CHARS);
      expect(text.length).toBeGreaterThanOrEqual(MIN_TEXT_LENGTH);
    }
    expect(new Set(texts.seen).size).toBe(1);
    expect(texts.seen[0]).not.toBe(longText);
  });

  it("przekazuje parametry z AppConfig do Bramkarza, Redaktora i researchu", async () => {
    const { deps } = depsFor(CONFIG);
    await processArticle(POOL, CANDIDATE, deps);

    expect(deps.classify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Drony RTK" }),
      expect.objectContaining({
        provider: "deepseek",
        model: "deepseek-v4-1-flash-1017",
        apiKey: "gemini-key",
        deepSeekApiKey: "ds-key",
        deepSeekBaseUrl: "https://api.deepseek.com",
        timeoutMs: 90_000,
      })
    );
    expect(deps.synthesize).toHaveBeenCalledWith(
      expect.objectContaining({ articleText: expect.any(String) }),
      expect.objectContaining({ model: "gemini-4-hydrogen", apiKey: "gemini-key", timeoutMs: 90_000 })
    );
    expect(deps.research).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        provider: "deepseek",
        decisionProvider: "deepseek",
        deepSeekApiKey: "ds-key",
        scrapingAntKey: "sa-key",
        timeoutMs: 90_000,
      })
    );
  });

  it("przekazuje limit historii, verifyMaxAtoms, repair i konfigurację R2 z AppConfig", async () => {
    const { deps } = depsFor(CONFIG);
    await processArticle(POOL, CANDIDATE, deps);

    expect(deps.history).toHaveBeenCalledWith(POOL, CONFIG.HISTORY_30D_LIMIT);
    expect(deps.media).toHaveBeenCalledWith(
      expect.objectContaining({
        r2: {
          endpoint: CONFIG.R2_ENDPOINT,
          bucket: CONFIG.R2_BUCKET,
          accessKeyId: CONFIG.R2_ACCESS_KEY_ID,
          secretAccessKey: CONFIG.R2_SECRET_ACCESS_KEY,
          publicBaseUrl: CONFIG.R2_PUBLIC_BASE_URL,
        },
      })
    );
    expect(vi.mocked(deps.review!).mock.calls[0]?.[2]).toMatchObject({
      model: "gemini-4-hydrogen",
      judgeModel: "deepseek-v4-1-flash-1017",
      decisionProvider: "deepseek",
      verifyProvider: "deepseek",
      verifyMaxAtoms: CONFIG.VERIFY_MAX_ATOMS,
      maxRepairAttempts: CONFIG.REPAIR_MAX_ATTEMPTS,
      timeoutMs: 90_000,
    });
  });

  it("DECISION_PROVIDER=gemini bierze model decyzyjny z GEMINI_LITE_MODEL (nie z DECISION_MODEL)", async () => {
    const config: AppConfig = { ...CONFIG, DECISION_PROVIDER: "gemini" };
    const { deps } = depsFor(config);
    await processArticle(POOL, CANDIDATE, deps);

    expect(deps.classify).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ provider: "gemini", model: "gemini-3.1-flash-lite" })
    );
    expect(deps.research).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ decisionProvider: "gemini", decisionModel: "gemini-3.1-flash-lite" })
    );
    expect(vi.mocked(deps.review!).mock.calls[0]?.[2]).toMatchObject({
      judgeModel: "gemini-3.1-flash-lite",
      decisionProvider: "gemini",
    });
    for (const call of [
      vi.mocked(deps.classify!).mock.calls[0]?.[1],
      vi.mocked(deps.research!).mock.calls[0]?.[1],
      vi.mocked(deps.review!).mock.calls[0]?.[2],
    ]) {
      expect(call).not.toMatchObject({ model: "deepseek-v4-1-flash-1017" });
      expect(call).not.toMatchObject({ judgeModel: "deepseek-v4-1-flash-1017" });
      expect(call).not.toMatchObject({ decisionModel: "deepseek-v4-1-flash-1017" });
    }
  });

  it("SEARCH_PROVIDER=gemini przekazuje GEMINI_PRO_MODEL jako model researchu", async () => {
    const config: AppConfig = { ...CONFIG, SEARCH_PROVIDER: "gemini" };
    const { deps } = depsFor(config);
    await processArticle(POOL, CANDIDATE, deps);

    expect(deps.research).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ provider: "gemini", geminiModel: "gemini-4-hydrogen" })
    );
  });

  it("przekazuje SCRAPINGANT_API_KEY z config do scrape", async () => {
    const { deps } = depsFor(CONFIG);
    await processArticle(POOL, CANDIDATE, deps);

    expect(deps.scrape).toHaveBeenCalledWith(
      CANDIDATE.sourceUrl,
      expect.objectContaining({ scrapingAntKey: "sa-key", scrapingAntConcurrency: 1 })
    );
  });

  it("przekazuje wspólne htmlProviders do scrape (jeden łańcuch fallbacków na run)", async () => {
    const { deps } = depsFor(CONFIG);
    const providers = [
      { name: "scrapingant", isAvailable: () => true, fetch: async () => ({ status: 200, html: "<html></html>" }) },
    ];

    await processArticle(POOL, CANDIDATE, { ...deps, htmlProviders: providers });

    expect(deps.scrape).toHaveBeenCalledWith(CANDIDATE.sourceUrl, expect.objectContaining({ providers }));
  });

  it("jawne htmlProviders: [] trafia do scrape jako providers: [] (bez fallbacku z env)", async () => {
    const { deps } = depsFor(CONFIG);
    await processArticle(POOL, CANDIDATE, { ...deps, htmlProviders: [] });

    expect(deps.scrape).toHaveBeenCalledWith(CANDIDATE.sourceUrl, expect.objectContaining({ providers: [] }));
  });

  it("bez htmlProviders scrape dostaje tylko klucz i limiter (kompatybilność)", async () => {
    const { deps } = depsFor(CONFIG);
    await processArticle(POOL, CANDIDATE, deps);

    expect(deps.scrape).toHaveBeenCalledWith(
      CANDIDATE.sourceUrl,
      expect.not.objectContaining({ providers: expect.anything() })
    );
  });

  it("bez config nie czyta nowych zmiennych i nie przekazuje deps do LLM", async () => {
    const { deps } = depsFor(CONFIG);
    delete deps.config;
    await processArticle(POOL, CANDIDATE, deps);

    expect(vi.mocked(deps.classify!).mock.calls[0]).toHaveLength(1);
    expect(vi.mocked(deps.synthesize!).mock.calls[0]).toHaveLength(1);
    expect(vi.mocked(deps.research!).mock.calls[0]).toHaveLength(1);
    expect(vi.mocked(deps.media!).mock.calls[0]?.[0]).not.toHaveProperty("r2");
  });
});

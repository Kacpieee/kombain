import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorOut, R2Atom } from "../prompts.js";

const { verifySpy } = vi.hoisted(() => ({ verifySpy: vi.fn() }));

vi.mock("./factcheck.js", () => ({ verifyExternalAtoms: verifySpy }));

import { reviewArticle } from "./review.js";

const MODEL_ENV_KEYS = [
  "DECISION_PROVIDER",
  "DECISION_MODEL",
  "GEMINI_LITE_MODEL",
  "GEMINI_PRO_MODEL",
  "DEEPSEEK_API_KEY",
] as const;

let modelEnvSnapshot: Record<string, string | undefined> = {};

// Snapshot + przywrócenie: testy nie mogą trwale kasować env procesu.
beforeEach(() => {
  modelEnvSnapshot = Object.fromEntries(MODEL_ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of MODEL_ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  for (const [key, value] of Object.entries(modelEnvSnapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});


const ARTICLE: EditorOut = {
  title: "Drony RTK w sadownictwie",
  content_html: "<h2>Wstęp</h2><p>Akapit o dronach.</p><p>Akapit o RTK.</p><h2>Wdrożenie</h2><p>Wnioski.</p>",
  tldr: ["Drony skracają czas oprysku", "RTK daje dokładność", "Mniej środków"],
  tags: ["drony", "rtk"],
  tech_summary: { podmiot: "Firma X", technologia: "drony RTK", cel_wdrozenia: "mniej oprysków" },
  slug: "drony-rtk-w-sadownictwie",
  external_refs: [],
  needs_real_photo: false,
};

const ATOM: R2Atom = { text: "Firma X ma 40% rynku.", type: "external", evidence: "" };

describe("reviewArticle — verifyMaxAtoms", () => {
  it("przekazuje limit atomów z ReviewDeps do FactcheckDeps", async () => {
    verifySpy.mockResolvedValue({
      status: "ok",
      result: {
        results: [
          { claim: ATOM.text, verdict: "confirmed", evidence_url: "https://e.com", reason: "confirmed" },
        ],
      },
      stats: { searches: 1, serp: 0, fetches: 0, confirmed: 1, refuted: 0, uncertain: 0 },
    });

    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [ATOM],
      verifyMaxAtoms: 3,
    });

    expect(result.status).toBe("published");
    expect(verifySpy).toHaveBeenCalledWith([ATOM], expect.objectContaining({ maxAtoms: 3 }));
  });
});

describe("reviewArticle — rozdzielenie generatorów", () => {
  beforeEach(() => {
    verifySpy.mockClear();
  });

  it("R1/R2 dostają Gemini Pro, sędzia R3 model decyzyjny DeepSeek", async () => {
    verifySpy.mockResolvedValue({
      status: "ok",
      result: { results: [{ claim: ATOM.text, verdict: "confirmed", evidence_url: "https://e.com" }] },
      stats: { searches: 1, serp: 0, fetches: 0, confirmed: 1, refuted: 0, uncertain: 0 },
    });
    const judgeGenerate = vi.fn(async () => "{}");

    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [ATOM],
      judgeGenerate,
    });

    expect(result.status).toBe("published");
    expect(verifySpy).toHaveBeenCalledWith(
      [ATOM],
      expect.objectContaining({
        model: "gemini-4-hydrogen",
        judgeGenerate,
      })
    );
  });

  it("jawny judgeModel z ReviewDeps jest przekazywany do sędziego R3", async () => {
    verifySpy.mockResolvedValue({
      status: "ok",
      result: { results: [{ claim: ATOM.text, verdict: "confirmed", evidence_url: "https://e.com" }] },
      stats: { searches: 1, serp: 0, fetches: 0, confirmed: 1, refuted: 0, uncertain: 0 },
    });

    await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [ATOM],
      judgeModel: "deepseek-flash",
    });

    expect(verifySpy).toHaveBeenCalledWith(
      [ATOM],
      expect.objectContaining({ judgeModel: "deepseek-flash" })
    );
  });

  it("bez judgeGenerate sędzia dostaje ten sam generator co R1/R2 (fallback testowy)", async () => {
    verifySpy.mockResolvedValue({
      status: "ok",
      result: { results: [{ claim: ATOM.text, verdict: "confirmed", evidence_url: "https://e.com" }] },
      stats: { searches: 1, serp: 0, fetches: 0, confirmed: 1, refuted: 0, uncertain: 0 },
    });
    const generate = vi.fn(async () => "{}");

    await reviewArticle(ARTICLE, "źródło", {
      generate,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [ATOM],
    });

    const options = verifySpy.mock.calls.at(-1)?.[1] as { generate?: unknown; judgeGenerate?: unknown };
    expect(options.judgeGenerate).toBe(generate);
  });

  it("przekazuje klucze z ReviewDeps do factchecku (timeoutMs zostaje przy generatorach LLM)", async () => {
    verifySpy.mockResolvedValue({
      status: "ok",
      result: { results: [{ claim: ATOM.text, verdict: "confirmed", evidence_url: "https://e.com" }] },
      stats: { searches: 1, serp: 0, fetches: 0, confirmed: 1, refuted: 0, uncertain: 0 },
    });

    await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [ATOM],
      deepSeekApiKey: "ds-key",
      deepSeekBaseUrl: "https://api.example.com",
      scrapingAntKey: "sa-key",
      timeoutMs: 12_345,
      decisionProvider: "deepseek",
      verifyProvider: "deepseek",
    });

    expect(verifySpy).toHaveBeenCalledWith(
      [ATOM],
      expect.objectContaining({
        deepSeekApiKey: "ds-key",
        deepSeekBaseUrl: "https://api.example.com",
        scrapingAntKey: "sa-key",
        decisionProvider: "deepseek",
        provider: "deepseek",
      })
    );

    // LLM_TIMEOUT_MS nie może wyciekać do search/fetch — sprawdza to services/search-timeout.test.ts.
    const passed = verifySpy.mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(passed).not.toHaveProperty("timeoutMs");
  });
});

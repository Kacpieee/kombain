import { beforeEach, describe, expect, it, vi } from "vitest";
import type { R2Atom } from "../prompts.js";
import type { GenerateFn } from "./llm.js";
import type { SearchResult } from "./search/deepseek.js";

const { searchSpy, serpSpy, fetchSpy } = vi.hoisted(() => ({
  searchSpy: vi.fn(),
  serpSpy: vi.fn(),
  fetchSpy: vi.fn(),
}));

vi.mock("./search/deepseek.js", () => ({
  deepseekSearch: searchSpy,
  serpSearch: serpSpy,
  deepseekFetch: fetchSpy,
  SearchConfigError: class SearchConfigError extends Error {},
}));

import { verifyExternalAtoms } from "./factcheck.js";
import { researchTopic } from "./research.js";

const ATOMS: R2Atom[] = [{ text: "Firma X ma 40% rynku.", type: "external", evidence: "" }];

const INPUT = {
  title: "Drony RTK w sadownictwie",
  text: "Długi tekst źródłowy o rynku dronów w 2025 roku.",
  category: "Inteligentne Maszyny i Drony" as const,
};

function searchResult(summary = "Raport potwierdza 40% udziału firmy X."): SearchResult {
  return {
    title: "Raport rynkowy",
    url: "https://example.com/raport",
    snippet: "",
    summary,
    site_name: "example.com",
    authority: 3,
    rerank_score: 2.2,
    date: null,
  };
}

const optionsOf = (spy: typeof searchSpy, call = 0): Record<string, unknown> =>
  (spy.mock.calls[call]?.[1] ?? {}) as Record<string, unknown>;

describe("LLM_TIMEOUT_MS nie nadpisuje krótkich timeoutów search/fetch/SERP", () => {
  beforeEach(() => {
    searchSpy.mockReset();
    serpSpy.mockReset();
    fetchSpy.mockReset();
  });

  it("research: deepseekSearch dostaje klucz i baseUrl, ale nie timeoutMs LLM", async () => {
    searchSpy.mockResolvedValue([searchResult()]);
    const generate = vi.fn(async () =>
      JSON.stringify({ facts: [{ claim: "Rynek dronów wzrósł o 20% w 2025 roku.", source_index: 0 }] })
    ) as unknown as GenerateFn;

    await researchTopic(INPUT, {
      provider: "deepseek",
      deepSeekApiKey: "ds-key",
      deepSeekBaseUrl: "https://api.example.com",
      timeoutMs: 90_000,
      generate,
    });

    const options = optionsOf(searchSpy);
    expect(options).toMatchObject({ apiKey: "ds-key", baseUrl: "https://api.example.com" });
    expect(options).not.toHaveProperty("timeoutMs");
  });

  it("research: fallback SERP dostaje tylko scrapingAntKey (bez timeoutMs LLM)", async () => {
    searchSpy.mockRejectedValue(new Error("402"));
    serpSpy.mockResolvedValue([searchResult()]);
    const generate = vi.fn(async () =>
      JSON.stringify({ facts: [{ claim: "Rynek dronów wzrósł o 20% w 2025 roku.", source_index: 0 }] })
    ) as unknown as GenerateFn;

    await researchTopic(INPUT, {
      provider: "deepseek",
      scrapingAntKey: "sa-key",
      timeoutMs: 90_000,
      search: undefined,
      generate,
    });

    const options = optionsOf(serpSpy);
    expect(options).toMatchObject({ scrapingAntKey: "sa-key" });
    expect(options).not.toHaveProperty("timeoutMs");
  });

  it("R3: deepseekSearch i deepseekFetch nie dostają timeoutMs LLM (sędzia tak)", async () => {
    searchSpy.mockResolvedValue([searchResult("")]);
    fetchSpy.mockResolvedValue("Treść strony potwierdza 40% udziału firmy X.");
    const judge = vi.fn(async () =>
      JSON.stringify({ results: [{ claim: ATOMS[0]!.text, verdict: "confirmed", source_index: 0 }] })
    ) as unknown as GenerateFn;

    const outcome = await verifyExternalAtoms(ATOMS, {
      generate: judge,
      provider: "deepseek",
      deepSeekApiKey: "ds-key",
      deepSeekBaseUrl: "https://api.example.com",
      maxAtoms: 8,
    });

    expect(outcome.status).toBe("ok");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const searchOptions = optionsOf(searchSpy);
    expect(searchOptions).not.toHaveProperty("timeoutMs");
    expect(searchOptions).toMatchObject({ apiKey: "ds-key", baseUrl: "https://api.example.com" });

    const fetchOptions = optionsOf(fetchSpy);
    expect(fetchOptions).not.toHaveProperty("timeoutMs");
    expect(fetchOptions).toMatchObject({ apiKey: "ds-key", baseUrl: "https://api.example.com" });
  });
});

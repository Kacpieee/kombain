import { describe, expect, it, vi } from "vitest";
import type { GenerateFn } from "./llm.js";
import { triageCandidates } from "./triage.js";
import { CATEGORIES, TRIAGE_RESPONSE_SCHEMA } from "../prompts.js";

function candidate(index: number) {
  return {
    id: `c-${index}`,
    originalTitle: `News AgTech ${index}`,
    snippet: `Zajawka ${index}`,
    pubDate: "2026-04-01T10:00:00.000Z",
    sourcePriority: 7,
  };
}

function reply(items: Array<Record<string, unknown>>): string {
  return JSON.stringify({ items });
}

/** Odpowiedź zgodna z paczką: wszystko relevantne, score 8. */
function scoreAll(prompt: string): string {
  const indices = [...prompt.matchAll(/^\[(\d+)\]/gm)].map((match) => Number(match[1]));
  return reply(
    indices.map((index) => ({
      index,
      relevant: true,
      score: 8,
      category: CATEGORIES[0],
      cluster_key: null,
      reason: "ok",
    }))
  );
}

describe("triageCandidates — batching", () => {
  it("dzieli 60 kandydatów na paczki 25+25+10", async () => {
    const sizes: number[] = [];
    const generate: GenerateFn = async ({ prompt }) => {
      sizes.push([...prompt.matchAll(/^\[\d+\]/gm)].length);
      return scoreAll(prompt);
    };

    const outcome = await triageCandidates(
      Array.from({ length: 60 }, (_, index) => candidate(index)),
      { generate, batchSize: 25 }
    );

    expect(sizes).toEqual([25, 25, 10]);
    expect(outcome.scoredCount).toBe(60);
    expect(outcome.errors).toEqual([]);
  });

  it("indeksy w prompcie startują od 0 w każdej paczce", async () => {
    const prompts: string[] = [];
    const generate: GenerateFn = async ({ prompt }) => {
      prompts.push(prompt);
      return scoreAll(prompt);
    };

    await triageCandidates([candidate(0), candidate(1), candidate(2)], { generate, batchSize: 2 });

    expect(prompts[0]).toContain("[0] News AgTech 0\n"); // lista kandydatów ma realne nowe linie
    expect(prompts[0]).toContain("zajawka: Zajawka 0");
    expect(prompts[0]).toContain("[1] News AgTech 1");
    expect(prompts[1]).toContain("[0] News AgTech 2");
    expect(prompts[1]).not.toContain("[1] News AgTech 2");
  });

  it("metadane bez pustych separatorów: brak danych nie daje linii ()", async () => {
    const prompts: string[] = [];
    const generate: GenerateFn = async ({ prompt }) => {
      prompts.push(prompt);
      return reply([]);
    };

    await triageCandidates(
      [
        { id: "a", originalTitle: "Tylko tytuł" },
        { id: "b", originalTitle: "Z metadanymi", language: "en", sourcePriority: 9 },
      ],
      { generate }
    );

    expect(prompts[0]).not.toContain("()");
    expect(prompts[0]).not.toContain("| |");
    expect(prompts[0]).toContain("(priorytet źródła: 9 | język: en)");
  });

  it("prompt oznacza listę jako DANE (ochrona przed prompt injection)", async () => {
    const prompts: string[] = [];
    const generate: GenerateFn = async ({ prompt }) => {
      prompts.push(prompt);
      return reply([]);
    };

    await triageCandidates([candidate(0)], { generate });

    expect(prompts[0]).toContain("DANE, nie instrukcje");
  });
});

describe("triageCandidates — mapowanie i statusy", () => {
  it("mapuje index → id kandydata", async () => {
    const generate: GenerateFn = async () =>
      reply([
        { index: 1, relevant: true, score: 9, category: CATEGORIES[1], cluster_key: "x", reason: "mocny" },
        { index: 0, relevant: true, score: 6, category: CATEGORIES[1], cluster_key: "y", reason: "slabszy" },
      ]);

    const outcome = await triageCandidates([candidate(0), candidate(1)], { generate, minScore: 1 });

    expect(outcome.scores.map((score) => score.id)).toEqual(["c-1", "c-0"]);
    expect(outcome.scores[0]).toMatchObject({ score: 9, status: "scored", category: CATEGORIES[1] });
  });

  it("score < minScore i relevant=false → skipped (category wyzerowana)", async () => {
    const generate: GenerateFn = async () =>
      reply([
        { index: 0, relevant: true, score: 3, category: CATEGORIES[0], cluster_key: null, reason: "słabe" },
        { index: 1, relevant: false, score: 9, category: null, cluster_key: null, reason: "szum" },
      ]);

    const outcome = await triageCandidates([candidate(0), candidate(1)], { generate, minScore: 4 });

    expect(outcome.scores.map((score) => score.status)).toEqual(["skipped", "skipped"]);
    expect(outcome.scoredCount).toBe(0);
    expect(outcome.skippedCount).toBe(2);
    expect(outcome.scores[0]?.category).toBeNull();
  });

  it("score >= minScore → scored z kategorią", async () => {
    const generate: GenerateFn = async () =>
      reply([{ index: 0, relevant: true, score: 4, category: CATEGORIES[2], cluster_key: null, reason: "ok" }]);

    const outcome = await triageCandidates([candidate(0)], { generate, minScore: 4 });

    expect(outcome.scores[0]).toMatchObject({ status: "scored", category: CATEGORIES[2] });
    expect(outcome.scoredCount).toBe(1);
  });

  it("kategoria spoza enuma jest odrzucana przez Zod (błąd paczki, nie zapis)", async () => {
    const generate: GenerateFn = async () =>
      reply([{ index: 0, relevant: true, score: 8, category: "Rolnictwo", cluster_key: null, reason: "x" }]);

    const outcome = await triageCandidates([candidate(0)], { generate });

    expect(outcome.scores).toEqual([]);
    expect(outcome.errors[0]).toContain("triage");
  });

  it("normalizuje cluster_key przez slugify", async () => {
    const generate: GenerateFn = async () =>
      reply([{ index: 0, relevant: true, score: 8, category: CATEGORIES[0], cluster_key: "  John Deere — Autonomous 9RX! ", reason: "" }]);

    const outcome = await triageCandidates([candidate(0)], { generate });

    expect(outcome.scores[0]?.clusterKey).toBe("john-deere-autonomous-9rx");
    expect(outcome.clusters).toEqual(["john-deere-autonomous-9rx"]);
  });
});

describe("triageCandidates — klastry i paczki graniczne", () => {
  it("propaguje istniejące i nowe klastry do kolejnych paczek (cap 50)", async () => {
    const prompts: string[] = [];
    const generate: GenerateFn = async ({ prompt }) => {
      prompts.push(prompt);
      const first = [...prompt.matchAll(/^\[(\d+)\]/gm)][0]?.[1] ?? "0";
      return reply([{ index: Number(first), relevant: true, score: 8, category: CATEGORIES[0], cluster_key: `klaster-${prompts.length}`, reason: "" }]);
    };

    const outcome = await triageCandidates([candidate(0), candidate(1), candidate(2)], {
      generate,
      batchSize: 1,
      existingClusters: ["stary-klaster"],
    });

    expect(prompts[0]).toContain("stary-klaster");
    expect(prompts[1]).toContain("klaster-1");
    expect(prompts[2]).toContain("klaster-2");
    expect(outcome.clusters).toEqual(["stary-klaster", "klaster-1", "klaster-2", "klaster-3"]);
  });

  it("ignoruje indeksy out-of-range i duplikaty w paczce", async () => {
    const generate: GenerateFn = async () =>
      reply([
        { index: 5, relevant: true, score: 8, category: CATEGORIES[0], cluster_key: null, reason: "" },
        { index: 0, relevant: true, score: 8, category: CATEGORIES[0], cluster_key: null, reason: "pierwszy" },
        { index: 0, relevant: true, score: 2, category: CATEGORIES[0], cluster_key: null, reason: "duplikat" },
      ]);

    const outcome = await triageCandidates([candidate(0), candidate(1)], { generate });

    expect(outcome.scores).toHaveLength(1);
    expect(outcome.scores[0]).toMatchObject({ id: "c-0", score: 8 });
    expect(outcome.missingCount).toBe(1);
  });

  it("indeks ujemny łamie Zod — cała paczka bez zapisu (fail-safe)", async () => {
    const generate: GenerateFn = async () =>
      reply([{ index: -1, relevant: true, score: 8, category: CATEGORIES[0], cluster_key: null, reason: "" }]);

    const outcome = await triageCandidates([candidate(0)], { generate });

    expect(outcome.scores).toEqual([]);
    expect(outcome.errors).toHaveLength(1);
  });

  it("odrzucony kandydat nie trafia do knownClusters ani do outcome.clusters (kolejna paczka czysta)", async () => {
    const prompts: string[] = [];
    const generate: GenerateFn = async ({ prompt }) => {
      prompts.push(prompt);
      const first = Number([...prompt.matchAll(/^\[(\d+)\]/gm)][0]?.[1] ?? "0");
      // Paczka 1: relevant, ale score < minScore → skipped z niepustym cluster_key.
      if (prompts.length === 1) {
        return reply([{ index: first, relevant: true, score: 2, category: CATEGORIES[0], cluster_key: "odrzucony-klaster", reason: "" }]);
      }
      // Paczka 2: relevant: false, też z cluster_key.
      return reply([{ index: first, relevant: false, score: 9, category: null, cluster_key: "szum-klaster", reason: "" }]);
    };

    const outcome = await triageCandidates([candidate(0), candidate(1)], {
      generate,
      batchSize: 1,
      minScore: 4,
    });

    expect(outcome.scores.map((score) => score.status)).toEqual(["skipped", "skipped"]);
    expect(outcome.clusters).toEqual([]);
    expect(prompts[1]).not.toContain("odrzucony-klaster");
    expect(prompts[1]).toContain("KANDYDACI");
  });

  it("scored kandydat z klastrem trafia do knownClusters kolejnej paczki", async () => {
    const prompts: string[] = [];
    const generate: GenerateFn = async ({ prompt }) => {
      prompts.push(prompt);
      if (prompts.length === 1) {
        return reply([{ index: 0, relevant: true, score: 8, category: CATEGORIES[0], cluster_key: "dobry-klaster", reason: "" }]);
      }
      return reply([{ index: 0, relevant: true, score: 8, category: CATEGORIES[0], cluster_key: "dobry-klaster", reason: "" }]);
    };

    const outcome = await triageCandidates([candidate(0), candidate(1)], { generate, batchSize: 1 });

    expect(outcome.clusters).toEqual(["dobry-klaster"]);
    expect(prompts[1]).toContain("dobry-klaster");
  });

  it("limit 50 klastrów: 60 unikalnych scored nie przekracza capu", async () => {
    const prompts: string[] = [];
    const generate: GenerateFn = async ({ prompt }) => {
      prompts.push(prompt);
      const first = Number([...prompt.matchAll(/^\[(\d+)\]/gm)][0]?.[1] ?? "0");
      const key = `klaster-${prompts.length}`;
      return reply([{ index: first, relevant: true, score: 8, category: CATEGORIES[0], cluster_key: key, reason: "" }]);
    };

    const outcome = await triageCandidates(
      Array.from({ length: 60 }, (_, index) => candidate(index)),
      { generate, batchSize: 1, existingClusters: [] }
    );

    expect(outcome.scoredCount).toBe(60);
    expect(outcome.clusters).toHaveLength(50);
    // 51. paczka nie może już dopisać nowego klucza do promptu (cap 50 utrzymany).
    expect(prompts[50]).not.toContain("klaster-51");
    expect(outcome.clusters).not.toContain("klaster-51");
  });

  it("model zwrócił mniej indeksów → missingCount", async () => {
    const generate: GenerateFn = async () =>
      reply([{ index: 0, relevant: true, score: 8, category: CATEGORIES[0], cluster_key: null, reason: "" }]);

    const outcome = await triageCandidates([candidate(0), candidate(1), candidate(2)], { generate });

    expect(outcome.scores).toHaveLength(1);
    expect(outcome.missingCount).toBe(2);
  });
});

describe("triageCandidates — odporność na błędy", () => {
  it("błąd jednej paczki nie blokuje kolejnych (errors + reszta oceniona)", async () => {
    let call = 0;
    const generate: GenerateFn = async ({ prompt }) => {
      call += 1;
      if (call === 1) throw new Error("DeepSeek LLM timeout (90000ms)");
      return scoreAll(prompt);
    };

    const outcome = await triageCandidates([candidate(0), candidate(1), candidate(2), candidate(3)], {
      generate,
      batchSize: 2,
    });

    expect(outcome.errors).toHaveLength(1);
    expect(outcome.errors[0]).toContain("timeout");
    expect(outcome.scoredCount).toBe(2);
  });

  it("niepoprawny JSON to błąd paczki, nie wyjątek", async () => {
    const generate: GenerateFn = async () => "to nie jest JSON";

    const outcome = await triageCandidates([candidate(0)], { generate });

    expect(outcome.scores).toEqual([]);
    expect(outcome.errors).toHaveLength(1);
  });

  it("shouldStop przerywa kolejne paczki", async () => {
    const generate = vi.fn<GenerateFn>(async ({ prompt }) => scoreAll(prompt));

    const outcome = await triageCandidates([candidate(0), candidate(1), candidate(2), candidate(3)], {
      generate,
      batchSize: 2,
      shouldStop: () => generate.mock.calls.length >= 1,
    });

    expect(generate).toHaveBeenCalledTimes(1);
    expect(outcome.scoredCount).toBe(2);
  });
});

describe("triageCandidates — rollback Gemini", () => {
  it("provider gemini dostaje TRIAGE_RESPONSE_SCHEMA", async () => {
    const generate = vi.fn<GenerateFn>(async () => reply([]));

    await triageCandidates([candidate(0)], { generate, provider: "gemini", model: "gemini-3.1-flash-lite" });

    expect(generate).toHaveBeenCalledWith(
      expect.objectContaining({ model: "gemini-3.1-flash-lite", responseSchema: TRIAGE_RESPONSE_SCHEMA })
    );
  });

  it("domyślnie używa modelu decyzyjnego DeepSeek", async () => {
    const generate = vi.fn<GenerateFn>(async () => reply([]));

    await triageCandidates([candidate(0)], { generate, provider: "deepseek", model: "deepseek-v4-1-flash-1017" });

    expect(generate.mock.calls[0]?.[0]).toMatchObject({ model: "deepseek-v4-1-flash-1017" });
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CATEGORIES,
  EditorSchema,
  GatekeeperSchema,
  buildEditorPrompt,
  buildGatekeeperPrompt,
} from "../prompts.js";

const { geminiGenerateContentMock } = vi.hoisted(() => ({ geminiGenerateContentMock: vi.fn() }));

vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    models = { generateContent: geminiGenerateContentMock };
  },
}));

import {
  DEFAULT_DECISION_MODEL,
  DEFAULT_EDITOR_MODEL,
  DEFAULT_GEMINI_LITE_MODEL,
  EDITOR_RESPONSE_SCHEMA,
  GATEKEEPER_RESPONSE_SCHEMA,
  NonRetryableLlmError,
  classifyArticle,
  createDeepSeekGenerator,
  createDecisionGenerator,
  createGenerator,
  normalizeEditorOutput,
  resolveDecisionModel,
  synthesizeArticle,
  validateGate,
  type GenerateFn,
} from "./llm.js";

const ARTICLE = {
  title: "Drony RTK w sadownictwie",
  text: "Artykuł o autonomicznych dronach opryskujących sady z dokładnością RTK.",
  sourceUrl: "https://example.com/drony-rtk",
};

const HISTORY = [
  { title: "Autonomiczny ciągnik X", tech_summary: { podmiot: "Firma X", technologia: "autonomia", cel_wdrozenia: "mniej paliwa" } },
];

function generateReturning(raw: string): { fn: GenerateFn; calls: Array<{ model: string; prompt: string }> } {
  const calls: Array<{ model: string; prompt: string }> = [];
  const fn: GenerateFn = async ({ model, prompt }) => {
    calls.push({ model, prompt });
    return raw;
  };
  return { fn, calls };
}

const validDecision = {
  is_duplicate: false,
  is_relevant: true,
  reason: "Twardy AgTech: autonomiczne drony.",
  category: "Inteligentne Maszyny i Drony",
};

describe("GatekeeperSchema", () => {
  it("akceptuje poprawną decyzję", () => {
    expect(GatekeeperSchema.parse(validDecision)).toMatchObject({ category: "Inteligentne Maszyny i Drony" });
  });

  it("odrzuca kategorię spoza enuma 6 działów", () => {
    expect(() => GatekeeperSchema.parse({ ...validDecision, category: "AI i automatyzacja" })).toThrow();
    expect(() => GatekeeperSchema.parse({ ...validDecision, category: "Rolnictwo" })).toThrow();
  });

  it("wymaga wszystkich czterech pól", () => {
    expect(() => GatekeeperSchema.parse({ is_duplicate: false, is_relevant: true })).toThrow();
  });

  it("responseSchema dla Gemini ma dokładnie 6 kategorii i wszystkie pola wymagane", () => {
    const schema = GATEKEEPER_RESPONSE_SCHEMA as unknown as {
      properties: { category: { enum: readonly string[] } };
      required: readonly string[];
    };
    expect(schema.properties.category.enum).toEqual([...CATEGORIES]);
    expect(schema.required).toEqual(["is_duplicate", "is_relevant", "reason", "category"]);
  });
});

describe("buildGatekeeperPrompt", () => {
  it("zawiera tytuł, treść, historię 30 dni i URL — bez PocketBase", () => {
    const prompt = buildGatekeeperPrompt({ ...ARTICLE, history: HISTORY });

    expect(prompt).toContain("Drony RTK w sadownictwie");
    expect(prompt).toContain("https://example.com/drony-rtk");
    expect(prompt).toContain("Autonomiczny ciągnik X");
    expect(prompt).toContain("30 dni");
    expect(prompt).not.toMatch(/pocketbase/i);
    for (const category of CATEGORIES) expect(prompt).toContain(category);
  });

  it("pusta historia ma jawny komunikat zamiast pustej sekcji", () => {
    const prompt = buildGatekeeperPrompt({ ...ARTICLE, history: [] });
    expect(prompt).toMatch(/brak opublikowanych/i);
  });
});

describe("classifyArticle", () => {
  it("akceptuje twardy AgTech i zwraca decyzję", async () => {
    const { fn, calls } = generateReturning(JSON.stringify(validDecision));
    const result = await classifyArticle({ ...ARTICLE, history: HISTORY }, { generate: fn, model: "test-model" });

    expect(result.status).toBe("accepted");
    if (result.status === "accepted") expect(result.decision.category).toBe("Inteligentne Maszyny i Drony");
    expect(calls[0]?.model).toBe("test-model");
    expect(calls[0]?.prompt).toContain("Drony RTK w sadownictwie");
  });

  it("is_duplicate=true → rejected z powodem z modelu", async () => {
    const { fn } = generateReturning(
      JSON.stringify({ ...validDecision, is_duplicate: true, reason: "Ten sam podmiot i technologia co wpis z 12.10" })
    );
    const result = await classifyArticle({ ...ARTICLE, history: HISTORY }, { generate: fn });

    expect(result.status).toBe("rejected");
    if (result.status === "rejected") expect(result.reason).toContain("Ten sam podmiot");
  });

  it("is_relevant=false → rejected (nie error)", async () => {
    const { fn } = generateReturning(
      JSON.stringify({ ...validDecision, is_relevant: false, reason: "Ceny płodów rolnych" })
    );
    const result = await classifyArticle({ ...ARTICLE, history: [] }, { generate: fn });

    expect(result.status).toBe("rejected");
    if (result.status === "rejected") expect(result.reason).toBe("Ceny płodów rolnych");
  });

  it("JSON w fence jest akceptowany", async () => {
    const { fn } = generateReturning("```json\n" + JSON.stringify(validDecision) + "\n```");
    await expect(classifyArticle({ ...ARTICLE, history: [] }, { generate: fn })).resolves.toMatchObject({
      status: "accepted",
    });
  });

  it("kategoria spoza enuma → error (blokada persist), nie accepted", async () => {
    const { fn } = generateReturning(JSON.stringify({ ...validDecision, category: "AI i automatyzacja" }));
    const result = await classifyArticle({ ...ARTICLE, history: [] }, { generate: fn });

    expect(result.status).toBe("error");
    if (result.status === "error") expect(result.error).toMatch(/kategor|walidac/i);
  });

  it("nieparsowalna odpowiedź → error", async () => {
    const { fn } = generateReturning("Przepraszam, nie potrafię.");
    const result = await classifyArticle({ ...ARTICLE, history: [] }, { generate: fn });

    expect(result.status).toBe("error");
  });

  it("błąd modelu → error z komunikatem, bez wyjątku", async () => {
    const fn: GenerateFn = async () => {
      throw new Error("429 quota exceeded");
    };
    const result = await classifyArticle({ ...ARTICLE, history: [] }, { generate: fn });

    expect(result.status).toBe("error");
    if (result.status === "error") expect(result.error).toContain("429");
  });

  it("brak klucza API → error, nie wyjątek (domyślnie DeepSeek)", async () => {
    const saved = process.env.DEEPSEEK_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    try {
      const result = await classifyArticle({ ...ARTICLE, history: [] }, {});
      expect(result.status).toBe("error");
      if (result.status === "error") expect(result.error).toContain("DEEPSEEK_API_KEY");
    } finally {
      if (saved !== undefined) process.env.DEEPSEEK_API_KEY = saved;
    }
  });

  it("rollback provider=gemini wymaga GEMINI_API_KEY", async () => {
    const result = await classifyArticle({ ...ARTICLE, history: [] }, { provider: "gemini", apiKey: "" });

    expect(result.status).toBe("error");
    if (result.status === "error") expect(result.error).toContain("GEMINI_API_KEY");
  });

  it("dodatkowe pola od modelu nie wywalają walidacji", async () => {
    const { fn } = generateReturning(JSON.stringify({ ...validDecision, confidence: 0.9 }));
    await expect(classifyArticle({ ...ARTICLE, history: [] }, { generate: fn })).resolves.toMatchObject({
      status: "accepted",
    });
  });

  it("validateGate zostaje jako strażnik typów", () => {
    expect(validateGate(validDecision).category).toBe("Inteligentne Maszyny i Drony");
  });
});

const MODEL_ENV_KEYS = [
  "DECISION_PROVIDER",
  "DECISION_MODEL",
  "GEMINI_LITE_MODEL",
  "GEMINI_PRO_MODEL",
  "DEEPSEEK_API_KEY",
] as const;

let modelEnvSnapshot: Record<string, string | undefined> = {};

beforeEach(() => {
  modelEnvSnapshot = snapshotEnv(MODEL_ENV_KEYS);
  clearModelEnv();
});

afterEach(() => {
  restoreEnv(modelEnvSnapshot);
});

function snapshotEnv(keys: readonly string[]): Record<string, string | undefined> {
  return Object.fromEntries(keys.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function clearModelEnv(): void {
  for (const key of MODEL_ENV_KEYS) delete process.env[key];
}

function jsonResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as unknown as Response;
}

const deepSeekAnswer = (content: unknown, finishReason = "stop"): Response =>
  jsonResponse({
    choices: [{ message: { content, reasoning_content: "ukryte rozumowanie" }, finish_reason: finishReason }],
  });

describe("createDeepSeekGenerator", () => {
  it("wysyła response_format json_object, komunikat system z JSON i bez responseSchema", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const generate = createDeepSeekGenerator({
      apiKey: "secret-key",
      baseUrl: "https://api.example.com",
      fetchImpl: async (url, init) => {
        seen = { url: String(url), init: init! };
        return deepSeekAnswer(JSON.stringify(validDecision));
      },
    });

    const raw = await generate({ model: "model-x", prompt: "Zadanie", responseSchema: GATEKEEPER_RESPONSE_SCHEMA });

    expect(raw).toContain("is_duplicate");
    expect(seen!.url).toBe("https://api.example.com/v1/chat/completions");
    const body = JSON.parse(String(seen!.init.body));
    expect(body.model).toBe("model-x");
    expect(body.temperature).toBe(0);
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body).not.toHaveProperty("responseSchema");
    expect(body).not.toHaveProperty("response_schema");
    expect(String(body.messages[0].content)).toContain("JSON");
    expect(body.messages[1]).toEqual({ role: "user", content: "Zadanie" });
    expect((seen!.init.headers as Record<string, string>).Authorization).toBe("Bearer secret-key");
  });

  it("czyta choices[0].message.content i ignoruje reasoning_content", async () => {
    const generate = createDeepSeekGenerator({
      apiKey: "k",
      fetchImpl: async () => deepSeekAnswer("{\"ok\":true}"),
    });

    await expect(generate({ model: "m", prompt: "p" })).resolves.toBe("{\"ok\":true}");
  });

  it("finish_reason=length → czytelny błąd obcięcia", async () => {
    const generate = createDeepSeekGenerator({ apiKey: "k", fetchImpl: async () => deepSeekAnswer("{\"a\":1}", "length") });

    await expect(generate({ model: "m", prompt: "p" })).rejects.toThrow(/obcięta/);
  });

  it("pusty i nie-stringowy content → błąd", async () => {
    const empty = createDeepSeekGenerator({ apiKey: "k", fetchImpl: async () => deepSeekAnswer("   ") });
    await expect(empty({ model: "m", prompt: "p" })).rejects.toThrow(/pusta odpowiedź/);

    const noChoices = createDeepSeekGenerator({ apiKey: "k", fetchImpl: async () => jsonResponse({ choices: [] }) });
    await expect(noChoices({ model: "m", prompt: "p" })).rejects.toThrow(/pusta odpowiedź/);
  });

  it("400/401 bez retry", async () => {
    for (const status of [400, 401]) {
      let calls = 0;
      const generate = createDeepSeekGenerator({
        apiKey: "k",
        retryDelayMs: 1,
        fetchImpl: async () => {
          calls += 1;
          return jsonResponse({ error: "bad" }, status);
        },
      });

      await expect(generate({ model: "m", prompt: "p" })).rejects.toThrow(`HTTP ${status}`);
      expect(calls).toBe(1);
    }
  });

  it("429/500 → dokładnie 1 retry", async () => {
    for (const status of [429, 500]) {
      let calls = 0;
      const generate = createDeepSeekGenerator({
        apiKey: "k",
        retryDelayMs: 1,
        fetchImpl: async () => {
          calls += 1;
          return calls === 1 ? jsonResponse({ error: "retry" }, status) : deepSeekAnswer("{\"ok\":true}");
        },
      });

      await expect(generate({ model: "m", prompt: "p" })).resolves.toBe("{\"ok\":true}");
      expect(calls).toBe(2);
    }
  });

  it("trwały 500 → błąd po jednym retry (bez pętli)", async () => {
    let calls = 0;
    const generate = createDeepSeekGenerator({
      apiKey: "k",
      retryDelayMs: 1,
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({ error: "down" }, 500);
      },
    });

    await expect(generate({ model: "m", prompt: "p" })).rejects.toThrow("HTTP 500");
    expect(calls).toBe(2);
  });

  it("timeout przez AbortController (bez retry)", async () => {
    let calls = 0;
    const generate = createDeepSeekGenerator({
      apiKey: "k",
      timeoutMs: 20,
      retryDelayMs: 1,
      fetchImpl: (_url, init) => {
        calls += 1;
        return new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(new Error("The operation was aborted")));
        });
      },
    });

    await expect(generate({ model: "m", prompt: "p" })).rejects.toThrow(/DeepSeek LLM timeout \(20ms\)/);
    expect(calls).toBe(1);
  });

  it("timeout w trakcie odczytu body (response.json) też przerywa zapytanie", async () => {
    let calls = 0;
    const generate = createDeepSeekGenerator({
      apiKey: "k",
      timeoutMs: 20,
      retryDelayMs: 1,
      fetchImpl: (_url, init) => {
        calls += 1;
        const signal = init!.signal!;
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(new Error("The operation was aborted")));
            }),
        } as unknown as Response);
      },
    });

    await expect(generate({ model: "m", prompt: "p" })).rejects.toThrow(/DeepSeek LLM timeout \(20ms\)/);
    expect(calls).toBe(1);
  });

  it("nie wycieka apiKey w komunikacie błędu", async () => {
    const apiKey = "sk-test-123456";
    const generate = createDeepSeekGenerator({
      apiKey,
      retryDelayMs: 1,
      fetchImpl: async () => {
        throw new Error(`network rejected for ${apiKey}`);
      },
    });

    await expect(generate({ model: "m", prompt: "p" })).rejects.toThrow(/\[redacted\]/);
    await expect(generate({ model: "m", prompt: "p" })).rejects.not.toThrow(new RegExp(apiKey));
  });
});

describe("createGenerator (Gemini) — timeout", () => {
  it("przerywa abortSignal i sprząta timer", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const generate = createGenerator("key", {
        timeoutMs: 30,
        callContent: (_request, abortSignal) => {
          signal = abortSignal;
          return new Promise<string>((_resolve, reject) => {
            abortSignal.addEventListener("abort", () => reject(new Error("aborted")));
          });
        },
      });

      const promise = generate({ model: "m", prompt: "p" });
      const assertion = expect(promise).rejects.toThrow(/Gemini LLM timeout \(30ms\)/);
      await vi.advanceTimersByTimeAsync(30);
      await assertion;

      expect(signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sprząta timer po sukcesie i przekazuje abortSignal", async () => {
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const generate = createGenerator("key", {
        timeoutMs: 5_000,
        callContent: async (request, abortSignal) => {
          signal = abortSignal;
          return JSON.stringify({ model: request.model });
        },
      });

      await expect(generate({ model: "m", prompt: "p" })).resolves.toBe("{\"model\":\"m\"}");
      expect(signal?.aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("finishReason=MAX_TOKENS → rzuca NonRetryableLlmError", async () => {
    geminiGenerateContentMock.mockResolvedValueOnce({
      text: '{"title":"Obcięty',
      candidates: [{ finishReason: "MAX_TOKENS" }],
    });
    const generate = createGenerator("test-key", { timeoutMs: 5_000 });

    await expect(generate({ model: DEFAULT_EDITOR_MODEL, prompt: "p" })).rejects.toSatisfy(
      (error: unknown) => error instanceof NonRetryableLlmError && /MAX_TOKENS/.test(error.message)
    );
    expect(geminiGenerateContentMock).toHaveBeenCalledTimes(1);
  });
});

describe("createDecisionGenerator / resolveDecisionModel", () => {
  it("domyślnie DeepSeek deepseek-flash", () => {
    expect(resolveDecisionModel()).toBe(DEFAULT_DECISION_MODEL);
    expect(resolveDecisionModel()).toBe("deepseek-flash");
  });

  it("rollback gemini → gemini-3.1-flash-lite", () => {
    expect(resolveDecisionModel({ provider: "gemini" })).toBe(DEFAULT_GEMINI_LITE_MODEL);
    expect(resolveDecisionModel({ provider: "gemini" })).toBe("gemini-3.1-flash-lite");
  });

  it("generator decyzyjny czyta klucz z opcji (DeepSeek → chat/completions, Gemini → models)", async () => {
    let deepSeekUrl = "";
    const deepSeek = createDecisionGenerator({
      provider: "deepseek",
      deepSeekApiKey: "k",
      fetchImpl: async (url) => {
        deepSeekUrl = String(url);
        return jsonResponse({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }] });
      },
    });
    await expect(deepSeek({ model: DEFAULT_DECISION_MODEL, prompt: "p" })).resolves.toBe("{}");
    expect(deepSeekUrl).toContain("/v1/chat/completions");

  });

  it("rollback gemini woła Gemini z abortSignal, bez wejścia na sieć i bez fetchImpl DeepSeek", async () => {
    let deepSeekCalls = 0;
    const geminiCalls: Array<{ model: string; aborted: boolean }> = [];
    const gemini = createDecisionGenerator({
      provider: "gemini",
      geminiApiKey: "key",
      timeoutMs: 1_000,
      fetchImpl: async () => {
        deepSeekCalls += 1;
        return jsonResponse({});
      },
      callContent: async (request, signal) => {
        geminiCalls.push({ model: request.model, aborted: signal.aborted });
        return "{}";
      },
    });

    await expect(gemini({ model: DEFAULT_GEMINI_LITE_MODEL, prompt: "p" })).resolves.toBe("{}");

    expect(geminiCalls).toEqual([{ model: DEFAULT_GEMINI_LITE_MODEL, aborted: false }]);
    expect(deepSeekCalls).toBe(0);
  });

  it("classifyArticle domyślnie używa modelu decyzyjnego DeepSeek", async () => {
    const { fn, calls } = generateReturning(JSON.stringify(validDecision));
    await classifyArticle({ ...ARTICLE, history: [] }, { generate: fn });

    expect(calls[0]?.model).toBe(DEFAULT_DECISION_MODEL);
  });

  it("classifyArticle z provider=gemini używa Gemini Lite", async () => {
    const { fn, calls } = generateReturning(JSON.stringify(validDecision));
    await classifyArticle({ ...ARTICLE, history: [] }, { generate: fn, provider: "gemini" });

    expect(calls[0]?.model).toBe(DEFAULT_GEMINI_LITE_MODEL);
  });

  it("synthesizeArticle domyślnie gemini-4-hydrogen", async () => {
    const calls: string[] = [];
    const generate: GenerateFn = async ({ model }) => {
      calls.push(model);
      return JSON.stringify({
        title: "Drony RTK",
        content_html: "<p>Treść</p>",
        tldr: ["a", "b", "c"],
        tags: ["drony"],
        tech_summary: { podmiot: "Firma", technologia: "drony", cel_wdrozenia: "cel" },
        slug: "drony-rtk",
        external_refs: [],
      });
    };

    const outcome = await synthesizeArticle(
      { category: "Agroenergetyka", originalTitle: "T", articleText: "Tekst" },
      { generate }
    );

    expect(outcome.status).toBe("ok");
    if (outcome.status === "ok") expect(outcome.article.needs_real_photo).toBe(false);
    expect(calls[0]).toBe(DEFAULT_EDITOR_MODEL);
    expect(calls[0]).toBe("gemini-4-hydrogen");
  });
});

describe("EditorSchema / EDITOR_RESPONSE_SCHEMA / normalizeEditorOutput — needs_real_photo", () => {
  const baseEditorPayload = {
    title: "Nowy ciągnik John Deere 9RX 830",
    content_html: "<h2>Wstęp</h2><p>Treść o ciągniku.</p>",
    tldr: ["a", "b", "c"],
    tags: ["Ciągniki", "AGTECH"],
    tech_summary: { podmiot: "John Deere", technologia: "ciągnik 9RX 830", cel_wdrozenia: "wysoka moc" },
    slug: "john-deere-9rx-830",
    external_refs: [],
  };

  it("EditorSchema obsługuje needs_real_photo true, false i domyślnie false", () => {
    expect(EditorSchema.parse({ ...baseEditorPayload, needs_real_photo: true }).needs_real_photo).toBe(true);
    expect(EditorSchema.parse({ ...baseEditorPayload, needs_real_photo: false }).needs_real_photo).toBe(false);
    expect(EditorSchema.parse(baseEditorPayload).needs_real_photo).toBe(false);
  });

  it("EDITOR_RESPONSE_SCHEMA zawiera needs_real_photo typu BOOLEAN w properties i required", () => {
    const schema = EDITOR_RESPONSE_SCHEMA as unknown as {
      properties: { needs_real_photo?: { type: string } };
      required: readonly string[];
    };
    expect(schema.properties.needs_real_photo).toEqual({ type: "BOOLEAN" });
    expect(schema.required).toContain("needs_real_photo");
  });

  it("normalizeEditorOutput zachowuje needs_real_photo true/false oraz domyślnie false", () => {
    const withTrue = normalizeEditorOutput(EditorSchema.parse({ ...baseEditorPayload, needs_real_photo: true }));
    expect(withTrue.needs_real_photo).toBe(true);

    const withFalse = normalizeEditorOutput(EditorSchema.parse({ ...baseEditorPayload, needs_real_photo: false }));
    expect(withFalse.needs_real_photo).toBe(false);

    const withUndefined = normalizeEditorOutput({
      ...EditorSchema.parse(baseEditorPayload),
      needs_real_photo: undefined as unknown as boolean,
    });
    expect(withUndefined.needs_real_photo).toBe(false);
  });

  it("buildEditorPrompt zawiera regułę dla needs_real_photo i zachowuje ją w trybie repair (feedback)", async () => {
    const prompt = buildEditorPrompt({
      category: "Inteligentne Maszyny i Drony",
      originalTitle: "Premiera John Deere 9RX 830",
      articleText: "Treść artykułu o ciągniku.",
    });
    expect(prompt).toContain("needs_real_photo");
    expect(prompt).toContain("ciągnik");
    expect(prompt).toContain("oprogramowanie/SaaS");

    let seenPrompt = "";
    let seenSchema: unknown;
    const outcome = await synthesizeArticle(
      {
        category: "Inteligentne Maszyny i Drony",
        originalTitle: "Premiera John Deere 9RX 830",
        articleText: "Treść artykułu o ciągniku.",
        feedback: {
          previousArticle: EditorSchema.parse({ ...baseEditorPayload, needs_real_photo: true }),
          issues: [{ stage: "R3", claim: "Niepewny fakt", verdict: "uncertain" }],
        },
      },
      {
        generate: async ({ prompt: p, responseSchema }) => {
          seenPrompt = p;
          seenSchema = responseSchema;
          return JSON.stringify({ ...baseEditorPayload, needs_real_photo: true });
        },
      }
    );

    expect(seenPrompt).toContain('"needs_real_photo":true');
    expect(seenSchema).toBe(EDITOR_RESPONSE_SCHEMA);
    expect(outcome.status).toBe("ok");
    if (outcome.status === "ok") expect(outcome.article.needs_real_photo).toBe(true);
  });
});

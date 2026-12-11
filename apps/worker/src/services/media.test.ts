import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { CATEGORIES } from "../prompts.js";
import {
  DEFAULT_CATEGORY_IMAGES,
  DEFAULT_FAL_IMAGE_MODEL,
  DEFAULT_GEMINI_IMAGE_MODEL,
  DEFAULT_IMAGE_PROVIDER,
  DEFAULT_IMAGE_TIMEOUT_MS,
  IMAGE_HEIGHT,
  IMAGE_WIDTH,
  WEBP_QUALITY,
  buildArticleImageKey,
  buildEditorialImagePrompt,
  defaultImageFor,
  generateFalImage,
  generateGeminiImage,
  processArticleImage,
  renderWebp,
  uploadToR2,
} from "./media.js";
import type { GeminiImageRequestParams } from "./media.js";

async function png(width = 1600, height = 900): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 30, g: 120, b: 60 } } })
    .png()
    .toBuffer();
}

const TECH_SUMMARY = {
  podmiot: "AgroDron SA",
  technologia: "drony RTK z LiDAR",
  cel_wdrozenia: "mapowanie pola bez operatora",
};

describe("media — stałe domyślne", () => {
  it("domyślny provider to gemini z modelem Gemini image i timeoutem 45 s", () => {
    expect(DEFAULT_IMAGE_PROVIDER).toBe("gemini");
    expect(DEFAULT_GEMINI_IMAGE_MODEL).toBe("gemini-3.1-flash-lite-image");
    expect(DEFAULT_FAL_IMAGE_MODEL).toBe("fal-ai/flux/schnell");
    expect(DEFAULT_IMAGE_TIMEOUT_MS).toBe(45_000);
  });
});

describe("media — grafiki domyślne", () => {
  it("każda z 6 kategorii ma https-owy default", () => {
    expect(Object.keys(DEFAULT_CATEGORY_IMAGES).sort()).toEqual([...CATEGORIES].sort());
    for (const category of CATEGORIES) {
      expect(defaultImageFor(category)).toMatch(/^https:\/\/media\.kombain\.pl\/defaults\/.+\.webp$/);
    }
  });

  it("defaultImageFor honoruje publicBaseUrl", () => {
    expect(defaultImageFor("Agroenergetyka", "https://cdn.example.com/")).toBe(
      "https://cdn.example.com/defaults/agroenergetyka.webp"
    );
    expect(defaultImageFor("Agroenergetyka")).toBe(DEFAULT_CATEGORY_IMAGES.Agroenergetyka);
  });
});

describe("renderWebp", () => {
  it("skaluje do 1200×675 webp q80 (cover)", async () => {
    expect(IMAGE_WIDTH).toBe(1200);
    expect(IMAGE_HEIGHT).toBe(675);
    expect(WEBP_QUALITY).toBe(80);

    const output = await renderWebp(await png());
    const meta = await sharp(output).metadata();

    expect(meta.format).toBe("webp");
    expect(meta.width).toBe(1200);
    expect(meta.height).toBe(675);
  });
});

describe("buildArticleImageKey", () => {
  it("dokleja deterministyczny 8-znakowy hash z sourceUrl", () => {
    const key = buildArticleImageKey("drony-rtk", "https://example.com/a");
    expect(key).toMatch(/^articles\/drony-rtk-[0-9a-f]{8}\.webp$/);
    expect(buildArticleImageKey("drony-rtk", "https://example.com/a")).toBe(key);
    expect(buildArticleImageKey("drony-rtk", "  https://example.com/a  ")).toBe(key);
  });

  it("dwa różne URL-e o tym samym slugu dają różne klucze R2 (brak kolizji immutable)", () => {
    const first = buildArticleImageKey("drony-rtk", "https://example.com/a");
    const second = buildArticleImageKey("drony-rtk", "https://example.com/b");

    expect(first).not.toBe(second);
  });

  it("bez sourceUrl (null/pusty/whitespace) → articles/{slug}.webp", () => {
    expect(buildArticleImageKey("drony-rtk")).toBe("articles/drony-rtk.webp");
    expect(buildArticleImageKey("drony-rtk", null)).toBe("articles/drony-rtk.webp");
    expect(buildArticleImageKey("drony-rtk", "")).toBe("articles/drony-rtk.webp");
    expect(buildArticleImageKey("drony-rtk", "   ")).toBe("articles/drony-rtk.webp");
  });
});

describe("buildEditorialImagePrompt", () => {
  it("każda kategoria daje inny prompt z motywem wizualnym działu", () => {
    const prompts = CATEGORIES.map((category) => buildEditorialImagePrompt({ title: "Drony RTK", category }));

    expect(new Set(prompts).size).toBe(CATEGORIES.length);
    expect(prompts.every((prompt) => prompt.includes("Drony RTK"))).toBe(true);
    expect(prompts.some((prompt) => /agrivoltaics|renewable energy/i.test(prompt))).toBe(true);
    expect(prompts.some((prompt) => /drone/i.test(prompt))).toBe(true);
  });

  it("zawiera styl redakcyjny 16:9, temat i twarde zakazy tekstu/logo/watermarków", () => {
    const prompt = buildEditorialImagePrompt({
      title: "Autonomiczny ciągnik na pole",
      category: "Inteligentne Maszyny i Drony",
      techSummary: TECH_SUMMARY,
    });

    expect(prompt).toContain("16:9");
    expect(prompt).toContain("Autonomiczny ciągnik na pole");
    expect(prompt).toContain("AgroDron SA");
    expect(prompt).toContain("drony RTK z LiDAR");
    for (const banned of ["No text", "no letters", "no numbers", "no logos", "no brand names", "no watermarks", "no split-screen", "no close-up human faces"]) {
      expect(prompt).toContain(banned);
    }
  });

  it("czyści znaki nowej linii, kontrolne i HTML z tematu oraz techSummary", () => {
    const prompt = buildEditorialImagePrompt({
      title: "Drony\nRTK\tna\u0007polu",
      category: "Rolnictwo Precyzyjne",
      techSummary: { podmiot: "<b>Firma</b>\r\nX", technologia: "  \n ", cel_wdrozenia: undefined },
    });

    expect(prompt).not.toContain("\n");
    expect(prompt).not.toContain("\r");
    expect(prompt).not.toContain("\t");
    expect(prompt).not.toContain("<b>");
    expect(prompt).toContain("Drony RTK na polu");
    expect(prompt).toContain("Firma X");
  });

  it("deterministyczny i odporny na brak tytułu/techSummary", () => {
    const first = buildEditorialImagePrompt({ title: "", category: "Agroenergetyka" });
    const second = buildEditorialImagePrompt({ title: "", category: "Agroenergetyka", techSummary: null });

    expect(first).toBe(second);
    expect(first).toContain("modern agriculture technology");
    expect(first).not.toContain("Key elements:");
  });
});

describe("processArticleImage — provider off", () => {
  it("provider off → default kategorii, zero generowania i uploadu", async () => {
    const generateImage = vi.fn(async () => png());
    const upload = vi.fn(async () => "https://media.kombain.pl/articles/x.webp");

    const result = await processArticleImage({
      slug: "drony-rtk",
      sourceUrl: "https://example.com/a",
      title: "Drony RTK",
      category: "Agroenergetyka",
      image: { provider: "off" },
      deps: { generateImage, upload },
    });

    expect(result).toEqual({ url: defaultImageFor("Agroenergetyka"), via: "default" });
    expect(generateImage).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });
});

describe("processArticleImage — provider gemini", () => {
  it("generuje obraz, konwertuje do webp i wgrywa pod articles/{slug}-{hash8}.webp", async () => {
    let uploaded: { key: string; body: Buffer; type: string } | null = null;
    const result = await processArticleImage({
      slug: "drony-rtk",
      sourceUrl: "https://example.com/a",
      title: "Drony RTK",
      category: "Inteligentne Maszyny i Drony",
      techSummary: TECH_SUMMARY,
      image: { provider: "gemini" },
      deps: {
        generateImage: async () => png(),
        upload: async (key, body, type) => {
          uploaded = { key, body, type };
          return `https://media.kombain.pl/${key}`;
        },
      },
    });

    expect(result.via).toBe("ai");
    expect(result.url).toMatch(/^https:\/\/media\.kombain\.pl\/articles\/drony-rtk-[0-9a-f]{8}\.webp$/);
    expect(uploaded).not.toBeNull();
    expect(uploaded!.key).toBe(buildArticleImageKey("drony-rtk", "https://example.com/a"));
    expect(uploaded!.type).toBe("image/webp");
    const meta = await sharp(uploaded!.body).metadata();
    expect(meta.format).toBe("webp");
    expect(meta.width).toBe(1200);
    expect(meta.height).toBe(675);
  });

  it("bez sourceUrl zapisuje pod articles/{slug}.webp", async () => {
    let key = "";
    const result = await processArticleImage({
      slug: "drony-rtk",
      title: "Drony RTK",
      category: "AI i Automatyzacja",
      deps: {
        generateImage: async () => png(),
        upload: async (uploadedKey) => {
          key = uploadedKey;
          return `https://media.kombain.pl/${uploadedKey}`;
        },
      },
    });

    expect(result.via).toBe("ai");
    expect(key).toBe("articles/drony-rtk.webp");
  });

  it("prompt przekazany do generatora zawiera temat i kategorię", async () => {
    const generateImage = vi.fn(async (_prompt: string) => png());
    await processArticleImage({
      slug: "drony-rtk",
      title: "Drony RTK w sadzie",
      category: "Inteligentne Maszyny i Drony",
      techSummary: TECH_SUMMARY,
      deps: { generateImage, upload: async () => "https://media.kombain.pl/x.webp" },
    });

    const prompt = generateImage.mock.calls[0]?.[0];
    expect(prompt).toContain("Drony RTK w sadzie");
    expect(prompt).toContain("drone");
    expect(prompt).toContain("no watermarks");
  });
});

describe("processArticleImage — graceful fallback (nigdy nie blokuje publikacji)", () => {
  const uploadOk = async (key: string) => `https://media.kombain.pl/${key}`;

  it("błąd generatora → default kategorii bez wyjątku", async () => {
    const result = await processArticleImage({
      slug: "test",
      sourceUrl: "https://example.com/a",
      title: "T",
      category: "Biotechnologia i Nauka",
      deps: {
        generateImage: async () => {
          throw new Error("429 quota");
        },
        upload: uploadOk,
      },
    });

    expect(result).toEqual({ url: defaultImageFor("Biotechnologia i Nauka"), via: "default" });
  });

  it("timeout generatora → default", async () => {
    const result = await processArticleImage({
      slug: "test",
      title: "T",
      category: "AI i Automatyzacja",
      deps: {
        generateImage: async () => {
          throw new Error("Timeout generowania obrazu (45000ms)");
        },
        upload: uploadOk,
      },
    });

    expect(result.via).toBe("default");
  });

  it("pusty bufor z generatora → default, bez uploadu", async () => {
    const upload = vi.fn(uploadOk);
    const result = await processArticleImage({
      slug: "test",
      title: "T",
      category: "Agroenergetyka",
      deps: { generateImage: async () => Buffer.alloc(0), upload },
    });

    expect(result.via).toBe("default");
    expect(upload).not.toHaveBeenCalled();
  });

  it("nieprawidłowy obraz (sharp nie parsuje) → default", async () => {
    const result = await processArticleImage({
      slug: "test",
      title: "T",
      category: "Rolnictwo Precyzyjne",
      deps: { generateImage: async () => Buffer.from("to nie jest obraz"), upload: uploadOk },
    });

    expect(result.via).toBe("default");
    expect(result.url).toBe(defaultImageFor("Rolnictwo Precyzyjne"));
  });

  it("błąd uploadu (brak R2) → default", async () => {
    const result = await processArticleImage({
      slug: "test",
      title: "T",
      category: "Biznes AgTech i Prawo",
      deps: {
        generateImage: async () => png(),
        upload: async () => {
          throw new Error("Brak konfiguracji R2");
        },
      },
    });

    expect(result.via).toBe("default");
    expect(result.url).toBe(defaultImageFor("Biznes AgTech i Prawo"));
  });

  it("brak GEMINI_API_KEY → default, bez rzucania wyjątku", async () => {
    const saved = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;

    try {
      const result = await processArticleImage({
        slug: "test",
        title: "T",
        category: "Agroenergetyka",
        image: { provider: "gemini" },
        deps: { upload: uploadOk },
      });

      expect(result).toEqual({ url: defaultImageFor("Agroenergetyka"), via: "default" });
    } finally {
      if (saved !== undefined) process.env.GEMINI_API_KEY = saved;
    }
  });

  it("brak FAL_API_KEY → default (provider fal)", async () => {
    const saved = process.env.FAL_API_KEY;
    delete process.env.FAL_API_KEY;

    try {
      const result = await processArticleImage({
        slug: "test",
        title: "T",
        category: "Agroenergetyka",
        image: { provider: "fal" },
        deps: { upload: uploadOk },
      });

      expect(result).toEqual({ url: defaultImageFor("Agroenergetyka"), via: "default" });
    } finally {
      if (saved !== undefined) process.env.FAL_API_KEY = saved;
    }
  });

  it("fallback używa R2_PUBLIC_BASE_URL z konfiguracji", async () => {
    const result = await processArticleImage({
      slug: "test",
      title: "T",
      category: "AI i Automatyzacja",
      image: { provider: "off" },
      r2: { publicBaseUrl: "https://media-test.example.com" },
    });

    expect(result).toEqual({ url: "https://media-test.example.com/defaults/ai-i-automatyzacja.webp", via: "default" });
  });

  it("brak konfiguracji R2 przy domyślnym uploadzie → default, bez wyjątku", async () => {
    const saved = {
      endpoint: process.env.R2_ENDPOINT,
      bucket: process.env.R2_BUCKET,
      key: process.env.R2_ACCESS_KEY_ID,
      secret: process.env.R2_SECRET_ACCESS_KEY,
    };
    delete process.env.R2_ENDPOINT;
    delete process.env.R2_BUCKET;
    delete process.env.R2_ACCESS_KEY_ID;
    delete process.env.R2_SECRET_ACCESS_KEY;

    try {
      const result = await processArticleImage({
        slug: "test",
        title: "T",
        category: "Agroenergetyka",
        deps: { generateImage: async () => png() },
      });

      expect(result).toEqual({ url: defaultImageFor("Agroenergetyka"), via: "default" });
    } finally {
      if (saved.endpoint !== undefined) process.env.R2_ENDPOINT = saved.endpoint;
      if (saved.bucket !== undefined) process.env.R2_BUCKET = saved.bucket;
      if (saved.key !== undefined) process.env.R2_ACCESS_KEY_ID = saved.key;
      if (saved.secret !== undefined) process.env.R2_SECRET_ACCESS_KEY = saved.secret;
    }
  });
});

describe("generateFalImage", () => {
  function fetchMock(options: { imageUrl?: string; captured?: { post?: { url: string; init?: RequestInit } } }) {
    const imageUrl = options.imageUrl ?? "https://v3.fal.media/files/out.png";
    return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://fal.run/")) {
        if (options.captured) options.captured.post = { url, init };
        return new Response(JSON.stringify({ images: [{ url: imageUrl }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(new Uint8Array(await png()), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }) as unknown as typeof fetch;
  }

  it("POST do fal.run z kluczem i image_size, potem pobranie obrazu z fal.media", async () => {
    const captured: { post?: { url: string; init?: RequestInit } } = {};
    const fetchImpl = fetchMock({ captured });

    const buffer = await generateFalImage({
      prompt: "Drony RTK nad polem",
      apiKey: "test-key",
      timeoutMs: 10_000,
      fetchImpl,
    });

    expect(buffer.length).toBeGreaterThan(0);
    const meta = await sharp(buffer).metadata();
    expect(meta.format).toBe("png");

    expect(captured.post?.url).toBe(`https://fal.run/${DEFAULT_FAL_IMAGE_MODEL}`);
    const headers = captured.post?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Key test-key");
    expect(headers["Content-Type"]).toBe("application/json");
    const body = JSON.parse(String(captured.post?.init?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ prompt: "Drony RTK nad polem", image_size: "landscape_16_9", num_images: 1 });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("brak FAL_API_KEY → czytelny błąd", async () => {
    const saved = process.env.FAL_API_KEY;
    delete process.env.FAL_API_KEY;

    try {
      await expect(generateFalImage({ prompt: "x", fetchImpl: fetchMock({}) })).rejects.toThrow(/Brak FAL_API_KEY/);
    } finally {
      if (saved !== undefined) process.env.FAL_API_KEY = saved;
    }
  });

  it("odrzuca błędną nazwę modelu (path traversal i URL)", async () => {
    const fetchImpl = fetchMock({});
    await expect(generateFalImage({ prompt: "x", model: "../evil", apiKey: "k", fetchImpl })).rejects.toThrow(
      /Nieprawidłowa nazwa modelu fal/
    );
    await expect(
      generateFalImage({ prompt: "x", model: "https://evil.com/x", apiKey: "k", fetchImpl })
    ).rejects.toThrow(/Nieprawidłowa nazwa modelu fal/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("odrzuca niezaufany URL obrazu (SSRF)", async () => {
    for (const imageUrl of [
      "http://127.0.0.1/x.png",
      "https://evil.example.com/a.png",
      "http://fal.media/a.png",
      "https://user:pass@fal.media/a.png",
      "https://evilfal.media/a.png",
      "https://fal.media:8443/a.png",
    ]) {
      await expect(
        generateFalImage({ prompt: "x", apiKey: "k", fetchImpl: fetchMock({ imageUrl }) })
      ).rejects.toThrow(/Niezaufany URL obrazu/);
    }
  });

  it("błąd HTTP fal.run → czytelny błąd", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 402 })) as unknown as typeof fetch;

    await expect(generateFalImage({ prompt: "x", apiKey: "k", fetchImpl })).rejects.toThrow(/fal\.ai HTTP 402/);
  });

  it("processArticleImage z provider=fal używa Fal i zwraca via: ai", async () => {
    const result = await processArticleImage({
      slug: "drony-rtk",
      sourceUrl: "https://example.com/a",
      title: "Drony RTK",
      category: "Inteligentne Maszyny i Drony",
      image: { provider: "fal", falApiKey: "test-key" },
      deps: {
        fetchImpl: fetchMock({}),
        upload: async (key) => `https://media.kombain.pl/${key}`,
      },
    });

    expect(result.via).toBe("ai");
    expect(result.url).toMatch(/^https:\/\/media\.kombain\.pl\/articles\/drony-rtk-[0-9a-f]{8}\.webp$/);
  });
});

describe("generateGeminiImage", () => {
  it("brak GEMINI_API_KEY → czytelny błąd (bez wołania API)", async () => {
    await expect(generateGeminiImage({ prompt: "x", apiKey: "" })).rejects.toThrow(/Brak GEMINI_API_KEY/);
  });
});

describe("media — konfiguracja R2", () => {
  it("upload bez konfiguracji R2 (pusty obiekt) rzuca czytelny błąd", async () => {
    const saved = {
      endpoint: process.env.R2_ENDPOINT,
      bucket: process.env.R2_BUCKET,
      key: process.env.R2_ACCESS_KEY_ID,
      secret: process.env.R2_SECRET_ACCESS_KEY,
    };
    delete process.env.R2_ENDPOINT;
    delete process.env.R2_BUCKET;
    delete process.env.R2_ACCESS_KEY_ID;
    delete process.env.R2_SECRET_ACCESS_KEY;

    try {
      await expect(uploadToR2("articles/x.webp", Buffer.from("x"), "image/webp")).rejects.toThrow(
        /Brak konfiguracji R2/
      );
    } finally {
      if (saved.endpoint !== undefined) process.env.R2_ENDPOINT = saved.endpoint;
      if (saved.bucket !== undefined) process.env.R2_BUCKET = saved.bucket;
      if (saved.key !== undefined) process.env.R2_ACCESS_KEY_ID = saved.key;
      if (saved.secret !== undefined) process.env.R2_SECRET_ACCESS_KEY = saved.secret;
    }
  });
});

describe("media — brak re-hostingu cudzych grafik", () => {
  it("kod media.ts nie obsługuje og:image ani nie pobiera zewnętrznych obrazów", () => {
    const mediaSource = readFileSync(new URL("./media.ts", import.meta.url), "utf8");

    expect(mediaSource).not.toContain("ogImage");
    expect(mediaSource).not.toContain("fetchImage");
  });
});

describe("generateFalImage — przekierowania HTTP (SSRF)", () => {
  function redirectAwareFetch(
    handler: (url: string, hop: number) => Response | Promise<Response>
  ): { fetchImpl: typeof fetch; calls: string[] } {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      return handler(url, calls.length);
    }) as unknown as typeof fetch;
    return { fetchImpl, calls };
  }

  const FAL_POST_RESPONSE = () =>
    new Response(JSON.stringify({ images: [{ url: "https://v3.fal.media/files/out.png" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  it("odrzuca redirect 302 na http://127.0.0.1 i nie wykonuje tam żądania", async () => {
    const { fetchImpl, calls } = redirectAwareFetch((url) => {
      if (url.startsWith("https://fal.run/")) return FAL_POST_RESPONSE();
      return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/secret" } });
    });

    await expect(generateFalImage({ prompt: "x", apiKey: "k", fetchImpl })).rejects.toThrow(
      /Niezaufany URL obrazu/
    );

    expect(calls.some((url) => url.includes("127.0.0.1"))).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it("podąża za maks. 2 przekierowaniami w zaufanej domenie", async () => {
    const { fetchImpl, calls } = redirectAwareFetch(async (url) => {
      if (url.startsWith("https://fal.run/")) return FAL_POST_RESPONSE();
      if (url === "https://v3.fal.media/files/out.png") {
        return new Response(null, { status: 302, headers: { location: "/files/step" } });
      }
      if (url === "https://v3.fal.media/files/step") {
        return new Response(null, { status: 302, headers: { location: "https://storage.googleapis.com/b.png" } });
      }
      return new Response(new Uint8Array(await png()), { status: 200, headers: { "content-type": "image/png" } });
    });

    const buffer = await generateFalImage({ prompt: "x", apiKey: "k", fetchImpl });
    const meta = await sharp(buffer).metadata();

    expect(meta.format).toBe("png");
    expect(calls).toEqual([
      `https://fal.run/${DEFAULT_FAL_IMAGE_MODEL}`,
      "https://v3.fal.media/files/out.png",
      "https://v3.fal.media/files/step",
      "https://storage.googleapis.com/b.png",
    ]);
  });

  it("odrzuca łańcuch dłuższy niż 2 skoki", async () => {
    const { fetchImpl, calls } = redirectAwareFetch(async (url) => {
      if (url.startsWith("https://fal.run/")) return FAL_POST_RESPONSE();
      return new Response(null, { status: 302, headers: { location: "https://v3.fal.media/next" } });
    });

    await expect(generateFalImage({ prompt: "x", apiKey: "k", fetchImpl })).rejects.toThrow(
      /za dużo skoków/
    );
    expect(calls).toHaveLength(4);
  });

  it("odrzuca przekierowanie bez nagłówka Location", async () => {
    const { fetchImpl } = redirectAwareFetch((url) => {
      if (url.startsWith("https://fal.run/")) return FAL_POST_RESPONSE();
      return new Response(null, { status: 302 });
    });

    await expect(generateFalImage({ prompt: "x", apiKey: "k", fetchImpl })).rejects.toThrow(
      /brak Location/
    );
  });

  it("przekazuje redirect: manual dla POST i GET", async () => {
    const redirects: Array<RequestInit["redirect"]> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      redirects.push(init?.redirect);
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://fal.run/")) return FAL_POST_RESPONSE();
      return new Response(new Uint8Array(await png()), { status: 200 });
    }) as unknown as typeof fetch;

    await generateFalImage({ prompt: "x", apiKey: "k", fetchImpl });

    expect(redirects).toEqual(["manual", "manual"]);
  });
});

describe("generateFalImage — deadline", () => {
  it("wyczerpany budżet po POST → timeout i brak GET obrazu", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    try {
      const calls: string[] = [];
      const fetchImpl = vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        calls.push(url);
        // POST trwa dłużej niż cały budżet (5 s) — GET nie może się już wykonać.
        vi.setSystemTime(new Date(Date.now() + 10_000));
        return new Response(JSON.stringify({ images: [{ url: "https://v3.fal.media/files/out.png" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;

      await expect(
        generateFalImage({ prompt: "x", apiKey: "k", timeoutMs: 5_000, fetchImpl })
      ).rejects.toThrow(/Timeout generowania obrazu \(5000ms\)/);

      expect(calls).toEqual([`https://fal.run/${DEFAULT_FAL_IMAGE_MODEL}`]);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("whitespace apiKey → brak klucza", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
    await expect(generateFalImage({ prompt: "x", apiKey: "   ", fetchImpl })).rejects.toThrow(
      /Brak FAL_API_KEY/
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("generateGeminiImage — wstrzykiwane SDK", () => {
  it("przekazuje dokładne parametry i dekoduje base64 z pominięciem części tekstowej", async () => {
    const raw = await png();
    const seen: GeminiImageRequestParams[] = [];

    const buffer = await generateGeminiImage({
      prompt: "Prompt redakcyjny dla dronów",
      apiKey: "gemini-key",
      timeoutMs: 5_000,
      generateContent: async (params) => {
        seen.push(params);
        return {
          candidates: [
            {
              content: {
                parts: [
                  { text: "ok" },
                  { inlineData: { data: raw.toString("base64"), mimeType: "image/png" } },
                ],
              },
            },
          ],
        };
      },
    });

    const meta = await sharp(buffer).metadata();
    expect(meta.format).toBe("png");

    expect(seen).toHaveLength(1);
    const params = seen[0]!;
    expect(params.model).toBe("gemini-3.1-flash-lite-image");
    expect(params.contents).toBe("Prompt redakcyjny dla dronów");
    expect(params.config.responseModalities).toEqual(["IMAGE"]);
    expect(params.config.imageConfig).toEqual({ aspectRatio: "16:9", imageSize: "1K" });
    expect(params.config.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it("pomija inlineData z non-image mimeType i puste data", async () => {
    const raw = await png();

    const buffer = await generateGeminiImage({
      prompt: "x",
      apiKey: "k",
      generateContent: async () => ({
        candidates: [
          {
            content: {
              parts: [
                { inlineData: { data: "", mimeType: "image/png" } },
                { inlineData: { data: Buffer.from("nie obraz").toString("base64"), mimeType: "application/pdf" } },
                { inlineData: { data: raw.toString("base64"), mimeType: "image/png" } },
              ],
            },
          },
        ],
      }),
    });

    const meta = await sharp(buffer).metadata();
    expect(meta.format).toBe("png");
  });

  it("brak inlineData (safety block) → czytelny błąd", async () => {
    await expect(
      generateGeminiImage({ prompt: "x", apiKey: "k", generateContent: async () => ({ candidates: [] }) })
    ).rejects.toThrow(/Gemini nie zwrócił obrazu/);

    await expect(
      generateGeminiImage({
        prompt: "x",
        apiKey: "k",
        generateContent: async () => ({
          candidates: [{ content: { parts: [{ text: "zablokowane przez safety filter" }] } }],
        }),
      })
    ).rejects.toThrow(/Gemini nie zwrócił obrazu/);
  });

  it("whitespace apiKey → brak klucza", async () => {
    let called = false;
    await expect(
      generateGeminiImage({
        prompt: "x",
        apiKey: "   ",
        generateContent: async () => {
          called = true;
          return { candidates: [] };
        },
      })
    ).rejects.toThrow(/Brak GEMINI_API_KEY/);
    expect(called).toBe(false);
  });
});

describe("processArticleImage — provider gemini przez SDK (bez deps.generateImage)", () => {
  it("SDK → sharp 1200×675 webp → R2 articles/{slug}-{hash8}.webp, via ai", async () => {
    const raw = await png();
    const prompts: string[] = [];
    let uploaded: { key: string; body: Buffer; type: string } | null = null;

    const result = await processArticleImage({
      slug: "drony-rtk",
      sourceUrl: "https://example.com/a",
      title: "Drony RTK",
      category: "Inteligentne Maszyny i Drony",
      techSummary: TECH_SUMMARY,
      image: { provider: "gemini", geminiApiKey: "gemini-key" },
      deps: {
        generateGeminiContent: async (params) => {
          prompts.push(params.contents);
          return {
            candidates: [
              {
                content: {
                  parts: [
                    { text: "ok" },
                    { inlineData: { data: Buffer.from("nie obraz").toString("base64"), mimeType: "application/pdf" } },
                    { inlineData: { data: raw.toString("base64"), mimeType: "image/png" } },
                  ],
                },
              },
            ],
          };
        },
        upload: async (key, body, type) => {
          uploaded = { key, body, type };
          return `https://media.kombain.pl/${key}`;
        },
      },
    });

    expect(result.via).toBe("ai");
    expect(result.url).toBe(
      `https://media.kombain.pl/${buildArticleImageKey("drony-rtk", "https://example.com/a")}`
    );
    expect(prompts[0]).toContain("Drony RTK");
    expect(uploaded!.key).toBe(buildArticleImageKey("drony-rtk", "https://example.com/a"));
    expect(uploaded!.type).toBe("image/webp");
    const meta = await sharp(uploaded!.body).metadata();
    expect(meta.format).toBe("webp");
    expect(meta.width).toBe(1200);
    expect(meta.height).toBe(675);
  });

  it("safety block (brak inlineData) → graceful fallback via default", async () => {
    const upload = vi.fn(async (key: string) => `https://media.kombain.pl/${key}`);

    const result = await processArticleImage({
      slug: "drony-rtk",
      title: "Drony RTK",
      category: "Rolnictwo Precyzyjne",
      image: { provider: "gemini", geminiApiKey: "gemini-key" },
      deps: {
        generateGeminiContent: async () => ({ candidates: [{ content: { parts: [{ text: "safety" }] } }] }),
        upload,
      },
    });

    expect(result).toEqual({ url: defaultImageFor("Rolnictwo Precyzyjne"), via: "default" });
    expect(upload).not.toHaveBeenCalled();
  });
});

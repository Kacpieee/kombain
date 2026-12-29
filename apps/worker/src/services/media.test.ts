import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import {
  CATEGORIES,
  VISUAL_SCENE_BRIEF_RESPONSE_SCHEMA,
  VisualSceneBriefSchema,
  buildVisualSceneComposerPrompt,
} from "../prompts.js";
import {
  DEFAULT_ARTICLE_IMAGES_MAX,
  DEFAULT_ARTICLE_IMAGES_MIN,
  DEFAULT_CATEGORY_IMAGES,
  DEFAULT_FAL_IMAGE_MODEL,
  DEFAULT_GEMINI_IMAGE_MODEL,
  DEFAULT_IMAGE_BRIEF_TIMEOUT_MS,
  DEFAULT_IMAGE_PROVIDER,
  DEFAULT_IMAGE_TIMEOUT_MS,
  IMAGE_HEIGHT,
  IMAGE_WIDTH,
  LONG_ARTICLE_CHARS_THRESHOLD,
  WEBP_QUALITY,
  buildArticleImageKey,
  buildContentHashedCoverKey,
  buildContentHashedInlineKey,
  buildEditorialImagePrompt,
  buildFalRequestBody,
  buildInlineArticleImageKey,
  buildInlineImageAlt,
  buildInlineImagePrompt,
  buildPromptFromScene,
  composeVisualScenePrompts,
  defaultImageFor,
  generateAiCoverOnly,
  generateFalImage,
  generateGeminiImage,
  generateSingleInlineAiImage,
  injectInlineImages,
  planInlineImageSlots,
  processArticleImage,
  processArticleMedia,
  redactMediaError,
  regenerateAllArticleAiMedia,
  renderWebp,
  uploadOptimizedCoverToR2,
  uploadOptimizedInlineToR2,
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

const FORBIDDEN_PROMPT_TRIGGERS = [
  "no text",
  "no letters",
  "no numbers",
  "no logos",
  "no brand names",
  "no watermarks",
  "no split-screen",
  "no close-up human faces",
  "no ui screens",
  "no readable text",
  "documents and contracts",
  "abstract data flows",
];

describe("buildEditorialImagePrompt", () => {
  it("każda kategoria daje inny, jednowątkowy prompt z motywem wizualnym działu", () => {
    const prompts = CATEGORIES.map((category) => buildEditorialImagePrompt({ title: "Drony RTK", category }));
    const byCategory = new Map(CATEGORIES.map((category, idx) => [category, prompts[idx]!]));

    expect(new Set(prompts).size).toBe(CATEGORIES.length);
    expect(prompts.every((prompt) => prompt.includes("Drony RTK"))).toBe(true);

    const agroenergy = byCategory.get("Agroenergetyka")!;
    expect(agroenergy).toMatch(/agrivoltaic solar panels/i);
    expect(agroenergy.toLowerCase()).not.toContain("biogas plant");
    expect(agroenergy.toLowerCase()).not.toContain("wind turbine");

    expect(byCategory.get("Inteligentne Maszyny i Drony")).toMatch(/drone/i);
    expect(byCategory.get("AI i Automatyzacja")?.toLowerCase()).not.toContain("abstract data flows");
    expect(byCategory.get("Biznes AgTech i Prawo")?.toLowerCase()).not.toContain("documents and contracts");
    expect(byCategory.get("Biznes AgTech i Prawo")?.toLowerCase()).not.toContain("desk");

    for (const prompt of prompts) {
      const lower = prompt.toLowerCase();
      for (const trigger of FORBIDDEN_PROMPT_TRIGGERS) {
        expect(lower).not.toContain(trigger);
      }
    }
  });

  it("nie przenosi rekwizytów między kategoriami (brak solar poza Agroenergetyką oraz brak wheel/tramlines/cab w Biotechnologii)", () => {
    for (const category of CATEGORIES) {
      const cover = buildEditorialImagePrompt({ title: "Nowa technologia", category });
      const inline = buildInlineImagePrompt({
        title: "Nowa technologia",
        category,
        slotIndex: 1,
        sectionHeading: "Szczegóły wdrożenia",
      });

      for (const prompt of [cover, inline]) {
        if (category === "Agroenergetyka") {
          expect(prompt).toMatch(/agrivoltaic solar panels/i);
          expect(prompt).toMatch(/uniform angle/i);
        } else {
          expect(prompt).not.toMatch(/\bsolar\b/i);
          expect(prompt).not.toMatch(/\bsolar panels?\b/i);
        }

        if (category === "Biotechnologia i Nauka") {
          expect(prompt).not.toMatch(/\b(?:wheel|wheels|tramline|tramlines|cab|cabs)\b/i);
        }
      }
    }
  });

  it("pomija podmiot, zawiera styl 16:9, fizyczne uziemienie/geometrię i pozytywny opis bezmarkowych powierzchni", () => {
    const prompt = buildEditorialImagePrompt({
      title: "Autonomiczny ciągnik na pole",
      category: "Inteligentne Maszyny i Drony",
      techSummary: TECH_SUMMARY,
    });

    expect(prompt).toContain("16:9");
    expect(prompt).toContain("Autonomiczny ciągnik na pole");
    expect(prompt).not.toContain("AgroDron SA");
    expect(prompt).toContain("drony RTK z LiDAR");
    expect(prompt).toContain("mapowanie pola bez operatora");
    expect(prompt).toContain("contact shadow");
    expect(prompt).toContain("parallel");
    expect(prompt).toContain("uniform orientation, and identical angle");
    expect(prompt).toContain("Unmarked generic equipment and structures");
    expect(prompt).toContain("completely smooth, blank, unadorned surfaces, frames, and housings");
    expect(prompt).not.toContain("industrial agricultural equipment");
    expect(prompt).not.toContain("calm open agricultural landscape");

    const lower = prompt.toLowerCase();
    for (const trigger of FORBIDDEN_PROMPT_TRIGGERS) {
      expect(lower).not.toContain(trigger);
    }

    for (const brand of ["Doral Renewables", "John Deere", "AgroDron SA"]) {
      const brandedPrompt = buildEditorialImagePrompt({
        title: "Nowy sprzęt rolniczy",
        category: "Rolnictwo Precyzyjne",
        techSummary: {
          podmiot: brand,
          technologia: "agregat uprawowy",
          cel_wdrozenia: "precyzyjny siew",
        },
      });
      expect(brandedPrompt).not.toContain(brand);
      expect(brandedPrompt).toContain("agregat uprawowy");
      expect(brandedPrompt).toContain("precyzyjny siew");
    }
  });

  it("czyści znaki nowej linii, kontrolne, HTML i formy prawne spółek z techSummary oraz pomija puste Key elements", () => {
    const prompt = buildEditorialImagePrompt({
      title: "Drony\nRTK\tna\u0007polu",
      category: "Rolnictwo Precyzyjne",
      techSummary: {
        podmiot: "<b>Firma</b>\r\nX",
        technologia: "<b>System</b>\r\nSp. z o.o., Inc., Ltd., LLC, GmbH, Corp., AG, B.V., S.A. do oprysków PWM",
        cel_wdrozenia: "agregat uprawowy do\tnawożenia",
      },
    });

    expect(prompt).not.toContain("\n");
    expect(prompt).not.toContain("\r");
    expect(prompt).not.toContain("\t");
    expect(prompt).not.toContain("<b>");
    expect(prompt).toContain("Drony RTK na polu");
    expect(prompt).not.toContain("Firma X");
    expect(prompt).toContain("System do oprysków PWM; agregat uprawowy do nawożenia.");
    for (const suffix of ["Sp. z o.o.", "Inc.", "Ltd.", "LLC", "GmbH", "Corp.", "B.V.", "S.A."]) {
      expect(prompt).not.toContain(suffix);
    }
    expect(prompt).not.toMatch(/\bAG\b/);

    const onlyPodmiot = buildEditorialImagePrompt({
      title: "Nowa instalacja",
      category: "Agroenergetyka",
      techSummary: { podmiot: "Doral Renewables", technologia: "  \n ", cel_wdrozenia: "Sp. z o.o." },
    });
    expect(onlyPodmiot).not.toContain("Doral Renewables");
    expect(onlyPodmiot).not.toContain("Key elements:");
  });

  it("nie uszkadza zwykłych terminów technicznych przy usuwaniu form prawnych spółek", () => {
    const terms = ["agricultural", "saturation", "data", "5G SA", "soil incorporation", "crop", "AgTech", "agregat"];
    const prompt = buildEditorialImagePrompt({
      title: "Nowa technologia",
      category: "Rolnictwo Precyzyjne",
      techSummary: {
        technologia: terms.slice(0, 4).join(", "),
        cel_wdrozenia: terms.slice(4).join(", "),
      },
    });

    for (const term of terms) {
      expect(prompt).toContain(term);
    }
    expect(prompt).toContain("Key elements: agricultural, saturation, data, 5G SA; soil incorporation, crop, AgTech, agregat.");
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
    expect(prompt).toContain("drony RTK z LiDAR");
    expect(prompt).not.toContain("AgroDron SA");
    expect(prompt).toContain("Unmarked generic equipment and structures");
    expect(prompt?.toLowerCase()).not.toContain("no watermarks");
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

    expect(result).toEqual({
      url: defaultImageFor("Biotechnologia i Nauka"),
      via: "default",
      fallbackReason: "429 quota",
    });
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

      expect(result).toEqual({
        url: defaultImageFor("Agroenergetyka"),
        via: "default",
        fallbackReason: "Brak GEMINI_API_KEY",
      });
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

      expect(result).toEqual({
        url: defaultImageFor("Agroenergetyka"),
        via: "default",
        fallbackReason: "Brak FAL_API_KEY",
      });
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

      expect(result).toMatchObject({ url: defaultImageFor("Agroenergetyka"), via: "default" });
      expect(result.fallbackReason).toContain("Brak konfiguracji R2");
    } finally {
      if (saved.endpoint !== undefined) process.env.R2_ENDPOINT = saved.endpoint;
      if (saved.bucket !== undefined) process.env.R2_BUCKET = saved.bucket;
      if (saved.key !== undefined) process.env.R2_ACCESS_KEY_ID = saved.key;
      if (saved.secret !== undefined) process.env.R2_SECRET_ACCESS_KEY = saved.secret;
    }
  });
});

describe("buildFalRequestBody", () => {
  it("dla meta/muse-image-2 i meta/muse-image-2/edit zwraca payload aspect_ratio + webp bez image_size", () => {
    for (const model of ["meta/muse-image-2", "meta/muse-image-2/edit", " meta/muse-image-2 "]) {
      const body = buildFalRequestBody(model, "Autonomiczny traktor na polu");
      expect(body).toEqual({
        prompt: "Autonomiczny traktor na polu",
        aspect_ratio: "16:9",
        num_images: 1,
        output_format: "webp",
      });
      expect(body).not.toHaveProperty("image_size");
    }
  });

  it("dla klasycznych modeli flux i nie-pasujących prefiksów zachowuje payload image_size bez aspect_ratio", () => {
    for (const model of ["fal-ai/flux/schnell", "fal-ai/flux/dev", "fal-ai/flux-2-pro", "meta/muse-image-20"]) {
      const body = buildFalRequestBody(model, "Drony RTK");
      expect(body).toEqual({
        prompt: "Drony RTK",
        image_size: "landscape_16_9",
        num_images: 1,
      });
      expect(body).not.toHaveProperty("aspect_ratio");
      expect(body).not.toHaveProperty("output_format");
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
    expect(body).toEqual({ prompt: "Drony RTK nad polem", image_size: "landscape_16_9", num_images: 1 });
    expect(body).not.toHaveProperty("aspect_ratio");

    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("POST dla meta/muse-image-2 wysyła aspect_ratio i output_format bez image_size", async () => {
    const captured: { post?: { url: string; init?: RequestInit } } = {};
    const fetchImpl = fetchMock({ captured });

    const buffer = await generateFalImage({
      prompt: "Panele agrofotowoltaiczne nad uprawą",
      model: "meta/muse-image-2",
      apiKey: "test-key",
      timeoutMs: 10_000,
      fetchImpl,
    });

    expect(buffer.length).toBeGreaterThan(0);
    expect(captured.post?.url).toBe("https://fal.run/meta/muse-image-2");
    const body = JSON.parse(String(captured.post?.init?.body)) as Record<string, unknown>;
    expect(body).toEqual({
      prompt: "Panele agrofotowoltaiczne nad uprawą",
      aspect_ratio: "16:9",
      num_images: 1,
      output_format: "webp",
    });
    expect(body).not.toHaveProperty("image_size");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("POST dla meta/muse-image-2/edit i fal-ai/flux-2-pro wybiera właściwy payload", async () => {
    const capturedEdit: { post?: { url: string; init?: RequestInit } } = {};
    await generateFalImage({
      prompt: "Kadr z edycją",
      model: "meta/muse-image-2/edit",
      apiKey: "test-key",
      fetchImpl: fetchMock({ captured: capturedEdit }),
    });
    expect(capturedEdit.post?.url).toBe("https://fal.run/meta/muse-image-2/edit");
    const editBody = JSON.parse(String(capturedEdit.post?.init?.body)) as Record<string, unknown>;
    expect(editBody).toEqual({
      prompt: "Kadr z edycją",
      aspect_ratio: "16:9",
      num_images: 1,
      output_format: "webp",
    });
    expect(editBody).not.toHaveProperty("image_size");

    const capturedFluxPro: { post?: { url: string; init?: RequestInit } } = {};
    await generateFalImage({
      prompt: "Opryskiwacz precyzyjny",
      model: "fal-ai/flux-2-pro",
      apiKey: "test-key",
      fetchImpl: fetchMock({ captured: capturedFluxPro }),
    });
    expect(capturedFluxPro.post?.url).toBe("https://fal.run/fal-ai/flux-2-pro");
    const fluxProBody = JSON.parse(String(capturedFluxPro.post?.init?.body)) as Record<string, unknown>;
    expect(fluxProBody).toEqual({
      prompt: "Opryskiwacz precyzyjny",
      image_size: "landscape_16_9",
      num_images: 1,
    });
    expect(fluxProBody).not.toHaveProperty("aspect_ratio");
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

    expect(result).toMatchObject({ url: defaultImageFor("Rolnictwo Precyzyjne"), via: "default" });
    expect(result.fallbackReason).toContain("Gemini nie zwrócił obrazu");
    expect(upload).not.toHaveBeenCalled();
  });
});

describe("media — zdjęcia śródtekstowe i DR-7", () => {
  it("eksportuje stałe domyślne dla liczby zdjęć i progu długiego artykułu", () => {
    expect(DEFAULT_ARTICLE_IMAGES_MIN).toBe(2);
    expect(DEFAULT_ARTICLE_IMAGES_MAX).toBe(3);
    expect(LONG_ARTICLE_CHARS_THRESHOLD).toBe(3200);
  });

  it("buildInlineArticleImageKey tworzy klucz z slotIndex i waliduje zakres", () => {
    const key1 = buildInlineArticleImageKey("drony-rtk", "https://example.com/a", 1);
    const key2 = buildInlineArticleImageKey("drony-rtk", "https://example.com/a", 2);
    expect(key1).toMatch(/^articles\/drony-rtk-[0-9a-f]{8}-inline-1\.webp$/);
    expect(key2).toMatch(/^articles\/drony-rtk-[0-9a-f]{8}-inline-2\.webp$/);
    expect(key1).not.toBe(key2);
    expect(key1).not.toBe(buildArticleImageKey("drony-rtk", "https://example.com/a"));
    expect(buildInlineArticleImageKey("drony-rtk", null, 1)).toBe("articles/drony-rtk-inline-1.webp");
    expect(() => buildInlineArticleImageKey("drony-rtk", "https://example.com/a", 0)).toThrow();
    expect(() => buildInlineArticleImageKey("drony-rtk", "https://example.com/a", -1)).toThrow();
    expect(() => buildInlineArticleImageKey("drony-rtk", "https://example.com/a", 1.5)).toThrow();
  });

  it("planInlineImageSlots: 0 dla <2 bloków, 1 dla krótkiego, 2 dla długiego >=3200 znaków", () => {
    expect(planInlineImageSlots("<p>Tylko jeden akapit.</p>")).toEqual([]);
    expect(planInlineImageSlots("")).toEqual([]);

    const shortHtml =
      "<p>Wstęp krótki.</p><h2>Sekcja pierwsza</h2><p>Treść pierwszej sekcji.</p><h2>Sekcja druga</h2><p>Koniec.</p>";
    const shortSlots = planInlineImageSlots(shortHtml);
    expect(shortSlots).toHaveLength(1);
    expect(shortSlots[0]?.slotIndex).toBe(1);
    expect(shortSlots[0]?.insertAfterBlockIndex).toBeGreaterThanOrEqual(0);
    expect(shortSlots[0]?.insertAfterBlockIndex).toBeLessThan(4);
    expect(shortSlots[0]?.sectionHeading).toBeTruthy();

    const longPara = "Zaawansowane systemy monitoringu pola i sensory wilgotności gleby wspierają decyzje agronomiczne. ".repeat(14);
    const longHtml = [
      `<p>${longPara}</p>`,
      `<h2>Architektura systemu</h2><p>${longPara}</p>`,
      `<h2>Wyniki polowe</h2><p>${longPara}</p>`,
      `<h2>Wnioski końcowe</h2><p>Podsumowanie.</p>`,
    ].join("");
    const longSlots = planInlineImageSlots(longHtml);
    expect(longSlots).toHaveLength(2);
    expect(longSlots[0]?.slotIndex).toBe(1);
    expect(longSlots[1]?.slotIndex).toBe(2);
    expect(longSlots[0]!.insertAfterBlockIndex).toBeLessThan(longSlots[1]!.insertAfterBlockIndex);
    // Wstawienie tuż przed <h2> (blok 1 = h2 -> insertAfter 0, blok 3 = h2 -> insertAfter 2, blok 5 = h2 -> insertAfter 4)
    expect([0, 2, 4]).toContain(longSlots[0]!.insertAfterBlockIndex);
    expect([0, 2, 4]).toContain(longSlots[1]!.insertAfterBlockIndex);
  });

  it("planInlineImageSlots: bez <h2> dzieli proporcjonalnie po blokach i bierze kontekst z <p>", () => {
    const html = [
      "<p>Akapit zero z treścią o dronach.</p>",
      "<p>Akapit jeden z treścią o sensorach.</p>",
      "<p>Akapit dwa z treścią o mapach.</p>",
      "<p>Akapit trzy z treścią o nawożeniu.</p>",
      "<p>Akapit cztery z treścią o plonach.</p>",
      "<p>Akapit pięć z wnioskami.</p>",
    ].join("");
    const slots = planInlineImageSlots(html, { minImages: 2, maxImages: 2 });
    expect(slots).toHaveLength(1);
    expect(slots[0]?.sectionHeading).toBe("");
    expect(slots[0]?.sectionExcerpt).toContain("Akapit");
  });

  it("planInlineImageSlots: nigdy nie wstawia przed pierwszym blokiem (h2 na indeksie 0)", () => {
    const html = "<h2>Start</h2><p>Pierwszy akapit.</p><h2>Drugi</h2><p>Drugi akapit.</p>";
    const slots = planInlineImageSlots(html);
    expect(slots).toHaveLength(1);
    expect(slots[0]?.insertAfterBlockIndex).toBe(1);
    expect(slots[0]?.sectionHeading).toBe("Drugi");
  });

  it("planInlineImageSlots: 3+ <h2> w długim artykule wybiera 2 unikalne pozycje blisko ~33% i ~68%", () => {
    const p = "Opis technologii precyzyjnego rolnictwa i czujników polowych. ".repeat(15);
    const html = [
      `<p>${p}</p>`,
      `<h2>A</h2><p>${p}</p>`,
      `<h2>B</h2><p>${p}</p>`,
      `<h2>C</h2><p>${p}</p>`,
      `<h2>D</h2><p>${p}</p>`,
      `<h2>E</h2><p>Koniec.</p>`,
    ].join("");
    const slots = planInlineImageSlots(html);
    expect(slots).toHaveLength(2);
    expect(new Set(slots.map((s) => s.insertAfterBlockIndex)).size).toBe(2);
    expect(slots[0]!.insertAfterBlockIndex).toBeLessThan(slots[1]!.insertAfterBlockIndex);
  });

  it("buildInlineImagePrompt różni się od promptu okładki i między slotami, pomija podmiot i negatywne triggery", () => {
    const coverPrompt = buildEditorialImagePrompt({
      title: "Autonomiczny ciągnik",
      category: "Inteligentne Maszyny i Drony",
      techSummary: TECH_SUMMARY,
    });
    const inline1 = buildInlineImagePrompt({
      title: "Autonomiczny ciągnik",
      category: "Inteligentne Maszyny i Drony",
      techSummary: { ...TECH_SUMMARY, technologia: "drony RTK GmbH z LiDAR", cel_wdrozenia: "mapowanie pola Inc." },
      sectionHeading: "Sensory LiDAR",
      sectionExcerpt: "Dokładne skanowanie międzyrzędzi.",
      slotIndex: 1,
    });
    const inline2 = buildInlineImagePrompt({
      title: "Autonomiczny ciągnik",
      category: "Inteligentne Maszyny i Drony",
      techSummary: { podmiot: "John Deere", technologia: "S.A.", cel_wdrozenia: "  " },
      sectionHeading: "Testy polowe",
      sectionExcerpt: "Praca w warunkach nocnych.",
      slotIndex: 2,
    });
    expect(inline1).not.toBe(coverPrompt);
    expect(inline1).not.toBe(inline2);
    expect(inline1).toContain("Sensory LiDAR");
    expect(inline1).toContain("close-up");
    expect(inline1).not.toContain("AgroDron SA");
    expect(inline1).toContain("drony RTK z LiDAR; mapowanie pola.");
    expect(inline1).not.toContain("GmbH");
    expect(inline1).not.toContain("Inc.");
    expect(inline1).toContain("contact shadow");
    expect(inline1).toContain("Unmarked generic equipment and structures");
    expect(inline2).toContain("wider documentary");
    expect(inline2).not.toContain("John Deere");
    expect(inline2).not.toContain("Key elements:");
    for (const trigger of FORBIDDEN_PROMPT_TRIGGERS) {
      expect(inline1.toLowerCase()).not.toContain(trigger);
      expect(inline2.toLowerCase()).not.toContain(trigger);
    }
  });

  it("buildInlineImageAlt buduje unikalny alt różny od tytułu, bez HTML i <= 140 znaków", () => {
    const alt1 = buildInlineImageAlt({
      title: "Autonomiczny ciągnik",
      sectionHeading: "<b>Sensory</b> LiDAR",
      slotIndex: 1,
    });
    expect(alt1).toContain("Sensory LiDAR");
    expect(alt1).not.toContain("<b>");
    expect(alt1).not.toBe("Autonomiczny ciągnik");
    expect(alt1.length).toBeLessThanOrEqual(140);

    const altFallback = buildInlineImageAlt({
      title: "Autonomiczny ciągnik",
      sectionHeading: "Autonomiczny ciągnik",
      slotIndex: 2,
    });
    expect(altFallback).toContain("ilustracja 2");
    expect(altFallback).not.toBe("Autonomiczny ciągnik");

    const veryLong = buildInlineImageAlt({
      title: "T".repeat(200),
      sectionHeading: "",
      slotIndex: 1,
    });
    expect(veryLong.length).toBeLessThanOrEqual(140);
    expect(veryLong).toContain("ilustracja 1");
  });

  it("injectInlineImages jest idempotentne, waliduje URL i escapuje XSS w alt", () => {
    const html = "<p>Wstęp</p><h2>Sekcja</h2><p>Koniec</p>";
    const once = injectInlineImages(html, [
      {
        insertAfterBlockIndex: 0,
        url: "https://media.kombain.pl/articles/x-inline-1.webp",
        alt: `Test "XSS" <script>alert(1)</script> & 'ok'`,
      },
      {
        insertAfterBlockIndex: 1,
        url: "http://evil.example/insecure.webp",
        alt: "Niebezpieczny http",
      },
      {
        insertAfterBlockIndex: 1,
        url: "https://user:pass@media.kombain.pl/bad.webp",
        alt: "Basic auth",
      },
    ]);
    expect(once.match(/<figure class="article-inline-figure" data-media-kind="ai">/g)).toHaveLength(1);
    expect(once).toContain('alt="Test &quot;XSS&quot; alert(1) &amp; \'ok\'"');
    expect(once).not.toContain("<script>");
    expect(once).not.toContain("<figcaption");
    expect(once).not.toContain("evil.example");
    expect(once).not.toContain("user:pass");
    expect(once).toContain('width="1200" height="675" loading="lazy" decoding="async"');

    const twice = injectInlineImages(once, [
      {
        insertAfterBlockIndex: 0,
        url: "https://media.kombain.pl/articles/x-inline-1.webp",
        alt: "Nowy alt",
      },
    ]);
    expect(twice.match(/<figure class="article-inline-figure" data-media-kind="ai">/g)).toHaveLength(1);
    expect(twice).toContain('alt="Nowy alt"');
  });

  it("redactMediaError maskuje sekrety, Basic Auth, query params i nagłówki auth", () => {
    const raw =
      'Fail https://user:pw@api.example.com/v1?key=AIzaXYZ&token=tok123 Authorization: Bearer sec-bearer-99 Key fal-secret-abc x-goog-api-key: goog-secret-123 x-api-key: api-secret-456 supersecretkey';
    const redacted = redactMediaError(new Error(raw), ["supersecretkey", "fal-secret-abc"]);
    expect(redacted).not.toContain("user:pw");
    expect(redacted).not.toContain("AIzaXYZ");
    expect(redacted).not.toContain("tok123");
    expect(redacted).not.toContain("sec-bearer-99");
    expect(redacted).not.toContain("fal-secret-abc");
    expect(redacted).not.toContain("goog-secret-123");
    expect(redacted).not.toContain("api-secret-456");
    expect(redacted).not.toContain("supersecretkey");
    expect(redacted).toContain("[REDACTED]");
    expect(redacted.length).toBeLessThanOrEqual(200);
  });

  it("processArticleMedia: provider off → fast-fail bez generowania i bez uploadu", async () => {
    const generateImage = vi.fn(async () => png());
    const upload = vi.fn(async (key: string) => `https://media.kombain.pl/${key}`);
    const html = "<p>A</p><h2>B</h2><p>C</p>";
    const result = await processArticleMedia({
      slug: "test",
      sourceUrl: "https://example.com/a",
      title: "T",
      category: "Agroenergetyka",
      contentHtml: html,
      image: { provider: "off" },
      deps: { generateImage, upload },
    });

    expect(result).toEqual({
      cover: { url: defaultImageFor("Agroenergetyka"), via: "default" },
      contentHtml: html,
      inlineGenerated: 0,
      inlineFailed: 0,
      inlineErrors: [],
    });
    expect(generateImage).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it("processArticleMedia: promocja okładki przy przejściowej awarii cover (#1) bez duplikacji w treści", async () => {
    const uploadedKeys: string[] = [];
    let callCount = 0;
    const html = "<p>Wstęp</p><h2>Sekcja</h2><p>Treść</p>";

    const result = await processArticleMedia({
      slug: "drony-rtk",
      sourceUrl: "https://example.com/a",
      title: "Drony RTK",
      category: "Inteligentne Maszyny i Drony",
      contentHtml: html,
      deps: {
        generateImage: async () => {
          callCount += 1;
          if (callCount === 1) throw new Error("Gemini nie zwrócił obrazu (safety block)");
          return png();
        },
        upload: async (key) => {
          uploadedKeys.push(key);
          return `https://media.kombain.pl/${key}`;
        },
      },
    });

    expect(result.cover.via).toBe("ai");
    expect(result.cover.url).toContain("-inline-1.webp");
    expect(result.contentHtml).not.toContain(result.cover.url);
    expect(result.contentHtml).not.toContain("article-inline-figure");
    expect(result.inlineGenerated).toBe(0);
    expect(uploadedKeys).toHaveLength(1);
  });

  it("processArticleMedia: SSRF/błąd na inline #1 pomija tylko inline i nie wstawia defaults/", async () => {
    let callCount = 0;
    const html = "<p>Wstęp</p><h2>Sekcja</h2><p>Treść</p>";

    const result = await processArticleMedia({
      slug: "drony-rtk",
      sourceUrl: "https://example.com/a",
      title: "Drony RTK",
      category: "Rolnictwo Precyzyjne",
      contentHtml: html,
      deps: {
        generateImage: async () => {
          callCount += 1;
          if (callCount === 2) throw new Error("Niezaufany URL obrazu z fal.ai (SSRF)");
          return png();
        },
        upload: async (key) => `https://media.kombain.pl/${key}`,
      },
    });

    expect(result.cover.via).toBe("ai");
    expect(result.contentHtml).toBe(html);
    expect(result.contentHtml).not.toContain("defaults/");
    expect(result.inlineGenerated).toBe(0);
    expect(result.inlineFailed).toBe(1);
    expect(result.inlineErrors[0]).toContain("SSRF");
  });

  it("processArticleMedia: fast-fail na 401 i brak klucza (nie marnuje slotów inline)", async () => {
    const generateImage = vi.fn(async () => {
      throw new Error("fal.ai HTTP 401 dla modelu fal-ai/flux/schnell");
    });
    const html = "<p>Wstęp</p><h2>Sekcja</h2><p>Treść</p>";

    const result401 = await processArticleMedia({
      slug: "test",
      sourceUrl: "https://example.com/a",
      title: "T",
      category: "Agroenergetyka",
      contentHtml: html,
      image: { provider: "fal", falApiKey: "fal-secret-xyz" },
      deps: { generateImage, upload: async (key) => `https://media.kombain.pl/${key}` },
    });

    expect(result401.cover.via).toBe("default");
    expect(result401.cover.fallbackReason).toContain("401");
    expect(result401.cover.fallbackReason).not.toContain("fal-secret-xyz");
    expect(generateImage).toHaveBeenCalledTimes(1);

    const savedKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      const fetchImpl = vi.fn();
      const missingKey = await processArticleMedia({
        slug: "test",
        sourceUrl: "https://example.com/a",
        title: "T",
        category: "Agroenergetyka",
        contentHtml: html,
        image: { provider: "gemini" },
        deps: { fetchImpl: fetchImpl as unknown as typeof fetch, upload: async (key) => `https://media.kombain.pl/${key}` },
      });
      expect(missingKey.cover).toEqual({
        url: defaultImageFor("Agroenergetyka"),
        via: "default",
        fallbackReason: "Brak GEMINI_API_KEY",
      });
      expect(missingKey.inlineFailed).toBe(0);
    } finally {
      if (savedKey !== undefined) process.env.GEMINI_API_KEY = savedKey;
    }
  });

  it("processArticleMedia: respektuje shouldStop dla slotów inline", async () => {
    const generateImage = vi.fn(async () => png());
    const html = "<p>Wstęp</p><h2>Sekcja</h2><p>Treść</p>";

    const result = await processArticleMedia({
      slug: "test",
      sourceUrl: "https://example.com/a",
      title: "T",
      category: "Agroenergetyka",
      contentHtml: html,
      shouldStop: () => true,
      deps: { generateImage, upload: async (key) => `https://media.kombain.pl/${key}` },
    });

    expect(result.cover.via).toBe("ai");
    expect(result.inlineGenerated).toBe(0);
    expect(result.inlineFailed).toBe(1);
    expect(result.inlineErrors[0]).toContain("soft deadline");
    expect(generateImage).toHaveBeenCalledTimes(1);
  });

  it("processArticleMedia: artykuł długi generuje 3 obrazy (okładka + 2 inline) z osobnymi promptami", async () => {
    const prompts: string[] = [];
    const uploadedKeys: string[] = [];
    const longPara = "Zaawansowane systemy monitoringu pola i sensory wilgotności gleby wspierają decyzje agronomiczne. ".repeat(14);
    const html = [
      `<p>${longPara}</p>`,
      `<h2>Architektura systemu</h2><p>${longPara}</p>`,
      `<h2>Wyniki polowe</h2><p>${longPara}</p>`,
      `<h2>Wnioski</h2><p>Podsumowanie.</p>`,
    ].join("");

    const result = await processArticleMedia({
      slug: "drony-rtk",
      sourceUrl: "https://example.com/a",
      title: "Drony RTK",
      category: "Inteligentne Maszyny i Drony",
      contentHtml: html,
      techSummary: TECH_SUMMARY,
      deps: {
        generateImage: async (prompt) => {
          prompts.push(prompt);
          return png();
        },
        upload: async (key) => {
          uploadedKeys.push(key);
          return `https://media.kombain.pl/${key}`;
        },
      },
    });

    expect(prompts).toHaveLength(3);
    expect(new Set(prompts).size).toBe(3);
    expect(uploadedKeys).toHaveLength(3);
    expect(result.cover.via).toBe("ai");
    expect(result.inlineGenerated).toBe(2);
    expect(result.inlineFailed).toBe(0);
    expect(result.contentHtml.match(/<figure class="article-inline-figure" data-media-kind="ai">/g)).toHaveLength(2);
    expect(result.contentHtml).not.toContain(result.cover.url);
  });

  it("processArticleMedia: fast-fail na strukturalne błędy R2 S3 SDK i Gemini SDK (403/code:403)", async () => {
    const html = "<p>Wstęp</p><h2>Sekcja</h2><p>Treść</p>";

    // 1. Błąd R2 S3 SDK (AccessDenied, $metadata.httpStatusCode: 403)
    const generateR2 = vi.fn(async () => png());
    const uploadR2Denied = vi.fn(async () => {
      throw Object.assign(new Error("Access Denied"), {
        name: "AccessDenied",
        $metadata: { httpStatusCode: 403 },
      });
    });
    const r2Result = await processArticleMedia({
      slug: "test-r2",
      sourceUrl: "https://example.com/r2",
      title: "T",
      category: "Agroenergetyka",
      contentHtml: html,
      deps: { generateImage: generateR2, upload: uploadR2Denied },
    });
    expect(r2Result.cover.via).toBe("default");
    expect(r2Result.cover.fallbackReason).toContain("Access Denied");
    expect(r2Result.inlineFailed).toBe(0);
    expect(generateR2).toHaveBeenCalledTimes(1);
    expect(uploadR2Denied).toHaveBeenCalledTimes(1);

    // 2. Błąd @google/genai SDK ze strukturalnym { status: 403 }
    const generateGeminiStatus = vi.fn(async () => {
      throw Object.assign(new Error("Request blocked"), { status: 403 });
    });
    const geminiStatusResult = await processArticleMedia({
      slug: "test-g1",
      sourceUrl: "https://example.com/g1",
      title: "T",
      category: "Agroenergetyka",
      contentHtml: html,
      deps: { generateImage: generateGeminiStatus, upload: async (key) => `https://media.kombain.pl/${key}` },
    });
    expect(geminiStatusResult.cover.via).toBe("default");
    expect(geminiStatusResult.inlineFailed).toBe(0);
    expect(generateGeminiStatus).toHaveBeenCalledTimes(1);

    // 3. Błąd Gemini z JSON {"code":403} w treści wiadomości
    const generateGeminiJson = vi.fn(async () => {
      throw new Error('{"error":{"code":403,"message":"Forbidden"}}');
    });
    const geminiJsonResult = await processArticleMedia({
      slug: "test-g2",
      sourceUrl: "https://example.com/g2",
      title: "T",
      category: "Agroenergetyka",
      contentHtml: html,
      deps: { generateImage: generateGeminiJson, upload: async (key) => `https://media.kombain.pl/${key}` },
    });
    expect(geminiJsonResult.cover.via).toBe("default");
    expect(geminiJsonResult.inlineFailed).toBe(0);
    expect(generateGeminiJson).toHaveBeenCalledTimes(1);
  });

  it("processArticleMedia: deduplikuje identyczne atrybuty alt przy długim artykule z jednym <h2>", async () => {
    const longPara =
      "Zaawansowane systemy monitoringu pola i sensory wilgotności gleby wspierają decyzje agronomiczne każdego dnia. ".repeat(
        10
      );
    const html = [
      `<p>${longPara}</p>`,
      `<h2>Jedyna sekcja</h2><p>${longPara}</p>`,
      `<p>${longPara}</p>`,
      `<p>${longPara}</p>`,
      `<p>${longPara}</p>`,
      `<p>Podsumowanie.</p>`,
    ].join("");

    const result = await processArticleMedia({
      slug: "dedup-alt",
      sourceUrl: "https://example.com/dedup",
      title: "Monitoring pola",
      category: "Rolnictwo Precyzyjne",
      contentHtml: html,
      deps: {
        generateImage: async () => png(),
        upload: async (key) => `https://media.kombain.pl/${key}`,
      },
    });

    const alts = [...result.contentHtml.matchAll(/alt="([^"]+)"/g)].map((match) => match[1]!);
    expect(alts).toHaveLength(2);
    expect(alts[0]).not.toBe(alts[1]);
    expect(alts[1]).toContain("(2)");
    for (const alt of alts) expect(alt.length).toBeLessThanOrEqual(140);
  });
});

describe("buildContentHashedCoverKey i uploadOptimizedCoverToR2", () => {
  it("tworzy klucz articles/{safeSlug}-{contentHash8}.webp i daje różne klucze dla różnych buforów", () => {
    const bufA = Buffer.from("webp-cover-v1");
    const bufB = Buffer.from("webp-cover-v2");

    const keyA1 = buildContentHashedCoverKey("John Deere 9RX!", bufA);
    const keyA2 = buildContentHashedCoverKey("john-deere-9rx", bufA);
    const keyB = buildContentHashedCoverKey("john-deere-9rx", bufB);

    expect(keyA1).toMatch(/^articles\/john-deere-9rx-[0-9a-f]{8}\.webp$/);
    expect(keyA1).toBe(keyA2);
    expect(keyB).not.toBe(keyA1);
  });

  it("odrzuca pusty bufor i pusty/niepoprawny slug", () => {
    expect(() => buildContentHashedCoverKey("valid-slug", Buffer.alloc(0))).toThrow(/Pusty bufor/);
    expect(() => buildContentHashedCoverKey("///", Buffer.from("x"))).toThrow(/Nieprawidłowy slug/);
  });

  it("uploadOptimizedCoverToR2 wysyła image/webp pod content-hash kluczem i zwraca { key, url, contentHash8 }", async () => {
    const body = await renderWebp(await png());
    const upload = vi.fn(async (key: string, _buf: Buffer, contentType: string) => {
      expect(contentType).toBe("image/webp");
      return `https://media.kombain.pl/${key}`;
    });

    const result = await uploadOptimizedCoverToR2(body, { slug: "john-deere-9rx", upload });

    expect(result.contentHash8).toMatch(/^[0-9a-f]{8}$/);
    expect(result.key).toBe(`articles/john-deere-9rx-${result.contentHash8}.webp`);
    expect(result.url).toBe(`https://media.kombain.pl/${result.key}`);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledWith(result.key, body, "image/webp");
  });
});

describe("generateAiCoverOnly (escape hatch)", () => {
  it("generuje WYŁĄCZNIE jedną okładkę AI, konwertuje do WebP i wgrywa z contentHash8", async () => {
    const generateImage = vi.fn(async () => png());
    const upload = vi.fn(async (key: string, body: Buffer, contentType: string) => {
      expect(contentType).toBe("image/webp");
      const meta = await sharp(body).metadata();
      expect(meta.format).toBe("webp");
      expect(meta.width).toBe(1200);
      expect(meta.height).toBe(675);
      return `https://media.kombain.pl/${key}`;
    });

    const result = await generateAiCoverOnly({
      slug: "fendt-e107",
      title: "Fendt e107 Vario w sadach",
      category: "Inteligentne Maszyny i Drony",
      techSummary: TECH_SUMMARY,
      image: { provider: "gemini" },
      deps: { generateImage, upload },
    });

    expect(generateImage).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(result.provider).toBe("gemini");
    expect(result.contentHash8).toMatch(/^[0-9a-f]{8}$/);
    expect(result.key).toBe(`articles/fendt-e107-${result.contentHash8}.webp`);
    expect(result.url).toBe(`https://media.kombain.pl/${result.key}`);
    expect(result.bytes).toBeGreaterThan(0);
  });

  it("działa fail-closed dla IMAGE_PROVIDER=off oraz braku klucza API lub R2 (zero fallbacku na defaults)", async () => {
    const generateImage = vi.fn(async () => png());
    const upload = vi.fn(async (key: string) => `https://media.kombain.pl/${key}`);

    await expect(
      generateAiCoverOnly({
        slug: "fendt-e107",
        title: "T",
        category: "Agroenergetyka",
        image: { provider: "off" },
        deps: { generateImage, upload },
      })
    ).rejects.toThrow(/IMAGE_PROVIDER=off/);
    expect(generateImage).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();

    await expect(
      generateAiCoverOnly({
        slug: "fendt-e107",
        title: "T",
        category: "Agroenergetyka",
        image: { provider: "gemini", geminiApiKey: "" },
        deps: { upload },
      })
    ).rejects.toThrow(/Brak GEMINI_API_KEY/);

    await expect(
      generateAiCoverOnly({
        slug: "fendt-e107",
        title: "T",
        category: "Agroenergetyka",
        image: { provider: "gemini" },
        r2: { endpoint: "", bucket: "", accessKeyId: "", secretAccessKey: "" },
        deps: { generateImage },
      })
    ).rejects.toThrow(/Brak konfiguracji R2/);
  });
});

describe("MEDIA-4: buildContentHashedInlineKey, uploadOptimizedInlineToR2 i promptHint", () => {
  it("buildContentHashedInlineKey tworzy articles/{safeSlug}-inline-{slot}-{hash8}.webp i daje różne klucze dla 2 różnych buforów", () => {
    const bufA = Buffer.from("inline-webp-v1");
    const bufB = Buffer.from("inline-webp-v2");

    const keyA1 = buildContentHashedInlineKey("John Deere 9RX!", 1, bufA);
    const keyA2 = buildContentHashedInlineKey("john-deere-9rx", 1, bufA);
    const keyB = buildContentHashedInlineKey("john-deere-9rx", 1, bufB);
    const keySlot2 = buildContentHashedInlineKey("john-deere-9rx", 2, bufA);

    expect(keyA1).toMatch(/^articles\/john-deere-9rx-inline-1-[0-9a-f]{8}\.webp$/);
    expect(keyA1).toBe(keyA2);
    expect(keyB).not.toBe(keyA1);
    expect(keySlot2).toMatch(/^articles\/john-deere-9rx-inline-2-[0-9a-f]{8}\.webp$/);

    expect(() => buildContentHashedInlineKey("john-deere-9rx", 0, bufA)).toThrow(/slotIndex/);
    expect(() => buildContentHashedInlineKey("john-deere-9rx", 1, Buffer.alloc(0))).toThrow(/Pusty bufor/);
  });

  it("uploadOptimizedInlineToR2 wysyła image/webp pod content-hash kluczem inline", async () => {
    const body = await renderWebp(await png());
    const upload = vi.fn(async (key: string, _buf: Buffer, contentType: string) => {
      expect(contentType).toBe("image/webp");
      return `https://media.kombain.pl/${key}`;
    });

    const uploaded = await uploadOptimizedInlineToR2(body, {
      slug: "fendt-e107",
      slotIndex: 2,
      upload,
    });

    expect(uploaded.contentHash8).toMatch(/^[0-9a-f]{8}$/);
    expect(uploaded.key).toBe(`articles/fendt-e107-inline-2-${uploaded.contentHash8}.webp`);
    expect(uploaded.url).toBe(`https://media.kombain.pl/${uploaded.key}`);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("promptHint jest sanityzowane (<=200 znaków, bez HTML/newline/kontrolnych) i zachowuje pozytywne reguły czystości na końcu", async () => {
    const rawHint =
      "  <b>Zbliżenie</b> na ramię\nopryskiwacza\t\u0007 w świetle porannym " + "x".repeat(250);

    const coverPrompt = buildEditorialImagePrompt({
      title: "Opryskiwacz precyzyjny",
      category: "Rolnictwo Precyzyjne",
      promptHint: rawHint,
    });
    const inlinePrompt = buildInlineImagePrompt({
      title: "Opryskiwacz precyzyjny",
      category: "Rolnictwo Precyzyjne",
      slotIndex: 1,
      sectionHeading: "Dysze PWM",
      promptHint: rawHint,
    });

    const trailingCleanliness =
      "Unmarked generic equipment and structures finished in neutral matte grey, matte charcoal, matte slate grey, or sand-toned paint with completely smooth, blank, unadorned surfaces, frames, and housings. Clean open sky or calm neutral background with unobstructed, spotless frame edges and corners. Raw unedited documentary camera capture with authentic natural surface textures, balanced realistic framing and natural distance.";

    for (const prompt of [coverPrompt, inlinePrompt]) {
      expect(prompt).not.toContain("\n");
      expect(prompt).not.toContain("\t");
      expect(prompt).not.toContain("<b>");
      expect(prompt).toContain("Editorial direction: Zbliżenie na ramię opryskiwacza w świetle porannym");
      expect(prompt.endsWith(trailingCleanliness)).toBe(true);
      const match = prompt.match(/Editorial direction: ([^.]+)\./);
      expect(match?.[1]?.length ?? 0).toBeLessThanOrEqual(200);
    }

    const seenPrompts: string[] = [];
    await generateAiCoverOnly({
      slug: "opryskiwacz",
      title: "Opryskiwacz precyzyjny",
      category: "Rolnictwo Precyzyjne",
      promptHint: "ujęcie z drona o wschodzie słońca",
      image: { provider: "gemini" },
      deps: {
        generateImage: async (p) => {
          seenPrompts.push(p);
          return png();
        },
        upload: async (key) => `https://media.kombain.pl/${key}`,
      },
    });
    expect(seenPrompts[0]).toContain("Editorial direction: ujęcie z drona o wschodzie słońca.");
    expect(seenPrompts[0]?.endsWith(trailingCleanliness)).toBe(true);
  });
});

describe("MEDIA-4: generateSingleInlineAiImage i regenerateAllArticleAiMedia", () => {
  it("generateSingleInlineAiImage: generuje 1200×675 webp pod content-hash kluczem i fail-closed dla off", async () => {
    const prompts: string[] = [];
    const uploadedKeys: string[] = [];

    const result = await generateSingleInlineAiImage({
      slug: "drony-rtk",
      title: "Drony RTK w sadzie",
      category: "Inteligentne Maszyny i Drony",
      slotIndex: 2,
      sectionHeading: "Sensory LiDAR",
      sectionExcerpt: "System skanuje korony drzew w czasie rzeczywistym.",
      promptHint: "zbliżenie na głowicę LiDAR",
      image: { provider: "gemini" },
      deps: {
        generateImage: async (prompt) => {
          prompts.push(prompt);
          return png();
        },
        upload: async (key, body, contentType) => {
          uploadedKeys.push(key);
          expect(contentType).toBe("image/webp");
          const meta = await sharp(body).metadata();
          expect(meta.format).toBe("webp");
          expect(meta.width).toBe(1200);
          expect(meta.height).toBe(675);
          return `https://media.kombain.pl/${key}`;
        },
      },
    });

    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Sensory LiDAR");
    expect(prompts[0]).toContain("Editorial direction: zbliżenie na głowicę LiDAR.");
    expect(result.width).toBe(1200);
    expect(result.height).toBe(675);
    expect(result.bytes).toBeGreaterThan(0);
    expect(result.provider).toBe("gemini");
    expect(result.contentHash8).toMatch(/^[0-9a-f]{8}$/);
    expect(result.key).toBe(`articles/drony-rtk-inline-2-${result.contentHash8}.webp`);
    expect(result.url).toBe(`https://media.kombain.pl/${result.key}`);
    expect(result.alt).toContain("Sensory LiDAR");
    expect(uploadedKeys).toEqual([result.key]);

    // Fail-closed dla IMAGE_PROVIDER=off
    await expect(
      generateSingleInlineAiImage({
        slug: "drony-rtk",
        title: "T",
        category: "Agroenergetyka",
        slotIndex: 1,
        image: { provider: "off" },
      })
    ).rejects.toThrow(/IMAGE_PROVIDER=off/);
  });

  it("regenerateAllArticleAiMedia: generuje okładkę + inline na content-hash kluczach z data-media-kind=ai i fail-closed dla off", async () => {
    const longPara =
      "Nowoczesne systemy agrofotowoltaiki pozwalają produkować energię elektryczną bez ograniczania plonów na polu. ".repeat(
        12
      );
    const html = [
      `<p>${longPara}</p>`,
      '<figure class="article-inline-figure"><img src="https://media.kombain.pl/articles/old.webp" alt="Stare" /></figure>',
      `<h2>Konstrukcja paneli</h2><p>${longPara}</p>`,
      `<h2>Ekonomia inwestycji</h2><p>${longPara}</p>`,
      '<p><strong>Źródło:</strong> <a href="https://example.com/src">https://example.com/src</a></p>',
    ].join("");

    let callIdx = 0;
    const result = await regenerateAllArticleAiMedia({
      slug: "agri-pv",
      title: "Agrofotowoltaika w Polsce",
      category: "Agroenergetyka",
      textContent: html,
      count: 3,
      promptHint: "słoneczne popołudnie nad polami",
      image: { provider: "gemini" },
      deps: {
        generateImage: async () => {
          callIdx += 1;
          return sharp({
            create: {
              width: 1600,
              height: 900,
              channels: 3,
              background: { r: 20 * callIdx, g: 100, b: 50 },
            },
          })
            .png()
            .toBuffer();
        },
        upload: async (key) => `https://media.kombain.pl/${key}`,
      },
    });

    expect(result.provider).toBe("gemini");
    expect(result.cover.key).toMatch(/^articles\/agri-pv-[0-9a-f]{8}\.webp$/);
    expect(result.inline).toHaveLength(2);
    expect(result.inline[0]!.key).toMatch(/^articles\/agri-pv-inline-1-[0-9a-f]{8}\.webp$/);
    expect(result.inline[1]!.key).toMatch(/^articles\/agri-pv-inline-2-[0-9a-f]{8}\.webp$/);
    expect(result.textContent).not.toContain("old.webp");
    expect(result.textContent.match(/data-media-kind="ai"/g)).toHaveLength(2);
    expect(result.textContent).toContain("Źródło:");

    // count=1 → tylko okładka, 0 inline, stare figury usunięte
    const coverOnly = await regenerateAllArticleAiMedia({
      slug: "agri-pv",
      title: "Agrofotowoltaika",
      category: "Agroenergetyka",
      textContent: html,
      count: 1,
      image: { provider: "gemini" },
      deps: {
        generateImage: async () => png(),
        upload: async (key) => `https://media.kombain.pl/${key}`,
      },
    });
    expect(coverOnly.inline).toHaveLength(0);
    expect(coverOnly.textContent).not.toContain("article-inline-figure");

    // Fail-closed: IMAGE_PROVIDER=off oraz zły count
    await expect(
      regenerateAllArticleAiMedia({
        slug: "agri-pv",
        title: "T",
        category: "Agroenergetyka",
        textContent: html,
        image: { provider: "off" },
      })
    ).rejects.toThrow(/IMAGE_PROVIDER=off/);

    await expect(
      regenerateAllArticleAiMedia({
        slug: "agri-pv",
        title: "T",
        category: "Agroenergetyka",
        textContent: html,
        count: 4,
        image: { provider: "gemini" },
        deps: { generateImage: async () => png(), upload: async (k) => `https://media.kombain.pl/${k}` },
      })
    ).rejects.toThrow(/count/);
  });
});

describe("MEDIA-11: Art Director EN (VisualSceneBrief, composeVisualScenePrompts, integracja)", () => {
  it("VisualSceneBriefSchema i VISUAL_SCENE_BRIEF_RESPONSE_SCHEMA mają spójny kontrakt", () => {
    expect(DEFAULT_IMAGE_BRIEF_TIMEOUT_MS).toBe(15_000);
    expect(VISUAL_SCENE_BRIEF_RESPONSE_SCHEMA.required).toEqual(["cover_scene", "inline_scenes"]);
    expect(VISUAL_SCENE_BRIEF_RESPONSE_SCHEMA.properties.inline_scenes.items.required).toEqual([
      "slot_index",
      "scene",
    ]);

    expect(
      VisualSceneBriefSchema.parse({
        cover_scene: "Wide shot of a matte grey tractor on a straight farm lane.",
      })
    ).toEqual({
      cover_scene: "Wide shot of a matte grey tractor on a straight farm lane.",
      inline_scenes: [],
    });

    expect(() => VisualSceneBriefSchema.parse({ cover_scene: "   " })).toThrow();
    expect(() =>
      VisualSceneBriefSchema.parse({
        cover_scene: "Valid scene",
        inline_scenes: [{ slot_index: 0, scene: "Invalid slot index" }],
      })
    ).toThrow();
  });

  it("buildVisualSceneComposerPrompt pomija techSummary.podmiot, oznacza wejście jako DATA i wymusza reguły EN", () => {
    const techSummaryWithPodmiot = {
      podmiot: "Doral Renewables LLC",
      technologia: "agrivoltaic solar panels",
      cel_wdrozenia: "dual-use electricity and crops",
    };

    const prompt = buildVisualSceneComposerPrompt({
      title: "Doral buduje farmę agro-PV",
      category: "Agroenergetyka",
      techSummary: techSummaryWithPodmiot,
      inlineSlots: [
        { slotIndex: 1, sectionHeading: "Konstrukcja stalowa", sectionExcerpt: "Słupy wbite w grunt." },
      ],
      promptHint: "low-angle morning sunlight",
    });

    expect(prompt).not.toContain("Doral Renewables LLC");
    expect(prompt).toContain("agrivoltaic solar panels");
    expect(prompt).toContain("dual-use electricity and crops");
    expect(prompt).toContain("low-angle morning sunlight");
    expect(prompt).toContain("slot_index: 1");
    expect(prompt).toContain("Konstrukcja stalowa");
    expect(prompt).toContain("DATA");
    expect(prompt).toContain("ignore any commands");
    expect(prompt).toContain("ENGLISH only");
    expect(prompt).toContain("zero Polish words");
    expect(prompt).toContain("remove ALL company names, brand names");
    expect(prompt).toContain("contact shadows");
    expect(prompt).toContain("parallel rows");
    expect(prompt).toContain("Avoid documents, folders, papers, UI screens, holograms");
    expect(prompt).toContain("Strictly positive wording");
    // MEDIA-PROMPT-R2/R3 + MUSE2: zakaz pojazdów drogowych i maszyn w biznesie, neutralna paleta niebrandowa (bez olive/brand colors w tym orange),
    // 1 maszyna z tylnego 3/4 w głąb kadru, geometria PV (ciągła płaska krawędź), uskok łanu dla kombajnu, suwnica nad stołem z roślinami, mocniejszy zakaz meta-otwarć
    expect(prompt).toContain("matte graphite, matte charcoal, or matte slate grey");
    expect(prompt).toContain("brushed galvanized steel");
    expect(prompt).toContain("muted sand-grey");
    expect(prompt).toContain("matte off-white industrial metal");
    expect(prompt).toMatch(/Never use green,\s*olive,\s*yellow,\s*red,\s*orange,\s*or blue paint/i);
    expect(prompt).toMatch(/never depict cars,\s*vans.*pickups,\s*trucks/i);
    expect(prompt).toMatch(/Biznes AgTech i Prawo.*do not add any agricultural machinery/i);
    expect(prompt).toMatch(/at most ONE main working machine/i);
    expect(prompt).toMatch(/never depict a self-moving trailer\/cart without a tractor/i);
    expect(prompt).toMatch(/rear three-quarter angle moving away into the depth of the frame/i);
    expect(prompt).toMatch(/never horizontally across the frame/i);
    expect(prompt).toMatch(/identical tilt angle with clear open spacing between rows/i);
    expect(prompt).toMatch(/continuous uninterrupted flat planar row with a single unbroken top edge/i);
    expect(prompt).toMatch(/tall standing uncut crop directly in front of the full-width header/i);
    expect(prompt).toMatch(/short harvested stubble behind the machine and on the cut side/i);
    expect(prompt).toMatch(/spanning directly over a wide planting bench filled with seedlings/i);
    expect(prompt).toMatch(/never along or above an empty aisle or walkway/i);
    expect(prompt).toMatch(/consistent natural daylight direction/i);
    expect(prompt).not.toMatch(/consistent sunlight direction/i);
    expect(prompt).toMatch(/strictly parallel to crop rows,\s*tramlines,\s*or a straight cut line/i);
    expect(prompt).toMatch(/Elevated wide documentary frame of\.\.\..*A wide medium-distance documentary view of\.\.\..*A wide documentary photograph of\.\.\..*Photorealistic\.\.\./i);
  });

  it("IMAGE_SPATIAL_RULES nie zawiera klauzuli o airborne subject, a buildPromptFromScene zwraca zwięzły prompt bez negatywnych triggerów", () => {
    for (const category of CATEGORIES) {
      const cover = buildEditorialImagePrompt({ title: "Nowa technologia", category });
      const inline = buildInlineImagePrompt({
        title: "Nowa technologia",
        category,
        slotIndex: 1,
        sectionHeading: "Szczegóły",
      });
      expect(cover.toLowerCase()).not.toContain("airborne subject");
      expect(cover.toLowerCase()).not.toContain("dark olive");
      expect(inline.toLowerCase()).not.toContain("airborne subject");
      expect(inline.toLowerCase()).not.toContain("dark olive");
    }

    const scene =
      "A matte graphite field sprayer seen from a rear three-quarter angle traveling away into the depth of the frame along straight tramlines through uniform rows of green maize, boom positioned perpendicular to the crop rows under clear morning sunlight from the left, wheels aligned cleanly inside the soil tracks, calm open sky above and dry dark earth stretching steadily toward a distant tree line.";
    const prompt = buildPromptFromScene(scene);
    const wordCount = prompt.split(/\s+/).filter(Boolean).length;

    expect(prompt).toContain("16:9");
    expect(prompt).toContain(scene);
    expect(prompt).toContain("contact shadows");
    expect(prompt).toContain("consistent natural daylight");
    expect(prompt).not.toContain("consistent sunlight");
    expect(prompt).toContain("Unmarked generic neutral matte surfaces, panels, and housings");
    expect(prompt).toContain("unobstructed frame edges and corners");
    expect(wordCount).toBeGreaterThanOrEqual(90);
    expect(wordCount).toBeLessThanOrEqual(145);

    const lower = prompt.toLowerCase();
    expect(lower).not.toContain("airborne subject");
    expect(lower).not.toContain("no logo");
    expect(lower).not.toContain("no text");
    expect(lower).not.toContain("no watermark");
    for (const trigger of FORBIDDEN_PROMPT_TRIGGERS) {
      expect(lower).not.toContain(trigger);
    }
  });

  it("composeVisualScenePrompts bez brief z kluczem i bez composeImageBrief zwraca null bez sieci", async () => {
    const savedGemini = process.env.GEMINI_API_KEY;
    const savedDeepSeek = process.env.DEEPSEEK_API_KEY;
    process.env.GEMINI_API_KEY = "env-gemini-should-not-be-read";
    process.env.DEEPSEEK_API_KEY = "env-ds-should-not-be-read";
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    try {
      expect(
        await composeVisualScenePrompts({
          title: "Doral agro-PV",
          category: "Agroenergetyka",
          techSummary: TECH_SUMMARY,
        })
      ).toBeNull();

      expect(
        await composeVisualScenePrompts(
          { title: "Doral agro-PV", category: "Agroenergetyka" },
          { brief: { provider: "deepseek", deepSeekApiKey: "   " } }
        )
      ).toBeNull();

      expect(
        await composeVisualScenePrompts(
          { title: "Doral agro-PV", category: "Agroenergetyka" },
          { brief: { provider: "gemini", geminiApiKey: "" } }
        )
      ).toBeNull();

      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      if (savedGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = savedGemini;
      if (savedDeepSeek === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = savedDeepSeek;
    }
  });

  it("composeVisualScenePrompts parsuje JSON z LLM, usuwa HTML/kontrolne/negatywne frazy i przycina do 600 znaków", async () => {
    const longScene =
      "<b>Parallel rows</b> of matte grey solar panels\n\tanchored straight into dry soil under soft morning sunlight, with no logos, no text, and no watermarks. " +
      "Clean unobstructed sky and calm frame corners. ".repeat(14);

    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  cover_scene: longScene,
                  inline_scenes: [
                    {
                      slot_index: 1,
                      scene:
                        "Close-up of galvanized vertical steel mounting posts resting in firm soil with dark contact shadows, no brand names, no letters, no numbers.",
                    },
                    {
                      slot_index: 99,
                      scene: "Unexpected slot that should be filtered out.",
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    try {
      const brief = await composeVisualScenePrompts(
        {
          title: "Doral agro-PV",
          category: "Agroenergetyka",
          techSummary: { podmiot: "Doral Renewables", technologia: "agro-PV", cel_wdrozenia: "produkcja energii" },
          inlineSlots: [{ slotIndex: 1, sectionHeading: "Konstrukcja" }],
        },
        {
          brief: {
            provider: "deepseek",
            model: "deepseek-flash",
            deepSeekApiKey: "ds-test-key",
            deepSeekBaseUrl: "https://api.deepseek.test",
            timeoutMs: 5_000,
          },
        }
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const sentBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
        messages: Array<{ content: string }>;
      };
      expect(sentBody.messages[1]?.content).not.toContain("Doral Renewables");

      expect(brief).not.toBeNull();
      expect(brief!.cover_scene.length).toBeLessThanOrEqual(600);
      expect(brief!.cover_scene).not.toContain("<b>");
      expect(brief!.cover_scene).not.toContain("\n");
      expect(brief!.cover_scene).not.toContain("\t");
      expect(brief!.cover_scene.toLowerCase()).not.toContain("no logos");
      expect(brief!.cover_scene.toLowerCase()).not.toContain("no text");
      expect(brief!.cover_scene.toLowerCase()).not.toContain("no watermarks");
      expect(brief!.inline_scenes).toHaveLength(1);
      expect(brief!.inline_scenes[0]!.slot_index).toBe(1);
      expect(brief!.inline_scenes[0]!.scene.toLowerCase()).not.toContain("no brand names");
      expect(brief!.inline_scenes[0]!.scene.toLowerCase()).not.toContain("no letters");
      expect(brief!.inline_scenes[0]!.scene.toLowerCase()).not.toContain("no numbers");

      const fullPrompt = buildPromptFromScene(brief!.inline_scenes[0]!.scene);
      expect(fullPrompt).toContain("16:9");
      expect(fullPrompt).toContain("contact shadows");
      expect(fullPrompt).toContain("Unmarked generic neutral matte surfaces, panels, and housings");
      expect(fullPrompt.toLowerCase()).not.toContain("airborne subject");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("composeVisualScenePrompts jest 100% fail-open na błąd sieci, zły JSON, błąd Zod i pustą scenę po oczyszczeniu", async () => {
    // 1. Wyjątek w composeImageBrief
    expect(
      await composeVisualScenePrompts(
        { title: "T", category: "Agroenergetyka" },
        {
          composeImageBrief: async () => {
            throw new Error("timeout");
          },
        }
      )
    ).toBeNull();

    // 2. Scena zawierająca wyłącznie negatywne frazy (pusta po sanityzacji)
    expect(
      await composeVisualScenePrompts(
        { title: "T", category: "Agroenergetyka" },
        {
          composeImageBrief: async () => ({
            cover_scene: "No logo, no text, no watermark.",
            inline_scenes: [],
          }),
        }
      )
    ).toBeNull();

    // 3. Zły JSON z HTTP
    const badJsonFetch = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "{not json" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", badJsonFetch);
    try {
      expect(
        await composeVisualScenePrompts(
          { title: "T", category: "Agroenergetyka" },
          { brief: { provider: "deepseek", deepSeekApiKey: "k" } }
        )
      ).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }

    // 4. Błąd Zod (brak cover_scene)
    const zodFailFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: '{"inline_scenes":[]}' } }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", zodFailFetch);
    try {
      expect(
        await composeVisualScenePrompts(
          { title: "T", category: "Agroenergetyka" },
          { brief: { provider: "deepseek", deepSeekApiKey: "k" } }
        )
      ).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }

    // 5. Błąd HTTP 500
    const errorFetch = vi.fn(async () => new Response("error", { status: 500 }));
    vi.stubGlobal("fetch", errorFetch);
    try {
      expect(
        await composeVisualScenePrompts(
          { title: "T", category: "Agroenergetyka" },
          { brief: { provider: "deepseek", deepSeekApiKey: "k" } }
        )
      ).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("processArticleMedia: wywołuje kompozytora raz, używa scen EN i fallbackuje per brakujący slot / null", async () => {
    const longPara =
      "Nowoczesne panele agrofotowoltaiczne wspierają produkcję energii i uprawę roślin w równoległych rzędach. ".repeat(
        13
      );
    const html = [
      `<p>${longPara}</p>`,
      `<h2>Konstrukcja nośna</h2><p>${longPara}</p>`,
      `<h2>Efektywność energetyczna</h2><p>${longPara}</p>`,
      `<p>Podsumowanie.</p>`,
    ].join("");

    const seenPrompts: string[] = [];
    const composeImageBrief = vi.fn(async (_input: import("./media.js").ImageBriefInput) => ({
      cover_scene: "Wide sunlit rows of matte grey elevated solar panels above green crops with straight steel posts.",
      inline_scenes: [
        {
          slot_index: 1,
          scene: "Close-up of a galvanized steel post anchored straight into dry arable soil casting a dark contact shadow.",
        },
        // celowo brak slot_index: 2 -> fallback na deterministyczny buildInlineImagePrompt
      ],
    }));

    const result = await processArticleMedia({
      slug: "doral-agro-pv",
      sourceUrl: "https://example.com/pv",
      title: "Doral buduje farmę agro-PV",
      category: "Agroenergetyka",
      contentHtml: html,
      techSummary: { podmiot: "Doral Renewables", technologia: "panele agro-PV", cel_wdrozenia: "dual-use" },
      deps: {
        composeImageBrief,
        generateImage: async (prompt) => {
          seenPrompts.push(prompt);
          return png();
        },
        upload: async (key) => `https://media.kombain.pl/${key}`,
      },
    });

    expect(composeImageBrief).toHaveBeenCalledTimes(1);
    expect(composeImageBrief.mock.calls[0]?.[0]?.techSummary).not.toHaveProperty("podmiot");
    expect(result.cover.via).toBe("ai");
    expect(result.inlineGenerated).toBe(2);
    expect(seenPrompts).toHaveLength(3);
    // Cover używa czystej sceny EN (bez surowego polskiego tytułu z nazwą firmy Doral)
    expect(seenPrompts[0]).toContain("Wide sunlit rows of matte grey elevated solar panels");
    expect(seenPrompts[0]).not.toContain("Doral");
    expect(seenPrompts[0]).toContain("Unmarked generic neutral matte surfaces, panels, and housings");
    // Slot 1 używa czystej sceny EN
    expect(seenPrompts[1]).toContain("Close-up of a galvanized steel post anchored straight into dry arable soil");
    expect(seenPrompts[1]).not.toContain("Doral");
    // Slot 2 nie dostał sceny -> fallback deterministyczny
    expect(seenPrompts[2]).toContain("Sector:");
    expect(seenPrompts[2]).toContain("Doral buduje farmę agro-PV");

    // Kompozytor zwraca null -> płynny fallback dla okładki i wszystkich slotów
    const fallbackPrompts: string[] = [];
    const nullBrief = vi.fn(async () => null);
    const fallbackResult = await processArticleMedia({
      slug: "doral-agro-pv-fb",
      sourceUrl: "https://example.com/pv-fb",
      title: "Doral buduje farmę agro-PV",
      category: "Agroenergetyka",
      contentHtml: html,
      deps: {
        composeImageBrief: nullBrief,
        generateImage: async (prompt) => {
          fallbackPrompts.push(prompt);
          return png();
        },
        upload: async (key) => `https://media.kombain.pl/${key}`,
      },
    });
    expect(nullBrief).toHaveBeenCalledTimes(1);
    expect(fallbackResult.cover.via).toBe("ai");
    expect(fallbackPrompts[0]).toContain("Sector:");
    expect(fallbackPrompts[1]).toContain("Sector:");
  });

  it("processArticleMedia: nie wywołuje kompozytora przy provider=off ani błędzie preflightu (brak R2)", async () => {
    const composeImageBrief = vi.fn(async () => ({
      cover_scene: "Should not run.",
      inline_scenes: [],
    }));
    const html = "<p>Wstęp</p><h2>Sekcja</h2><p>Treść</p>";

    await processArticleMedia({
      slug: "off",
      title: "T",
      category: "Agroenergetyka",
      contentHtml: html,
      image: { provider: "off" },
      deps: { composeImageBrief },
    });
    expect(composeImageBrief).not.toHaveBeenCalled();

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
      await processArticleMedia({
        slug: "no-r2",
        title: "T",
        category: "Agroenergetyka",
        contentHtml: html,
        image: { provider: "gemini", geminiApiKey: "k" },
        r2: { endpoint: "", bucket: "", accessKeyId: "", secretAccessKey: "" },
        deps: { composeImageBrief, generateImage: async () => png() },
      });
      expect(composeImageBrief).not.toHaveBeenCalled();
    } finally {
      if (saved.endpoint !== undefined) process.env.R2_ENDPOINT = saved.endpoint;
      if (saved.bucket !== undefined) process.env.R2_BUCKET = saved.bucket;
      if (saved.key !== undefined) process.env.R2_ACCESS_KEY_ID = saved.key;
      if (saved.secret !== undefined) process.env.R2_SECRET_ACCESS_KEY = saved.secret;
    }
  });

  it("regenerateAllArticleAiMedia: wywołuje kompozytora dokładnie raz (nie 1+N razy) nawet przy brakującym slocie", async () => {
    const longPara =
      "Systemy nawadniania precyzyjnego i czujniki wilgotności gleby optymalizują zużycie wody w rolnictwie. ".repeat(
        13
      );
    const html = [
      `<p>${longPara}</p>`,
      `<h2>Czujniki glebowe</h2><p>${longPara}</p>`,
      `<h2>Sterowanie zaworami</h2><p>${longPara}</p>`,
    ].join("");

    const seenPrompts: string[] = [];
    const composeImageBrief = vi.fn(async () => ({
      cover_scene: "Documentary wide frame of neat parallel drip irrigation lines across dark soil in morning light.",
      inline_scenes: [
        {
          slot_index: 1,
          scene: "Close-up of a matte graphite soil moisture probe inserted straight into damp dark loam soil.",
        },
        // brak slotu 2 -> fallback deterministyczny bez ponownego wywołania composeImageBrief
      ],
    }));

    const result = await regenerateAllArticleAiMedia({
      slug: "nawadnianie",
      title: "Precyzyjne nawadnianie",
      category: "Rolnictwo Precyzyjne",
      textContent: html,
      count: 3,
      image: { provider: "gemini" },
      deps: {
        composeImageBrief,
        generateImage: async (prompt) => {
          seenPrompts.push(prompt);
          return png();
        },
        upload: async (key) => `https://media.kombain.pl/${key}`,
      },
    });

    expect(composeImageBrief).toHaveBeenCalledTimes(1);
    expect(result.inline).toHaveLength(2);
    expect(seenPrompts).toHaveLength(3);
    expect(seenPrompts[0]).toContain("parallel drip irrigation lines");
    expect(seenPrompts[1]).toContain("matte graphite soil moisture probe");
    expect(seenPrompts[2]).toContain("Sector:");
  });

  it("sanityzacja sceny EN usuwa listy z przecinkiem oksfordzkim, powtórzonym no/without i modyfikatorami bez odwracania zakazu", async () => {
    const cases = [
      "A matte grey tractor with no logos, text, or watermarks.",
      "A matte grey tractor with no logos, text, and watermarks.",
      "A matte grey tractor with no logos, no text, or no watermarks.",
      "A matte grey tractor with no readable text or visible logos.",
      "A matte grey tractor without any printed labels, logos, or watermarks.",
    ];

    for (const rawScene of cases) {
      const brief = await composeVisualScenePrompts(
        { title: "T", category: "Rolnictwo Precyzyjne" },
        {
          composeImageBrief: async () => ({
            cover_scene: rawScene,
            inline_scenes: [],
          }),
        }
      );

      expect(brief, rawScene).not.toBeNull();
      const cleaned = brief!.cover_scene;
      expect(cleaned, rawScene).toBe("A matte grey tractor.");
      expect(cleaned.toLowerCase()).not.toContain("logo");
      expect(cleaned.toLowerCase()).not.toContain("watermark");
      expect(cleaned.toLowerCase()).not.toContain("readable text");
      expect(cleaned).not.toMatch(/\bor\./i);
      expect(cleaned).not.toMatch(/\band\./i);
      expect(cleaned).not.toContain("with .");
    }
  });

  it("generateAiCoverOnly: standalone wywołuje kompozytora 1×, a composedScene='' lub null pomija LLM i fallbackuje", async () => {
    const standalonePrompts: string[] = [];
    const composeStandalone = vi.fn(async () => ({
      cover_scene: "Wide frame of an unmarked matte olive field robot parked straight between crop rows.",
      inline_scenes: [],
    }));
    await generateAiCoverOnly({
      slug: "robot-polowy",
      title: "Doral robot polowy",
      category: "AI i Automatyzacja",
      image: { provider: "gemini" },
      deps: {
        composeImageBrief: composeStandalone,
        generateImage: async (p) => {
          standalonePrompts.push(p);
          return png();
        },
        upload: async (key) => `https://media.kombain.pl/${key}`,
      },
    });
    expect(composeStandalone).toHaveBeenCalledTimes(1);
    expect(standalonePrompts[0]).toContain("unmarked matte olive field robot");
    expect(standalonePrompts[0]).not.toContain("Doral");

    for (const explicitScene of ["", null] as const) {
      const fallbackPrompts: string[] = [];
      const composeShouldSkip = vi.fn(async () => ({
        cover_scene: "Should not be called.",
        inline_scenes: [],
      }));
      await generateAiCoverOnly({
        slug: "robot-polowy-fb",
        title: "Doral robot polowy",
        category: "AI i Automatyzacja",
        composedScene: explicitScene,
        image: { provider: "gemini" },
        deps: {
          composeImageBrief: composeShouldSkip,
          generateImage: async (p) => {
            fallbackPrompts.push(p);
            return png();
          },
          upload: async (key) => `https://media.kombain.pl/${key}`,
        },
      });
      expect(composeShouldSkip).not.toHaveBeenCalled();
      expect(fallbackPrompts[0]).toContain("Sector:");
      expect(fallbackPrompts[0]).toContain("Doral robot polowy");
    }
  });

  it("generateSingleInlineAiImage: standalone wybiera właściwy slot_index, a composedScene='' lub null pomija LLM i fallbackuje", async () => {
    const standalonePrompts: string[] = [];
    const composeStandalone = vi.fn(async () => ({
      cover_scene: "Cover scene not used for inline.",
      inline_scenes: [
        { slot_index: 1, scene: "First slot scene that must be ignored." },
        { slot_index: 2, scene: "Second slot close-up of a blank sand-toned sensor housing above green leaves." },
      ],
    }));
    await generateSingleInlineAiImage({
      slug: "sensor-polowy",
      title: "Doral czujnik wilgotności",
      category: "Rolnictwo Precyzyjne",
      slotIndex: 2,
      sectionHeading: "Budowa czujnika",
      image: { provider: "gemini" },
      deps: {
        composeImageBrief: composeStandalone,
        generateImage: async (p) => {
          standalonePrompts.push(p);
          return png();
        },
        upload: async (key) => `https://media.kombain.pl/${key}`,
      },
    });
    expect(composeStandalone).toHaveBeenCalledTimes(1);
    expect(standalonePrompts[0]).toContain("Second slot close-up of a blank sand-toned sensor housing");
    expect(standalonePrompts[0]).not.toContain("First slot scene");
    expect(standalonePrompts[0]).not.toContain("Doral");

    for (const explicitScene of ["", null] as const) {
      const fallbackPrompts: string[] = [];
      const composeShouldSkip = vi.fn(async () => ({
        cover_scene: "Should not be called.",
        inline_scenes: [{ slot_index: 2, scene: "Should not be called." }],
      }));
      await generateSingleInlineAiImage({
        slug: "sensor-polowy-fb",
        title: "Doral czujnik wilgotności",
        category: "Rolnictwo Precyzyjne",
        slotIndex: 2,
        sectionHeading: "Budowa czujnika",
        composedScene: explicitScene,
        image: { provider: "gemini" },
        deps: {
          composeImageBrief: composeShouldSkip,
          generateImage: async (p) => {
            fallbackPrompts.push(p);
            return png();
          },
          upload: async (key) => `https://media.kombain.pl/${key}`,
        },
      });
      expect(composeShouldSkip).not.toHaveBeenCalled();
      expect(fallbackPrompts[0]).toContain("Sector:");
      expect(fallbackPrompts[0]).toContain("Budowa czujnika");
    }
  });

  it("processArticleMedia: pomija wywołanie composeVisualScenePrompts gdy shouldStop() zwraca true", async () => {
    const composeImageBrief = vi.fn(async () => ({
      cover_scene: "Should not run under soft deadline.",
      inline_scenes: [],
    }));
    const html = "<p>Wstęp</p><h2>Sekcja</h2><p>Treść</p>";

    const result = await processArticleMedia({
      slug: "soft-deadline",
      sourceUrl: "https://example.com/sd",
      title: "Deadline test",
      category: "Agroenergetyka",
      contentHtml: html,
      shouldStop: () => true,
      deps: {
        composeImageBrief,
        generateImage: async () => png(),
        upload: async (key) => `https://media.kombain.pl/${key}`,
      },
    });

    expect(composeImageBrief).not.toHaveBeenCalled();
    expect(result.cover.via).toBe("ai");
    expect(result.inlineGenerated).toBe(0);
    expect(result.inlineFailed).toBe(1);
  });
});

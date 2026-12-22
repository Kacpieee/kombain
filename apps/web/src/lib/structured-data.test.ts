import { describe, expect, it } from "vitest";
import {
  SITE_NAME,
  SITE_ORIGIN,
  buildArticleJsonLd,
  buildBreadcrumbListJsonLd,
  buildOrganizationJsonLd,
  buildWebSiteJsonLd,
  serializeJsonLd,
  shouldEmitJsonLd,
  toIsoDateTime,
  websiteJsonLdEntries,
} from "./structured-data.js";

const ARTICLE_INPUT = {
  title: "Autonomiczny kombajn z AI w polu",
  description: "Zwięzłe podsumowanie artykułu o autonomicznym kombajnie.",
  canonicalUrl: "https://kombain.pl/artykul/autonomiczny-kombajn-z-ai-w-polu",
  imageUrl: "https://media.kombain.pl/articles/autonomiczny-kombajn-abc12345.webp",
  publishedAt: "2026-12-22T10:15:30.000Z",
  categoryName: "AI i automatyzacja",
};

describe("buildWebSiteJsonLd", () => {
  it("ma wymagane pola WebSite z marką KombAIn.pl i kanonicznym originem", () => {
    const schema = buildWebSiteJsonLd();
    expect(schema["@type"]).toBe("WebSite");
    expect(schema.name).toBe("KombAIn.pl");
    expect(schema.url).toBe("https://kombain.pl/");
    expect(schema.inLanguage).toBe("pl-PL");
  });

  it("nie zawiera fikcyjnej SearchAction ani potentialAction", () => {
    const schema = buildWebSiteJsonLd();
    expect(schema).not.toHaveProperty("potentialAction");
    expect(JSON.stringify(schema)).not.toMatch(/SearchAction/i);
  });

  it("publisher wskazuje na węzeł Organization portalu", () => {
    const schema = buildWebSiteJsonLd();
    expect(schema.publisher).toEqual({ "@id": "https://kombain.pl/#organization" });
  });
});

describe("websiteJsonLdEntries", () => {
  it("pierwsza strona listingu `/` dostaje WebSite (canonical i treść dotyczą portalu)", () => {
    const entries = websiteJsonLdEntries(true);
    expect(entries).toHaveLength(1);
    expect(entries[0]["@type"]).toBe("WebSite");
    expect(entries[0].url).toBe("https://kombain.pl/");
  });

  it("strony ?page=2..N nie dostają WebSite (ich canonical i treść dotyczą strony N)", () => {
    expect(websiteJsonLdEntries(false)).toEqual([]);
  });
});

describe("buildOrganizationJsonLd", () => {
  it("ma wymagane pola Organization z absolutnymi URL-ami", () => {
    const schema = buildOrganizationJsonLd();
    expect(schema["@type"]).toBe("Organization");
    expect(schema.name).toBe(SITE_NAME);
    expect(schema.url).toBe(`${SITE_ORIGIN}/`);
    expect(schema.logo).toBe("https://kombain.pl/images/kombain-logo.png");
    expect(String(schema.logo)).toMatch(/^https:\/\//);
  });

  it("nie zawiera wymyślonych sameAs ani profili społecznościowych", () => {
    const schema = buildOrganizationJsonLd();
    expect(schema).not.toHaveProperty("sameAs");
  });
});

describe("buildArticleJsonLd", () => {
  it("ma wszystkie wymagane pola Article z realnych danych fetchera", () => {
    const schema = buildArticleJsonLd(ARTICLE_INPUT);
    expect(schema["@type"]).toBe("Article");
    expect(schema.headline).toBe(ARTICLE_INPUT.title);
    expect(schema.description).toBe(ARTICLE_INPUT.description);
    expect(schema.image).toEqual([ARTICLE_INPUT.imageUrl]);
    expect(schema.datePublished).toBe("2026-12-22T10:15:30.000Z");
    expect(schema.articleSection).toBe(ARTICLE_INPUT.categoryName);
  });

  it("author i publisher to Organization KombAIn.pl (ten sam węzeł @id)", () => {
    const schema = buildArticleJsonLd(ARTICLE_INPUT);
    const author = schema.author as Record<string, unknown>;
    const publisher = schema.publisher as Record<string, unknown>;
    expect(author["@type"]).toBe("Organization");
    expect(author.name).toBe("KombAIn.pl");
    expect(publisher["@type"]).toBe("Organization");
    expect(publisher.name).toBe("KombAIn.pl");
    expect(author["@id"]).toBe(publisher["@id"]);
  });

  it("mainEntityOfPage i url są zgodne z canonical (absolutny URL)", () => {
    const schema = buildArticleJsonLd(ARTICLE_INPUT);
    expect(schema.mainEntityOfPage).toBe(ARTICLE_INPUT.canonicalUrl);
    expect(schema.url).toBe(ARTICLE_INPUT.canonicalUrl);
    expect(String(schema.url)).toMatch(/^https:\/\/kombain\.pl\//);
  });

  it("nie zawiera wymyślonych dateModified, sameAs, ocen ani recenzji", () => {
    const schema = buildArticleJsonLd(ARTICLE_INPUT);
    for (const key of ["dateModified", "sameAs", "aggregateRating", "review"]) {
      expect(schema).not.toHaveProperty(key);
    }
  });

  it("pomija pola dla brakujących danych (image, publishedAt, kategoria)", () => {
    const schema = buildArticleJsonLd({
      ...ARTICLE_INPUT,
      imageUrl: null,
      publishedAt: null,
      categoryName: null,
    });
    expect(schema).not.toHaveProperty("image");
    expect(schema).not.toHaveProperty("datePublished");
    expect(schema).not.toHaveProperty("articleSection");
  });

  it("pomija datePublished przy błędnej dacie zamiast zgadywać", () => {
    const schema = buildArticleJsonLd({ ...ARTICLE_INPUT, publishedAt: "nie-data" });
    expect(schema).not.toHaveProperty("datePublished");
  });
});

describe("buildBreadcrumbListJsonLd", () => {
  it("numeruje position od 1, krok co 1, w kolejności wpisów", () => {
    const schema = buildBreadcrumbListJsonLd([
      { name: "Strona główna", url: "https://kombain.pl/" },
      { name: "AI i automatyzacja", url: "https://kombain.pl/kategoria/ai-i-automatyzacja" },
      { name: "Artykuł", url: "https://kombain.pl/artykul/artykul" },
    ]);
    const items = schema.itemListElement as Array<Record<string, unknown>>;
    expect(schema["@type"]).toBe("BreadcrumbList");
    expect(items.map((item) => item.position)).toEqual([1, 2, 3]);
    expect(items.map((item) => item["@type"])).toEqual(["ListItem", "ListItem", "ListItem"]);
    expect(items.map((item) => item.name)).toEqual(["Strona główna", "AI i automatyzacja", "Artykuł"]);
  });

  it("wszystkie URL-e okruszków są absolutne i bez pozostałości (białe znaki, podwójne ukośniki)", () => {
    const schema = buildBreadcrumbListJsonLd([
      { name: "Strona główna", url: "https://kombain.pl/" },
      { name: "Kategoria", url: "https://kombain.pl/kategoria/ai-i-automatyzacja" },
    ]);
    const items = schema.itemListElement as Array<Record<string, unknown>>;
    for (const item of items) {
      const url = String(item.item);
      expect(url).toMatch(/^https:\/\/kombain\.pl\//);
      expect(url).toBe(url.trim());
      expect(url).not.toContain("//kombain.pl//");
    }
    expect(items[0].item).toBe("https://kombain.pl/");
  });

  it("obsługuje skrajne przypadki: jeden okruszek i pusta lista", () => {
    const single = buildBreadcrumbListJsonLd([{ name: "Strona główna", url: "https://kombain.pl/" }]);
    expect(single.itemListElement).toHaveLength(1);
    expect((single.itemListElement as Array<Record<string, unknown>>)[0].position).toBe(1);

    const empty = buildBreadcrumbListJsonLd([]);
    expect(empty.itemListElement).toEqual([]);
  });
});

describe("serializeJsonLd", () => {
  it("daje poprawny JSON z round-tripem przez JSON.parse", () => {
    const schema = buildArticleJsonLd(ARTICLE_INPUT);
    const serialized = serializeJsonLd(schema);
    expect(JSON.parse(serialized)).toEqual(schema);
  });

  it("escaping uniemożliwia przerwanie script przez </script> w treści", () => {
    const malicious = buildArticleJsonLd({
      ...ARTICLE_INPUT,
      title: "X </script><script>alert(1)</script> Y",
    });
    const serialized = serializeJsonLd(malicious);
    expect(serialized.toLowerCase()).not.toContain("</script");
    expect(serialized).not.toContain("<script");
    expect(serialized).toContain("\\u003c");
    // Po parsowaniu treść wraca do oryginału — dane nie są tracone.
    expect(JSON.parse(serialized)).toEqual(malicious);
  });

  it("escapuje znaki specjalne: <, > oraz separatory U+2028/U+2029", () => {
    const serialized = serializeJsonLd({ a: "<b>\u2028\u2029 & \"czonek\"" });
    expect(serialized).not.toContain("<");
    expect(serialized).not.toContain(">");
    expect(serialized).toContain("\\u2028");
    expect(serialized).toContain("\\u2029");
    expect(JSON.parse(serialized)).toEqual({ a: "<b>\u2028\u2029 & \"czonek\"" });
  });

  it("escapuje polskie znaki i emoji bez utraty danych", () => {
    const value = { name: "Zażółć gęślą jaźń 🚜" };
    expect(JSON.parse(serializeJsonLd(value))).toEqual(value);
  });
});

describe("shouldEmitJsonLd", () => {
  it("blokuje JSON-LD na 404 i stronach noindex, przepuszcza indeksowalne", () => {
    expect(shouldEmitJsonLd(false)).toBe(true);
    expect(shouldEmitJsonLd(null)).toBe(true);
    expect(shouldEmitJsonLd(undefined)).toBe(true);
    expect(shouldEmitJsonLd(true)).toBe(false);
    expect(shouldEmitJsonLd("noindex,follow")).toBe(false);
  });
});

describe("toIsoDateTime", () => {
  it("normalizuje poprawną datę do ISO i odrzuca błędne wartości", () => {
    expect(toIsoDateTime("2026-12-22T10:15:30.000Z")).toBe("2026-12-22T10:15:30.000Z");
    expect(toIsoDateTime("2026-12-22T12:15:30+02:00")).toBe("2026-12-22T10:15:30.000Z");
    expect(toIsoDateTime("nie-data")).toBeNull();
    expect(toIsoDateTime("")).toBeNull();
    expect(toIsoDateTime(null)).toBeNull();
  });
});

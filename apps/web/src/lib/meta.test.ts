import { describe, expect, it } from "vitest";
import { articleMetaDescription } from "./directus.js";
import {
  DESCRIPTION_MAX_LENGTH,
  OG_IMAGE_HEIGHT,
  OG_IMAGE_WIDTH,
  TITLE_MAX_LENGTH,
  buildOgImageMeta,
  buildPageTitle,
  countUnicodeChars,
  limitMetaDescription,
  truncateAtWordBoundary,
} from "./meta.js";
import { buildArticleJsonLd } from "./structured-data.js";

const SUFFIX = " — KombAIn.pl";

/** Przycina tekst do dokładnie `total` znaków Unicode (code pointów). */
function fitToLength(text: string, total: number): string {
  return Array.from(text).slice(0, total).join("");
}

/** Asercja „cięcie na granicy słowa”: wynik to prefiks oryginału + „…", a znak tuż za cięciem to spacja. */
function expectWordBoundaryCut(original: string, result: string, max: number): void {
  expect(countUnicodeChars(result)).toBeLessThanOrEqual(max);
  expect(result.endsWith("…")).toBe(true);
  const cut = result.slice(0, -1);
  expect(original.startsWith(cut)).toBe(true);
  const nextChar = Array.from(original)[countUnicodeChars(cut)];
  expect(nextChar !== undefined && /\s/u.test(nextChar)).toBe(true);
}

describe("stałe limitów", () => {
  it("ma twarde limity 60/160 i wymiary OG 1200×675", () => {
    expect(TITLE_MAX_LENGTH).toBe(60);
    expect(DESCRIPTION_MAX_LENGTH).toBe(160);
    expect(OG_IMAGE_WIDTH).toBe(1200);
    expect(OG_IMAGE_HEIGHT).toBe(675);
  });
});

describe("countUnicodeChars", () => {
  it("liczy code pointy, nie jednostki UTF-16 (emoji = 1 znak)", () => {
    expect(countUnicodeChars("abc")).toBe(3);
    expect(countUnicodeChars("🚜🚜")).toBe(2);
    expect(countUnicodeChars("Zażółć gęślą jaźń")).toBe(Array.from("Zażółć gęślą jaźń").length);
  });
});

describe("truncateAtWordBoundary", () => {
  it("tekst w limicie wraca bez zmian (idempotentność)", () => {
    expect(truncateAtWordBoundary("krótki tekst", 160)).toBe("krótki tekst");
    const exact = fitToLength("a".repeat(300), 160);
    expect(truncateAtWordBoundary(exact, 160)).toBe(exact);
    expect(truncateAtWordBoundary("", 160)).toBe("");
    const long = fitToLength("opis ".repeat(100), 300);
    const once = truncateAtWordBoundary(long, 160);
    expect(truncateAtWordBoundary(once, 160)).toBe(once);
  });

  it("tnie na granicy słowa z ellipsis i mieści się w limicie", () => {
    const original = fitToLength("słowo ".repeat(100), 300);
    const result = truncateAtWordBoundary(original, 160);
    expectWordBoundaryCut(original, result, 160);
  });

  it("patologiczny pojedynczy wyraz bez spacji: twardy cut z ellipsis (jak excerpt)", () => {
    const result = truncateAtWordBoundary("x".repeat(100), 60);
    expect(countUnicodeChars(result)).toBe(60);
    expect(result.endsWith("…")).toBe(true);
  });

  it("skrajne limity max", () => {
    expect(truncateAtWordBoundary("abcdef", 1)).toBe("…");
    expect(truncateAtWordBoundary("abcdef", 0)).toBe("");
  });

  it("nie uszkadza Unicode przy cięciu (brak samotnych surrogatów)", () => {
    const original = fitToLength("🚜 ".repeat(200), 300);
    const result = truncateAtWordBoundary(original, 160);
    expect(countUnicodeChars(result)).toBeLessThanOrEqual(160);
    expect(() => encodeURIComponent(result)).not.toThrow();
    expectWordBoundaryCut(original, result, 160);
  });
});

describe("buildPageTitle — granice 59/60/61 i sufiks marki", () => {
  it("tytuł 47 znaków + sufiks = dokładnie 60 → sufiks zachowany", () => {
    const title = fitToLength("x".repeat(100), 47);
    const result = buildPageTitle(title);
    expect(result).toBe(`${title}${SUFFIX}`);
    expect(countUnicodeChars(result)).toBe(60);
  });

  it("tytuł 48 znaków: z sufiksem 61 > 60 → sufiks pominięty, tytuł nietknięty", () => {
    const title = fitToLength("x".repeat(100), 48);
    expect(buildPageTitle(title)).toBe(title);
  });

  it("tytuł 59 i 60 znaków bez marki → bez zmian (sufiks pominięty)", () => {
    const t59 = fitToLength("x".repeat(100), 59);
    const t60 = fitToLength("x".repeat(100), 60);
    expect(buildPageTitle(t59)).toBe(t59);
    expect(buildPageTitle(t60)).toBe(t60);
  });

  it("tytuł 61 znaków (wielowyrazowy) → cięcie na granicy słowa z ellipsis", () => {
    const title = fitToLength("słowo ".repeat(20), 61);
    const result = buildPageTitle(title);
    expectWordBoundaryCut(title, result, TITLE_MAX_LENGTH);
  });

  it("krótki tytuł dostaje sufiks marki (regresja obecnego zachowania)", () => {
    expect(buildPageTitle("Drony w rolnictwie")).toBe(`Drony w rolnictwie${SUFFIX}`);
    expect(buildPageTitle("Najnowsze wpisy — strona 2")).toBe(`Najnowsze wpisy — strona 2${SUFFIX}`);
    expect(buildPageTitle("Nie znaleziono strony")).toBe(`Nie znaleziono strony${SUFFIX}`);
    expect(buildPageTitle("AI i automatyzacja")).toBe(`AI i automatyzacja${SUFFIX}`);
  });

  it("tytuł już zawierający markę nie dostaje sufiksu i nie jest zmieniany", () => {
    const title = "KombAIn.pl — nowoczesne technologie w rolnictwie";
    expect(buildPageTitle(title)).toBe(title);
  });

  it("tytuł z marką powyżej 60 znaków → cięcie na granicy słowa z ellipsis", () => {
    const title = `KombAIn.pl ${"x".repeat(60)}`;
    const result = buildPageTitle(title);
    expectWordBoundaryCut(title, result, TITLE_MAX_LENGTH);
  });

  it("tytuł 60 znaków Unicode z emoji nie jest błędnie skracany (liczenie code pointów)", () => {
    const title = fitToLength("🚜".repeat(100), 60); // 60 code pointów = 120 jednostek UTF-16
    const result = buildPageTitle(title);
    expect(result).toBe(title);
    expect(countUnicodeChars(result)).toBe(60);
    expect(() => encodeURIComponent(result)).not.toThrow();
  });

  it("tytuł 61 znaków Unicode z emoji → cięcie bez uszkodzenia Unicode", () => {
    const title = fitToLength("🚜 ".repeat(100), 61);
    const result = buildPageTitle(title);
    expect(countUnicodeChars(result)).toBeLessThanOrEqual(TITLE_MAX_LENGTH);
    expect(() => encodeURIComponent(result)).not.toThrow();
    expectWordBoundaryCut(title, result, TITLE_MAX_LENGTH);
  });
});

describe("limitMetaDescription — granice 159/160/161 i długi tldr[0]", () => {
  it("opis 159 i 160 znaków bez zmian", () => {
    const d159 = fitToLength("a".repeat(300), 159);
    const d160 = fitToLength("a".repeat(300), 160);
    expect(limitMetaDescription(d159)).toBe(d159);
    expect(limitMetaDescription(d160)).toBe(d160);
  });

  it("opis 161 znaków (wielowyrazowy) → cięcie na granicy słowa z ellipsis", () => {
    const description = fitToLength("opis ".repeat(100), 161);
    const result = limitMetaDescription(description);
    expectWordBoundaryCut(description, result, DESCRIPTION_MAX_LENGTH);
  });

  it("długi tldr[0] (300 znaków) skrócony do limitu na granicy słowa", () => {
    const tldrFirst = fitToLength(
      "Kluczowy wniosek z wdrożenia autonomicznego kombajnu w polu kukurydzy. ".repeat(5),
      300
    ).trimEnd();
    const article = { title: "Tytuł", text_content: "<p>Treść</p>" };
    const raw = articleMetaDescription(article, [tldrFirst]);
    expect(raw).toBe(tldrFirst); // źródłowy TL;DR nietknięty — limit dopiero na wyjściu meta
    const result = limitMetaDescription(raw);
    expectWordBoundaryCut(tldrFirst, result, DESCRIPTION_MAX_LENGTH);
  });

  it("krótki tldr[0] i fallback bez zmian", () => {
    const article = { title: "Sam tytuł", text_content: "<p>Treść</p>" };
    expect(limitMetaDescription(articleMetaDescription(article, ["Krótki punkt"]))).toBe("Krótki punkt");
    expect(limitMetaDescription(articleMetaDescription(article, []))).toBe("Treść");
    expect(limitMetaDescription("Sam tytuł")).toBe("Sam tytuł");
    expect(limitMetaDescription("")).toBe("");
  });

  it("fallback excerpt z długiego text_content mieści się w limicie po domknięciu", () => {
    const article = { title: "T", text_content: `<p>${"słowo ".repeat(100)}</p>` };
    const raw = articleMetaDescription(article, []);
    const result = limitMetaDescription(raw);
    expect(countUnicodeChars(result)).toBeLessThanOrEqual(DESCRIPTION_MAX_LENGTH);
  });

  it("idempotentność i bezpieczeństwo Unicode (emoji)", () => {
    const long = fitToLength("🚜 ".repeat(200), 300);
    const once = limitMetaDescription(long);
    expect(limitMetaDescription(once)).toBe(once);
    expect(countUnicodeChars(once)).toBeLessThanOrEqual(DESCRIPTION_MAX_LENGTH);
    expect(() => encodeURIComponent(once)).not.toThrow();
  });
});

describe("buildOgImageMeta — OG image z/bez obrazu", () => {
  const url = "https://media.kombain.pl/articles/x-webp.webp";

  it("z obrazem i altiem: og:image + width 1200 + height 675 + opisowe alt", () => {
    const tags = buildOgImageMeta(url, "Autonomiczny kombajn z AI w polu");
    expect(tags).toEqual([
      { property: "og:image", content: url },
      { property: "og:image:width", content: "1200" },
      { property: "og:image:height", content: "675" },
      { property: "og:image:alt", content: "Autonomiczny kombajn z AI w polu" },
    ]);
  });

  it("z obrazem bez alta: bez pustego og:image:alt", () => {
    const tags = buildOgImageMeta(url, "   ");
    expect(tags).toHaveLength(3);
    expect(tags.some((tag) => tag.property === "og:image:alt")).toBe(false);
    expect(tags.every((tag) => tag.content.length > 0)).toBe(true);
  });

  it("bez obrazu (null/undefined/pusty): zero tagów, zero pustych atrybutów", () => {
    expect(buildOgImageMeta(null, "alt")).toEqual([]);
    expect(buildOgImageMeta(undefined, null)).toEqual([]);
    expect(buildOgImageMeta("", "alt")).toEqual([]);
    expect(buildOgImageMeta("   ", "alt")).toEqual([]);
  });
});

describe("dwie reprezentacje: limitowane meta/OG/Twitter vs pełne źródłowe Article JSON-LD", () => {
  const JSON_LD_BASE = {
    canonicalUrl: "https://kombain.pl/artykul/autonomiczny-kombajn",
    imageUrl: "https://media.kombain.pl/articles/autonomiczny-kombajn-abc12345.webp",
    publishedAt: "2026-12-22T10:15:30.000Z",
    categoryName: "AI i automatyzacja",
  };

  it("limity 60/160 dotyczą wyłącznie warstwy meta, a JSON-LD dostaje surowe dane źródłowe", () => {
    const rawTitle = fitToLength("Autonomiczny kombajn z AI pracuje w polu przez całą noc bez kierowcy. ".repeat(2), 120);
    const rawDescription = fitToLength("opis ".repeat(100), 300);

    // Warstwa <title>/meta/OG/Twitter: te same limitowane wartości we wszystkich tagach.
    const metaTitle = buildPageTitle(rawTitle);
    const metaDescription = limitMetaDescription(rawDescription);
    expect(countUnicodeChars(metaTitle)).toBeLessThanOrEqual(TITLE_MAX_LENGTH);
    expect(countUnicodeChars(metaDescription)).toBeLessThanOrEqual(DESCRIPTION_MAX_LENGTH);

    // Article JSON-LD: pełne źródłowe headline/description (zgodne z widocznym H1/TL;DR),
    // bez sufiksu marki i bez ellipsis.
    const schema = buildArticleJsonLd({ title: rawTitle, description: rawDescription, ...JSON_LD_BASE });
    expect(schema.headline).toBe(rawTitle);
    expect(schema.description).toBe(rawDescription);
  });

  it("regresja — tytuł z sufiksem marki: sufiks tylko w meta, JSON-LD headline surowy", () => {
    const rawTitle = "Drony w rolnictwie";
    const metaTitle = buildPageTitle(rawTitle);
    expect(metaTitle).toBe(`Drony w rolnictwie${SUFFIX}`);
    expect(countUnicodeChars(metaTitle)).toBeLessThanOrEqual(TITLE_MAX_LENGTH);

    const schema = buildArticleJsonLd({ title: rawTitle, description: "Krótki opis.", ...JSON_LD_BASE });
    expect(schema.headline).toBe("Drony w rolnictwie");
    expect(String(schema.headline)).not.toContain(SUFFIX);
  });

  it("regresja — długi tldr[0]: meta description skrócone z ellipsis, JSON-LD description pełne", () => {
    const tldrFirst = fitToLength(
      "Kluczowy wniosek z wdrożenia autonomicznego kombajnu w polu kukurydzy. ".repeat(5),
      300
    ).trimEnd();
    const article = { title: "Tytuł", text_content: "<p>Treść</p>" };
    const rawDescription = articleMetaDescription(article, [tldrFirst]);
    expect(rawDescription).toBe(tldrFirst);

    const metaDescription = limitMetaDescription(rawDescription);
    expect(countUnicodeChars(metaDescription)).toBeLessThanOrEqual(DESCRIPTION_MAX_LENGTH);
    expect(metaDescription.endsWith("…")).toBe(true);

    const schema = buildArticleJsonLd({ title: article.title, description: rawDescription, ...JSON_LD_BASE });
    expect(schema.description).toBe(tldrFirst);
    expect(String(schema.description).endsWith("…")).toBe(false);
  });
});

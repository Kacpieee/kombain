/**
 * Czysta logika danych strukturalnych JSON-LD (bez zależności od Astro/Directusa) —
 * buildery schematów WebSite/Organization/Article/BreadcrumbList oraz bezpieczna
 * serializacja do `<script type="application/ld+json">`. Wszystko testowalne jednostkowo.
 *
 * Zasady: wyłącznie realne dane z istniejących fetcherów (title, description, canonical,
 * image, published_at, kategoria) — bez wymyślanych dateModified, sameAs, ocen, recenzji
 * ani profili społecznościowych; WebSite bez fikcyjnej SearchAction.
 */
import type { NoindexDirective } from "./robots.js";

/** Kanoniczny origin portalu — wszystkie URL-e w JSON-LD są absolutne i produkcyjne. */
export const SITE_ORIGIN = "https://kombain.pl";

/** Marka w metadanych — spójna z `<title>` i widoczną treścią. */
export const SITE_NAME = "KombAIn.pl";

/** Opis portalu — ten sam tekst co domyślny meta description w MainLayout. */
export const SITE_DESCRIPTION =
 "KombAIn.pl — portal informacyjny o nowoczesnych technologiach w rolnictwie: AI, rolnictwo precyzyjne, drony, biotechnologia i agroenergetyka.";

/** Stabilne identyfikatory węzłów grafu (`@id`) — Organization jest współdzielona między schematami. */
const ORGANIZATION_ID = `${SITE_ORIGIN}/#organization`;
const WEBSITE_ID = `${SITE_ORIGIN}/#website`;

/** Realny, istniejący asset portalu (public/images/kombain-logo.png). */
const LOGO_URL = `${SITE_ORIGIN}/images/kombain-logo.png`;

/** Organization portalu — emitowana na każdej indeksowalnej stronie przez MainLayout. */
export function buildOrganizationJsonLd(): Record<string, unknown> {
  return {
    "@type": "Organization",
    "@id": ORGANIZATION_ID,
    name: SITE_NAME,
    url: `${SITE_ORIGIN}/`,
    logo: LOGO_URL,
  };
}

/** WebSite portalu (strona główna) — świadomie BEZ `potentialAction`/SearchAction. */
export function buildWebSiteJsonLd(): Record<string, unknown> {
  return {
    "@type": "WebSite",
    "@id": WEBSITE_ID,
    name: SITE_NAME,
    url: `${SITE_ORIGIN}/`,
    description: SITE_DESCRIPTION,
    inLanguage: "pl-PL",
    publisher: { "@id": ORGANIZATION_ID },
  };
}

/**
 * Wpisy WebSite dla listingu `/`: wyłącznie pierwsza strona (czysty URL `/`),
 * bo tylko tam canonical i treść dotyczą portalu jako całości. Strony `?page=2..N`
 * mają własny canonical i treść strony N, więc dostają pustą listę (Organization
 * z MainLayout i pozostałe JSON-LD bez zmian).
 */
export function websiteJsonLdEntries(isFirstPage: boolean): Record<string, unknown>[] {
  return isFirstPage ? [buildWebSiteJsonLd()] : [];
}

export interface ArticleJsonLdInput {
  title: string;
  description: string;
  canonicalUrl: string;
  imageUrl: string | null;
  publishedAt: string | null;
  categoryName: string | null;
}

/** ISO 8601 z daty Directusa; pusta lub błędna wartość → `null` (pole wtedy pomijane). */
export function toIsoDateTime(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

/**
 * Article z `author` i `publisher` jako Organization KombAIn.pl.
 * Bez `dateModified` (brak realnego źródła danych) — tylko `datePublished` z `published_at`.
 */
export function buildArticleJsonLd(input: ArticleJsonLdInput): Record<string, unknown> {
  const published = toIsoDateTime(input.publishedAt);
  const schema: Record<string, unknown> = {
    "@type": "Article",
    "@id": `${input.canonicalUrl}#article`,
    mainEntityOfPage: input.canonicalUrl,
    url: input.canonicalUrl,
    headline: input.title,
    description: input.description,
    inLanguage: "pl-PL",
    author: { "@type": "Organization", "@id": ORGANIZATION_ID, name: SITE_NAME },
    publisher: {
      "@type": "Organization",
      "@id": ORGANIZATION_ID,
      name: SITE_NAME,
      logo: { "@type": "ImageObject", url: LOGO_URL },
    },
  };
  if (input.imageUrl) schema.image = [input.imageUrl];
  if (published) schema.datePublished = published;
  if (input.categoryName) schema.articleSection = input.categoryName;
  return schema;
}

/** Pozycja okruszka — współdzielona przez widoczną nawigację i BreadcrumbList JSON-LD (1:1). */
export interface BreadcrumbEntry {
  name: string;
  url: string;
}

/** BreadcrumbList z numeracją `position` od 1, krok co 1, w kolejności przekazanych wpisów. */
export function buildBreadcrumbListJsonLd(items: BreadcrumbEntry[]): Record<string, unknown> {
  return {
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: item.name,
      item: item.url,
    })),
  };
}

/** JSON-LD wyłącznie na stronach indeksowalnych — nigdy na 404 ani stronach z `noindex`. */
export function shouldEmitJsonLd(noindex: NoindexDirective | null | undefined): boolean {
  return !noindex;
}

/**
 * Serializacja JSON-LD do osadzenia w `<script type="application/ld+json">`:
 * poprawny JSON (round-trip przez `JSON.parse`), a znaki `<`, `>` oraz separatory
 * U+2028/U+2029 są escapingowane do `\uXXXX`, żeby treść (np. tytuł zawierający
 * `</script>`) nie mogła przerwać znacznika script ani wstrzyknąć markupu.
 */
export function serializeJsonLd(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

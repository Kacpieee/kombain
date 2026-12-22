/**
 * Czysta logika limitów metadanych SEO (bez zależności od Astro/Directusa):
 * finalny renderowany <title> do 60 znaków Unicode, meta description do 160 znaków
 * Unicode oraz komplet tagów og:image (width/height/alt). Wszystko testowalne jednostkowo.
 *
 * Zasady cięcia: liczymy znaki Unicode (code pointy, nie jednostki UTF-16, więc emoji
 * i polskie znaki są bezpieczne), tniemy wyłącznie na granicy słowa z czytelnym
 * ellipsis „…", a wartości mieszczące się w limicie wracają bez zmian. Twardy cut
 * w środku wyrazu następuje tylko dla patologicznego wejścia bez żadnej spacji
 * w oknie limitu — analogicznie do istniejącej logiki excerpt() w directus.ts.
 */
import { SITE_NAME } from "./structured-data.js";

/** Twardy limit finalnego renderowanego <title> (znaki Unicode). */
export const TITLE_MAX_LENGTH = 60;

/** Twardy limit meta description / og:description / twitter:description (znaki Unicode). */
export const DESCRIPTION_MAX_LENGTH = 160;

/** Realne wymiary okładek AI na R2 (sharp 1200×675) — spójne z og:image:width/height. */
export const OG_IMAGE_WIDTH = 1200;
export const OG_IMAGE_HEIGHT = 675;

/** Pojedynczy tag <meta> do wyrenderowania w <head>. */
export interface MetaTagEntry {
  property: string;
  content: string;
}

/** Liczba znaków Unicode (code pointów) — emoji liczone jako jeden znak, nie dwa. */
export function countUnicodeChars(text: string): number {
  return Array.from(text).length;
}

/**
 * Skraca tekst do `max` znaków Unicode na granicy słowa z ellipsis „…”.
 * Tekst mieszczący się w limicie wraca bez zmian (funkcja idempotentna).
 * Gdy w oknie limitu nie ma żadnej spacji (patologiczny pojedynczy wyraz),
 * tniemy twardo na code point — jak istniejący excerpt().
 */
export function truncateAtWordBoundary(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  if (max <= 0) return "";
  if (max === 1) return "…";
  const window = chars.slice(0, max - 1); // jedno miejsce zarezerwowane na ellipsis
  let cutLength = window.length;
  for (let index = window.length - 1; index >= 0; index--) {
    if (/\s/u.test(window[index])) {
      cutLength = index;
      break;
    }
  }
  const cut = window
    .slice(0, cutLength)
    .join("")
    .replace(/\s+$/u, "");
  return cut ? `${cut}…` : "…";
}

const BRAND_IN_TITLE_RE = /kombain\.pl/i;

/**
 * Finalny renderowany <title> z limitem 60 znaków Unicode:
 * 1) tytuł ze sufiksem marki mieści się w limicie → zachowany w całości;
 * 2) sam tytuł mieści się w 60, ale z sufiksem już nie → sufiks pomijany,
 *    tytuł zostaje nietknięty (nie skracamy go na siłę);
 * 3) dopiero gdy sam tytuł przekracza 60 → cięcie na granicy słowa z ellipsis.
 * Tytuł już zawierający markę (np. strona główna) nie dostaje sufiksu.
 * Krótsze tytuły nie są w żaden sposób zmieniane.
 */
export function buildPageTitle(title: string, siteName: string = SITE_NAME): string {
  const withSuffix = BRAND_IN_TITLE_RE.test(title) ? title : `${title} — ${siteName}`;
  if (countUnicodeChars(withSuffix) <= TITLE_MAX_LENGTH) return withSuffix;
  if (countUnicodeChars(title) <= TITLE_MAX_LENGTH) return title;
  return truncateAtWordBoundary(title, TITLE_MAX_LENGTH);
}

/**
 * Meta description z limitem 160 znaków Unicode. Krótsze opisy i fallback
 * wracają bez zmian; dłuższe (np. tldr[0] ponad limit) są skracane na granicy
 * słowa z czytelnym ellipsis. Funkcja idempotentna.
 */
export function limitMetaDescription(description: string): string {
  return truncateAtWordBoundary(description, DESCRIPTION_MAX_LENGTH);
}

/**
 * Komplet tagów og:image dla istniejącego obrazu: sam og:image plus
 * og:image:width/height (1200×675 — realne wymiary okładek AI na R2)
 * i opisowe og:image:alt oparte na realnym alt/title obrazu.
 * Brak obrazu → pusta lista (zero pustych atrybutów w <head>).
 */
export function buildOgImageMeta(
  imageUrl: string | null | undefined,
  imageAlt?: string | null
): MetaTagEntry[] {
  const src = typeof imageUrl === "string" ? imageUrl.trim() : "";
  if (!src) return [];
  const tags: MetaTagEntry[] = [
    { property: "og:image", content: src },
    { property: "og:image:width", content: String(OG_IMAGE_WIDTH) },
    { property: "og:image:height", content: String(OG_IMAGE_HEIGHT) },
  ];
  const alt = typeof imageAlt === "string" ? imageAlt.trim() : "";
  if (alt) tags.push({ property: "og:image:alt", content: alt });
  return tags;
}

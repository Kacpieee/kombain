/**
 * Czysta logika sitemapy XML (bez zależności od Astro/Directusa) — kolekcja kanonicznych
 * URL-i portalu i generowanie poprawnego XML z escapingiem. Wszystko testowalne jednostkowo.
 */
import type { Category, SitemapArticle } from "./directus.js";

/** Kanoniczny origin portalu — sitemapa zawsze zawiera absolutne produkcyjne URL-e. */
export const CANONICAL_SITE_URL = "https://kombain.pl";

export interface SitemapEntry {
  loc: string;
  lastmod: string | null;
}

/** Escaping XML dla wartości tekstowych (kolejność ma znaczenie: `&` jako pierwsze). */
export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Data W3C (`YYYY-MM-DD`) z ISO Directusa; pusta lub błędna wartość → `null` (brak `<lastmod>`). */
export function toLastmod(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

function articleLastmod(article: SitemapArticle): string | null {
  return toLastmod(article.published_at ?? article.created_at ?? null);
}

/** Najnowsza data w zbiorze artykułów — `lastmod` strony głównej i kategorii. */
function latestLastmod(articles: SitemapArticle[]): string | null {
  let latest: string | null = null;
  for (const article of articles) {
    const candidate = articleLastmod(article);
    if (candidate !== null && (latest === null || candidate > latest)) latest = candidate;
  }
  return latest;
}

/**
 * Zestaw URL-i sitemapy: strona główna, wszystkie opublikowane artykuły oraz wyłącznie
 * niepuste kategorie (z ≥1 opublikowanym artykułem). Drafty, 404 i strony `noindex`
 * są wykluczone konstrukcyjnie — fetcher pobiera tylko `status=published`, a puste
 * kategorie i strony błędów nie mają tu swoich wpisów.
 */
export function collectSitemapEntries(
  categories: Category[],
  articles: SitemapArticle[],
  siteUrl: URL
): SitemapEntry[] {
  const entries: SitemapEntry[] = [{ loc: new URL("/", siteUrl).toString(), lastmod: latestLastmod(articles) }];

  for (const article of articles) {
    const slug = typeof article.slug === "string" ? article.slug.trim() : "";
    if (!slug) continue;
    entries.push({
      loc: new URL(`/artykul/${encodeURIComponent(slug)}`, siteUrl).toString(),
      lastmod: articleLastmod(article),
    });
  }

  const articlesByCategory = new Map<string, SitemapArticle[]>();
  for (const article of articles) {
    if (!article.category_id) continue;
    const list = articlesByCategory.get(article.category_id) ?? [];
    list.push(article);
    articlesByCategory.set(article.category_id, list);
  }

  for (const category of categories) {
    const categoryArticles = articlesByCategory.get(category.id);
    if (!categoryArticles || categoryArticles.length === 0) continue;
    const slug = typeof category.slug === "string" ? category.slug.trim() : "";
    if (!slug) continue;
    entries.push({
      loc: new URL(`/kategoria/${encodeURIComponent(slug)}`, siteUrl).toString(),
      lastmod: latestLastmod(categoryArticles),
    });
  }

  return entries;
}

/** Kompletna sitemapa XML (protokół sitemaps.org 0.9) z escapingiem wartości. */
export function buildSitemapXml(entries: SitemapEntry[]): string {
  const body = entries
    .map((entry) => {
      const lastmod = entry.lastmod ? `\n    <lastmod>${escapeXml(entry.lastmod)}</lastmod>` : "";
      return `  <url>\n    <loc>${escapeXml(entry.loc)}</loc>${lastmod}\n  </url>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`;
}

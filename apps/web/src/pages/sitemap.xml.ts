import type { APIRoute } from "astro";
import {
  applyCacheHeaders,
  fetchAllPublishedArticlesForSitemap,
  fetchCategories,
  resolveConfig,
} from "../lib/directus.js";
import { CANONICAL_SITE_URL, buildSitemapXml, collectSitemapEntries } from "../lib/sitemap.js";

/**
 * Dynamiczna sitemapa SSR (/sitemap.xml): strona główna, wszystkie opublikowane artykuły
 * (paginacja Directusa bez ucinającego limitu) oraz wyłącznie niepuste kategorie.
 * Wyłącznie serwerowy odczyt Directusa read-only; cache zgodny z inwariantami apps/web.
 */
export const GET: APIRoute = async ({ locals, site }) => {
  const runtimeEnv = locals.runtime?.env ?? {};
  const config = resolveConfig(
    runtimeEnv.DIRECTUS_URL ?? import.meta.env.DIRECTUS_URL,
    runtimeEnv.DIRECTUS_PUBLIC_READ_TOKEN ?? import.meta.env.DIRECTUS_PUBLIC_READ_TOKEN
  );

  const [categories, articles] = await Promise.all([
    fetchCategories(config),
    fetchAllPublishedArticlesForSitemap(config),
  ]);

  const siteUrl = site ?? new URL(CANONICAL_SITE_URL);
  const xml = buildSitemapXml(collectSitemapEntries(categories, articles, siteUrl));

  const response = new Response(xml, {
    headers: { "Content-Type": "application/xml; charset=utf-8" },
  });
  applyCacheHeaders(response.headers);
  return response;
};

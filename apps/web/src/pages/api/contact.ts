import type { APIRoute, APIContext } from "astro";
import { handleContactPost, type ContactEnv } from "../../lib/contact.js";

/**
 * Endpoint /api/contact — w architekturze apps/web (Astro SSR + @astrojs/cloudflare,
 * build w trybie advanced `_worker.js`) server-side route'y to endpointy Astro
 * w `src/pages/` (konwencja jak `sitemap.xml.ts`); katalog `functions/` nie jest
 * przez ten build włączany do outputu Pages.
 *
 * Env wyłącznie server-side: bindingi Cloudflare Pages z fallbackiem na import.meta.env (dev).
 */
function resolveEnv(locals: APIContext["locals"]): ContactEnv {
  const runtimeEnv = locals.runtime?.env ?? {};
  return {
    DIRECTUS_URL: runtimeEnv.DIRECTUS_URL ?? import.meta.env.DIRECTUS_URL,
    DIRECTUS_WRITE_TOKEN: runtimeEnv.DIRECTUS_WRITE_TOKEN ?? import.meta.env.DIRECTUS_WRITE_TOKEN,
    TURNSTILE_SECRET_KEY: runtimeEnv.TURNSTILE_SECRET_KEY ?? import.meta.env.TURNSTILE_SECRET_KEY,
  };
}

export const POST: APIRoute = ({ request, locals }) => handleContactPost(resolveEnv(locals), request);

/** Wszystkie pozostałe metody trafiają do tego samego handlera, który zwraca 405 (Allow: POST). */
export const ALL: APIRoute = ({ request, locals }) => handleContactPost(resolveEnv(locals), request);

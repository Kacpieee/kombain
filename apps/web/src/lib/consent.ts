/**
 * Czysta logika Google Consent Mode v2 + GA4 (bez zależności od Astro/DOM):
 * budowanie obiektów `gtag('consent', 'update', {...})` na podstawie zaakceptowanych
 * kategorii vanilla-cookieconsent oraz resolucja identyfikatora GA4 z env.
 * Wszystko testowalne jednostkowo w środowisku `node`.
 */

/** Domyślny placeholder GA4 — używany gdy `PUBLIC_GA4_ID` nie jest ustawione. */
export const GA4_PLACEHOLDER_ID = "G-XXXXXXXXXX";

/** Nazwy kategorii vanilla-cookieconsent używane w konfiguracji banera. */
export const CONSENT_CATEGORIES = {
  necessary: "necessary",
  analytics: "analytics",
  marketing: "marketing",
} as const;

/** Typ kategorii zgody. */
export type ConsentCategory = (typeof CONSENT_CATEGORIES)[keyof typeof CONSENT_CATEGORIES];

/** Wartości Consent Mode v2 — zawsze jawne 'granted' albo 'denied'. */
export type ConsentValue = "granted" | "denied";

/** Obiekt przekazywany do `gtag('consent', 'update', {...})`. */
export interface ConsentUpdateParams {
  analytics_storage: ConsentValue;
  ad_storage: ConsentValue;
  ad_user_data: ConsentValue;
  ad_personalization: ConsentValue;
}

/**
 * Buduje obiekt `gtag('consent', 'update', {...})` na podstawie listy
 * zaakceptowanych kategorii vanilla-cookieconsent.
 *
 * Mapowanie:
 * - `analytics` zaakceptowana → `analytics_storage: 'granted'`, w przeciwnym razie `'denied'`
 * - `marketing` zaakceptowana → `ad_storage`, `ad_user_data`, `ad_personalization: 'granted'`,
 *   w przeciwnym razie `'denied'`
 * - `necessary` nie wpływa na Consent Mode (zawsze dozwolona, brak przełącznika)
 */
export function buildConsentUpdate(acceptedCategories: readonly string[]): ConsentUpdateParams {
  const accepted = new Set(acceptedCategories);
  const analyticsGranted = accepted.has(CONSENT_CATEGORIES.analytics);
  const marketingGranted = accepted.has(CONSENT_CATEGORIES.marketing);

  return {
    analytics_storage: analyticsGranted ? "granted" : "denied",
    ad_storage: marketingGranted ? "granted" : "denied",
    ad_user_data: marketingGranted ? "granted" : "denied",
    ad_personalization: marketingGranted ? "granted" : "denied",
  };
}

/**
 * Domyślny stan Consent Mode v2 emitowany w `<head>` PRZED jakimikolwiek skryptami.
 * Wszystkie kategorie `denied` do czasu wyraźnej zgody użytkownika.
 */
export function buildConsentDefault(): ConsentUpdateParams {
  return {
    analytics_storage: "denied",
    ad_storage: "denied",
    ad_user_data: "denied",
    ad_personalization: "denied",
  };
}

/**
 * Resolucja identyfikatora GA4: wartość z `import.meta.env.PUBLIC_GA4_ID`,
 * a gdy brak/ pusty string — placeholder `G-XXXXXXXXXX`.
 * Białe znaki na końcach są przycinane; pusty po przycięciu traktowany jako brak.
 */
export function resolveGa4Id(envValue: string | undefined | null): string {
  const trimmed = typeof envValue === "string" ? envValue.trim() : "";
  return trimmed.length > 0 ? trimmed : GA4_PLACEHOLDER_ID;
}

/**
 * Czy podany identyfikator GA4 jest realnym ID (nie placeholderem)?
 * Realne ID ma format `G-` + ciąg alfanumeryczny (np. `G-ABC123DEF4`).
 */
export function isRealGa4Id(ga4Id: string): boolean {
  return /^G-[A-Z0-9]+$/i.test(ga4Id) && ga4Id !== GA4_PLACEHOLDER_ID;
}

/// <reference path="../.astro/types.d.ts" />
/// <reference types="astro/client" />

interface ImportMetaEnv {
  readonly DIRECTUS_URL?: string;
  readonly DIRECTUS_PUBLIC_READ_TOKEN?: string;
  readonly PUBLIC_GA4_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

interface Window {
  /** Kolejka zdarzeń GA4/Consent Mode — inicjalizowana inline w <head> przez MainLayout.astro. */
  dataLayer: unknown[];
  /** Stub gtag definiowany inline w <head> przez MainLayout.astro; gtag.js nadpisuje go po załadowaniu. */
  gtag: (...args: unknown[]) => void;
  /** Konfiguracja GA4 wstrzykiwana inline przez CookieConsent.astro (define:vars) przed skryptem modułowym. */
  __GA4_ID__?: string;
  __GA4_ENABLED__?: boolean;
}

type CloudflareEnv = {
  DIRECTUS_URL?: string;
  DIRECTUS_PUBLIC_READ_TOKEN?: string;
};

type Runtime = import("@astrojs/cloudflare").Runtime<CloudflareEnv>;

declare namespace App {
  interface Locals extends Runtime {}
}

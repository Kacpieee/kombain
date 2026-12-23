/// <reference path="../.astro/types.d.ts" />
/// <reference types="astro/client" />

interface ImportMetaEnv {
  readonly DIRECTUS_URL?: string;
  readonly DIRECTUS_PUBLIC_READ_TOKEN?: string;
  /** Token roli write-only Directus (create w contact_messages) — WYŁĄCZNIE server-side, nigdy w client bundle. */
  readonly DIRECTUS_WRITE_TOKEN?: string;
  /** Publiczny site key widgetu Cloudflare Turnstile (tryb Invisible) — renderowany w HTML /kontakt. */
  readonly TURNSTILE_SITE_KEY?: string;
  /** Sekret Turnstile do Siteverify — WYŁĄCZNIE server-side, nigdy w client bundle, logach ani repo. */
  readonly TURNSTILE_SECRET_KEY?: string;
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
  /** API Turnstile (api.js?render=explicit) ładowane na /kontakt; widgetId z render() służy do reset() po submit. */
  turnstile?: {
    render: (container: string, params: { sitekey: string; appearance?: string }) => string;
    reset: (widgetId?: string) => void;
  };
  /** Callback onload wywoływany przez api.js Turnstile po załadowaniu (definiowany inline na /kontakt). */
  onContactTurnstileLoad?: () => void;
  /** ID widgetu Turnstile zwrócone przez turnstile.render() na /kontakt. */
  contactTurnstileId?: string;
}

type CloudflareEnv = {
  DIRECTUS_URL?: string;
  DIRECTUS_PUBLIC_READ_TOKEN?: string;
  DIRECTUS_WRITE_TOKEN?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
};

type Runtime = import("@astrojs/cloudflare").Runtime<CloudflareEnv>;

declare namespace App {
  interface Locals extends Runtime {}
}

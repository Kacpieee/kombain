import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Regresja copy i markupu formularza /kontakt (źródło strony Astro).
 * Test czyta wyłącznie własny plik strony — bez sieci i bez renderowania.
 */
const source = readFileSync(new URL("./pages/kontakt.astro", import.meta.url), "utf-8");
const normalized = source.replace(/\s+/g, " ");

describe("kopia formularza /kontakt", () => {
  it("etykieta pola imienia to „Imię lub firma” (stare „Imię lub nazwa” usunięte)", () => {
    expect(source).toContain("Imię lub firma");
    expect(source).not.toContain("Imię lub nazwa");
  });

  it("podpis brzmi dokładnie „Wolisz napisać bezpośrednio? Napisz na <mail>” z mailto", () => {
    expect(normalized).toContain(
      'Wolisz napisać bezpośrednio? Napisz na <a href="mailto:kontakt@kombain.pl">kontakt@kombain.pl</a>'
    );
    expect(source).not.toContain("Wolisz własny program pocztowy");
  });

  it("komunikat sukcesu używa zwykłego hyphena U+002D zamiast em dash", () => {
    expect(source).toContain("Dziękujemy - wiadomość została wysłana.");
    expect(source).not.toContain("Dziękujemy — wiadomość została wysłana.");
  });
});

describe("zabezpieczenia formularza /kontakt", () => {
  it("honeypot to nieobowiązkowy checkbox „nie jestem robotem” poza ekranem (aria-hidden/tabindex/autocomplete)", () => {
    expect(source).toContain("form-honeypot");
    expect(source).toContain('aria-hidden="true"');
    expect(source).toContain("nie jestem robotem");
    expect(source).not.toContain("Strona internetowa");

    const honeypotInput = source.match(/<input[^>]*name=\{HONEYPOT_FIELD\}[^>]*>/)?.[0] ?? "";
    expect(honeypotInput).toContain('type="checkbox"');
    expect(honeypotInput).toContain('tabindex="-1"');
    expect(honeypotInput).toContain('autocomplete="off"');
    expect(honeypotInput).not.toContain("required");
  });

  it("Turnstile: kontener widgetu, render z sitekeya z env i oficjalny api.js Cloudflare", () => {
    expect(source).toContain('id="contact-turnstile"');
    expect(source).toContain("TURNSTILE_SITE_KEY");
    expect(source).toContain("turnstile.render");
    expect(source).toContain("challenges.cloudflare.com/turnstile/v0/api.js");
    expect(source).toContain("interaction-only");
  });

  it("e-mail i wiadomość są wymagane w UI (atrybut required)", () => {
    expect(source).toMatch(/<input[^>]*name="email"[^>]*required/);
    expect(source).toMatch(/<textarea[^>]*name="message"[^>]*required/);
  });

  it("formularz nadal wysyła na /api/contact", () => {
    expect(source).toContain('action="/api/contact"');
  });
});

describe("zgoda na Politykę Prywatności w formularzu /kontakt", () => {
  const consentInput = source.match(/<input[^>]*name=\{CONSENT_FIELD\}[^>]*>/)?.[0] ?? "";

  it("checkbox zgody jest wymagany (required) i domyślnie odznaczony (brak atrybutu checked)", () => {
    expect(consentInput).toContain('type="checkbox"');
    expect(consentInput).toContain("required");
    expect(consentInput).toContain("value={CONSENT_VALUE}");
    expect(consentInput).not.toContain("checked");
  });

  it("etykieta jest powiązana z checkboxem (for/id) — dostępna nazwa pochodzi z labela", () => {
    expect(consentInput).toContain('id="contact-consent"');
    expect(source).toContain('<label for="contact-consent">');
  });

  it("dokładny tekst „Akceptuję Politykę Prywatności” z linkiem do /polityka-prywatnosci (bez literówki)", () => {
    expect(normalized).toContain(
      'Akceptuję <a href="/polityka-prywatnosci">Politykę Prywatności</a>'
    );
    expect(source).not.toContain("Prywatnośći");
  });

  it("link polityki to zwykły anchor bez obsługi kliknięcia — nie zaznacza zgody ani nie wysyła formularza", () => {
    const link = source.match(/<a[^>]*href="\/polityka-prywatnosci"[^>]*>/)?.[0] ?? "";
    expect(link).toBeTruthy();
    expect(link).not.toContain("onclick");
    expect(link).not.toContain("form=");
    expect(consentInput).not.toContain("form=");
  });
});

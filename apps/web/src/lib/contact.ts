/**
 * Obsługa formularza kontaktowego (/kontakt → POST /api/contact).
 *
 * Zapis write-only do kolekcji Directus `contact_messages` wyłącznie po stronie
 * serwera: token `DIRECTUS_WRITE_TOKEN` nigdy nie trafia do bundle'u klienta,
 * logów ani odpowiedzi HTTP. Rola zapisu nie ma uprawnienia read, więc każdy
 * status 2xx Directusa jest sukcesem — body odpowiedzi jest ignorowane.
 *
 * Antyspam: Cloudflare Turnstile (widget w trybie Invisible) — token z ukrytego
 * pola `cf-turnstile-response` jest OBOWIĄZKOWO weryfikowany przez Siteverify
 * przed zapisem. Fail closed: brak tokena, błędny token, błąd/timeout Siteverify
 * albo brak konfiguracji = odrzucenie bez zapisu rekordu (żadnego bypassu).
 * Sekret `TURNSTILE_SECRET_KEY` wyłącznie server-side; site key jest publiczny.
 *
 * Zgoda na Politykę Prywatności: checkbox `consent` jest obowiązkowy w UI i w API
 * (bramka przed walidacją pól i Turnstile); pole nie trafia do zapisu w Directus.
 */

/** Limity zgodne ze schematem DB (name 200, email 320) oraz jawny limit wiadomości spójny z UI. */
export const CONTACT_NAME_MAX = 200;
export const CONTACT_EMAIL_MAX = 320;
export const CONTACT_MESSAGE_MAX = 5000;

/** Nazwa pola honeypot — niewidoczny dla ludzi checkbox, zaznaczany przez boty. */
export const HONEYPOT_FIELD = "website";

/** Nazwa ukrytego pola z tokenem Turnstile (domyślny `response-field-name` widgetu). */
export const TURNSTILE_RESPONSE_FIELD = "cf-turnstile-response";

/** Nazwa pola checkboxa zgody na Politykę Prywatności (bramka — pole NIE jest zapisywane w Directus). */
export const CONSENT_FIELD = "consent";

/** Wartość wysyłana przez formularz, gdy checkbox zgody jest zaznaczony. */
export const CONSENT_VALUE = "yes";

/** Endpoint Siteverify — weryfikacja tokena wyłącznie po stronie serwera. */
const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

const REQUEST_TIMEOUT_MS = 10_000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface ContactEnv {
  DIRECTUS_URL?: string;
  DIRECTUS_WRITE_TOKEN?: string;
  TURNSTILE_SECRET_KEY?: string;
}

export interface ContactPayload {
  name: string;
  email: string;
  message: string;
}

export type ContactFieldErrors = Partial<Record<keyof ContactPayload, string>>;

export type ContactValidation =
  | { ok: true; value: ContactPayload }
  | { ok: false; errors: ContactFieldErrors };

function jsonResponse(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

/** Tylko POST jest dozwolony — pozostałe metody dostają 405 z nagłówkiem Allow. */
export function methodNotAllowed(): Response {
  return jsonResponse(405, { ok: false, error: "Metoda niedozwolona." }, { Allow: "POST" });
}

/** Trim + walidacja pól formularza; limity spójne z atrybutami maxlength w UI. */
export function validateContactInput(raw: unknown): ContactValidation {
  const record = (raw ?? {}) as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const email = typeof record.email === "string" ? record.email.trim() : "";
  const message = typeof record.message === "string" ? record.message.trim() : "";

  const errors: ContactFieldErrors = {};
  if (!name) {
    errors.name = "Podaj imię lub firmę.";
  } else if (name.length > CONTACT_NAME_MAX) {
    errors.name = `Imię lub firma może mieć najwyżej ${CONTACT_NAME_MAX} znaków.`;
  }
  if (!email) {
    errors.email = "Podaj adres e-mail.";
  } else if (email.length > CONTACT_EMAIL_MAX) {
    errors.email = `Adres e-mail może mieć najwyżej ${CONTACT_EMAIL_MAX} znaków.`;
  } else if (!EMAIL_PATTERN.test(email)) {
    errors.email = "Podaj poprawny adres e-mail.";
  }
  if (!message) {
    errors.message = "Napisz wiadomość.";
  } else if (message.length > CONTACT_MESSAGE_MAX) {
    errors.message = `Wiadomość może mieć najwyżej ${CONTACT_MESSAGE_MAX} znaków.`;
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { name, email, message } };
}

/** Honeypot zaznaczony (checkbox „on”/true albo dowolna niepusta wartość) → bot; zapis nigdy nie następuje. */
function isHoneypotFilled(raw: unknown): boolean {
  const record = (raw ?? {}) as Record<string, unknown>;
  const value = record[HONEYPOT_FIELD];
  if (value === true) return true;
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Bramka zgody na Politykę Prywatności: przechodzi wyłącznie jawne potwierdzenie
 * (wartość wysyłana przez formularz albo true w JSON). Brak pola, pusta wartość,
 * false/„off”/„on” i inne niepotwierdzone wartości → odrzucenie żądania.
 */
export function isConsentGiven(raw: unknown): boolean {
  const record = (raw ?? {}) as Record<string, unknown>;
  const value = record[CONSENT_FIELD];
  if (value === true) return true;
  return typeof value === "string" && value.trim() === CONSENT_VALUE;
}

export type TurnstileVerification = { ok: true } | { ok: false; reason: "invalid" | "error" };

/**
 * Weryfikacja tokena Turnstile przez Cloudflare Siteverify (fail closed):
 * błąd sieci/timeout, non-2xx albo `success != true` → odrzucenie bez zapisu.
 * Sekret nigdy nie trafia do odpowiedzi HTTP ani logów.
 */
export async function verifyTurnstileToken(secret: string, token: string): Promise<TurnstileVerification> {
  let response: Response;
  try {
    response = await fetch(TURNSTILE_SITEVERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret, response: token }).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: "error" };
  }
  if (!response.ok) {
    return { ok: false, reason: "error" };
  }
  const result = (await response.json().catch(() => null)) as { success?: unknown } | null;
  return result?.success === true ? { ok: true } : { ok: false, reason: "invalid" };
}

/**
 * Pełny pipeline POST /api/contact. Odpowiedzi błędów są generyczne — nie ujawniają
 * sekretów ani wewnętrznych szczegółów (brak konfiguracji, błąd sieci, non-2xx Directusa).
 */
export async function handleContactPost(env: ContactEnv, request: Request): Promise<Response> {
  if (request.method.toUpperCase() !== "POST") {
    return methodNotAllowed();
  }

  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return jsonResponse(400, { ok: false, error: "Nieprawidłowe żądanie." });
  }

  // Bramka zgody: brak jawnego potwierdzenia → 400 zgodnie z konwencją błędów walidacji, zero zapisu.
  if (!isConsentGiven(raw)) {
    return jsonResponse(400, {
      ok: false,
      error: "Popraw wskazane pola i spróbuj ponownie.",
      fields: { [CONSENT_FIELD]: "Potwierdź akceptację Polityki Prywatności." },
    });
  }

  // Bot dostaje pozorny sukces, ale żaden fetch (Siteverify ani Directus) nie jest wykonywany.
  if (isHoneypotFilled(raw)) {
    return jsonResponse(200, { ok: true });
  }

  const validation = validateContactInput(raw);
  if (!validation.ok) {
    return jsonResponse(400, {
      ok: false,
      error: "Popraw wskazane pola i spróbuj ponownie.",
      fields: validation.errors,
    });
  }

  const baseUrl = env.DIRECTUS_URL?.trim().replace(/\/+$/, "") ?? "";
  const token = env.DIRECTUS_WRITE_TOKEN?.trim() ?? "";
  const turnstileSecret = env.TURNSTILE_SECRET_KEY?.trim() ?? "";
  if (!baseUrl || !token || !turnstileSecret) {
    return jsonResponse(500, {
      ok: false,
      error: "Formularz jest chwilowo niedostępny. Spróbuj ponownie później.",
    });
  }

  // Fail closed: brak tokena Turnstile → odrzucenie bez Siteverify i bez zapisu.
  const record = (raw ?? {}) as Record<string, unknown>;
  const rawTurnstileToken = record[TURNSTILE_RESPONSE_FIELD];
  const turnstileToken = typeof rawTurnstileToken === "string" ? rawTurnstileToken.trim() : "";
  if (!turnstileToken) {
    return jsonResponse(400, {
      ok: false,
      error: "Brakuje potwierdzenia antyspamowego. Odśwież stronę i spróbuj ponownie.",
    });
  }

  const turnstile = await verifyTurnstileToken(turnstileSecret, turnstileToken);
  if (!turnstile.ok) {
    return turnstile.reason === "invalid"
      ? jsonResponse(403, {
          ok: false,
          error: "Weryfikacja antyspamowa nie powiodła się. Odśwież stronę i spróbuj ponownie.",
        })
      : jsonResponse(502, {
          ok: false,
          error: "Nie udało się wysłać wiadomości. Spróbuj ponownie później.",
        });
  }

  try {
    const response = await fetch(`${baseUrl}/items/contact_messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      // Wyłącznie pola objęte permission create; status=new ustawia preset Directusa.
      body: JSON.stringify(validation.value),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    // Rola write-only nie ma odczytu — każdy 2xx jest sukcesem, body ignorujemy.
    if (response.status >= 200 && response.status < 300) {
      return jsonResponse(200, { ok: true });
    }
    return jsonResponse(502, {
      ok: false,
      error: "Nie udało się wysłać wiadomości. Spróbuj ponownie później.",
    });
  } catch {
    return jsonResponse(502, {
      ok: false,
      error: "Nie udało się wysłać wiadomości. Spróbuj ponownie później.",
    });
  }
}

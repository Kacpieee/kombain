import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONSENT_FIELD,
  CONSENT_VALUE,
  CONTACT_EMAIL_MAX,
  CONTACT_MESSAGE_MAX,
  CONTACT_NAME_MAX,
  HONEYPOT_FIELD,
  TURNSTILE_RESPONSE_FIELD,
  handleContactPost,
  methodNotAllowed,
  validateContactInput,
  type ContactEnv,
} from "./contact.js";

const ENV: ContactEnv = {
  DIRECTUS_URL: "https://cms.example/",
  DIRECTUS_WRITE_TOKEN: "secret-write-token",
  TURNSTILE_SECRET_KEY: "secret-turnstile-key",
};

const VALID = {
  name: "  Jan Kowalski  ",
  email: " jan@example.com ",
  message: "  Dzień dobry, proszę o kontakt.  ",
  [CONSENT_FIELD]: CONSENT_VALUE,
  [TURNSTILE_RESPONSE_FIELD]: "valid-turnstile-token",
};

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

function postRequest(body: unknown): Request {
  return new Request("https://kombain.pl/api/contact", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

type FetchHandler = (url: string, init?: RequestInit) => Response | Promise<Response>;

function stubFetch(handler: FetchHandler) {
  const fn = vi.fn(async (url: unknown, init?: RequestInit) => handler(String(url), init));
  vi.stubGlobal("fetch", fn);
  return fn;
}

function isSiteverify(url: string): boolean {
  return url.includes("siteverify");
}

/** Domyślny mock: Siteverify zwraca success=true, Directus zwraca podany status. */
function mockHappyPath(directusStatus = 200, directusBody: string | null = null) {
  return stubFetch((url) => {
    if (isSiteverify(url)) {
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return new Response(directusBody, { status: directusStatus });
  });
}

/** Mock, w którym Siteverify zwraca podany body/status (Directus nie powinien być wołany). */
function mockSiteverify(status: number, body: string | null) {
  return stubFetch((url) => {
    if (isSiteverify(url)) {
      return new Response(body, { status });
    }
    return new Response(null, { status: 200 });
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("metoda", () => {
  it("tylko POST — GET dostaje 405 z Allow: POST i bez fetch", async () => {
    const fetchMock = mockHappyPath();
    const getRequest = new Request("https://kombain.pl/api/contact", { method: "GET" });
    const response = await handleContactPost(ENV, getRequest);
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("methodNotAllowed zwraca 405 z Allow: POST", () => {
    const response = methodNotAllowed();
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");
  });
});

describe("walidacja", () => {
  it("niepoprawny JSON body → 400 bez fetch", async () => {
    const fetchMock = mockHappyPath();
    const request = new Request("https://kombain.pl/api/contact", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{nie-json",
    });
    const response = await handleContactPost(ENV, request);
    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("puste pola → 400 z błędami pól i bez fetch; komunikat imienia mówi o „firmie”", async () => {
    const fetchMock = mockHappyPath();
    const response = await handleContactPost(
      ENV,
      postRequest({ name: " ", email: "", message: "", [CONSENT_FIELD]: CONSENT_VALUE })
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { ok: boolean; fields: Record<string, string> };
    expect(body.ok).toBe(false);
    expect(Object.keys(body.fields).sort()).toEqual(["email", "message", "name"]);
    expect(body.fields.name).toBe("Podaj imię lub firmę.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("wiadomość z samych białych znaków lub brak pola message → 400 bez fetch", async () => {
    const fetchMock = mockHappyPath();
    const whitespace = await handleContactPost(ENV, postRequest({ ...VALID, message: "   \n\t " }));
    expect(whitespace.status).toBe(400);
    const whitespaceBody = (await whitespace.json()) as { fields: Record<string, string> };
    expect(whitespaceBody.fields.message).toBe("Napisz wiadomość.");

    const missing = await handleContactPost(
      ENV,
      postRequest({ name: "Jan", email: "jan@example.com", [CONSENT_FIELD]: CONSENT_VALUE })
    );
    expect(missing.status).toBe(400);
    const missingBody = (await missing.json()) as { fields: Record<string, string> };
    expect(missingBody.fields.message).toBe("Napisz wiadomość.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("brak pola email → 400 bez fetch", async () => {
    const fetchMock = mockHappyPath();
    const response = await handleContactPost(
      ENV,
      postRequest({ name: "Jan", message: "Treść", [CONSENT_FIELD]: CONSENT_VALUE })
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { fields: Record<string, string> };
    expect(body.fields.email).toBe("Podaj adres e-mail.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("limity zgodne z DB i UI: name > 200, email > 320, message > 5000 → 400", async () => {
    const fetchMock = mockHappyPath();
    const tooLong = await handleContactPost(
      ENV,
      postRequest({
        name: "x".repeat(CONTACT_NAME_MAX + 1),
        email: `a@${"b".repeat(CONTACT_EMAIL_MAX)}.pl`,
        message: "y".repeat(CONTACT_MESSAGE_MAX + 1),
        [CONSENT_FIELD]: CONSENT_VALUE,
      })
    );
    expect(tooLong.status).toBe(400);
    const body = (await tooLong.json()) as { fields: Record<string, string> };
    expect(Object.keys(body.fields).sort()).toEqual(["email", "message", "name"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("niepoprawny format e-mail → 400", async () => {
    const fetchMock = mockHappyPath();
    for (const email of ["brak-at.example.com", "a@b", "a b@example.com", "@example.com"]) {
      const response = await handleContactPost(ENV, postRequest({ ...VALID, email }));
      expect(response.status).toBe(400);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("validateContactInput trimuje wartości przed zapisem", () => {
    const result = validateContactInput(VALID);
    expect(result).toEqual({
      ok: true,
      value: { name: "Jan Kowalski", email: "jan@example.com", message: "Dzień dobry, proszę o kontakt." },
    });
  });
});

describe("zgoda na Politykę Prywatności (bramka przed walidacją pól i Turnstile)", () => {
  it("brak pola consent → 400 z błędem pola i ZERO fetch (bez Siteverify i bez zapisu)", async () => {
    const fetchMock = mockHappyPath();
    const noConsent = {
      name: VALID.name,
      email: VALID.email,
      message: VALID.message,
      [TURNSTILE_RESPONSE_FIELD]: "valid-turnstile-token",
    };
    const response = await handleContactPost(ENV, postRequest(noConsent));
    expect(response.status).toBe(400);
    const body = (await response.json()) as { ok: boolean; fields: Record<string, string> };
    expect(body.ok).toBe(false);
    expect(body.fields[CONSENT_FIELD]).toBe("Potwierdź akceptację Polityki Prywatności.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("brak/niepoprawna zgoda przy wypełnionym honeypocie → 400 i ZERO fetch", async () => {
    const fetchMock = mockHappyPath();
    const missingConsent = await handleContactPost(
      ENV,
      postRequest({
        name: VALID.name,
        email: VALID.email,
        message: VALID.message,
        [TURNSTILE_RESPONSE_FIELD]: "valid-turnstile-token",
        [HONEYPOT_FIELD]: "on",
      })
    );
    const invalidConsent = await handleContactPost(
      ENV,
      postRequest({ ...VALID, [CONSENT_FIELD]: "off", [HONEYPOT_FIELD]: "on" })
    );
    expect(missingConsent.status).toBe(400);
    expect(invalidConsent.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("false/off/puste/inne niepotwierdzone wartości → 400 bez żadnego fetch", async () => {
    for (const value of [false, "off", "", "   ", "no", "on", "true", 0, null]) {
      vi.unstubAllGlobals();
      const fetchMock = mockHappyPath();
      const response = await handleContactPost(ENV, postRequest({ ...VALID, [CONSENT_FIELD]: value }));
      expect(response.status).toBe(400);
      const body = (await response.json()) as { fields: Record<string, string> };
      expect(body.fields[CONSENT_FIELD]).toBe("Potwierdź akceptację Polityki Prywatności.");
      expect(fetchMock).not.toHaveBeenCalled();
    }
  });

  it("jawne potwierdzenie (wartość formularza) przechodzi do Turnstile i zapisu; payload Directus BEZ pola consent", async () => {
    const fetchMock = mockHappyPath(200, '{"data":{"id":"1"}}');
    const response = await handleContactPost(ENV, postRequest(VALID));
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    const payload = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(payload).toEqual({
      name: "Jan Kowalski",
      email: "jan@example.com",
      message: "Dzień dobry, proszę o kontakt.",
    });
    expect(CONSENT_FIELD in payload).toBe(false);
  });

  it("true w JSON także jest jawnym potwierdzeniem i przechodzi dalej", async () => {
    const fetchMock = mockHappyPath();
    const response = await handleContactPost(ENV, postRequest({ ...VALID, [CONSENT_FIELD]: true }));
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("poprawna zgoda nie zastępuje walidacji pozostałych pól: puste pola → 400 z błędami pól", async () => {
    const fetchMock = mockHappyPath();
    const response = await handleContactPost(
      ENV,
      postRequest({ name: " ", email: "", message: "", [CONSENT_FIELD]: CONSENT_VALUE })
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { fields: Record<string, string> };
    expect(Object.keys(body.fields).sort()).toEqual(["email", "message", "name"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("honeypot (checkbox „nie jestem robotem”)", () => {
  it("zaznaczony checkbox („on”) → pozorny sukces 200 i ZERO fetch (Siteverify ani Directus)", async () => {
    const fetchMock = mockHappyPath();
    const response = await handleContactPost(ENV, postRequest({ ...VALID, [HONEYPOT_FIELD]: "on" }));
    expect(response.status).toBe(200);
    expect((await response.json()) as { ok: boolean }).toEqual({ ok: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("zaznaczony checkbox (true w JSON) lub wypełniona wartość tekstowa → pozorny sukces bez fetch", async () => {
    const fetchMock = mockHappyPath();
    for (const value of [true, "http://spam.example"]) {
      const response = await handleContactPost(ENV, postRequest({ ...VALID, [HONEYPOT_FIELD]: value }));
      expect(response.status).toBe(200);
      expect((await response.json()) as { ok: boolean }).toEqual({ ok: true });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("brak zaznaczenia (pole nieobecne) nie blokuje człowieka — żądanie przechodzi dalej", async () => {
    const fetchMock = mockHappyPath();
    const response = await handleContactPost(ENV, postRequest(VALID));
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalled();
  });
});

describe("turnstile (Siteverify, fail closed)", () => {
  it("poprawny token → Siteverify wołany jako pierwszy z secret+response, potem zapis do Directus", async () => {
    const fetchMock = mockHappyPath();
    const response = await handleContactPost(ENV, postRequest(VALID));
    expect(response.status).toBe(200);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [siteverifyUrl, siteverifyInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(siteverifyUrl).toBe(SITEVERIFY_URL);
    expect(siteverifyInit.method).toBe("POST");
    const siteverifyBody = String(siteverifyInit.body);
    expect(siteverifyBody).toContain("secret=secret-turnstile-key");
    expect(siteverifyBody).toContain("response=valid-turnstile-token");

    const [directusUrl] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(directusUrl).toBe("https://cms.example/items/contact_messages");
  });

  it("brak tokena → 400 bez żadnego fetch", async () => {
    const fetchMock = mockHappyPath();
    const noToken = {
      name: VALID.name,
      email: VALID.email,
      message: VALID.message,
      [CONSENT_FIELD]: CONSENT_VALUE,
    };
    const response = await handleContactPost(ENV, postRequest(noToken));
    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("token z samych białych znaków → 400 bez żadnego fetch", async () => {
    const fetchMock = mockHappyPath();
    const response = await handleContactPost(ENV, postRequest({ ...VALID, [TURNSTILE_RESPONSE_FIELD]: "  " }));
    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("Siteverify success=false → 403, Directus NIE jest wołany (tylko 1 fetch)", async () => {
    const fetchMock = mockSiteverify(200, JSON.stringify({ success: false, "error-codes": ["invalid-input-response"] }));
    const response = await handleContactPost(ENV, postRequest(VALID));
    expect(response.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(isSiteverify(String(fetchMock.mock.calls[0][0]))).toBe(true);
  });

  it("Siteverify bez pola success w odpowiedzi → 403 bez zapisu", async () => {
    const fetchMock = mockSiteverify(200, JSON.stringify({ something: "else" }));
    const response = await handleContactPost(ENV, postRequest(VALID));
    expect(response.status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("Siteverify non-2xx → 502 bez zapisu do Directus", async () => {
    for (const status of [400, 500, 503]) {
      vi.unstubAllGlobals();
      const fetchMock = mockSiteverify(status, "upstream error");
      const response = await handleContactPost(ENV, postRequest(VALID));
      expect(response.status).toBe(502);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("błąd sieci/timeout Siteverify (fetch odrzuca) → 502 bez zapisu", async () => {
    const fetchMock = stubFetch(() => {
      throw new Error("network down");
    });
    const response = await handleContactPost(ENV, postRequest(VALID));
    expect(response.status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await response.text()).not.toContain("network down");
  });
});

describe("zapis do Directus", () => {
  it("dokładny URL, auth Bearer i payload wyłącznie {name,email,message} (po trimie, bez tokena Turnstile)", async () => {
    const fetchMock = mockHappyPath(200, '{"data":{"id":"1"}}');
    const response = await handleContactPost(ENV, postRequest(VALID));
    expect(response.status).toBe(200);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("https://cms.example/items/contact_messages");
    expect(init.method).toBe("POST");
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("Bearer secret-write-token");
    expect(headers.get("Content-Type")).toBe("application/json");
    const payload = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(payload).toEqual({
      name: "Jan Kowalski",
      email: "jan@example.com",
      message: "Dzień dobry, proszę o kontakt.",
    });
    expect(Object.keys(payload).sort()).toEqual(["email", "message", "name"]);
  });

  it("każdy 2xx bez body jest sukcesem (rola write-only nie ma read)", async () => {
    for (const status of [200, 201, 204]) {
      vi.unstubAllGlobals();
      mockHappyPath(status, null);
      const response = await handleContactPost(ENV, postRequest(VALID));
      expect(response.status).toBe(200);
      expect((await response.json()) as { ok: boolean }).toEqual({ ok: true });
    }
  });

  it("non-2xx Directus → kontrolowany 502 bez szczegółów", async () => {
    for (const status of [400, 403, 500]) {
      vi.unstubAllGlobals();
      mockHappyPath(status, '{"errors":[{"message":"internal detail"}]}');
      const response = await handleContactPost(ENV, postRequest(VALID));
      expect(response.status).toBe(502);
      const text = await response.text();
      expect(text).not.toContain("internal detail");
      expect(text).not.toContain("secret-write-token");
    }
  });

  it("błąd sieci Directus (fetch odrzuca po udanym Siteverify) → kontrolowany 502", async () => {
    const fn = stubFetch((url) => {
      if (isSiteverify(url)) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      throw new Error("network down");
    });
    const response = await handleContactPost(ENV, postRequest(VALID));
    expect(response.status).toBe(502);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(await response.text()).not.toContain("network down");
  });
});

describe("konfiguracja i sekrety", () => {
  it("brak DIRECTUS_URL → 500 bez fetch", async () => {
    const fetchMock = mockHappyPath();
    const response = await handleContactPost(
      { DIRECTUS_WRITE_TOKEN: "secret-write-token", TURNSTILE_SECRET_KEY: "secret-turnstile-key" },
      postRequest(VALID)
    );
    expect(response.status).toBe(500);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("brak DIRECTUS_WRITE_TOKEN → 500 bez fetch", async () => {
    const fetchMock = mockHappyPath();
    const response = await handleContactPost(
      { DIRECTUS_URL: "https://cms.example", TURNSTILE_SECRET_KEY: "secret-turnstile-key" },
      postRequest(VALID)
    );
    expect(response.status).toBe(500);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("brak TURNSTILE_SECRET_KEY → 500 bez fetch (fail closed, brak cichego bypassu)", async () => {
    const fetchMock = mockHappyPath();
    const response = await handleContactPost(
      { DIRECTUS_URL: "https://cms.example", DIRECTUS_WRITE_TOKEN: "secret-write-token" },
      postRequest(VALID)
    );
    expect(response.status).toBe(500);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sekrety nigdy nie wyciekają do odpowiedzi (sukces i błędy)", async () => {
    mockHappyPath(200, null);
    const success = await handleContactPost(ENV, postRequest(VALID));
    const successText = await success.text();
    expect(successText).not.toContain("secret-write-token");
    expect(successText).not.toContain("secret-turnstile-key");
    expect([...success.headers.entries()].map(([, v]) => v).join(" ")).not.toContain("secret-turnstile-key");

    vi.unstubAllGlobals();
    mockHappyPath(500, null);
    const failure = await handleContactPost(ENV, postRequest(VALID));
    const failureText = await failure.text();
    expect(failureText).not.toContain("secret-write-token");
    expect(failureText).not.toContain("secret-turnstile-key");

    vi.unstubAllGlobals();
    const noConfig = await handleContactPost({}, postRequest(VALID));
    expect(await noConfig.text()).not.toContain("secret-turnstile-key");
  });
});
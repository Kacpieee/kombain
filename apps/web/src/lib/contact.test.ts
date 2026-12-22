import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTACT_EMAIL_MAX,
  CONTACT_MESSAGE_MAX,
  CONTACT_NAME_MAX,
  HONEYPOT_FIELD,
  handleContactPost,
  methodNotAllowed,
  validateContactInput,
  type ContactEnv,
} from "./contact.js";

const ENV: ContactEnv = {
  DIRECTUS_URL: "https://cms.example/",
  DIRECTUS_WRITE_TOKEN: "secret-write-token",
};

const VALID = {
  name: "  Jan Kowalski  ",
  email: " jan@example.com ",
  message: "  Dzień dobry, proszę o kontakt.  ",
};

function postRequest(body: unknown): Request {
  return new Request("https://kombain.pl/api/contact", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function mockFetchResponse(status: number, body: string | null = null) {
  const fn = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response(body, { status }));
  vi.stubGlobal("fetch", fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("metoda", () => {
  it("tylko POST — GET dostaje 405 z Allow: POST i bez fetch", async () => {
    const fetchMock = mockFetchResponse(200);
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
    const fetchMock = mockFetchResponse(200);
    const request = new Request("https://kombain.pl/api/contact", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{nie-json",
    });
    const response = await handleContactPost(ENV, request);
    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("puste pola → 400 z błędami pól i bez fetch", async () => {
    const fetchMock = mockFetchResponse(200);
    const response = await handleContactPost(ENV, postRequest({ name: " ", email: "", message: "" }));
    expect(response.status).toBe(400);
    const body = (await response.json()) as { ok: boolean; fields: Record<string, string> };
    expect(body.ok).toBe(false);
    expect(Object.keys(body.fields).sort()).toEqual(["email", "message", "name"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("limity zgodne z DB i UI: name > 200, email > 320, message > 5000 → 400", async () => {
    const fetchMock = mockFetchResponse(200);
    const tooLong = await handleContactPost(
      ENV,
      postRequest({
        name: "x".repeat(CONTACT_NAME_MAX + 1),
        email: `a@${"b".repeat(CONTACT_EMAIL_MAX)}.pl`,
        message: "y".repeat(CONTACT_MESSAGE_MAX + 1),
      })
    );
    expect(tooLong.status).toBe(400);
    const body = (await tooLong.json()) as { fields: Record<string, string> };
    expect(Object.keys(body.fields).sort()).toEqual(["email", "message", "name"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("niepoprawny format e-mail → 400", async () => {
    const fetchMock = mockFetchResponse(200);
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

describe("honeypot", () => {
  it("wypełnione pole honeypot → pozorny sukces 200 i ZERO fetch do Directus", async () => {
    const fetchMock = mockFetchResponse(200);
    const response = await handleContactPost(ENV, postRequest({ ...VALID, [HONEYPOT_FIELD]: "http://spam.example" }));
    expect(response.status).toBe(200);
    expect((await response.json()) as { ok: boolean }).toEqual({ ok: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("zapis do Directus", () => {
  it("dokładny URL, auth Bearer i payload wyłącznie {name,email,message} (po trimie)", async () => {
    const fetchMock = mockFetchResponse(200, '{"data":{"id":"1"}}');
    const response = await handleContactPost(ENV, postRequest(VALID));
    expect(response.status).toBe(200);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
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
      mockFetchResponse(status, null);
      const response = await handleContactPost(ENV, postRequest(VALID));
      expect(response.status).toBe(200);
      expect((await response.json()) as { ok: boolean }).toEqual({ ok: true });
    }
  });

  it("non-2xx Directus → kontrolowany 502 bez szczegółów", async () => {
    for (const status of [400, 403, 500]) {
      vi.unstubAllGlobals();
      mockFetchResponse(status, '{"errors":[{"message":"internal detail"}]}');
      const response = await handleContactPost(ENV, postRequest(VALID));
      expect(response.status).toBe(502);
      const text = await response.text();
      expect(text).not.toContain("internal detail");
      expect(text).not.toContain("secret-write-token");
    }
  });

  it("błąd sieci (fetch odrzuca) → kontrolowany 502", async () => {
    const fn = vi.fn(async () => {
      throw new Error("network down");
    });
    vi.stubGlobal("fetch", fn);
    const response = await handleContactPost(ENV, postRequest(VALID));
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("network down");
  });
});

describe("konfiguracja i sekrety", () => {
  it("brak DIRECTUS_URL → 500 bez fetch", async () => {
    const fetchMock = mockFetchResponse(200);
    const response = await handleContactPost({ DIRECTUS_WRITE_TOKEN: "secret-write-token" }, postRequest(VALID));
    expect(response.status).toBe(500);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("brak DIRECTUS_WRITE_TOKEN → 500 bez fetch", async () => {
    const fetchMock = mockFetchResponse(200);
    const response = await handleContactPost({ DIRECTUS_URL: "https://cms.example" }, postRequest(VALID));
    expect(response.status).toBe(500);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("token nigdy nie wycieka do odpowiedzi (sukces i błędy)", async () => {
    mockFetchResponse(200, null);
    const success = await handleContactPost(ENV, postRequest(VALID));
    expect(await success.text()).not.toContain("secret-write-token");
    expect([...success.headers.entries()].map(([, v]) => v).join(" ")).not.toContain("secret-write-token");

    vi.unstubAllGlobals();
    mockFetchResponse(500, null);
    const failure = await handleContactPost(ENV, postRequest(VALID));
    expect(await failure.text()).not.toContain("secret-write-token");

    vi.unstubAllGlobals();
    const noConfig = await handleContactPost({}, postRequest(VALID));
    expect(await noConfig.text()).not.toContain("secret-write-token");
  });
});

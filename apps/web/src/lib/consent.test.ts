import { describe, expect, it } from "vitest";
import {
  CONSENT_CATEGORIES,
  GA4_PLACEHOLDER_ID,
  buildConsentDefault,
  buildConsentUpdate,
  isRealGa4Id,
  resolveGa4Id,
} from "./consent.js";

describe("buildConsentDefault", () => {
  it("zwraca wszystkie kategorie jako 'denied' (Consent Mode v2 default)", () => {
    expect(buildConsentDefault()).toEqual({
      analytics_storage: "denied",
      ad_storage: "denied",
      ad_user_data: "denied",
      ad_personalization: "denied",
    });
  });
});

describe("buildConsentUpdate", () => {
  it("brak zaakceptowanych kategorii → wszystko 'denied'", () => {
    expect(buildConsentUpdate([])).toEqual({
      analytics_storage: "denied",
      ad_storage: "denied",
      ad_user_data: "denied",
      ad_personalization: "denied",
    });
  });

  it("tylko 'necessary' → wszystko 'denied' (necessary nie wpływa na Consent Mode)", () => {
    expect(buildConsentUpdate([CONSENT_CATEGORIES.necessary])).toEqual({
      analytics_storage: "denied",
      ad_storage: "denied",
      ad_user_data: "denied",
      ad_personalization: "denied",
    });
  });

  it("tylko 'analytics' → analytics_storage 'granted', reklamy nadal 'denied'", () => {
    expect(buildConsentUpdate([CONSENT_CATEGORIES.analytics])).toEqual({
      analytics_storage: "granted",
      ad_storage: "denied",
      ad_user_data: "denied",
      ad_personalization: "denied",
    });
  });

  it("tylko 'marketing' → reklamy 'granted', analytics nadal 'denied'", () => {
    expect(buildConsentUpdate([CONSENT_CATEGORIES.marketing])).toEqual({
      analytics_storage: "denied",
      ad_storage: "granted",
      ad_user_data: "granted",
      ad_personalization: "granted",
    });
  });

  it("'analytics' + 'marketing' → wszystko 'granted'", () => {
    expect(
      buildConsentUpdate([CONSENT_CATEGORIES.analytics, CONSENT_CATEGORIES.marketing])
    ).toEqual({
      analytics_storage: "granted",
      ad_storage: "granted",
      ad_user_data: "granted",
      ad_personalization: "granted",
    });
  });

  it("'necessary' + 'analytics' + 'marketing' → wszystko 'granted' (necessary pomijane)", () => {
    expect(
      buildConsentUpdate([
        CONSENT_CATEGORIES.necessary,
        CONSENT_CATEGORIES.analytics,
        CONSENT_CATEGORIES.marketing,
      ])
    ).toEqual({
      analytics_storage: "granted",
      ad_storage: "granted",
      ad_user_data: "granted",
      ad_personalization: "granted",
    });
  });

  it("nieznane kategorie są ignorowane", () => {
    expect(buildConsentUpdate(["unknown-category", "random"])).toEqual({
      analytics_storage: "denied",
      ad_storage: "denied",
      ad_user_data: "denied",
      ad_personalization: "denied",
    });
  });
});

describe("resolveGa4Id", () => {
  it("zwraca wartość z env gdy jest niepusta", () => {
    expect(resolveGa4Id("G-ABC123DEF4")).toBe("G-ABC123DEF4");
  });

  it("przycina białe znaki z wartości env", () => {
    expect(resolveGa4Id("  G-ABC123DEF4  ")).toBe("G-ABC123DEF4");
  });

  it("fallback na placeholder gdy env jest undefined", () => {
    expect(resolveGa4Id(undefined)).toBe(GA4_PLACEHOLDER_ID);
  });

  it("fallback na placeholder gdy env jest null", () => {
    expect(resolveGa4Id(null)).toBe(GA4_PLACEHOLDER_ID);
  });

  it("fallback na placeholder gdy env jest pustym stringiem", () => {
    expect(resolveGa4Id("")).toBe(GA4_PLACEHOLDER_ID);
  });

  it("fallback na placeholder gdy env to same białe znaki", () => {
    expect(resolveGa4Id("   ")).toBe(GA4_PLACEHOLDER_ID);
  });
});

describe("isRealGa4Id", () => {
  it("placeholder NIE jest realnym ID", () => {
    expect(isRealGa4Id(GA4_PLACEHOLDER_ID)).toBe(false);
  });

  it("poprawny format G-XXXXXXXXX jest realnym ID", () => {
    expect(isRealGa4Id("G-ABC123DEF4")).toBe(true);
    expect(isRealGa4Id("G-1A2B3C4D5E")).toBe(true);
  });

  it("niepoprawny format nie jest realnym ID", () => {
    expect(isRealGa4Id("UA-123456-1")).toBe(false);
    expect(isRealGa4Id("G-")).toBe(false);
    expect(isRealGa4Id("G-ABC 123")).toBe(false);
    expect(isRealGa4Id("")).toBe(false);
  });
});

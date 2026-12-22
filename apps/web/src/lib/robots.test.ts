import { describe, expect, it } from "vitest";
import { categoryNoindexDirective, robotsMetaContent } from "./robots.js";

describe("categoryNoindexDirective", () => {
  it("404 w kategorii → samo noindex (bez zmian względem dotychczasowego zachowania)", () => {
    expect(categoryNoindexDirective(true, 5)).toBe(true);
    expect(categoryNoindexDirective(true, 0)).toBe(true);
    expect(categoryNoindexDirective(true, null)).toBe(true);
  });

  it("pusta kategoria (200, zero opublikowanych artykułów) → noindex,follow", () => {
    expect(categoryNoindexDirective(false, 0)).toBe("noindex,follow");
  });

  it("kategoria z artykułami pozostaje indeksowalna", () => {
    expect(categoryNoindexDirective(false, 1)).toBe(false);
    expect(categoryNoindexDirective(false, 42)).toBe(false);
  });

  it("brak licznika przy poprawnej stronie → indeksowalna (stan nieosiągalny w praktyce)", () => {
    expect(categoryNoindexDirective(false, null)).toBe(false);
  });
});

describe("robotsMetaContent", () => {
  it("mapuje dyrektywę na treść meta tagu", () => {
    expect(robotsMetaContent(true)).toBe("noindex");
    expect(robotsMetaContent("noindex,follow")).toBe("noindex,follow");
  });

  it("brak dyrektywy → brak tagu (strona indeksowalna)", () => {
    expect(robotsMetaContent(false)).toBeNull();
    expect(robotsMetaContent(null)).toBeNull();
    expect(robotsMetaContent(undefined)).toBeNull();
  });
});

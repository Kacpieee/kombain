import { describe, expect, it } from "vitest";
import {
  MAX_PAGE_NUMBER,
  buildPagePath,
  buildPageRange,
  buildPaginationSeo,
  isPageOutOfRange,
  parsePageParam,
} from "./pagination.js";

const SITE = new URL("https://kombain.pl");

describe("parsePageParam", () => {
  it("brak parametru → strona 1", () => {
    expect(parsePageParam(null)).toEqual({ kind: "ok", page: 1 });
  });

  it("jawne ?page=1 → 301 na clean path", () => {
    expect(parsePageParam("1")).toEqual({ kind: "redirect_first" });
    expect(parsePageParam(" 1 ")).toEqual({ kind: "redirect_first" });
  });

  it("poprawne numery stron", () => {
    expect(parsePageParam("2")).toEqual({ kind: "ok", page: 2 });
    expect(parsePageParam("42")).toEqual({ kind: "ok", page: 42 });
    expect(parsePageParam(String(MAX_PAGE_NUMBER))).toEqual({ kind: "ok", page: MAX_PAGE_NUMBER });
  });

  it("śmieci i wartości spoza zakresu → invalid", () => {
    for (const raw of ["", "0", "-1", "01", "1.5", "abc", "2abc", "99999", "1e3", "+2", " 0 "]) {
      expect(parsePageParam(raw)).toEqual({ kind: "invalid" });
    }
  });
});

describe("buildPagePath", () => {
  it("strona 1 bez query stringa", () => {
    expect(buildPagePath("/", 1)).toBe("/");
    expect(buildPagePath("/kategoria/ai", 1)).toBe("/kategoria/ai");
    expect(buildPagePath("/kategoria/ai", 0)).toBe("/kategoria/ai");
  });

  it("strona 2+ z ?page=N", () => {
    expect(buildPagePath("/", 2)).toBe("/?page=2");
    expect(buildPagePath("/kategoria/ai", 7)).toBe("/kategoria/ai?page=7");
  });
});

describe("buildPaginationSeo", () => {
  it("pojedyncza strona: brak prev/next", () => {
    expect(buildPaginationSeo("/", SITE, 1, 1)).toEqual({
      canonical: "https://kombain.pl/",
      prev: null,
      next: null,
    });
  });

  it("strona 1 z 5: tylko next", () => {
    expect(buildPaginationSeo("/", SITE, 1, 5)).toEqual({
      canonical: "https://kombain.pl/",
      prev: null,
      next: "https://kombain.pl/?page=2",
    });
  });

  it("strona 2 z 5: prev to clean URL bez ?page=1", () => {
    expect(buildPaginationSeo("/", SITE, 2, 5)).toEqual({
      canonical: "https://kombain.pl/?page=2",
      prev: "https://kombain.pl/",
      next: "https://kombain.pl/?page=3",
    });
  });

  it("strona 3 z 5", () => {
    expect(buildPaginationSeo("/", SITE, 3, 5)).toEqual({
      canonical: "https://kombain.pl/?page=3",
      prev: "https://kombain.pl/?page=2",
      next: "https://kombain.pl/?page=4",
    });
  });

  it("ostatnia strona: brak next", () => {
    expect(buildPaginationSeo("/", SITE, 5, 5)).toEqual({
      canonical: "https://kombain.pl/?page=5",
      prev: "https://kombain.pl/?page=4",
      next: null,
    });
  });

  it("pusta lista (totalPages=0): brak prev/next", () => {
    expect(buildPaginationSeo("/", SITE, 1, 0)).toEqual({
      canonical: "https://kombain.pl/",
      prev: null,
      next: null,
    });
  });

  it("działa dla ścieżki kategorii", () => {
    expect(buildPaginationSeo("/kategoria/ai", SITE, 2, 3)).toEqual({
      canonical: "https://kombain.pl/kategoria/ai?page=2",
      prev: "https://kombain.pl/kategoria/ai",
      next: "https://kombain.pl/kategoria/ai?page=3",
    });
  });
});

describe("buildPageRange", () => {
  it("0 i 1 strona → brak paginacji / pojedyncza strona", () => {
    expect(buildPageRange(1, 0)).toEqual([]);
    expect(buildPageRange(1, 1)).toEqual([1]);
  });

  it("do 7 stron → pełna lista bez elips", () => {
    expect(buildPageRange(3, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(buildPageRange(4, 7)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("10 stron → okno wokół bieżącej strony bez zbędnych elips", () => {
    expect(buildPageRange(1, 10)).toEqual([1, 2, "ellipsis", 10]);
    expect(buildPageRange(2, 10)).toEqual([1, 2, 3, "ellipsis", 10]);
    expect(buildPageRange(3, 10)).toEqual([1, 2, 3, 4, "ellipsis", 10]);
    expect(buildPageRange(4, 10)).toEqual([1, 2, 3, 4, 5, "ellipsis", 10]);
    expect(buildPageRange(5, 10)).toEqual([1, "ellipsis", 4, 5, 6, "ellipsis", 10]);
    expect(buildPageRange(8, 10)).toEqual([1, "ellipsis", 7, 8, 9, 10]);
    expect(buildPageRange(9, 10)).toEqual([1, "ellipsis", 8, 9, 10]);
    expect(buildPageRange(10, 10)).toEqual([1, "ellipsis", 9, 10]);
  });
});

describe("isPageOutOfRange", () => {
  it("strona 1 zawsze legalna (także przy pustym listingu)", () => {
    expect(isPageOutOfRange(1, 0)).toBe(false);
    expect(isPageOutOfRange(1, 1)).toBe(false);
    expect(isPageOutOfRange(1, 7)).toBe(false);
  });

  it("strona > 1 ponad totalPages → 404", () => {
    expect(isPageOutOfRange(2, 0)).toBe(true);
    expect(isPageOutOfRange(2, 1)).toBe(true);
    expect(isPageOutOfRange(3, 2)).toBe(true);
    expect(isPageOutOfRange(2, 2)).toBe(false);
    expect(isPageOutOfRange(5, 5)).toBe(false);
  });
});

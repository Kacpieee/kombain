import { describe, expect, it } from "vitest";
import { CATEGORIES, CATEGORY_SLUGS, resolveCategoryInput } from "./prompts.js";

describe("CATEGORY_SLUGS i resolveCategoryInput", () => {
  it("mapuje dokładnie 6 kategorii na unikalne slugi kebab-case", () => {
    expect(Object.keys(CATEGORY_SLUGS)).toEqual([...CATEGORIES]);
    const slugs = Object.values(CATEGORY_SLUGS);
    expect(new Set(slugs).size).toBe(CATEGORIES.length);
    for (const slug of slugs) {
      expect(slug).toMatch(/^[a-z0-9-]+$/);
    }
  });

  it("rozwiązuje slug i pełną nazwę niezależnie od wielkości liter i spacji na brzegach", () => {
    for (const category of CATEGORIES) {
      const slug = CATEGORY_SLUGS[category];
      expect(resolveCategoryInput(slug)).toBe(category);
      expect(resolveCategoryInput(`  ${slug.toUpperCase()}  `)).toBe(category);
      expect(resolveCategoryInput(category)).toBe(category);
      expect(resolveCategoryInput(`  ${category.toLocaleLowerCase("pl")}  `)).toBe(category);
      expect(resolveCategoryInput(category.toLocaleUpperCase("pl"))).toBe(category);
    }
  });

  it("zwraca null dla pustego wejścia lub nieznanej kategorii", () => {
    expect(resolveCategoryInput("")).toBeNull();
    expect(resolveCategoryInput("   ")).toBeNull();
    expect(resolveCategoryInput("rolnictwo")).toBeNull();
    expect(resolveCategoryInput("agro-energetyka")).toBeNull();
  });
});

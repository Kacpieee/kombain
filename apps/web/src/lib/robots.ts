/**
 * Czysta logika dyrektyw robots (bez zależności od Astro) — decyzja `noindex` dla stron
 * kategorii i mapowanie na treść meta tagu. Wszystko testowalne jednostkowo.
 */

/**
 * Wartość proporcja `noindex` w `MainLayout`: `true` → samo „noindex” (dotychczasowe zachowanie
 * stron 404), „noindex,follow” → pełna dyrektywa dla pustych kategorii, `false` → brak tagu.
 */
export type NoindexDirective = boolean | "noindex,follow";

/**
 * Decyzja robots dla strony kategorii:
 * - 404 (brak kategorii / strona poza zakresem) → `true` (samo „noindex”, bez zmian),
 * - pusta kategoria (status 200, zero opublikowanych artykułów) → „noindex,follow”,
 * - kategoria z artykułami → `false` (pozostaje indeksowalna).
 */
export function categoryNoindexDirective(isNotFound: boolean, totalCount: number | null): NoindexDirective {
  if (isNotFound) return true;
  if (totalCount === 0) return "noindex,follow";
  return false;
}

/** Treść `<meta name="robots">` dla layoutu; `null` → brak tagu (strona indeksowalna). */
export function robotsMetaContent(directive: NoindexDirective | null | undefined): string | null {
  if (!directive) return null;
  return directive === "noindex,follow" ? "noindex,follow" : "noindex";
}

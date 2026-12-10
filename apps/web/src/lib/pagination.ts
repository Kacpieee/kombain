/**
 * Czysta logika paginacji SSR (bez zależności od Astro/Directusa) — parsowanie `?page=`,
 * budowa URL-i SEO i zakresu numerów stron. Wszystko testowalne jednostkowo.
 */

/** Górne ograniczenie numeru strony — chroni przed absurdalnym `offset` w Directusie. */
export const MAX_PAGE_NUMBER = 10_000;

export type ParsedPageParam =
  | { kind: "ok"; page: number }
  | { kind: "redirect_first" }
  | { kind: "invalid" };

/**
 * `null` → strona 1 (czysty URL). Jawne `?page=1` → 301 na clean path (jeden kanoniczny adres).
 * Wszystko poza `/^[1-9]\d*$/` i zakresem `1..MAX_PAGE_NUMBER` → `invalid` (404 z `no-store`).
 */
export function parsePageParam(raw: string | null): ParsedPageParam {
  if (raw === null) return { kind: "ok", page: 1 };

  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return { kind: "invalid" };

  const page = Number(trimmed);
  if (!Number.isSafeInteger(page) || page < 1 || page > MAX_PAGE_NUMBER) return { kind: "invalid" };
  if (page === 1) return { kind: "redirect_first" };

  return { kind: "ok", page };
}

/** Strona 1 bez query stringa — czysty, kanoniczny adres listingu. */
export function buildPagePath(basePath: string, page: number): string {
  if (page <= 1) return basePath;
  return `${basePath}?page=${page}`;
}

export interface PaginationSeo {
  canonical: string;
  prev: string | null;
  next: string | null;
}

/** Canonical/prev/next jako absolutne URL-e (bez duplikatu `?page=1` dla poprzedniej strony). */
export function buildPaginationSeo(
  basePath: string,
  site: URL,
  page: number,
  totalPages: number
): PaginationSeo {
  return {
    canonical: new URL(buildPagePath(basePath, page), site).toString(),
    prev: page > 1 ? new URL(buildPagePath(basePath, page - 1), site).toString() : null,
    next: page < totalPages ? new URL(buildPagePath(basePath, page + 1), site).toString() : null,
  };
}

/**
 * Zakres numerów stron z elipsami: zawsze pierwsza i ostatnia strona plus okno
 * `currentPage ± 1`. Luka długości 1 jest dopełniana liczbą zamiast elipsy.
 */
export function buildPageRange(currentPage: number, totalPages: number): Array<number | "ellipsis"> {
  if (totalPages <= 1) return totalPages === 1 ? [1] : [];
  if (totalPages <= 7) return Array.from({ length: totalPages }, (_, index) => index + 1);

  const start = Math.max(2, currentPage - 1);
  const end = Math.min(totalPages - 1, currentPage + 1);
  const range: Array<number | "ellipsis"> = [1];

  if (start === 3) range.push(2);
  else if (start > 3) range.push("ellipsis");

  for (let page = start; page <= end; page += 1) range.push(page);

  if (end === totalPages - 2) range.push(totalPages - 1);
  else if (end < totalPages - 2) range.push("ellipsis");

  range.push(totalPages);
  return range;
}

/**
 * Strona poza zakresem = 404. Wyjątek: strona 1 przy pustym listingu (`totalPages === 0`)
 * jest legalnym 200 OK — pusta strona główna i pusta kategoria istnieją.
 */
export function isPageOutOfRange(page: number, totalPages: number): boolean {
  return page > 1 && page > totalPages;
}

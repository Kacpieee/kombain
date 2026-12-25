import * as cheerio from "cheerio";
import type { InlineMediaMetaEntry } from "@kombain/db";
import { planInlineImageSlots } from "./media.js";

const INLINE_BLOCK_SELECTOR = "p, h2, h3, ul, ol";
const INLINE_FIGURE_SELECTOR = "figure.article-inline-figure";
const MAX_ALT_LENGTH = 140;
const MAX_CAPTION_LENGTH = 240;
const MAX_SECTION_HEADING_LENGTH = 100;
const MAX_SECTION_EXCERPT_LENGTH = 160;

export type InlineFigureKind = "press" | "ai";

export interface InspectedInlineFigure {
  slot: number;
  src: string;
  alt: string;
  caption: string | null;
  kind: InlineFigureKind;
  width: number | null;
  height: number | null;
  nearestHeading: string;
}

export interface InspectedArticleSection {
  index: number;
  heading: string;
  blockIndex: number;
}

export interface InspectedArticleMediaHtml {
  figures: InspectedInlineFigure[];
  sections: InspectedArticleSection[];
}

export interface InlineFigureSpec {
  src: string;
  alt: string;
  width: number;
  height: number;
  kind: InlineFigureKind;
  caption?: string | null;
}

export type InlineInsertPlacement =
  | { mode: "after-section"; sectionIndex: number }
  | { mode: "auto" };

export type InlineRemoveSelector =
  | { mode: "slot"; slot: number }
  | { mode: "all" }
  | { mode: "ai-only" };

export interface RemoveInlineFiguresResult {
  html: string;
  removedCount: number;
  removed: InspectedInlineFigure[];
}

export interface InlineSlotContext {
  sectionHeading: string;
  sectionExcerpt: string;
}

type DomElement =
  ReturnType<ReturnType<cheerio.CheerioAPI["root"]>["children"]> extends cheerio.Cheerio<infer E>
    ? E
    : never;

function normalizeWhitespace(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

function cleanLimitedText(value: string | null | undefined, maxLength: number): string {
  if (typeof value !== "string") return "";
  return normalizeWhitespace(value).slice(0, maxLength).trim();
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isSafeHttpsUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  return true;
}

function parsePositiveInt(raw: string | undefined): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function getTagName(el: DomElement | undefined): string {
  if (!el || typeof el !== "object" || !("tagName" in el)) return "";
  const raw = (el as { tagName?: unknown }).tagName;
  return typeof raw === "string" ? raw.toLowerCase() : "";
}

function isInlineFigureElement($: cheerio.CheerioAPI, el: DomElement | undefined): boolean {
  if (!el) return false;
  return getTagName(el) === "figure" && $(el).hasClass("article-inline-figure");
}

function isContentBlockElement(el: DomElement | undefined): boolean {
  const tag = getTagName(el);
  return tag === "p" || tag === "h2" || tag === "h3" || tag === "ul" || tag === "ol";
}

function isSourceParagraph($: cheerio.CheerioAPI, el: DomElement | undefined): boolean {
  if (!el || getTagName(el) !== "p") return false;
  const text = normalizeWhitespace($(el).text());
  return /^źródło\s*:/i.test(text);
}

function resolveFigureKind($: cheerio.CheerioAPI, figureEl: DomElement): InlineFigureKind {
  const $fig = $(figureEl);
  const rawKind = ($fig.attr("data-media-kind") ?? "").trim().toLowerCase();
  if (rawKind === "press") return "press";
  if (rawKind === "ai") return "ai";
  // Dla starszych <figure> bez data-media-kind: obecność <figcaption> oznacza zdjęcie prasowe.
  return $fig.find("figcaption").length > 0 ? "press" : "ai";
}

function findNearestHeadingForFigure($: cheerio.CheerioAPI, figureEl: DomElement): string {
  // 1. Szukaj najbliższego poprzedzającego rodzeństwa <h2>.
  let cursor = $(figureEl).prev();
  while (cursor.length > 0) {
    const node = cursor.get(0);
    if (getTagName(node) === "h2") {
      const heading = cleanLimitedText(cursor.text(), MAX_SECTION_HEADING_LENGTH);
      if (heading) return heading;
    }
    cursor = cursor.prev();
  }

  // 2. Jeśli brak poprzedzającego <h2> (np. <figure> wstawione tuż przed pierwszym <h2>),
  // weź najbliższy następny <h2>.
  cursor = $(figureEl).next();
  while (cursor.length > 0) {
    const node = cursor.get(0);
    if (getTagName(node) === "h2") {
      const heading = cleanLimitedText(cursor.text(), MAX_SECTION_HEADING_LENGTH);
      if (heading) return heading;
    }
    cursor = cursor.next();
  }

  return "";
}

function inspectSingleFigure(
  $: cheerio.CheerioAPI,
  figureEl: DomElement,
  slot: number
): InspectedInlineFigure {
  const $fig = $(figureEl);
  const $img = $fig.find("img").first();
  const $caption = $fig.find("figcaption").first();
  const captionText = $caption.length > 0 ? normalizeWhitespace($caption.text()) : "";

  return {
    slot,
    src: ($img.attr("src") ?? "").trim(),
    alt: $img.attr("alt") ?? "",
    caption: captionText.length > 0 ? captionText : null,
    kind: resolveFigureKind($, figureEl),
    width: parsePositiveInt($img.attr("width")),
    height: parsePositiveInt($img.attr("height")),
    nearestHeading: findNearestHeadingForFigure($, figureEl),
  };
}

/**
 * Inspekcja HTML artykułu przez `cheerio` (bez regexów):
 * zwraca listę istniejących `<figure class="article-inline-figure">` (1-indexed) oraz sekcji `<h2>`.
 */
export function inspectArticleMediaHtml(html: string): InspectedArticleMediaHtml {
  const $ = cheerio.load(html || "", null, false);

  const figures: InspectedInlineFigure[] = $(INLINE_FIGURE_SELECTOR)
    .toArray()
    .map((el, idx) => inspectSingleFigure($, el, idx + 1));

  const sections: InspectedArticleSection[] = [];
  const blocks = $.root().children(INLINE_BLOCK_SELECTOR).toArray();
  blocks.forEach((block, blockIndex) => {
    if (getTagName(block) === "h2") {
      sections.push({
        index: sections.length + 1,
        heading: normalizeWhitespace($(block).text()),
        blockIndex,
      });
    }
  });

  return { figures, sections };
}

/**
 * Buduje bezpieczny znacznik `<figure class="article-inline-figure">`.
 * Waliduje `https:` bez credentials, escapuje atrybuty i `<figcaption>`,
 * NIGDY nie umieszcza `source_page_url` ani nieznanych pól w HTML.
 */
export function buildInlineFigureHtml(spec: InlineFigureSpec): string {
  if (!isSafeHttpsUrl(spec.src)) {
    throw new Error("Nieprawidłowy URL zdjęcia inline (wymagany https:// bez danych logowania)");
  }
  if (!Number.isInteger(spec.width) || spec.width <= 0) {
    throw new Error(`Nieprawidłowa szerokość zdjęcia inline: ${String(spec.width)}`);
  }
  if (!Number.isInteger(spec.height) || spec.height <= 0) {
    throw new Error(`Nieprawidłowa wysokość zdjęcia inline: ${String(spec.height)}`);
  }
  if (spec.kind !== "press" && spec.kind !== "ai") {
    throw new Error(`Nieprawidłowy rodzaj zdjęcia inline: ${String(spec.kind)}`);
  }

  const safeSrc = escapeHtml(spec.src.trim());
  const safeAlt = escapeHtml(cleanLimitedText(spec.alt, MAX_ALT_LENGTH));
  const cleanedCaption = cleanLimitedText(spec.caption, MAX_CAPTION_LENGTH);
  const captionHtml =
    cleanedCaption.length > 0 ? `<figcaption>${escapeHtml(cleanedCaption)}</figcaption>` : "";

  return (
    `<figure class="article-inline-figure" data-media-kind="${spec.kind}">` +
    `<img src="${safeSrc}" alt="${safeAlt}" width="${spec.width}" height="${spec.height}" loading="lazy" decoding="async" />` +
    `${captionHtml}</figure>`
  );
}

/**
 * Podmienia wyłącznie `slot`-te `<figure class="article-inline-figure">` (1-indexed),
 * nie naruszając żadnego tekstu artykułu poza podmienianym `<figure>`.
 */
export function replaceInlineFigure(
  html: string,
  slot: number,
  figure: InlineFigureSpec
): string {
  if (!Number.isInteger(slot) || slot < 1) {
    throw new Error(`Nieprawidłowy numer slotu inline: ${String(slot)}`);
  }
  const figureHtml = buildInlineFigureHtml(figure);
  const $ = cheerio.load(html || "", null, false);
  const figures = $(INLINE_FIGURE_SELECTOR).toArray();
  if (slot > figures.length) {
    throw new Error(
      `Slot inline #${slot} nie istnieje (artykuł zawiera ${figures.length} zdjęć inline)`
    );
  }
  $(figures[slot - 1]!).replaceWith(figureHtml);
  return $.html();
}

function getTrailingSourceElement($: cheerio.CheerioAPI): DomElement | null {
  const children = $.root().children().toArray();
  for (let i = children.length - 1; i >= 0; i--) {
    const el = children[i];
    if (!el || isInlineFigureElement($, el)) continue;
    return isSourceParagraph($, el) ? el : null;
  }
  return null;
}

/**
 * Wstawia nowe `<figure class="article-inline-figure">` bez modyfikowania istniejącego tekstu:
 * - `{ mode: "after-section", sectionIndex }` — po pierwszym `<p>` wskazanej sekcji `<h2>`
 *   (lub po pierwszym bloku tej sekcji / samym `<h2>`), nigdy przed blokiem 0 i nigdy po `Źródło:`;
 * - `{ mode: "auto" }` — wybiera najlepszy wolny punkt wg `planInlineImageSlots`, omijając bloki,
 *   po których już stoi `<figure>`, oraz końcowy akapit `Źródło:`.
 */
export function insertInlineFigure(
  html: string,
  placement: InlineInsertPlacement,
  figure: InlineFigureSpec
): string {
  const figureHtml = buildInlineFigureHtml(figure);
  const $ = cheerio.load(html || "", null, false);
  const children = $.root().children().toArray();
  const trailingSource = getTrailingSourceElement($);

  if (placement.mode === "after-section") {
    const { sectionIndex } = placement;
    if (!Number.isInteger(sectionIndex) || sectionIndex < 1) {
      throw new Error(`Nieprawidłowy indeks sekcji: ${String(sectionIndex)}`);
    }

    const h2Indices: number[] = [];
    children.forEach((child, idx) => {
      if (getTagName(child) === "h2") h2Indices.push(idx);
    });

    if (sectionIndex > h2Indices.length) {
      throw new Error(
        `Sekcja #${sectionIndex} nie istnieje (artykuł zawiera ${h2Indices.length} nagłówków h2)`
      );
    }

    const h2ChildIdx = h2Indices[sectionIndex - 1]!;
    const nextH2ChildIdx = h2Indices[sectionIndex] ?? children.length;

    let firstParagraph: DomElement | null = null;
    let firstOtherBlock: DomElement | null = null;

    for (let i = h2ChildIdx + 1; i < nextH2ChildIdx; i++) {
      const el = children[i]!;
      if (el === trailingSource) break;
      if (isInlineFigureElement($, el)) continue;
      const tag = getTagName(el);
      if (tag === "p") {
        firstParagraph = el;
        break;
      }
      if (!firstOtherBlock && isContentBlockElement(el)) {
        firstOtherBlock = el;
      }
    }

    const anchor = firstParagraph ?? firstOtherBlock ?? children[h2ChildIdx]!;
    $(anchor).after(figureHtml);
    return $.html();
  }

  // Tryb `auto`: korzysta z planInlineImageSlots, omija bloki z już stojącym <figure> oraz końcowe Źródło:.
  const contentBlocks = $.root().children(INLINE_BLOCK_SELECTOR).toArray();
  if (contentBlocks.length === 0) {
    throw new Error("Nie można wstawić zdjęcia inline: artykuł nie zawiera bloków treści");
  }

  const trailingSourceBlockIdx =
    trailingSource !== null ? contentBlocks.indexOf(trailingSource) : -1;
  const lastAllowedBlockIdx =
    trailingSourceBlockIdx !== -1 ? trailingSourceBlockIdx - 1 : contentBlocks.length - 1;

  if (lastAllowedBlockIdx < 0) {
    throw new Error("Nie można wstawić zdjęcia inline: brak dozwolonego bloku przed akapitem Źródło:");
  }

  const hasFollowingFigure = new Set<number>();
  contentBlocks.forEach((block, blockIdx) => {
    let next = $(block).next();
    while (next.length > 0) {
      const nextEl = next.get(0);
      if (isInlineFigureElement($, nextEl)) {
        hasFollowingFigure.add(blockIdx);
        break;
      }
      if (isContentBlockElement(nextEl)) break;
      next = next.next();
    }
  });

  const existingFiguresCount = $(INLINE_FIGURE_SELECTOR).length;
  const planned = planInlineImageSlots(html, {
    minImages: 2,
    maxImages: Math.max(3, existingFiguresCount + 2),
  });

  let chosenBlockIdx: number | undefined;
  for (const slot of planned) {
    const idx = slot.insertAfterBlockIndex;
    if (idx < 0 || idx > lastAllowedBlockIdx) continue;
    if (hasFollowingFigure.has(idx)) continue;
    chosenBlockIdx = idx;
    break;
  }

  if (chosenBlockIdx === undefined) {
    // Fallback deterministyczny: najbliższy środka wolny blok w [0..lastAllowedBlockIdx].
    const ideal = Math.floor(lastAllowedBlockIdx / 2);
    for (let delta = 0; delta <= lastAllowedBlockIdx; delta++) {
      const candidates =
        delta === 0 ? [ideal] : [ideal + delta, ideal - delta];
      for (const candidate of candidates) {
        if (candidate < 0 || candidate > lastAllowedBlockIdx) continue;
        if (hasFollowingFigure.has(candidate)) continue;
        chosenBlockIdx = candidate;
        break;
      }
      if (chosenBlockIdx !== undefined) break;
    }
  }

  if (chosenBlockIdx === undefined) {
    throw new Error("Brak wolnego punktu wstawienia zdjęcia inline (wszystkie bloki są już zajęte)");
  }

  $(contentBlocks[chosenBlockIdx]!).after(figureHtml);
  return $.html();
}

/**
 * Usuwa wybrane `<figure class="article-inline-figure">` bez naruszania tekstu artykułu:
 * - `{ mode: "slot", slot }` — wyłącznie wskazany slot (1-indexed; błąd gdy poza zakresem),
 * - `{ mode: "all" }` — wszystkie figury inline,
 * - `{ mode: "ai-only" }` — wyłącznie figury `kind === "ai"` (zostawia `"press"`).
 */
export function removeInlineFigures(
  html: string,
  selector: InlineRemoveSelector
): RemoveInlineFiguresResult {
  const $ = cheerio.load(html || "", null, false);
  const figures = $(INLINE_FIGURE_SELECTOR).toArray();

  const inspected = figures.map((el, idx) => ({
    el,
    info: inspectSingleFigure($, el, idx + 1),
  }));

  let toRemove: typeof inspected;
  if (selector.mode === "slot") {
    if (!Number.isInteger(selector.slot) || selector.slot < 1 || selector.slot > figures.length) {
      throw new Error(
        `Slot inline #${String(selector.slot)} nie istnieje (artykuł zawiera ${figures.length} zdjęć inline)`
      );
    }
    toRemove = [inspected[selector.slot - 1]!];
  } else if (selector.mode === "all") {
    toRemove = inspected;
  } else {
    toRemove = inspected.filter((item) => item.info.kind === "ai");
  }

  for (const item of toRemove) {
    $(item.el).remove();
  }

  return {
    html: $.html(),
    removedCount: toRemove.length,
    removed: toRemove.map((item) => item.info),
  };
}

/**
 * Wyznacza kontekst (`sectionHeading`, `sectionExcerpt`) dla wskazanego istniejącego
 * `<figure class="article-inline-figure">` (1-indexed) na potrzeby regeneracji pojedynczego obrazu AI.
 */
export function extractInlineSlotContext(html: string, slot: number): InlineSlotContext {
  if (!Number.isInteger(slot) || slot < 1) {
    throw new Error(`Nieprawidłowy numer slotu inline: ${String(slot)}`);
  }
  const $ = cheerio.load(html || "", null, false);
  const figures = $(INLINE_FIGURE_SELECTOR).toArray();
  if (slot > figures.length) {
    throw new Error(
      `Slot inline #${slot} nie istnieje (artykuł zawiera ${figures.length} zdjęć inline)`
    );
  }

  const figureEl = figures[slot - 1]!;
  const sectionHeading = findNearestHeadingForFigure($, figureEl);

  // Szukaj pierwszego akapitu <p> (niebędącego Źródło:) po <figure>, a jeśli brak — przed <figure>.
  let sectionExcerpt = "";
  let cursor = $(figureEl).next();
  while (cursor.length > 0) {
    const node = cursor.get(0);
    if (getTagName(node) === "p" && !isSourceParagraph($, node)) {
      const text = cleanLimitedText(cursor.text(), MAX_SECTION_EXCERPT_LENGTH);
      if (text) {
        sectionExcerpt = text;
        break;
      }
    }
    cursor = cursor.next();
  }

  if (!sectionExcerpt) {
    cursor = $(figureEl).prev();
    while (cursor.length > 0) {
      const node = cursor.get(0);
      if (getTagName(node) === "p" && !isSourceParagraph($, node)) {
        const text = cleanLimitedText(cursor.text(), MAX_SECTION_EXCERPT_LENGTH);
        if (text) {
          sectionExcerpt = text;
          break;
        }
      }
      cursor = cursor.prev();
    }
  }

  return { sectionHeading, sectionExcerpt };
}

/**
 * Utrzymuje spójność audit traila `inline_media_meta` z aktualnym HTML artykułu:
 * usuwa wpisy, których `url` nie występuje już w żadnym `<figure class="article-inline-figure">`.
 */
export function reconcileInlineMediaMeta(
  existingMeta: InlineMediaMetaEntry[],
  currentHtml: string
): InlineMediaMetaEntry[] {
  if (!Array.isArray(existingMeta) || existingMeta.length === 0) return [];
  const $ = cheerio.load(currentHtml || "", null, false);
  const presentUrls = new Set<string>();
  $(INLINE_FIGURE_SELECTOR).each((_idx, el) => {
    const src = ($(el).find("img").first().attr("src") ?? "").trim();
    if (src) presentUrls.add(src);
  });

  return existingMeta.filter((entry) => presentUrls.has(entry.url.trim()));
}

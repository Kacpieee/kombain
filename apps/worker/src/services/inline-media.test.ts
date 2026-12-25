import * as cheerio from "cheerio";
import { describe, expect, it } from "vitest";
import type { InlineMediaMetaEntry } from "@kombain/db";
import {
  buildInlineFigureHtml,
  extractInlineSlotContext,
  insertInlineFigure,
  inspectArticleMediaHtml,
  reconcileInlineMediaMeta,
  removeInlineFigures,
  replaceInlineFigure,
  type InlineFigureSpec,
} from "./inline-media.js";

const SAMPLE_HTML = [
  "<p>Wstępny akapit o nowoczesnym ciągniku elektrycznym na polu.</p>",
  "<h2>Napęd elektryczny i bateria</h2>",
  "<p>Ciągnik wykorzystuje modułowy akumulator o pojemności 100 kWh.</p>",
  "<p>Ładowanie prądem stałym pozwala wrócić do pracy w 40 minut.</p>",
  "<h2>Systemy autonomiczne</h2>",
  "<p>Czujniki LiDAR oraz odbiornik RTK zapewniają dokładność do 2 cm.</p>",
  "<ul><li>Tryb sadowniczy</li><li>Tryb szklarniowy</li></ul>",
  "<h2>Podsumowanie wdrożenia</h2>",
  "<p>Pierwsze egzemplarze trafią do gospodarstw w przyszłym sezonie.</p>",
  '<p><strong>Źródło:</strong> <a href="https://example.com/press" rel="nofollow noopener" target="_blank">https://example.com/press</a></p>',
].join("");

const PRESS_FIGURE: InlineFigureSpec = {
  src: "https://media.kombain.pl/articles/ciagnik-inline-1-abcd1234.webp",
  alt: "Ciągnik elektryczny w sadzie",
  width: 1200,
  height: 675,
  kind: "press",
  caption: "Fot. Producent / Biuro Prasowe",
};

const AI_FIGURE: InlineFigureSpec = {
  src: "https://media.kombain.pl/articles/ciagnik-inline-2-efgh5678.webp",
  alt: "Ilustracja AI systemu RTK",
  width: 1200,
  height: 675,
  kind: "ai",
};

/** Pomocnik: usuwa wyłącznie <figure class="article-inline-figure">, żeby zweryfikować nietkniętość reszty HTML. */
function stripInlineFigures(html: string): string {
  const $ = cheerio.load(html, null, false);
  $("figure.article-inline-figure").remove();
  return $.html();
}

describe("inline-media — buildInlineFigureHtml", () => {
  it("generuje poprawne <figure> dla press (z figcaption) oraz ai (bez figcaption)", () => {
    const pressHtml = buildInlineFigureHtml(PRESS_FIGURE);
    expect(pressHtml).toBe(
      '<figure class="article-inline-figure" data-media-kind="press">' +
        '<img src="https://media.kombain.pl/articles/ciagnik-inline-1-abcd1234.webp" ' +
        'alt="Ciągnik elektryczny w sadzie" width="1200" height="675" loading="lazy" decoding="async" />' +
        "<figcaption>Fot. Producent / Biuro Prasowe</figcaption></figure>"
    );

    const aiHtml = buildInlineFigureHtml(AI_FIGURE);
    expect(aiHtml).toContain('data-media-kind="ai"');
    expect(aiHtml).not.toContain("<figcaption>");
  });

  it("escapuje próby XSS w alt, caption i query src oraz NIGDY nie umieszcza source_page_url w HTML", () => {
    const specWithExtra = {
      src: 'https://media.kombain.pl/articles/x.webp?a=1&b=2',
      alt: 'Ciągnik "X" <script>alert(1)</script> & \'test\'',
      width: 1200,
      height: 675,
      kind: "press" as const,
      caption: 'Fot. <img src=x onerror=alert(1)> "Press" & Co',
      source_page_url: "https://secret-pressroom.example/private-kit",
    };

    const html = buildInlineFigureHtml(specWithExtra as InlineFigureSpec);
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("secret-pressroom.example");
    expect(html).not.toContain("source_page_url");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&quot;Press&quot; &amp; Co");
    expect(html).toContain("?a=1&amp;b=2");
  });

  it("odrzuca nie-https URL, URL z credentials oraz błędne wymiary/kind", () => {
    expect(() =>
      buildInlineFigureHtml({ ...PRESS_FIGURE, src: "http://media.kombain.pl/a.webp" })
    ).toThrow(/https/i);
    expect(() =>
      buildInlineFigureHtml({ ...PRESS_FIGURE, src: "https://user:pass@media.kombain.pl/a.webp" })
    ).toThrow(/https/i);
    expect(() =>
      buildInlineFigureHtml({ ...PRESS_FIGURE, src: "javascript:alert(1)" })
    ).toThrow(/https/i);
    expect(() => buildInlineFigureHtml({ ...PRESS_FIGURE, width: 0 })).toThrow(/szerokość/i);
    expect(() => buildInlineFigureHtml({ ...PRESS_FIGURE, height: -10 })).toThrow(/wysokość/i);
  });
});

describe("inline-media — inspectArticleMediaHtml", () => {
  it("raportuje sekcje <h2> oraz istniejące figury (w tym fallback kind dla legacy <figure>)", () => {
    const legacyAi =
      '<figure class="article-inline-figure"><img src="https://media.kombain.pl/a.webp" alt="Legacy AI" width="1200" height="675" /></figure>';
    const legacyPress =
      '<figure class="article-inline-figure"><img src="https://media.kombain.pl/b.webp" alt="Legacy Press" width="1000" height="600" /><figcaption>Fot. Agencja</figcaption></figure>';

    const html = [
      "<p>Wstęp</p>",
      legacyAi,
      "<h2>Sekcja pierwsza</h2>",
      "<p>Tekst pierwszy</p>",
      legacyPress,
      "<h2>Sekcja druga</h2>",
      "<p>Tekst drugi</p>",
      buildInlineFigureHtml(PRESS_FIGURE),
    ].join("");

    const inspected = inspectArticleMediaHtml(html);

    expect(inspected.sections).toEqual([
      { index: 1, heading: "Sekcja pierwsza", blockIndex: 1 },
      { index: 2, heading: "Sekcja druga", blockIndex: 3 },
    ]);

    expect(inspected.figures).toEqual([
      {
        slot: 1,
        src: "https://media.kombain.pl/a.webp",
        alt: "Legacy AI",
        caption: null,
        kind: "ai",
        width: 1200,
        height: 675,
        nearestHeading: "Sekcja pierwsza",
      },
      {
        slot: 2,
        src: "https://media.kombain.pl/b.webp",
        alt: "Legacy Press",
        caption: "Fot. Agencja",
        kind: "press",
        width: 1000,
        height: 600,
        nearestHeading: "Sekcja pierwsza",
      },
      {
        slot: 3,
        src: PRESS_FIGURE.src,
        alt: PRESS_FIGURE.alt,
        caption: PRESS_FIGURE.caption,
        kind: "press",
        width: 1200,
        height: 675,
        nearestHeading: "Sekcja druga",
      },
    ]);
  });
});

describe("inline-media — insertInlineFigure, replaceInlineFigure, removeInlineFigures", () => {
  it("after-section wstawia po pierwszym <p> danej sekcji i nigdy po końcowym Źródło:", () => {
    const afterSec1 = insertInlineFigure(SAMPLE_HTML, { mode: "after-section", sectionIndex: 1 }, PRESS_FIGURE);
    const $1 = cheerio.load(afterSec1, null, false);
    const children1 = $1.root().children().toArray();
    const figIdx1 = children1.findIndex((el) => el.tagName === "figure");
    expect(figIdx1).toBe(3); // p(0), h2(1), p1(2), figure(3), p2(4)...
    expect($1(children1[figIdx1 - 1]!).text()).toContain("100 kWh");

    // Sekcja 3 ma 1 <p> a potem Źródło: — wstawia między tym <p> a Źródło:, nigdy po Źródło:!
    const afterSec3 = insertInlineFigure(SAMPLE_HTML, { mode: "after-section", sectionIndex: 3 }, PRESS_FIGURE);
    const $3 = cheerio.load(afterSec3, null, false);
    const children3 = $3.root().children().toArray();
    const lastChildText = $3(children3[children3.length - 1]!).text();
    expect(lastChildText).toMatch(/^Źródło:/);
    expect(children3[children3.length - 2]!.tagName).toBe("figure");
  });

  it("after-section działa gdy sekcja ma tylko listę <ul> albo samo <h2> bez akapitu, i rzuca dla złego indeksu", () => {
    const noParaHtml = [
      "<p>Wstęp</p>",
      "<h2>Sekcja z listą</h2>",
      "<ul><li>Punkt 1</li></ul>",
      "<h2>Pusta sekcja</h2>",
      "<h2>Ostatnia</h2>",
      "<p>Koniec</p>",
      '<p><strong>Źródło:</strong> <a href="https://example.com">https://example.com</a></p>',
    ].join("");

    const afterList = insertInlineFigure(noParaHtml, { mode: "after-section", sectionIndex: 1 }, PRESS_FIGURE);
    const $list = cheerio.load(afterList, null, false);
    const listChildren = $list.root().children().toArray();
    expect(listChildren[3]!.tagName).toBe("figure");
    expect(listChildren[2]!.tagName).toBe("ul");

    const afterEmpty = insertInlineFigure(noParaHtml, { mode: "after-section", sectionIndex: 2 }, AI_FIGURE);
    const $empty = cheerio.load(afterEmpty, null, false);
    const emptyChildren = $empty.root().children().toArray();
    expect(emptyChildren[4]!.tagName).toBe("figure");
    expect(emptyChildren[3]!.tagName).toBe("h2");

    expect(() =>
      insertInlineFigure(noParaHtml, { mode: "after-section", sectionIndex: 0 }, PRESS_FIGURE)
    ).toThrow(/indeks sekcji/i);
    expect(() =>
      insertInlineFigure(noParaHtml, { mode: "after-section", sectionIndex: 9 }, PRESS_FIGURE)
    ).toThrow(/nie istnieje/i);
  });

  it("auto korzysta z planInlineImageSlots, omija bloki zajęte przez <figure> i nie wstawia po Źródło:", () => {
    const first = insertInlineFigure(SAMPLE_HTML, { mode: "auto" }, PRESS_FIGURE);
    const second = insertInlineFigure(first, { mode: "auto" }, AI_FIGURE);

    const inspected = inspectArticleMediaHtml(second);
    expect(inspected.figures).toHaveLength(2);
    expect(new Set(inspected.figures.map((f) => f.src)).size).toBe(2);

    const $ = cheerio.load(second, null, false);
    const children = $.root().children().toArray();
    // Nigdy przed blokiem 0
    expect(children[0]!.tagName).not.toBe("figure");
    // Nigdy po końcowym Źródło:
    expect($(children[children.length - 1]!).text()).toMatch(/^Źródło:/);
    // Żadne dwa <figure> nie stoją bezpośrednio obok siebie
    for (let i = 1; i < children.length; i++) {
      expect(children[i - 1]!.tagName === "figure" && children[i]!.tagName === "figure").toBe(false);
    }
  });

  it("replaceInlineFigure podmienia wyłącznie wskazany slot (1-indexed) i rzuca poza zakresem", () => {
    const withOne = insertInlineFigure(SAMPLE_HTML, { mode: "after-section", sectionIndex: 1 }, AI_FIGURE);
    const withTwo = insertInlineFigure(withOne, { mode: "after-section", sectionIndex: 2 }, AI_FIGURE);

    const replacement: InlineFigureSpec = {
      ...PRESS_FIGURE,
      src: "https://media.kombain.pl/articles/podmienione-99887766.webp",
    };
    const replaced = replaceInlineFigure(withTwo, 2, replacement);
    const inspected = inspectArticleMediaHtml(replaced);

    expect(inspected.figures).toHaveLength(2);
    expect(inspected.figures[0]!.src).toBe(AI_FIGURE.src);
    expect(inspected.figures[0]!.kind).toBe("ai");
    expect(inspected.figures[1]!.src).toBe(replacement.src);
    expect(inspected.figures[1]!.kind).toBe("press");
    expect(inspected.figures[1]!.caption).toBe(PRESS_FIGURE.caption);

    expect(() => replaceInlineFigure(withTwo, 0, replacement)).toThrow(/slot/i);
    expect(() => replaceInlineFigure(withTwo, 3, replacement)).toThrow(/nie istnieje/i);
  });

  it("removeInlineFigures obsługuje tryby slot, ai-only (zostawia press) oraz all", () => {
    const withPress = insertInlineFigure(SAMPLE_HTML, { mode: "after-section", sectionIndex: 1 }, PRESS_FIGURE);
    const withBoth = insertInlineFigure(withPress, { mode: "after-section", sectionIndex: 2 }, AI_FIGURE);

    // 1. ai-only usuwa wyłącznie AI, zostawia press
    const afterAiOnly = removeInlineFigures(withBoth, { mode: "ai-only" });
    expect(afterAiOnly.removedCount).toBe(1);
    expect(afterAiOnly.removed[0]?.kind).toBe("ai");
    const remainingAfterAi = inspectArticleMediaHtml(afterAiOnly.html).figures;
    expect(remainingAfterAi).toHaveLength(1);
    expect(remainingAfterAi[0]?.kind).toBe("press");
    expect(remainingAfterAi[0]?.src).toBe(PRESS_FIGURE.src);

    // 2. slot usuwa wyłącznie wskazany slot
    const afterSlot1 = removeInlineFigures(withBoth, { mode: "slot", slot: 1 });
    expect(afterSlot1.removedCount).toBe(1);
    expect(afterSlot1.removed[0]?.src).toBe(PRESS_FIGURE.src);
    expect(inspectArticleMediaHtml(afterSlot1.html).figures).toHaveLength(1);
    expect(inspectArticleMediaHtml(afterSlot1.html).figures[0]?.src).toBe(AI_FIGURE.src);

    // 3. all usuwa wszystko
    const afterAll = removeInlineFigures(withBoth, { mode: "all" });
    expect(afterAll.removedCount).toBe(2);
    expect(inspectArticleMediaHtml(afterAll.html).figures).toHaveLength(0);

    // 4. Błędny slot rzuca
    expect(() => removeInlineFigures(withBoth, { mode: "slot", slot: 5 })).toThrow(/nie istnieje/i);
  });

  it("TWARDY INWARIANT: tekst artykułu poza <figure> (w tym link Źródło:) pozostaje w 100% nietknięty po insert/replace/remove", () => {
    const baseline = stripInlineFigures(SAMPLE_HTML);

    const s1 = insertInlineFigure(SAMPLE_HTML, { mode: "after-section", sectionIndex: 1 }, PRESS_FIGURE);
    expect(stripInlineFigures(s1)).toBe(baseline);

    const s2 = insertInlineFigure(s1, { mode: "auto" }, AI_FIGURE);
    expect(stripInlineFigures(s2)).toBe(baseline);

    const s3 = replaceInlineFigure(s2, 1, { ...AI_FIGURE, src: "https://media.kombain.pl/articles/v3.webp" });
    expect(stripInlineFigures(s3)).toBe(baseline);

    const s4 = removeInlineFigures(s3, { mode: "ai-only" }).html;
    expect(stripInlineFigures(s4)).toBe(baseline);
    expect(s4).toContain('<p><strong>Źródło:</strong> <a href="https://example.com/press" rel="nofollow noopener" target="_blank">https://example.com/press</a></p>');
  });
});

describe("inline-media — extractInlineSlotContext i reconcileInlineMediaMeta", () => {
  it("extractInlineSlotContext zwraca nagłówek i akapit kontekstowy z pominięciem Źródło:", () => {
    const withFig = insertInlineFigure(SAMPLE_HTML, { mode: "after-section", sectionIndex: 3 }, AI_FIGURE);
    const ctx = extractInlineSlotContext(withFig, 1);

    expect(ctx.sectionHeading).toBe("Podsumowanie wdrożenia");
    expect(ctx.sectionExcerpt).toContain("Pierwsze egzemplarze trafią do gospodarstw");
    expect(ctx.sectionExcerpt).not.toContain("Źródło:");

    expect(() => extractInlineSlotContext(withFig, 2)).toThrow(/nie istnieje/i);
  });

  it("reconcileInlineMediaMeta usuwa nieobecne URL-e i nie mutuje tablicy wejściowej", () => {
    const meta: InlineMediaMetaEntry[] = [
      {
        r2_key: "articles/ciagnik-inline-1-abcd1234.webp",
        url: PRESS_FIGURE.src,
        attribution: "Fot. Producent",
        source_page_url: "https://press.example/p1",
        attached_at: "2026-12-25T10:00:00.000Z",
      },
      {
        r2_key: "articles/ciagnik-inline-2-old99999.webp",
        url: "https://media.kombain.pl/articles/ciagnik-inline-2-old99999.webp",
        attribution: "Fot. Usunięte",
        source_page_url: "https://press.example/p2",
        attached_at: "2026-12-25T10:05:00.000Z",
      },
    ];

    const htmlWithOnlyFirst = insertInlineFigure(
      SAMPLE_HTML,
      { mode: "after-section", sectionIndex: 1 },
      PRESS_FIGURE
    );
    const reconciled = reconcileInlineMediaMeta(meta, htmlWithOnlyFirst);

    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]?.url).toBe(PRESS_FIGURE.src);
    expect(meta).toHaveLength(2); // wejściowa tablica nietknięta

    const afterRemoveAll = removeInlineFigures(htmlWithOnlyFirst, { mode: "all" }).html;
    expect(reconcileInlineMediaMeta(meta, afterRemoveAll)).toEqual([]);
  });
});

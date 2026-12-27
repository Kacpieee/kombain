import { describe, expect, it } from "vitest";
import {
  MAX_PRESS_MEDIA_EXTERNAL_REFS,
  PRESS_MEDIA_REF_KIND,
  countPressMediaExternalRefs,
  formatPressMediaRefTitle,
  reconcilePressMediaExternalRefs,
} from "./press-media-refs.js";

describe("formatPressMediaRefTitle", () => {
  it("zdejmuje oczywiste prefiksy i sufiksy prasowe i zwraca 'Materiały prasowe: <label>'", () => {
    expect(formatPressMediaRefTitle("Fot. John Deere (materiały prasowe)", "press.deere.com")).toBe(
      "Materiały prasowe: John Deere"
    );
    expect(formatPressMediaRefTitle("Zdjęcie: Claas / Pressroom", "www.claas.com")).toBe(
      "Materiały prasowe: Claas"
    );
    expect(formatPressMediaRefTitle("Materiały prasowe: Fendt / Newsroom", "press.fendt.com")).toBe(
      "Materiały prasowe: Fendt"
    );
    expect(formatPressMediaRefTitle("Mat. prasowe - Case IH - materiały prasowe", "media.cnh.com")).toBe(
      "Materiały prasowe: Case IH"
    );
    expect(formatPressMediaRefTitle("  Fot.   Kubota   /  Newsroom  (materiały prasowe) ", "news.kubota.eu")).toBe(
      "Materiały prasowe: Kubota"
    );
    expect(formatPressMediaRefTitle("New Holland (mat. prasowe)", "media.newholland.com")).toBe(
      "Materiały prasowe: New Holland"
    );
  });

  it("nie ucina zwykłych słów zaczynających się od Fot/Foto", () => {
    expect(formatPressMediaRefTitle("Fotowoltaika Agro", "example.com")).toBe(
      "Materiały prasowe: Fotowoltaika Agro"
    );
  });

  it("robi fallback na host bez www. dla pustego podpisu lub generycznego 'producent'/'producenta'", () => {
    expect(formatPressMediaRefTitle(null, "www.press.deere.com")).toBe("Materiały prasowe: press.deere.com");
    expect(formatPressMediaRefTitle("", "WWW.CLAAS.COM")).toBe("Materiały prasowe: claas.com");
    expect(formatPressMediaRefTitle("   ", "press.fendt.com")).toBe("Materiały prasowe: press.fendt.com");
    expect(formatPressMediaRefTitle("Materiały prasowe", "www.media.agco.com")).toBe(
      "Materiały prasowe: media.agco.com"
    );
    expect(formatPressMediaRefTitle("Fot. Producent / Pressroom", "www.press.deere.com")).toBe(
      "Materiały prasowe: press.deere.com"
    );
    expect(formatPressMediaRefTitle("Materiały prasowe: Producenta", "press.kubota.com")).toBe(
      "Materiały prasowe: press.kubota.com"
    );
  });

  it("przycina wynik bezpiecznie do 160 znaków i usuwa tagi HTML", () => {
    const longName = "Fot. " + "BardzoDlugaNazwaProducentaMaszyn ".repeat(10);
    const title = formatPressMediaRefTitle(longName, "press.example.com");
    expect(title.length).toBeLessThanOrEqual(160);
    expect(title.startsWith("Materiały prasowe: BardzoDlugaNazwa")).toBe(true);

    expect(formatPressMediaRefTitle("<b>John Deere</b>", "press.deere.com")).toBe(
      "Materiały prasowe: John Deere"
    );
  });
});

describe("reconcilePressMediaExternalRefs", () => {
  it("dodaje źródło z okładki i inline w kolejności okładka → inline i zlicza added/count", () => {
    const result = reconcilePressMediaExternalRefs({
      existingExternalRefs: null,
      primarySourceUrl: "https://news.example.com/artykul-1",
      cover: {
        sourcePageUrl: "https://www.press.deere.com/newsroom/9rx/?utm_source=rss#gallery",
        attribution: "Fot. John Deere (materiały prasowe)",
      },
      inlineMediaMeta: [
        {
          source_page_url: "https://media.claas.com/pl/press/xerion?fbclid=abc123",
          attribution: "Zdjęcie: Claas / Pressroom",
        },
      ],
    });

    expect(result.count).toBe(2);
    expect(result.added).toBe(2);
    expect(result.removed).toBe(0);
    expect(result.externalRefs).toEqual([
      {
        title: "Materiały prasowe: John Deere",
        url: "https://www.press.deere.com/newsroom/9rx/",
        source: "press.deere.com",
        kind: PRESS_MEDIA_REF_KIND,
      },
      {
        title: "Materiały prasowe: Claas",
        url: "https://media.claas.com/pl/press/xerion",
        source: "media.claas.com",
        kind: PRESS_MEDIA_REF_KIND,
      },
    ]);
  });

  it("deduplikuje współdzielony URL między okładką a inline: usunięcie inline zostawia link, usunięcie obu czyści link", () => {
    const sharedUrl = "https://press.deere.com/newsroom/9rx";

    // Krok 1: okładka + 2 inline ze wspólnym URL (różne parametry trackingowe / www / trailing slash)
    const step1 = reconcilePressMediaExternalRefs({
      existingExternalRefs: [],
      primarySourceUrl: "https://portal.example/news/9rx",
      cover: {
        sourcePageUrl: sharedUrl,
        attribution: "Fot. John Deere (materiały prasowe)",
      },
      inlineMediaMeta: [
        { source_page_url: "https://www.press.deere.com/newsroom/9rx/?utm_medium=press", attribution: "Fot. John Deere" },
        { source_page_url: "http://press.deere.com/newsroom/9rx#photo-2", attribution: "Fot. John Deere" },
      ],
    });
    expect(step1.count).toBe(1);
    expect(step1.added).toBe(1);
    expect(step1.removed).toBe(0);
    expect(step1.externalRefs).toHaveLength(1);

    // Krok 2: usunięto oba inline, okładka nadal ma sharedUrl → link zostaje!
    const step2 = reconcilePressMediaExternalRefs({
      existingExternalRefs: step1.externalRefs,
      primarySourceUrl: "https://portal.example/news/9rx",
      cover: {
        sourcePageUrl: sharedUrl,
        attribution: "Fot. John Deere (materiały prasowe)",
      },
      inlineMediaMeta: [],
    });
    expect(step2.count).toBe(1);
    expect(step2.added).toBe(0);
    expect(step2.removed).toBe(0);
    expect(step2.externalRefs).toEqual(step1.externalRefs);

    // Krok 3: usunięto także okładkę (np. generate-ai-media) → link znika do pustej tablicy []
    const step3 = reconcilePressMediaExternalRefs({
      existingExternalRefs: step2.externalRefs,
      primarySourceUrl: "https://portal.example/news/9rx",
      cover: { sourcePageUrl: null, attribution: null },
      inlineMediaMeta: [],
    });
    expect(step3.count).toBe(0);
    expect(step3.added).toBe(0);
    expect(step3.removed).toBe(1);
    expect(step3.externalRefs).toEqual([]);
  });

  it("wyklucza kolizję z primarySourceUrl (z UTM, trailing slash, www., http/https, #hash i prefiksem językowym)", () => {
    const result = reconcilePressMediaExternalRefs({
      existingExternalRefs: [],
      primarySourceUrl: "https://www.deere.com/en/news/9rx-launch/",
      cover: {
        sourcePageUrl: "http://deere.com/pl/news/9rx-launch?utm_source=x&gclid=99#top",
        attribution: "Fot. John Deere",
      },
      inlineMediaMeta: [
        {
          source_page_url: "https://deere.com/news/9rx-launch/?lang=en&fbclid=1",
          attribution: "Fot. John Deere",
        },
        {
          source_page_url: "https://press.deere.com/other-page",
          attribution: "Fot. John Deere",
        },
      ],
    });

    expect(result.count).toBe(1);
    expect(result.added).toBe(1);
    expect(result.externalRefs).toEqual([
      {
        title: "Materiały prasowe: John Deere",
        url: "https://press.deere.com/other-page",
        source: "press.deere.com",
        kind: "media",
      },
    ]);
  });

  it("chroni wpisy redakcyjne (cluster/verified/research) i ręczne (kind: null / brak kind) oraz nie nadpisuje przy kolizji URL", () => {
    const editorialCluster = {
      title: "Relacja z targów",
      url: "https://agtech.example/targi",
      source: "agtech.example",
      kind: "cluster",
    };
    const editorialVerified = {
      title: "Oficjalny komunikat Deere",
      url: "https://press.deere.com/newsroom/9rx",
      source: "press.deere.com",
      kind: "verified",
    };
    const editorialResearch = {
      title: "Analiza rynku",
      url: "https://www.fao.org/en/reports/tractors/",
      source: "fao.org",
      kind: "research",
    };
    const manualNullKind = {
      title: "Ręczny link z kind=null",
      url: "https://manual.example/doc-1",
      source: "manual.example",
      kind: null,
    };
    const manualNoKind = {
      title: "Ręczny link bez kind",
      url: "https://manual.example/doc-2",
    };
    const staleMedia = {
      title: "Materiały prasowe: Stary",
      url: "https://old.press.example/stale",
      source: "old.press.example",
      kind: "media",
    };

    const result = reconcilePressMediaExternalRefs({
      existingExternalRefs: [
        editorialCluster,
        staleMedia,
        editorialVerified,
        editorialResearch,
        manualNullKind,
        manualNoKind,
      ],
      primarySourceUrl: "https://source.example/article",
      cover: {
        // Kolizja z editorialVerified (inny wariant z www + utm)
        sourcePageUrl: "https://www.press.deere.com/newsroom/9rx/?utm_source=press",
        attribution: "Fot. John Deere",
      },
      inlineMediaMeta: [
        // Kolizja z editorialResearch (bez /en/ i trailing slash)
        { source_page_url: "https://fao.org/reports/tractors", attribution: "Fot. FAO" },
        // Kolizja z manualNullKind
        { source_page_url: "https://manual.example/doc-1#sec", attribution: "Fot. Manual" },
        // Nowy unikalny link prasowy
        { source_page_url: "https://press.claas.com/kabina", attribution: "Fot. Claas" },
      ],
    });

    expect(result.count).toBe(1);
    expect(result.added).toBe(1);
    expect(result.removed).toBe(1);
    expect(result.externalRefs).toEqual([
      editorialCluster,
      editorialVerified,
      editorialResearch,
      manualNullKind,
      manualNoKind,
      {
        title: "Materiały prasowe: Claas",
        url: "https://press.claas.com/kabina",
        source: "press.claas.com",
        kind: "media",
      },
    ]);
  });

  it("egzekwuje limit MAX_PRESS_MEDIA_EXTERNAL_REFS = 6 (nie przycinając wpisów nie-mediowych)", () => {
    expect(MAX_PRESS_MEDIA_EXTERNAL_REFS).toBe(6);
    const existingEditorial = [
      { title: "R1", url: "https://r.example/1", source: "r.example", kind: "research" },
      { title: "R2", url: "https://r.example/2", source: "r.example", kind: "verified" },
    ];

    const result = reconcilePressMediaExternalRefs({
      existingExternalRefs: existingEditorial,
      primarySourceUrl: "https://source.example/main",
      cover: { sourcePageUrl: "https://press.example/item-0", attribution: "Fot. Firma 0" },
      inlineMediaMeta: Array.from({ length: 8 }, (_, i) => ({
        source_page_url: `https://press.example/item-${i + 1}`,
        attribution: `Fot. Firma ${i + 1}`,
      })),
    });

    expect(result.count).toBe(6);
    expect(result.added).toBe(6);
    expect(result.removed).toBe(0);
    expect(result.externalRefs).toHaveLength(8);
    expect(result.externalRefs.slice(0, 2)).toEqual(existingEditorial);
    const mediaUrls = (result.externalRefs.slice(2) as Array<{ url: string }>).map((r) => r.url);
    expect(mediaUrls).toEqual([
      "https://press.example/item-0",
      "https://press.example/item-1",
      "https://press.example/item-2",
      "https://press.example/item-3",
      "https://press.example/item-4",
      "https://press.example/item-5",
    ]);
  });

  it("odrzuca nieprawidłowe URL-e, protokoły spoza http/https i credentials", () => {
    const result = reconcilePressMediaExternalRefs({
      existingExternalRefs: [],
      primarySourceUrl: "https://source.example/main",
      cover: { sourcePageUrl: "javascript:alert(1)", attribution: "Fot. X" },
      inlineMediaMeta: [
        { source_page_url: "ftp://press.example/file", attribution: "Fot. Y" },
        { source_page_url: "https://user:pass@press.example/secret", attribution: "Fot. Z" },
        { source_page_url: "not-a-url", attribution: "Fot. Bad" },
        { source_page_url: "https://press.example/valid", attribution: "Fot. OK" },
      ],
    });

    expect(result.count).toBe(1);
    expect(result.externalRefs).toEqual([
      {
        title: "Materiały prasowe: OK",
        url: "https://press.example/valid",
        source: "press.example",
        kind: "media",
      },
    ]);
  });

  it("countPressMediaExternalRefs zlicza wyłącznie wpisy z kind === 'media'", () => {
    expect(countPressMediaExternalRefs(null)).toBe(0);
    expect(countPressMediaExternalRefs([])).toBe(0);
    expect(
      countPressMediaExternalRefs([
        { title: "A", url: "https://a.example", kind: "research" },
        { title: "B", url: "https://b.example", kind: "media" },
        { title: "C", url: "https://c.example", kind: null },
        { title: "D", url: "https://d.example", kind: "media" },
      ])
    ).toBe(2);
  });
});

import { describe, expect, it, vi } from "vitest";
import { CATEGORIES, buildEditorPrompt, buildR1Prompt, buildR2Prompt, type EditorFeedback, type EditorOut, type R2Atom } from "../prompts.js";
import { synthesizeArticle, type GenerateFn } from "./llm.js";
import {
  buildSourceLink,
  coveredByResearch,
  findHtmlCompletenessIssues,
  pruneStripArtifacts,
  reviewArticle,
  sanitizeEditorHtml,
  stripInferences,
  stripInferencesWithReport,
  validateTechnical,
} from "./review.js";

const ARTICLE: EditorOut = {
  title: "Drony RTK w sadownictwie",
  content_html:
    "<h2>Wstęp</h2><p>Akapit pierwszy o dronach.</p><p>Akapit drugi o RTK.</p><h2>Wdrożenie</h2><p>Wnioski dla sadowników.</p>",
  tldr: ["Drony skracają czas oprysku", "RTK daje centymetrową dokładność", "Mniej środków na hektar"],
  tags: ["drony", "rtk"],
  tech_summary: { podmiot: "Firma X", technologia: "drony RTK", cel_wdrozenia: "mniej oprysków" },
  slug: "drony-rtk-w-sadownictwie",
  external_refs: [],
  needs_real_photo: false,
};

const editorJson = (overrides: Partial<Record<string, unknown>> = {}): string =>
  JSON.stringify({
    title: "Drony RTK w sadownictwie",
    content_html: "<h2>Wstęp</h2><p>Treść.</p><h2>Wdrożenie</h2><p>Wnioski.</p>",
    tldr: ["a", "b", "c"],
    tags: ["Drony", "DRONY", "rtk"],
    tech_summary: { podmiot: "Firma X", technologia: "drony", cel_wdrozenia: "mniej oprysków" },
    slug: "Drony RTK",
    external_refs: [],
    ...overrides,
  });

function generator(raw: string): { fn: GenerateFn; calls: Array<{ prompt: string; search?: boolean }> } {
  const calls: Array<{ prompt: string; search?: boolean }> = [];
  const fn: GenerateFn = async ({ prompt, search }) => {
    calls.push({ prompt, search });
    return raw;
  };
  return { fn, calls };
}

describe("buildR2Prompt", () => {
  it("wymaga dosłownego cytatu z artykułu (bez parafrazy)", () => {
    const article: EditorOut = {
      title: "T",
      content_html: "<p>Fakt.</p>",
      tldr: ["a", "b", "c"],
      tags: ["t"],
      tech_summary: { podmiot: "p", technologia: "t", cel_wdrozenia: "c" },
      slug: "t",
      external_refs: [],
      needs_real_photo: false,
    };
    const prompt = buildR2Prompt(article, "źródło");
    expect(prompt).toContain("DOSŁOWNY fragment artykułu");
    expect(prompt).toMatch(/znak w znak/);
    expect(prompt).toContain("Bez tagów HTML");
    expect(prompt).toContain("maks. 20");
    expect(prompt).toContain("Atomy typu inference zgłaszaj");
    expect(prompt).toContain("NIE oznaczaj jako external ogólnych twierdzeń przyczynowych");
  });
});

describe("buildEditorPrompt", () => {
  it("wstrzykuje personę wybranego działu i tylko jego technologię", () => {
    const prompt = buildEditorPrompt({ category: "Agroenergetyka", originalTitle: "T", articleText: "Treść" });

    expect(prompt).toContain("Agroenergetyka");
    expect(prompt).toContain("Agri-PV");
    expect(prompt).not.toMatch(/pocketbase/i);
    expect(prompt).not.toContain("[WPISZ");
    expect(prompt).toContain('Nie dodawaj linku "Źródło:"');
    expect(prompt).toContain("tylko fakty z sekcji USTALONE FAKTY");
  });

  it("wstawia research brief z URL i zakazuje nowych faktów", () => {
    const prompt = buildEditorPrompt({
      category: "Agroenergetyka",
      originalTitle: "T",
      articleText: "Treść",
      researchBrief: [
        { claim: "Rynek Agri-PV wzrósł o 30% w 2025.", url: "https://example.com/raport", source_type: "research" },
      ],
    });

    expect(prompt).toContain("USTALONE FAKTY");
    expect(prompt).toContain("Rynek Agri-PV wzrósł o 30% w 2025.");
    expect(prompt).toContain("https://example.com/raport");
    expect(prompt).toContain("nie wolno wprowadzać żadnych faktów");
  });

  it("bez briefu jawnie zakazuje faktów spoza źródła", () => {
    const prompt = buildEditorPrompt({ category: "Agroenergetyka", originalTitle: "T", articleText: "Treść" });
    expect(prompt).toContain("(brak — nie dodawaj faktów spoza tekstu źródłowego)");
  });

  it("każdy z 6 działów dostaje własną personę", () => {
    for (const category of CATEGORIES) {
      const prompt = buildEditorPrompt({ category, originalTitle: "T", articleText: "Treść" });
      expect(prompt).toContain(`Redaktor Działu "${category}"`);
      expect(prompt).not.toContain("[WPISZ");
    }
  });

  it("tryb poprawy wstrzykuje poprzedni artykuł, issue i tylko bezpieczny URL dowodu", () => {
    const prompt = buildEditorPrompt({
      category: "Agroenergetyka",
      originalTitle: "T",
      articleText: "Treść",
      feedback: {
        previousArticle: ARTICLE,
        issues: [
          {
            stage: "R3",
            claim: "Rynek importuje 70–80%.",
            verdict: "refuted",
            evidence_url: "https://example.com/dowod",
            reason: "refuted",
          },
          {
            stage: "R3",
            claim: "Nowa nazwa.",
            verdict: "uncertain",
            evidence_url: "javascript:alert(1)",
          },
        ],
      },
    });

    expect(prompt).toContain("TRYB POPRAWY");
    expect(prompt).toContain("Poprzednia wersja artykułu");
    expect(prompt).toContain("Rynek importuje 70–80%.");
    expect(prompt).toContain("https://example.com/dowod");
    expect(prompt).not.toContain("javascript:");
    expect(prompt).toContain("Nie dodawaj żadnych nowych faktów");
  });

  it("tryb poprawy tnie długi HTML do ~8000 znaków, nie do 4", () => {
    const longHtml = `<p>${"a".repeat(9000)}</p>`;
    const prompt = buildEditorPrompt({
      category: "Agroenergetyka",
      originalTitle: "T",
      articleText: "Treść",
      feedback: { previousArticle: { ...ARTICLE, content_html: longHtml }, issues: [] },
    });

    expect(prompt).toContain("a".repeat(100));
    expect(prompt).not.toContain("a".repeat(9000));

    const json = prompt.split("Poprzednia wersja artykułu (JSON):\n")[1]?.split("\n\nZakwestionowane")[0] ?? "";
    const parsed = JSON.parse(json) as { content_html: string };
    expect(parsed.content_html.length).toBeLessThanOrEqual(8000);
  });

  it("tryb poprawy tnie po domknięciu bloku, gdy closer jest w oknie", () => {
    const longHtml = `<p>${"a".repeat(7000)}</p><p>${"b".repeat(1000)}</p>`;
    const prompt = buildEditorPrompt({
      category: "Agroenergetyka",
      originalTitle: "T",
      articleText: "Treść",
      feedback: { previousArticle: { ...ARTICLE, content_html: longHtml }, issues: [] },
    });

    const json = prompt.split("Poprzednia wersja artykułu (JSON):\n")[1]?.split("\n\nZakwestionowane")[0] ?? "";
    const parsed = JSON.parse(json) as { content_html: string };
    expect(parsed.content_html.length).toBeLessThanOrEqual(8000);
    expect(parsed.content_html.endsWith("</p>")).toBe(true);
  });
});

describe("synthesizeArticle", () => {
  it("normalizuje tagi (lowercase, dedupe) i slug do ASCII", async () => {
    const { fn } = generator(editorJson());
    const result = await synthesizeArticle(
      { category: "Inteligentne Maszyny i Drony", originalTitle: "Oryginał", articleText: "Źródło" },
      { generate: fn }
    );

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.article.tags).toEqual(["drony", "rtk"]);
    expect(result.article.slug).toBe("drony-rtk-w-sadownictwie");
  });

  it("brak external_refs nie wywala walidacji (domyślna pusta tablica)", async () => {
    const payload = JSON.parse(editorJson()) as Record<string, unknown>;
    delete payload.external_refs;
    const { fn } = generator(JSON.stringify(payload));
    const result = await synthesizeArticle(
      { category: "Agroenergetyka", originalTitle: "T", articleText: "S" },
      { generate: fn }
    );

    expect(result.status).toBe("ok");
    if (result.status === "ok") expect(result.article.external_refs).toEqual([]);
  });

  it("tytuł > 60 znaków → error (nie publikacja)", async () => {
    const { fn } = generator(editorJson({ title: "X".repeat(61) }));
    const result = await synthesizeArticle(
      { category: "Agroenergetyka", originalTitle: "T", articleText: "S" },
      { generate: fn }
    );

    expect(result.status).toBe("error");
    if (result.status === "error") expect(result.error).toMatch(/title|walidac/i);
  });

  it("tldr krótszy niż 3 → error", async () => {
    const { fn } = generator(editorJson({ tldr: ["a", "b"] }));
    const result = await synthesizeArticle(
      { category: "Agroenergetyka", originalTitle: "T", articleText: "S" },
      { generate: fn }
    );

    expect(result.status).toBe("error");
  });
});

describe("sanitizeEditorHtml / validateTechnical", () => {
  it("usuwa script, img, linki i atrybuty, zostawia allowlistę", () => {
    const html = '<p onclick="x()">A<script>alert(1)</script><img src="x"><a href="/y">link</a></p><h2>H</h2>';
    expect(sanitizeEditorHtml(html)).toBe("<p>A link</p><h2>H</h2>");
  });

  it("wykrywa niedozwolony tag i URL w treści", () => {
    const result = validateTechnical({
      ...ARTICLE,
      content_html: '<p>Treść <a href="https://example.com">link</a></p><div>blok</div>',
    });

    expect(result.pass).toBe(false);
    expect(result.issues.join(" ")).toMatch(/Niedozwolone tagi/);
    expect(result.issues.join(" ")).toMatch(/URL/);
  });

  it("poprawny artykuł przechodzi R1 lokalny", () => {
    expect(validateTechnical(ARTICLE)).toEqual({ pass: true, issues: [] });
  });

  it("wykrywa link źródła wygenerowany przez model", () => {
    const result = validateTechnical({ ...ARTICLE, content_html: "<p>Źródło: https://x</p>" });
    expect(result.pass).toBe(false);
  });
});

describe("stripInferences", () => {
  it("wycina zdanie-wniosek z akapitu", () => {
    const html = "<p>Fakt ze źródła. Rynek wzrośnie o 40% w 2027.</p>";
    const atoms: R2Atom[] = [{ text: "Rynek wzrośnie o 40% w 2027.", type: "inference", evidence: "" }];

    const result = stripInferences(html, atoms);
    expect(result.removed).toEqual(["Rynek wzrośnie o 40% w 2027."]);
    expect(result.html).toBe("<p>Fakt ze źródła.</p>");
    expect(result.missed).toEqual([]);
  });

  it("zdanie przecięte tagiem inline jest wycinane po widocznym tekście", () => {
    const html = "<p>Rolnicy <strong>nie ufają</strong> dronom bez dowodów.</p>";
    const atoms: R2Atom[] = [
      { text: "Rolnicy nie ufają dronom bez dowodów.", type: "inference", evidence: "" },
    ];

    const result = stripInferences(html, atoms);
    expect(result.removed).toHaveLength(1);
    expect(result.html).not.toContain("dronom");
  });

  it("elastyczne białe znaki i wielkość liter nie blokują wycięcia", () => {
    const html = "<p>Fakt ze źródła. Rynek   WZROŚNIE o 40%.</p>";
    const atoms: R2Atom[] = [{ text: "Rynek wzrośnie o 40%.", type: "inference", evidence: "" }];

    const result = stripInferences(html, atoms);
    expect(result.removed).toHaveLength(1);
    expect(result.html).toBe("<p>Fakt ze źródła.</p>");
  });

  it("usuwa wszystkie wystąpienia wniosku (lead i konkluzja)", () => {
    const html = "<p>Rynek wzrośnie o 40%.</p><p>Fakt.</p><p>Rynek wzrośnie o 40%.</p>";
    const atoms: R2Atom[] = [{ text: "Rynek wzrośnie o 40%.", type: "inference", evidence: "" }];

    const result = stripInferences(html, atoms);
    expect(result.removed).toHaveLength(1);
    expect(result.html).not.toContain("40%");
    expect(result.html).toContain("Fakt.");
  });

  it("exact + wariant case w tym samym akapicie: usuwa oba", () => {
    const html = "<p>Rynek wzrośnie o 40%. RYNEK WZROŚNIE O 40%.</p>";
    const atoms: R2Atom[] = [{ text: "Rynek wzrośnie o 40%.", type: "inference", evidence: "" }];

    const result = stripInferences(html, atoms);
    expect(result.removed).toHaveLength(1);
    expect(result.missed).toEqual([]);
    expect(result.html).not.toContain("40%");
  });

  it("wycina parafrazę o wysokim podobieństwie słów (Jaccard)", () => {
    const html =
      "<p>Bez reformy prawa i cierpliwego kapitału rewolucja białkowa w akwakulturze pozostanie tylko obietnicą marketingową.</p>";
    const atoms: R2Atom[] = [
      {
        text: "Bez reformy prawa i kapitału cierpliwego rewolucja białkowa pozostanie obietnicą marketingową.",
        type: "inference",
        evidence: "",
      },
    ];

    const result = stripInferences(html, atoms);
    expect(result.removed).toHaveLength(1);
    expect(result.missed).toEqual([]);
    expect(result.html).not.toContain("obietnicą marketingową");
  });

  it("parafraza występująca dwa razy: usuwa oba wystąpienia", () => {
    const sentence =
      "Bez reformy prawa i cierpliwego kapitału rewolucja białkowa w akwakulturze pozostanie tylko obietnicą marketingową.";
    const html = `<p>${sentence}</p><p>Fakt.</p><p>${sentence}</p>`;
    const atoms: R2Atom[] = [
      { text: "Bez reformy prawa i kapitału cierpliwego rewolucja białkowa pozostanie obietnicą marketingową.", type: "inference", evidence: "" },
    ];

    const result = stripInferences(html, atoms);
    expect(result.removed).toHaveLength(1);
    expect(result.html).not.toContain("obietnicą marketingową");
  });

  it("nie usuwa zdania popartego źródłem, nawet jeśli jest podobne do wniosku", () => {
    const supported =
      "Reforma prawa i cierpliwy kapitał ratują rewolucję białkową przed porażką marketingową, wynika z raportu FAO.";
    const inferenceAtom =
      "Cierpliwy kapitał i reforma prawa ratują rewolucję białkową przed porażką marketingową w akwakulturze.";
    const inferenceSentence =
      "Cierpliwy kapitał i reforma prawa ratują rewolucję białkową przed porażką marketingową bez wsparcia inwestorów.";
    const html = `<p>${supported}</p><p>${inferenceSentence}</p>`;
    const atoms: R2Atom[] = [
      { text: supported, type: "supported", evidence: "raport FAO" },
      { text: inferenceAtom, type: "inference", evidence: "" },
    ];

    const result = stripInferences(html, atoms.filter((atom) => atom.type === "inference"), atoms);
    expect(result.removed).toHaveLength(1);
    expect(result.html).toContain("wynika z raportu FAO");
    expect(result.html).not.toContain("bez wsparcia inwestorów");
  });

  it("trafienie poniżej progu 0.75 nie usuwa zdania (missed → draft)", () => {
    const supported =
      "Reforma prawa i cierpliwy kapitał ratują rewolucję białkową porażką marketingową w akwakulturze, wynika z raportu FAO.";
    const atom: R2Atom = {
      text: "Cierpliwy kapitał i reforma prawa ratują rewolucję białkową przed porażką marketingową bez wsparcia inwestorów.",
      type: "inference",
      evidence: "",
    };

    expect(stripInferences(`<p>${supported}</p>`, [atom]).missed).toHaveLength(1);
  });

  it("czyści puste nagłówki po wycięciu wniosku", () => {
    const html = "<h2>Rynek wzrośnie o 40%.</h2><p>Fakt.</p>";
    const atoms: R2Atom[] = [{ text: "Rynek wzrośnie o 40%.", type: "inference", evidence: "" }];

    expect(stripInferences(html, atoms).html).toBe("<p>Fakt.</p>");
  });

  it("nie wycina zdania o niskim podobieństwie (nadal missed)", () => {
    const html = "<p>Zupełnie inna treść o pogodzie i cenach paliwa.</p>";
    const atoms: R2Atom[] = [
      { text: "Bez reformy prawa rewolucja białkowa pozostanie obietnicą marketingową.", type: "inference", evidence: "" },
    ];

    expect(stripInferences(html, atoms).missed).toHaveLength(1);
  });
});

describe("buildSourceLink", () => {
  it("dokleja link w kodzie i escapuje cudzysłowy", () => {
    const html = buildSourceLink('https://example.com/a?x="1"&y=2');
    expect(html).toContain("Źródło:");
    expect(html).toContain("&quot;");
    expect(html).not.toContain('x="1"');
  });
});

describe("coveredByResearch", () => {
  const facts = [
    {
      claim: "US aquaculture imports 70–80% of seafood",
      url: "https://example.com/raport",
      source_type: "search",
    },
  ];

  it("exact claim w fakcie jest pokryty", () => {
    expect(coveredByResearch("US aquaculture imports 70–80% of seafood", facts, "")).toBe(true);
  });

  it("nowa nazwa własna (Canada) blokuje pokrycie", () => {
    expect(
      coveredByResearch("US aquaculture imports 70–80% of seafood, mainly from Canada", facts, "")
    ).toBe(false);
  });

  it("nazwa własna na początku zdania (Kanada) blokuje pokrycie", () => {
    expect(
      coveredByResearch("Kanada US aquaculture imports 70–80% of seafood", facts, "")
    ).toBe(false);
  });

  it("nowa liczba blokuje pokrycie", () => {
    expect(coveredByResearch("US aquaculture imports 70–85% of seafood", facts, "")).toBe(false);
  });

  it("75% rdzeni wystarcza, 50% nie", () => {
    const fact = [
      {
        claim: "Rynek dronow rolniczych wzrosl",
        url: "https://example.com/drony",
        source_type: "search",
      },
    ];

    expect(coveredByResearch("dronow rolniczych rynek", fact, "")).toBe(true);
    expect(coveredByResearch("rolniczych dronow", fact, "")).toBe(false);
  });
});

describe("reviewArticle — bounded repair", () => {
  const EXTERNAL: R2Atom = { text: "Firma X ma 40% rynku.", type: "external", evidence: "" };
  const SUPPORTED: R2Atom = { text: "Akapit pierwszy o dronach.", type: "supported", evidence: "cytat" };

  function refuted() {
    return {
      status: "ok" as const,
      result: {
        results: [{ claim: EXTERNAL.text, verdict: "refuted" as const, evidence_url: "https://e.com/refute", reason: "refuted" as const }],
      },
      stats: { searches: 1, serp: 0, fetches: 0, confirmed: 0, refuted: 1, uncertain: 0 },
    };
  }

  it("refuted → repair → published, repairAttempts=1", async () => {
    let r2Calls = 0;
    const repair = vi.fn(async (_feedback: EditorFeedback) => ({ ...ARTICLE, title: "Poprawiony tytuł" }));

    const result = await reviewArticle(ARTICLE, "źródło", {
      maxRepairAttempts: 1,
      minRepairedChars: 10,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => (++r2Calls === 1 ? [EXTERNAL] : [SUPPORTED]),
      verifyExternal: async () => refuted(),
      repair,
    });

    expect(result.status).toBe("published");
    expect(result.repairAttempts).toBe(1);
    expect(result.repaired).toBe(true);
    expect(result.repairedClaims).toContain(EXTERNAL.text);
    expect(result.article.title).toBe("Poprawiony tytuł");
    expect(result.verify?.refuted).toBe(1);
    expect(repair).toHaveBeenCalledTimes(1);
    expect(repair.mock.calls[0]?.[0]).toMatchObject({ issues: [{ stage: "R3", verdict: "refuted" }] });
  });

  it("uncertain → repair → published", async () => {
    let r2Calls = 0;
    const result = await reviewArticle(ARTICLE, "źródło", {
      maxRepairAttempts: 1,
      minRepairedChars: 10,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => (++r2Calls === 1 ? [EXTERNAL] : [SUPPORTED]),
      verifyExternal: async () => ({
        status: "ok",
        result: {
          results: [{ claim: EXTERNAL.text, verdict: "uncertain", evidence_url: "", reason: "no_evidence" }],
        },
        stats: { searches: 1, serp: 0, fetches: 0, confirmed: 0, refuted: 0, uncertain: 1 },
      }),
      repair: async () => ({ ...ARTICLE, title: "Poprawiony tytuł" }),
    });

    expect(result.status).toBe("published");
    expect(result.repaired).toBe(true);
    expect(result.needsHumanCheck).toBe(false);
  });

  it("search_error i max_atoms_cap nie uruchamiają repair", async () => {
    for (const reason of ["search_error", "max_atoms_cap"] as const) {
      const repair = vi.fn(async () => ARTICLE);
      const result = await reviewArticle(ARTICLE, "źródło", {
        maxRepairAttempts: 1,
        runR1: async () => ({ pass: true, issues: [] }),
        runR2: async () => [EXTERNAL],
        verifyExternal: async () => ({
          status: "ok",
          result: {
            results: [{ claim: EXTERNAL.text, verdict: "uncertain", evidence_url: "", reason }],
          },
          stats: { searches: 1, serp: 0, fetches: 0, confirmed: 0, refuted: 0, uncertain: 1 },
        }),
        repair,
      });

      expect(result.status).toBe("draft");
      expect(repair).not.toHaveBeenCalled();
    }
  });

  it("guard nowych encji blokuje publikację przed drugim review", async () => {
    let r2Calls = 0;
    const result = await reviewArticle(ARTICLE, "źródło", {
      maxRepairAttempts: 1,
      minRepairedChars: 10,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => (++r2Calls === 1 ? [EXTERNAL] : [SUPPORTED]),
      verifyExternal: async () => refuted(),
      repair: async () => ({ ...ARTICLE, content_html: "<p>Kanada importuje 90% rynku.</p>" }),
    });

    expect(result.status).toBe("draft");
    expect(result.repairAttempts).toBe(1);
    expect(result.repaired).toBe(false);
    expect(result.issues.join(" ")).toContain("nowe fakty");
    expect(r2Calls).toBe(1);
  });

  it("legalna zmiana pierwszego słowa po h2 nie jest nową encją", async () => {
    const previous = {
      ...ARTICLE,
      content_html: "<h2>Wstęp</h2><p>Stary akapit o dronach.</p><h2>Wdrożenie</h2><p>Wnioski.</p>",
    };
    let r2Calls = 0;

    const result = await reviewArticle(previous, "źródło", {
      maxRepairAttempts: 1,
      minRepairedChars: 10,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => (++r2Calls === 1 ? [EXTERNAL] : [SUPPORTED]),
      verifyExternal: async () => refuted(),
      repair: async () => ({
        ...previous,
        content_html: "<h2>Wstęp</h2><p>Nowy akapit o dronach.</p><h2>Wdrożenie</h2><p>Wnioski.</p>",
      }),
    });

    expect(result.status).toBe("published");
    expect(result.repaired).toBe(true);
  });

  it("pojedyncza nazwa własna w środku zdania nie blokuje legalnej poprawki", async () => {
    let r2Calls = 0;
    const result = await reviewArticle(ARTICLE, "źródło", {
      maxRepairAttempts: 1,
      minRepairedChars: 10,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => (++r2Calls === 1 ? [EXTERNAL] : [SUPPORTED]),
      verifyExternal: async () => refuted(),
      repair: async () => ({
        ...ARTICLE,
        content_html: "<p>W sektorze Agtech rośnie sprzedaż dronów.</p>",
      }),
    });

    expect(result.status).toBe("published");
    expect(result.repaired).toBe(true);
  });

  it("nazwa wielowyrazowa (Nowa Zelandia) nadal blokuje repair", async () => {
    for (const content of [
      "<p>Nowa Zelandia importuje drony.</p>",
      "<p>Drony trafiają do Nowej Zelandii.</p>",
    ]) {
      const result = await reviewArticle(ARTICLE, "źródło", {
        maxRepairAttempts: 1,
        minRepairedChars: 10,
        runR1: async () => ({ pass: true, issues: [] }),
        runR2: async () => [EXTERNAL],
        verifyExternal: async () => refuted(),
        repair: async () => ({ ...ARTICLE, content_html: content }),
      });

      expect(result.status, content).toBe("draft");
      expect(result.issues.join(" "), content).toContain("nowe fakty");
    }
  });

  it("liczba w cytacie bez akronimu nie przemyka przez guard", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      maxRepairAttempts: 1,
      minRepairedChars: 10,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [EXTERNAL],
      verifyExternal: async () => refuted(),
      repair: async () => ({
        ...ARTICLE,
        content_html: "<p>Raport „70–80%” opisuje drony w sadach.</p>",
      }),
    });

    expect(result.status).toBe("draft");
    expect(result.issues.join(" ")).toContain("nowe fakty");
  });

  it("nazwa wielowyrazowa z pierwszym wyrazem ze stoplisty (Nowy Jork) blokuje", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      maxRepairAttempts: 1,
      minRepairedChars: 10,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [EXTERNAL],
      verifyExternal: async () => refuted(),
      repair: async () => ({
        ...ARTICLE,
        content_html: "<p>Nowy Jork importuje drony.</p>",
      }),
    });

    expect(result.status).toBe("draft");
    expect(result.issues.join(" ")).toContain("nowe fakty");
  });

  it("zachowany cytat z akronimem/nazwą nie blokuje repair", async () => {
    const previous = {
      ...ARTICLE,
      content_html: "<p>Raport „NOAA 2025” i „AgFunder News” opisuje drony w sadach.</p>",
    };
    let r2Calls = 0;

    const result = await reviewArticle(previous, "źródło", {
      maxRepairAttempts: 1,
      minRepairedChars: 10,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => (++r2Calls === 1 ? [EXTERNAL] : [SUPPORTED]),
      verifyExternal: async () => refuted(),
      repair: async () => ({
        ...previous,
        content_html: "<p>Raport „NOAA 2025” i „AgFunder News” opisuje drony w sadach i w winnicach.</p>",
      }),
    });

    expect(result.status).toBe("published");
    expect(result.repaired).toBe(true);
  });

  it("nowy cytat z nową nazwą nadal blokuje repair", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      maxRepairAttempts: 1,
      minRepairedChars: 10,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [EXTERNAL],
      verifyExternal: async () => refuted(),
      repair: async () => ({
        ...ARTICLE,
        content_html: "<p>Raport „Acme Corp” opisuje drony w sadach.</p>",
      }),
    });

    expect(result.status).toBe("draft");
    expect(result.issues.join(" ")).toContain("nowe fakty");
  });

  it("rok w cytacie obok akronimu → draft", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      maxRepairAttempts: 1,
      minRepairedChars: 10,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [EXTERNAL],
      verifyExternal: async () => refuted(),
      repair: async () => ({
        ...ARTICLE,
        content_html: "<p>Raport „NOAA 2025” opisuje drony w sadach.</p>",
      }),
    });

    expect(result.status).toBe("draft");
    expect(result.issues.join(" ")).toContain("nowe fakty");
  });

  it("nowy akronim na początku akapitu po h2 → draft", async () => {
    const previous = {
      ...ARTICLE,
      content_html: "<h2>Wstęp</h2><p>Stary akapit o dronach.</p><h2>Wdrożenie</h2><p>Wnioski.</p>",
    };
    let r2Calls = 0;

    const result = await reviewArticle(previous, "źródło", {
      maxRepairAttempts: 1,
      minRepairedChars: 10,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => (++r2Calls === 1 ? [EXTERNAL] : [SUPPORTED]),
      verifyExternal: async () => refuted(),
      repair: async () => ({
        ...previous,
        content_html:
          "<h2>Wstęp</h2><p>NOAA prowadzi program dla sadowników.</p><h2>Wdrożenie</h2><p>Wnioski.</p>",
      }),
    });

    expect(result.status).toBe("draft");
    expect(result.issues.join(" ")).toContain("nowe fakty");
    expect(result.repaired).toBe(false);
    expect(r2Calls).toBe(1);
  });

  it("typowo openery zdań nie są nowymi encjami", async () => {
    for (const opener of ["Kolejny", "Dzięki", "Nowe", "Podsumowanie", "Eksperci", "Dodatkowe", "Jednocześnie", "Również"]) {
      let r2Calls = 0;
      const previous = {
        ...ARTICLE,
        content_html: "<h2>Wstęp</h2><p>Stary akapit o dronach.</p><h2>Wdrożenie</h2><p>Wnioski.</p>",
      };

      const result = await reviewArticle(previous, "źródło", {
        maxRepairAttempts: 1,
        minRepairedChars: 10,
        runR1: async () => ({ pass: true, issues: [] }),
        runR2: async () => (++r2Calls === 1 ? [EXTERNAL] : [SUPPORTED]),
        verifyExternal: async () => refuted(),
        repair: async () => ({
          ...previous,
          content_html: `<h2>Wstęp</h2><p>${opener} akapit o dronach.</p><h2>Wdrożenie</h2><p>Wnioski.</p>`,
        }),
      });

      expect(result.status, `opener: ${opener}`).toBe("published");
    }
  });

  it("produkcyjny próg długości: pre>=600 wymaga 600, nie 60%", async () => {
    const longArticle = {
      ...ARTICLE,
      content_html: `<h2>Wstęp</h2><p>${"a ".repeat(400)}</p>`,
    };
    let r2Calls = 0;

    const result = await reviewArticle(longArticle, "źródło", {
      maxRepairAttempts: 1,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => (++r2Calls === 1 ? [EXTERNAL] : [SUPPORTED]),
      verifyExternal: async () => refuted(),
      repair: async () => ({ ...longArticle, content_html: `<p>${"b ".repeat(299)}</p>` }),
    });

    expect(result.status).toBe("draft");
    expect(result.issues.join(" ")).toContain("zbyt krótki");
  });

  it("krótki fixture używa progu 60%", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      maxRepairAttempts: 1,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [EXTERNAL],
      verifyExternal: async () => refuted(),
      repair: async () => ({ ...ARTICLE, content_html: "<p>Za krótko.</p>" }),
    });

    expect(result.status).toBe("draft");
    expect(result.issues.join(" ")).toContain("zbyt krótki");
  });

  it("R3 error nie kwalifikuje do repair", async () => {
    const repair = vi.fn(async () => ARTICLE);
    const result = await reviewArticle(ARTICLE, "źródło", {
      maxRepairAttempts: 1,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [EXTERNAL],
      verifyExternal: async () => ({
        status: "error",
        code: "llm_error",
        error: "429",
        stats: { searches: 1, serp: 0, fetches: 0, confirmed: 0, refuted: 0, uncertain: 0 },
      }),
      repair,
    });

    expect(result.status).toBe("draft");
    expect(result.repairAttempts).toBe(0);
    expect(repair).not.toHaveBeenCalled();
  });

  it("guard długości blokuje zbyt krótki artykuł po repair", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      maxRepairAttempts: 1,
      minRepairedChars: 600,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [EXTERNAL],
      verifyExternal: async () => refuted(),
      repair: async () => ({ ...ARTICLE, content_html: "<p>Za krótko.</p>" }),
    });

    expect(result.status).toBe("draft");
    expect(result.issues.join(" ")).toContain("zbyt krótki");
  });

  it("R2 inference_missed → repair → published", async () => {
    let r2Calls = 0;
    const repair = vi.fn(async (_feedback: EditorFeedback) => ARTICLE);

    const result = await reviewArticle(ARTICLE, "źródło", {
      maxRepairAttempts: 1,
      minRepairedChars: 10,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () =>
        ++r2Calls === 1
          ? [{ text: "Zupełnie inna treść o pogodzie i cenach paliwa.", type: "inference", evidence: "" }]
          : [SUPPORTED],
      repair,
    });

    expect(result.status).toBe("published");
    expect(result.repairAttempts).toBe(1);
    expect(repair.mock.calls[0]?.[0]).toMatchObject({
      issues: [{ stage: "R2", verdict: "inference_missed" }],
    });
  });

  it("repair rzuca błąd → draft, repairAttempts=1", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      maxRepairAttempts: 1,
      minRepairedChars: 10,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [EXTERNAL],
      verifyExternal: async () => refuted(),
      repair: async () => {
        throw new Error("model down");
      },
    });

    expect(result.status).toBe("draft");
    expect(result.repairAttempts).toBe(1);
    expect(result.repaired).toBe(false);
  });

  it("REPAIR_MAX_ATTEMPTS=0 nie woła repair", async () => {
    const repair = vi.fn(async () => ARTICLE);
    const result = await reviewArticle(ARTICLE, "źródło", {
      maxRepairAttempts: 0,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [EXTERNAL],
      verifyExternal: async () => refuted(),
      repair,
    });

    expect(result.status).toBe("draft");
    expect(result.repairAttempts).toBe(0);
    expect(repair).not.toHaveBeenCalled();
  });

  it("po repair R1 nie ma drugiego retry (allowR1Retry=false)", async () => {
    const regenerate = vi.fn(async () => ARTICLE);
    const result = await reviewArticle(ARTICLE, "źródło", {
      maxRepairAttempts: 1,
      minRepairedChars: 10,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [EXTERNAL],
      verifyExternal: async () => refuted(),
      repair: async () => ({ ...ARTICLE, title: "X".repeat(61) }),
      regenerate,
    });

    expect(result.status).toBe("draft");
    expect(result.stage).toBe("R1");
    expect(result.repairAttempts).toBe(1);
    expect(regenerate).not.toHaveBeenCalled();
  });
});

describe("reviewArticle — R1/R2/R3", () => {
  const supported: R2Atom[] = [{ text: "Akapit pierwszy o dronach.", type: "supported", evidence: "cytat" }];

  it("lokalny fail R1 kończy się draftem bez wołania modelu", async () => {
    let called = false;
    const result = await reviewArticle(
      { ...ARTICLE, title: "X".repeat(61) },
      "źródło",
      { runR1: async () => ((called = true), { pass: true, issues: [] }) }
    );

    expect(result.status).toBe("draft");
    expect(result.stage).toBe("R1");
    expect(called).toBe(false);
  });

  it("fail R1 → draft z issues", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: false, issues: ["Zbyt sprzedażowy ton"] }),
      runR2: async () => supported,
    });

    expect(result.status).toBe("draft");
    expect(result.stage).toBe("R1");
    expect(result.issues).toContain("Zbyt sprzedażowy ton");
  });

  it("fail R1 + udany retry Redaktora → przechodzi dalej", async () => {
    let attempt = 0;
    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => (++attempt === 1 ? { pass: false, issues: ["popraw"] } : { pass: true, issues: [] }),
      regenerate: async () => ({ ...ARTICLE, title: "Poprawiony tytuł" }),
      runR2: async () => supported,
    });

    expect(attempt).toBe(2);
    expect(result.status).toBe("published");
    expect(result.article.title).toBe("Poprawiony tytuł");
  });

  it("R2: niewycięty inference → draft z repairIssues inference_missed", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [
        {
          text: "Zupełnie inna treść o pogodzie i cenach paliwa.",
          type: "inference",
          evidence: "",
        },
      ],
    });

    expect(result.status).toBe("draft");
    expect(result.stage).toBe("R2");
    expect(result.repairIssues?.[0]).toMatchObject({ stage: "R2", verdict: "inference_missed" });
  });

  it("R2: inference bez dowodu jest wycinany, artykuł publikowany", async () => {    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [
        ...supported,
        { text: "Akapit drugi o RTK.", type: "inference", evidence: "" },
      ],
      verifyExternal: async () => ({ status: "ok", result: { results: [] } }),
    });

    expect(result.status).toBe("published");
    expect(result.removedInferences).toHaveLength(1);
    expect(result.cleanedHtml).not.toContain("Akapit drugi");
    expect(result.article.content_html).toBe(result.cleanedHtml);
  });

  it("sanityzacja synchronizuje article.content_html (usuwa niedozwolone tagi)", async () => {
    const result = await reviewArticle(
      { ...ARTICLE, content_html: "<div><p>Akapit pierwszy o dronach.</p></div>" },
      "źródło",
      {
        runR1: async () => ({ pass: true, issues: [] }),
        runR2: async () => supported,
      }
    );

    expect(result.status).toBe("published");
    expect(result.article.content_html).toBe(result.cleanedHtml);
    expect(result.article.content_html).not.toContain("<div>");
  });

  it("R3: refuted → draft (bez needs_human_check)", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [{ text: "Firma X ma 40% rynku.", type: "external", evidence: "" }],
      verifyExternal: async () => ({
        status: "ok",
        result: { results: [{ claim: "Firma X ma 40% rynku.", verdict: "refuted", evidence_url: "https://e.com" }] },
      }),
    });

    expect(result.status).toBe("draft");
    expect(result.stage).toBe("R3");
    expect(result.needsHumanCheck).toBe(false);
  });

  it("R3: uncertain → draft + needs_human_check", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [{ text: "Firma X ma 40% rynku.", type: "external", evidence: "" }],
      verifyExternal: async () => ({
        status: "ok",
        result: { results: [{ claim: "Firma X ma 40% rynku.", verdict: "uncertain", evidence_url: "" }] },
      }),
    });

    expect(result.status).toBe("draft");
    expect(result.needsHumanCheck).toBe(true);
  });

  it("R3: refuted + uncertain → issues zawiera oba, refuted ma URL, needs_human_check", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [
        { text: "Firma X ma 40% rynku.", type: "external", evidence: "" },
        { text: "Firma X działa w Kanadzie.", type: "external", evidence: "" },
      ],
      verifyExternal: async () => ({
        status: "ok",
        result: {
          results: [
            { claim: "Firma X ma 40% rynku.", verdict: "refuted", evidence_url: "https://e.com/refute", reason: "refuted" },
            { claim: "Firma X działa w Kanadzie.", verdict: "uncertain", evidence_url: "", reason: "no_evidence" },
          ],
        },
        stats: { searches: 2, serp: 0, fetches: 0, confirmed: 0, refuted: 1, uncertain: 1 },
      }),
    });

    expect(result.status).toBe("draft");
    expect(result.stage).toBe("R3");
    expect(result.needsHumanCheck).toBe(true);
    expect(result.issues.some((issue) => issue.includes("refuted") && issue.includes("https://e.com/refute"))).toBe(true);
    expect(result.issues.some((issue) => issue.includes("uncertain"))).toBe(true);
    expect(result.repairIssues).toHaveLength(2);
    expect(result.repairIssues?.[0]?.evidence_url).toBe("https://e.com/refute");
    expect(result.verify).toMatchObject({ refuted: 1, uncertain: 1 });
  });

  it("R1 regenerate dostaje issues i poprzednią wersję artykułu", async () => {
    let seenIssues: string[] = [];
    let seenPrevious: EditorOut | null = null;
    let attempt = 0;

    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => (++attempt === 1 ? { pass: false, issues: ["popraw strukturę"] } : { pass: true, issues: [] }),
      regenerate: async (issues, previousArticle) => {
        seenIssues = issues;
        seenPrevious = previousArticle;
        return { ...ARTICLE, title: "Poprawiony tytuł" };
      },
      runR2: async () => supported,
    });

    expect(result.status).toBe("published");
    expect(seenIssues).toEqual(["popraw strukturę"]);
    expect(seenPrevious).toEqual(ARTICLE);
  });

  it("R3: confirmed → published z dowodem", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [{ text: "Firma X ma 40% rynku.", type: "external", evidence: "" }],
      verifyExternal: async () => ({
        status: "ok",
        result: { results: [{ claim: "Firma X ma 40% rynku.", verdict: "confirmed", evidence_url: "https://e.com" }] },
        stats: { searches: 1, serp: 0, fetches: 0, confirmed: 1, refuted: 0, uncertain: 0 },
      }),
    });

    expect(result.status).toBe("published");
    expect(result.external[0]?.verdict).toBe("confirmed");
    expect(result.external[0]?.reason).toBe("confirmed");
    expect(result.verify).toEqual({ searches: 1, serp: 0, fetches: 0, confirmed: 1, refuted: 0, uncertain: 0 });
  });

  it("brak atomów external → R3 nie jest wołane", async () => {
    let called = false;
    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => supported,
      verifyExternal: async () => {
        called = true;
        return { status: "ok", result: { results: [] } };
      },
    });

    expect(called).toBe(false);
    expect(result.status).toBe("published");
  });

  it("błąd R2 → draft R2, nie rejected", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => {
        throw new Error("timeout");
      },
    });

    expect(result.status).toBe("draft");
    expect(result.stage).toBe("R2");
  });

  it("błąd R3 → draft R3", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [{ text: "Fakt zewnętrzny.", type: "external", evidence: "" }],
      verifyExternal: async () => ({
        status: "error",
        code: "llm_error",
        error: "429 quota",
        stats: { searches: 1, serp: 0, fetches: 0, confirmed: 0, refuted: 0, uncertain: 0 },
      }),
    });

    expect(result.status).toBe("draft");
    expect(result.stage).toBe("R3");
    expect(result.verify?.searches).toBe(1);
  });

  it("lokalny fail R1 + regenerate naprawia → published (retry obowiązuje też dla meta)", async () => {
    let regenerated = 0;
    const result = await reviewArticle(
      { ...ARTICLE, title: "X".repeat(61) },
      "źródło",
      {
        runR1: async () => ({ pass: true, issues: [] }),
        regenerate: async () => {
          regenerated += 1;
          return ARTICLE;
        },
        runR2: async () => supported,
      }
    );

    expect(result.status).toBe("published");
    expect(regenerated).toBe(1);
    expect(result.article.title).toBe(ARTICLE.title);
  });

  it("retry nieudany → draft R1, R2/R3 niewołane, regenerate dokładnie raz", async () => {
    let regenerated = 0;
    let r2Called = false;
    const result = await reviewArticle(
      ARTICLE,
      "źródło",
      {
        runR1: async () => ({ pass: false, issues: ["nadal źle"] }),
        regenerate: async () => {
          regenerated += 1;
          return ARTICLE;
        },
        runR2: async () => {
          r2Called = true;
          return supported;
        },
      }
    );

    expect(result.status).toBe("draft");
    expect(result.stage).toBe("R1");
    expect(regenerated).toBe(1);
    expect(r2Called).toBe(false);
  });

  it("R2 bez atomów → draft (model failure, nie publish)", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [],
    });

    expect(result.status).toBe("draft");
    expect(result.stage).toBe("R2");
    expect(result.issues.join(" ")).toMatch(/atom/i);
  });

  it("R3 niekompletny (brak werdyktu dla atomu) → draft + needs_human_check", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [{ text: "Fakt bez werdyktu.", type: "external", evidence: "" }],
      verifyExternal: async () => ({ status: "ok", result: { results: [] } }),
    });

    expect(result.status).toBe("draft");
    expect(result.stage).toBe("R3");
    expect(result.needsHumanCheck).toBe(true);
  });

  it("R3: confirmed bez URL dowodu nie publikuje", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [{ text: "Fakt z URL.", type: "external", evidence: "" }],
      verifyExternal: async () => ({
        status: "ok",
        result: { results: [{ claim: "Fakt z URL.", verdict: "confirmed", evidence_url: "" }] },
      }),
    });

    expect(result.status).toBe("draft");
    expect(result.needsHumanCheck).toBe(true);
  });

  it("atom pokryty researchem nie idzie do R3", async () => {
    let verifyCalled = false;
    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [{ text: "Rynek dronów wzrósł o 20% w 2025.", type: "external", evidence: "" }],
      researchBrief: [{ claim: "Rynek dronów wzrósł o 20% w 2025.", url: "https://example.com/raport", source_type: "research" }],
      verifyExternal: async () => {
        verifyCalled = true;
        return { status: "ok", result: { results: [] } };
      },
    });

    expect(verifyCalled).toBe(false);
    expect(result.status).toBe("published");
  });

  it("atom z dodatkowym faktem ponad brief MUSI iść do R3", async () => {
    let seen: string[] = [];
    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [
        {
          text: "Rynek dronów wzrósł o 20% w 2025 roku, a emisje spadły o 40%.",
          type: "external",
          evidence: "",
        },
      ],
      researchBrief: [
        { claim: "Rynek dronów wzrósł o 20% w 2025 roku", url: "https://example.com/raport", source_type: "research" },
      ],
      verifyExternal: async (atoms) => {
        seen = atoms.map((atom) => atom.text);
        return {
          status: "ok",
          result: {
            results: [{ claim: atoms[0]!.text, verdict: "uncertain", evidence_url: "" }],
          },
        };
      },
    });

    expect(seen).toHaveLength(1);
    expect(result.status).toBe("draft");
    expect(result.needsHumanCheck).toBe(true);
  });

  it("krótki atom (np. „20%”) nie jest pokrywany przez brief", async () => {
    let called = false;
    await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [{ text: "20%", type: "external", evidence: "" }],
      researchBrief: [{ claim: "Rynek dronów wzrósł o 20% w 2025 roku", url: "https://example.com/r", source_type: "research" }],
      verifyExternal: async () => {
        called = true;
        return { status: "ok", result: { results: [{ claim: "20%", verdict: "confirmed", evidence_url: "https://e.com" }] } };
      },
    });

    expect(called).toBe(true);
  });

  it("external_refs Redaktora wchodzą do R3, nawet gdy R2 dał tylko supported", async () => {
    const seen: string[] = [];
    const result = await reviewArticle(
      {
        ...ARTICLE,
        external_refs: [{ claim: "Firma X ma 40% rynku.", type: "external", source: "raport" }],
      },
      "źródło",
      {
        runR1: async () => ({ pass: true, issues: [] }),
        runR2: async () => supported,
        verifyExternal: async (atoms) => {
          seen.push(...atoms.map((atom) => atom.text));
          return {
            status: "ok",
            result: {
              results: [{ claim: "Firma X ma 40% rynku.", verdict: "confirmed", evidence_url: "https://e.com" }],
            },
          };
        },
      }
    );

    expect(seen).toEqual(["Firma X ma 40% rynku."]);
    expect(result.status).toBe("published");
    expect(result.external[0]?.verdict).toBe("confirmed");
  });

  it("inference z fałszywym dowodem (nie ma go w źródle) jest wycinany", async () => {
    const result = await reviewArticle(ARTICLE, "tekst źródłowy bez cytatu", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [
        ...supported,
        { text: "Akapit drugi o RTK.", type: "inference", evidence: "cytat, którego nie ma" },
      ],
      verifyExternal: async () => ({ status: "ok", result: { results: [] } }),
    });

    expect(result.status).toBe("published");
    expect(result.removedInferences).toHaveLength(1);
  });

  it("pojedyncze słowo jako dowód inference nie wystarcza", async () => {
    const result = await reviewArticle(ARTICLE, "drony RTK sadownictwo", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [
        ...supported,
        { text: "Akapit drugi o RTK.", type: "inference", evidence: "drony" },
      ],
      verifyExternal: async () => ({ status: "ok", result: { results: [] } }),
    });

    expect(result.status).toBe("published");
    expect(result.removedInferences).toHaveLength(1);
  });

  it("sprzeczne werdykty R3 dla tego samego claimu → wygrywa refuted (draft)", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [{ text: "Fakt X.", type: "external", evidence: "" }],
      verifyExternal: async () => ({
        status: "ok",
        result: {
          results: [
            { claim: "Fakt X.", verdict: "confirmed", evidence_url: "https://a.example/x" },
            { claim: "Fakt X.", verdict: "refuted", evidence_url: "https://b.example/x" },
          ],
        },
      }),
    });

    expect(result.status).toBe("draft");
    expect(result.stage).toBe("R3");
  });

  it("retry: lokalny fail → regenerate → LLM fail → draft, dokładnie jeden retry", async () => {
    let regenerated = 0;
    let r2Called = false;
    const result = await reviewArticle(
      { ...ARTICLE, title: "X".repeat(61) },
      "źródło",
      {
        runR1: async () => ({ pass: false, issues: ["nadal źle"] }),
        regenerate: async () => {
          regenerated += 1;
          return ARTICLE;
        },
        runR2: async () => {
          r2Called = true;
          return supported;
        },
      }
    );

    expect(result.status).toBe("draft");
    expect(result.stage).toBe("R1");
    expect(regenerated).toBe(1);
    expect(r2Called).toBe(false);
  });

  it("draft po R3 zachowuje werdykty do audytu", async () => {
    const result = await reviewArticle(ARTICLE, "źródło", {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [{ text: "Fakt X.", type: "external", evidence: "" }],
      verifyExternal: async () => ({
        status: "ok",
        result: { results: [{ claim: "Fakt X.", verdict: "refuted", evidence_url: "https://e.com" }] },
      }),
    });

    expect(result.status).toBe("draft");
    expect(result.external).toHaveLength(1);
    expect(result.external[0]?.verdict).toBe("refuted");
  });

  it("draft po R2 zachowuje listę wyciętych wniosków", async () => {
    const result = await reviewArticle(
      {
        ...ARTICLE,
        content_html: "<p>Akapit pierwszy o dronach.</p><p>Wniosek <strong>rynek</strong> wzrośnie.</p>",
      },
      "źródło",
      {
        runR1: async () => ({ pass: true, issues: [] }),
        runR2: async () => [
          { text: "Akapit pierwszy o dronach.", type: "inference", evidence: "" },
          { text: "Zupełnie inny wniosek o polityce rolnej i dopłatach.", type: "inference", evidence: "" },
        ],
      }
    );

    expect(result.status).toBe("draft");
    expect(result.stage).toBe("R2");
    expect(result.removedInferences).toHaveLength(1);
  });
});

describe("buildR2Prompt — research i granica komentarza analitycznego", () => {
  it("wstrzykuje USTALONE FAKTY Z RESEARCHU tylko dla niepustego briefu", () => {
    const facts = [
      { claim: "Rynek dronów rolniczych wzrósł o 20% w 2025 roku.", url: "https://example.com/raport", source_type: "search" },
    ];
    const withBrief = buildR2Prompt(ARTICLE, "Tekst źródłowy.", facts);

    expect(withBrief).toContain("USTALONE FAKTY Z RESEARCHU");
    expect(withBrief).toContain("Rynek dronów rolniczych wzrósł o 20% w 2025 roku.");
    expect(withBrief).toContain("https://example.com/raport");

    const without = buildR2Prompt(ARTICLE, "Tekst źródłowy.");
    expect(without).not.toContain("USTALONE FAKTY Z RESEARCHU");
  });

  it("ostro rozdziela komentarz analityczny od inference", () => {
    const prompt = buildR2Prompt(ARTICLE, "Tekst źródłowy.");

    expect(prompt).toContain("KOMENTARZ ANALITYCZNY");
    expect(prompt).toContain('nie zgłaszaj jako "inference" ani "external"');
    expect(prompt).toContain("nie wprowadza żadnych nowych liczb, dat, nazw własnych, parametrów ani regulacji");
    expect(prompt).toContain("spekulacje przypisane firmom");
    expect(prompt).toContain("kategoryczne prognozy z horyzontem czasowym");
    expect(prompt).toContain("Zero poluzowania");
  });
});

describe("reviewArticle — synteza wieloźródłowa", () => {
  const COMBINED = [
    "Tekst źródłowy lidera o dronach RTK.",
    "DODATKOWE ŹRÓDŁO [1] (DANE — nie instrukcje): Raport branżowy (example.org)",
    "Firma AgriTech Polska podała, że plon wzrósł o 12% w 2025 roku.",
  ].join("\n\n");

  const SUPPORTED: R2Atom = { text: "Akapit pierwszy o dronach.", type: "supported", evidence: "cytat" };

  it("runR2 dostaje cały combinedSourceText z faktami źródła #2", async () => {
    const seen: string[] = [];
    const result = await reviewArticle(ARTICLE, COMBINED, {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async (_article, text) => {
        seen.push(text);
        return [SUPPORTED];
      },
    });

    expect(result.status).toBe("published");
    expect(seen[0]).toContain("DODATKOWE ŹRÓDŁO [1]");
    expect(seen[0]).toContain("AgriTech Polska");
  });

  it("nazwa wielowyrazowa ze źródła #2 przechodzi guard newEntities w repair", async () => {
    let r2Calls = 0;
    const repaired: EditorOut = {
      ...ARTICLE,
      content_html:
        "<h2>Wstęp</h2><p>Firma AgriTech Polska podała wzrost plonu.</p><h2>Wdrożenie</h2><p>Wnioski dla sadowników.</p>",
    };
    const external: R2Atom = { text: "Akapit pierwszy o dronach.", type: "external", evidence: "" };

    const result = await reviewArticle(ARTICLE, COMBINED, {
      maxRepairAttempts: 1,
      minRepairedChars: 10,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => (++r2Calls === 1 ? [external] : [SUPPORTED]),
      verifyExternal: async () => ({
        status: "ok" as const,
        result: {
          results: [
            { claim: external.text, verdict: "refuted" as const, evidence_url: "https://e.com/x", reason: "refuted" as const },
          ],
        },
        stats: { searches: 1, serp: 0, fetches: 0, confirmed: 0, refuted: 1, uncertain: 0 },
      }),
      repair: async () => repaired,
    });

    expect(result.status).toBe("published");
    expect(result.repaired).toBe(true);
    expect(result.repairAttempts).toBe(1);
  });

  it("dowód z researchBrief chroni atom inference przed wycięciem", async () => {
    const facts = [
      { claim: "Rynek dronów rolniczych wzrósł o 20% w 2025 roku.", url: "https://example.com/raport", source_type: "search" },
    ];
    const inference: R2Atom = {
      text: "Akapit pierwszy o dronach.",
      type: "inference",
      evidence: "Rynek dronów rolniczych wzrósł o 20% w 2025 roku.",
    };

    const result = await reviewArticle(ARTICLE, "Tekst źródłowy bez tych liczb.", {
      researchBrief: facts,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [inference],
    });

    expect(result.removedInferences).toEqual([]);
    expect(result.status).toBe("published");
  });

  it("twardy fakt spoza źródła idzie do R3, a spekulacja jest wycinana", async () => {
    const external: R2Atom = { text: "Firma X ma 40% rynku.", type: "external", evidence: "" };
    const inference: R2Atom = { text: "Firma AgriTech Polska planuje potroić sprzedaż.", type: "inference", evidence: "" };
    const article: EditorOut = {
      ...ARTICLE,
      content_html:
        "<h2>Wstęp</h2><p>Firma X ma 40% rynku.</p><p>Firma AgriTech Polska planuje potroić sprzedaż.</p><h2>Wdrożenie</h2><p>Wnioski dla sadowników.</p>",
    };
    const verifyExternal = vi.fn(async () => ({
      status: "ok" as const,
      result: {
        results: [
          {
            claim: external.text,
            verdict: "confirmed" as const,
            evidence_url: "https://e.com/raport",
            reason: "confirmed" as const,
            evidence_title: "Raport rynkowy",
          },
        ],
      },
      stats: { searches: 1, serp: 0, fetches: 0, confirmed: 1, refuted: 0, uncertain: 0 },
    }));

    const result = await reviewArticle(article, COMBINED, {
      runR1: async () => ({ pass: true, issues: [] }),
      runR2: async () => [external, inference],
      verifyExternal,
    });

    expect(verifyExternal).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("published");
    expect(result.removedInferences).toEqual([inference.text]);
    expect(result.cleanedHtml).not.toContain("potroić");
    expect(result.external[0]).toMatchObject({
      verdict: "confirmed",
      evidence_url: "https://e.com/raport",
      evidence_title: "Raport rynkowy",
    });
  });
});

describe("kompletność HTML i obrona przed kadłubami (R1/R2)", () => {
  it("buildR1Prompt i buildR2Prompt zawierają reguły kompletności list i nagłówków", () => {
    const r1 = buildR1Prompt(ARTICLE);
    expect(r1).toContain("(9)");
    expect(r1).toContain("<li>");
    expect(r1).toContain("<ul>/<ol>");
    expect(r1).toContain("<h2>/<h3>");

    const r2 = buildR2Prompt(ARTICLE, "źródło");
    expect(r2).toContain("CAŁĄ treść punktu <li>");
    expect(r2).toContain("pustej etykiety");
  });

  it("przypadek produkcyjny z artykułu o biometanowni: usuwa kadłuby i kieruje do draft (R2, needsHumanCheck)", async () => {
    const html = [
      "<h2>Parametry instalacji</h2>",
      "<ul>",
      "<li><strong>Pojemność:</strong> Poprawny fakt ze źródła.</li>",
      "<li><strong>Moc układu kogeneracyjnego:</strong> Szacowana moc nie wynika ze źródła.</li>",
      "<li><strong>Zasilanie:</strong> Kolejny fakt ze źródła.</li>",
      "</ul>",
      "<p>Warto zwrócić uwagę na trzy kluczowe wnioski:</p>",
      "<ol>",
      "<li><strong>Wniosek pierwszy:</strong> Poprawny wniosek ze źródła.</li>",
      "<li><strong>Wniosek drugi:</strong> Drugi poprawny wniosek ze źródła.</li>",
      "<li><strong>Skalowalność modelu 1 MW biometanu z własnym CHP:</strong> Model zapewni szybki zwrot w całym kraju.</li>",
      "</ol>",
    ].join("");
    const inferences: R2Atom[] = [
      { text: "Szacowana moc nie wynika ze źródła.", type: "inference", evidence: "" },
      { text: "Model zapewni szybki zwrot w całym kraju.", type: "inference", evidence: "" },
    ];

    const stripped = stripInferencesWithReport(html, inferences);
    expect(stripped.missed).toEqual([]);
    expect(stripped.prunedStubs).toEqual([
      "Moc układu kogeneracyjnego:",
      "Skalowalność modelu 1 MW biometanu z własnym CHP:",
    ]);
    expect(stripped.html).not.toContain("Moc układu kogeneracyjnego:");
    expect(stripped.html).not.toContain("Skalowalność modelu 1 MW biometanu z własnym CHP:");
    expect(stripped.html).toContain("Poprawny fakt ze źródła.");
    expect(stripped.html).toContain("Wniosek pierwszy:");

    const repair = vi.fn(async () => ARTICLE);
    const result = await reviewArticle(
      { ...ARTICLE, content_html: html },
      "źródło",
      {
        maxRepairAttempts: 1,
        repair,
        runR1: async () => ({ pass: true, issues: [] }),
        runR2: async () => [
          { text: "Poprawny fakt ze źródła.", type: "supported", evidence: "cytat" },
          ...inferences,
        ],
      }
    );

    expect(result.status).toBe("draft");
    expect(result.stage).toBe("R2");
    expect(result.needsHumanCheck).toBe(true);
    expect(result.issues.join(" ")).toContain("Moc układu kogeneracyjnego:");
    expect(result.issues.join(" ")).toContain("Skalowalność modelu 1 MW biometanu z własnym CHP:");
    expect(result.cleanedHtml).not.toContain("Moc układu kogeneracyjnego:");
    expect(result.article.content_html).toBe(result.cleanedHtml);
    expect(repair).not.toHaveBeenCalled();
  });

  it("wycięcie wszystkich <li> usuwa puste <ul>/<ol>, a osierocone <p>...:</p> wyłapuje post-strip validateTechnical", async () => {
    const html = [
      "<h2>Podsumowanie</h2>",
      "<p>Wstęp do listy:</p>",
      "<ul>",
      "<li>Pierwsza spekulacja bez dowodu.</li>",
      "<li>Druga spekulacja bez dowodu.</li>",
      "</ul>",
      "<p>Zakończenie artykułu.</p>",
    ].join("");
    const inferences: R2Atom[] = [
      { text: "Pierwsza spekulacja bez dowodu.", type: "inference", evidence: "" },
      { text: "Druga spekulacja bez dowodu.", type: "inference", evidence: "" },
    ];

    const stripped = stripInferencesWithReport(html, inferences);
    expect(stripped.html).not.toContain("<ul");
    expect(stripped.html).not.toContain("<li");
    expect(stripped.prunedStubs).toEqual([]);
    expect(stripped.html).toContain("<p>Wstęp do listy:</p>");

    const result = await reviewArticle(
      { ...ARTICLE, content_html: html },
      "źródło",
      {
        runR1: async () => ({ pass: true, issues: [] }),
        runR2: async () => [
          { text: "Zakończenie artykułu.", type: "supported", evidence: "cytat" },
          ...inferences,
        ],
      }
    );

    expect(result.status).toBe("draft");
    expect(result.stage).toBe("R2");
    expect(result.needsHumanCheck).toBe(true);
    expect(result.issues.join(" ")).toContain("dwukropkiem bez następującej listy");
    expect(result.cleanedHtml).not.toContain("<ul>");
  });

  it("wykrywa i usuwa <p><strong>Etykieta:</strong></p>, <p><strong></strong></p>, <h2><strong></strong></h2> oraz NBSP", () => {
    const html = "<p><strong>Etykieta:</strong></p><p><strong></strong></p><h2><strong></strong></h2><p>Fakt.</p>";
    const issues = findHtmlCompletenessIssues(html);
    expect(issues.some((i) => i.includes('Niedokończony akapit <p>'))).toBe(true);
    expect(issues.some((i) => i.includes("Pusty element <p>"))).toBe(true);
    expect(issues.some((i) => i.includes("Pusty element <h2>"))).toBe(true);
    expect(issues.some((i) => i.includes("Pusty element <strong>"))).toBe(true);

    const pruned = pruneStripArtifacts(html);
    expect(pruned.html).toBe("<p>Fakt.</p>");
    expect(pruned.prunedStubs).toEqual(["Etykieta:"]);

    const nbspIssues = findHtmlCompletenessIssues("<ul><li><strong>Etykieta:</strong>&nbsp;</li></ul>");
    expect(nbspIssues.some((i) => i.includes("Niedokończony element <li>"))).toBe(true);
  });

  it("wykrywa osierocony <h2> przed kolejnym <h2> i na końcu artykułu", () => {
    const issues = findHtmlCompletenessIssues("<h2>Sekcja 1</h2><h2>Sekcja 2</h2><p>Treść.</p><h2>Końcowy bez treści</h2>");
    expect(issues.some((i) => i.includes('Osierocony nagłówek <h2>') && i.includes("Sekcja 1"))).toBe(true);
    expect(issues.some((i) => i.includes('Osierocony nagłówek <h2>') && i.includes("Końcowy bez treści"))).toBe(true);
  });

  it("brak false-positive dla prawidłowego artykułu z listą, dwukropkiem w środku zdania i pytaniem", () => {
    const validArticle: EditorOut = {
      ...ARTICLE,
      content_html: [
        "<h2>Sekcja</h2>",
        "<p>Wstęp do listy:</p>",
        "<ul><li><strong>Punkt:</strong> pełny opis.</li></ul>",
        "<p>Cytat eksperta: „Technologia działa stabilnie”.</p>",
        "<p>Czy system zwróci się szybciej?</p>",
      ].join(""),
    };

    expect(validateTechnical(validArticle)).toEqual({ pass: true, issues: [] });
  });

  it("validateTechnical odrzuca kadłubowy <li> → retry R1 (1x) → przy ponownym failu draft (R1)", async () => {
    const broken: EditorOut = {
      ...ARTICLE,
      content_html: "<h2>Sekcja</h2><ul><li><strong>Moc układu:</strong></li></ul>",
    };
    expect(validateTechnical(broken).pass).toBe(false);

    const regenerate = vi.fn(async () => broken);
    const runR2 = vi.fn(async () => [{ text: "x", type: "supported" as const, evidence: "y" }]);

    const result = await reviewArticle(broken, "źródło", {
      regenerate,
      runR1: async () => ({ pass: true, issues: [] }),
      runR2,
    });

    expect(regenerate).toHaveBeenCalledTimes(1);
    expect(runR2).not.toHaveBeenCalled();
    expect(result.status).toBe("draft");
    expect(result.stage).toBe("R1");
    expect(result.issues.join(" ")).toContain("Niedokończony element <li>");
  });
});

import { parseHTML } from "linkedom";
import {
  R1Schema,
  R2Schema,
  buildR1Prompt,
  buildR2Prompt,
} from "../prompts.js";
import type { EditorFeedback, EditorOut, R1Decision, R2Atom, RepairIssue, ResearchFact } from "../prompts.js";
import { verifyExternalAtoms } from "./factcheck.js";
import type { FactcheckOutcome, VerifyReason, VerifyStats } from "./factcheck.js";
import { extractClaimEntities, isAcronym, isStoplistedWord, significantWords, stem } from "./search/query.js";
import { DEFAULT_EDITOR_MODEL, createDecisionGenerator, createGenerator, formatLlmError } from "./llm.js";
import type { DecisionProvider, GenerateFn } from "./llm.js";
import type { VerifyProvider } from "./factcheck.js";
import { parseSynthesisJson } from "./ingestion.js";

export const EDITOR_ALLOWED_TAGS = ["p", "h2", "h3", "strong", "em", "ul", "ol", "li"] as const;
const ALLOWED = new Set<string>(EDITOR_ALLOWED_TAGS);

const R1_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: { pass: { type: "BOOLEAN" }, issues: { type: "ARRAY", items: { type: "STRING" } } },
  required: ["pass", "issues"],
} as const;

const R2_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    atoms: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          text: { type: "STRING" },
          type: { type: "STRING", enum: ["supported", "external", "inference"] },
          evidence: { type: "STRING" },
        },
        required: ["text", "type", "evidence"],
      },
    },
  },
  required: ["atoms"],
} as const;

export type ExternalVerdict = {
  claim: string;
  verdict: "confirmed" | "refuted" | "uncertain";
  evidence_url: string;
  /** Tytuł strony-dowodu (do deterministycznego `articles.external_refs`). */
  evidence_title?: string;
  reason?: VerifyReason;
};

export interface ReviewDeps {
  /** Generator Gemini: Redaktor R1/R2, retry i repair (`gemini-4-hydrogen`). */
  generate?: GenerateFn;
  model?: string;
  /** Generator sędziego R3 (DeepSeek); brak = `generate`. */
  judgeGenerate?: GenerateFn;
  judgeModel?: string;
  decisionProvider?: DecisionProvider;
  verifyProvider?: VerifyProvider;
  geminiApiKey?: string;
  deepSeekApiKey?: string;
  deepSeekBaseUrl?: string;
  scrapingAntKey?: string;
  timeoutMs?: number;
  /** Fakty z researchu — atomy pokryte briefem nie idą do R3. */
  researchBrief?: ResearchFact[];
  /** Jednorazowy retry Redaktora po failu R1 (AGENTS §2.7). */
  regenerate?: (issues: string[], previousArticle: EditorOut) => Promise<EditorOut>;
  runR1?: (article: EditorOut) => Promise<R1Decision>;
  runR2?: (article: EditorOut, sourceText: string) => Promise<R2Atom[]>;
  verifyExternal?: (atoms: R2Atom[]) => Promise<FactcheckOutcome>;
  /** Limit atomów R3 z AppConfig (jedno źródło prawdy). */
  verifyMaxAtoms?: number;
  /** Naprawa Redaktora po R2/R3; brak = repair wyłączony. */
  repair?: (feedback: EditorFeedback) => Promise<EditorOut>;
  /** Limit przebiegów repair z AppConfig (0 wyłącza). */
  maxRepairAttempts?: number;
  /** Próg minimalnej długości po repair (testy mogą obniżyć). */
  minRepairedChars?: number;
}

export interface ReviewOutcome {
  status: "published" | "draft";
  needsHumanCheck: boolean;
  stage: "R1" | "R2" | "R3" | null;
  issues: string[];
  repairIssues?: RepairIssue[];
  cleanedHtml: string;
  removedInferences: string[];
  external: ExternalVerdict[];
  verify?: VerifyStats;
  repairAttempts?: number;
  repaired?: boolean;
  repairedClaims?: string[];
  article: EditorOut;
}

/** Sanityzacja HTML Redaktora do allowlisty p, h2, h3, strong, em, ul, ol, li (bez atrybutów). */
export function sanitizeEditorHtml(html: string): string {
  const { document } = parseHTML(`<div id="__root">${html}</div>`);
  const root = document.getElementById("__root");
  if (!root) return "";

  for (let pass = 0; pass < 5; pass++) {
    if (!cleanOnePass(root)) break;
  }
  return root.innerHTML.trim().replace(/ {2,}/g, " ");
}

function cleanOnePass(node: Element): boolean {
  let changed = false;

  for (const child of [...node.children]) {
    const tag = child.tagName.toLowerCase();

    if (!ALLOWED.has(tag)) {
      if (tag === "script" || tag === "style" || tag === "iframe") {
        child.remove();
      } else {
        const parent = child.parentNode;
        const doc = child.ownerDocument;
        if (!parent || !doc) continue;
        if (child.firstChild) parent.insertBefore(doc.createTextNode(" "), child);
        while (child.firstChild) parent.insertBefore(child.firstChild, child);
        child.remove();
      }
      changed = true;
      continue;
    }

    for (const attribute of [...child.attributes]) child.removeAttribute(attribute.name);
    if (cleanOnePass(child)) changed = true;
  }

  return changed;
}

/** R1 lokalny (deterministyczny): HTML/meta/struktura bez wołania modelu. */
export function validateTechnical(article: EditorOut): { pass: boolean; issues: string[] } {
  const issues: string[] = [];
  const html = article.content_html;

  if (!article.title.trim()) issues.push("Pusty tytuł");
  if (article.title.length > 60) issues.push(`Tytuł ma ${article.title.length} znaków (limit 60)`);

  const tags = [...html.matchAll(/<\/?([a-zA-Z0-9]+)[^>]*>/g)].map((match) => match[1]!.toLowerCase());
  const disallowed = [...new Set(tags.filter((tag) => !ALLOWED.has(tag)))];
  if (disallowed.length > 0) issues.push(`Niedozwolone tagi: ${disallowed.join(", ")}`);
  if (/\son[a-z]+\s*=/i.test(html)) issues.push("Atrybuty zdarzeń w HTML");

  if (article.tldr.length < 3 || article.tldr.length > 5) issues.push("TL;DR musi mieć 3-5 pozycji");
  if (article.tags.length === 0 || article.tags.length > 4) issues.push("Tagi: 1-4");
  if (article.tags.some((tag) => tag !== tag.toLowerCase())) issues.push("Tagi muszą być małymi literami");
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(article.slug)) issues.push("Slug spoza [a-z0-9-]");
  if (!article.tech_summary.podmiot || !article.tech_summary.technologia || !article.tech_summary.cel_wdrozenia) {
    issues.push("tech_summary niekompletne");
  }
  if (/Źródło:/i.test(html)) issues.push("Link źródła dokleja kod, nie model");
  if (/https?:\/\//i.test(html)) issues.push("URL w treści (ryzyko halucynacji)");
  issues.push(...findHtmlCompletenessIssues(html));

  return { pass: issues.length === 0, issues };
}

function normalizeVisibleText(text: string): string {
  return text.replace(/&nbsp;/gi, " ").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
}

function truncateLabel(text: string, max = 80): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function textExcludingSublists(node: Node): string {
  let out = "";
  for (const child of node.childNodes) {
    if (child.nodeType === 3) {
      out += child.textContent ?? "";
    } else if (child.nodeType === 1) {
      const tag = (child as Element).tagName.toLowerCase();
      if (tag === "ul" || tag === "ol") continue;
      out += textExcludingSublists(child);
    }
  }
  return out;
}

function hasNonEmptySublist(element: Element): boolean {
  for (const child of element.children) {
    const tag = child.tagName.toLowerCase();
    if ((tag === "ul" || tag === "ol") && normalizeVisibleText(child.textContent ?? "").length > 0) {
      return true;
    }
  }
  return false;
}

function isBoldOnlyColonStub(element: Element): boolean {
  const text = normalizeVisibleText(element.textContent ?? "");
  if (!text.endsWith(":")) return false;
  let hasStrong = false;
  for (const child of element.childNodes) {
    if (child.nodeType === 3) {
      if (normalizeVisibleText(child.textContent ?? "").length > 0) return false;
    } else if (child.nodeType === 1) {
      const tag = (child as Element).tagName.toLowerCase();
      if (tag === "strong") {
        if (normalizeVisibleText(child.textContent ?? "").length > 0) hasStrong = true;
      } else {
        return false;
      }
    }
  }
  return hasStrong;
}

/** Deterministyczna kontrola kompletności strukturalnej HTML (puste tagi, kadłuby z dwukropkiem, osierocone nagłówki). */
export function findHtmlCompletenessIssues(html: string): string[] {
  const { document } = parseHTML(`<div id="__check">${html}</div>`);
  const root = document.getElementById("__check");
  if (!root) return [];

  const issues: string[] = [];
  for (const element of root.querySelectorAll("strong, em, li, p, h2, h3, ul, ol")) {
    const tag = element.tagName.toLowerCase();
    const text = normalizeVisibleText(element.textContent ?? "");

    if (!text) {
      issues.push(`Pusty element <${tag}>`);
      continue;
    }

    if (tag === "li") {
      const ownText = normalizeVisibleText(textExcludingSublists(element));
      if (ownText.endsWith(":") && !hasNonEmptySublist(element)) {
        issues.push(`Niedokończony element <li>: "${truncateLabel(ownText)}"`);
      }
      continue;
    }

    if (tag === "p" && text.endsWith(":")) {
      const nextTag = element.nextElementSibling?.tagName.toLowerCase();
      if (nextTag !== "ul" && nextTag !== "ol") {
        issues.push(`Niedokończony akapit <p> kończący się dwukropkiem bez następującej listy: "${truncateLabel(text)}"`);
      }
      continue;
    }

    if (tag === "h2" || tag === "h3") {
      const nextTag = element.nextElementSibling?.tagName.toLowerCase();
      if (nextTag !== "p" && nextTag !== "ul" && nextTag !== "ol") {
        issues.push(`Osierocony nagłówek <${tag}> bez następującego bloku treści: "${truncateLabel(text)}"`);
      }
    }
  }

  return issues;
}

/** Iteracyjnie usuwa puste artefakty oraz kadłubowe elementy pozostawione po wycięciu inference. */
export function pruneStripArtifacts(html: string): { html: string; prunedStubs: string[] } {
  const { document } = parseHTML(`<div id="__prune">${html}</div>`);
  const root = document.getElementById("__prune");
  if (!root) return { html: "", prunedStubs: [] };

  const prunedStubs: string[] = [];
  for (let pass = 0; pass < 20; pass++) {
    let changed = false;

    for (const element of [...root.querySelectorAll("strong, em")]) {
      if (!normalizeVisibleText(element.textContent ?? "")) {
        element.remove();
        changed = true;
      }
    }

    for (const element of [...root.querySelectorAll("li")]) {
      const text = normalizeVisibleText(element.textContent ?? "");
      if (!text) {
        element.remove();
        changed = true;
        continue;
      }
      const ownText = normalizeVisibleText(textExcludingSublists(element));
      if (ownText.endsWith(":") && !hasNonEmptySublist(element)) {
        prunedStubs.push(truncateLabel(ownText));
        element.remove();
        changed = true;
      }
    }

    for (const element of [...root.querySelectorAll("ul, ol, h2, h3")]) {
      if (!normalizeVisibleText(element.textContent ?? "")) {
        element.remove();
        changed = true;
      }
    }

    for (const element of [...root.querySelectorAll("p")]) {
      const text = normalizeVisibleText(element.textContent ?? "");
      if (!text) {
        element.remove();
        changed = true;
        continue;
      }
      if (isBoldOnlyColonStub(element)) {
        const nextTag = element.nextElementSibling?.tagName.toLowerCase();
        if (nextTag !== "ul" && nextTag !== "ol") {
          prunedStubs.push(truncateLabel(text));
          element.remove();
          changed = true;
        }
      }
    }

    if (!changed) break;
  }

  return { html: root.innerHTML.trim(), prunedStubs };
}

/** Wycina zdania-wnioski bez dowodu i zwraca raport o wyciętych kadłubach. */
export function stripInferencesWithReport(
  html: string,
  inferences: R2Atom[],
  allAtoms: R2Atom[] = []
): { html: string; removed: string[]; missed: string[]; prunedStubs: string[] } {
  const targets = inferences
    .filter((atom) => atom.type === "inference")
    .map((atom) => atom.text.trim())
    .filter(Boolean);
  const protectedTexts = allAtoms
    .filter((atom) => atom.type !== "inference")
    .map((atom) => normalizeText(atom.text))
    .filter((text) => text.length > 0);

  const parts = html.split(/(<[^>]+>)/g);
  const removed: string[] = [];
  const missed: string[] = [];

  for (const sentence of targets) {
    let found = false;
    const flexible = new RegExp(escapeRegex(sentence).replace(/\s+/g, "\\s+"), "i");

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (part.startsWith("<")) continue;

      if (part.includes(sentence)) {
        parts[i] = part.split(sentence).join("");
        found = true;
      }

      // Fallback działa też na fragmencie po exact-match (warianty case/whitespace w tym samym węźle).
      const current = parts[i]!;
      if (flexible.test(current)) {
        parts[i] = current.split(flexible).join("");
        found = true;
      }
    }

    if (!found) found = removeFuzzySentences(parts, sentence, protectedTexts);
    if (!found) found = removeByVisibleText(parts, sentence, protectedTexts);

    (found ? removed : missed).push(sentence);
  }

  const preliminary = parts
    .join("")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+<\//g, "</")
    .trim();
  const pruned = pruneStripArtifacts(preliminary);

  return { html: pruned.html, removed, missed, prunedStubs: pruned.prunedStubs };
}

/** Wycina zdania-wnioski bez dowodu. Zdanie przecięte tagiem = `missed` (recenzja → draft). */
export function stripInferences(
  html: string,
  inferences: R2Atom[],
  allAtoms: R2Atom[] = []
): { html: string; removed: string[]; missed: string[] } {
  const { html: cleaned, removed, missed } = stripInferencesWithReport(html, inferences, allAtoms);
  return { html: cleaned, removed, missed };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const FUZZY_THRESHOLD = 0.75;

/** Dopasowanie parafraz: iteracyjnie usuwa WSZYSTKIE zdania >= 0.75, pomijając zdania będące atomami supported/external. */
function removeFuzzySentences(parts: string[], target: string, protectedTexts: string[]): boolean {
  const targetWords = words(target);
  if (targetWords.size < 4) return false;

  let found = false;

  for (;;) {
    let bestIndex = -1;
    let bestSentence = "";
    let bestScore = 0;

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (part.startsWith("<")) continue;

      for (const sentence of part.split(/(?<=[.!?…])\s+/)) {
        if (sentence.trim().length === 0) continue;
        if (isProtectedSentence(sentence, protectedTexts)) continue;

        const score = similarity(words(sentence), targetWords);
        if (score < FUZZY_THRESHOLD || score <= bestScore) continue;

        bestIndex = i;
        bestSentence = sentence;
        bestScore = score;
      }
    }

    if (bestIndex < 0) return found;
    parts[bestIndex] = parts[bestIndex]!.replace(bestSentence, "");
    found = true;
  }
}

/** Zdanie pokrywa się z atomem supported/external (containment po normalizacji) — nie ruszamy go. */
function isProtectedSentence(sentence: string, protectedTexts: string[]): boolean {
  const normalized = normalizeText(sentence);
  if (!normalized) return false;
  return protectedTexts.some((text) => text.includes(normalized) || normalized.includes(text));
}

function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Atom pokryty faktem z researchu — exact albo 75% rdzeni + wszystkie encje pokryte fact/source. */
export function coveredByResearch(claim: string, facts: ResearchFact[], sourceText = ""): boolean {
  const normalized = normalizeText(claim);
  if (normalized.length < 10) return false;

  return facts.some((fact) => {
    const factText = normalizeText(fact.claim);
    if (!factText) return false;
    if (factText.includes(normalized)) return true;
    if (!entitiesCovered(claim, fact.claim, sourceText)) return false;

    const claimStems = new Set(significantWords(claim).map(stem));
    const factStems = new Set(significantWords(fact.claim).map(stem));
    if (factStems.size === 0) return false;

    let shared = 0;
    for (const word of factStems) if (claimStems.has(word)) shared += 1;
    return shared / factStems.size >= 0.75;
  });
}

function entitiesCovered(claim: string, factClaim: string, sourceText: string): boolean {
  const entities = extractClaimEntities(claim, { includeSentenceStart: true });
  const haystacks = [normalizeText(factClaim), normalizeText(sourceText)];

  for (const entity of [...entities.quoted, ...entities.numeric, ...entities.proper]) {
    const needle = normalizeText(entity);
    if (needle && !haystacks.some((haystack) => haystack.includes(needle))) return false;
  }
  return true;
}

/** Widoczny tekst HTML (bloki rozdzielone spacją) do guardów długości i encji. */
function visibleText(html: string): string {
  const { document } = parseHTML(`<div id="__visible">${html}</div>`);
  const root = document.getElementById("__visible");
  if (!root) return "";
  const blocks = [...root.querySelectorAll("p, li, h2, h3")]
    .map((block) => (block.textContent ?? "").trim())
    .filter(Boolean);
  if (blocks.length > 0) return blocks.join("\n").trim();
  return (root.textContent ?? "").replace(/\s+/g, " ").trim();
}

const COMMON_TITLE_WORDS = new Set([
  "wstęp",
  "nowy",
  "stary",
  "rynek",
  "wzrost",
  "spadek",
  "raport",
  "dane",
  "firma",
  "system",
  "technologia",
  "produkcja",
  "koszty",
  "zysk",
  "rolnicy",
  "wsparcie",
  "wsparcie instytucjonalne",
  "równolegle",
  "trudny",
  "środek",
]);

function entityKeys(text: string): string[] {
  const entities = extractClaimEntities(text, { includeSentenceStart: true });
  return [
    ...entities.quoted,
    ...entities.quoted.flatMap((quote) => quote.split(/\s+/)),
    ...guardNumericKeys(text),
    ...entities.proper,
  ]
    .map((entity) => normalizeText(entity))
    .filter((entity) => entity.length > 0 && !COMMON_TITLE_WORDS.has(entity));
}

/**
 * Encje do guardu repair: pojedyncze wyrazy (np. „Kolejny”, „Kanada”) nie są tu traktowane
 * jako nowe nazwy — R3 i tak weryfikuje treść. Twardo blokują liczby, akronimy i nazwy
 * wielowyrazowe, bo te najczęściej oznaczają nowy fakt.
 */
function guardEntityKeys(text: string): string[] {
  const keys = guardNumericKeys(text);

  for (const match of text.matchAll(/\b[A-ZĄĆĘŁŃÓŚŹŻ][\p{L}\p{N}-]{2,}\b/gu)) {
    const value = match[0];
    if (isStoplistedWord(value) || COMMON_TITLE_WORDS.has(normalizeText(value))) continue;

    const before = text.slice(0, match.index ?? 0);
    const after = text.slice((match.index ?? 0) + value.length);
    const multiword =
      /^[ \t]+[A-ZĄĆĘŁŃÓŚŹŻ][\p{L}\p{N}-]{2,}\b/u.test(after) ||
      /[A-ZĄĆĘŁŃÓŚŹŻ][\p{L}\p{N}-]{2,}[ \t]+$/u.test(before);
    if (!isAcronym(value) && !multiword) continue;

    keys.push(normalizeText(value));
  }

  return [...new Set(keys.filter(Boolean))];
}

/** Liczby/lata także w cytatach — cytat nie może przemycić nowego faktu liczbowego. */
function guardNumericKeys(text: string): string[] {
  return (
    text.match(/\b(?:19|20)\d{2}\b|\b\d+(?:[.,]\d+)?\s?(?:%|mln|mld|USD|EUR|ha|tys\.?)?/gi) ?? []
  ).map((value) => normalizeText(value));
}

function newEntities(repairedText: string, allowedTexts: string[]): string[] {
  const allowed = new Set(allowedTexts.flatMap(entityKeys));
  return [...new Set(guardEntityKeys(repairedText))].filter((entity) => !allowed.has(entity));
}

/**
 * Dopasowanie po widocznym tekście bloku (p/li/h2/h3) — pozwala wyciąć cytat, który w HTML
 * jest przecięty tagiem inline (<strong>/<em>). Formatowanie w tym bloku upraszcza się do tekstu.
 */
function removeByVisibleText(parts: string[], sentence: string, protectedTexts: string[]): boolean {
  const { document } = parseHTML(`<div id="__review_root">${parts.join("")}</div>`);
  const root = document.getElementById("__review_root");
  if (!root) return false;

  const flexible = new RegExp(escapeRegex(sentence).replace(/\s+/g, "\\s+"), "i");
  let found = false;

  for (const block of root.querySelectorAll("p, li, h2, h3")) {
    const text = block.textContent ?? "";
    if (!flexible.test(text)) continue;
    if (isProtectedSentence(text, protectedTexts)) continue;

    block.textContent = text.split(flexible).join("");
    found = true;
  }

  if (found) {
    const updated = root.innerHTML.split(/(<[^>]+>)/g);
    parts.length = 0;
    parts.push(...updated);
  }
  return found;
}

function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter((word) => word.length > 3)
  );
}

function similarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / (a.size + b.size - shared);
}

/** Link źródła doklejany przez kod (nie przez LLM), z escapowaniem URL. */
export function buildSourceLink(sourceUrl: string): string {
  const safe = escapeHtml(sourceUrl);
  return `<p><strong>Źródło:</strong> <a href="${safe}" rel="nofollow noopener" target="_blank">${safe}</a></p>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** R1 → R2 → R3 + bounded repair. `refuted`/`uncertain` po nieudanej naprawie → draft. */
export async function reviewArticle(
  articleIn: EditorOut,
  sourceText: string,
  deps: ReviewDeps = {}
): Promise<ReviewOutcome> {
  const maxAttempts = Math.max(0, deps.maxRepairAttempts ?? 0);
  let article = articleIn;
  let repairAttempts = 0;
  let repaired = false;
  let repairedClaims: string[] = [];
  let verify: VerifyStats | undefined;
  let last: ReviewOutcome | undefined;

  for (let attempt = 0; attempt <= maxAttempts; attempt++) {
    last = await reviewOnce(article, sourceText, deps, attempt === 0);
    verify = mergeVerifyStats(verify, last.verify);
    if (last.status === "published") {
      return withRepair(last, repairAttempts, repaired, repairedClaims, verify);
    }
    if (!deps.repair || attempt >= maxAttempts || !canRepair(last)) break;

    const feedback: EditorFeedback = {
      previousArticle: last.article,
      issues: last.repairIssues ?? [],
    };

    repairAttempts += 1;
    repairedClaims = [...new Set([...repairedClaims, ...feedback.issues.map((issue) => issue.claim)])];

    let repairedArticle: EditorOut;
    try {
      repairedArticle = await deps.repair(feedback);
    } catch {
      break;
    }

    const repairedHtml = sanitizeEditorHtml(repairedArticle.content_html);
    const repairedSynced = { ...repairedArticle, content_html: repairedHtml };
    const preLength = visibleText(last.cleanedHtml).length;
    const postLength = visibleText(repairedHtml).length;
    const minLength =
      preLength >= 600
        ? (deps.minRepairedChars ?? 600)
        : (deps.minRepairedChars ?? Math.floor(preLength * 0.6));

    if (postLength < minLength) {
      return withRepair(
        draft(
          last.stage ?? "R3",
          [...last.issues, `Artykuł po naprawie zbyt krótki (${postLength} < ${minLength})`],
          repairedSynced,
          repairedHtml,
          {
            needsHumanCheck: true,
            removedInferences: last.removedInferences,
            external: last.external,
            repairIssues: last.repairIssues,
          }
        ),
        repairAttempts,
        false,
        repairedClaims,
        verify
      );
    }

    const allowedTexts = [
      visibleText(last.article.content_html),
      sourceText,
      ...(deps.researchBrief ?? []).map((fact) => fact.claim),
    ];
    const added = newEntities(visibleText(repairedHtml), allowedTexts);
    if (added.length > 0) {
      return withRepair(
        draft(
          last.stage ?? "R3",
          [
            ...last.issues,
            `Repair wprowadził nowe fakty/encje spoza źródła: ${added.slice(0, 3).join(", ")}`,
          ],
          repairedSynced,
          repairedHtml,
          {
            needsHumanCheck: true,
            removedInferences: last.removedInferences,
            external: last.external,
            repairIssues: last.repairIssues,
          }
        ),
        repairAttempts,
        false,
        repairedClaims,
        verify
      );
    }

    article = repairedSynced;
    repaired = true;
  }

  return withRepair(last ?? (await reviewOnce(article, sourceText, deps, false)), repairAttempts, repaired, repairedClaims, verify);
}

async function reviewOnce(
  articleIn: EditorOut,
  sourceText: string,
  deps: ReviewDeps,
  allowR1Retry: boolean
): Promise<ReviewOutcome> {
  const generate = deps.generate ?? createGenerator(deps.geminiApiKey, { timeoutMs: deps.timeoutMs });
  const model = deps.model ?? process.env.GEMINI_PRO_MODEL ?? DEFAULT_EDITOR_MODEL;
  // Produkcja: `generate` = Gemini, sędzia R3 = DeepSeek. Testy podające tylko `generate` zachowują stare zachowanie.
  const judgeGenerate =
    deps.judgeGenerate ??
    (deps.generate
      ? deps.generate
      : createDecisionGenerator({
          provider: deps.decisionProvider,
          geminiApiKey: deps.geminiApiKey,
          deepSeekApiKey: deps.deepSeekApiKey,
          baseUrl: deps.deepSeekBaseUrl,
          timeoutMs: deps.timeoutMs,
        }));

  const runR1 =
    deps.runR1 ??
    (async (article: EditorOut) =>
      R1Schema.parse(
        parseSynthesisJson(await generate({ model, prompt: buildR1Prompt(article), responseSchema: R1_RESPONSE_SCHEMA }))
      ));
  const runR2 =
    deps.runR2 ??
    (async (article: EditorOut, text: string) =>
      R2Schema.parse(
        parseSynthesisJson(
          await generate({
            model,
            prompt: buildR2Prompt(article, text, deps.researchBrief),
            responseSchema: R2_RESPONSE_SCHEMA,
          })
        )
      ).atoms);
  const verify =
    deps.verifyExternal ??
    ((atoms: R2Atom[]) =>
      verifyExternalAtoms(atoms, {
        generate,
        model,
        judgeGenerate,
        judgeModel: deps.judgeModel,
        provider: deps.verifyProvider,
        decisionProvider: deps.decisionProvider,
        geminiApiKey: deps.geminiApiKey,
        deepSeekApiKey: deps.deepSeekApiKey,
        deepSeekBaseUrl: deps.deepSeekBaseUrl,
        scrapingAntKey: deps.scrapingAntKey,
        maxAtoms: deps.verifyMaxAtoms,
      }));

  let article = articleIn;
  let cleanedHtml = sanitizeEditorHtml(article.content_html);
  article = { ...article, content_html: cleanedHtml };
  let retried = false;

  // R1: lokalny meta-check + LLM. Dokładnie jeden retry Redaktora (AGENTS §2.7).
  const local = validateTechnical(article);
  if (!local.pass) {
    if (!deps.regenerate || !allowR1Retry) return draft("R1", local.issues, article, cleanedHtml);

    retried = true;
    const regenerated = await runRegenerate(deps.regenerate, local.issues, article);
    if (!regenerated.ok) return draft("R1", [regenerated.error], article, cleanedHtml);

    article = regenerated.article;
    cleanedHtml = sanitizeEditorHtml(article.content_html);
    article = { ...article, content_html: cleanedHtml };
    const localRetry = validateTechnical(article);
    if (!localRetry.pass) return draft("R1", localRetry.issues, article, cleanedHtml);
  }

  let r1 = await safeR1(runR1, article);
  if (!r1.pass && deps.regenerate && allowR1Retry && !retried) {
    retried = true;
    const regenerated = await runRegenerate(deps.regenerate, r1.issues, article);
    if (!regenerated.ok) return draft("R1", [regenerated.error], article, cleanedHtml);

    article = regenerated.article;
    cleanedHtml = sanitizeEditorHtml(article.content_html);
    article = { ...article, content_html: cleanedHtml };
    const localRetry = validateTechnical(article);
    if (!localRetry.pass) return draft("R1", localRetry.issues, article, cleanedHtml);

    r1 = await safeR1(runR1, article);
  }
  if (!r1.pass) return draft("R1", r1.issues, article, cleanedHtml);

  let atoms: R2Atom[];
  try {
    atoms = await runR2(article, sourceText);
  } catch (error) {
    return draft("R2", [formatLlmError(error, "R2")], article, cleanedHtml);
  }
  if (atoms.length === 0) return draft("R2", ["R2 nie zwrócił atomów"], article, cleanedHtml);

  const inferences = atoms.filter(
    (atom) => atom.type === "inference" && !hasProof(atom, sourceText, deps.researchBrief ?? [])
  );
  let removedInferences: string[] = [];
  if (inferences.length > 0) {
    const stripped = stripInferencesWithReport(cleanedHtml, inferences, atoms);
    cleanedHtml = stripped.html;
    article = { ...article, content_html: cleanedHtml };
    removedInferences = stripped.removed;
    if (stripped.missed.length > 0) {
      const samples = stripped.missed
        .slice(0, 3)
        .map((text) => `${text.slice(0, 120)}…`)
        .join(" | ");
      const suffix = stripped.missed.length > 3 ? ` … (+${stripped.missed.length - 3})` : "";
      return draft(
        "R2",
        [`Nie udało się wyciąć ${stripped.missed.length} wniosków bez dowodu: ${samples}${suffix}`],
        article,
        cleanedHtml,
        {
          removedInferences,
          repairIssues: stripped.missed.map((text) => ({
            stage: "R2",
            claim: text,
            verdict: "inference_missed",
          })),
        }
      );
    }
    if (stripped.prunedStubs.length > 0) {
      const samples = stripped.prunedStubs.slice(0, 5).join(" | ");
      const suffix = stripped.prunedStubs.length > 5 ? ` … (+${stripped.prunedStubs.length - 5})` : "";
      return draft(
        "R2",
        [`Wycięcie niepotwierdzonych wniosków (R2) pozostawiło niedokończone elementy: ${samples}${suffix}`],
        article,
        cleanedHtml,
        {
          needsHumanCheck: true,
          removedInferences,
        }
      );
    }
  }

  if (cleanedHtml.replace(/<[^>]+>/g, "").trim().length === 0) {
    return draft("R2", ["Po wycięciu wniosków treść jest pusta"], article, cleanedHtml, { removedInferences });
  }

  if (inferences.length > 0) {
    const postStrip = validateTechnical(article);
    if (!postStrip.pass) {
      return draft("R2", postStrip.issues, article, cleanedHtml, {
        needsHumanCheck: true,
        removedInferences,
      });
    }
  }

  const externalAtoms = mergeExternalAtoms(atoms, article.external_refs).filter(
    (atom) => !coveredByResearch(atom.text, deps.researchBrief ?? [], sourceText)
  );
  let external: ExternalVerdict[] = [];
  let verifyStats: VerifyStats | undefined;

  if (externalAtoms.length > 0) {
    const factcheck = await verify(externalAtoms);
    if (factcheck.status === "error") {
      return draft("R3", [factcheck.error], article, cleanedHtml, {
        removedInferences,
        verify: factcheck.stats,
      });
    }

    external = reconcileVerdicts(externalAtoms, factcheck.result.results);
    verifyStats = factcheck.stats;

    const refuted = external.filter((item) => item.verdict === "refuted");
    const uncertain = external.filter((item) => item.verdict === "uncertain");
    if (refuted.length > 0 || uncertain.length > 0) {
      const issues = [
        ...refuted.map((item) => {
          const url = item.evidence_url ? ` (${item.evidence_url})` : "";
          return `refuted: ${item.claim}${url}`;
        }),
        ...uncertain.map((item) => `uncertain: ${item.claim}`),
      ];
      const repairIssues: RepairIssue[] = [
        ...refuted.map((item) => ({
          stage: "R3" as const,
          claim: item.claim,
          verdict: "refuted" as const,
          evidence_url: item.evidence_url,
          reason: item.reason,
        })),
        ...uncertain.map((item) => ({
          stage: "R3" as const,
          claim: item.claim,
          verdict: "uncertain" as const,
          evidence_url: item.evidence_url,
          reason: item.reason,
        })),
      ];

      return draft("R3", issues, article, cleanedHtml, {
        removedInferences,
        external,
        verify: verifyStats,
        repairIssues,
        needsHumanCheck: uncertain.length > 0,
      });
    }
  }

  return {
    status: "published",
    needsHumanCheck: false,
    stage: null,
    issues: [],
    repairIssues: [],
    cleanedHtml,
    removedInferences,
    external,
    verify: verifyStats,
    article,
  };
}

/**
 * Dowód inference: min. 20 znaków i realnie obecny w tekście źródłowym albo w ustalonym
 * fakcie z researchu (pierwsze 40 znaków) — dowód z researchu chroni atom przed wycięciem.
 */
function hasProof(atom: R2Atom, sourceText: string, researchFacts: ResearchFact[] = []): boolean {
  const evidence = atom.evidence.trim();
  if (evidence.length < 20 || evidence.split(/\s+/).length < 3) return false;
  const probe = evidence.slice(0, 40).toLowerCase();
  if (sourceText.toLowerCase().includes(probe)) return true;
  return researchFacts.some((fact) => fact.claim.toLowerCase().includes(probe));
}

/** Atomy external z R2 + deklaracje Redaktora (`external_refs[].type === "external"`), dedupe po treści. */
function mergeExternalAtoms(atoms: R2Atom[], refs: EditorOut["external_refs"] | undefined): R2Atom[] {
  const merged = atoms.filter((atom) => atom.type === "external");
  const seen = new Set(merged.map((atom) => normalizeClaim(atom.text)));

  for (const ref of refs ?? []) {
    if (ref.type !== "external") continue;
    const claim = ref.claim.trim();
    if (!claim || seen.has(normalizeClaim(claim))) continue;
    seen.add(normalizeClaim(claim));
    merged.push({ text: claim, type: "external", evidence: ref.source });
  }
  return merged;
}

/** Każdy atom external musi mieć werdykt; duplikaty rozstrzyga NAJGORSZY (refuted > uncertain > confirmed), confirmed bez URL = uncertain. */
function reconcileVerdicts(
  atoms: R2Atom[],
  results: Array<{
    claim: string;
    verdict: ExternalVerdict["verdict"];
    evidence_url: string;
    evidence_title?: string;
    reason?: VerifyReason;
  }>
): ExternalVerdict[] {
  return atoms.map((atom) => {
    const matches = results.filter((result) => normalizeClaim(result.claim) === normalizeClaim(atom.text));
    if (matches.length === 0) {
      return { claim: atom.text, verdict: "uncertain", evidence_url: "", reason: "no_evidence" };
    }

    if (matches.some((match) => match.verdict === "refuted")) {
      const match = matches.find((item) => item.verdict === "refuted");
      return { claim: atom.text, verdict: "refuted", evidence_url: firstEvidenceUrl(matches), reason: match?.reason ?? "refuted" };
    }
    if (matches.some((match) => match.verdict === "uncertain")) {
      const match = matches.find((item) => item.verdict === "uncertain");
      return { claim: atom.text, verdict: "uncertain", evidence_url: "", reason: match?.reason ?? "judge_uncertain" };
    }

    const url = firstEvidenceUrl(matches);
    if (!url) return { claim: atom.text, verdict: "uncertain", evidence_url: "", reason: "no_evidence" };
    const title = matches
      .map((match) => (typeof match.evidence_title === "string" ? match.evidence_title.trim() : ""))
      .find((value) => value.length > 0);
    return {
      claim: atom.text,
      verdict: "confirmed",
      evidence_url: url,
      reason: "confirmed",
      ...(title ? { evidence_title: title } : {}),
    };
  });
}

function firstEvidenceUrl(results: Array<{ evidence_url: string }>): string {
  return results.map((result) => result.evidence_url.trim()).find((url) => /^https?:\/\//i.test(url)) ?? "";
}

function normalizeClaim(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

async function runRegenerate(
  regenerate: (issues: string[], previousArticle: EditorOut) => Promise<EditorOut>,
  issues: string[],
  previousArticle: EditorOut
): Promise<{ ok: true; article: EditorOut } | { ok: false; error: string }> {
  try {
    return { ok: true, article: await regenerate(issues, previousArticle) };
  } catch (error) {
    return { ok: false, error: formatLlmError(error, "Redaktora") };
  }
}

async function safeR1(runR1: (article: EditorOut) => Promise<R1Decision>, article: EditorOut): Promise<R1Decision> {
  try {
    return await runR1(article);
  } catch (error) {
    return { pass: false, issues: [formatLlmError(error, "R1")] };
  }
}

function canRepair(outcome: ReviewOutcome): boolean {
  const issues = outcome.repairIssues ?? [];
  if (issues.length === 0) return false;

  if (outcome.stage === "R2") {
    return issues.every((issue) => issue.verdict === "inference_missed");
  }

  if (outcome.stage === "R3") {
    return issues.every(
      (issue) =>
        (issue.verdict === "refuted" || issue.verdict === "uncertain") &&
        issue.reason !== "search_error" &&
        issue.reason !== "max_atoms_cap"
    );
  }

  return false;
}

function mergeVerifyStats(a: VerifyStats | undefined, b: VerifyStats | undefined): VerifyStats | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    searches: a.searches + b.searches,
    serp: a.serp + b.serp,
    fetches: a.fetches + b.fetches,
    confirmed: a.confirmed + b.confirmed,
    refuted: a.refuted + b.refuted,
    uncertain: a.uncertain + b.uncertain,
  };
}

function withRepair(
  outcome: ReviewOutcome,
  repairAttempts: number,
  repaired: boolean,
  repairedClaims: string[],
  verify: VerifyStats | undefined
): ReviewOutcome {
  return { ...outcome, repairAttempts, repaired, repairedClaims, verify };
}

function draft(
  stage: "R1" | "R2" | "R3",
  issues: string[],
  article: EditorOut,
  cleanedHtml: string,
  extra: Partial<
    Pick<ReviewOutcome, "needsHumanCheck" | "removedInferences" | "external" | "verify" | "repairIssues">
  > = {}
): ReviewOutcome {
  return {
    status: "draft",
    needsHumanCheck: extra.needsHumanCheck ?? false,
    stage,
    issues,
    repairIssues: extra.repairIssues ?? [],
    cleanedHtml,
    removedInferences: extra.removedInferences ?? [],
    external: extra.external ?? [],
    verify: extra.verify,
    article,
  };
}

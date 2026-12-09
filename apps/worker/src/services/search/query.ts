const MAX_QUERY_LENGTH = 128;

const STOPWORDS = new Set([
  "oraz",
  "przez",
  "które",
  "który",
  "która",
  "dla",
  "jest",
  "jako",
  "nie",
  "się",
  "ale",
  "także",
  "ponadto",
  "that",
  "with",
  "from",
  "this",
  "have",
  "were",
  "will",
  "their",
  "about",
  "into",
  "more",
  "than",
]);

/** ALL-CAPS rzeczowniki pospolite, które nie są nazwami własnymi/akronimami. */
const ALL_CAPS_STOPLIST = new Set([
  "WZROST",
  "SPADEK",
  "DOTACJE",
  "RAPORT",
  "RYNEK",
  "ROLNICY",
  "DANE",
  "FIRMA",
  "SYSTEM",
  "TECHNOLOGIA",
  "PRODUKCJA",
  "KOSZTY",
  "ZYSK",
]);

/** Spójniki/przysłówki, które nie są encjami nawet gdy stoją na początku zdania. */
const INITIAL_STOPWORDS = new Set([
  "ponadto",
  "jednak",
  "według",
  "dlatego",
  "obecnie",
  "wówczas",
  "natomiast",
  "dodatkowo",
  "następnie",
  "jednocześnie",
  "również",
  "także",
  "zatem",
  "więc",
  "jednakże",
  "zarówno",
  "często",
  "zwykle",
  "z",
  "kolei",
]);

export interface ClaimEntities {
  quoted: string[];
  numeric: string[];
  proper: string[];
}

export interface ExtractClaimEntitiesOptions {
  /** Guardy bezpieczeństwa potrzebują nazw własnych także na początku zdania. */
  includeSentenceStart?: boolean;
}

/** Akronim/organizacja (NOAA, USDA, EDA, NIFA) — pojedyncza nazwa wystarcza za trafność. */
export function isAcronym(value: string): boolean {
  const letters = value.replace(/[^\p{L}]/gu, "");
  return letters.length >= 2 && letters.length <= 6 && letters === letters.toUpperCase();
}

/** Czy token jest stoplistowanym rzeczownikiem/spójnikiem (dla guardów encji). */
export function isStoplistedWord(value: string): boolean {
  return ALL_CAPS_STOPLIST.has(value.toUpperCase()) || INITIAL_STOPWORDS.has(value.toLowerCase());
}

/** Encje claimu: cytaty, liczby/lata i nazwy własne (domyślnie bez wyrazów na początku zdania). */
export function extractClaimEntities(
  claim: string,
  options: ExtractClaimEntitiesOptions = {}
): ClaimEntities {
  const quoted = [...claim.matchAll(/[„"]([^”"]{3,80})[”"]/g)]
    .map((match) => match[1] ?? "")
    .filter(Boolean);
  const quotedLower = quoted.map((item) => item.toLowerCase());

  const numeric = (
    claim.match(/\b(?:19|20)\d{2}\b|\b\d+(?:[.,]\d+)?\s?(?:%|mln|mld|USD|EUR|ha|tys\.?)?/gi) ?? []
  ).filter((value) => !quotedLower.some((item) => item.includes(value.toLowerCase())));

  const proper: string[] = [];
  for (const match of claim.matchAll(/\b[A-ZĄĆĘŁŃÓŚŹŻ][\p{L}\p{N}-]{2,}\b/gu)) {
    const value = match[0];
    if (ALL_CAPS_STOPLIST.has(value.toUpperCase())) continue;
    if (options.includeSentenceStart && INITIAL_STOPWORDS.has(value.toLowerCase())) continue;

    const before = claim.slice(0, match.index ?? 0);
    const sentenceStart = (match.index ?? 0) === 0 || /[.!?]\s*$|\n\s*$/.test(before);
    if (sentenceStart && !options.includeSentenceStart && !isAcronym(value)) continue;

    const lower = value.toLowerCase();
    if (quotedLower.some((item) => item.includes(lower))) continue;
    proper.push(value);
  }

  return {
    quoted,
    numeric: uniqueValues(numeric),
    proper: uniqueValues(proper),
  };
}

/** Zapytanie do wyszukiwania: encje/liczby/lata/nazwy własne + słowa kluczowe, cięte na granicy słowa. */
export function buildClaimQuery(claim: string): string {
  const entities = extractClaimEntities(claim);
  const quoted = entities.quoted[0];
  const quotedLower = quoted ? quoted.toLowerCase() : "";
  const words = claim
    .split(/\s+/)
    .map((word) => word.replace(/[^\p{L}\p{N}%]/gu, ""))
    .filter((word) => word.length > 4 && !STOPWORDS.has(word.toLowerCase()) && !quotedLower.includes(word.toLowerCase()));

  const parts = [...(quoted ? [`"${quoted}"`] : []), ...entities.numeric, ...entities.proper, ...words];
  const seen = new Set<string>();
  let query = "";

  for (const part of parts) {
    const key = part.toLowerCase();
    if (!part || seen.has(key)) continue;
    const candidate = query ? `${query} ${part}` : part;
    if (candidate.length > MAX_QUERY_LENGTH) continue;
    seen.add(key);
    query = candidate;
  }

  if (!query) query = claim.replace(/\s+/g, " ").slice(0, MAX_QUERY_LENGTH).trim();
  return query;
}

/**
 * Kwerenda weryfikacji R3: claim bywa historyczny, więc bez `after:YYYY`.
 * Priorytet: cytat → znormalizowane liczby/jednostki → nazwy własne → terminy EN → reszta słów.
 */
export function buildVerifyQuery(claim: string): string {
  const source = typeof claim === "string" ? claim : "";
  const entities = extractClaimEntities(source);
  const quoted = entities.quoted[0] ?? "";
  const quotedLower = quoted.toLowerCase();
  const normalizedSource = normalizeNumericUnits(source);
  const numeric = extractClaimEntities(normalizedSource)
    .numeric.map((value) => withFollowingUnitWord(value, normalizedSource))
    .filter((value) => value.toLowerCase() !== quotedLower);
  const proper = entities.proper.filter((value) => value.toLowerCase() !== quotedLower);
  const translated = translateTerms(source);

  const parts = [...(quoted ? [`"${quoted}"`] : []), ...numeric, ...proper, ...translated];
  const used = new Set(parts.map((part) => normalizeWord(part)));
  const rest = significantWords(source)
    .filter((word) => !used.has(word))
    .slice(0, parts.length > 0 ? 3 : 8);

  const seen = new Set<string>();
  let query = "";
  for (const part of [...parts, ...rest]) {
    const trimmed = part.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) continue;
    const candidate = query ? `${query} ${trimmed}` : trimmed;
    if (candidate.length > MAX_QUERY_LENGTH) continue;
    seen.add(key);
    query = candidate;
  }

  if (!query) query = buildClaimQuery(source);
  return query;
}

/** Polskie jednostki i separatory → forma EN (250 mln USD → 250 million USD, 3,5% → 3.5%). */
export function normalizeNumericUnits(text: string): string {
  const source = typeof text === "string" ? text : "";
  return source
    .replace(/(\d),(\d)/g, "$1.$2")
    .replace(/\bmln\b/gi, "million")
    .replace(/\bmld\b/gi, "billion")
    .replace(/\btys(?:\.(?!\w)|\b)/gi, "thousand");
}

/** Mały, deterministyczny słownik rdzeni PL→EN (domenowe terminy AgTech). */
const PL_EN_TERMS: Array<[RegExp, string]> = [
  [/przej|przeją|nabyci/i, "acquisition"],
  [/finansow|runda|inwestycj/i, "funding"],
  [/rozporządz|dyrektyw|regulacj/i, "regulation"],
  [/badani|raport/i, "study"],
  [/dotacj|grant/i, "grant"],
  [/wzrost/i, "growth"],
  [/spadek/i, "decline"],
  [/emisj/i, "emissions"],
  [/plon/i, "yield"],
  [/rolnictw/i, "agriculture"],
  [/dron/i, "drone"],
  [/autonomiczn/i, "autonomous"],
  [/satelit/i, "satellite"],
  [/biogaz/i, "biogas"],
  [/fotowoltaik|agrivolta/i, "agrivoltaics"],
  [/robot/i, "robotics"],
  [/oprogramow/i, "software"],
  [/czujnik|sensor/i, "sensor"],
  [/bakteri|mikrobi/i, "microbiome"],
  [/genety|crispr/i, "genetics"],
  [/nawodn|irygac|nawadnia/i, "irrigation"],
  [/nawoz|fertyl/i, "fertilizer"],
  [/pszenic|zboż/i, "wheat"],
  [/mlecz|krow/i, "dairy"],
  [/hodowl|zwierz/i, "livestock"],
  [/szkodnik/i, "pest"],
  [/chorob|patogen/i, "disease"],
  [/gleb/i, "soil"],
  [/klimat|dwutlenek/i, "climate"],
  [/magazyn|bateri|akumulator/i, "storage"],
  [/wodór|wodor/i, "hydrogen"],
  [/energetyk|energii/i, "energy"],
  [/precyzyjn/i, "precision"],
  [/gospodarstw/i, "farm"],
  [/technolog/i, "technology"],
];

/** „250” po normalizacji jednostek → „250 million” (liczba z jednostką to mocniejszy sygnał w query). */
function withFollowingUnitWord(value: string, claim: string): string {
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s+(million|billion|thousand)`, "i").exec(claim);
  return match ? `${trimmed} ${match[1]!.toLowerCase()}` : trimmed;
}

function translateTerms(claim: string): string[] {
  const terms: string[] = [];
  for (const [pattern, term] of PL_EN_TERMS) {
    if (pattern.test(claim) && !terms.includes(term)) terms.push(term);
  }
  return terms;
}

function normalizeWord(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function significantWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 4 && !STOPWORDS.has(word));
}

/** Rdzeń do porównania odmiany: pierwsze 6 znaków (akwakultury ≈ akwakulturze). */
export function stem(word: string): string {
  return word.slice(0, 6);
}

function uniqueValues(values: string[]): string[] {
  const map = new Map<string, string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed) map.set(trimmed.toLowerCase(), trimmed);
  }
  return [...map.values()];
}

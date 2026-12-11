import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pLimit from "p-limit";
import {
  MAX_LINKS_PER_SOURCE,
  ingestSource,
  type IngestionDeps,
  type IngestionResult,
  type SourceForIngestion,
} from "../services/ingestion.js";
import { scrapeArticle, type ScrapeOutcome, type ScraperDeps } from "../services/scraper.js";

export interface SeedSourceEntry {
  name: string;
  url: string;
  type: "rss" | "scraper";
  linkSelector: string | null;
  priority: number;
  language: string;
  fetchIntervalMinutes: number;
  isActive: boolean;
}

export interface ArticleCheckSample {
  url: string;
  status: "ok" | "rejected" | "error";
  charCount: number;
  detail: string;
}

export interface SourceCheckResult {
  entry: SeedSourceEntry;
  status: "pass" | "warn" | "fail";
  feedMs: number;
  links: number;
  latestDate: string | null;
  articles: ArticleCheckSample[];
  titles: string[];
  reason: string | null;
}

export interface SourceCheckReport {
  total: number;
  checked: number;
  skippedInactive: number;
  passed: number;
  warned: number;
  failed: number;
  duplicateUrls: string[];
  results: SourceCheckResult[];
}

export interface CheckSourcesDeps {
  ingest?: (source: SourceForIngestion, deps?: IngestionDeps) => Promise<IngestionResult>;
  scrape?: (url: string, deps?: ScraperDeps) => Promise<ScrapeOutcome>;
  now?: () => number;
}

export interface CheckSourcesOptions {
  sampleArticles?: number;
  maxFeedMs?: number;
  concurrency?: number;
  includeInactive?: boolean;
  showTitles?: boolean;
  deps?: CheckSourcesDeps;
}

const DEFAULT_SAMPLE_ARTICLES = 2;
const DEFAULT_MAX_FEED_MS = 8_000;
const DEFAULT_CONCURRENCY = 6;
const DEFAULT_SQL_PATH = "deploy/sql/seed-sources.sql";

/** Usuwa komentarze liniowe SQL (`-- ...`) bez naruszania literałów w apostrofach. */
function stripSqlLineComments(sql: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (inString) {
      out += ch;
      if (ch === "'" && next === "'") {
        out += next;
        i++;
      } else if (ch === "'") {
        inString = false;
      }
      continue;
    }
    if (ch === "'") {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      if (i < sql.length) out += "\n";
      continue;
    }
    out += ch;
  }
  if (inString) {
    throw new Error("Nieprawidłowy SQL: niezamknięty literał string (').");
  }
  return out;
}

/** Wyciąga krotki `( ... )` z sekcji VALUES z poszanowaniem apostrofów SQL (`''`). */
function extractValueTuples(sql: string): string[] {
  const cleaned = stripSqlLineComments(sql);
  const valuesMatch = /\bVALUES\b/i.exec(cleaned);
  if (!valuesMatch) {
    throw new Error("Nieprawidłowy SQL: brak sekcji VALUES w pliku ze źródłami.");
  }

  const tail = cleaned.slice(valuesMatch.index + valuesMatch[0].length);
  const tuples: string[] = [];
  let inString = false;
  let depth = 0;
  let start = -1;

  for (let i = 0; i < tail.length; i++) {
    const ch = tail[i]!;
    const next = tail[i + 1];
    if (inString) {
      if (ch === "'" && next === "'") {
        i++;
      } else if (ch === "'") {
        inString = false;
      }
      continue;
    }
    if (ch === "'") {
      inString = true;
      continue;
    }
    if (ch === "(") {
      if (depth === 0) start = i + 1;
      depth++;
      continue;
    }
    if (ch === ")") {
      if (depth === 0) {
        throw new Error("Nieprawidłowy SQL: nadmiarowy zamykający nawias ')' w sekcji VALUES.");
      }
      depth--;
      if (depth === 0 && start !== -1) {
        tuples.push(tail.slice(start, i));
        start = -1;
      }
      continue;
    }
    if (depth === 0 && /^(ON\s+CONFLICT|;)/i.test(tail.slice(i))) {
      break;
    }
  }
  if (inString) {
    throw new Error("Nieprawidłowy SQL: niezamknięty literał string (') w sekcji VALUES.");
  }
  if (depth !== 0) {
    throw new Error("Nieprawidłowy SQL: niezamknięty nawias '(' w sekcji VALUES.");
  }
  if (tuples.length === 0) {
    throw new Error("Nieprawidłowy SQL: brak wierszy źródeł w sekcji VALUES.");
  }
  return tuples;
}

function splitSqlFields(tuple: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inString = false;

  for (let i = 0; i < tuple.length; i++) {
    const ch = tuple[i]!;
    const next = tuple[i + 1];
    if (inString) {
      current += ch;
      if (ch === "'" && next === "'") {
        current += next;
        i++;
      } else if (ch === "'") {
        inString = false;
      }
      continue;
    }
    if (ch === "'") {
      inString = true;
      current += ch;
      continue;
    }
    if (ch === ",") {
      fields.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) fields.push(current.trim());
  return fields;
}

function unquoteSqlString(token: string, label: string): string {
  if (!token.startsWith("'") || !token.endsWith("'") || token.length < 2) {
    throw new Error(`Oczekiwano literału string dla ${label}, otrzymano: ${token}`);
  }
  return token.slice(1, -1).replace(/''/g, "'");
}

function parseOptionalSqlString(token: string, label: string): string | null {
  if (/^NULL$/i.test(token)) return null;
  return unquoteSqlString(token, label);
}

function parseSqlBoolean(token: string, label: string): boolean {
  if (/^true$/i.test(token)) return true;
  if (/^false$/i.test(token)) return false;
  throw new Error(`Oczekiwano boolean dla ${label}, otrzymano: ${token}`);
}

function parseSqlInteger(token: string, label: string, min: number, max?: number): number {
  if (!/^-?\d+$/.test(token)) {
    throw new Error(`Oczekiwano liczby całkowitej dla ${label}, otrzymano: ${token}`);
  }
  const value = Number.parseInt(token, 10);
  if (value < min || (max !== undefined && value > max)) {
    throw new Error(`Wartość ${label}=${value} poza zakresem (${min}..${max ?? "∞"})`);
  }
  return value;
}

/**
 * Parsuje wiersze z `INSERT INTO sources (...) VALUES ...` (format 8-kolumnowy F4 lub 5-kolumnowy legacy).
 */
export function parseSourcesSql(sql: string): SeedSourceEntry[] {
  const tuples = extractValueTuples(sql);
  const entries: SeedSourceEntry[] = [];

  for (const tuple of tuples) {
    const fields = splitSqlFields(tuple);
    if (fields.length !== 8 && fields.length !== 5) {
      throw new Error(`Nieoczekiwana liczba kolumn (${fields.length}) w wierszu: (${tuple})`);
    }

    const name = unquoteSqlString(fields[0]!, "name");
    const url = unquoteSqlString(fields[1]!, "url");
    const rawType = unquoteSqlString(fields[2]!, "type");
    if (rawType !== "rss" && rawType !== "scraper") {
      throw new Error(`Nieprawidłowy type='${rawType}' dla źródła ${name}`);
    }
    const linkSelector = parseOptionalSqlString(fields[3]!, "link_selector");

    if (fields.length === 5) {
      entries.push({
        name,
        url,
        type: rawType,
        linkSelector,
        priority: 5,
        language: "en",
        fetchIntervalMinutes: 360,
        isActive: parseSqlBoolean(fields[4]!, "is_active"),
      });
      continue;
    }

    entries.push({
      name,
      url,
      type: rawType,
      linkSelector,
      priority: parseSqlInteger(fields[4]!, "priority", 1, 10),
      language: unquoteSqlString(fields[5]!, "language"),
      fetchIntervalMinutes: parseSqlInteger(fields[6]!, "fetch_interval_minutes", 15),
      isActive: parseSqlBoolean(fields[7]!, "is_active"),
    });
  }

  return entries;
}

/** Weryfikuje pojedyncze źródło bezpośrednio silnikiem workera (100% direct fetch, bez ScrapingAnt). */
export async function checkSourceEntry(
  entry: SeedSourceEntry,
  options: { sampleArticles?: number; maxFeedMs?: number; deps?: CheckSourcesDeps } = {}
): Promise<SourceCheckResult> {
  const sampleArticles = options.sampleArticles ?? DEFAULT_SAMPLE_ARTICLES;
  const maxFeedMs = options.maxFeedMs ?? DEFAULT_MAX_FEED_MS;
  const ingest = options.deps?.ingest ?? ingestSource;
  const scrape = options.deps?.scrape ?? scrapeArticle;
  const now = options.deps?.now ?? Date.now;

  const source: SourceForIngestion = {
    id: `check-${entry.name}`,
    name: entry.name,
    url: entry.url,
    type: entry.type,
    link_selector: entry.linkSelector,
    priority: entry.priority,
    language: entry.language,
    fetch_interval_minutes: entry.fetchIntervalMinutes,
  };

  const maxLinks = Math.min(MAX_LINKS_PER_SOURCE, Math.max(5, sampleArticles));
  const startedAt = now();
  const ingested = await ingest(source, { maxLinks, providers: [] });
  const feedMs = Math.max(0, now() - startedAt);

  if (ingested.error || ingested.candidates.length === 0) {
    return {
      entry,
      status: "fail",
      feedMs,
      links: ingested.candidates.length,
      latestDate: null,
      articles: [],
      titles: [],
      reason: ingested.error ?? "Brak linków w źródle",
    };
  }

  const dates = ingested.candidates
    .map((candidate) => candidate.pubDate)
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .sort()
    .reverse();

  const samples = ingested.candidates.slice(0, Math.max(0, sampleArticles));
  const articles: ArticleCheckSample[] = [];
  for (const sample of samples) {
    const scraped = await scrape(sample.sourceUrl, { providers: [] });
    if (scraped.status === "ok") {
      articles.push({
        url: sample.sourceUrl,
        status: "ok",
        charCount: scraped.article.charCount,
        detail: "",
      });
    } else if (scraped.status === "rejected") {
      articles.push({
        url: sample.sourceUrl,
        status: "rejected",
        charCount: scraped.charCount,
        detail: scraped.reason,
      });
    } else {
      articles.push({
        url: sample.sourceUrl,
        status: "error",
        charCount: 0,
        detail: scraped.error,
      });
    }
  }

  const titles = ingested.candidates.map((candidate) => candidate.originalTitle);
  const badArticles = articles.filter((item) => item.status !== "ok");
  if (badArticles.length > 0) {
    return {
      entry,
      status: "fail",
      feedMs,
      links: ingested.candidates.length,
      latestDate: dates[0]?.slice(0, 10) ?? null,
      articles,
      titles,
      reason: badArticles.map((item) => `${item.status}(${item.charCount}): ${item.detail}`).join("; "),
    };
  }

  if (feedMs > maxFeedMs) {
    return {
      entry,
      status: "warn",
      feedMs,
      links: ingested.candidates.length,
      latestDate: dates[0]?.slice(0, 10) ?? null,
      articles,
      titles,
      reason: `Wolna odpowiedź feedu (${feedMs}ms > ${maxFeedMs}ms)`,
    };
  }

  return {
    entry,
    status: "pass",
    feedMs,
    links: ingested.candidates.length,
    latestDate: dates[0]?.slice(0, 10) ?? null,
    articles,
    titles,
    reason: null,
  };
}

export async function checkSourcesFromSql(
  sql: string,
  options: CheckSourcesOptions = {}
): Promise<SourceCheckReport> {
  const entries = parseSourcesSql(sql);
  const seen = new Set<string>();
  const duplicateUrls: string[] = [];
  for (const entry of entries) {
    const key = entry.url.trim().toLowerCase();
    if (seen.has(key)) duplicateUrls.push(entry.url);
    else seen.add(key);
  }

  const toCheck = options.includeInactive ? entries : entries.filter((entry) => entry.isActive);
  const skippedInactive = entries.length - toCheck.length;
  const limit = pLimit(Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY));

  const results = await Promise.all(
    toCheck.map((entry) =>
      limit(() =>
        checkSourceEntry(entry, {
          sampleArticles: options.sampleArticles,
          maxFeedMs: options.maxFeedMs,
          deps: options.deps,
        })
      )
    )
  );

  return {
    total: entries.length,
    checked: results.length,
    skippedInactive,
    passed: results.filter((item) => item.status === "pass").length,
    warned: results.filter((item) => item.status === "warn").length,
    failed: results.filter((item) => item.status === "fail").length,
    duplicateUrls,
    results,
  };
}

export function formatSourceCheckReport(report: SourceCheckReport, showTitles = false): string {
  const lines: string[] = [
    `=== CHECK SOURCES: ${report.passed}/${report.checked} PASS | ${report.warned} WARN | ${report.failed} FAIL (total=${report.total}, inactive_skipped=${report.skippedInactive}) ===`,
  ];

  if (report.duplicateUrls.length > 0) {
    lines.push("", "--- DUPLICATE URLS ---");
    for (const url of report.duplicateUrls) lines.push(`DUP  | ${url}`);
  }

  const fails = report.results.filter((item) => item.status === "fail");
  if (fails.length > 0) {
    lines.push("", "--- FAIL ---");
    for (const item of fails) {
      lines.push(
        `FAIL | ${item.entry.name} (${item.entry.language}, ${item.entry.type}) | ${item.feedMs}ms | ${item.entry.url} | ${item.reason}`
      );
    }
  }

  const warns = report.results.filter((item) => item.status === "warn");
  if (warns.length > 0) {
    lines.push("", "--- WARN ---");
    for (const item of warns) {
      lines.push(`WARN | ${item.entry.name} (${item.entry.language}) | ${item.feedMs}ms | ${item.reason}`);
    }
  }

  const passes = report.results.filter((item) => item.status === "pass");
  if (passes.length > 0) {
    lines.push("", "--- PASS ---");
    for (const item of passes) {
      const chars = item.articles.map((art) => art.charCount).join("/");
      lines.push(
        `PASS | ${item.entry.name.padEnd(42)} | ${item.entry.language.padEnd(2)} | p=${item.entry.priority} | ${String(item.feedMs).padStart(4)}ms | latest=${(item.latestDate ?? "none").padEnd(10)} | chars=${chars}`
      );
    }
  }

  if (showTitles) {
    lines.push("", "--- LATEST TITLES ---");
    for (const item of report.results) {
      if (item.titles.length === 0) continue;
      lines.push(`\n* ${item.entry.name} [${item.entry.language}, p=${item.entry.priority}]`);
      for (const title of item.titles) lines.push(`  - ${title}`);
    }
  }

  return lines.join("\n");
}

function parseCliInteger(flag: string, value: string | undefined, min: number, max?: number): number {
  if (value === undefined || value.startsWith("-")) {
    throw new Error(`Flaga ${flag} wymaga wartości liczbowej.`);
  }
  if (!/^\d+$/.test(value)) {
    throw new Error(`Nieprawidłowa wartość dla ${flag}: '${value}' (oczekiwano liczby całkowitej).`);
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || (max !== undefined && parsed > max)) {
    throw new Error(`Wartość ${flag}=${parsed} poza dozwolonym zakresem (${min}..${max ?? "∞"}).`);
  }
  return parsed;
}

export function parseCliArgs(argv: string[]): {
  sqlPath: string;
  options: CheckSourcesOptions;
} {
  let sqlPath = DEFAULT_SQL_PATH;
  let positionalSeen = false;
  const options: CheckSourcesOptions = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--titles") {
      options.showTitles = true;
    } else if (arg === "--include-inactive") {
      options.includeInactive = true;
    } else if (arg === "--articles") {
      options.sampleArticles = parseCliInteger(arg, argv[++i], 0, MAX_LINKS_PER_SOURCE);
    } else if (arg === "--max-ms") {
      options.maxFeedMs = parseCliInteger(arg, argv[++i], 1);
    } else if (arg === "--concurrency") {
      options.concurrency = parseCliInteger(arg, argv[++i], 1, 32);
    } else if (arg.startsWith("-")) {
      throw new Error(`Nieznana flaga CLI: ${arg}`);
    } else if (!positionalSeen) {
      sqlPath = arg;
      positionalSeen = true;
    } else {
      throw new Error(`Nieoczekiwany dodatkowy argument pozycyjny: ${arg}`);
    }
  }

  return { sqlPath, options };
}

async function runCli(argv: string[]): Promise<void> {
  const { sqlPath, options } = parseCliArgs(argv);
  const fullPath = resolve(sqlPath);
  const sql = await readFile(fullPath, "utf8");
  const report = await checkSourcesFromSql(sql, options);
  console.log(formatSourceCheckReport(report, options.showTitles));
  if (report.failed > 0 || report.duplicateUrls.length > 0) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

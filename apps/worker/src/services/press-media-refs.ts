import { prepareExternalUrl } from "../pipeline.js";
import { normalizeUrl } from "./ingestion.js";

export const PRESS_MEDIA_REF_KIND = "media" as const;
export const MAX_PRESS_MEDIA_EXTERNAL_REFS = 6;

const MAX_TITLE_LENGTH = 160;
const MAX_HOST_LENGTH = 80;
const TITLE_PREFIX = "Materiały prasowe: ";

const LEADING_PREFIX_RE =
  /^(?:(?:fot|foto)\.?(?=\s|[:\-–—/|]|$)|zdj[eę](?:cie|cia)(?=\s|[:\-–—/|]|$)|(?:materiały|materialy|mat\.?)\s+prasowe(?=\s|[:\-–—/|]|$))[\s:–—\-/|,]*/i;

const TRAILING_SUFFIX_RE =
  /(?:\s*\((?:materiały|materialy|mat\.?)\s+prasowe\)|\s*(?:[-–—|/,])\s*(?:materiały|materialy|mat\.?)\s+prasowe|\s*(?:[-–—|/,])\s*(?:pressroom|newsroom|press\s+room|media\s+room|biuro\s+prasowe))[\s:–—\-/|,]*$/i;

const GENERIC_LABEL_RE = /^(?:producent|producenta)$/i;

export interface PressMediaExternalRef {
  title: string;
  url: string;
  source: string;
  kind: typeof PRESS_MEDIA_REF_KIND;
}

export interface PressMediaCoverSource {
  sourcePageUrl: string | null | undefined;
  attribution: string | null | undefined;
}

export interface PressMediaInlineSource {
  source_page_url?: string | null;
  attribution?: string | null;
}

export interface ReconcilePressMediaExternalRefsInput {
  existingExternalRefs: unknown;
  primarySourceUrl: string | null | undefined;
  cover?: PressMediaCoverSource | null;
  inlineMediaMeta?: ReadonlyArray<PressMediaInlineSource> | null;
}

export interface ReconcilePressMediaExternalRefsResult {
  externalRefs: unknown[];
  count: number;
  added: number;
  removed: number;
}

function isMediaRefEntry(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).kind === PRESS_MEDIA_REF_KIND
  );
}

function cleanPlainText(value: string | null | undefined): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeHost(host: string): string {
  return cleanPlainText(host)
    .replace(/^www\./i, "")
    .toLowerCase()
    .slice(0, MAX_HOST_LENGTH);
}

function hostFromUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, "").toLowerCase().slice(0, MAX_HOST_LENGTH);
  } catch {
    return "";
  }
}

/**
 * Proste formatowanie tytułu źródła prasowego z `attribution` z fallbackiem na host bez `www.`.
 * Zawsze zwraca `Materiały prasowe: <label>` przycięte do 160 znaków.
 */
export function formatPressMediaRefTitle(attribution: string | null | undefined, host: string): string {
  let cleaned = cleanPlainText(attribution);

  for (let i = 0; i < 4 && cleaned.length > 0; i++) {
    const next = cleaned.replace(LEADING_PREFIX_RE, "").trim();
    if (next === cleaned) break;
    cleaned = next;
  }

  for (let i = 0; i < 4 && cleaned.length > 0; i++) {
    const next = cleaned.replace(TRAILING_SUFFIX_RE, "").trim();
    if (next === cleaned) break;
    cleaned = next;
  }

  cleaned = cleaned
    .replace(/^[\s:–—\-/|,]+/, "")
    .replace(/[\s:–—\-/|,]+$/, "")
    .replace(/\s+/g, " ")
    .trim();

  const fallbackHost = normalizeHost(host) || "źródło";
  const label = !cleaned || GENERIC_LABEL_RE.test(cleaned) ? fallbackHost : cleaned;
  return `${TITLE_PREFIX}${label}`.slice(0, MAX_TITLE_LENGTH);
}

/** Zlicza bieżące wpisy `kind: "media"` w `articles.external_refs` (używane m.in. w no-op). */
export function countPressMediaExternalRefs(existingExternalRefs: unknown): number {
  if (!Array.isArray(existingExternalRefs)) return 0;
  let count = 0;
  for (const entry of existingExternalRefs) {
    if (isMediaRefEntry(entry)) count += 1;
  }
  return count;
}

function preparePressMediaUrl(rawUrl: string | null | undefined) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const prepared = prepareExternalUrl(trimmed);
  if (!prepared) return null;
  const normalized = normalizeUrl(prepared.url, prepared.url);
  if (!normalized) return null;
  return { ...prepared, url: normalized };
}

/**
 * Bezstanowy full-reconcile źródeł prasowych (`kind: "media"`) w `articles.external_refs`.
 * Zachowuje w oryginalnej kolejności wszystkie wpisy z `kind !== "media"` (redakcyjne i ręczne),
 * przebudowuje wyłącznie wpisy `kind === "media"` z docelowego stanu okładki i `inlineMediaMeta`.
 */
export function reconcilePressMediaExternalRefs(
  input: ReconcilePressMediaExternalRefsInput
): ReconcilePressMediaExternalRefsResult {
  const existingList = Array.isArray(input.existingExternalRefs) ? input.existingExternalRefs : [];
  const preservedRefs: unknown[] = [];
  const previousMediaEntries: Record<string, unknown>[] = [];

  for (const entry of existingList) {
    if (isMediaRefEntry(entry)) {
      previousMediaEntries.push(entry);
    } else {
      preservedRefs.push(entry);
    }
  }

  const occupiedKeys = new Set<string>();
  const primary = preparePressMediaUrl(input.primarySourceUrl);
  if (primary) {
    occupiedKeys.add(primary.exactKey);
    occupiedKeys.add(primary.variantKey);
  }

  for (const entry of preservedRefs) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rawUrl = (entry as Record<string, unknown>).url;
    if (typeof rawUrl !== "string") continue;
    const prepared = preparePressMediaUrl(rawUrl);
    if (!prepared) continue;
    occupiedKeys.add(prepared.exactKey);
    occupiedKeys.add(prepared.variantKey);
  }

  const activeSources: Array<{ sourcePageUrl: string | null | undefined; attribution: string | null | undefined }> = [];
  if (input.cover?.sourcePageUrl) {
    activeSources.push({
      sourcePageUrl: input.cover.sourcePageUrl,
      attribution: input.cover.attribution,
    });
  }
  for (const inline of input.inlineMediaMeta ?? []) {
    if (!inline?.source_page_url) continue;
    activeSources.push({
      sourcePageUrl: inline.source_page_url,
      attribution: inline.attribution,
    });
  }

  const mediaRefs: PressMediaExternalRef[] = [];
  const newVariantKeys = new Set<string>();

  for (const source of activeSources) {
    if (mediaRefs.length >= MAX_PRESS_MEDIA_EXTERNAL_REFS) break;
    const prepared = preparePressMediaUrl(source.sourcePageUrl);
    if (!prepared) continue;
    if (occupiedKeys.has(prepared.exactKey) || occupiedKeys.has(prepared.variantKey)) continue;

    occupiedKeys.add(prepared.exactKey);
    occupiedKeys.add(prepared.variantKey);
    newVariantKeys.add(prepared.variantKey);

    const host = hostFromUrl(prepared.url);
    mediaRefs.push({
      title: formatPressMediaRefTitle(source.attribution, host),
      url: prepared.url,
      source: host,
      kind: PRESS_MEDIA_REF_KIND,
    });
  }

  const prevVariantKeys = new Set<string>();
  const matchedKeptKeys = new Set<string>();
  let removed = 0;

  for (const prev of previousMediaEntries) {
    const rawUrl = typeof prev.url === "string" ? prev.url : undefined;
    const prepared = preparePressMediaUrl(rawUrl);
    if (!prepared) {
      removed += 1;
      continue;
    }
    prevVariantKeys.add(prepared.variantKey);
    if (newVariantKeys.has(prepared.variantKey) && !matchedKeptKeys.has(prepared.variantKey)) {
      matchedKeptKeys.add(prepared.variantKey);
    } else {
      removed += 1;
    }
  }

  let added = 0;
  for (const key of newVariantKeys) {
    if (!prevVariantKeys.has(key)) added += 1;
  }

  return {
    externalRefs: [...preservedRefs, ...mediaRefs],
    count: mediaRefs.length,
    added,
    removed,
  };
}

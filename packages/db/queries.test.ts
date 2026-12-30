import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { QueryResult, QueryResultRow } from "pg";
import {
  MEDIA_STATUSES,
  batchCheckKnownUrls,
  checkUrlDuplicate,
  countPublishedLast24h,
  fetchActiveSources,
  fetchArticleForMediaAttach,
  fetchBlockedDueScheduledArticles,
  fetchHistoricalContext30d,
  fetchPendingMediaArticles,
  getCategoryId,
  insertArticle,
  insertRejected,
  linkArticleTags,
  listArticlesForMedia,
  listScheduledArticles,
  markSourceChecked,
  promoteDueScheduledArticles,
  recordSourceError,
  resolveArticleForMedia,
  scheduleArticle,
  syncTags,
  unscheduleArticle,
  updateArticleMedia,
  updateArticleMediaContent,
  type InlineMediaMetaEntry,
  type Queryable,
} from "./queries.js";

type Call = { sql: string; values?: unknown[] };

function makeDb(rows: QueryResultRow[] = []): { db: Queryable; calls: Call[] } {
  const calls: Call[] = [];
  const db: Queryable = {
    async query<R extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]): Promise<QueryResult<R>> {
      calls.push({ sql, values });
      return { rows: rows as R[], rowCount: rows.length, command: "", oid: 0, fields: [] };
    },
  };
  return { db, calls };
}

const EVIL = "'; DROP TABLE articles;--";

describe("queries: parametryzacja i kontrakt SQL", () => {
  it("fetchActiveSources: tylko aktywne źródła, z nazwą i selektorem", async () => {
    const { db, calls } = makeDb([{ id: "s1", name: "AgFunder", url: "https://x", type: "rss", link_selector: null }]);
    const rows = await fetchActiveSources(db);

    expect(rows).toHaveLength(1);
    expect(rows[0]?.name).toBe("AgFunder");
    expect(calls[0]?.sql).toContain("FROM sources");
    expect(calls[0]?.sql).toContain("is_active = true");
    expect(calls[0]?.sql).toContain("name");
    expect(calls[0]?.values).toBeUndefined();
  });

  it("checkUrlDuplicate: $1 i link trafia do values, nie do SQL", async () => {
    const { db, calls } = makeDb([{ found: 1 }]);
    const duplicate = await checkUrlDuplicate(db, EVIL);

    expect(duplicate).toBe(true);
    expect(calls[0]?.sql).toContain("FROM articles WHERE source_url = $1");
    expect(calls[0]?.sql).not.toContain("DROP TABLE");
    expect(calls[0]?.values).toEqual([EVIL]);
  });

  it("checkUrlDuplicate: brak wiersza = brak duplikatu", async () => {
    const { db } = makeDb([]);
    await expect(checkUrlDuplicate(db, "https://a.pl/x")).resolves.toBe(false);
  });

  it("fetchHistoricalContext30d: published/scheduled z okna 30 dni, ORDER BY + LIMIT $1", async () => {
    const { db, calls } = makeDb();
    await fetchHistoricalContext30d(db);

    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("status IN ('published', 'scheduled')");
    expect(sql).toContain("INTERVAL '30 days'");
    expect(sql).toContain("tech_summary");
    expect(sql).toContain("ORDER BY created_at DESC");
    expect(sql).toContain("LIMIT $1");
    expect(calls[0]?.values).toEqual([100]);
  });

  it("fetchHistoricalContext30d: limit klamrowany do 1..500 i zawsze jako $1", async () => {
    const explicit = makeDb();
    await fetchHistoricalContext30d(explicit.db, 25);
    expect(explicit.calls[0]?.values).toEqual([25]);

    const tooBig = makeDb();
    await fetchHistoricalContext30d(tooBig.db, 9999);
    expect(tooBig.calls[0]?.values).toEqual([500]);

    const tooSmall = makeDb();
    await fetchHistoricalContext30d(tooSmall.db, 0);
    expect(tooSmall.calls[0]?.values).toEqual([1]);

    const fractional = makeDb();
    await fetchHistoricalContext30d(fractional.db, 12.9);
    expect(fractional.calls[0]?.values).toEqual([12]);

    const notANumber = makeDb();
    await fetchHistoricalContext30d(notANumber.db, Number.NaN);
    expect(notANumber.calls[0]?.values).toEqual([100]);

    const infinite = makeDb();
    await fetchHistoricalContext30d(infinite.db, Number.POSITIVE_INFINITY);
    expect(infinite.calls[0]?.values).toEqual([100]);
  });

  it("insertRejected: powód w rejection_reason, nie w text_content", async () => {
    const { db, calls } = makeDb([{ id: "a1" }]);
    const id = await insertRejected(db, {
      title: "Krótki",
      sourceUrl: "https://a.pl/1",
      reason: "Tekst zbyt krótki (<800 znaków)",
      sourceId: null,
    });

    expect(id).toBe("a1");
    expect(calls[0]?.sql).toContain("rejection_reason");
    expect(calls[0]?.sql).not.toContain("text_content");
    expect(calls[0]?.sql).toContain("ON CONFLICT (source_url) DO NOTHING");
    expect(calls[0]?.values).toEqual(["Krótki", "https://a.pl/1", "Tekst zbyt krótki (<800 znaków)", null]);
  });

  it("getCategoryId: $1 po nazwie kategorii", async () => {
    const { db, calls } = makeDb([{ id: "c1" }]);
    await expect(getCategoryId(db, "Agroenergetyka")).resolves.toBe("c1");

    expect(calls[0]?.sql).toContain("FROM categories WHERE name = $1");
    expect(calls[0]?.values).toEqual(["Agroenergetyka"]);
  });

  it("insertArticle: status jako parametr, JSONB stringify, guard na rejected", async () => {
    const { db, calls } = makeDb([{ id: "a2" }]);
    const id = await insertArticle(db, {
      status: "published",
      sourceId: "s1",
      categoryId: "c1",
      title: "Tytuł",
      slug: "tytul",
      sourceUrl: "https://a.pl/2",
      imageUrl: "https://media.kombain.pl/articles/tytul.webp",
      textHtml: "<p>Treść</p>",
      tldr: ["a", "b", "c"],
      techSummary: { podmiot: "X", technologia: "Y", cel_wdrozenia: "Z" },
    });

    expect(id).toBe("a2");
    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("ON CONFLICT (source_url) DO UPDATE");
    expect(sql).toContain("WHERE articles.status <> 'rejected'");
    expect(sql).toContain("published_at");
    expect(calls[0]?.values?.[2]).toBe("published");
    expect(calls[0]?.values?.[8]).toBe(JSON.stringify(["a", "b", "c"]));
    expect(calls[0]?.values?.[11]).toBe(false);
  });

  it("syncTags: lowercase + dedupe po slug, ON CONFLICT (slug)", async () => {
    const { db, calls } = makeDb([{ id: "t1", name: "drony", slug: "drony" }]);
    const tags = await syncTags(db, [
      { name: "Drony", slug: "DRONY" },
      { name: " drony ", slug: "drony" },
      { name: "RTK", slug: "rtk" },
    ]);

    expect(tags).toHaveLength(2);
    expect(tags[0]).toEqual({ id: "t1", name: "drony", slug: "drony" });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.sql).toContain("ON CONFLICT (slug) DO UPDATE");
    expect(calls[0]?.values).toEqual(["drony", "drony"]);
    expect(calls[1]?.values).toEqual(["rtk", "rtk"]);
  });

  it("linkArticleTags: ON CONFLICT po parze (article_id, tag_id), oba id w values", async () => {
    const { db, calls } = makeDb();
    await linkArticleTags(db, "a1", "t1");

    expect(calls[0]?.sql).toContain("ON CONFLICT (article_id, tag_id) DO NOTHING");
    expect(calls[0]?.values).toEqual(["a1", "t1"]);
  });

  it("fetchActiveSources: nowe kolumny F4 i kolejność (last_checked_at, priority, name)", async () => {
    const { db, calls } = makeDb([
      {
        id: "s1",
        name: "AgFunder",
        url: "https://x",
        type: "rss",
        link_selector: null,
        priority: 9,
        language: "en",
        consecutive_errors: 0,
        last_error: null,
        fetch_interval_minutes: 360,
        last_checked_at: null,
      },
    ]);
    const rows = await fetchActiveSources(db);

    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("priority");
    expect(sql).toContain("language");
    expect(sql).toContain("consecutive_errors");
    expect(sql).toContain("last_error");
    expect(sql).toContain("fetch_interval_minutes");
    expect(sql).toContain("ORDER BY last_checked_at ASC NULLS FIRST, priority DESC, name ASC");
    expect(rows[0]?.priority).toBe(9);
    expect(calls[0]?.values).toBeUndefined();
  });

  it("markSourceChecked: zeruje consecutive_errors i last_error, tylko dla $1", async () => {
    const { db, calls } = makeDb();
    await markSourceChecked(db, "s1");

    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("last_checked_at = NOW()");
    expect(sql).toContain("consecutive_errors = 0");
    expect(sql).toContain("last_error = NULL");
    expect(sql).toContain("WHERE id = $1");
    expect(calls[0]?.values).toEqual(["s1"]);
  });

  it("recordSourceError: bez autoPauseAfter przekazuje NULL (brak pauzy)", async () => {
    const { db, calls } = makeDb([{ consecutive_errors: 1, is_active: true }]);
    const state = await recordSourceError(db, "s1", "HTTP 429");

    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("consecutive_errors = consecutive_errors + 1");
    expect(sql).toContain("$2");
    expect(sql).toContain("$3::int IS NOT NULL");
    expect(sql).toContain("RETURNING consecutive_errors, is_active");
    expect(calls[0]?.values).toEqual(["s1", "HTTP 429", null]);
    expect(state).toEqual({ consecutive_errors: 1, is_active: true });
  });

  it("recordSourceError: autoPauseAfter klamrowany do liczby całkowitej >= 1", async () => {
    const cases: Array<[number, number | null]> = [
      [3, 3],
      [0, 1],
      [-5, 1],
      [2.9, 2],
      [Number.NaN, null],
      [Number.POSITIVE_INFINITY, null],
    ];
    for (const [input, expected] of cases) {
      const { db, calls } = makeDb([]);
      await recordSourceError(db, "s1", "boom", { autoPauseAfter: input });
      expect(calls[0]?.values?.[2]).toBe(expected);
    }
  });

  it("recordSourceError: brak źródła zwraca null (nie rzuca)", async () => {
    const { db } = makeDb([]);
    await expect(recordSourceError(db, "nie-ma", "boom")).resolves.toBeNull();
  });

  it("recordSourceError: redaguje sekrety z query stringa i przycina do 2000 znaków", async () => {
    const { db, calls } = makeDb([]);
    await recordSourceError(
      db,
      "s1",
      "fetch failed: https://api.scrapingant.com/v2/general?url=https://a.pl&x-api-key=SEKRET1&api_key=SEKRET2&apikey=SEKRET3&access_token=SEKRET4&token=SEKRET5&key=SEKRET6"
    );

    const message = String(calls[0]?.values?.[1] ?? "");
    for (const secret of ["SEKRET1", "SEKRET2", "SEKRET3", "SEKRET4", "SEKRET5", "SEKRET6"]) {
      expect(message).not.toContain(secret);
    }
    expect(message).toContain("x-api-key=***");
    expect(message).toContain("api_key=***");
    expect(message).toContain("key=***");
    expect(message).toContain("url=https://a.pl");

    const long = makeDb([]);
    await recordSourceError(long.db, "s1", "x".repeat(5000));
    expect(String(long.calls[0]?.values?.[1] ?? "")).toHaveLength(2000);
  });

  it("recordSourceError: redaguje Basic Auth w URL i nagłówki Authorization / x-api-key bez false-positive", async () => {
    const { db, calls } = makeDb([]);
    await recordSourceError(
      db,
      "s1",
      [
        "url1=https://user:tajneHaslo@feed.example/rss?api_key=K2",
        "url2=https://:samToken@feed.example/atom",
        "Authorization: Bearer sk-secret-bearer",
        "Authorization: Basic dXNlcjpwYXNz",
        "authorization: key fal-key-123",
        "x-api-key: ant-secret-456",
        "x-goog-api-key: AIzaSecret789",
        'json={"Authorization":"Bearer json-bearer","x-api-key":"json-key"}',
        "safe=https://example.com:8080?email=admin@example.com",
      ].join(" | ")
    );

    const message = String(calls[0]?.values?.[1] ?? "");
    for (const secret of [
      "tajneHaslo",
      "K2",
      "samToken",
      "sk-secret-bearer",
      "dXNlcjpwYXNz",
      "fal-key-123",
      "ant-secret-456",
      "AIzaSecret789",
      "json-bearer",
      "json-key",
    ]) {
      expect(message).not.toContain(secret);
    }
    expect(message).toContain("https://***:***@feed.example/rss?api_key=***");
    expect(message).toContain("https://***:***@feed.example/atom");
    expect(message).toContain("safe=https://example.com:8080?email=admin@example.com");
  });

  it("checkUrlDuplicate: domyślnie blokuje też draft (ochrona kosztów crona)", async () => {
    const { db, calls } = makeDb([{ found: 1 }]);
    await expect(checkUrlDuplicate(db, "https://a.pl/draft")).resolves.toBe(true);

    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("FROM articles WHERE source_url = $1 LIMIT 1");
    expect(sql).not.toContain("published");
    expect(calls[0]?.values).toEqual(["https://a.pl/draft"]);
  });

  it("checkUrlDuplicate: allowDraftRetry pomija draft, zostawia published/rejected/scheduled", async () => {
    const { db, calls } = makeDb([{ found: 1 }]);
    const duplicate = await checkUrlDuplicate(db, "https://a.pl/draft", { allowDraftRetry: true });

    expect(duplicate).toBe(true);
    expect(calls[0]?.sql).toContain("status IN ('published', 'rejected', 'scheduled')");
    expect(calls[0]?.values).toEqual(["https://a.pl/draft"]);
  });

  it("batchCheckKnownUrls: pusta tablica nie odpytuje bazy", async () => {
    const { db, calls } = makeDb();
    const known = await batchCheckKnownUrls(db, []);

    expect(known.size).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("batchCheckKnownUrls: deduplikuje URL-e i używa ANY($1::text[])", async () => {
    const { db, calls } = makeDb([{ source_url: "https://a.pl/1" }]);
    const known = await batchCheckKnownUrls(db, ["https://a.pl/1", "https://a.pl/1", "https://a.pl/2"]);

    expect(known).toEqual(new Set(["https://a.pl/1"]));
    expect(calls[0]?.sql).toContain("WHERE source_url = ANY($1::text[])");
    expect(calls[0]?.values).toEqual([["https://a.pl/1", "https://a.pl/2"]]);
  });

  it("batchCheckKnownUrls: includeDrafts=false zawęża do published/rejected/scheduled", async () => {
    const { db, calls } = makeDb([{ source_url: "https://a.pl/pub" }]);
    const known = await batchCheckKnownUrls(db, ["https://a.pl/pub", "https://a.pl/draft"], { includeDrafts: false });

    expect(known).toEqual(new Set(["https://a.pl/pub"]));
    expect(calls[0]?.sql).toContain("AND status IN ('published', 'rejected', 'scheduled')");
    expect(calls[0]?.values).toEqual([["https://a.pl/pub", "https://a.pl/draft"]]);
  });

  it("countPublishedLast24h: COUNT(*)::int z okna 24h po published_at <= NOW()", async () => {
    const { db, calls } = makeDb([{ count: 3 }]);
    await expect(countPublishedLast24h(db)).resolves.toBe(3);

    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("COUNT(*)::int AS count");
    expect(sql).toContain("status = 'published'");
    expect(sql).toContain("published_at >= NOW() - INTERVAL '24 hours'");
    expect(sql).toContain("published_at <= NOW()");
    expect(calls[0]?.values).toBeUndefined();
  });

  it("countPublishedLast24h: brak wiersza daje 0", async () => {
    const { db } = makeDb([]);
    await expect(countPublishedLast24h(db)).resolves.toBe(0);
  });

  it("insertArticle: externalRefs jako $13::jsonb na końcu parametrów (indeks 12)", async () => {
    const { db, calls } = makeDb([{ id: "a3" }]);
    const externalRefs = [{ url: "https://a.pl/inne", title: "Inne źródło" }];
    await insertArticle(db, {
      status: "published",
      sourceId: "s1",
      categoryId: "c1",
      title: "Tytuł",
      slug: "tytul",
      sourceUrl: "https://a.pl/3",
      tldr: ["a"],
      techSummary: { podmiot: "P", technologia: "T", cel_wdrozenia: "C" },
      externalRefs,
    });

    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("external_refs");
    expect(sql).toContain("$13::jsonb");
    expect(sql).toContain("external_refs = EXCLUDED.external_refs");
    expect(sql).toContain("image_attribution = EXCLUDED.image_attribution");
    expect(sql).toContain("image_source_url = EXCLUDED.image_source_url");
    expect(sql).toContain("media_status = EXCLUDED.media_status");
    const values = calls[0]?.values ?? [];
    expect(values).toHaveLength(16);
    expect(values[12]).toBe(JSON.stringify(externalRefs));
    expect(values[13]).toBeNull();
    expect(values[14]).toBeNull();
    expect(values[15]).toBeNull();
    expect(values[2]).toBe("published");
    expect(values[11]).toBe(false);
  });

  it("insertArticle: przekazuje imageAttribution, imageSourceUrl i mediaStatus jako $14..$16", async () => {
    const { db, calls } = makeDb([{ id: "a5" }]);
    await insertArticle(db, {
      status: "draft",
      sourceId: "s1",
      categoryId: "c1",
      title: "Nowy ciągnik",
      slug: "nowy-ciagnik",
      sourceUrl: "https://a.pl/5",
      imageAttribution: "Fot. Producent / Pressroom",
      imageSourceUrl: "https://press.example/ciagnik",
      mediaStatus: "pending_media",
    });

    const values = calls[0]?.values ?? [];
    expect(values).toHaveLength(16);
    expect(values[13]).toBe("Fot. Producent / Pressroom");
    expect(values[14]).toBe("https://press.example/ciagnik");
    expect(values[15]).toBe("pending_media");
    expect(MEDIA_STATUSES).toEqual(["pending_media", "ready", "ai", "default"]);
  });

  it("insertArticle: brak externalRefs i pól mediów zapisuje NULL (nie znika z VALUES)", async () => {
    const { db, calls } = makeDb([{ id: "a4" }]);
    await insertArticle(db, {
      status: "draft",
      sourceId: null,
      categoryId: "c1",
      title: "Tytuł",
      slug: "tytul-2",
      sourceUrl: "https://a.pl/4",
    });

    expect(calls[0]?.values?.[12]).toBeNull();
    expect(calls[0]?.values?.[13]).toBeNull();
    expect(calls[0]?.values?.[14]).toBeNull();
    expect(calls[0]?.values?.[15]).toBeNull();
  });

  it("fetchPendingMediaArticles: filtruje draft + pending_media, JOIN categories, klamruje limit 1..50", async () => {
    const { db, calls } = makeDb([
      {
        id: "a1",
        title: "Ciągnik X",
        slug: "ciagnik-x",
        source_url: "https://a.pl/x",
        tech_summary: { podmiot: "X", technologia: "Y", cel_wdrozenia: "Z" },
        created_at: new Date("2026-12-25T10:00:00Z"),
        category_name: "Inteligentne Maszyny i Drony",
      },
    ]);
    const rows = await fetchPendingMediaArticles(db);

    expect(rows).toHaveLength(1);
    expect(rows[0]?.category_name).toBe("Inteligentne Maszyny i Drony");
    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("LEFT JOIN categories c ON c.id = a.category_id");
    expect(sql).toContain("a.status = 'draft' AND a.media_status = 'pending_media'");
    expect(sql).toContain("ORDER BY a.created_at DESC");
    expect(sql).toContain("LIMIT $1");
    expect(calls[0]?.values).toEqual([20]);

    const cases: Array<[number, number]> = [
      [1, 1],
      [0, 1],
      [-5, 1],
      [35.8, 35],
      [999, 50],
      [Number.NaN, 20],
      [Number.POSITIVE_INFINITY, 20],
    ];
    for (const [input, expected] of cases) {
      const mock = makeDb();
      await fetchPendingMediaArticles(mock.db, input);
      expect(mock.calls[0]?.values).toEqual([expected]);
    }
  });

  it("fetchArticleForMediaAttach: pobiera rekord po $1 z kategorią albo zwraca null", async () => {
    const row = {
      id: "a1",
      slug: "ciagnik-x",
      title: "Ciągnik X",
      source_url: "https://a.pl/x",
      status: "draft",
      media_status: "pending_media",
      needs_human_check: true,
      tech_summary: null,
      category_id: "c1",
      category_name: "Inteligentne Maszyny i Drony",
    };
    const found = makeDb([row]);
    await expect(fetchArticleForMediaAttach(found.db, EVIL)).resolves.toEqual(row);
    const sql = found.calls[0]?.sql ?? "";
    expect(sql).toContain("LEFT JOIN categories c ON c.id = a.category_id");
    expect(sql).toContain("WHERE a.id = $1");
    expect(sql).not.toContain("DROP TABLE");
    expect(found.calls[0]?.values).toEqual([EVIL]);

    const missing = makeDb([]);
    await expect(fetchArticleForMediaAttach(missing.db, "brak")).resolves.toBeNull();
  });

  it("updateArticleMedia: bez publish=true nie rusza status, published_at ani needs_human_check", async () => {
    const updatedRow = {
      id: "a1",
      slug: "ciagnik-x",
      status: "draft",
      image_url: "https://media.kombain.pl/articles/ciagnik-x-12345678.webp",
      image_attribution: "Fot. Producent",
      image_source_url: "https://press.example/p1",
      media_status: "ready",
      needs_human_check: true,
      published_at: null,
    };
    const { db, calls } = makeDb([updatedRow]);
    const res = await updateArticleMedia(db, {
      articleId: "a1",
      imageUrl: updatedRow.image_url,
      imageAttribution: updatedRow.image_attribution,
      imageSourceUrl: updatedRow.image_source_url,
      mediaStatus: "ready",
    });

    expect(res).toEqual(updatedRow);
    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("SET image_url = $2");
    expect(sql).toContain("image_attribution = $3");
    expect(sql).toContain("image_source_url = $4");
    expect(sql).toContain("media_status = $5");
    expect(sql).toContain("external_refs = CASE WHEN $6::boolean THEN $7::jsonb ELSE external_refs END");
    expect(sql).not.toContain("status = 'published'");
    expect(sql).not.toContain("published_at = CASE");
    expect(sql).not.toContain("needs_human_check = false");
    expect(calls[0]?.values).toEqual([
      "a1",
      updatedRow.image_url,
      updatedRow.image_attribution,
      updatedRow.image_source_url,
      "ready",
      false,
      null,
    ]);
  });

  it("updateArticleMedia: z publish=true publikuje, zachowuje published_at przez COALESCE i zeruje needs_human_check", async () => {
    const updatedRow = {
      id: "a1",
      slug: "ciagnik-x",
      status: "published",
      image_url: "https://media.kombain.pl/articles/ciagnik-x-12345678.webp",
      image_attribution: "Fot. Producent",
      image_source_url: "https://press.example/p1",
      media_status: "ready",
      needs_human_check: false,
      published_at: new Date("2026-12-25T12:00:00Z"),
    };
    const { db, calls } = makeDb([updatedRow]);
    const res = await updateArticleMedia(db, {
      articleId: "a1",
      imageUrl: updatedRow.image_url,
      imageAttribution: updatedRow.image_attribution,
      imageSourceUrl: updatedRow.image_source_url,
      mediaStatus: "ready",
      publish: true,
    });

    expect(res).toEqual(updatedRow);
    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("status = 'published'");
    expect(sql).toContain("CASE WHEN published_at IS NOT NULL AND published_at <= NOW() THEN published_at ELSE NOW() END");
    expect(sql).toContain("needs_human_check = false");
    expect(calls[0]?.values).toEqual([
      "a1",
      updatedRow.image_url,
      updatedRow.image_attribution,
      updatedRow.image_source_url,
      "ready",
      false,
      null,
    ]);

    const withRefs = makeDb([updatedRow]);
    const mediaRefs = [
      {
        title: "Materiały prasowe: Producent",
        url: "https://press.example/p1",
        source: "press.example",
        kind: "media",
      },
    ];
    await updateArticleMedia(withRefs.db, {
      articleId: "a1",
      imageUrl: updatedRow.image_url,
      imageAttribution: updatedRow.image_attribution,
      imageSourceUrl: updatedRow.image_source_url,
      mediaStatus: "ready",
      externalRefs: mediaRefs,
    });
    expect(withRefs.calls[0]?.values).toEqual([
      "a1",
      updatedRow.image_url,
      updatedRow.image_attribution,
      updatedRow.image_source_url,
      "ready",
      true,
      JSON.stringify(mediaRefs),
    ]);

    const clearToNull = makeDb([updatedRow]);
    await updateArticleMedia(clearToNull.db, {
      articleId: "a1",
      imageUrl: null,
      imageAttribution: null,
      imageSourceUrl: null,
      mediaStatus: "ai",
      externalRefs: null,
    });
    expect(clearToNull.calls[0]?.values?.[5]).toBe(true);
    expect(clearToNull.calls[0]?.values?.[6]).toBeNull();

    const missing = makeDb([]);
    await expect(
      updateArticleMedia(missing.db, {
        articleId: "brak",
        imageUrl: null,
        imageAttribution: null,
        imageSourceUrl: null,
        mediaStatus: "ai",
        publish: true,
      })
    ).resolves.toBeNull();
  });

  it("listArticlesForMedia: parametryzuje status/search/limit (1..50), konwertuje article_no z string na number", async () => {
    const { db, calls } = makeDb([
      {
        id: "11111111-1111-1111-1111-111111111111",
        article_no: "42",
        slug: "robot-polowy",
        title: "Robot polowy 100%",
        status: "published",
        media_status: "ready",
        needs_human_check: false,
        image_url: "https://media.kombain.pl/articles/robot-polowy-abcd1234.webp",
        image_attribution: "Fot. Producent",
        text_content: "<p>Treść</p>",
        category_name: "Inteligentne Maszyny i Drony",
        category_slug: "inteligentne-maszyny-i-drony",
        published_at: new Date("2026-12-25T10:00:00Z"),
        created_at: new Date("2026-12-25T09:00:00Z"),
      },
    ]);

    const rows = await listArticlesForMedia(db, {
      status: "published",
      limit: 999,
      search: "100%_test",
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]?.article_no).toBe(42);
    expect(typeof rows[0]?.article_no).toBe("number");
    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("a.status IN ('published', 'draft', 'scheduled')");
    expect(sql).toContain("ORDER BY COALESCE(a.published_at, a.created_at) DESC, a.article_no DESC, a.id DESC");
    expect(sql).toContain("LIMIT $3");
    expect(calls[0]?.values).toEqual(["published", "%100\\%\\_test%", 50]);

    const schedMock = makeDb([]);
    await listArticlesForMedia(schedMock.db, { status: "scheduled" });
    expect(schedMock.calls[0]?.values).toEqual(["scheduled", null, 20]);

    const defMock = makeDb([]);
    await listArticlesForMedia(defMock.db);
    expect(defMock.calls[0]?.values).toEqual(["all", null, 20]);

    const lowMock = makeDb([]);
    await listArticlesForMedia(lowMock.db, { limit: -5 });
    expect(lowMock.calls[0]?.values).toEqual(["all", null, 1]);
  });

  it("resolveArticleForMedia: obsługuje UUID, #article_no, prefiks (jednoznaczny i ambiguous), slug i invalid", async () => {
    const sampleRow = {
      id: "a1b2c3d4-1111-2222-3333-444455556666",
      article_no: "14",
      slug: "fendt-e107",
      title: "Fendt e107",
      source_url: "https://example.com/fendt",
      status: "draft",
      media_status: "pending_media",
      needs_human_check: true,
      image_url: null,
      image_attribution: null,
      image_source_url: null,
      inline_media_meta: [],
      external_refs: [{ title: "Raport", url: "https://example.com/raport", source: "example.com", kind: "research" }],
      text_content: "<p>Opis</p>",
      tech_summary: null,
      category_id: "c1",
      category_name: "Inteligentne Maszyny i Drony",
      category_slug: "inteligentne-maszyny-i-drony",
      published_at: null,
      created_at: new Date("2026-12-25T10:00:00Z"),
    };

    // 1. Invalid inputs (bez uderzania do DB)
    for (const bad of ["", "   ", "#0", "#abc", "0", "two words"]) {
      const m = makeDb([sampleRow]);
      const res = await resolveArticleForMedia(m.db, bad);
      expect(res).toEqual({ ok: false, reason: "invalid" });
      expect(m.calls).toHaveLength(0);
    }

    // 2. Pełny UUID
    const byUuid = makeDb([sampleRow]);
    const resUuid = await resolveArticleForMedia(byUuid.db, "A1B2C3D4-1111-2222-3333-444455556666");
    expect(resUuid.ok).toBe(true);
    if (resUuid.ok) {
      expect(resUuid.article.article_no).toBe(14);
      expect(resUuid.article.external_refs).toEqual(sampleRow.external_refs);
    }
    expect(byUuid.calls[0]?.sql).toContain("a.external_refs");
    expect(byUuid.calls[0]?.sql).toContain("WHERE a.id = $1::uuid LIMIT 1");

    // 3. #14
    const byHashNo = makeDb([sampleRow]);
    const resHashNo = await resolveArticleForMedia(byHashNo.db, "#14");
    expect(resHashNo.ok).toBe(true);
    expect(byHashNo.calls[0]?.sql).toContain("WHERE a.article_no = $1::bigint LIMIT 1");
    expect(byHashNo.calls[0]?.values).toEqual(["14"]);

    // 4. Prefiks UUID niejednoznaczny (LIMIT 2)
    const byAmbiguous = makeDb([
      sampleRow,
      { ...sampleRow, id: "a1b2c3d4-9999-2222-3333-444455556666", article_no: "15", slug: "fendt-2", title: "Fendt 2" },
    ]);
    const resAmb = await resolveArticleForMedia(byAmbiguous.db, "a1b2c3d4");
    expect(resAmb).toEqual({
      ok: false,
      reason: "ambiguous",
      matches: [
        { id: sampleRow.id, article_no: 14, slug: "fendt-e107", title: "Fendt e107" },
        { id: "a1b2c3d4-9999-2222-3333-444455556666", article_no: 15, slug: "fendt-2", title: "Fendt 2" },
      ],
    });
    expect(byAmbiguous.calls[0]?.sql).toContain("WHERE a.id::text LIKE $1");
    expect(byAmbiguous.calls[0]?.sql).toContain("LIMIT 2");

    // 5. Slug
    const bySlug = makeDb([sampleRow]);
    const resSlug = await resolveArticleForMedia(bySlug.db, "fendt-e107");
    expect(resSlug.ok).toBe(true);
    expect(bySlug.calls[0]?.sql).toContain("WHERE a.slug = $1 LIMIT 1");
  });

  it("updateArticleMediaContent: niezależne flagi aktualizacji, status <> 'rejected' i COALESCE published_at", async () => {
    const meta: InlineMediaMetaEntry[] = [
      {
        r2_key: "articles/x-inline-1-abcd1234.webp",
        url: "https://media.kombain.pl/articles/x-inline-1-abcd1234.webp",
        attribution: "Fot. Producent",
        source_page_url: "https://press.example/x",
        attached_at: "2026-12-25T10:00:00.000Z",
      },
    ];
    const { db, calls } = makeDb([
      {
        id: "a1",
        article_no: "7",
        slug: "x",
        status: "draft",
        image_url: "https://media.kombain.pl/articles/x.webp",
        image_attribution: null,
        image_source_url: null,
        media_status: "ai",
        inline_media_meta: meta,
        text_content: "<p>Nowy</p>",
        needs_human_check: true,
        published_at: null,
      },
    ]);

    const res = await updateArticleMediaContent(db, {
      articleId: "a1",
      textContent: "<p>Nowy</p>",
      inlineMediaMeta: meta,
    });

    expect(res?.article_no).toBe(7);
    expect(res?.inline_media_meta).toEqual(meta);
    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("external_refs = CASE WHEN $14::boolean THEN $15::jsonb ELSE external_refs END");
    expect(sql).toContain("WHERE id = $1 AND status <> 'rejected'");
    expect(sql).toContain("CASE WHEN published_at IS NOT NULL AND published_at <= NOW() THEN published_at ELSE NOW() END");
    expect(calls[0]?.values).toEqual([
      "a1",
      false,
      null,
      false,
      null,
      false,
      null,
      false,
      null,
      true,
      "<p>Nowy</p>",
      true,
      JSON.stringify(meta),
      false,
      null,
      false,
    ]);

    const refs = [
      { title: "Materiały prasowe: Producent", url: "https://press.example/x", source: "press.example", kind: "media" },
    ];
    const withRefs = makeDb([
      {
        id: "a1",
        article_no: "7",
        slug: "x",
        status: "draft",
        image_url: "https://media.kombain.pl/articles/x.webp",
        image_attribution: null,
        image_source_url: null,
        media_status: "ready",
        inline_media_meta: meta,
        text_content: "<p>Nowy</p>",
        needs_human_check: true,
        published_at: null,
      },
    ]);
    await updateArticleMediaContent(withRefs.db, {
      articleId: "a1",
      externalRefs: refs,
      publish: true,
    });
    expect(withRefs.calls[0]?.values?.[13]).toBe(true);
    expect(withRefs.calls[0]?.values?.[14]).toBe(JSON.stringify(refs));
    expect(withRefs.calls[0]?.values?.[15]).toBe(true);

    const nullRefs = makeDb([]);
    await updateArticleMediaContent(nullRefs.db, {
      articleId: "a1",
      externalRefs: null,
    });
    expect(nullRefs.calls[0]?.values?.[13]).toBe(true);
    expect(nullRefs.calls[0]?.values?.[14]).toBeNull();
  });

  it("scheduleArticle: parametryzuje UPDATE, wymusza warunki kompletności i nie używa updated_at", async () => {
    const publishAt = new Date("2027-01-10T08:00:00.000Z");
    const row = {
      id: "a1",
      article_no: "12",
      slug: "planowany",
      title: "Planowany",
      status: "scheduled",
      category_slug: "agroenergetyka",
      media_status: "ai",
      needs_human_check: false,
      published_at: publishAt,
    };
    const { db, calls } = makeDb([row]);
    const res = await scheduleArticle(db, EVIL, publishAt);

    expect(res?.article_no).toBe(12);
    expect(res?.status).toBe("scheduled");
    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("SET status = 'scheduled'");
    expect(sql).toContain("published_at = $2::timestamptz");
    expect(sql).toContain("status IN ('draft', 'scheduled')");
    expect(sql).toContain("slug IS NOT NULL");
    expect(sql).toContain("btrim(slug) <> ''");
    expect(sql).toContain("category_id IS NOT NULL");
    expect(sql).toContain("COALESCE(media_status, 'ready') <> 'pending_media'");
    expect(sql).toContain("needs_human_check = false");
    expect(sql).not.toContain("updated_at");
    expect(sql).not.toContain("DROP TABLE");
    expect(calls[0]?.values).toEqual([EVIL, "2027-01-10T08:00:00.000Z"]);
  });

  it("unscheduleArticle: cofa tylko scheduled do draft z published_at = NULL", async () => {
    const { db, calls } = makeDb([]);
    await expect(unscheduleArticle(db, EVIL)).resolves.toBeNull();
    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("SET status = 'draft'");
    expect(sql).toContain("published_at = NULL");
    expect(sql).toContain("WHERE id = $1");
    expect(sql).toContain("AND status = 'scheduled'");
    expect(sql).not.toContain("updated_at");
    expect(calls[0]?.values).toEqual([EVIL]);
  });

  it("listScheduledArticles: filtruje scheduled, sortuje published_at ASC, id ASC i klamruje limit 1..100", async () => {
    const { db, calls } = makeDb([
      {
        id: "a1",
        article_no: "9",
        slug: "s1",
        title: "S1",
        category_slug: "agroenergetyka",
        media_status: "ready",
        needs_human_check: false,
        published_at: new Date("2027-01-01T10:00:00.000Z"),
      },
    ]);
    const rows = await listScheduledArticles(db, 999);
    expect(rows[0]?.article_no).toBe(9);
    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("WHERE a.status = 'scheduled'");
    expect(sql).toContain("ORDER BY a.published_at ASC, a.id ASC");
    expect(sql).toContain("LIMIT $1");
    expect(calls[0]?.values).toEqual([100]);

    const low = makeDb();
    await listScheduledArticles(low.db, 0);
    expect(low.calls[0]?.values).toEqual([1]);

    const def = makeDb();
    await listScheduledArticles(def.db);
    expect(def.calls[0]?.values).toEqual([50]);
  });

  it("promoteDueScheduledArticles: atomowo promuje due + kompletne i zwraca pola pod purge/alert", async () => {
    const { db, calls } = makeDb([
      {
        id: "a2",
        article_no: "15",
        slug: "gotowy",
        title: "Gotowy",
        category_slug: "agroenergetyka",
        published_at: new Date("2026-12-29T10:00:00.000Z"),
      },
    ]);
    const rows = await promoteDueScheduledArticles(db);
    expect(rows[0]?.article_no).toBe(15);
    expect(rows[0]?.category_slug).toBe("agroenergetyka");
    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("SET status = 'published'");
    expect(sql).toContain("status = 'scheduled'");
    expect(sql).toContain("published_at IS NOT NULL");
    expect(sql).toContain("published_at <= NOW()");
    expect(sql).toContain("COALESCE(media_status, 'ready') <> 'pending_media'");
    expect(sql).toContain("needs_human_check = false");
    expect(sql).not.toContain("updated_at");
    expect(calls[0]?.values).toBeUndefined();
  });

  it("fetchBlockedDueScheduledArticles: zwraca przeterminowane niekompletne z missing_reasons", async () => {
    const { db, calls } = makeDb([
      {
        id: "a3",
        article_no: "16",
        slug: "   ",
        title: "Blokowany",
        category_id: null,
        category_slug: null,
        media_status: "pending_media",
        needs_human_check: true,
        published_at: new Date("2026-12-29T09:00:00.000Z"),
      },
    ]);
    const rows = await fetchBlockedDueScheduledArticles(db);
    expect(rows[0]?.article_no).toBe(16);
    expect(rows[0]?.missing_reasons).toEqual([
      "slug",
      "category_id",
      "pending_media",
      "needs_human_check",
    ]);
    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("a.status = 'scheduled'");
    expect(sql).toContain("a.published_at IS NOT NULL");
    expect(sql).toContain("a.published_at <= NOW()");
    expect(calls[0]?.values).toBeUndefined();
  });

  it("źródło queries.ts nie zawiera interpolacji SQL", () => {
    const source = readFileSync(new URL("./queries.ts", import.meta.url), "utf8");
    expect(source).not.toContain("{{");
    expect(source).not.toContain("${");
  });
});

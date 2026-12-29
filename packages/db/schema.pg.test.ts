import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import {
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
} from "./queries.js";
import {
  countNewCandidates,
  expireStaleCandidates,
  fetchClusterCandidates,
  fetchNewCandidates,
  fetchRecentClusters,
  fetchTopScoredCandidates,
  pruneTerminalCandidates,
  requeueCandidateWithCategory,
  resetStaleProcessingCandidates,
  saveCandidateScores,
  updateCandidateStatus,
  upsertCandidates,
} from "./candidates.js";
import { createPool, withTransaction } from "./index.js";
import { clearFailure, getFailure, pruneExpiredFailures, recordFailure, shouldSkipFailure } from "./failures.js";
import { rejectArticle, saveArticle } from "./persist.js";
import type { Pool } from "pg";

const connectionString = process.env.TEST_DATABASE_URL;
const describePg = connectionString ? describe : describe.skip;

const BASE = {
  status: "published" as const,
  sourceId: null,
  categoryId: "",
  title: "Test",
  slug: "test",
  imageUrl: null,
  textHtml: "<p>Treść</p>",
  tldr: ["a", "b", "c"],
  techSummary: { podmiot: "P", technologia: "T", cel_wdrozenia: "C" },
};

describePg("PG: schema + 8 zapytań (integracja)", () => {
  let db: Client;
  let txPool: Pool;
  let categoryId: string;

  beforeAll(async () => {
    txPool = createPool(connectionString);
    db = new Client({ connectionString });
    await db.connect();
    const schema = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
    await db.query(schema);
    const { rows } = await db.query<{ id: string }>("SELECT id FROM categories WHERE slug = 'agroenergetyka'");
    categoryId = rows[0]!.id;
  });

  afterAll(async () => {
    await db.end();
    await txPool.end();
  });

  beforeEach(async () => {
    await db.query(
      "TRUNCATE article_tags, articles, tags, sources, article_failures, candidates RESTART IDENTITY CASCADE"
    );
    const { rows } = await db.query<{ id: string }>("SELECT id FROM categories WHERE slug = 'agroenergetyka'");
    categoryId = rows[0]!.id;
  });

  async function insertSource(name: string, type: "rss" | "scraper" = "rss", active = true): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO sources (name, url, type, link_selector, is_active) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [name, `https://example.com/${name}`, type, type === "scraper" ? "article a" : null, active]
    );
    return rows[0]!.id;
  }

  it("seed: 6 kategorii ze słownika Bramkarza", async () => {
    const { rows } = await db.query<{ name: string; slug: string }>("SELECT name, slug FROM categories ORDER BY name");
    expect(rows).toHaveLength(6);
    expect(rows.map((r) => r.name)).toEqual([
      "Agroenergetyka",
      "AI i Automatyzacja",
      "Biotechnologia i Nauka",
      "Biznes AgTech i Prawo",
      "Inteligentne Maszyny i Drony",
      "Rolnictwo Precyzyjne",
    ]);
  });

  it("seed jest idempotentny (re-run nie duplikuje)", async () => {
    await db.query(
      `INSERT INTO categories (name, slug, description) VALUES ('Agroenergetyka', 'agroenergetyka', 'x')
       ON CONFLICT (slug) DO NOTHING`
    );
    const { rows } = await db.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM categories");
    expect(rows[0]!.count).toBe("6");
  });

  it("CHECK status: tylko published/rejected/draft/scheduled", async () => {
    await expect(
      db.query(
        `INSERT INTO articles (status, title, source_url) VALUES ('garbage', 'T', 'https://a.pl/bad')`
      )
    ).rejects.toMatchObject({ code: "23514", constraint: "articles_status_check" });
    await expect(
      db.query(
        `INSERT INTO articles (status, title, source_url) VALUES ('scheduled', 'T', 'https://a.pl/sched-no-cat')`
      )
    ).rejects.toMatchObject({ code: "23514", constraint: "chk_articles_category" });
  });

  it("CHECK category: published bez kategorii odrzucony", async () => {
    await expect(
      db.query(
        `INSERT INTO articles (status, title, source_url) VALUES ('published', 'T', 'https://a.pl/no-cat')`
      )
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("CHECK category: rejected bez kategorii dozwolony", async () => {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO articles (status, title, source_url, rejection_reason)
       VALUES ('rejected', 'T', 'https://a.pl/rejected-ok', 'Tekst zbyt krótki') RETURNING id`
    );
    expect(rows[0]!.id).toBeTruthy();
  });

  it("insertRejected zapisuje powód, RETURING id i nie dubluje po source_url", async () => {
    const id = await insertRejected(db, {
      title: "Krótki",
      sourceUrl: "https://a.pl/short",
      reason: "Tekst zbyt krótki (<800 znaków)",
      sourceId: null,
    });
    const again = await insertRejected(db, {
      title: "Krótki",
      sourceUrl: "https://a.pl/short",
      reason: "Tekst zbyt krótki (<800 znaków)",
      sourceId: null,
    });

    expect(id).toBeTruthy();
    expect(again).toBeNull();
    const { rows } = await db.query<{ status: string; rejection_reason: string; text_content: string | null }>(
      "SELECT status, rejection_reason, text_content FROM articles WHERE id = $1",
      [id]
    );
    expect(rows[0]!.status).toBe("rejected");
    expect(rows[0]!.rejection_reason).toBe("Tekst zbyt krótki (<800 znaków)");
    expect(rows[0]!.text_content).toBeNull();
  });

  it("insertArticle: published ustawia published_at i needs_human_check=false", async () => {
    const id = await insertArticle(db, {
      ...BASE,
      categoryId,
      title: "Drony RTK",
      slug: "drony-rtk",
      sourceUrl: "https://a.pl/drony-rtk",
    });

    const { rows } = await db.query<{ status: string; published_at: Date | null; needs_human_check: boolean; tldr: unknown }>(
      "SELECT status, published_at, needs_human_check, tldr FROM articles WHERE id = $1",
      [id]
    );
    expect(rows[0]!.status).toBe("published");
    expect(rows[0]!.published_at).toBeInstanceOf(Date);
    expect(rows[0]!.needs_human_check).toBe(false);
    expect(rows[0]!.tldr).toEqual(["a", "b", "c"]);
  });

  it("insertArticle: retry published aktualizuje ten sam wiersz (ON CONFLICT)", async () => {
    const first = await insertArticle(db, {
      ...BASE,
      categoryId,
      title: "Wersja 1",
      slug: "wersja-1",
      sourceUrl: "https://a.pl/retry",
    });
    const second = await insertArticle(db, {
      ...BASE,
      categoryId,
      title: "Wersja 2",
      slug: "wersja-2",
      sourceUrl: "https://a.pl/retry",
    });

    expect(second).toBe(first);
    const { rows } = await db.query<{ count: string; title: string; slug: string }>(
      "SELECT COUNT(*)::text AS count, MIN(title) AS title, MIN(slug) AS slug FROM articles WHERE source_url = 'https://a.pl/retry'"
    );
    expect(rows[0]!.count).toBe("1");
  });

  it("insertArticle: draft → published przechodzi, ustawia published_at", async () => {
    const draftId = await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Szkic",
      slug: "szkic",
      sourceUrl: "https://a.pl/draft-to-pub",
      needsHumanCheck: true,
    });
    const publishedId = await insertArticle(db, {
      ...BASE,
      status: "published",
      categoryId,
      title: "Publikacja",
      slug: "publikacja",
      sourceUrl: "https://a.pl/draft-to-pub",
    });

    expect(publishedId).toBe(draftId);
    const { rows } = await db.query<{ status: string; published_at: Date | null; needs_human_check: boolean }>(
      "SELECT status, published_at, needs_human_check FROM articles WHERE id = $1",
      [draftId]
    );
    expect(rows[0]!.status).toBe("published");
    expect(rows[0]!.published_at).toBeInstanceOf(Date);
    expect(rows[0]!.needs_human_check).toBe(false);
  });

  it("insertArticle: rejected blokuje retry (nie wskrzesza wiersza)", async () => {
    const rejectedId = await insertRejected(db, {
      title: "Odrzucony",
      sourceUrl: "https://a.pl/rejected-retry",
      reason: "is_relevant=false",
      sourceId: null,
    });
    const attempt = await insertArticle(db, {
      ...BASE,
      categoryId,
      title: "Próba publikacji",
      slug: "proba",
      sourceUrl: "https://a.pl/rejected-retry",
    });

    expect(attempt).toBeNull();
    const { rows } = await db.query<{ status: string; title: string }>(
      "SELECT status, title FROM articles WHERE id = $1",
      [rejectedId]
    );
    expect(rows[0]!.status).toBe("rejected");
    expect(rows[0]!.title).toBe("Odrzucony");
  });

  it("getCategoryId: istniejąca i nieistniejąca kategoria", async () => {
    await expect(getCategoryId(db, "Agroenergetyka")).resolves.toBe(categoryId);
    await expect(getCategoryId(db, "Nie ma takiej")).resolves.toBeNull();
  });

  it("syncTags: idempotentny, lowercase, PL bez dubli", async () => {
    const first = await syncTags(db, [
      { name: "Drony", slug: "drony" },
      { name: "Rolnictwo Precyzyjne", slug: "rolnictwo-precyzyjne" },
    ]);
    const second = await syncTags(db, [
      { name: "DRONY", slug: "DRONY" },
      { name: "rolnictwo precyzyjne", slug: "rolnictwo-precyzyjne" },
    ]);

    expect(second.map((t) => t.id)).toEqual(first.map((t) => t.id));
    const { rows } = await db.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM tags");
    expect(rows[0]!.count).toBe("2");
    expect(first.map((t) => t.name)).toContain("rolnictwo precyzyjne");
  });

  it("linkArticleTags: idempotentny po parze (article_id, tag_id)", async () => {
    const articleId = await insertArticle(db, {
      ...BASE,
      categoryId,
      title: "Z tagami",
      slug: "z-tagami",
      sourceUrl: "https://a.pl/tags",
    });
    const [tag] = await syncTags(db, [{ name: "drony", slug: "drony" }]);

    await linkArticleTags(db, articleId!, tag!.id);
    await linkArticleTags(db, articleId!, tag!.id);

    const { rows } = await db.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM article_tags WHERE article_id = $1",
      [articleId]
    );
    expect(rows[0]!.count).toBe("1");
  });

  it("article_tags: duplikat pary rzuca 23505, wiersz ma UUID id", async () => {
    const articleId = await insertArticle(db, {
      ...BASE,
      categoryId,
      title: "Para",
      slug: "para",
      sourceUrl: "https://a.pl/para",
    });
    const [tag] = await syncTags(db, [{ name: "rtk", slug: "rtk" }]);

    await linkArticleTags(db, articleId!, tag!.id);

    await expect(
      db.query("INSERT INTO article_tags (article_id, tag_id) VALUES ($1, $2)", [articleId, tag!.id])
    ).rejects.toMatchObject({ code: "23505" });

    const { rows } = await db.query<{ id: string }>("SELECT id FROM article_tags WHERE article_id = $1", [articleId]);
    expect(rows[0]!.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("fetchHistoricalContext30d: tylko published z 30 dni", async () => {
    await insertArticle(db, {
      ...BASE,
      categoryId,
      title: "Świeży",
      slug: "swiezy",
      sourceUrl: "https://a.pl/fresh",
    });
    await insertArticle(db, {
      ...BASE,
      categoryId,
      title: "Stary",
      slug: "stary",
      sourceUrl: "https://a.pl/old",
    });
    await db.query("UPDATE articles SET created_at = NOW() - INTERVAL '40 days' WHERE slug = 'stary'");
    await insertRejected(db, {
      title: "Odrzucony",
      sourceUrl: "https://a.pl/rejected-ctx",
      reason: "x",
      sourceId: null,
    });

    const rows = await fetchHistoricalContext30d(db as never);
    const titles = rows.map((r) => r.title);
    expect(titles).toContain("Świeży");
    expect(titles).not.toContain("Stary");
    expect(titles).not.toContain("Odrzucony");
  });

  it("fetchHistoricalContext30d: ORDER BY created_at DESC + LIMIT $1", async () => {
    for (let i = 1; i <= 3; i++) {
      await insertArticle(db, {
        ...BASE,
        categoryId,
        title: `Kontekst ${i}`,
        slug: `kontekst-${i}`,
        sourceUrl: `https://a.pl/kontekst-${i}`,
      });
      await db.query("UPDATE articles SET created_at = NOW() - INTERVAL '1 day' * $1 WHERE slug = $2", [
        10 - i,
        `kontekst-${i}`,
      ]);
    }

    const all = await fetchHistoricalContext30d(db as never);
    expect(all.map((row) => row.title)).toEqual(["Kontekst 3", "Kontekst 2", "Kontekst 1"]);

    const limited = await fetchHistoricalContext30d(db as never, 2);
    expect(limited.map((row) => row.title)).toEqual(["Kontekst 3", "Kontekst 2"]);
  });

  it("fetchActiveSources: pomija nieaktywne, zwraca name i selector", async () => {
    await insertSource("aktywne-rss", "rss", true);
    await insertSource("nieaktywne-rss", "rss", false);
    await insertSource("aktywne-scraper", "scraper", true);

    const rows = await fetchActiveSources(db as never);
    const names = rows.map((r) => r.name);
    expect(names).toEqual(["aktywne-rss", "aktywne-scraper"]);
    expect(rows.find((r) => r.name === "aktywne-scraper")?.link_selector).toBe("article a");
  });

  it("checkUrlDuplicate: wykrywa rejected (dedup blokuje ponowienie)", async () => {
    await insertRejected(db, {
      title: "Odrzucony",
      sourceUrl: "https://a.pl/dup-rejected",
      reason: "x",
      sourceId: null,
    });
    await expect(checkUrlDuplicate(db, "https://a.pl/dup-rejected")).resolves.toBe(true);
    await expect(checkUrlDuplicate(db, "https://a.pl/nie-ma")).resolves.toBe(false);
  });

  it("slug UNIQUE: kolizja slug rzuca 23505", async () => {
    await insertArticle(db, {
      ...BASE,
      categoryId,
      title: "Pierwszy",
      slug: "kolizja",
      sourceUrl: "https://a.pl/kolizja-1",
    });
    await expect(
      insertArticle(db, {
        ...BASE,
        categoryId,
        title: "Drugi",
        slug: "kolizja",
        sourceUrl: "https://a.pl/kolizja-2",
      })
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("withTransaction: rollback nie zostawia wiersza", async () => {
    await expect(
      withTransaction(txPool, async (client) => {
        await client.query(
          `INSERT INTO articles (status, title, source_url, category_id) VALUES ('published', 'TX', 'https://a.pl/tx-rollback', $1)`,
          [categoryId]
        );
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");

    const { rows } = await db.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM articles WHERE source_url = 'https://a.pl/tx-rollback'"
    );
    expect(rows[0]!.count).toBe("0");
  });

  it("withTransaction: commit utrwala i zwraca wynik", async () => {
    const result = await withTransaction(txPool, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO articles (status, title, source_url, category_id) VALUES ('published', 'TX', 'https://a.pl/tx-commit', $1) RETURNING id`,
        [categoryId]
      );
      return rows[0]!.id;
    });

    const { rows } = await db.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM articles WHERE id = $1",
      [result]
    );
    expect(rows[0]!.count).toBe("1");
  });

  it("seed-sources.sql: 31 źródeł RSS (30 aktywnych + 1 wyciszone) i re-run bez dubli", async () => {
    const seed = readFileSync(new URL("../../deploy/sql/seed-sources.sql", import.meta.url), "utf8");

    await db.query(seed);
    await db.query(seed);

    const { rows } = await db.query<{
      name: string;
      type: string;
      priority: number;
      language: string;
      fetch_interval_minutes: number;
      is_active: boolean;
    }>("SELECT name, type, priority, language, fetch_interval_minutes, is_active FROM sources ORDER BY name");

    expect(rows).toHaveLength(31);
    expect(rows.every((r) => r.type === "rss")).toBe(true);
    expect(rows.every((r) => r.priority >= 1 && r.priority <= 10)).toBe(true);
    expect(rows.every((r) => r.language.length >= 2 && r.fetch_interval_minutes >= 15)).toBe(true);

    const active = rows.filter((r) => r.is_active);
    const inactive = rows.filter((r) => !r.is_active);
    expect(active).toHaveLength(30);
    expect(inactive.map((r) => r.name)).toEqual(["AgFunderNews"]);
    expect(rows.some((r) => r.name === "Future Farming" && r.priority === 9)).toBe(true);
    expect(rows.some((r) => r.name === "Global AgTech Initiative" && r.priority === 9)).toBe(true);
    expect(rows.some((r) => r.name === "Agricolus" && r.language === "it")).toBe(true);
  });

  it("seed nie nadpisuje ręcznie wyłączonego źródła", async () => {
    const seed = readFileSync(new URL("../../deploy/sql/seed-sources.sql", import.meta.url), "utf8");

    await db.query(seed);
    await db.query("UPDATE sources SET is_active = false WHERE name = 'Future Farming'");
    await db.query(seed);

    const { rows } = await db.query<{ is_active: boolean; total: string }>(
      "SELECT is_active, (SELECT COUNT(*)::text FROM sources) AS total FROM sources WHERE name = 'Future Farming'"
    );
    expect(rows[0]!.is_active).toBe(false);
    expect(rows[0]!.total).toBe("31");
  });

  it("saveArticle: published z tagami, obrazem i published_at", async () => {
    const result = await saveArticle(txPool, {
      status: "published",
      sourceId: null,
      sourceUrl: "https://a.pl/persist-pub",
      categoryName: "Agroenergetyka",
      title: "Agri-PV w praktyce",
      contentHtml: "<p>Treść</p>",
      tldr: ["a", "b", "c"],
      techSummary: { podmiot: "P", technologia: "T", cel_wdrozenia: "C" },
      imageUrl: "https://media.kombain.pl/articles/agri-pv.webp",
      tags: ["Agri-PV", "agri-pv", "OZE"],
    });

    expect(result).toMatchObject({ status: "published", slug: "agri-pv-w-praktyce" });
    if (result.status !== "published") return;

    const { rows } = await db.query<{
      status: string;
      published_at: Date | null;
      category_id: string;
      image_url: string;
      count: string;
    }>(
      `SELECT a.status, a.published_at, a.category_id, a.image_url,
              (SELECT COUNT(*)::text FROM article_tags t WHERE t.article_id = a.id) AS count
       FROM articles a WHERE a.id = $1`,
      [result.articleId]
    );
    expect(rows[0]!.status).toBe("published");
    expect(rows[0]!.published_at).toBeInstanceOf(Date);
    expect(rows[0]!.category_id).toBe(categoryId);
    expect(rows[0]!.image_url).toContain("media.kombain.pl");
    expect(rows[0]!.count).toBe("2");
  });

  it("saveArticle: draft ma needs_human_check i brak published_at", async () => {
    const result = await saveArticle(txPool, {
      status: "draft",
      sourceId: null,
      sourceUrl: "https://a.pl/persist-draft",
      categoryName: "Agroenergetyka",
      title: "Szkic",
      contentHtml: "<p>Treść</p>",
      needsHumanCheck: true,
    });

    expect(result.status).toBe("draft");
    if (result.status !== "draft") return;

    const { rows } = await db.query<{ published_at: Date | null; needs_human_check: boolean; status: string }>(
      "SELECT published_at, needs_human_check, status FROM articles WHERE id = $1",
      [result.articleId]
    );
    expect(rows[0]).toMatchObject({ published_at: null, needs_human_check: true, status: "draft" });
  });

  it("saveArticle: kolizja sluga → 4-znakowy suffix, oba wiersze zostają", async () => {
    const first = await saveArticle(txPool, {
      status: "published",
      sourceId: null,
      sourceUrl: "https://a.pl/slug-1",
      categoryName: "Agroenergetyka",
      title: "Ten sam tytuł",
      contentHtml: "<p>A</p>",
    });
    const second = await saveArticle(txPool, {
      status: "published",
      sourceId: null,
      sourceUrl: "https://a.pl/slug-2",
      categoryName: "Agroenergetyka",
      title: "Ten sam tytuł",
      contentHtml: "<p>B</p>",
    });

    expect(first.status).toBe("published");
    expect(second.status).toBe("published");
    if (second.status !== "published") return;
    expect(second.slug).toMatch(/^ten-sam-tytul-[a-z0-9]{4}$/);

    const { rows } = await db.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM articles");
    expect(rows[0]!.count).toBe("2");
  });

  it("saveArticle: kategoria spoza enuma → blocked, bez wiersza", async () => {
    const result = await saveArticle(txPool, {
      status: "published",
      sourceId: null,
      sourceUrl: "https://a.pl/bad-category",
      categoryName: "Rolnictwo",
      title: "Zła kategoria",
      contentHtml: "<p>A</p>",
    });

    expect(result.status).toBe("blocked");
    if (result.status === "blocked") expect(result.reason).toContain("Rolnictwo");

    const { rows } = await db.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM articles");
    expect(rows[0]!.count).toBe("0");
  });

  it("saveArticle: rejected blokuje retry (dropped, stary wiersz nietknięty)", async () => {
    await rejectArticle(txPool, {
      title: "Odrzucony",
      sourceUrl: "https://a.pl/persist-rejected",
      reason: "is_relevant=false",
      sourceId: null,
    });
    const result = await saveArticle(txPool, {
      status: "published",
      sourceId: null,
      sourceUrl: "https://a.pl/persist-rejected",
      categoryName: "Agroenergetyka",
      title: "Próba",
      contentHtml: "<p>A</p>",
    });

    expect(result.status).toBe("dropped");
    const { rows } = await db.query<{ status: string; title: string }>(
      "SELECT status, title FROM articles WHERE source_url = 'https://a.pl/persist-rejected'"
    );
    expect(rows[0]).toMatchObject({ status: "rejected", title: "Odrzucony" });
  });

  it("saveArticle: retry tego samego URL aktualizuje wiersz (bez dubli)", async () => {
    const first = await saveArticle(txPool, {
      status: "draft",
      sourceId: null,
      sourceUrl: "https://a.pl/persist-retry",
      categoryName: "Agroenergetyka",
      title: "Wersja 1",
      contentHtml: "<p>A</p>",
    });
    const second = await saveArticle(txPool, {
      status: "published",
      sourceId: null,
      sourceUrl: "https://a.pl/persist-retry",
      categoryName: "Agroenergetyka",
      title: "Wersja 2",
      contentHtml: "<p>B</p>",
    });

    expect(first.status).toBe("draft");
    expect(second.status).toBe("published");
    if (first.status !== "draft" || second.status !== "published") return;
    expect(second.articleId).toBe(first.articleId);

    const { rows } = await db.query<{
      status: string;
      title: string;
      slug: string;
      published_at: Date | null;
      needs_human_check: boolean;
    }>("SELECT status, title, slug, published_at, needs_human_check FROM articles WHERE id = $1", [second.articleId]);

    expect(rows[0]).toMatchObject({
      status: "published",
      title: "Wersja 2",
      slug: "wersja-2",
      needs_human_check: false,
    });
    expect(rows[0]!.published_at).toBeInstanceOf(Date);

    const { rows: countRows } = await db.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM articles");
    expect(countRows[0]!.count).toBe("1");
  });

  it("saveArticle: piąta kolizja sluga → blocked bez wyjątku i bez nowego wiersza", async () => {
    await insertArticle(db, {
      ...BASE,
      categoryId,
      title: "Ten sam tytuł",
      slug: "ten-sam-tytul",
      sourceUrl: "https://a.pl/collision-1",
    });
    await insertArticle(db, {
      ...BASE,
      categoryId,
      title: "Ten sam tytuł",
      slug: "ten-sam-tytul-0000",
      sourceUrl: "https://a.pl/collision-2",
    });

    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      const result = await saveArticle(txPool, {
        status: "published",
        sourceId: null,
        sourceUrl: "https://a.pl/collision-3",
        categoryName: "Agroenergetyka",
        title: "Ten sam tytuł",
        contentHtml: "<p>A</p>",
      });

      expect(result).toEqual({ status: "blocked", reason: "Nie udało się dobrać unikalnego slug" });
    } finally {
      random.mockRestore();
    }

    const { rows } = await db.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM articles");
    expect(rows[0]!.count).toBe("2");

    const next = await saveArticle(txPool, {
      status: "published",
      sourceId: null,
      sourceUrl: "https://a.pl/collision-4",
      categoryName: "Agroenergetyka",
      title: "Inny tytuł",
      contentHtml: "<p>B</p>",
    });
    expect(next.status).toBe("published");
  });

  it("rejectArticle: duplikat URL → dropped bez nowego wiersza", async () => {
    const first = await rejectArticle(txPool, {
      title: "Krótki",
      sourceUrl: "https://a.pl/reject-dup",
      reason: "Tekst zbyt krótki (<800 znaków)",
      sourceId: null,
    });
    const second = await rejectArticle(txPool, {
      title: "Krótki 2",
      sourceUrl: "https://a.pl/reject-dup",
      reason: "x",
      sourceId: null,
    });

    expect(first.dropped).toBe(false);
    expect(first.articleId).toBeTruthy();
    expect(second.dropped).toBe(true);
    expect(second.articleId).toBeNull();
  });

  it("article_failures: record inkrementuje attempts, get zwraca wpis", async () => {
    await recordFailure(db, { sourceUrl: "https://a.pl/f1", stage: "gate", error: "429" });
    await recordFailure(db, { sourceUrl: "https://a.pl/f1", stage: "scrape", error: "403" });

    const row = await getFailure(db, "https://a.pl/f1");
    expect(row).toMatchObject({ attempts: 2, last_stage: "scrape", last_error: "403" });
    expect(shouldSkipFailure(row)).toBe(false);
  });

  it("article_failures: 3 próby aktywują backoff, clearFailure czyści", async () => {
    for (const stage of ["scrape", "gate", "editor"]) {
      await recordFailure(db, { sourceUrl: "https://a.pl/f2", stage, error: `${stage} error` });
    }

    const row = await getFailure(db, "https://a.pl/f2");
    expect(row?.attempts).toBe(3);
    expect(shouldSkipFailure(row)).toBe(true);

    await clearFailure(db, "https://a.pl/f2");
    await expect(getFailure(db, "https://a.pl/f2")).resolves.toBeNull();
  });

  it("article_failures: wpis starszy niż 7 dni nie liczy się do backoffu", async () => {
    await recordFailure(db, { sourceUrl: "https://a.pl/f3", stage: "gate", error: "x" });
    await db.query("UPDATE article_failures SET last_seen_at = NOW() - INTERVAL '8 days' WHERE source_url = 'https://a.pl/f3'");

    await expect(getFailure(db, "https://a.pl/f3")).resolves.toBeNull();
  });

  it("article_failures: pruneExpiredFailures usuwa wpisy starsze niż 30 dni, zostawia nowsze", async () => {
    await recordFailure(db, { sourceUrl: "https://a.pl/old-31d", stage: "gate", error: "old" });
    await recordFailure(db, { sourceUrl: "https://a.pl/mid-15d", stage: "gate", error: "mid" });
    await recordFailure(db, { sourceUrl: "https://a.pl/fresh-1d", stage: "gate", error: "fresh" });
    await db.query(
      "UPDATE article_failures SET last_seen_at = NOW() - INTERVAL '31 days' WHERE source_url = 'https://a.pl/old-31d'"
    );
    await db.query(
      "UPDATE article_failures SET last_seen_at = NOW() - INTERVAL '15 days' WHERE source_url = 'https://a.pl/mid-15d'"
    );
    await db.query(
      "UPDATE article_failures SET last_seen_at = NOW() - INTERVAL '1 day' WHERE source_url = 'https://a.pl/fresh-1d'"
    );

    const pruned = await pruneExpiredFailures(db, 30);
    expect(pruned).toBe(1);

    const { rows } = await db.query<{ source_url: string }>(
      "SELECT source_url FROM article_failures ORDER BY source_url"
    );
    expect(rows.map((r) => r.source_url)).toEqual(["https://a.pl/fresh-1d", "https://a.pl/mid-15d"]);
  });

  // ---- F4: źródła (priority/language/healthcheck) ----

  async function insertSourceRow(input: {
    name: string;
    priority?: number;
    lastCheckedSql?: string;
    isActive?: boolean;
  }): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO sources (name, url, type, is_active, priority) VALUES ($1, $2, 'rss', $3, $4) RETURNING id`,
      [input.name, `https://example.com/${input.name}`, input.isActive ?? true, input.priority ?? 5]
    );
    const id = rows[0]!.id;
    if (input.lastCheckedSql) {
      await db.query("UPDATE sources SET last_checked_at = " + input.lastCheckedSql + " WHERE id = $1", [id]);
    }
    return id;
  }

  async function insertCandidateRow(input: {
    sourceUrl: string;
    originalTitle?: string;
    sourceId?: string | null;
    status?: string;
    score?: number | null;
    category?: string | null;
    clusterKey?: string | null;
    pubDate?: string | null;
  }): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO candidates (source_id, source_url, original_title, status, score, category, cluster_key, pub_date)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [
        input.sourceId ?? null,
        input.sourceUrl,
        input.originalTitle ?? "Tytuł kandydata",
        input.status ?? "new",
        input.score ?? null,
        input.category ?? null,
        input.clusterKey ?? null,
        input.pubDate ?? null,
      ]
    );
    return rows[0]!.id;
  }

  it("sources F4: domyślne wartości nowych kolumn (priority 5, en, 360 min, 0 błędów)", async () => {
    const id = await insertSource("f4-defaults");
    const { rows } = await db.query<{
      priority: number;
      language: string;
      consecutive_errors: number;
      last_error: string | null;
      fetch_interval_minutes: number;
    }>(
      `SELECT priority, language, consecutive_errors, last_error, fetch_interval_minutes
       FROM sources WHERE id = $1`,
      [id]
    );

    expect(rows[0]).toMatchObject({
      priority: 5,
      language: "en",
      consecutive_errors: 0,
      last_error: null,
      fetch_interval_minutes: 360,
    });
  });

  it("sources F4: CHECK priority 1..10, fetch_interval_minutes >= 15, consecutive_errors >= 0", async () => {
    const id = await insertSource("f4-checks");

    await expect(db.query("UPDATE sources SET priority = 11 WHERE id = $1", [id])).rejects.toMatchObject({
      code: "23514",
    });
    await expect(db.query("UPDATE sources SET priority = 0 WHERE id = $1", [id])).rejects.toMatchObject({
      code: "23514",
    });
    await expect(
      db.query("UPDATE sources SET fetch_interval_minutes = 14 WHERE id = $1", [id])
    ).rejects.toMatchObject({ code: "23514" });
    await expect(db.query("UPDATE sources SET consecutive_errors = -1 WHERE id = $1", [id])).rejects.toMatchObject({
      code: "23514",
    });

    await expect(
      db.query("UPDATE sources SET priority = 10, fetch_interval_minutes = 15 WHERE id = $1", [id])
    ).resolves.toBeTruthy();
  });

  it("fetchActiveSources F4: last_checked_at NULLS FIRST, potem priority DESC, potem name", async () => {
    await insertSourceRow({ name: "prio-9-null", priority: 9 });
    await insertSourceRow({ name: "prio-1-null", priority: 1 });
    await insertSourceRow({ name: "checked-now", priority: 10, lastCheckedSql: "NOW()" });
    await insertSourceRow({ name: "checked-old", priority: 1, lastCheckedSql: "NOW() - INTERVAL '2 days'" });
    await insertSourceRow({ name: "inactive-prio-10", priority: 10, isActive: false });

    const rows = await fetchActiveSources(db as never);
    // NULLS FIRST: świeżo dodane (niesprawdzone) źródła idą pierwsze, wewnątrz grupy priority DESC + name ASC;
    // źródła już sprawdzone sortują się po last_checked_at (najstarsze pierwsze).
    expect(rows.map((row) => row.name)).toEqual(["prio-9-null", "prio-1-null", "checked-old", "checked-now"]);
    expect(rows.find((row) => row.name === "prio-9-null")?.priority).toBe(9);
  });

  it("markSourceChecked: zeruje consecutive_errors i last_error", async () => {
    const id = await insertSource("f4-mark-checked");
    await recordSourceError(db as never, id, "HTTP 503");
    await db.query("UPDATE sources SET consecutive_errors = 3, last_error = 'stary błąd' WHERE id = $1", [id]);

    await markSourceChecked(db as never, id);

    const { rows } = await db.query<{
      consecutive_errors: number;
      last_error: string | null;
      last_checked_at: Date | null;
    }>("SELECT consecutive_errors, last_error, last_checked_at FROM sources WHERE id = $1", [id]);
    expect(rows[0]!.consecutive_errors).toBe(0);
    expect(rows[0]!.last_error).toBeNull();
    expect(rows[0]!.last_checked_at).toBeInstanceOf(Date);
  });

  it("recordSourceError: atomowa inkrementacja, auto-pauza po progu i redakcja sekretu", async () => {
    const id = await insertSource("f4-errors");

    const first = await recordSourceError(db as never, id, "HTTP 429 Too Many Requests");
    expect(first).toEqual({ consecutive_errors: 1, is_active: true });

    const second = await recordSourceError(db as never, id, "https://api.scrapingant.com/v2?x-api-key=SEKRET123", {
      autoPauseAfter: 2,
    });
    expect(second).toEqual({ consecutive_errors: 2, is_active: false });

    const { rows } = await db.query<{ last_error: string | null; is_active: boolean; last_checked_at: Date | null }>(
      "SELECT last_error, is_active, last_checked_at FROM sources WHERE id = $1",
      [id]
    );
    expect(rows[0]!.is_active).toBe(false);
    expect(rows[0]!.last_error).not.toContain("SEKRET123");
    expect(rows[0]!.last_error).toContain("***");
    expect(rows[0]!.last_checked_at).toBeInstanceOf(Date);
  });

  it("recordSourceError: bez autoPauseAfter nie pauzuje nawet po wielu błędach", async () => {
    const id = await insertSource("f4-errors-nopause");
    for (let i = 0; i < 5; i++) await recordSourceError(db as never, id, "boom");

    const { rows } = await db.query<{ consecutive_errors: number; is_active: boolean }>(
      "SELECT consecutive_errors, is_active FROM sources WHERE id = $1",
      [id]
    );
    expect(rows[0]).toMatchObject({ consecutive_errors: 5, is_active: true });
  });

  // ---- F4: artykuły (external_refs, dedup draftów, dzienny cap) ----

  it("saveArticle: external_refs JSONB zapisany i zaktualizowany przy retry", async () => {
    const first = await saveArticle(txPool, {
      status: "published",
      sourceId: null,
      sourceUrl: "https://a.pl/ext-refs",
      categoryName: "Agroenergetyka",
      title: "Z referencjami",
      contentHtml: "<p>A</p>",
      externalRefs: [{ url: "https://b.pl/1", title: "Źródło B" }],
    });
    expect(first.status).toBe("published");

    const afterFirst = await db.query<{ external_refs: unknown }>(
      "SELECT external_refs FROM articles WHERE source_url = 'https://a.pl/ext-refs'"
    );
    expect(afterFirst.rows[0]!.external_refs).toEqual([{ url: "https://b.pl/1", title: "Źródło B" }]);

    const second = await saveArticle(txPool, {
      status: "published",
      sourceId: null,
      sourceUrl: "https://a.pl/ext-refs",
      categoryName: "Agroenergetyka",
      title: "Z referencjami v2",
      contentHtml: "<p>B</p>",
      externalRefs: [{ url: "https://c.pl/2" }],
    });
    expect(second.status).toBe("published");

    const afterRetry = await db.query<{ external_refs: unknown }>(
      "SELECT external_refs FROM articles WHERE source_url = 'https://a.pl/ext-refs'"
    );
    expect(afterRetry.rows[0]!.external_refs).toEqual([{ url: "https://c.pl/2" }]);
  });

  it("checkUrlDuplicate: draft blokuje domyślnie, allowDraftRetry go przepuszcza", async () => {
    await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Szkic retry",
      slug: "szkic-retry",
      sourceUrl: "https://a.pl/wariant-a",
    });

    await expect(checkUrlDuplicate(db, "https://a.pl/wariant-a")).resolves.toBe(true);
    await expect(checkUrlDuplicate(db, "https://a.pl/wariant-a", { allowDraftRetry: true })).resolves.toBe(false);
    await expect(checkUrlDuplicate(db, "https://a.pl/wariant-a", { allowDraftRetry: false })).resolves.toBe(true);

    await insertArticle(db, {
      ...BASE,
      categoryId,
      title: "Opublikowany",
      slug: "opublikowany-va",
      sourceUrl: "https://a.pl/wariant-a-pub",
    });
    await expect(checkUrlDuplicate(db, "https://a.pl/wariant-a-pub", { allowDraftRetry: true })).resolves.toBe(true);

    await insertRejected(db, {
      title: "Odrzucony",
      sourceUrl: "https://a.pl/wariant-a-rej",
      reason: "x",
      sourceId: null,
    });
    await expect(checkUrlDuplicate(db, "https://a.pl/wariant-a-rej", { allowDraftRetry: true })).resolves.toBe(true);
  });

  it("batchCheckKnownUrls: includeDrafts true = wszystkie stany, false = published/rejected", async () => {
    await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Szkic",
      slug: "batch-draft",
      sourceUrl: "https://a.pl/batch-draft",
    });
    await insertArticle(db, {
      ...BASE,
      categoryId,
      title: "Publikacja",
      slug: "batch-pub",
      sourceUrl: "https://a.pl/batch-pub",
    });
    await insertRejected(db, {
      title: "Odrzucony",
      sourceUrl: "https://a.pl/batch-rej",
      reason: "x",
      sourceId: null,
    });

    const urls = ["https://a.pl/batch-draft", "https://a.pl/batch-pub", "https://a.pl/batch-rej", "https://a.pl/nowy"];
    const withDrafts = await batchCheckKnownUrls(db as never, urls);
    expect([...withDrafts].sort()).toEqual([
      "https://a.pl/batch-draft",
      "https://a.pl/batch-pub",
      "https://a.pl/batch-rej",
    ]);

    const withoutDrafts = await batchCheckKnownUrls(db as never, urls, { includeDrafts: false });
    expect([...withoutDrafts].sort()).toEqual(["https://a.pl/batch-pub", "https://a.pl/batch-rej"]);
  });

  it("countPublishedLast24h: liczy tylko publikacje z ostatnich 24h", async () => {
    const draftId = await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Stary szkic",
      slug: "cap-stary-szkic",
      sourceUrl: "https://a.pl/cap-draft-today",
    });
    await db.query("UPDATE articles SET created_at = NOW() - INTERVAL '5 days' WHERE id = $1", [draftId]);
    await insertArticle(db, {
      ...BASE,
      categoryId,
      title: "Opublikowany dziś",
      slug: "cap-pub-today",
      sourceUrl: "https://a.pl/cap-draft-today",
    });

    const oldId = await insertArticle(db, {
      ...BASE,
      categoryId,
      title: "Opublikowany wczoraj",
      slug: "cap-pub-old",
      sourceUrl: "https://a.pl/cap-pub-old",
    });
    await db.query("UPDATE articles SET published_at = NOW() - INTERVAL '25 hours' WHERE id = $1", [oldId]);

    await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Szkic",
      slug: "cap-szkic",
      sourceUrl: "https://a.pl/cap-szkic",
    });
    await insertRejected(db, { title: "Odrzucony", sourceUrl: "https://a.pl/cap-rej", reason: "x", sourceId: null });

    await expect(countPublishedLast24h(db as never)).resolves.toBe(1);
  });

  // ---- F4: kolejka kandydatów ----

  it("upsertCandidates: idempotentny po source_url, nie nadpisuje ocenionych", async () => {
    const inserted = await upsertCandidates(db as never, [
      { sourceUrl: "https://a.pl/k1", originalTitle: "Kandydat 1" },
      { sourceUrl: "https://a.pl/k2", originalTitle: "Kandydat 2" },
    ]);
    expect(inserted).toBe(2);

    const again = await upsertCandidates(db as never, [
      { sourceUrl: "https://a.pl/k1", originalTitle: "Kandydat 1 (inny tytuł)" },
    ]);
    expect(again).toBe(0);

    await db.query("UPDATE candidates SET status = 'scored', score = 8 WHERE source_url = 'https://a.pl/k2'");
    await upsertCandidates(db as never, [{ sourceUrl: "https://a.pl/k2", originalTitle: "Kandydat 2 nowy" }]);
    await upsertCandidates(db as never, [{ sourceUrl: "https://a.pl/k2", originalTitle: "Kandydat 2 nowy" }]);

    const { rows } = await db.query<{ original_title: string; status: string; score: number | null; count: string }>(
      `SELECT original_title, status, score, (SELECT COUNT(*)::text FROM candidates) AS count
       FROM candidates WHERE source_url = 'https://a.pl/k2'`
    );
    expect(rows[0]).toMatchObject({ original_title: "Kandydat 2", status: "scored", score: 8, count: "2" });
  });

  it("upsertCandidates: przycina tytuł do 500 znaków, Invalid Date = NULL, source_id NULL dozwolony", async () => {
    await upsertCandidates(db as never, [
      { sourceUrl: "https://a.pl/k-long", originalTitle: "T".repeat(900), pubDate: new Date(Number.NaN) },
    ]);

    const { rows } = await db.query<{
      original_title: string;
      pub_date: Date | null;
      source_id: string | null;
      snippet: string | null;
    }>("SELECT original_title, pub_date, source_id, snippet FROM candidates WHERE source_url = 'https://a.pl/k-long'");
    expect(rows[0]!.original_title).toHaveLength(500);
    expect(rows[0]!.pub_date).toBeNull();
    expect(rows[0]!.source_id).toBeNull();
    expect(rows[0]!.snippet).toBeNull();
  });

  it("fetchNewCandidates: priorytet źródła DESC, kandydat bez źródła brany z COALESCE 5", async () => {
    const highId = await insertSourceRow({ name: "kand-high", priority: 9 });
    const lowId = await insertSourceRow({ name: "kand-low", priority: 2 });

    await insertCandidateRow({ sourceUrl: "https://a.pl/new-high", sourceId: highId });
    await insertCandidateRow({ sourceUrl: "https://a.pl/new-low", sourceId: lowId });
    await insertCandidateRow({ sourceUrl: "https://a.pl/new-null" });
    await insertCandidateRow({ sourceUrl: "https://a.pl/new-scored", status: "scored", score: 7 });

    const rows = await fetchNewCandidates(db as never);
    expect(rows.map((row) => row.source_url)).toEqual([
      "https://a.pl/new-high",
      "https://a.pl/new-null",
      "https://a.pl/new-low",
    ]);
    expect(rows.map((row) => row.source_priority)).toEqual([9, 5, 2]);
  });

  it("saveCandidateScores: zapisuje ocenę, ale nie cofa 'done' ani 'processing'", async () => {
    const scoredId = await insertCandidateRow({ sourceUrl: "https://a.pl/score-1" });
    const doneId = await insertCandidateRow({ sourceUrl: "https://a.pl/score-done", status: "done" });
    const processingId = await insertCandidateRow({ sourceUrl: "https://a.pl/score-processing", status: "processing" });

    const updated = await saveCandidateScores(db as never, [
      { id: scoredId, score: 9, scoreReason: "trafny temat", category: "Agroenergetyka", clusterKey: "Agri-PV" },
      { id: doneId, score: 1 },
      { id: processingId, score: 2, status: "skipped" },
    ]);
    expect(updated).toBe(1);

    const { rows } = await db.query<{
      source_url: string;
      status: string;
      score: number | null;
      score_reason: string | null;
      category: string | null;
      cluster_key: string | null;
    }>("SELECT source_url, status, score, score_reason, category, cluster_key FROM candidates ORDER BY source_url");

    expect(rows[0]).toMatchObject({ source_url: "https://a.pl/score-1", status: "scored", score: 9, cluster_key: "agri-pv" });
    expect(rows[0]!.score_reason).toBe("trafny temat");
    expect(rows[0]!.category).toBe("Agroenergetyka");
    expect(rows[1]).toMatchObject({ source_url: "https://a.pl/score-done", status: "done" });
    expect(rows[1]!.score).toBeNull();
    expect(rows[2]).toMatchObject({ source_url: "https://a.pl/score-processing", status: "processing" });
  });

  it("fetchTopScoredCandidates: 1 reprezentant na klaster, klastry done/processing wykluczone", async () => {
    const best = await insertCandidateRow({
      sourceUrl: "https://a.pl/top-best",
      status: "scored",
      score: 9,
      clusterKey: "agri-pv",
    });
    await insertCandidateRow({ sourceUrl: "https://a.pl/top-worse", status: "scored", score: 4, clusterKey: "agri-pv" });
    await insertCandidateRow({ sourceUrl: "https://a.pl/top-worst", status: "scored", score: 2, clusterKey: "agri-pv" });

    await insertCandidateRow({ sourceUrl: "https://a.pl/top-dry", status: "scored", score: 8, clusterKey: "drony" });
    await insertCandidateRow({ sourceUrl: "https://a.pl/top-dry-done", status: "done", score: 10, clusterKey: "drony" });

    await insertCandidateRow({ sourceUrl: "https://a.pl/top-bio", status: "scored", score: 7, clusterKey: "bio" });
    await insertCandidateRow({ sourceUrl: "https://a.pl/top-bio-proc", status: "processing", score: 9, clusterKey: "bio" });

    const solo = await insertCandidateRow({ sourceUrl: "https://a.pl/top-solo", status: "scored", score: 6 });

    const rows = await fetchTopScoredCandidates(db as never);
    const urls = rows.map((row) => row.source_url);

    expect(urls).toEqual(["https://a.pl/top-best", "https://a.pl/top-solo"]);
    expect(rows[0]!.id).toBe(best);
    expect(rows[1]!.id).toBe(solo);
    expect(rows[1]!.source_priority).toBe(5);

    const limited = await fetchTopScoredCandidates(db as never, 1);
    expect(limited.map((row) => row.source_url)).toEqual(["https://a.pl/top-best"]);
  });

  it("fetchClusterCandidates: tylko 'scored' z klastra, sortowanie po score, limit", async () => {
    await insertCandidateRow({ sourceUrl: "https://a.pl/cl-1", status: "scored", score: 5, clusterKey: "agri-pv" });
    await insertCandidateRow({ sourceUrl: "https://a.pl/cl-2", status: "scored", score: 9, clusterKey: "agri-pv" });
    await insertCandidateRow({ sourceUrl: "https://a.pl/cl-3", status: "scored", score: 7, clusterKey: "agri-pv" });
    await insertCandidateRow({ sourceUrl: "https://a.pl/cl-done", status: "done", score: 10, clusterKey: "agri-pv" });
    await insertCandidateRow({ sourceUrl: "https://a.pl/cl-other", status: "scored", score: 10, clusterKey: "drony" });

    const rows = await fetchClusterCandidates(db as never, "  Agri-PV  ");
    expect(rows.map((row) => row.source_url)).toEqual(["https://a.pl/cl-2", "https://a.pl/cl-3", "https://a.pl/cl-1"]);

    const limited = await fetchClusterCandidates(db as never, "agri-pv", 2);
    expect(limited.map((row) => row.source_url)).toEqual(["https://a.pl/cl-2", "https://a.pl/cl-3"]);

    await expect(fetchClusterCandidates(db as never, "   ")).resolves.toEqual([]);
  });

  it("DR-4 + CAT-1: filtry sourceId i category działają w SQL przed LIMIT", async () => {
    const s1 = await insertSourceRow({ name: "cat-s1", priority: 5 });
    const s2 = await insertSourceRow({ name: "cat-s2", priority: 9 });

    // fetchNewCandidates: sourceId przed LIMIT=1 (s2 ma wyższy priorytet)
    await insertCandidateRow({ sourceUrl: "https://a.pl/n-s2", sourceId: s2, status: "new" });
    await insertCandidateRow({ sourceUrl: "https://a.pl/n-s1", sourceId: s1, status: "new" });
    const newOnlyS1 = await fetchNewCandidates(db as never, 1, { sourceId: s1 });
    expect(newOnlyS1.map((row) => row.source_url)).toEqual(["https://a.pl/n-s1"]);
    await expect(countNewCandidates(db as never)).resolves.toBe(2);
    await expect(countNewCandidates(db as never, { sourceId: s1 })).resolves.toBe(1);

    // fetchTopScoredCandidates: sourceId przed LIMIT=1 (s2 ma wyższy score)
    await insertCandidateRow({
      sourceUrl: "https://a.pl/t-s2",
      sourceId: s2,
      status: "scored",
      score: 10,
      category: "AI i Automatyzacja",
      clusterKey: "shared-cl",
    });
    await insertCandidateRow({
      sourceUrl: "https://a.pl/t-s1",
      sourceId: s1,
      status: "scored",
      score: 6,
      category: "Agroenergetyka",
      clusterKey: "shared-cl",
    });

    const topS1 = await fetchTopScoredCandidates(db as never, 1, { sourceId: s1 });
    expect(topS1.map((row) => row.source_url)).toEqual(["https://a.pl/t-s1"]);

    const topAgro = await fetchTopScoredCandidates(db as never, 1, { category: "Agroenergetyka" });
    expect(topAgro.map((row) => row.source_url)).toEqual(["https://a.pl/t-s1"]);

    // fetchClusterCandidates: filtr sourceId przed LIMIT=1, ale BEZ filtra kategorii
    const clS1 = await fetchClusterCandidates(db as never, "shared-cl", 1, { sourceId: s1 });
    expect(clS1.map((row) => row.source_url)).toEqual(["https://a.pl/t-s1"]);
    const clAll = await fetchClusterCandidates(db as never, "shared-cl", 5);
    expect(clAll.map((row) => row.source_url)).toEqual(["https://a.pl/t-s2", "https://a.pl/t-s1"]);
  });

  it("requeueCandidateWithCategory: aktualizuje kategorię i cofa processing/scored do scored bez wskrzeszania done", async () => {
    const procId = await insertCandidateRow({
      sourceUrl: "https://a.pl/req-proc",
      status: "processing",
      category: "Agroenergetyka",
    });
    const doneId = await insertCandidateRow({
      sourceUrl: "https://a.pl/req-done",
      status: "done",
      category: "Agroenergetyka",
    });

    await expect(requeueCandidateWithCategory(db as never, procId, "AI i Automatyzacja")).resolves.toBe(1);
    await expect(requeueCandidateWithCategory(db as never, doneId, "AI i Automatyzacja")).resolves.toBe(0);

    const { rows } = await db.query<{ source_url: string; status: string; category: string | null }>(
      "SELECT source_url, status, category FROM candidates WHERE id = ANY($1::uuid[]) ORDER BY source_url",
      [[procId, doneId]]
    );
    expect(rows).toEqual([
      { source_url: "https://a.pl/req-done", status: "done", category: "Agroenergetyka" },
      { source_url: "https://a.pl/req-proc", status: "scored", category: "AI i Automatyzacja" },
    ]);
  });

  it("fetchRecentClusters: tylko scored/processing/done z okna 48h, sort MAX(updated_at) DESC, clamp limitu", async () => {
    const fresh = await insertCandidateRow({ sourceUrl: "https://a.pl/rc-1", status: "scored", score: 5, clusterKey: "agri-pv" });
    const processing = await insertCandidateRow({
      sourceUrl: "https://a.pl/rc-2",
      status: "processing",
      score: 6,
      clusterKey: "drony-rtk",
    });
    const done = await insertCandidateRow({ sourceUrl: "https://a.pl/rc-3", status: "done", clusterKey: "agri-pv" });
    await insertCandidateRow({ sourceUrl: "https://a.pl/rc-new", status: "new", clusterKey: "agri-pv" });
    await insertCandidateRow({ sourceUrl: "https://a.pl/rc-skip", status: "skipped", score: 3, clusterKey: "bio" });
    await insertCandidateRow({ sourceUrl: "https://a.pl/rc-rej", status: "rejected", score: 3, clusterKey: "bio" });
    await insertCandidateRow({ sourceUrl: "https://a.pl/rc-null", status: "scored", score: 9 });
    const stale = await insertCandidateRow({
      sourceUrl: "https://a.pl/rc-stale",
      status: "scored",
      score: 7,
      clusterKey: "biogaz",
    });

    // Kolejność wg MAX(updated_at): drony-rtk (-10h) przed agri-pv (-40h); biogaz wypada z okna 48h.
    await db.query("UPDATE candidates SET updated_at = NOW() - INTERVAL '40 hours' WHERE id = ANY($1::uuid[])", [
      [fresh, done],
    ]);
    await db.query("UPDATE candidates SET updated_at = NOW() - INTERVAL '10 hours' WHERE id = $1", [processing]);
    await db.query("UPDATE candidates SET updated_at = NOW() - INTERVAL '72 hours' WHERE id = $1", [stale]);

    await expect(fetchRecentClusters(db as never)).resolves.toEqual(["drony-rtk", "agri-pv"]);

    const limited = await fetchRecentClusters(db as never, 48, 1);
    expect(limited).toEqual(["drony-rtk"]);

    const wider = await fetchRecentClusters(db as never, 96, 50);
    expect(wider).toEqual(["drony-rtk", "agri-pv", "biogaz"]);
  });

  it("updateCandidateStatus: po ids i po urls, pusta tablica nic nie zmienia", async () => {
    const byIdUrl = "https://a.pl/st-by-id";
    const byUrlUrl = "https://a.pl/st-by-url";
    const id = await insertCandidateRow({ sourceUrl: byIdUrl, status: "scored", score: 6 });
    await insertCandidateRow({ sourceUrl: byUrlUrl, status: "scored", score: 6 });

    await expect(updateCandidateStatus(db as never, { ids: [id] }, "processing")).resolves.toBe(1);
    await expect(updateCandidateStatus(db as never, { urls: [byUrlUrl] }, "done")).resolves.toBe(1);
    await expect(updateCandidateStatus(db as never, { ids: [] }, "done")).resolves.toBe(0);

    const { rows } = await db.query<{ source_url: string; status: string; updated_at: Date }>(
      "SELECT source_url, status, updated_at FROM candidates ORDER BY source_url"
    );
    expect(rows[0]).toMatchObject({ source_url: byIdUrl, status: "processing" });
    expect(rows[1]).toMatchObject({ source_url: byUrlUrl, status: "done" });
  });

  it("resetStaleProcessingCandidates: przywraca tylko stare 'processing'", async () => {
    const staleId = await insertCandidateRow({ sourceUrl: "https://a.pl/stale", status: "processing" });
    await db.query("UPDATE candidates SET updated_at = NOW() - INTERVAL '2 hours' WHERE id = $1", [staleId]);
    await insertCandidateRow({ sourceUrl: "https://a.pl/fresh", status: "processing" });

    await expect(resetStaleProcessingCandidates(db as never, 60)).resolves.toBe(1);

    const { rows } = await db.query<{ source_url: string; status: string }>(
      "SELECT source_url, status FROM candidates ORDER BY source_url"
    );
    expect(rows[0]).toMatchObject({ source_url: "https://a.pl/fresh", status: "processing" });
    expect(rows[1]).toMatchObject({ source_url: "https://a.pl/stale", status: "scored" });
  });

  it("expireStaleCandidates: 'new'/'scored' starsze niż N dni → 'skipped'", async () => {
    const oldNew = await insertCandidateRow({ sourceUrl: "https://a.pl/exp-new" });
    const oldScored = await insertCandidateRow({ sourceUrl: "https://a.pl/exp-scored", status: "scored", score: 4 });
    await db.query("UPDATE candidates SET created_at = NOW() - INTERVAL '20 days' WHERE id = ANY($1::uuid[])", [
      [oldNew, oldScored],
    ]);
    await insertCandidateRow({ sourceUrl: "https://a.pl/exp-fresh" });

    await expect(expireStaleCandidates(db as never, 14)).resolves.toBe(2);

    const { rows } = await db.query<{ source_url: string; status: string }>(
      "SELECT source_url, status FROM candidates ORDER BY source_url"
    );
    expect(rows.map((row) => row.source_url)).toEqual([
      "https://a.pl/exp-fresh",
      "https://a.pl/exp-new",
      "https://a.pl/exp-scored",
    ]);
    expect(rows.map((row) => row.status)).toEqual(["new", "skipped", "skipped"]);
  });

  it("pruneTerminalCandidates: usuwa tylko terminalne starsze niż N dni", async () => {
    const oldDone = await insertCandidateRow({ sourceUrl: "https://a.pl/prune-done", status: "done" });
    const oldSkipped = await insertCandidateRow({ sourceUrl: "https://a.pl/prune-skipped", status: "skipped" });
    await db.query("UPDATE candidates SET updated_at = NOW() - INTERVAL '40 days' WHERE id = ANY($1::uuid[])", [
      [oldDone, oldSkipped],
    ]);
    const freshDone = await insertCandidateRow({ sourceUrl: "https://a.pl/prune-fresh-done", status: "done" });
    const oldScored = await insertCandidateRow({ sourceUrl: "https://a.pl/prune-old-scored", status: "scored", score: 3 });
    await db.query("UPDATE candidates SET updated_at = NOW() - INTERVAL '40 days' WHERE id = $1", [oldScored]);

    await expect(pruneTerminalCandidates(db as never, 30)).resolves.toBe(2);

    const { rows } = await db.query<{ source_url: string; status: string }>(
      "SELECT source_url, status FROM candidates ORDER BY source_url"
    );
    expect(rows.map((row) => row.source_url)).toEqual(["https://a.pl/prune-fresh-done", "https://a.pl/prune-old-scored"]);
    expect(rows[0]!.status).toBe("done");
    expect(rows[1]!.status).toBe("scored");
    expect(freshDone).toBeTruthy();
  });

  // ---- F4: migracja produkcyjna jest idempotentna i nic nie traci ----

  it("migrate-f4-scaling.sql: 2× z rzędu na schemacie pre-F4 bez błędu i bez utraty danych", async () => {
    const migration = readFileSync(new URL("../../deploy/sql/migrate-f4-scaling.sql", import.meta.url), "utf8");
    const schema = "mig_f4_test";

    await db.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await db.query("CREATE SCHEMA " + schema);
    await db.query("SET search_path TO " + schema + ", public");

    try {
      // Schemat pre-F4: brak nowych kolumn `sources`, brak `articles.external_refs`, brak `candidates`.
      await db.query(
        `CREATE TABLE sources (
           id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
           name VARCHAR(150) NOT NULL,
           url TEXT NOT NULL UNIQUE,
           type VARCHAR(20) NOT NULL CHECK (type IN ('rss', 'scraper')),
           link_selector VARCHAR(255),
           is_active BOOLEAN NOT NULL DEFAULT true,
           last_checked_at TIMESTAMPTZ,
           created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
         );
         CREATE TABLE articles (
           id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
           source_id UUID REFERENCES sources(id) ON DELETE SET NULL,
           category_id UUID,
           status VARCHAR(20) NOT NULL CHECK (status IN ('published', 'rejected', 'draft')),
           title VARCHAR(255) NOT NULL,
           slug VARCHAR(255) UNIQUE,
           source_url TEXT NOT NULL UNIQUE,
           image_url TEXT,
           text_content TEXT,
           tldr JSONB,
           tech_summary JSONB,
           rejection_reason TEXT,
           needs_human_check BOOLEAN NOT NULL DEFAULT false,
           created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
           published_at TIMESTAMPTZ
         );`
      );

      const { rows: sourceRows } = await db.query<{ id: string }>(
        `INSERT INTO sources (name, url, type, is_active) VALUES ('Migrowane źródło', 'https://mig.example/feed', 'rss', true) RETURNING id`
      );
      const migratedSourceId = sourceRows[0]!.id;
      await db.query(
        `INSERT INTO articles (source_id, status, title, slug, source_url, needs_human_check)
         VALUES ($1, 'published', 'Artykuł przed migracją', 'artykul-przed-migracja', 'https://mig.example/a1', false)`,
        [migratedSourceId]
      );

      await db.query(migration);
      await db.query(migration);

      const { rows: columns } = await db.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name FROM information_schema.columns
         WHERE table_schema = $1 AND table_name IN ('sources', 'articles')
         ORDER BY table_name, column_name`,
        [schema]
      );
      const sourceColumns = columns.filter((row) => row.table_name === "sources").map((row) => row.column_name);
      expect(sourceColumns).toEqual(
        expect.arrayContaining([
          "priority",
          "language",
          "consecutive_errors",
          "last_error",
          "fetch_interval_minutes",
        ])
      );
      const articleColumns = columns.filter((row) => row.table_name === "articles").map((row) => row.column_name);
      expect(articleColumns).toContain("external_refs");

      const { rows: candidateColumns } = await db.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = 'candidates' ORDER BY column_name`,
        [schema]
      );
      const { rows: publicCandidateColumns } = await db.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'candidates' ORDER BY column_name`
      );
      expect(candidateColumns.map((row) => row.column_name)).toEqual(
        publicCandidateColumns.map((row) => row.column_name)
      );

      const { rows: indexes } = await db.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = $1 ORDER BY indexname`,
        [schema]
      );
      const indexNames = indexes.map((row) => row.indexname);
      expect(indexNames).toEqual(
        expect.arrayContaining([
          "idx_articles_published_at",
          "idx_candidates_queue",
          "idx_candidates_cluster",
          "idx_candidates_status_updated",
        ])
      );

      const { rows: constraints } = await db.query<{ conname: string }>(
        `SELECT c.conname FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         WHERE n.nspname = $1 AND t.relname = 'sources' AND c.contype = 'c'
         ORDER BY c.conname`,
        [schema]
      );
      expect(constraints.map((row) => row.conname)).toEqual(
        expect.arrayContaining([
          "sources_priority_check",
          "sources_consecutive_errors_check",
          "sources_fetch_interval_minutes_check",
        ])
      );

      const { rows: keptSources } = await db.query<{ name: string; priority: number; language: string }>(
        "SELECT name, priority, language FROM sources WHERE id = $1",
        [migratedSourceId]
      );
      expect(keptSources[0]).toMatchObject({ name: "Migrowane źródło", priority: 5, language: "en" });

      const { rows: keptArticles } = await db.query<{ title: string; status: string; needs_human_check: boolean }>(
        "SELECT title, status, needs_human_check FROM articles WHERE source_url = 'https://mig.example/a1'"
      );
      expect(keptArticles[0]).toMatchObject({
        title: "Artykuł przed migracją",
        status: "published",
        needs_human_check: false,
      });

      const { rows: createdCandidate } = await db.query<{ id: string; status: string }>(
        `INSERT INTO candidates (source_id, source_url, original_title)
         VALUES ($1, 'https://mig.example/a2', 'Kandydat po migracji') RETURNING id, status`,
        [migratedSourceId]
      );
      expect(createdCandidate[0]).toMatchObject({ status: "new" });
      expect(createdCandidate[0]!.id).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      await db.query("RESET search_path");
      await db.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    }
  });

  // ---- MEDIA-1: kolumny mediów, CHECK constraint, zapytania i migracja ----

  it("MEDIA-1: CHECK articles_media_status_check akceptuje NULL i 4 dozwolone stany, odrzuca błędny", async () => {
    for (const [idx, status] of ([null, "pending_media", "ready", "ai", "default"] as const).entries()) {
      const id = await insertArticle(db, {
        ...BASE,
        status: "draft",
        categoryId,
        title: `Media status ${idx}`,
        slug: `media-status-${idx}`,
        sourceUrl: `https://a.pl/media-status-${idx}`,
        mediaStatus: status,
      });
      expect(id).toBeTruthy();
    }

    await expect(
      db.query(
        `INSERT INTO articles (category_id, status, title, slug, source_url, media_status)
         VALUES ($1, 'draft', 'Zły status', 'zly-media-status', 'https://a.pl/bad-media', 'invalid_state')`,
        [categoryId]
      )
    ).rejects.toMatchObject({ code: "23514", constraint: "articles_media_status_check" });
  });

  it("MEDIA-1: saveArticle zapisuje i aktualizuje image_attribution, image_source_url, media_status", async () => {
    const first = await saveArticle(txPool, {
      status: "draft",
      sourceId: null,
      sourceUrl: "https://a.pl/media-persist",
      categoryName: "Inteligentne Maszyny i Drony",
      title: "Nowy opryskiwacz polowy",
      contentHtml: "<p>Opis maszyny</p>",
      needsHumanCheck: true,
      mediaStatus: "pending_media",
      imageAttribution: null,
      imageSourceUrl: null,
    });
    expect(first.status).toBe("draft");
    if (first.status !== "draft") return;

    const afterFirst = await db.query<{
      image_attribution: string | null;
      image_source_url: string | null;
      media_status: string | null;
    }>("SELECT image_attribution, image_source_url, media_status FROM articles WHERE id = $1", [first.articleId]);
    expect(afterFirst.rows[0]).toEqual({
      image_attribution: null,
      image_source_url: null,
      media_status: "pending_media",
    });

    const second = await saveArticle(txPool, {
      status: "published",
      sourceId: null,
      sourceUrl: "https://a.pl/media-persist",
      categoryName: "Inteligentne Maszyny i Drony",
      title: "Nowy opryskiwacz polowy",
      contentHtml: "<p>Opis maszyny v2</p>",
      imageUrl: "https://media.kombain.pl/articles/nowy-opryskiwacz-12345678.webp",
      imageAttribution: "Fot. Producent / Pressroom",
      imageSourceUrl: "https://press.example/opryskiwacz",
      mediaStatus: "ready",
    });
    expect(second.status).toBe("published");

    const afterSecond = await db.query<{
      image_url: string | null;
      image_attribution: string | null;
      image_source_url: string | null;
      media_status: string | null;
    }>("SELECT image_url, image_attribution, image_source_url, media_status FROM articles WHERE id = $1", [
      first.articleId,
    ]);
    expect(afterSecond.rows[0]).toEqual({
      image_url: "https://media.kombain.pl/articles/nowy-opryskiwacz-12345678.webp",
      image_attribution: "Fot. Producent / Pressroom",
      image_source_url: "https://press.example/opryskiwacz",
      media_status: "ready",
    });
  });

  it("MEDIA-1: fetchPendingMediaArticles zwraca tylko draft + pending_media posortowane DESC z kategorią", async () => {
    const olderId = await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Starszy szkic",
      slug: "starszy-szkic",
      sourceUrl: "https://a.pl/pm-old",
      mediaStatus: "pending_media",
    });
    const newerId = await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Nowszy szkic",
      slug: "nowszy-szkic",
      sourceUrl: "https://a.pl/pm-new",
      mediaStatus: "pending_media",
    });
    // Te nie powinny trafić na listę:
    await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Szkic gotowy",
      slug: "szkic-gotowy",
      sourceUrl: "https://a.pl/pm-ready",
      mediaStatus: "ready",
    });
    await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Szkic bez media_status",
      slug: "szkic-null",
      sourceUrl: "https://a.pl/pm-null",
      mediaStatus: null,
    });
    await insertArticle(db, {
      ...BASE,
      status: "published",
      categoryId,
      title: "Opublikowany",
      slug: "pm-pub",
      sourceUrl: "https://a.pl/pm-pub",
      mediaStatus: "pending_media",
    });

    await db.query("UPDATE articles SET created_at = NOW() - INTERVAL '2 hours' WHERE id = $1", [olderId]);
    await db.query("UPDATE articles SET created_at = NOW() - INTERVAL '1 hour' WHERE id = $1", [newerId]);

    const rows = await fetchPendingMediaArticles(db as never);
    expect(rows.map((r) => r.id)).toEqual([newerId, olderId]);
    expect(rows[0]).toMatchObject({
      title: "Nowszy szkic",
      slug: "nowszy-szkic",
      source_url: "https://a.pl/pm-new",
      category_name: "Agroenergetyka",
    });

    const limited = await fetchPendingMediaArticles(db as never, 1);
    expect(limited.map((r) => r.id)).toEqual([newerId]);
  });

  it("MEDIA-1: fetchArticleForMediaAttach i updateArticleMedia (draft vs publish + COALESCE published_at)", async () => {
    const articleId = (await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Robot polowy Z1",
      slug: "robot-polowy-z1",
      sourceUrl: "https://a.pl/robot-z1",
      needsHumanCheck: true,
      mediaStatus: "pending_media",
    }))!;

    const fetched = await fetchArticleForMediaAttach(db as never, articleId);
    expect(fetched).toMatchObject({
      id: articleId,
      slug: "robot-polowy-z1",
      title: "Robot polowy Z1",
      source_url: "https://a.pl/robot-z1",
      status: "draft",
      media_status: "pending_media",
      needs_human_check: true,
      category_id: categoryId,
      category_name: "Agroenergetyka",
    });

    await expect(
      fetchArticleForMediaAttach(db as never, "00000000-0000-0000-0000-000000000000")
    ).resolves.toBeNull();

    // 1. Aktualizacja bez publish=true: zostawia status=draft, published_at=null, needs_human_check=true
    const attached = await updateArticleMedia(db as never, {
      articleId,
      imageUrl: "https://media.kombain.pl/articles/robot-polowy-z1-abcd1234.webp",
      imageAttribution: "Fot. Producent Z1",
      imageSourceUrl: "https://press.example/z1",
      mediaStatus: "ready",
    });
    expect(attached).toMatchObject({
      id: articleId,
      status: "draft",
      image_url: "https://media.kombain.pl/articles/robot-polowy-z1-abcd1234.webp",
      image_attribution: "Fot. Producent Z1",
      image_source_url: "https://press.example/z1",
      media_status: "ready",
      needs_human_check: true,
      published_at: null,
    });

    // 2. Aktualizacja z publish=true: ustawia status=published, published_at, needs_human_check=false
    const published = await updateArticleMedia(db as never, {
      articleId,
      imageUrl: "https://media.kombain.pl/articles/robot-polowy-z1-efgh5678.webp",
      imageAttribution: "Fot. Producent Z1 / Biuro prasowe",
      imageSourceUrl: "https://press.example/z1-v2",
      mediaStatus: "ready",
      publish: true,
    });
    expect(published).toMatchObject({
      id: articleId,
      status: "published",
      image_url: "https://media.kombain.pl/articles/robot-polowy-z1-efgh5678.webp",
      image_attribution: "Fot. Producent Z1 / Biuro prasowe",
      image_source_url: "https://press.example/z1-v2",
      media_status: "ready",
      needs_human_check: false,
    });
    expect(published?.published_at).toBeInstanceOf(Date);

    // 3. Ponowne publish=true NIE nadpisuje istniejącego published_at (COALESCE)
    const fixedDate = new Date("2026-11-01T08:30:00.000Z");
    await db.query("UPDATE articles SET published_at = $2 WHERE id = $1", [articleId, fixedDate]);
    const republished = await updateArticleMedia(db as never, {
      articleId,
      imageUrl: "https://media.kombain.pl/articles/robot-polowy-z1-ai999999.webp",
      imageAttribution: null,
      imageSourceUrl: null,
      mediaStatus: "ai",
      publish: true,
    });
    expect(republished?.published_at?.toISOString()).toBe(fixedDate.toISOString());
    expect(republished?.media_status).toBe("ai");

    // 4. Nieistniejący UUID zwraca null
    await expect(
      updateArticleMedia(db as never, {
        articleId: "00000000-0000-0000-0000-000000000000",
        imageUrl: null,
        imageAttribution: null,
        imageSourceUrl: null,
        mediaStatus: "default",
      })
    ).resolves.toBeNull();
  });

  it("migrate-media-workflow.sql: 2× z rzędu na schemacie pre-MEDIA-1 bez błędu, z CHECK i indeksem częściowym", async () => {
    const migration = readFileSync(new URL("../../deploy/sql/migrate-media-workflow.sql", import.meta.url), "utf8");
    const schema = "mig_media_test";

    await db.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await db.query("CREATE SCHEMA " + schema);
    await db.query("SET search_path TO " + schema + ", public");

    try {
      await db.query(
        `CREATE TABLE articles (
           id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
           category_id UUID,
           status VARCHAR(20) NOT NULL CHECK (status IN ('published', 'rejected', 'draft')),
           title VARCHAR(255) NOT NULL,
           slug VARCHAR(255) UNIQUE,
           source_url TEXT NOT NULL UNIQUE,
           image_url TEXT,
           text_content TEXT,
           needs_human_check BOOLEAN NOT NULL DEFAULT false,
           created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
           published_at TIMESTAMPTZ
         );`
      );

      await db.query(
        `INSERT INTO articles (status, title, slug, source_url)
         VALUES ('published', 'Historyczny wpis', 'historyczny-wpis', 'https://mig.example/hist')`
      );

      // 2× idempotentne uruchomienie
      await db.query(migration);
      await db.query(migration);

      const { rows: columns } = await db.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = 'articles' ORDER BY column_name`,
        [schema]
      );
      expect(columns.map((r) => r.column_name)).toEqual(
        expect.arrayContaining(["image_attribution", "image_source_url", "media_status"])
      );

      const { rows: indexes } = await db.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'articles'`,
        [schema]
      );
      expect(indexes.map((r) => r.indexname)).toContain("idx_articles_pending_media");

      const { rows: constraints } = await db.query<{ conname: string }>(
        `SELECT c.conname FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         WHERE n.nspname = $1 AND t.relname = 'articles' AND c.contype = 'c'`,
        [schema]
      );
      expect(constraints.map((r) => r.conname)).toContain("articles_media_status_check");

      // Historyczny wiersz nienaruszony (media_status = NULL)
      const { rows: hist } = await db.query<{ title: string; media_status: string | null }>(
        "SELECT title, media_status FROM articles WHERE slug = 'historyczny-wpis'"
      );
      expect(hist[0]).toEqual({ title: "Historyczny wpis", media_status: null });

      // CHECK constraint realnie działa po migracji
      await expect(
        db.query(
          `INSERT INTO articles (status, title, slug, source_url, media_status)
           VALUES ('draft', 'Błędny', 'bledny-mig', 'https://mig.example/bad', 'broken')`
        )
      ).rejects.toMatchObject({ code: "23514", constraint: "articles_media_status_check" });
    } finally {
      await db.query("RESET search_path");
      await db.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    }
  });

  // ---- MEDIA-4: article_no, inline_media_meta, zapytania i migracja migrate-media-v2.sql ----

  it("MEDIA-4: CHECK articles_inline_media_meta_check akceptuje tablice JSONB, odrzuca obiekty/skalary", async () => {
    const id = (await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Inline meta test",
      slug: "inline-meta-test",
      sourceUrl: "https://a.pl/inline-meta-test",
    }))!;

    const { rows } = await db.query<{ article_no: string; inline_media_meta: unknown }>(
      "SELECT article_no, inline_media_meta FROM articles WHERE id = $1",
      [id]
    );
    expect(Number(rows[0]!.article_no)).toBeGreaterThanOrEqual(1);
    expect(rows[0]!.inline_media_meta).toEqual([]);

    await expect(
      db.query("UPDATE articles SET inline_media_meta = $2::jsonb WHERE id = $1", [
        id,
        JSON.stringify({ not: "an-array" }),
      ])
    ).rejects.toMatchObject({ code: "23514", constraint: "articles_inline_media_meta_check" });
  });

  it("MEDIA-4: listArticlesForMedia pomija rejected, filtruje status/search, sortuje deterministycznie i zwraca article_no jako number", async () => {
    const pubId = (await insertArticle(db, {
      ...BASE,
      status: "published",
      categoryId,
      title: "Ciągnik John Deere 9RX",
      slug: "ciagnik-john-deere-9rx",
      sourceUrl: "https://a.pl/list-pub",
      mediaStatus: "ready",
    }))!;
    const draftId = (await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Opryskiwacz autonomiczny",
      slug: "opryskiwacz-autonomiczny",
      sourceUrl: "https://a.pl/list-draft",
      mediaStatus: "pending_media",
      needsHumanCheck: true,
    }))!;
    await insertRejected(db, {
      title: "Ciągnik odrzucony",
      sourceUrl: "https://a.pl/list-rejected",
      reason: "is_relevant=false",
      sourceId: null,
    });

    await db.query("UPDATE articles SET published_at = NOW() - INTERVAL '2 hours' WHERE id = $1", [pubId]);
    await db.query("UPDATE articles SET created_at = NOW() - INTERVAL '1 hour' WHERE id = $1", [draftId]);

    const all = await listArticlesForMedia(db as never);
    expect(all.map((r) => r.id)).toEqual([draftId, pubId]);
    expect(typeof all[0]!.article_no).toBe("number");
    expect(all[0]!.category_slug).toBe("agroenergetyka");

    const onlyPub = await listArticlesForMedia(db as never, { status: "published" });
    expect(onlyPub.map((r) => r.id)).toEqual([pubId]);

    const onlyDraft = await listArticlesForMedia(db as never, { status: "draft" });
    expect(onlyDraft.map((r) => r.id)).toEqual([draftId]);

    const searched = await listArticlesForMedia(db as never, { search: "deere" });
    expect(searched.map((r) => r.id)).toEqual([pubId]);

    const limited = await listArticlesForMedia(db as never, { limit: 1 });
    expect(limited).toHaveLength(1);
    expect(limited[0]!.id).toBe(draftId);
  });

  it("MEDIA-4: resolveArticleForMedia obsługuje UUID, #article_no, article_no, slug, prefiks i ambiguous", async () => {
    const id1 = "deadbeef-1111-4111-8111-111111111111";
    const id2 = "deadbeef-2222-4222-8222-222222222222";
    const id3 = "cafebabe-3333-4333-8333-333333333333";

    await db.query(
      `INSERT INTO articles (id, category_id, status, title, slug, source_url)
       VALUES
         ($1, $4, 'published', 'Wpis pierwszy', 'wpis-pierwszy', 'https://a.pl/r1'),
         ($2, $4, 'draft', 'Wpis drugi', 'wpis-drugi', 'https://a.pl/r2'),
         ($3, $4, 'draft', 'Wpis trzeci', 'wpis-trzeci', 'https://a.pl/r3')`,
      [id1, id2, id3, categoryId]
    );

    // 1. Pełny UUID
    const byUuid = await resolveArticleForMedia(db as never, id1);
    expect(byUuid.ok).toBe(true);
    if (!byUuid.ok) return;
    expect(byUuid.article.id).toBe(id1);
    expect(typeof byUuid.article.article_no).toBe("number");
    const firstNo = byUuid.article.article_no;

    // 2. #article_no oraz plain article_no
    const byHashNo = await resolveArticleForMedia(db as never, "#" + String(firstNo));
    expect(byHashNo.ok && byHashNo.article.id).toBe(id1);

    const byPlainNo = await resolveArticleForMedia(db as never, String(firstNo));
    expect(byPlainNo.ok && byPlainNo.article.id).toBe(id1);

    // 3. Slug
    const bySlug = await resolveArticleForMedia(db as never, "wpis-trzeci");
    expect(bySlug.ok && bySlug.article.id).toBe(id3);

    // 4. Jednoznaczny prefiks UUID (>=8 znaków hex)
    const byUniquePrefix = await resolveArticleForMedia(db as never, "cafebabe");
    expect(byUniquePrefix.ok && byUniquePrefix.article.id).toBe(id3);

    // 5. Niejednoznaczny prefiks UUID → ambiguous z listą kandydatów
    const byAmbiguous = await resolveArticleForMedia(db as never, "deadbeef");
    expect(byAmbiguous.ok).toBe(false);
    if (!byAmbiguous.ok) {
      expect(byAmbiguous.reason).toBe("ambiguous");
      expect(byAmbiguous.matches).toHaveLength(2);
      expect(byAmbiguous.matches?.map((m) => m.id).sort()).toEqual([id1, id2]);
    }

    // 6. Nieistniejący i niepoprawny
    await expect(resolveArticleForMedia(db as never, "#999999")).resolves.toEqual({
      ok: false,
      reason: "not_found",
    });
    await expect(resolveArticleForMedia(db as never, "#abc")).resolves.toEqual({
      ok: false,
      reason: "invalid",
    });
  });

  it("MEDIA-4: updateArticleMediaContent aktualizuje niezależnie okładkę/treść, chroni rejected i nie nadpisuje published_at", async () => {
    const draftId = (await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Szkic media v2",
      slug: "szkic-media-v2",
      sourceUrl: "https://a.pl/umc-draft",
      imageUrl: "https://media.kombain.pl/articles/old-cover.webp",
      textHtml: "<p>Oryginalny tekst</p>",
      needsHumanCheck: true,
      mediaStatus: "pending_media",
    }))!;

    const rejectedId = (await insertRejected(db, {
      title: "Odrzucony",
      sourceUrl: "https://a.pl/umc-rejected",
      reason: "is_relevant=false",
      sourceId: null,
    }))!;

    // 1. Aktualizacja samej treści + inline_media_meta NIE rusza okładki ani statusu
    const meta: InlineMediaMetaEntry[] = [
      {
        r2_key: "articles/szkic-media-v2-inline-1-abcd1234.webp",
        url: "https://media.kombain.pl/articles/szkic-media-v2-inline-1-abcd1234.webp",
        attribution: "Fot. Producent",
        source_page_url: "https://press.example/v2",
        attached_at: "2026-12-25T10:00:00.000Z",
      },
    ];
    const onlyContent = await updateArticleMediaContent(db as never, {
      articleId: draftId,
      textContent: "<p>Zaktualizowany tekst</p>",
      inlineMediaMeta: meta,
    });
    expect(onlyContent).toMatchObject({
      id: draftId,
      status: "draft",
      image_url: "https://media.kombain.pl/articles/old-cover.webp",
      media_status: "pending_media",
      text_content: "<p>Zaktualizowany tekst</p>",
      inline_media_meta: meta,
      needs_human_check: true,
      published_at: null,
    });

    // 2. Aktualizacja samej okładki + publish=true NIE rusza text_content ani inline_media_meta
    const pub = await updateArticleMediaContent(db as never, {
      articleId: draftId,
      imageUrl: "https://media.kombain.pl/articles/new-cover-11223344.webp",
      imageAttribution: "Fot. Producent / Press",
      imageSourceUrl: "https://press.example/cover",
      mediaStatus: "ready",
      publish: true,
    });
    expect(pub).toMatchObject({
      id: draftId,
      status: "published",
      image_url: "https://media.kombain.pl/articles/new-cover-11223344.webp",
      text_content: "<p>Zaktualizowany tekst</p>",
      inline_media_meta: meta,
      needs_human_check: false,
    });
    expect(pub?.published_at).toBeInstanceOf(Date);

    // 3. Ponowne publish=true zachowuje istniejące published_at
    const fixedDate = new Date("2026-10-10T06:00:00.000Z");
    await db.query("UPDATE articles SET published_at = $2 WHERE id = $1", [draftId, fixedDate]);
    const repub = await updateArticleMediaContent(db as never, {
      articleId: draftId,
      mediaStatus: "ai",
      publish: true,
    });
    expect(repub?.published_at?.toISOString()).toBe(fixedDate.toISOString());

    // 4. Twarda ochrona rejected: zwraca null i nie dotyka wiersza
    const onRejected = await updateArticleMediaContent(db as never, {
      articleId: rejectedId,
      imageUrl: "https://media.kombain.pl/articles/hijack.webp",
      publish: true,
    });
    expect(onRejected).toBeNull();
    const { rows: rejRows } = await db.query<{ status: string; image_url: string | null }>(
      "SELECT status, image_url FROM articles WHERE id = $1",
      [rejectedId]
    );
    expect(rejRows[0]).toEqual({ status: "rejected", image_url: null });
  });

  it("migrate-media-v2.sql: 2× z rzędu na schemacie pre-MEDIA-4 bez błędu, backfill article_no, indeks i CHECK inline_media_meta", async () => {
    const migration = readFileSync(new URL("../../deploy/sql/migrate-media-v2.sql", import.meta.url), "utf8");
    const schema = "mig_media_v2_test";

    await db.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await db.query("CREATE SCHEMA " + schema);
    await db.query("SET search_path TO " + schema + ", public");

    try {
      await db.query(
        `CREATE TABLE articles (
           id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
           category_id UUID,
           status VARCHAR(20) NOT NULL CHECK (status IN ('published', 'rejected', 'draft')),
           title VARCHAR(255) NOT NULL,
           slug VARCHAR(255) UNIQUE,
           source_url TEXT NOT NULL UNIQUE,
           image_url TEXT,
           image_attribution TEXT,
           image_source_url TEXT,
           media_status VARCHAR(24),
           text_content TEXT,
           needs_human_check BOOLEAN NOT NULL DEFAULT false,
           created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
           published_at TIMESTAMPTZ
         );`
      );

      await db.query(
        `INSERT INTO articles (status, title, slug, source_url)
         VALUES
           ('published', 'Historyczny 1', 'hist-1', 'https://mig.example/v2-1'),
           ('draft', 'Historyczny 2', 'hist-2', 'https://mig.example/v2-2')`
      );

      // 2× idempotentne uruchomienie
      await db.query(migration);
      await db.query(migration);

      const { rows: columns } = await db.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = 'articles' ORDER BY column_name`,
        [schema]
      );
      expect(columns.map((r) => r.column_name)).toEqual(
        expect.arrayContaining(["article_no", "inline_media_meta"])
      );

      const { rows: indexes } = await db.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'articles'`,
        [schema]
      );
      expect(indexes.map((r) => r.indexname)).toContain("idx_articles_article_no");

      const { rows: constraints } = await db.query<{ conname: string }>(
        `SELECT c.conname FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         WHERE n.nspname = $1 AND t.relname = 'articles' AND c.contype = 'c'`,
        [schema]
      );
      expect(constraints.map((r) => r.conname)).toContain("articles_inline_media_meta_check");

      // Historyczne wiersze dostały unikalne article_no i domyślne inline_media_meta = []
      const { rows: hist } = await db.query<{ slug: string; article_no: string; inline_media_meta: unknown }>(
        "SELECT slug, article_no, inline_media_meta FROM articles ORDER BY article_no ASC"
      );
      expect(hist).toHaveLength(2);
      expect(Number(hist[0]!.article_no)).toBe(1);
      expect(Number(hist[1]!.article_no)).toBe(2);
      expect(hist[0]!.inline_media_meta).toEqual([]);
      expect(hist[1]!.inline_media_meta).toEqual([]);

      // Nowy wiersz dostaje kolejne article_no = 3
      const { rows: inserted } = await db.query<{ article_no: string }>(
        `INSERT INTO articles (status, title, slug, source_url)
         VALUES ('draft', 'Nowy', 'nowy-v2', 'https://mig.example/v2-3')
         RETURNING article_no`
      );
      expect(Number(inserted[0]!.article_no)).toBe(3);

      // CHECK constraint na inline_media_meta działa po migracji
      await expect(
        db.query(
          `INSERT INTO articles (status, title, slug, source_url, inline_media_meta)
           VALUES ('draft', 'Błędne meta', 'bledne-meta', 'https://mig.example/v2-bad', '{"a":1}'::jsonb)`
        )
      ).rejects.toMatchObject({ code: "23514", constraint: "articles_inline_media_meta_check" });
    } finally {
      await db.query("RESET search_path");
      await db.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    }
  });

  // ---- MEDIA-7: odczyt i warunkowy zapis external_refs w zapytaniach mediowych ----

  it("MEDIA-7: resolveArticleForMedia odczytuje external_refs, a updateArticleMediaContent / updateArticleMedia aktualizują je warunkowo", async () => {
    const initialRefs = [
      {
        title: "Raport FAO",
        url: "https://fao.org/raport",
        source: "fao.org",
        kind: "research",
      },
    ];
    const articleId = (await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "MEDIA-7 test",
      slug: "media-7-test",
      sourceUrl: "https://a.pl/media-7-test",
      mediaStatus: "pending_media",
      needsHumanCheck: true,
      externalRefs: initialRefs,
    }))!;

    // 1. resolveArticleForMedia oraz fetchArticleForMediaAttach zwracają external_refs
    const resolved = await resolveArticleForMedia(db as never, "media-7-test");
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.article.external_refs).toEqual(initialRefs);

    const legacy = await fetchArticleForMediaAttach(db as never, articleId);
    expect(legacy?.external_refs).toEqual(initialRefs);

    // 2. updateArticleMediaContent bez externalRefs (undefined) zostawia kolumnę nietkniętą
    await updateArticleMediaContent(db as never, {
      articleId,
      mediaStatus: "ready",
    });
    const afterUndefined = await resolveArticleForMedia(db as never, articleId);
    expect(afterUndefined.ok && afterUndefined.article.external_refs).toEqual(initialRefs);

    // 3. updateArticleMediaContent z externalRefs zapisuje nową tablicę JSONB
    const withMedia = [
      ...initialRefs,
      {
        title: "Materiały prasowe: Producent",
        url: "https://press.example/maszyna",
        source: "press.example",
        kind: "media",
      },
    ];
    await updateArticleMediaContent(db as never, {
      articleId,
      externalRefs: withMedia,
    });
    const afterUpdate = await resolveArticleForMedia(db as never, articleId);
    expect(afterUpdate.ok && afterUpdate.article.external_refs).toEqual(withMedia);

    // 4. updateArticleMedia bez externalRefs (undefined) zachowuje bieżącą wartość
    await updateArticleMedia(db as never, {
      articleId,
      imageUrl: "https://media.kombain.pl/articles/media-7-test-12345678.webp",
      imageAttribution: "Fot. Producent",
      imageSourceUrl: "https://press.example/maszyna",
      mediaStatus: "ready",
    });
    const afterLegacyUndefined = await resolveArticleForMedia(db as never, articleId);
    expect(afterLegacyUndefined.ok && afterLegacyUndefined.article.external_refs).toEqual(withMedia);

    // 5. updateArticleMedia z externalRefs aktualizuję kolumnę (w tym wyczyszczenie do [])
    await updateArticleMedia(db as never, {
      articleId,
      imageUrl: "https://media.kombain.pl/articles/media-7-test-ai123456.webp",
      imageAttribution: null,
      imageSourceUrl: null,
      mediaStatus: "ai",
      externalRefs: [],
    });
    const afterLegacyClear = await resolveArticleForMedia(db as never, articleId);
    expect(afterLegacyClear.ok && afterLegacyClear.article.external_refs).toEqual([]);
  });

  // ---- SCHED-1: planowana publikacja (status = 'scheduled') ----

  it("migrate-scheduled-publishing.sql: idempotentny re-run ze starym nienazwanym CHECK bez 'scheduled' i zachowaniem chk_articles_category", async () => {
    const migration = readFileSync(
      new URL("../../deploy/sql/migrate-scheduled-publishing.sql", import.meta.url),
      "utf8"
    );
    const schema = "mig_scheduled_test";

    await db.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await db.query("CREATE SCHEMA " + schema);
    await db.query("SET search_path TO " + schema + ", public");

    try {
      await db.query(
        `CREATE TABLE articles (
           id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
           category_id UUID,
           status VARCHAR(20) NOT NULL,
           title VARCHAR(255) NOT NULL,
           slug VARCHAR(255) UNIQUE,
           source_url TEXT NOT NULL UNIQUE,
           published_at TIMESTAMPTZ,
           CONSTRAINT chk_articles_category CHECK (status = 'rejected' OR category_id IS NOT NULL)
         );`
      );
      await db.query(
        `ALTER TABLE articles ADD CONSTRAINT legacy_old_status_chk
         CHECK (status IN ('published', 'rejected', 'draft'));`
      );

      // Przed migracją 'scheduled' jest odrzucany.
      await expect(
        db.query(
          `INSERT INTO articles (category_id, status, title, slug, source_url)
           VALUES (uuid_generate_v4(), 'scheduled', 'Przed', 'przed', 'https://mig.example/sched-before')`
        )
      ).rejects.toMatchObject({ code: "23514" });

      // 2× idempotentne uruchomienie migracji.
      await db.query(migration);
      await db.query(migration);

      // Weryfikacja constraintów i indeksu.
      const { rows: constraints } = await db.query<{ conname: string }>(
        `SELECT c.conname FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace
         WHERE n.nspname = $1 AND t.relname = 'articles' AND c.contype = 'c'
         ORDER BY c.conname`,
        [schema]
      );
      const names = constraints.map((r) => r.conname);
      expect(names).toContain("articles_status_check");
      expect(names).toContain("chk_articles_category");
      expect(names).not.toContain("legacy_old_status_chk");

      const { rows: indexes } = await db.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'articles'`,
        [schema]
      );
      expect(indexes.map((r) => r.indexname)).toContain("idx_articles_scheduled_due");

      // 'scheduled' z kategorią działa; śmieć i brak kategorii dalej odrzucane.
      await db.query(
        `INSERT INTO articles (category_id, status, title, slug, source_url, published_at)
         VALUES (uuid_generate_v4(), 'scheduled', 'Po migracji', 'po-migracji', 'https://mig.example/sched-ok', NOW() + INTERVAL '2 hours')`
      );
      await expect(
        db.query(
          `INSERT INTO articles (category_id, status, title, slug, source_url)
           VALUES (uuid_generate_v4(), 'garbage', 'Smiec', 'smiec', 'https://mig.example/sched-bad')`
        )
      ).rejects.toMatchObject({ code: "23514", constraint: "articles_status_check" });
      await expect(
        db.query(
          `INSERT INTO articles (status, title, slug, source_url)
           VALUES ('scheduled', 'Bez kategorii', 'bez-kat', 'https://mig.example/sched-no-cat')`
        )
      ).rejects.toMatchObject({ code: "23514", constraint: "chk_articles_category" });

      // Przypadek 2: istniejący constraint o tej samej nazwie articles_status_check, ale bez 'scheduled'.
      await db.query("ALTER TABLE articles DROP CONSTRAINT articles_status_check");
      await db.query(
        `ALTER TABLE articles ADD CONSTRAINT articles_status_check
         CHECK (status IN ('published', 'rejected', 'draft')) NOT VALID`
      );
      await db.query(migration);
      await db.query(
        `INSERT INTO articles (category_id, status, title, slug, source_url)
         VALUES (uuid_generate_v4(), 'scheduled', 'Po naprawie nazwy', 'po-naprawie', 'https://mig.example/sched-renamed')`
      );
    } finally {
      await db.query("RESET search_path");
      await db.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    }
  });

  it("SCHED-1: scheduleArticle, unscheduleArticle i listScheduledArticles", async () => {
    const t1 = new Date("2027-02-01T10:00:00.000Z");
    const t2 = new Date("2027-02-01T08:00:00.000Z");
    const t3 = new Date("2027-02-01T12:00:00.000Z");

    const draftOk1 = (await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Draft OK 1",
      slug: "draft-ok-1",
      sourceUrl: "https://a.pl/sched-ok-1",
      mediaStatus: "ai",
      needsHumanCheck: false,
    }))!;
    const draftOk2 = (await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Draft OK 2",
      slug: "draft-ok-2",
      sourceUrl: "https://a.pl/sched-ok-2",
      mediaStatus: "ready",
      needsHumanCheck: false,
    }))!;
    const draftPending = (await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Draft pending",
      slug: "draft-pending",
      sourceUrl: "https://a.pl/sched-pending",
      mediaStatus: "pending_media",
      needsHumanCheck: false,
    }))!;
    const draftHuman = (await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Draft human",
      slug: "draft-human",
      sourceUrl: "https://a.pl/sched-human",
      mediaStatus: "ready",
      needsHumanCheck: true,
    }))!;
    const draftNoSlug = (await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Draft no slug",
      slug: null,
      sourceUrl: "https://a.pl/sched-no-slug",
      mediaStatus: "ready",
      needsHumanCheck: false,
    }))!;
    const pubId = (await insertArticle(db, {
      ...BASE,
      status: "published",
      categoryId,
      title: "Published",
      slug: "sched-pub",
      sourceUrl: "https://a.pl/sched-pub",
    }))!;
    const rejId = (await insertRejected(db, {
      title: "Rejected",
      sourceUrl: "https://a.pl/sched-rej",
      reason: "x",
      sourceId: null,
    }))!;

    // Odmowy
    await expect(scheduleArticle(db as never, draftPending, t1)).resolves.toBeNull();
    await expect(scheduleArticle(db as never, draftHuman, t1)).resolves.toBeNull();
    await expect(scheduleArticle(db as never, draftNoSlug, t1)).resolves.toBeNull();
    await expect(scheduleArticle(db as never, pubId, t1)).resolves.toBeNull();
    await expect(scheduleArticle(db as never, rejId, t1)).resolves.toBeNull();

    // Sukcesy + przesunięcie już zaplanowanego
    const s1 = await scheduleArticle(db as never, draftOk1, t1);
    const s2 = await scheduleArticle(db as never, draftOk2, t2);
    expect(s1).toMatchObject({ id: draftOk1, status: "scheduled", category_slug: "agroenergetyka" });
    expect(s2?.published_at?.toISOString()).toBe(t2.toISOString());

    const listed1 = await listScheduledArticles(db as never);
    expect(listed1.map((r) => r.id)).toEqual([draftOk2, draftOk1]);

    // Przesunięcie draftOk2 po draftOk1
    await scheduleArticle(db as never, draftOk2, t3);
    const listed2 = await listScheduledArticles(db as never);
    expect(listed2.map((r) => r.id)).toEqual([draftOk1, draftOk2]);

    // unscheduleArticle: cofa scheduled -> draft + published_at = NULL; odmawia published
    await expect(unscheduleArticle(db as never, pubId)).resolves.toBeNull();
    const unsched = await unscheduleArticle(db as never, draftOk1);
    expect(unsched).toMatchObject({ id: draftOk1, status: "draft", published_at: null });
    const listed3 = await listScheduledArticles(db as never);
    expect(listed3.map((r) => r.id)).toEqual([draftOk2]);
  });

  it("SCHED-1: promoteDueScheduledArticles promuje tylko due+kompletne, fetchBlockedDueScheduledArticles zwraca przeterminowane niekompletne", async () => {
    const dueReady = (await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Due ready",
      slug: "due-ready",
      sourceUrl: "https://a.pl/due-ready",
      mediaStatus: "ready",
      needsHumanCheck: false,
    }))!;
    const futureReady = (await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Future ready",
      slug: "future-ready",
      sourceUrl: "https://a.pl/future-ready",
      mediaStatus: "ai",
      needsHumanCheck: false,
    }))!;
    const duePending = (await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Due pending",
      slug: "due-pending",
      sourceUrl: "https://a.pl/due-pending",
      mediaStatus: "pending_media",
      needsHumanCheck: false,
    }))!;
    const dueNoSlug = (await insertArticle(db, {
      ...BASE,
      status: "draft",
      categoryId,
      title: "Due no slug",
      slug: null,
      sourceUrl: "https://a.pl/due-no-slug",
      mediaStatus: "ready",
      needsHumanCheck: true,
    }))!;

    await db.query(
      "UPDATE articles SET status = 'scheduled', published_at = NOW() - INTERVAL '5 minutes' WHERE id = ANY($1::uuid[])",
      [[dueReady, duePending, dueNoSlug]]
    );
    await db.query(
      "UPDATE articles SET status = 'scheduled', published_at = NOW() + INTERVAL '2 hours' WHERE id = $1",
      [futureReady]
    );

    const promoted = await promoteDueScheduledArticles(db as never);
    expect(promoted).toHaveLength(1);
    expect(promoted[0]).toMatchObject({
      id: dueReady,
      slug: "due-ready",
      title: "Due ready",
      category_slug: "agroenergetyka",
    });

    const blocked = await fetchBlockedDueScheduledArticles(db as never);
    expect(blocked.map((r) => r.id).sort()).toEqual([dueNoSlug, duePending].sort());
    const pendingRow = blocked.find((r) => r.id === duePending);
    const noSlugRow = blocked.find((r) => r.id === dueNoSlug);
    expect(pendingRow?.missing_reasons).toEqual(["pending_media"]);
    expect(noSlugRow?.missing_reasons).toEqual(["slug", "needs_human_check"]);

    // futureReady pozostał scheduled
    const remaining = await listScheduledArticles(db as never);
    expect(remaining.map((r) => r.id).sort()).toEqual([dueNoSlug, duePending, futureReady].sort());
  });

  it("SCHED-1: countPublishedLast24h, fetchHistoricalContext30d, dedup i publish=true dla przyszłego published_at", async () => {
    const pubNow = (await insertArticle(db, {
      ...BASE,
      status: "published",
      categoryId,
      title: "Pub now",
      slug: "sched-pub-now",
      sourceUrl: "https://a.pl/sched-cap-now",
    }))!;
    const pubFuture = (await insertArticle(db, {
      ...BASE,
      status: "published",
      categoryId,
      title: "Pub future",
      slug: "sched-pub-future",
      sourceUrl: "https://a.pl/sched-cap-future",
    }))!;
    await db.query("UPDATE articles SET published_at = NOW() + INTERVAL '6 hours' WHERE id = $1", [pubFuture]);

    const scheduledId = (await insertArticle(db, {
      ...BASE,
      status: "scheduled",
      categoryId,
      title: "Scheduled item",
      slug: "sched-item",
      sourceUrl: "https://a.pl/sched-item",
    }))!;
    await db.query("UPDATE articles SET published_at = NOW() + INTERVAL '3 hours' WHERE id = $1", [scheduledId]);

    // 1. countPublishedLast24h ignoruje scheduled i przyszłe published_at
    await expect(countPublishedLast24h(db as never)).resolves.toBe(1);

    // 2. fetchHistoricalContext30d obejmuje scheduled
    const history = await fetchHistoricalContext30d(db as never);
    expect(history.map((r) => r.title)).toContain("Scheduled item");
    expect(history.map((r) => r.title)).toContain("Pub now");

    // 3. checkUrlDuplicate i batchCheckKnownUrls chronią scheduled nawet przy allowDraftRetry / includeDrafts=false
    await expect(checkUrlDuplicate(db as never, "https://a.pl/sched-item", { allowDraftRetry: true })).resolves.toBe(
      true
    );
    const known = await batchCheckKnownUrls(db as never, ["https://a.pl/sched-item", "https://a.pl/brak"], {
      includeDrafts: false,
    });
    expect([...known]).toEqual(["https://a.pl/sched-item"]);

    // 4. listArticlesForMedia obsługuje status='scheduled' i 'all'
    const onlySched = await listArticlesForMedia(db as never, { status: "scheduled" });
    expect(onlySched.map((r) => r.id)).toEqual([scheduledId]);

    // 5. updateArticleMedia i updateArticleMediaContent z publish=true zastępują przyszłe published_at przez NOW()
    const beforeMs = Date.now();
    const updated1 = await updateArticleMedia(db as never, {
      articleId: scheduledId,
      imageUrl: "https://media.kombain.pl/articles/sched-item-12345678.webp",
      imageAttribution: null,
      imageSourceUrl: null,
      mediaStatus: "ai",
      publish: true,
    });
    expect(updated1?.status).toBe("published");
    expect(updated1?.published_at!.getTime()).toBeLessThanOrEqual(Date.now() + 5000);
    expect(updated1?.published_at!.getTime()).toBeGreaterThanOrEqual(beforeMs - 5000);

    const updated2 = await updateArticleMediaContent(db as never, {
      articleId: pubFuture,
      mediaStatus: "ready",
      publish: true,
    });
    expect(updated2?.status).toBe("published");
    expect(updated2?.published_at!.getTime()).toBeLessThanOrEqual(Date.now() + 5000);
    expect(updated2?.published_at!.getTime()).toBeGreaterThanOrEqual(beforeMs - 5000);

    // Past published_at zostaje zachowane bez zmian
    const fixedPast = new Date("2026-10-01T12:00:00.000Z");
    await db.query("UPDATE articles SET published_at = $2 WHERE id = $1", [pubNow, fixedPast]);
    const updatedPast = await updateArticleMediaContent(db as never, {
      articleId: pubNow,
      mediaStatus: "ready",
      publish: true,
    });
    expect(updatedPast?.published_at?.toISOString()).toBe(fixedPast.toISOString());
  });
});

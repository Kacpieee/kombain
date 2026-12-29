import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { QueryResult, QueryResultRow } from "pg";
import type { Queryable } from "./queries.js";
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

describe("candidates: parametryzacja i sanityzacja wejść", () => {
  it("źródło candidates.ts nie zawiera interpolacji SQL", () => {
    const source = readFileSync(new URL("./candidates.ts", import.meta.url), "utf8");
    expect(source).not.toContain("{{");
    expect(source).not.toContain("${");
  });

  it("upsertCandidates: pusta tablica nie odpytuje bazy", async () => {
    const { db, calls } = makeDb();
    await expect(upsertCandidates(db, [])).resolves.toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("upsertCandidates: pomija puste URL/tytuł i deduplikuje po sourceUrl", async () => {
    const { db, calls } = makeDb([
      { id: "c1" },
      { id: "c2" },
    ]);
    const inserted = await upsertCandidates(db, [
      { sourceUrl: "https://a.pl/1", originalTitle: "Pierwszy" },
      { sourceUrl: "https://a.pl/1", originalTitle: "Duplikat URL" },
      { sourceUrl: "   ", originalTitle: "Pusty URL" },
      { sourceUrl: "https://a.pl/2", originalTitle: "  " },
      { sourceUrl: "https://a.pl/3", originalTitle: "Trzeci" },
    ]);

    expect(inserted).toBe(2);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.values?.[1]).toEqual(["https://a.pl/1", "https://a.pl/3"]);
    expect(calls[0]?.values?.[2]).toEqual(["Pierwszy", "Trzeci"]);
  });

  it("upsertCandidates: jeden parametryzowany INSERT z unnest i ON CONFLICT DO NOTHING", async () => {
    const { db, calls } = makeDb([{ id: "c1" }]);
    await upsertCandidates(db, [{ sourceUrl: "https://a.pl/x", originalTitle: "X", sourceId: null }]);

    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("INSERT INTO candidates");
    expect(sql).toContain("unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::timestamptz[])");
    expect(sql).toContain("ON CONFLICT (source_url) DO NOTHING");
    expect(calls[0]?.values).toHaveLength(5);
  });

  it("upsertCandidates: przycina tytuł do 500 i snippet do 2000 znaków", async () => {
    const { db, calls } = makeDb([{ id: "c1" }]);
    await upsertCandidates(db, [
      { sourceUrl: "https://a.pl/long", originalTitle: "T".repeat(900), snippet: "S".repeat(5000) },
    ]);

    const titles = calls[0]?.values?.[2] as string[];
    const snippets = calls[0]?.values?.[3] as Array<string | null>;
    expect(titles[0]).toHaveLength(500);
    expect(snippets[0]).toHaveLength(2000);
  });

  it("upsertCandidates: Invalid Date i niepoprawny string daty stają się NULL", async () => {
    const { db, calls } = makeDb([{ id: "c1" }, { id: "c2" }, { id: "c3" }]);
    await upsertCandidates(db, [
      { sourceUrl: "https://a.pl/d1", originalTitle: "A", pubDate: new Date(Number.NaN) },
      { sourceUrl: "https://a.pl/d2", originalTitle: "B", pubDate: "nie-data" },
      { sourceUrl: "https://a.pl/d3", originalTitle: "C", pubDate: "2026-02-01T10:00:00.000Z" },
    ]);

    const pubDates = calls[0]?.values?.[4] as Array<Date | null>;
    expect(pubDates[0]).toBeNull();
    expect(pubDates[1]).toBeNull();
    expect(pubDates[2]).toBeInstanceOf(Date);
  });

  it("fetchNewCandidates: kolejność wg priorytetu źródła, LEFT JOIN, filtr sourceId przed LIMIT $1", async () => {
    const { db, calls } = makeDb();
    await fetchNewCandidates(db);

    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("LEFT JOIN sources s ON s.id = c.source_id");
    expect(sql).toContain("COALESCE(s.priority, 5) AS source_priority");
    expect(sql).toContain("WHERE c.status = 'new'");
    expect(sql).toContain("AND ($2::uuid IS NULL OR c.source_id = $2::uuid)");
    expect(sql).toContain("ORDER BY COALESCE(s.priority, 5) DESC");
    expect(sql).toContain("LIMIT $1");
    expect(calls[0]?.values).toEqual([100, null]);

    const filtered = makeDb();
    await fetchNewCandidates(filtered.db, 25, { sourceId: " 00000000-0000-0000-0000-000000000001 " });
    expect(filtered.calls[0]?.values).toEqual([25, "00000000-0000-0000-0000-000000000001"]);
  });

  it("fetchNewCandidates: limit klamrowany 1..500 z fallbackiem 100", async () => {
    const cases: Array<[number, number]> = [
      [0, 1],
      [-3, 1],
      [9999, 500],
      [12.9, 12],
      [Number.NaN, 100],
      [Number.POSITIVE_INFINITY, 100],
    ];
    for (const [input, expected] of cases) {
      const { db, calls } = makeDb();
      await fetchNewCandidates(db, input);
      expect(calls[0]?.values).toEqual([expected, null]);
    }
  });

  it("countNewCandidates: liczy kandydatów 'new' z opcjonalnym sourceId", async () => {
    const { db, calls } = makeDb([{ count: "7" }]);
    await expect(countNewCandidates(db)).resolves.toBe(7);
    expect(calls[0]?.sql).toContain("WHERE status = 'new'");
    expect(calls[0]?.sql).toContain("($1::uuid IS NULL OR source_id = $1::uuid)");
    expect(calls[0]?.values).toEqual([null]);

    const filtered = makeDb([{ count: "2" }]);
    await expect(countNewCandidates(filtered.db, { sourceId: "00000000-0000-0000-0000-000000000001" })).resolves.toBe(2);
    expect(filtered.calls[0]?.values).toEqual(["00000000-0000-0000-0000-000000000001"]);

    const invalid = makeDb([{ count: "abc" }]);
    await expect(countNewCandidates(invalid.db)).resolves.toBe(0);
  });

  it("saveCandidateScores: pusta tablica nie odpytuje bazy", async () => {
    const { db, calls } = makeDb();
    await expect(saveCandidateScores(db, [])).resolves.toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("saveCandidateScores: guard status pozwala tylko na new/scored", async () => {
    const { db, calls } = makeDb([{ id: "c1" }]);
    await saveCandidateScores(db, [{ id: "c1", score: 7 }]);

    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("UPDATE candidates c SET");
    expect(sql).toContain("AND c.status IN ('new', 'scored')");
    expect(sql).toContain("$1::uuid[]");
    expect(sql).toContain("$2::smallint[]");
  });

  it("saveCandidateScores: normalizuje clusterKey, score i status", async () => {
    const { db, calls } = makeDb([{ id: "c1" }]);
    await saveCandidateScores(db, [
      { id: "c1", score: 12, clusterKey: "  Agri-PV  ", status: "skipped", category: " Agroenergetyka " },
    ]);

    expect(calls[0]?.values?.[1]).toEqual([10]);
    expect(calls[0]?.values?.[2]).toEqual([null]);
    expect(calls[0]?.values?.[3]).toEqual(["Agroenergetyka"]);
    expect(calls[0]?.values?.[4]).toEqual(["agri-pv"]);
    expect(calls[0]?.values?.[5]).toEqual(["skipped"]);
  });

  it("saveCandidateScores: score NaN/Infinity → NULL, status domyślnie 'scored'", async () => {
    const { db, calls } = makeDb([{ id: "c1" }, { id: "c2" }]);
    await saveCandidateScores(db, [
      { id: "c1", score: Number.NaN },
      { id: "c2", score: Number.POSITIVE_INFINITY, status: "garbage" as never },
    ]);

    expect(calls[0]?.values?.[1]).toEqual([null, null]);
    expect(calls[0]?.values?.[5]).toEqual(["scored", "scored"]);
  });

  it("saveCandidateScores: przycina scoreReason do 1000, category do 100 i klaster do 120 znaków", async () => {
    const { db, calls } = makeDb([{ id: "c1" }]);
    await saveCandidateScores(db, [
      { id: "c1", scoreReason: "R".repeat(1200), category: "C".repeat(140), clusterKey: "K".repeat(200) },
    ]);

    expect((calls[0]?.values?.[2] as string[])[0]).toHaveLength(1000);
    expect((calls[0]?.values?.[3] as string[])[0]).toHaveLength(100);
    expect((calls[0]?.values?.[4] as string[])[0]).toHaveLength(120);
  });

  it("fetchTopScoredCandidates: DISTINCT ON per klaster + filtry sourceId/category przed LIMIT", async () => {
    const { db, calls } = makeDb();
    await fetchTopScoredCandidates(db);

    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("DISTINCT ON (COALESCE(c.cluster_key, c.id::text))");
    expect(sql).toContain("AND ($2::uuid IS NULL OR c.source_id = $2::uuid)");
    expect(sql).toContain("AND ($3::varchar IS NULL OR c.category = $3::varchar)");
    expect(sql).toContain("c2.status IN ('done', 'processing')");
    expect(sql).toContain("LIMIT $1");
    expect(calls[0]?.values).toEqual([10, null, null]);

    const filtered = makeDb();
    await fetchTopScoredCandidates(filtered.db, 5, {
      sourceId: "00000000-0000-0000-0000-000000000002",
      category: " Agroenergetyka ",
    });
    expect(filtered.calls[0]?.values).toEqual([5, "00000000-0000-0000-0000-000000000002", "Agroenergetyka"]);
  });

  it("fetchTopScoredCandidates: limit klamrowany 1..100 z fallbackiem 10", async () => {
    const cases: Array<[number, number]> = [
      [0, 1],
      [500, 100],
      [5.9, 5],
      [Number.NaN, 10],
    ];
    for (const [input, expected] of cases) {
      const { db, calls } = makeDb();
      await fetchTopScoredCandidates(db, input);
      expect(calls[0]?.values).toEqual([expected, null, null]);
    }
  });

  it("fetchClusterCandidates: pusty klaster nie odpytuje bazy", async () => {
    const { db, calls } = makeDb();
    await expect(fetchClusterCandidates(db, "   ")).resolves.toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("fetchClusterCandidates: normalizuje klaster, klamruje limit 1..20 i przekazuje sourceId (bez filtra kategorii)", async () => {
    const { db, calls } = makeDb();
    await fetchClusterCandidates(db, "  Agri-PV  ", 9999);

    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("WHERE c.cluster_key = $1");
    expect(sql).toContain("AND c.status = 'scored'");
    expect(sql).toContain("AND ($3::uuid IS NULL OR c.source_id = $3::uuid)");
    expect(sql).not.toContain("c.category =");
    expect(calls[0]?.values).toEqual(["agri-pv", 20, null]);

    const fallback = makeDb();
    await fetchClusterCandidates(fallback.db, "agri-pv", Number.NaN, {
      sourceId: "00000000-0000-0000-0000-000000000003",
    });
    expect(fallback.calls[0]?.values).toEqual(["agri-pv", 3, "00000000-0000-0000-0000-000000000003"]);
  });

  it("fetchRecentClusters: zwraca klucze klastrów z parametryzowanym oknem czasu i limitem", async () => {
    const { db, calls } = makeDb([{ cluster_key: "agri-pv" }, { cluster_key: "drony-rtk" }]);

    await expect(fetchRecentClusters(db, 48, 50)).resolves.toEqual(["agri-pv", "drony-rtk"]);

    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("SELECT cluster_key");
    expect(sql).toContain("WHERE cluster_key IS NOT NULL");
    expect(sql).toContain("AND status IN ('scored', 'processing', 'done')");
    expect(sql).toContain("($1 || ' hours')::interval");
    expect(sql).toContain("GROUP BY cluster_key");
    expect(sql).toContain("ORDER BY MAX(updated_at) DESC");
    expect(sql).toContain("LIMIT $2");
    expect(calls[0]?.values).toEqual([48, 50]);
  });

  it("fetchRecentClusters: klamruje godziny 1..720 i limit 1..100 z fallbackami 48/50", async () => {
    const defaults = makeDb();
    await fetchRecentClusters(defaults.db);
    expect(defaults.calls[0]?.values).toEqual([48, 50]);

    const clamped = makeDb();
    await fetchRecentClusters(clamped.db, 0, 0);
    expect(clamped.calls[0]?.values).toEqual([1, 1]);

    const tooBig = makeDb();
    await fetchRecentClusters(tooBig.db, 99999, 99999);
    expect(tooBig.calls[0]?.values).toEqual([720, 100]);

    const notANumber = makeDb();
    await fetchRecentClusters(notANumber.db, Number.NaN, Number.NaN);
    expect(notANumber.calls[0]?.values).toEqual([48, 50]);
  });

  it("updateCandidateStatus: pusta tablica nie odpytuje bazy", async () => {
    const emptyIds = makeDb();
    await expect(updateCandidateStatus(emptyIds.db, { ids: [] }, "done")).resolves.toBe(0);
    expect(emptyIds.calls).toHaveLength(0);

    const emptyUrls = makeDb();
    await expect(updateCandidateStatus(emptyUrls.db, { urls: [] }, "done")).resolves.toBe(0);
    expect(emptyUrls.calls).toHaveLength(0);
  });

  it("updateCandidateStatus: rozróżnia selektor po ids i po urls", async () => {
    const byIds = makeDb([{ id: "c1" }]);
    await updateCandidateStatus(byIds.db, { ids: ["c1"] }, "processing");
    expect(byIds.calls[0]?.sql).toContain("WHERE id = ANY($2::uuid[])");
    expect(byIds.calls[0]?.values).toEqual(["processing", ["c1"]]);

    const byUrls = makeDb([{ id: "c1" }, { id: "c2" }]);
    await updateCandidateStatus(byUrls.db, { urls: ["https://a.pl/1", "https://a.pl/1"] }, "done");
    expect(byUrls.calls[0]?.sql).toContain("WHERE source_url = ANY($2::text[])");
    expect(byUrls.calls[0]?.values).toEqual(["done", ["https://a.pl/1"]]);
  });

  it("requeueCandidateWithCategory: guard processing/scored, puste wejście nie odpytuje DB", async () => {
    const empty = makeDb();
    await expect(requeueCandidateWithCategory(empty.db, " ", "Agroenergetyka")).resolves.toBe(0);
    await expect(requeueCandidateWithCategory(empty.db, "c1", " ")).resolves.toBe(0);
    expect(empty.calls).toHaveLength(0);

    const { db, calls } = makeDb([{ id: "c1" }]);
    await expect(requeueCandidateWithCategory(db, "c1", " Agroenergetyka ")).resolves.toBe(1);
    expect(calls[0]?.sql).toContain("SET category = $2::varchar, status = 'scored'");
    expect(calls[0]?.sql).toContain("WHERE id = $1::uuid AND status IN ('processing', 'scored')");
    expect(calls[0]?.values).toEqual(["c1", "Agroenergetyka"]);
  });

  it("resetStaleProcessingCandidates: klamruje minuty i odzyskuje 'processing'", async () => {
    const { db, calls } = makeDb([{ id: "c1" }]);
    await resetStaleProcessingCandidates(db, 0);

    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("SET status = 'scored'");
    expect(sql).toContain("WHERE status = 'processing'");
    expect(calls[0]?.values).toEqual([1]);

    const fallback = makeDb();
    await resetStaleProcessingCandidates(fallback.db, Number.NaN);
    expect(fallback.calls[0]?.values).toEqual([60]);

    const tooBig = makeDb();
    await resetStaleProcessingCandidates(tooBig.db, 99999);
    expect(tooBig.calls[0]?.values).toEqual([10080]);
  });

  it("expireStaleCandidates: 'new'/'scored' → 'skipped' wg dni", async () => {
    const { db, calls } = makeDb([{ id: "c1" }]);
    await expireStaleCandidates(db, 0);

    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("SET status = 'skipped'");
    expect(sql).toContain("WHERE status IN ('new', 'scored')");
    expect(calls[0]?.values).toEqual([1]);

    const fallback = makeDb();
    await expireStaleCandidates(fallback.db, Number.NEGATIVE_INFINITY);
    expect(fallback.calls[0]?.values).toEqual([14]);

    const tooBig = makeDb();
    await expireStaleCandidates(tooBig.db, 99999);
    expect(tooBig.calls[0]?.values).toEqual([365]);
  });

  it("pruneTerminalCandidates: usuwa tylko terminalne starsze niż N dni", async () => {
    const { db, calls } = makeDb([{ id: "c1" }]);
    await pruneTerminalCandidates(db);

    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("DELETE FROM candidates");
    expect(sql).toContain("WHERE status IN ('done', 'skipped', 'rejected')");
    expect(sql).toContain("updated_at < NOW()");
    expect(calls[0]?.values).toEqual([30]);
  });
});

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FAILURE_BACKOFF_DAYS,
  FAILURE_PRUNE_DAYS,
  pruneExpiredFailures,
  type FailureQueryable,
} from "./failures.js";

function makeDb(rowCount: number | null = 0) {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const db: FailureQueryable = {
    async query(sql: string, values?: unknown[]) {
      calls.push({ sql, values });
      return { rows: [], rowCount } as never;
    },
  };
  return { db, calls };
}

describe("pruneExpiredFailures (unit, bez PG)", () => {
  it("domyślnie usuwa wpisy starsze niż 30 dni parametryzowanym SQL i zwraca rowCount", async () => {
    const { db, calls } = makeDb(4);

    const pruned = await pruneExpiredFailures(db);

    expect(pruned).toBe(4);
    expect(FAILURE_PRUNE_DAYS).toBe(30);
    expect(calls).toHaveLength(1);
    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("DELETE FROM article_failures");
    expect(sql).toContain("last_seen_at < NOW() - ($1 || ' days')::interval");
    expect(calls[0]?.values).toEqual([30]);
  });

  it("klamruje olderThanDays do [FAILURE_BACKOFF_DAYS, 365] i obsługuje niefinitywne wartości", async () => {
    const cases: Array<[number, number]> = [
      [0, FAILURE_BACKOFF_DAYS],
      [-5, FAILURE_BACKOFF_DAYS],
      [3, FAILURE_BACKOFF_DAYS],
      [14.9, 14],
      [Number.NaN, FAILURE_PRUNE_DAYS],
      [Number.POSITIVE_INFINITY, FAILURE_PRUNE_DAYS],
      [9999, 365],
    ];

    for (const [input, expected] of cases) {
      const { db, calls } = makeDb(0);
      await pruneExpiredFailures(db, input);
      expect(calls[0]?.values).toEqual([expected]);
    }
  });

  it("rowCount === null zwraca 0", async () => {
    const { db } = makeDb(null);
    await expect(pruneExpiredFailures(db, 30)).resolves.toBe(0);
  });

  it("źródło failures.ts nie zawiera interpolacji SQL ({{ ani ${)", () => {
    const source = readFileSync(new URL("./failures.ts", import.meta.url), "utf8");
    expect(source).not.toContain("{{");
    expect(source).not.toContain("${");
  });
});

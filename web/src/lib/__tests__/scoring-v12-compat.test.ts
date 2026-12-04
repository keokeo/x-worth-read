/**
 * v1.2 scoring scale (100% 纯正文: 一手实证 40 + 信息密度 35 + 逻辑诚实 25; replies
 * and engagement removed) and its compatibility contracts:
 *  1. every API response still passes the FROZEN v1.1 extension validator
 *     (`fixtures/v11-client`, verbatim from git 8573453) with the same total / grade;
 *  2. legacy v1 rows are converted on read, deterministically, without touching
 *     the stored data.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as leaderboardGet } from "@/app/api/leaderboard/route";
import { POST as batchPost } from "@/app/api/ratings/batch/route";
import { POST as ratePost } from "@/app/api/rate/route";
import {
  buildModelUserPayload,
  computeScore,
  CONTENT_MAX,
  CONTENT_PARTS,
  CONTENT_RUBRIC,
  convertLegacyContent,
  gradeFromScore,
  LEGACY_V1_WEIGHTS,
  normalizePenalties,
  resolveRecordScore,
  SCORING_VERSION,
  toLegacyBreakdown,
  type ContentParts,
  type RatingPenalty,
} from "../../shared/scoring";
import { SqliteStorage } from "../db";
import { clearInflightEntriesForTests } from "../inflight";
import type { RatingRecord } from "../types";
import { toWireRecord } from "../wire";
import {
  validateBatchRatingsResponse as v11ValidateBatch,
  validateRateApiResponse as v11ValidateRate,
  validateRatingRecord as v11ValidateRecord,
} from "./fixtures/v11-client/security";

const pen = (type: string, points: number): unknown => ({ type, points, label: "标签", reason: "依据" });
const PENALTY_SETS: RatingPenalty[][] = [
  [],
  normalizePenalties([pen("soft_ad", -8)]),
  normalizePenalties([pen("ai_fluff", -15), pen("soft_ad", -15), pen("clickbait_anxiety", -10)]),
];

const METRICS = {
  likes: 10,
  bookmarks: 20,
  replies: 3,
  retweets: 1,
  views: 1000,
  char_len: 3000,
  estimated_read_mins: 6,
  bookmark_to_like_ratio: 2,
  reply_to_like_ratio: 0.3,
  engagement_rate_pct: 3.4,
};

/** Two different ways of reaching each content total (greedy front / back). */
function splitContent(total: number, fromBack = false): ContentParts {
  const keys = fromBack ? [...CONTENT_PARTS].reverse() : CONTENT_PARTS;
  const parts = {} as ContentParts;
  let rest = total;
  for (const k of keys) {
    parts[k] = Math.min(CONTENT_RUBRIC[k].max, rest);
    rest -= parts[k];
  }
  return parts;
}

function makeRecord(
  tweetId: string,
  breakdown: { content?: number; parts?: ContentParts | null },
  penalties: RatingPenalty[] = []
): RatingRecord {
  const score = computeScore(breakdown, penalties);
  return {
    tweet_id: tweetId,
    url: `https://x.com/tester/status/${tweetId}`,
    author_name: "Tester",
    author_handle: "tester",
    author_avatar: null,
    title: "标题",
    is_article: true,
    char_len: 3000,
    estimated_read_mins: 6,
    metrics: METRICS,
    scoring_version: SCORING_VERSION,
    grade: score.grade,
    total_score: score.total_score,
    breakdown: score.breakdown,
    penalties,
    penalty_total: score.penalty_total,
    tags: ["实战"],
    verdict: "值得读",
    unique_value: "有数据",
    model: "gemini-4-hydrogen",
    usage: null,
    rated_at: "2026-12-05T00:00:00.000Z",
    expires_at: "2099-01-01T00:00:00.000Z",
  };
}

describe("v1.2 scale: 100% pure content", () => {
  it("the content rubric lives in one constant and sums to 100", () => {
    expect(CONTENT_RUBRIC).toEqual({
      evidence: { max: 40, label: "一手实证" },
      density: { max: 35, label: "信息密度" },
      honesty: { max: 25, label: "逻辑诚实" },
    });
    expect(CONTENT_PARTS.reduce((s, k) => s + CONTENT_RUBRIC[k].max, 0)).toBe(CONTENT_MAX);
    expect(CONTENT_MAX).toBe(100);
    expect(SCORING_VERSION).toBe(2);
  });

  it("total = clamp(sum(parts), 0, 100) + penalty_total, clamped to 0–100", () => {
    expect(computeScore({ parts: splitContent(100) })).toMatchObject({ total_score: 100, grade: "S" });
    expect(computeScore({ parts: splitContent(100) }, PENALTY_SETS[2])).toMatchObject({
      penalty_total: -30,
      total_score: 70,
      grade: "B",
    });
    expect(computeScore({ parts: splitContent(0) }, PENALTY_SETS[2])).toMatchObject({ total_score: 0, grade: "C" });
  });

  it.each([
    [85, "S"],
    [84, "A"],
    [75, "A"],
    [74, "B"],
    [60, "B"],
    [59, "C"],
  ])("content %i → %s (grade lines unchanged)", (total, grade) => {
    expect(computeScore({ parts: splitContent(total) })).toMatchObject({ total_score: total, grade });
    expect(computeScore({ parts: splitContent(total, true) })).toMatchObject({ total_score: total, grade });
  });

  it("cold-start fairness: the model payload carries no engagement, replies or author data", () => {
    const payload = buildModelUserPayload({ title: "标题", content: "正文".repeat(4000) });
    expect(Object.keys(payload).sort()).toEqual([
      "content",
      "content_truncated",
      "estimated_read_mins",
      "full_char_len",
      "title",
    ]);
    expect(payload).toMatchObject({ content_truncated: true, full_char_len: 8000, estimated_read_mins: 15 });
    const text = JSON.stringify(payload);
    for (const banned of ["likes", "bookmarks", "retweets", "views", "replies", "ratio", "engagement", "author"]) {
      expect(text).not.toContain(banned);
    }
  });
});

describe("legacy v1 → v1.2 conversion (read-time, deterministic)", () => {
  it("content_new = round(content_45 × 100 / 45): 45→100, 0→0, 22→49, 38→84", () => {
    expect(convertLegacyContent(45)).toBe(100);
    expect(convertLegacyContent(0)).toBe(0);
    expect(convertLegacyContent(22)).toBe(49);
    expect(convertLegacyContent(38)).toBe(84);
    // out-of-range input is clamped first (never exceeds the new scale)
    expect(convertLegacyContent(99)).toBe(100);
    expect(convertLegacyContent(-3)).toBe(0);
  });

  it("is monotonic and stays inside 0–100 for every legacy value", () => {
    let prev = -1;
    for (let c = 0; c <= LEGACY_V1_WEIGHTS.content; c += 1) {
      const v = convertLegacyContent(c);
      expect(v).toBeGreaterThanOrEqual(prev);
      expect(v).toBeLessThanOrEqual(CONTENT_MAX);
      prev = v;
    }
  });

  it("v1.1 records: old formula must reconcile, then replies & engagement are dropped and the total recomputed", () => {
    const penalties = normalizePenalties([pen("soft_ad", -8)]);
    const legacy = { content_45: 38, replies_35: 27, metrics_20: 17 }; // old 82 - 8 = 74 B
    expect(
      resolveRecordScore({ grade: "B", total_score: 74, breakdown: legacy, penalties })
    ).toMatchObject({ breakdown: { content: 84, parts: null }, total_score: 76, grade: "A" });
    // tampered old total / grade / penalty_total → rejected
    expect(resolveRecordScore({ grade: "A", total_score: 82, breakdown: legacy, penalties })).toBeNull();
    expect(
      resolveRecordScore({ grade: "B", total_score: 74, breakdown: legacy, penalties, penalty_total: 0 })
    ).toBeNull();
    // out-of-range legacy component → rejected
    expect(
      resolveRecordScore({ grade: "B", total_score: 74, breakdown: { ...legacy, replies_35: 36 }, penalties })
    ).toBeNull();
  });

  it("v1.0 records (no penalty keys) convert without reconciling the historical total", () => {
    expect(
      resolveRecordScore({ grade: "A", total_score: 82, breakdown: { content_45: 45, replies_35: 0, metrics_20: 5 } })
    ).toMatchObject({ breakdown: { content: 100, parts: null }, total_score: 100, grade: "S", penalties: [] });
  });
});

describe("v1.1 client compatibility: legacy split of the pure-content score", () => {
  it("for every content 0–100: fields in range and sum preserved", () => {
    for (let c = 0; c <= CONTENT_MAX; c += 1) {
      const l = toLegacyBreakdown({ content: c, parts: null });
      expect(l.content_45 + l.replies_35 + l.metrics_20).toBe(c);
      expect(l.content_45).toBe(Math.min(45, c));
      expect(l.replies_35).toBeGreaterThanOrEqual(0);
      expect(l.replies_35).toBeLessThanOrEqual(35);
      expect(l.metrics_20).toBeGreaterThanOrEqual(0);
      expect(l.metrics_20).toBeLessThanOrEqual(20);
    }
  });

  it("INVARIANT: every wire record passes the frozen v1.1 validator with the same total & grade", () => {
    let checked = 0;
    for (let c = 0; c <= CONTENT_MAX; c += 1) {
      for (const parts of [splitContent(c), splitContent(c, true), null]) {
        for (const penalties of PENALTY_SETS) {
          const record = makeRecord("2126661354790790001", { content: c, parts }, penalties);
          const wire = JSON.parse(JSON.stringify(toWireRecord(record)));
          const v11 = v11ValidateRecord(wire);
          expect(v11, `c=${c} p=${record.penalty_total}`).not.toBeNull();
          expect(v11!.total_score).toBe(record.total_score);
          expect(v11!.grade).toBe(record.grade);
          expect(v11!.grade).toBe(gradeFromScore(record.total_score));
          expect(v11!.penalty_total).toBe(record.penalty_total);
          // …and the v1.2 reader recovers exactly the new breakdown from the same payload.
          expect(resolveRecordScore(wire)).toMatchObject({
            breakdown: record.breakdown,
            total_score: record.total_score,
            grade: record.grade,
          });
          checked += 1;
        }
      }
    }
    expect(checked).toBe(101 * 3 * PENALTY_SETS.length);
  });

  it("wire records carry the v1.1 reply fields as a fixed notice, never real reply data", () => {
    const parts = { evidence: 30, density: 25, honesty: 15 };
    const wire = toWireRecord(makeRecord("2126661354790790002", { parts }));
    expect(wire).toMatchObject({
      scoring_version: 2,
      breakdown: { content: 70, parts, content_45: 45, replies_35: 25, metrics_20: 0 },
      replies_source: "unavailable",
      replies_notice: null,
      water_reply_count: 0,
      substantive_reply_count: 0,
    });
    expect(wire.reply_sentiment).toContain("纯正文评分");
  });
});

describe("API routes: every response passes the frozen v1.1 validator", () => {
  let storage: SqliteStorage;
  let prevDb: unknown;

  beforeEach(() => {
    prevDb = (globalThis as { __xWorthReadDb?: unknown }).__xWorthReadDb;
    storage = new SqliteStorage(":memory:");
    (globalThis as { __xWorthReadDb?: unknown }).__xWorthReadDb = storage;
  });

  afterEach(async () => {
    clearInflightEntriesForTests();
    (globalThis as { __xWorthReadDb?: unknown }).__xWorthReadDb = prevDb;
    await storage.close();
  });

  const rawDb = () =>
    (storage as unknown as {
      db: { prepare(sql: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): unknown } };
    }).db;

  /** Inserts a raw pre-v1.2 row (scoring_version NULL) exactly as v1.1 stored it. */
  function insertLegacyRow(tweetId: string, penaltiesJson: string | null, total: number, grade: string) {
    rawDb()
      .prepare(
        `INSERT INTO ratings (tweet_id, url, author_name, author_handle, author_avatar, title, is_article,
          char_len, estimated_read_mins, metrics_json, grade, total_score, content_45, replies_35, metrics_20,
          tags_json, verdict, reply_sentiment, unique_value, replies_source, replies_notice, water_reply_count,
          substantive_reply_count, model, usage_json, rated_at, expires_at, penalties_json)
         VALUES (?, ?, 'Old', 'old', NULL, '旧缓存', 1, 3000, 6, ?, ?, ?, 38, 27, 17, '["旧"]', '旧判词',
          '旧风向', '旧干货', 'twitterapi.io', NULL, 3, 9, 'gemini-4-hydrogen', NULL,
          '2026-12-04T00:00:00.000Z', '2099-01-01T00:00:00.000Z', ?)`
      )
      .run(tweetId, `https://x.com/old/status/${tweetId}`, JSON.stringify(METRICS), grade, total, penaltiesJson);
  }

  it("batch / leaderboard / rate (cache hit) responses: v1.1 accepts them, totals match the new scale", async () => {
    await storage.saveRating(
      makeRecord("2126661354790790101", { parts: { evidence: 35, density: 31, honesty: 22 } }, PENALTY_SETS[1])
    );
    await storage.saveRating(makeRecord("2126661354790790102", { parts: { evidence: 18, density: 15, honesty: 12 } }));
    insertLegacyRow("2126661354790790103", JSON.stringify([pen("soft_ad", -8)]), 74, "B");
    insertLegacyRow("2126661354790790104", null, 82, "A");
    // Expected new-scale totals: 88-8=80 A, 45 C, 84-8=76 A, 84 A
    const expected: Record<string, [number, string]> = {
      "2126661354790790101": [80, "A"],
      "2126661354790790102": [45, "C"],
      "2126661354790790103": [76, "A"],
      "2126661354790790104": [84, "A"],
    };
    const ids = Object.keys(expected);

    const batchRes = await batchPost(
      new Request("http://localhost:3000/api/ratings/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tweet_ids: ids }),
      })
    );
    const batchJson = await batchRes.json();
    const v11Batch = v11ValidateBatch(batchJson);
    expect(Object.keys(v11Batch ?? {}).sort()).toEqual(ids);
    for (const id of ids) {
      expect([v11Batch![id].total_score, v11Batch![id].grade]).toEqual(expected[id]);
      expect(batchJson.ratings[id].scoring_version).toBe(2);
    }
    expect(batchJson.ratings["2126661354790790101"].breakdown.parts).toEqual({ evidence: 35, density: 31, honesty: 22 });
    expect(batchJson.ratings["2126661354790790104"].breakdown.parts).toBeNull();

    const boardRes = await leaderboardGet(new Request("http://localhost:3000/api/leaderboard?view=all"));
    const board = await boardRes.json();
    // Ranked by the converted score.
    expect(board.items.map((i: { tweet_id: string }) => i.tweet_id)).toEqual([
      "2126661354790790104",
      "2126661354790790101",
      "2126661354790790103",
      "2126661354790790102",
    ]);
    for (const item of board.items) {
      const v11 = v11ValidateRecord(item);
      expect(v11).not.toBeNull();
      expect([v11!.total_score, v11!.grade]).toEqual(expected[item.tweet_id]);
    }

    for (const id of ids) {
      const rateRes = await ratePost(
        new Request("http://localhost:3000/api/rate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tweet_id: id }),
        })
      );
      expect(rateRes.status).toBe(200);
      const rateJson = await rateRes.json();
      expect(rateJson.cached).toBe(true);
      const v11 = v11ValidateRate(rateJson, id);
      expect(v11).not.toBeNull();
      expect([v11!.rating.total_score, v11!.rating.grade]).toEqual(expected[id]);
      // No real reply data ever leaves the server any more.
      expect(rateJson.rating.replies_source).toBe("unavailable");
      expect(rateJson.rating.water_reply_count).toBe(0);
      expect(rateJson.rating.reply_sentiment).not.toBe("旧风向");
    }
  });

  it("stored data is never rewritten: legacy rows keep their raw v1 columns", async () => {
    insertLegacyRow("2126661354790790105", null, 82, "A");
    await storage.getRatingsBatch(["2126661354790790105"]);
    await storage.listLeaderboard();
    expect(
      rawDb()
        .prepare(`SELECT total_score, grade, content_45, replies_35, scoring_version FROM ratings WHERE tweet_id = ?`)
        .get("2126661354790790105")
    ).toMatchObject({ total_score: 82, grade: "A", content_45: 38, replies_35: 27, scoring_version: null });
  });

  it("new rows store scoring_version 2, the sub-dimensions and a rollback-safe legacy split", async () => {
    await storage.saveRating(
      makeRecord("2126661354790790106", { parts: { evidence: 35, density: 31, honesty: 22 } }, PENALTY_SETS[1])
    );
    const row = rawDb()
      .prepare(`SELECT * FROM ratings WHERE tweet_id = ?`)
      .get("2126661354790790106") as Record<string, number | string>;
    expect(row).toMatchObject({
      scoring_version: 2,
      total_score: 80,
      grade: "A",
      content_45: 45,
      replies_35: 35,
      metrics_20: 8,
      replies_source: "unavailable",
      water_reply_count: 0,
    });
    expect(JSON.parse(String(row.content_parts_json))).toEqual({ evidence: 35, density: 31, honesty: 22 });
    // Old-formula reconciliation of the stored columns gives the same total (v1.1 backend rollback).
    expect(Number(row.content_45) + Number(row.replies_35) + Number(row.metrics_20) - 8).toBe(80);
  });

  it("a v2 row with tampered sub-dimensions or corrupted parts JSON is never served", async () => {
    await storage.saveRating(makeRecord("2126661354790790107", { parts: { evidence: 35, density: 31, honesty: 22 } }));
    await storage.saveRating(makeRecord("2126661354790790108", { parts: { evidence: 35, density: 31, honesty: 22 } }));
    rawDb()
      .prepare(`UPDATE ratings SET content_parts_json = ? WHERE tweet_id = ?`)
      .run(JSON.stringify({ evidence: 40, density: 31, honesty: 22 }), "2126661354790790107");
    rawDb().prepare(`UPDATE ratings SET content_parts_json = '{oops' WHERE tweet_id = ?`).run("2126661354790790108");
    expect(await storage.getRatingsBatch(["2126661354790790107", "2126661354790790108"])).toEqual({});
  });
});

describe("rolling deploy / rollback: a v1.1 instance overwrites a v1.2 row", () => {
  it("row keeps scoring_version 2 but carries v1 data → read as legacy and converted, never mis-read", async () => {
    const storage = new SqliteStorage(":memory:");
    try {
      await storage.saveRating(makeRecord("2126661354790790201", { parts: { evidence: 35, density: 31, honesty: 22 } }));
      // Simulate the v1.1 upsert (it does not know the new columns): real v1 columns + model text.
      const db = (storage as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db;
      db.prepare(
        `UPDATE ratings SET content_45 = 40, replies_35 = 30, metrics_20 = 18, total_score = 88, grade = 'S',
           reply_sentiment = '评论区多为实操追问', replies_source = 'twitterapi.io', penalties_json = '[]'
         WHERE tweet_id = ?`
      ).run("2126661354790790201");
      // v1: 40/30/18 = 88 S → v1.2: round(40×100/45)=89 → 89 S (not the stale stored sub-dimensions)
      expect(await storage.getCachedRating("2126661354790790201")).toMatchObject({
        breakdown: { content: 89, parts: null },
        total_score: 89,
        grade: "S",
      });
    } finally {
      await storage.close();
    }
  });
});

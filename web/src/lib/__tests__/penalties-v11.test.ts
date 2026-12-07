import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACTION_LABELS,
  GRADE_SHORT_LABELS,
  actionLabelFor,
  computePenaltyTotal,
  computeScore,
  formatPenaltySummary,
  gradeFromScore,
  normalizePenalties,
  resolveRecordScore,
  SCORING_VERSION,
  sanitizeShortText,
  type RatingPenalty,
} from "../../shared/scoring";
import {
  PostgresStorage,
  SqliteStorage,
  parseStoredPenalties,
  type PgPoolLike,
} from "../db";
import {
  ModelOutputInvalidError,
  isPersistableRating,
  normalizeAndClampModelRating,
} from "../layer1";
import type { RatingRecord } from "../types";
import { VERTEX_SYSTEM_PROMPT } from "../vertex";

const p = (type: string, points: unknown, label = "标签", reason = "依据"): unknown => ({
  type,
  points,
  label,
  reason,
});

describe("v1.1 penalties: deterministic clamp (normalizePenalties)", () => {
  it("missing / null / non-array / empty → []", () => {
    expect(normalizePenalties(undefined)).toEqual([]);
    expect(normalizePenalties(null)).toEqual([]);
    expect(normalizePenalties({ type: "ai_fluff", points: -5 })).toEqual([]);
    expect(normalizePenalties("[]")).toEqual([]);
    expect(normalizePenalties([])).toEqual([]);
  });

  it("clamps each type to its own cap", () => {
    const out = normalizePenalties([
      p("ai_fluff", -40),
      p("clickbait_anxiety", -99),
      p("soft_ad", -16),
    ]);
    const byType = Object.fromEntries(out.map((x) => [x.type, x.points]));
    expect(byType).toEqual({ ai_fluff: -15, clickbait_anxiety: -10, soft_ad: -15 });
  });

  it("positive points are negated by absolute value, then clamped", () => {
    expect(normalizePenalties([p("soft_ad", 8)])[0].points).toBe(-8);
    expect(normalizePenalties([p("clickbait_anxiety", 25)])[0].points).toBe(-10);
  });

  it("rounds fractional points and drops items that round to 0 (incl. -0)", () => {
    expect(normalizePenalties([p("ai_fluff", -4.6)])[0].points).toBe(-5);
    expect(normalizePenalties([p("ai_fluff", 0)])).toEqual([]);
    expect(normalizePenalties([p("ai_fluff", -0)])).toEqual([]);
    expect(normalizePenalties([p("ai_fluff", -0.4)])).toEqual([]);
  });

  it("drops illegal type, non-finite / non-number points, missing label/reason", () => {
    expect(
      normalizePenalties([
        p("spam", -5),
        p("AI_FLUFF", -5),
        p("__proto__", -5),
        p("toString", -5),
        p("ai_fluff", "-8"),
        p("ai_fluff", Number.NaN),
        p("ai_fluff", Number.POSITIVE_INFINITY),
        p("ai_fluff", null),
        { type: "soft_ad", points: -5, reason: "依据" },
        { type: "soft_ad", points: -5, label: "标签" },
        p("soft_ad", -5, "   ", "依据"),
        p("soft_ad", -5, "标签", "\u0000\u0007"),
        null,
        42,
        "ai_fluff",
        [p("ai_fluff", -5)],
      ])
    ).toEqual([]);
  });

  it("dedupes by type keeping the heaviest, max 3, sorted heaviest first", () => {
    const out = normalizePenalties([
      p("ai_fluff", -4, "注水A"),
      p("soft_ad", -6, "软广"),
      p("ai_fluff", -9, "注水B"),
      p("clickbait_anxiety", -3, "焦虑"),
      p("ai_fluff", -9, "注水C"),
      p("soft_ad", -2, "软广2"),
    ]);
    expect(out.map((x) => [x.type, x.points, x.label])).toEqual([
      ["ai_fluff", -9, "注水B"],
      ["soft_ad", -6, "软广"],
      ["clickbait_anxiety", -3, "焦虑"],
    ]);
    expect(out.length).toBeLessThanOrEqual(3);
  });

  it("truncates label to 8 / reason to 24 code points and strips control & bidi chars", () => {
    const [x] = normalizePenalties([
      p(
        "soft_ad",
        -5,
        "软广\u202E钩子\u0000超级长的标签名字",
        "这是一段\n非常非常非常非常非常非常非常非常长的扣分依据说明文字"
      ),
    ]);
    expect(Array.from(x.label).length).toBeLessThanOrEqual(8);
    expect(Array.from(x.reason).length).toBeLessThanOrEqual(24);
    expect(x.label).not.toMatch(/[\u0000-\u001F\u202E]/);
    expect(x.reason).not.toMatch(/[\u0000-\u001F]/);
    // never splits a surrogate pair
    expect(sanitizeShortText("😀😀😀😀😀😀😀😀😀😀", 8)).toBe("😀😀😀😀😀😀😀😀");
  });

  it("is idempotent (DB read / extension cache re-normalize safely)", () => {
    const once = normalizePenalties([p("ai_fluff", 12), p("soft_ad", -20)]);
    expect(normalizePenalties(once)).toEqual(once);
  });

  it("only inspects the first 32 entries of an oversized payload", () => {
    const junk = Array.from({ length: 10_000 }, () => p("bogus", -1));
    expect(normalizePenalties([...junk, p("ai_fluff", -5)])).toEqual([]);
  });
});

describe("v1.1 score / grade recomputation (computeScore)", () => {
  const full = { content: 100, parts: { evidence: 40, density: 35, honesty: 25 } };
  const pen = (points: number): RatingPenalty[] => normalizePenalties([p("ai_fluff", points)]);

  it.each([
    [85, "S"],
    [84, "A"],
    [75, "A"],
    [74, "B"],
    [60, "B"],
    [59, "C"],
    [0, "C"],
  ])("grade boundary %i → %s", (score, grade) => {
    expect(gradeFromScore(score)).toBe(grade);
  });

  it("penalty can push across every grade boundary", () => {
    // raw 89 → -4 = 85 S ; -5 = 84 A
    const b89 = { content: 89 };
    expect(computeScore(b89, pen(-4))).toMatchObject({ raw_total: 89, total_score: 85, grade: "S" });
    expect(computeScore(b89, pen(-5))).toMatchObject({ total_score: 84, grade: "A" });
    // raw 80 → -5 = 75 A ; -6 = 74 B
    const b80 = { content: 80 };
    expect(computeScore(b80, pen(-5))).toMatchObject({ total_score: 75, grade: "A" });
    expect(computeScore(b80, pen(-6))).toMatchObject({ total_score: 74, grade: "B" });
    // raw 70 → -10 = 60 B ; -11 = 59 C
    const b70 = { content: 70 };
    expect(computeScore(b70, pen(-10))).toMatchObject({ total_score: 60, grade: "B" });
    expect(computeScore(b70, pen(-11))).toMatchObject({ total_score: 59, grade: "C" });
  });

  it("penalty_total floors at -30 and total never goes negative", () => {
    const heavy = normalizePenalties([p("ai_fluff", -15), p("soft_ad", -15), p("clickbait_anxiety", -10)]);
    expect(heavy.reduce((s, x) => s + x.points, 0)).toBe(-40);
    expect(computePenaltyTotal(heavy)).toBe(-30);
    const low = { content: 18 };
    expect(computeScore(low, heavy)).toMatchObject({ raw_total: 18, penalty_total: -30, total_score: 0, grade: "C" });
  });

  it("clamps out-of-range components and never exceeds 100", () => {
    expect(computeScore({ parts: { evidence: 99, density: 99, honesty: 99 } })).toMatchObject({
      breakdown: full,
      raw_total: 100,
      total_score: 100,
      grade: "S",
    });
    expect(computeScore({ content: 140 })).toMatchObject({ breakdown: { content: 100, parts: null }, total_score: 100 });
    expect(computeScore({ content: -5 })).toMatchObject({ breakdown: { content: 0, parts: null }, total_score: 0 });
    expect(computeScore({ content: Number.NaN })).toMatchObject({ total_score: 0 });
    expect(computeScore({ parts: { evidence: -5, density: 7.6, honesty: Number.NaN } })).toMatchObject({
      breakdown: { content: 8, parts: { evidence: 0, density: 8, honesty: 0 } },
      total_score: 8,
    });
  });

  it("resolveRecordScore accepts penalized current-scale totals and rejects forged ones", () => {
    const penalties = normalizePenalties([p("soft_ad", -8), p("ai_fluff", -4)]);
    const breakdown = { content: 82, parts: { evidence: 33, density: 29, honesty: 20 } };
    const v = SCORING_VERSION;
    expect(resolveRecordScore({ scoring_version: v, grade: "B", total_score: 70, breakdown, penalties }))
      .toMatchObject({ total_score: 70, grade: "B", penalty_total: -12 });
    expect(resolveRecordScore({ scoring_version: v, grade: "A", total_score: 82, breakdown, penalties }))
      .toBeNull();
    expect(resolveRecordScore({ scoring_version: v, grade: "A", total_score: 82, breakdown })).not.toBeNull();
    // Unknown future scale → fail closed.
    expect(resolveRecordScore({ scoring_version: 3, grade: "A", total_score: 82, breakdown })).toBeNull();
    // parts must add up to content and stay in range; parts may be null (converted legacy record).
    const tampered = { content: 82, parts: { evidence: 40, density: 29, honesty: 20 } };
    expect(resolveRecordScore({ scoring_version: v, grade: "A", total_score: 82, breakdown: tampered })).toBeNull();
    const overCap = { content: 82, parts: { evidence: 41, density: 21, honesty: 20 } };
    expect(resolveRecordScore({ scoring_version: v, grade: "A", total_score: 82, breakdown: overCap })).toBeNull();
    expect(
      resolveRecordScore({ scoring_version: v, grade: "A", total_score: 82, breakdown: { content: 82, parts: null } })
    ).toMatchObject({ breakdown: { content: 82, parts: null } });
    expect(
      resolveRecordScore({ scoring_version: v, grade: "S", total_score: 100, breakdown: { content: 101, parts: null } })
    ).toBeNull();
  });
});

describe("v1.1 model output normalization (backend layer1)", () => {
  const base = {
    grade: "S",
    total_score: 99,
    breakdown: { evidence: 35, density: 31, honesty: 22 }, // raw 88
    tags: ["营销复盘"],
    verdict: "有数据但软广明显",
    unique_value: "看文末转化漏斗表即可",
  };

  it("ignores model total/grade/penalty math and recomputes", () => {
    const out = normalizeAndClampModelRating({
      ...base,
      penalty_total: -1,
      penalties: [p("soft_ad", 8, "软广钩子", "文末引流私域"), p("ai_fluff", -4, "AI注水", "中段车轱辘话")],
    });
    expect(out.penalties.map((x) => x.points)).toEqual([-8, -4]);
    expect(out).toMatchObject({ raw_total: 88, penalty_total: -12, total_score: 76, grade: "A" });
  });

  it("missing penalties → [] and v1.0 totals", () => {
    const out = normalizeAndClampModelRating(base);
    expect(out).toMatchObject({ penalties: [], penalty_total: 0, total_score: 88, grade: "S" });
  });

  it("garbage penalties never make an otherwise valid rating invalid", () => {
    const out = normalizeAndClampModelRating({ ...base, penalties: "lots" });
    expect(out.penalties).toEqual([]);
  });

  it("still throws on missing required fields", () => {
    expect(() => normalizeAndClampModelRating({ penalties: [] })).toThrow(ModelOutputInvalidError);
  });

  it("persistence guard accepts a penalized record and rejects a tampered total", () => {
    const n = normalizeAndClampModelRating({ ...base, penalties: [p("soft_ad", -8)] });
    const rec = {
      is_article: true,
      scoring_version: SCORING_VERSION,
      grade: n.grade,
      total_score: n.total_score,
      breakdown: n.breakdown,
      penalties: n.penalties,
      tags: n.tags,
      verdict: n.verdict,
      unique_value: n.unique_value,
    };
    expect(isPersistableRating(rec)).toBe(true);
    expect(isPersistableRating({ ...rec, total_score: 88, grade: "S" })).toBe(false);
    // Only current-scale records are persisted (legacy rows are converted on read).
    expect(isPersistableRating({ ...rec, scoring_version: undefined })).toBe(false);
  });
});

describe("v1.1 action labels, summary, prompt", () => {
  it("maps grades to the 4 action-level labels", () => {
    expect(ACTION_LABELS).toEqual({
      S: "值得收藏精读",
      A: "值得看，抓核心",
      B: "扫完结论划走",
      C: "直接跳过，省下时间",
    });
    expect(actionLabelFor("C")).toBe("直接跳过，省下时间");
    expect(actionLabelFor("X")).toBe(ACTION_LABELS.B);
    expect(GRADE_SHORT_LABELS.S).toBe("必读");
  });

  it("formats the warning strip; nothing for empty / legacy", () => {
    const pens = normalizePenalties([p("ai_fluff", -4, "AI注水"), p("soft_ad", -8, "软广钩子")]);
    expect(formatPenaltySummary(pens)).toBe("毒点扣分 -12：软广钩子(-8) · AI注水(-4)");
    expect(formatPenaltySummary([])).toBeNull();
    expect(formatPenaltySummary(undefined)).toBeNull();
  });

  it("prompt documents penalties, honesty rubric and the skip rule", () => {
    expect(VERTEX_SYSTEM_PROMPT).toContain("生产后端评分引擎");
    for (const needle of [
      '"penalties"',
      "ai_fluff",
      "clickbait_anxiety",
      "soft_ad",
      "-1 到 -15",
      "-1 到 -10",
      "逻辑与诚实度",
      "幸存者偏差",
      "无实质内容，直接跳过",
      "严禁当「老好人」",
      '"breakdown": {"evidence": 0-40整数, "density": 0-35整数, "honesty": 0-25整数}',
      "一手实证（0–40）",
      "信息密度（0–35）",
      "逻辑诚实（0–25）",
      "满分 100",
      "S: >=85 | A: 75–84 | B: 60–74 | C: <60",
    ]) {
      expect(VERTEX_SYSTEM_PROMPT).toContain(needle);
    }
    // v1.2: the replies dimension is gone from the prompt entirely.
    for (const banned of ["评论", "水评", "互动比值", "互动率", "藏赞比", "reply_sentiment", "top_replies_sample", "replies_35", "content_45", "metrics"]) {
      expect(VERTEX_SYSTEM_PROMPT).not.toContain(banned);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Legacy cache compatibility: SQLite + Postgres                       */
/* ------------------------------------------------------------------ */

const LEGACY_V10_SQLITE_SCHEMA = `
  CREATE TABLE ratings (
    tweet_id TEXT PRIMARY KEY, url TEXT NOT NULL, author_name TEXT NOT NULL,
    author_handle TEXT NOT NULL, author_avatar TEXT, title TEXT NOT NULL,
    is_article INTEGER NOT NULL, char_len INTEGER NOT NULL, estimated_read_mins INTEGER NOT NULL,
    metrics_json TEXT NOT NULL, grade TEXT NOT NULL, total_score INTEGER NOT NULL,
    content_45 INTEGER NOT NULL, replies_35 INTEGER NOT NULL, metrics_20 INTEGER NOT NULL,
    tags_json TEXT NOT NULL, verdict TEXT NOT NULL, reply_sentiment TEXT NOT NULL,
    unique_value TEXT NOT NULL, replies_source TEXT NOT NULL, replies_notice TEXT,
    water_reply_count INTEGER NOT NULL DEFAULT 0, substantive_reply_count INTEGER NOT NULL DEFAULT 0,
    model TEXT NOT NULL, usage_json TEXT, rated_at TEXT NOT NULL, expires_at TEXT NOT NULL
  );`;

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

function legacyRow(tweetId: string, expiresAt: string) {
  return {
    tweet_id: tweetId,
    url: `https://x.com/old/status/${tweetId}`,
    author_name: "Old",
    author_handle: "old",
    author_avatar: null,
    title: "旧缓存",
    is_article: 1,
    char_len: 3000,
    estimated_read_mins: 6,
    metrics_json: JSON.stringify(METRICS),
    grade: "A",
    total_score: 82,
    content_45: 38,
    replies_35: 27,
    metrics_20: 17,
    tags_json: JSON.stringify(["旧"]),
    verdict: "旧判词",
    reply_sentiment: "旧风向",
    unique_value: "旧干货",
    replies_source: "unavailable",
    replies_notice: null,
    water_reply_count: 0,
    substantive_reply_count: 0,
    model: "gemini-4-hydrogen",
    usage_json: null,
    rated_at: "2026-12-03T00:00:00.000Z",
    expires_at: expiresAt,
  };
}

function newRecord(tweetId: string, expiresAt: string): RatingRecord {
  const n = normalizeAndClampModelRating({
    grade: "S",
    total_score: 88,
    breakdown: { evidence: 35, density: 31, honesty: 22 },
    penalties: [p("soft_ad", -8, "软广钩子", "文末引流私域")],
    tags: ["新"],
    verdict: "新判词",
    unique_value: "新干货",
  });
  return {
    tweet_id: tweetId,
    url: `https://x.com/new/status/${tweetId}`,
    author_name: "New",
    author_handle: "new",
    author_avatar: null,
    title: "新评分",
    is_article: true,
    char_len: 3000,
    estimated_read_mins: 6,
    metrics: METRICS,
    scoring_version: SCORING_VERSION,
    grade: n.grade,
    total_score: n.total_score,
    breakdown: n.breakdown,
    penalties: n.penalties,
    penalty_total: n.penalty_total,
    tags: n.tags,
    verdict: n.verdict,
    unique_value: n.unique_value,
    model: "gemini-4-hydrogen",
    usage: null,
    rated_at: "2026-12-04T00:00:00.000Z",
    expires_at: expiresAt,
  };
}

describe("v1.1 legacy cache compatibility — SQLite", () => {
  let dir: string | null = null;
  let storage: SqliteStorage | null = null;
  afterEach(async () => {
    if (storage) await storage.close();
    storage = null;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it("migrates a v1.0 DB in place (add nullable columns), legacy rows converted to the new scale on read", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "xwr-v11-"));
    const dbPath = path.join(dir, "legacy.db");
    const sqlite = (process as unknown as { getBuiltinModule: (id: string) => any }).getBuiltinModule(
      "node:sqlite"
    );
    const raw = new sqlite.DatabaseSync(dbPath);
    raw.exec(LEGACY_V10_SQLITE_SCHEMA);
    const row = legacyRow("2126661354790799001", "2099-01-01T00:00:00.000Z");
    const cols = Object.keys(row);
    raw
      .prepare(`INSERT INTO ratings (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
      .run(...cols.map((c) => (row as Record<string, unknown>)[c]));
    raw.close();

    storage = new SqliteStorage(dbPath);
    const legacy = await storage.getCachedRating("2126661354790799001");
    expect(legacy).not.toBeNull();
    // 38/45 → round(38×100/45)=84, replies 27 & metrics 17 dropped → 84 A (raw row untouched).
    expect(legacy).toMatchObject({
      scoring_version: SCORING_VERSION,
      breakdown: { content: 84, parts: null },
      penalties: [],
      penalty_total: 0,
      total_score: 84,
      grade: "A",
    });

    await storage.saveRating(newRecord("2126661354790799002", "2099-01-01T00:00:00.000Z"));
    const fresh = await storage.getCachedRating("2126661354790799002");
    expect(fresh).toMatchObject({
      penalty_total: -8,
      total_score: 80,
      grade: "A",
      breakdown: { content: 88, parts: { evidence: 35, density: 31, honesty: 22 } },
    });
    expect(fresh?.penalties).toEqual([
      { type: "soft_ad", label: "软广钩子", points: -8, reason: "文末引流私域" },
    ]);

    const batch = await storage.getRatingsBatch(["2126661354790799001", "2126661354790799002"]);
    expect(Object.keys(batch).sort()).toEqual(["2126661354790799001", "2126661354790799002"]);
    const board = await storage.listLeaderboard({ view: "all" });
    // Sorted by converted score: legacy 84 before new 80.
    expect(board.items.map((i) => [i.tweet_id, i.total_score, i.penalty_total])).toEqual([
      ["2126661354790799001", 84, 0],
      ["2126661354790799002", 80, -8],
    ]);
    await storage.close();

    // Re-open: migration is idempotent (no duplicate-column error).
    storage = new SqliteStorage(dbPath);
    expect((await storage.getCachedRating("2126661354790799002"))?.total_score).toBe(80);
  });

  it("parseStoredPenalties: NULL/absent → [], tampered JSON re-clamped, broken JSON throws", () => {
    expect(parseStoredPenalties(null)).toEqual([]);
    expect(parseStoredPenalties(undefined)).toEqual([]);
    expect(parseStoredPenalties("")).toEqual([]);
    expect(parseStoredPenalties(JSON.stringify([p("soft_ad", 99), p("evil", -5)]))).toEqual([
      { type: "soft_ad", label: "标签", points: -15, reason: "依据" },
    ]);
    expect(() => parseStoredPenalties("{oops")).toThrow();
  });
});

/** Minimal fake Neon pool: schema init + SELECT rows + transactional INSERT. */
function makeFakePgPool(rows: Array<Record<string, unknown>>) {
  const log: string[] = [];
  const client = {
    async query(sql: string) {
      log.push(sql.trim().split(/\s+/).slice(0, 3).join(" "));
      return { rows: [] };
    },
    release() {},
  };
  const pool: PgPoolLike = {
    async query<R>(sql: string) {
      log.push(sql.trim().split(/\s+/).slice(0, 3).join(" "));
      if (/^\s*SELECT \* FROM ratings/.test(sql)) return { rows: rows as unknown as R[] };
      return { rows: [] as R[] };
    },
    async connect() {
      return client;
    },
    async end() {},
  };
  return { pool, log };
}

describe("v1.1 legacy cache compatibility — Postgres (Neon)", () => {
  it("schema migration is an idempotent nullable ADD COLUMN IF NOT EXISTS", async () => {
    const seen: string[] = [];
    const { pool } = makeFakePgPool([]);
    const spy: PgPoolLike = {
      ...pool,
      query: async <R,>(sql: string, params?: unknown[]) => {
        seen.push(sql);
        return pool.query<R>(sql, params);
      },
    };
    const pg = new PostgresStorage("postgres://x", { poolFactory: () => spy });
    await pg.getCachedRating("2126661354790799001");
    expect(seen[0]).toMatch(/ALTER TABLE ratings ADD COLUMN IF NOT EXISTS penalties_json TEXT;/);
    expect(seen[0]).toMatch(/ALTER TABLE ratings ADD COLUMN IF NOT EXISTS scoring_version INTEGER;/);
    expect(seen[0]).not.toMatch(/\bDROP\b/i);
    for (const line of seen[0]
      .split("\n")
      .filter((l) => l.includes("penalties_json") || l.includes("scoring_version"))) {
      expect(line).not.toMatch(/NOT NULL/i); // nullable: old rows & rollback-safe
    }
  });

  it("rows without the columns (pre-migration SELECT *) or with NULL convert to the new scale", async () => {
    const withoutCol = legacyRow("2126661354790799011", "2099-01-01T00:00:00.000Z");
    const withNull = { ...legacyRow("2126661354790799012", "2099-01-01T00:00:00.000Z"), penalties_json: null };
    const withPen = {
      ...legacyRow("2126661354790799013", "2099-01-01T00:00:00.000Z"),
      total_score: 70,
      grade: "B",
      penalties_json: JSON.stringify([p("soft_ad", -8), p("ai_fluff", -4)]),
    };
    const forged = {
      ...legacyRow("2126661354790799014", "2099-01-01T00:00:00.000Z"),
      penalties_json: JSON.stringify([p("soft_ad", -8)]), // total 82 no longer consistent
    };
    const { pool } = makeFakePgPool([withoutCol, withNull, withPen, forged]);
    const pg = new PostgresStorage("postgres://x", { poolFactory: () => pool, leaderboardCacheTtlMs: 0 });
    const batch = await pg.getRatingsBatch(["x"]);
    expect(batch["2126661354790799011"]).toMatchObject({ penalties: [], penalty_total: 0, total_score: 84, grade: "A" });
    expect(batch["2126661354790799012"]).toMatchObject({ penalties: [], penalty_total: 0, total_score: 84, grade: "A" });
    // 84 - 12 = 72 → B
    expect(batch["2126661354790799013"]).toMatchObject({ penalty_total: -12, total_score: 72, grade: "B" });
    expect(batch["2126661354790799014"]).toBeUndefined();
    const board = await pg.listLeaderboard();
    expect(board.items).toHaveLength(3);
  });

  it("leaderboard snapshot: one DB round trip per TTL, single-flight, invalidated by saveRating", async () => {
    const { pool, log } = makeFakePgPool([legacyRow("2126661354790799021", "2099-01-01T00:00:00.000Z")]);
    const pg = new PostgresStorage("postgres://x", { poolFactory: () => pool, leaderboardCacheTtlMs: 60_000 });
    const selects = () => log.filter((l) => l.startsWith("SELECT * FROM")).length;
    await Promise.all([pg.listLeaderboard(), pg.listLeaderboard(), pg.listLeaderboard()]);
    for (let i = 0; i < 50; i += 1) await pg.listLeaderboard({ view: i % 2 ? "good" : "all" });
    expect(selects()).toBe(1);
    await pg.saveRating(newRecord("2126661354790799022", "2099-01-01T00:00:00.000Z"));
    await pg.listLeaderboard();
    expect(selects()).toBe(2);
  });

  it("snapshot keeps valid historical rows visible after expires_at passes", async () => {
    const { pool } = makeFakePgPool([legacyRow("2126661354790799031", "2026-12-04T10:00:00.000Z")]);
    const pg = new PostgresStorage("postgres://x", { poolFactory: () => pool, leaderboardCacheTtlMs: 60_000 });
    expect((await pg.listLeaderboard({ nowIso: "2026-12-04T09:59:00.000Z" })).total).toBe(1);
    expect((await pg.listLeaderboard({ nowIso: "2026-12-04T10:00:01.000Z" })).total).toBe(1);
  });
});

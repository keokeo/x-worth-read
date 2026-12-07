/**
 * v1.2 extension ⇄ backend compatibility (both deploy orders must work):
 *  - v1.2 extension + v1.2 backend: wire records (toWireRecord) validate on the
 *    current scale, and the FROZEN v1.1 validator agrees on total / grade;
 *  - v1.2 extension + pre-v1.2 backend (still live until the deploy): v1 records
 *    are reconciled with the old formula, then converted deterministically;
 *  - output is always current-scale and re-validation is idempotent.
 */
import { describe, expect, it } from "vitest";
import manifestJson from "../../manifest.json";
import backgroundSrc from "../background.ts?raw";
import byokSrc from "../byok.ts?raw";
import cardImageSrc from "../card-image.ts?raw";
import contentSrc from "../content.ts?raw";
import overlaySrc from "../overlay.ts?raw";
import popupHtml from "../popup.html?raw";
import popupSrc from "../popup.ts?raw";
import securitySrc from "../security.ts?raw";
import {
  computeScore,
  CONTENT_MAX,
  CONTENT_PARTS,
  CONTENT_RUBRIC,
  convertLegacyContent,
  normalizePenalties,
  SCORING_VERSION,
  type ContentParts,
  type RatingPenalty,
} from "../../../web/src/shared/scoring";
import { toWireRecord } from "../../../web/src/lib/wire";
import type { RatingRecord as WebRatingRecord } from "../../../web/src/lib/types";
import { validateRatingRecord as v11ValidateRecord } from "../../../web/src/lib/__tests__/fixtures/v11-client/security";
import {
  validateBatchRatingsResponse,
  validateRateApiResponse,
  validateRatingRecord,
} from "../security";

const PENALTY_SETS: RatingPenalty[][] = [
  [],
  normalizePenalties([{ type: "soft_ad", points: -8, label: "软广", reason: "引流" }]),
  normalizePenalties([
    { type: "ai_fluff", points: -15, label: "注水", reason: "空话" },
    { type: "soft_ad", points: -15, label: "软广", reason: "引流" },
    { type: "clickbait_anxiety", points: -10, label: "标题党", reason: "未兑现" },
  ]),
];

const BASE = {
  tweet_id: "2126661354790792001",
  url: "https://x.com/tester/status/2126661354790792001",
  author_name: "Tester",
  author_handle: "tester",
  author_avatar: null,
  title: "标题",
  is_article: true,
  char_len: 3000,
  estimated_read_mins: 6,
  metrics: {
    likes: 10, bookmarks: 20, replies: 3, retweets: 1, views: 1000, char_len: 3000,
    estimated_read_mins: 6, bookmark_to_like_ratio: 2, reply_to_like_ratio: 0.3, engagement_rate_pct: 3.4,
  },
  tags: ["实战"],
  verdict: "值得读",
  unique_value: "有数据",
  model: "gemini-4-hydrogen",
  rated_at: "2026-12-05T00:00:00.000Z",
  expires_at: "2099-01-01T00:00:00.000Z",
};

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

function v2Record(content: number, parts: ContentParts | null, penalties: RatingPenalty[]): WebRatingRecord {
  const s = computeScore({ content, parts }, penalties);
  return {
    ...BASE,
    scoring_version: SCORING_VERSION,
    grade: s.grade,
    total_score: s.total_score,
    breakdown: s.breakdown,
    penalties,
    penalty_total: s.penalty_total,
    usage: null,
  };
}

/** Exactly what the pre-v1.2 backend returns (old formula, reply fields, no scoring_version). */
function v1BackendRecord(c45: number, r35: number, m20: number, penalties: RatingPenalty[]) {
  const pt = penalties.reduce((sum, p) => sum + p.points, 0);
  const penaltyTotal = Math.max(-30, pt);
  const total = Math.min(100, Math.max(0, c45 + r35 + m20 + penaltyTotal));
  const grade = total >= 85 ? "S" : total >= 75 ? "A" : total >= 60 ? "B" : "C";
  return {
    ...BASE,
    grade,
    total_score: total,
    breakdown: { content_45: c45, replies_35: r35, metrics_20: m20 },
    penalties,
    penalty_total: penaltyTotal,
    reply_sentiment: "评论区多为实操追问",
    replies_source: "twitterapi.io",
    replies_notice: null,
    water_reply_count: 2,
    substantive_reply_count: 6,
  };
}

const hop = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

describe("v1.2 extension + v1.2 backend", () => {
  it("INVARIANT: every wire record passes v1.2 AND frozen v1.1 validators with identical total & grade", () => {
    let n = 0;
    for (let c = 0; c <= CONTENT_MAX; c += 1) {
      for (const parts of [splitContent(c), splitContent(c, true), null]) {
        for (const penalties of PENALTY_SETS) {
          const record = v2Record(c, parts, penalties);
          const wire = hop(toWireRecord(record));
          const v12 = validateRatingRecord(wire);
          const v11 = v11ValidateRecord(wire);
          expect(v12, `c=${c}`).not.toBeNull();
          expect(v11, `c=${c}`).not.toBeNull();
          expect(v12!.breakdown).toEqual({ content: c, parts });
          expect([v12!.total_score, v12!.grade]).toEqual([record.total_score, record.grade]);
          expect([v11!.total_score, v11!.grade]).toEqual([record.total_score, record.grade]);
          // v1.2 output drops every legacy / reply field
          expect(Object.keys(v12!.breakdown).sort()).toEqual(["content", "parts"]);
          expect(v12).not.toHaveProperty("reply_sentiment");
          n += 1;
        }
      }
    }
    expect(n).toBe(101 * 3 * 3);
  });

  it("rejects a wire record whose new-scale total was tampered (even if the legacy split still adds up)", () => {
    const wire = hop(toWireRecord(v2Record(90, splitContent(90), []))) as unknown as Record<string, unknown>;
    const b = wire.breakdown as Record<string, unknown>;
    expect(validateRatingRecord({ ...wire, total_score: 91, grade: "S" })).toBeNull();
    expect(validateRatingRecord({ ...wire, breakdown: { ...b, content: 89 } })).toBeNull();
    expect(
      validateRatingRecord({ ...wire, breakdown: { ...b, parts: { evidence: 40, density: 35, honesty: 16 } } })
    ).toBeNull();
    expect(
      validateRatingRecord({ ...wire, breakdown: { ...b, parts: { evidence: 41, density: 34, honesty: 15 } } })
    ).toBeNull();
  });

  it("v1.2.2 extension accepts wire records with metrics_updated_at across single, batch, and rate responses", () => {
    const refreshedRecord: WebRatingRecord = {
      ...v2Record(88, splitContent(88), PENALTY_SETS[1]),
      metrics: {
        ...BASE.metrics,
        likes: 980,
        bookmarks: 640,
        replies: 42,
        retweets: 110,
        views: 45000,
        bookmark_to_like_ratio: 0.65,
        reply_to_like_ratio: 0.04,
        engagement_rate_pct: 3.94,
      },
      metrics_updated_at: "2026-12-07T12:30:00.000Z",
    };

    const wireWithTimestamp = hop(toWireRecord(refreshedRecord));
    const wireWithNull = hop(toWireRecord({ ...refreshedRecord, metrics_updated_at: null }));

    for (const candidate of [wireWithTimestamp, wireWithNull]) {
      const validated = validateRatingRecord(candidate);
      expect(validated).not.toBeNull();
      expect(validated!.total_score).toBe(refreshedRecord.total_score);
      expect(validated!.grade).toBe(refreshedRecord.grade);
      expect(validated!.metrics.likes).toBe(980);
      expect(validated!.metrics.bookmarks).toBe(640);
      expect(validated!.metrics.views).toBe(45000);

      const batch = validateBatchRatingsResponse(
        hop({ ratings: { [refreshedRecord.tweet_id]: candidate } })
      );
      expect(batch?.[refreshedRecord.tweet_id]).not.toBeNull();
      expect(batch?.[refreshedRecord.tweet_id].metrics.bookmarks).toBe(640);

      const rate = validateRateApiResponse(
        hop({
          cached: true,
          rating: candidate,
          quota: { bypassed: false, limit: 5, remaining: 5 },
        }),
        refreshedRecord.tweet_id
      );
      expect(rate?.rating.total_score).toBe(refreshedRecord.total_score);
      expect(rate?.rating.metrics.likes).toBe(980);
    }
  });
});

describe("v1.2 extension + pre-v1.2 backend (before the deploy)", () => {
  it("every consistent v1 record converts to round(c45×100/45) + penalty_total (replies & engagement dropped)", () => {
    for (let c45 = 0; c45 <= 45; c45 += 1) {
      for (const r35 of [0, 17, 35]) {
        for (const m20 of [0, 9, 20]) {
          for (const penalties of PENALTY_SETS) {
            const v = validateRatingRecord(hop(v1BackendRecord(c45, r35, m20, penalties)));
            const expected = computeScore({ content: convertLegacyContent(c45), parts: null }, penalties);
            expect(v, `${c45}/${r35}/${m20}`).not.toBeNull();
            expect(v).toMatchObject({
              scoring_version: SCORING_VERSION,
              breakdown: expected.breakdown,
              total_score: expected.total_score,
              grade: expected.grade,
              penalty_total: expected.penalty_total,
            });
            // idempotent across storage / messaging hops
            expect(validateRatingRecord(hop(v))).toEqual(v);
          }
        }
      }
    }
  });

  it("old-backend /api/rate and /api/ratings/batch responses are accepted and converted", () => {
    const legacy = v1BackendRecord(38, 27, 17, PENALTY_SETS[1]); // old 74 B → new 84-8 = 76 A
    const rate = validateRateApiResponse(
      hop({ cached: true, rating: legacy, quota: { bypassed: false, limit: 5, remaining: 4 } }),
      legacy.tweet_id
    );
    expect(rate?.rating).toMatchObject({ total_score: 76, grade: "A", breakdown: { content: 84, parts: null } });
    const batch = validateBatchRatingsResponse(hop({ ratings: { [legacy.tweet_id]: legacy } }));
    expect(batch?.[legacy.tweet_id]).toMatchObject({ total_score: 76, grade: "A" });
  });

  it("a tampered old-backend record is still rejected before conversion", () => {
    const legacy = v1BackendRecord(38, 27, 17, PENALTY_SETS[1]);
    expect(validateRatingRecord({ ...legacy, total_score: 76, grade: "A" })).toBeNull();
    expect(validateRatingRecord({ ...legacy, penalty_total: 0 })).toBeNull();
    expect(validateRatingRecord({ ...legacy, breakdown: { content_45: 46, replies_35: 27, metrics_20: 17 } })).toBeNull();
  });
});

describe("v1.2 extension package: replies / engagement dimensions and TwitterAPI.io removed", () => {
  it("popup has no TwitterAPI.io key input and no replies wording", () => {
    for (const banned of ["TwitterAPI", "byokTwitterApiIoKey", "评论"]) expect(popupHtml).not.toContain(banned);
  });

  it("manifest: v1.2.2, fixed key unchanged, no twitterapi.io host permission", () => {
    const manifest = manifestJson as Record<string, unknown>;
    expect(manifest.version).toBe("1.2.2");
    expect(JSON.stringify(manifest)).not.toContain("twitterapi");
    for (const banned of ["评论风向", "互动比值", "互动率"]) expect(String(manifest.description)).not.toContain(banned);
    expect(String(manifest.key)).toMatch(/^MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAukJlEDqkBbPDipfkOzFHPuHMOw6qI2dQ/);
  });

  it("no extension source file talks to twitterapi.io any more", () => {
    const sources = { backgroundSrc, byokSrc, cardImageSrc, contentSrc, overlaySrc, popupSrc, securitySrc };
    for (const [name, src] of Object.entries(sources)) {
      expect(src.length, name).toBeGreaterThan(100);
      expect(src, name).not.toContain("api.twitterapi.io");
      // No engagement-ratio UI anywhere (feed pre-screen hint, overlay, card, popup).
      for (const banned of ["藏赞比", "藏/赞", "互动率", "互动比值"]) {
        expect(src, `${name}: ${banned}`).not.toContain(banned);
      }
    }
  });
});

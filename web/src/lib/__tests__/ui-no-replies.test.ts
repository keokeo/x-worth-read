import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LeaderboardApp } from "@/components/LeaderboardApp";
import { RatingCard } from "@/components/RatingCard";
import { computeScore, normalizePenalties, SCORING_VERSION } from "../../shared/scoring";
import type { LeaderboardResponse, RatingRecord } from "../types";
import { toWireRecord } from "../wire";

function makeRecord(): RatingRecord {
  const penalties = normalizePenalties([
    { type: "soft_ad", points: -8, label: "软广钩子", reason: "文末引流私域" },
  ]);
  const score = computeScore({ parts: { evidence: 35, density: 31, honesty: 22 } }, penalties);
  return {
    tweet_id: "2126661354790791001",
    url: "https://x.com/tester/status/2126661354790791001",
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

const DROPPED_DIMENSIONS = ["评论", "水评", "互动比值", "互动率", "藏/赞", "回复/赞", "/45", "45%", "35%", "/80", "twitterapi"];

describe("v1.2 UI: 100% pure content, no replies / engagement dimension", () => {
  it("leaderboard card shows 正文 /100 with its three sub-dimensions (even when fed a wire record)", () => {
    const html = renderToStaticMarkup(
      createElement(RatingCard, { rating: toWireRecord(makeRecord()) as unknown as RatingRecord })
    );
    expect(html).toContain("正文 88/100（一手实证 35/40 · 信息密度 31/35 · 逻辑诚实 22/25）");
    expect(html).toContain("毒点扣分 -8");
    expect(html).toContain("80/100");
    for (const banned of DROPPED_DIMENSIONS) expect(html, banned).not.toContain(banned);
  });

  it("converted legacy record (no sub-dimensions) shows a single 正文 /100 bar", () => {
    const legacy = { ...makeRecord(), breakdown: { content: 84, parts: null }, penalties: [], penalty_total: 0, total_score: 84, grade: "A" as const };
    const html = renderToStaticMarkup(createElement(RatingCard, { rating: legacy }));
    expect(html).toContain("正文 84/100");
    expect(html).not.toContain("一手实证");
    for (const banned of DROPPED_DIMENSIONS) expect(html, banned).not.toContain(banned);
  });

  it("header reads 100% 纯正文 with the sub-dimension weights", () => {
    const data: LeaderboardResponse = {
      items: [makeRecord()],
      total: 1,
      tags: [{ tag: "实战", count: 1 }],
      stats: { total_rated: 1, s_count: 0, a_count: 1, b_count: 0, c_count: 0 },
    };
    const html = renderToStaticMarkup(createElement(LeaderboardApp, { initialData: data }));
    expect(html).toContain("100% 纯正文：一手实证 40 + 信息密度 35 + 逻辑诚实 25");
    for (const banned of DROPPED_DIMENSIONS) expect(html, banned).not.toContain(banned);
  });
});

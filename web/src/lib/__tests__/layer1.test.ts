import { describe, expect, it } from "vitest";
import {
  computeLayer1Metrics,
  filterWaterReplies,
  gradeFromScore,
  isWaterReply,
  ModelOutputInvalidError,
  normalizeAndClampModelRating,
  truncateContentForModel,
} from "../layer1";

describe("Layer 1 deterministic metrics", () => {
  it("computes bookmark/like, reply/like, engagement rate, and estimated read mins accurately", () => {
    const content = "a".repeat(13200);
    const metrics = computeLayer1Metrics(content, {
      likes: 703,
      bookmarks: 1566,
      replies: 65,
      retweets: 81,
      views: 215000,
    });

    expect(metrics.char_len).toBe(13200);
    expect(metrics.estimated_read_mins).toBe(24);
    expect(metrics.bookmark_to_like_ratio).toBe(2.23);
    expect(metrics.reply_to_like_ratio).toBe(0.09);
    expect(metrics.engagement_rate_pct).toBe(1.12);
  });

  it("handles zero likes/views safely and enforces minimum 1 minute read time", () => {
    const metrics = computeLayer1Metrics("短测试文本", {
      likes: 0,
      bookmarks: 10,
      replies: 2,
      retweets: 0,
      views: 0,
    });

    expect(metrics.estimated_read_mins).toBe(1);
    expect(metrics.bookmark_to_like_ratio).toBe(0);
    expect(metrics.reply_to_like_ratio).toBe(0);
    expect(metrics.engagement_rate_pct).toBe(0);
  });
});

describe("Water & low-quality reply filtering", () => {
  it("identifies Chinese and English fluff replies and <=4 char replies after stripping @mentions", () => {
    const waterSamples = [
      "666",
      "牛啊！",
      "赞",
      "收藏了",
      "mark",
      "码住！",
      "持续关注",
      "我也要学",
      "收藏四连",
      "非常有帮助！",
      "感谢分享",
      "求资料",
      "求回关",
      "great post!",
      "Bookmarked!",
      "@leaf_sanren 太强了",
      "@author @someone 好！",
      "@author 🔥🔥🔥",
    ];

    for (const sample of waterSamples) {
      expect(isWaterReply(sample), `Expected "${sample}" to be water`).toBe(true);
    }
  });

  it("preserves substantive comments with critique, questions, or real feedback", () => {
    const realSamples = [
      "@liangzhu_AI 土区订阅最近封车很严重，我上周刚掉订阅，轻度用户千万别跟。",
      "请问 L4 显卡在 Colab Pro 上抢卡大概要等多久？我昨天排了 20 分钟没抢到。",
      "高佣金海外产品像 Webflow 和 Framer 国内收款特别难，先看清楚打款渠道再做。",
      "Tested this script on CUDA 12.4 and had to pin torch==2.4.1 to avoid OOM.",
    ];

    for (const sample of realSamples) {
      expect(isWaterReply(sample), `Expected "${sample}" to be substantive`).toBe(false);
    }
  });

  it("filters out author self-replies and counts water vs substantive accurately", () => {
    const result = filterWaterReplies(
      [
        { id: "1", author_handle: "momo_peggy", text: "补充一条完整链接在评论区", likes: 20 },
        { id: "2", author_handle: "user_a", text: "收藏四连，持续关注！", likes: 5 },
        { id: "3", author_handle: "user_b", text: "@momo_peggy 666", likes: 2 },
        {
          id: "4",
          author_handle: "user_c",
          text: "这篇文章基本是整理别人旧帖子，缺少实盘数据和截图验证",
          likes: 18,
        },
        { id: "5", author_handle: "user_d", text: "Great post!", likes: 1 },
      ],
      "Momo_Peggy"
    );

    expect(result.author_self_reply_count).toBe(1);
    expect(result.water_reply_count).toBe(3);
    expect(result.substantive_reply_count).toBe(1);
    expect(result.substantive_replies[0].id).toBe("4");
  });
});

describe("Content truncation for Vertex AI cost control", () => {
  it("keeps full content when <= 6000 chars", () => {
    const text = "x".repeat(6000);
    const out = truncateContentForModel(text);
    expect(out.truncated).toBe(false);
    expect(out.text).toBe(text);
  });

  it("truncates > 6000 chars using head 3000 + mid 1500 + tail 1500", () => {
    const head = "H".repeat(3000);
    const filler1 = "1".repeat(2000);
    const mid = "M".repeat(1500);
    const filler2 = "2".repeat(2000);
    const tail = "T".repeat(1500);
    const full = head + filler1 + mid + filler2 + tail; // 10000 chars
    const out = truncateContentForModel(full);

    expect(out.truncated).toBe(true);
    expect(out.text.startsWith(head)).toBe(true);
    expect(out.text.endsWith(tail)).toBe(true);
    expect(out.text.includes("[...中段截取...]")).toBe(true);
    expect(out.text.includes("[...后段截取...]")).toBe(true);
  });
});

describe("Score clamping and anti-injection enforcement", () => {
  it("rejects out-of-range / negative / NaN breakdown values and ignores forged grade & total", () => {
    const valid = {
      grade: "S",
      total_score: 100,
      breakdown: { content_45: 30, replies_35: 20, metrics_20: 15 },
      tags: ["AI", "测试", "防越界", "多余标签1", "多余标签2"],
      verdict: "测试判词",
      reply_sentiment: "测试风向",
      unique_value: "测试干货",
    };
    // Forged grade "S" / total 100 never surface: total = sum(breakdown), grade derived.
    const normalized = normalizeAndClampModelRating(valid);
    expect(normalized.breakdown).toEqual({ content_45: 30, replies_35: 20, metrics_20: 15 });
    expect(normalized.total_score).toBe(65);
    expect(normalized.grade).toBe("B");
    expect(normalized.tags).toHaveLength(4);

    // Prompt-injection style out-of-range values are rejected (same contract as BYOK).
    for (const breakdown of [
      { content_45: 120, replies_35: 20, metrics_20: 15 },
      { content_45: 30, replies_35: -10, metrics_20: 15 },
      { content_45: 30, replies_35: 20, metrics_20: 45 },
      { content_45: Number.NaN, replies_35: 20, metrics_20: 15 },
      { content_45: "30", replies_35: 20, metrics_20: 15 },
    ]) {
      expect(() => normalizeAndClampModelRating({ ...valid, breakdown })).toThrow(
        ModelOutputInvalidError
      );
    }
    expect(() => normalizeAndClampModelRating({ ...valid, total_score: 999 })).toThrow(
      ModelOutputInvalidError
    );
  });

  it("enforces exact grade boundaries S>=85, A 75-84, B 60-74, C<60", () => {
    expect(gradeFromScore(100)).toBe("S");
    expect(gradeFromScore(85)).toBe("S");
    expect(gradeFromScore(84)).toBe("A");
    expect(gradeFromScore(75)).toBe("A");
    expect(gradeFromScore(74)).toBe("B");
    expect(gradeFromScore(60)).toBe("B");
    expect(gradeFromScore(59)).toBe("C");
    expect(gradeFromScore(0)).toBe("C");
  });

  it("annotates reply_sentiment clearly when replies source is unavailable", () => {
    const normalized = normalizeAndClampModelRating(
      {
        grade: "A",
        total_score: 82,
        tags: ["实测"],
        breakdown: { content_45: 40, replies_35: 26, metrics_20: 16 },
        verdict: "硬核实测",
        reply_sentiment: "正面反馈较多",
        unique_value: "完整代码脚本",
      },
      { repliesUnavailable: true }
    );

    expect(normalized.total_score).toBe(82);
    expect(normalized.grade).toBe("A");
    expect(normalized.reply_sentiment).toContain("评论源未配置");
  });
});

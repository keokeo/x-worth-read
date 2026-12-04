import { describe, expect, it } from "vitest";
import {
  computeLayer1Metrics,
  gradeFromScore,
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
      breakdown: { evidence: 26, density: 23, honesty: 16 },
      tags: ["AI", "测试", "防越界", "多余标签1", "多余标签2"],
      verdict: "测试判词",
      unique_value: "测试干货",
    };
    // Forged grade "S" / total 100 never surface: total = sum(breakdown), grade derived.
    const normalized = normalizeAndClampModelRating(valid);
    expect(normalized.breakdown).toEqual({
      content: 65,
      parts: { evidence: 26, density: 23, honesty: 16 },
    });
    expect(normalized.total_score).toBe(65);
    expect(normalized.grade).toBe("B");
    expect(normalized.tags).toHaveLength(4);

    // Prompt-injection style out-of-range values are rejected (same contract as BYOK).
    for (const breakdown of [
      { evidence: 41, density: 23, honesty: 16 },
      { evidence: 26, density: -1, honesty: 16 },
      { evidence: 26, density: 23, honesty: 26 },
      { evidence: Number.NaN, density: 23, honesty: 16 },
      { evidence: "26", density: 23, honesty: 16 },
      { evidence: 26, density: 23 },
      // A self-reported content total is not accepted in place of the sub-dimensions.
      { content: 65 },
      // Old-scale / dropped dimensions (v1.1 schema, 80+20 draft) are rejected, never mis-read.
      { content_45: 30, replies_35: 20, metrics_20: 15 },
      { content: 50, metrics: 15 },
      { evidence: 26, density: 23, honesty: 16, metrics: 15 },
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
});

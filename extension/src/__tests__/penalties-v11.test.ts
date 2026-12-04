import { afterEach, describe, expect, it } from "vitest";
import {
  ACTION_LABELS,
  buildScoringSystemPrompt,
  normalizePenalties,
} from "../../../web/src/shared/scoring";
import { BYOK_SYSTEM_PROMPT, validateAndNormalizeByokModelOutput } from "../byok";
import {
  CARD_METRICS,
  computeRatingCardLayout,
  wrapTextLines,
  type MeasureFn,
} from "../card-image";
import { showFloatingRatingCard } from "../overlay";
import { validateRatingRecord } from "../security";
import type { RatingRecord } from "../types";

function makeRating(overrides: Partial<RatingRecord> = {}): RatingRecord {
  return {
    tweet_id: "2126661354790780001",
    url: "https://x.com/tester/status/2126661354790780001",
    author_name: "Tester",
    author_handle: "tester",
    author_avatar: null,
    title: "实战复盘：我如何把转化率做到 12%",
    is_article: true,
    char_len: 3200,
    estimated_read_mins: 6,
    metrics: {
      likes: 120,
      bookmarks: 240,
      replies: 15,
      retweets: 20,
      views: 15000,
      char_len: 3200,
      estimated_read_mins: 6,
      bookmark_to_like_ratio: 2,
      reply_to_like_ratio: 0.13,
      engagement_rate_pct: 2.6,
    },
    grade: "A",
    total_score: 76,
    breakdown: { content_45: 40, replies_35: 30, metrics_20: 18 },
    penalties: normalizePenalties([
      { type: "soft_ad", points: -8, label: "软广钩子", reason: "文末引流私域" },
      { type: "ai_fluff", points: -4, label: "AI注水", reason: "中段车轱辘话" },
    ]),
    penalty_total: -12,
    tags: ["营销", "复盘"],
    verdict: "有真实数据，但软广味道明显。",
    reply_sentiment: "样本评论稀疏/未展开。",
    unique_value: "直接看文末转化漏斗表。",
    replies_source: "unavailable",
    replies_notice: null,
    water_reply_count: 0,
    substantive_reply_count: 0,
    model: "gemini-2.5-flash",
    rated_at: "2026-12-04T00:00:00.000Z",
    expires_at: "2026-12-05T00:00:00.000Z",
    ...overrides,
  };
}

/** Deterministic fake glyph metrics: CJK/full-width = size, ASCII = 0.55 * size. */
const fakeMeasure: MeasureFn = (text, font) => {
  const size = Number(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? 14);
  let w = 0;
  for (const ch of Array.from(text)) w += ch.charCodeAt(0) > 0xff ? size : size * 0.55;
  return w;
};

describe("v1.1 extension: validateRatingRecord penalties compatibility", () => {
  it("legacy cached / old-backend record without penalties → [] / 0, total untouched", () => {
    const { penalties: _p, penalty_total: _t, ...legacy } = makeRating({ total_score: 88, grade: "S" });
    const v = validateRatingRecord(legacy);
    expect(v).not.toBeNull();
    expect(v).toMatchObject({ penalties: [], penalty_total: 0, total_score: 88, grade: "S" });
  });

  it("re-clamps upstream penalties and derives penalty_total locally", () => {
    const v = validateRatingRecord({
      ...makeRating(),
      penalties: [
        { type: "soft_ad", points: 99, label: "软广", reason: "引流" },
        { type: "evil", points: -5, label: "x", reason: "y" },
      ],
      penalty_total: -999,
    });
    expect(v?.penalties).toEqual([{ type: "soft_ad", points: -15, label: "软广", reason: "引流" }]);
    expect(v?.penalty_total).toBe(-15);
  });

  it("garbage penalties field never rejects an otherwise valid record", () => {
    expect(validateRatingRecord({ ...makeRating(), penalties: "boom" })?.penalties).toEqual([]);
  });
});

describe("v1.1 extension BYOK: same scoring contract as backend", () => {
  const base = {
    grade: "S",
    total_score: 99,
    breakdown: { content_45: 40, replies_35: 30, metrics_20: 18 },
    tags: ["复盘"],
    verdict: "有数据",
    reply_sentiment: "样本评论稀疏/未展开",
    unique_value: "看漏斗表",
  };

  it("recomputes total/grade with clamped penalties", () => {
    const out = validateAndNormalizeByokModelOutput(
      { ...base, penalties: [{ type: "soft_ad", points: 8, label: "软广钩子", reason: "引流私域" }] },
      true
    );
    expect(out).toMatchObject({ raw_total: 88, penalty_total: -8, total_score: 80, grade: "A" });
  });

  it("uses the shared prompt body (no drift from the Vertex prompt)", () => {
    expect(BYOK_SYSTEM_PROMPT).toBe(buildScoringSystemPrompt("评分引擎"));
    expect(BYOK_SYSTEM_PROMPT).toContain('"penalties"');
    expect(BYOK_SYSTEM_PROMPT).toContain("无实质内容，直接跳过");
  });
});

describe("v1.1 Canvas 2x card: pure layout", () => {
  const assertNoOverlap = (rating: RatingRecord) => {
    const L = computeRatingCardLayout(rating, fakeMeasure);
    for (let i = 1; i < L.blocks.length; i += 1) {
      const prev = L.blocks[i - 1];
      expect(L.blocks[i].y).toBeGreaterThanOrEqual(prev.y + prev.h);
    }
    const last = L.blocks[L.blocks.length - 1];
    expect(last.y + last.h).toBeLessThanOrEqual(L.card.y + L.card.h);
    expect(L.logicalHeight).toBe(L.card.h + CARD_METRICS.outerPad * 2);
    return L;
  };

  it("adds a dynamic-height penalty strip only when penalties exist", () => {
    const withPen = assertNoOverlap(makeRating());
    const noPen = assertNoOverlap(makeRating({ penalties: [], penalty_total: 0, total_score: 88, grade: "S" }));
    expect(noPen.penalty).toBeNull();
    expect(withPen.penalty?.lines.join("")).toContain("毒点扣分 -12：软广钩子(-8) · AI注水(-4)");
    expect(withPen.logicalHeight - noPen.logicalHeight).toBe(withPen.penalty!.h + 14);
    expect(withPen.subtitle).toContain("毒点 -12");
    expect(noPen.subtitle).not.toContain("毒点");
  });

  it("uses the action-level headline", () => {
    for (const g of ["S", "A", "B", "C"] as const) {
      expect(computeRatingCardLayout(makeRating({ grade: g }), fakeMeasure).headline).toContain(
        ACTION_LABELS[g]
      );
    }
  });

  it("long title / verdicts / penalty labels wrap & ellipsize without overlap", () => {
    const long = "超长文本".repeat(80);
    const L = assertNoOverlap(
      makeRating({
        title: long,
        verdict: long,
        reply_sentiment: long,
        unique_value: long,
        penalties: normalizePenalties([
          { type: "soft_ad", points: -15, label: "很长很长的软广标签", reason: "很长很长很长很长很长很长很长很长很长很长很长" },
          { type: "ai_fluff", points: -15, label: "很长很长的注水标签", reason: "x" },
          { type: "clickbait_anxiety", points: -10, label: "很长很长的焦虑标签", reason: "y" },
        ]),
        penalty_total: -30,
      })
    );
    expect(L.title.lines).toHaveLength(2);
    expect(L.title.lines[1].endsWith("…")).toBe(true);
    for (const row of L.rows) expect(row.lines.length).toBeLessThanOrEqual(3);
    expect(L.penalty!.lines.length).toBeGreaterThan(1);
    expect(L.penalty!.lines.length).toBeLessThanOrEqual(CARD_METRICS.penaltyMaxLines);
  });

  it("wrapTextLines never exceeds the width (closing punctuation may hang 14px)", () => {
    const cw = (ch: string) => fakeMeasure(ch, "500 14px x");
    const text = "毒点扣分，软广钩子（-8）。AI注水，mixed English words here。".repeat(4);
    const lines = wrapTextLines(text, 200, 20, cw);
    for (const line of lines) {
      const w = Array.from(line).reduce((s, ch) => s + cw(ch), 0);
      expect(w).toBeLessThanOrEqual(200 + 14);
    }
    expect(lines.join("")).toBe(text);
    expect(wrapTextLines("", 200, 3, cw)).toEqual([""]);
    expect(wrapTextLines("a\nb\nc\nd", 200, 2, cw)).toEqual(["a", "b…"]);
  });
});

/* ------------------------------------------------------------------ */
/* Overlay: penalty strip in the closed Shadow DOM, zero innerHTML      */
/* ------------------------------------------------------------------ */

class FakeEl {
  children: FakeEl[] = [];
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  className = "";
  id = "";
  title = "";
  type = "";
  disabled = false;
  private text = "";
  constructor(public tagName: string, public nodeType = 1, text = "") {
    this.text = text;
  }
  get textContent(): string {
    return this.text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this.text = String(v);
    this.children = [];
  }
  set innerHTML(_v: string) {
    throw new Error("SECURITY VIOLATION: innerHTML");
  }
  appendChild(c: FakeEl) {
    this.children.push(c);
    return c;
  }
  setAttribute(k: string, v: string) {
    this.attributes.set(k, v);
  }
  addEventListener() {}
  remove() {}
  shadow: FakeEl | null = null;
  attachShadow() {
    this.shadow = new FakeEl("#shadow", 11);
    return this.shadow;
  }
}

describe("v1.1 overlay penalty strip", () => {
  const original = (globalThis as { document?: unknown }).document;
  afterEach(() => {
    (globalThis as { document?: unknown }).document = original;
  });

  const render = (rating: RatingRecord) => {
    (globalThis as { document?: unknown }).document = {
      body: new FakeEl("body"),
      getElementById: () => null,
      createElement: (t: string) => new FakeEl(t),
      createTextNode: (t: string) => new FakeEl("#text", 3, t),
    };
    const host = showFloatingRatingCard(rating, {
      apiBaseUrl: "https://x-worth-read.vercel.app",
      followedTags: [],
      blockedTags: [],
      autoCollectFromFeed: true,
    }) as unknown as FakeEl;
    const all: FakeEl[] = [];
    const walk = (n: FakeEl) => {
      all.push(n);
      n.children.forEach(walk);
    };
    walk(host.shadow!);
    return { text: host.shadow!.textContent, all };
  };

  it("shows the warning strip + action label when penalties exist", () => {
    const { text, all } = render(makeRating());
    expect(text).toContain("毒点扣分 -12：软广钩子(-8) · AI注水(-4)");
    expect(text).toContain(`${ACTION_LABELS.A} · 76/100`);
    const strip = all.find((n) => n.className === "penalty");
    expect(strip?.attributes.get("role")).toBe("note");
  });

  it("keeps the card clean (no strip, no fake '0 毒点') without penalties", () => {
    const { text, all } = render(makeRating({ penalties: [], penalty_total: 0, total_score: 88, grade: "S" }));
    expect(text).not.toContain("毒点");
    expect(all.some((n) => n.className === "penalty")).toBe(false);
    expect(text).toContain(ACTION_LABELS.S);
  });

  it("renders hostile penalty text inertly", () => {
    const { text, all } = render(
      makeRating({
        penalties: normalizePenalties([
          { type: "soft_ad", points: -5, label: "<img onerror=1>", reason: "<script>x</script>" },
        ]),
        penalty_total: -5,
        total_score: 83,
      })
    );
    expect(text).toContain("<img one(-5)"); // truncated to 8 code points, shown as text
    expect(all.some((n) => n.tagName.toUpperCase() === "IMG" || n.tagName.toUpperCase() === "SCRIPT")).toBe(false);
  });
});

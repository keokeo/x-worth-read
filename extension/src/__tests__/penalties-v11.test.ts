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
    scoring_version: 2,
    grade: "A",
    total_score: 76,
    breakdown: { content: 88, parts: { evidence: 35, density: 31, honesty: 22 } },
    penalties: normalizePenalties([
      { type: "soft_ad", points: -8, label: "软广钩子", reason: "文末引流私域" },
      { type: "ai_fluff", points: -4, label: "AI注水", reason: "中段车轱辘话" },
    ]),
    penalty_total: -12,
    tags: ["营销", "复盘"],
    verdict: "有真实数据，但软广味道明显。",
    unique_value: "直接看文末转化漏斗表。",
    model: "gemini-2.5-flash",
    rated_at: "2026-12-04T00:00:00.000Z",
    expires_at: "2026-12-05T00:00:00.000Z",
    ...overrides,
  };
}

/**
 * A record exactly as the pre-v1.2 backend (still live until the v1.2 deploy) or
 * an old local cache returns it: v1 scale, reply fields, no scoring_version.
 */
function legacyRating(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const { scoring_version: _v, breakdown: _b, ...rest } = makeRating();
  return {
    ...rest,
    breakdown: { content_45: 40, replies_35: 30, metrics_20: 18 }, // old raw 88
    reply_sentiment: "样本评论稀疏/未展开。",
    replies_source: "twitterapi.io",
    replies_notice: null,
    water_reply_count: 2,
    substantive_reply_count: 6,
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
  it("old-backend v1.1 record: old formula reconciles, then converts to the new scale", () => {
    // old: 40+30+18-12 = 76 A → new: round(40×100/45)=89 - 12 = 77 A (replies & engagement dropped)
    const v = validateRatingRecord(legacyRating());
    expect(v).toMatchObject({
      scoring_version: 2,
      breakdown: { content: 89, parts: null },
      total_score: 77,
      grade: "A",
      penalty_total: -12,
    });
    // reply fields are dropped from the stored / rendered record
    for (const key of ["reply_sentiment", "replies_source", "replies_notice", "water_reply_count", "substantive_reply_count"]) {
      expect(v).not.toHaveProperty(key);
    }
    // a tampered old total is still rejected before conversion
    expect(validateRatingRecord(legacyRating({ total_score: 77 }))).toBeNull();
  });

  it("legacy v1.0 cache (no penalty keys) converts deterministically, historical total ignored", () => {
    const { penalties: _p, penalty_total: _t, ...legacy } = legacyRating({ total_score: 61, grade: "B" });
    expect(validateRatingRecord(legacy)).toMatchObject({
      scoring_version: 2,
      breakdown: { content: 89, parts: null },
      penalties: [],
      penalty_total: 0,
      total_score: 89,
      grade: "S",
    });
  });

  it("unknown future scoring_version is rejected (fail closed)", () => {
    expect(validateRatingRecord(makeRating({ scoring_version: 3 as never }))).toBeNull();
    expect(validateRatingRecord(makeRating({ scoring_version: "2" as never }))).toBeNull();
  });

  it("consistent v1.1 record passes with derived values", () => {
    const v = validateRatingRecord(makeRating());
    expect(v).toMatchObject({ total_score: 76, grade: "A", penalty_total: -12 });
    expect(v?.penalties?.map((p) => p.points)).toEqual([-8, -4]);
  });

  it("consistent record without penalty_total key (penalties only) passes", () => {
    const { penalty_total: _t, ...rest } = makeRating();
    expect(validateRatingRecord(rest)).toMatchObject({ total_score: 76, grade: "A", penalty_total: -12 });
  });

  it("consistent record with only penalty_total key (no penalties) is treated as v1.1 with []", () => {
    const { penalties: _p, ...rest } = makeRating({ penalty_total: 0, total_score: 88, grade: "S" });
    expect(validateRatingRecord(rest)).toMatchObject({ penalties: [], penalty_total: 0, total_score: 88 });
    const { penalties: _q, ...forged } = makeRating();
    expect(validateRatingRecord(forged)).toBeNull(); // 76/A/-12 but no penalties to justify it
  });

  it("rejects a wrong total_score", () => {
    expect(validateRatingRecord(makeRating({ total_score: 88 }))).toBeNull();
    expect(validateRatingRecord(makeRating({ total_score: 77 }))).toBeNull();
  });

  it("rejects a wrong grade", () => {
    expect(validateRatingRecord(makeRating({ grade: "S" }))).toBeNull();
    expect(validateRatingRecord(makeRating({ grade: "B" }))).toBeNull();
  });

  // raw_total 88; penalty chosen so that the derived total sits on either side of a grade boundary.
  const boundary = (points: number, total: number, grade: RatingRecord["grade"]) =>
    makeRating({
      total_score: total,
      grade,
      penalties: normalizePenalties([{ type: "soft_ad", points, label: "软广", reason: "引流" }]),
      penalty_total: points,
    });

  it.each([
    [-3, 85, "S", "A"],
    [-4, 84, "A", "S"],
    [-13, 75, "A", "B"],
    [-14, 74, "B", "A"],
  ] as const)("grade boundary: penalty %i → %i/%s passes, claiming %s is rejected", (pts, total, good, bad) => {
    expect(validateRatingRecord(boundary(pts, total, good))).toMatchObject({ total_score: total, grade: good });
    expect(validateRatingRecord(boundary(pts, total, bad))).toBeNull();
  });

  it("grade boundary 59/60 (B/C)", () => {
    // raw 78 - 18 = 60 → B; raw 78 - 19 = 59 → C
    const make = (pen: { type: "soft_ad" | "clickbait_anxiety"; points: number }[], total: number, grade: RatingRecord["grade"]) => {
      const penalties = normalizePenalties(pen.map((p) => ({ ...p, label: "毒点", reason: "依据" })));
      return makeRating({
        breakdown: { content: 78, parts: { evidence: 32, density: 28, honesty: 18 } },
        penalties,
        penalty_total: penalties.reduce((s, p) => s + p.points, 0),
        total_score: total,
        grade,
      });
    };
    const sixty = [{ type: "soft_ad" as const, points: -10 }, { type: "clickbait_anxiety" as const, points: -8 }];
    const fiftyNine = [{ type: "soft_ad" as const, points: -10 }, { type: "clickbait_anxiety" as const, points: -9 }];
    expect(validateRatingRecord(make(sixty, 60, "B"))).toMatchObject({ total_score: 60, grade: "B" });
    expect(validateRatingRecord(make(sixty, 60, "C"))).toBeNull();
    expect(validateRatingRecord(make(fiftyNine, 59, "C"))).toMatchObject({ total_score: 59, grade: "C" });
    expect(validateRatingRecord(make(fiftyNine, 59, "B"))).toBeNull();
  });

  it("rejects a forged penalty_total", () => {
    expect(validateRatingRecord(makeRating({ penalty_total: -999 }))).toBeNull();
    expect(validateRatingRecord(makeRating({ penalty_total: 0 }))).toBeNull();
    expect(validateRatingRecord(makeRating({ penalty_total: "-12" as unknown as number }))).toBeNull();
  });

  it("rejects when sanitizing changes points (over cap, positive, duplicate type, invalid type)", () => {
    const withRaw = (penalties: unknown[], penalty_total: number, total_score: number) =>
      validateRatingRecord({ ...makeRating(), penalties, penalty_total, total_score });
    // over cap: -99 clamps to -15 → claimed 88-99 ≠ 73
    expect(withRaw([{ type: "soft_ad", points: -99, label: "软广", reason: "引流" }], -30, 58)).toBeNull();
    // positive 8 is normalized to -8 → claimed +8 never matches
    expect(withRaw([{ type: "soft_ad", points: 8, label: "软广", reason: "引流" }], 8, 96)).toBeNull();
    // duplicate type: only the heaviest survives → -5, claimed -10
    expect(
      withRaw(
        [
          { type: "soft_ad", points: -5, label: "软广", reason: "引流" },
          { type: "soft_ad", points: -5, label: "软广2", reason: "引流2" },
        ],
        -10,
        78
      )
    ).toBeNull();
    // invalid type dropped → 0, claimed -5
    expect(withRaw([{ type: "evil", points: -5, label: "x", reason: "y" }], -5, 83)).toBeNull();
    // garbage penalties field normalizes to [] → total must equal raw 88, claimed 76
    expect(validateRatingRecord({ ...makeRating(), penalties: "boom" })).toBeNull();
  });

  it("passes when sanitizing only touches label/reason text (truncation, control chars)", () => {
    const v = validateRatingRecord({
      ...makeRating(),
      penalties: [
        { type: "ai_fluff", points: -4, label: "AI\u0000注水\u202E", reason: "中段车轱辘话".repeat(10) },
        { type: "soft_ad", points: -8, label: "很长很长很长的软广钩子", reason: "文末引流私域" },
      ],
    });
    expect(v).toMatchObject({ total_score: 76, grade: "A", penalty_total: -12 });
    expect(v?.penalties?.[0]).toMatchObject({ type: "soft_ad", points: -8, label: "很长很长很长的软" });
    expect(v?.penalties?.[1].label).toBe("AI 注水");
    expect(Array.from(v!.penalties![1].reason).length).toBeLessThanOrEqual(24);
  });

  it("returns derived (integer) breakdown values", () => {
    const v = validateRatingRecord(
      makeRating({ breakdown: { content: 88, parts: { evidence: 34.6, density: 31.2, honesty: 22.1 } } })
    );
    expect(v?.breakdown).toEqual({ content: 88, parts: { evidence: 35, density: 31, honesty: 22 } });
  });

  it("validated output re-validates (queue cache round-trip is stable)", () => {
    const hop = (r: unknown) => JSON.parse(JSON.stringify(r)); // persistence / runtime messaging
    for (const input of [makeRating(), legacyRating(), (({ penalties: _p, penalty_total: _t, ...r }) => r)(legacyRating())]) {
      const first = validateRatingRecord(hop(input));
      expect(first).not.toBeNull();
      const second = validateRatingRecord(hop(first));
      const third = validateRatingRecord(hop(second));
      expect(second).toEqual(first);
      expect(third).toEqual(first);
    }
  });
});

describe("v1.1 extension BYOK: same scoring contract as backend", () => {
  const base = {
    grade: "S",
    total_score: 99,
    breakdown: { evidence: 35, density: 31, honesty: 22 },
    tags: ["复盘"],
    verdict: "有数据",
    unique_value: "看漏斗表",
  };

  it("recomputes total/grade with clamped penalties", () => {
    const out = validateAndNormalizeByokModelOutput(
      { ...base, penalties: [{ type: "soft_ad", points: 8, label: "软广钩子", reason: "引流私域" }] }
    );
    expect(out).toMatchObject({ raw_total: 88, penalty_total: -8, total_score: 80, grade: "A" });
  });

  it("BYOK-normalized output (hostile penalties, forged total/grade) yields a record that passes validateRatingRecord", () => {
    for (const penalties of [
      [],
      [{ type: "soft_ad", points: 8, label: "软广钩子", reason: "引流私域" }],
      [
        { type: "soft_ad", points: -99, label: "很长很长很长的软广钩子", reason: "x".repeat(80) },
        { type: "soft_ad", points: -3, label: "重复", reason: "重复" },
        { type: "ai_fluff", points: -15, label: "AI\u0000注水", reason: "注水" },
        { type: "clickbait_anxiety", points: -10, label: "标题党", reason: "未兑现" },
        { type: "evil", points: -5, label: "x", reason: "y" },
      ],
    ]) {
      const out = validateAndNormalizeByokModelOutput({ ...base, penalties });
      const record = makeRating({
        grade: out.grade,
        total_score: out.total_score,
        breakdown: out.breakdown,
        penalties: out.penalties,
        penalty_total: out.penalty_total,
      });
      const v = validateRatingRecord(JSON.parse(JSON.stringify(record)));
      expect(v).not.toBeNull();
      expect(v).toMatchObject({
        grade: out.grade,
        total_score: out.total_score,
        penalty_total: out.penalty_total,
        penalties: out.penalties,
      });
    }
  });

  it("uses the shared prompt body (no drift from the Vertex prompt)", () => {
    expect(BYOK_SYSTEM_PROMPT).toBe(buildScoringSystemPrompt("评分引擎"));
    expect(BYOK_SYSTEM_PROMPT).toContain('"penalties"');
    expect(BYOK_SYSTEM_PROMPT).toContain("无实质内容，直接跳过");
    for (const banned of ["评论", "水评", "reply_sentiment", "top_replies_sample"]) {
      expect(BYOK_SYSTEM_PROMPT).not.toContain(banned);
    }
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

  it("v1.2: 2x card shows 正文 /100 with its sub-dimensions and only the 定性 / 干货 rows", () => {
    const L = computeRatingCardLayout(makeRating(), fakeMeasure);
    expect(L.subtitle).toBe("正文 88/100（一手实证 35/40 · 信息密度 31/35 · 逻辑诚实 22/25） · 毒点 -12");
    expect(L.rows.map((r) => r.prefix)).toEqual(["定性：", "干货/读法："]);
    const allText = [L.headline, L.subtitle, ...L.rows.flatMap((r) => r.lines), ...L.title.lines].join("\n");
    for (const banned of ["评论", "互动", "藏/赞", "/45", "/80"]) expect(allText).not.toContain(banned);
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

  it("v1.2: overlay renders the three pure-content bars and no replies / engagement dimension", () => {
    const { text, all } = render(makeRating());
    expect(all.filter((n) => n.className === "bar-box")).toHaveLength(3);
    for (const needle of ["一手实证", "35/40", "信息密度", "31/35", "逻辑诚实", "22/25"]) {
      expect(text).toContain(needle);
    }
    for (const banned of ["评论", "互动", "藏/赞", "/45", "/80", "保守分"]) expect(text).not.toContain(banned);
  });

  it("v1.2: a converted legacy record (no sub-dimensions) renders one 正文 /100 bar", () => {
    const { text, all } = render(
      makeRating({ breakdown: { content: 89, parts: null }, penalties: [], penalty_total: 0, total_score: 89, grade: "S" })
    );
    expect(all.filter((n) => n.className === "bar-box")).toHaveLength(1);
    expect(text).toContain("89/100");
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

"use client";

import { useState } from "react";
import type { RatingGrade, RatingRecord } from "@/lib/types";
import { ACTION_LABELS, formatPenaltySummary } from "@/shared/scoring";

const GRADE_STYLE: Record<
  RatingGrade,
  {
    topBorder: string;
    badgeBg: string;
    barColor: string;
    pillClass: string;
  }
> = {
  S: {
    topBorder: "border-t-[5px] border-t-[#059669]",
    badgeBg: "bg-gradient-to-br from-[#059669] to-[#10B981]",
    barColor: "#059669",
    pillClass: "bg-[#D1FAE5] text-[#065F46]",
  },
  A: {
    topBorder: "border-t-[5px] border-t-[#2563EB]",
    badgeBg: "bg-gradient-to-br from-[#1D4ED8] to-[#3B82F6]",
    barColor: "#2563EB",
    pillClass: "bg-[#DBEAFE] text-[#1E40AF]",
  },
  B: {
    topBorder: "border-t-[5px] border-t-[#D97706]",
    badgeBg: "bg-gradient-to-br from-[#B45309] to-[#F59E0B]",
    barColor: "#D97706",
    pillClass: "bg-[#FEF3C7] text-[#92400E]",
  },
  C: {
    topBorder: "border-t-[5px] border-t-[#DC2626]",
    badgeBg: "bg-gradient-to-br from-[#B91C1C] to-[#EF4444]",
    barColor: "#DC2626",
    pillClass: "bg-[#FEE2E2] text-[#991B1B]",
  },
};

function formatCompactNumber(num: number): string {
  if (num >= 10_000) {
    return `${(num / 10_000).toFixed(1)}万`;
  }
  return num.toLocaleString("zh-CN");
}

function formatCharLen(len: number): string {
  if (len >= 1000) {
    return `${(len / 1000).toFixed(1)}k字`;
  }
  return `${len}字`;
}

export function RatingCard({
  rating,
  cached,
  highlightNew,
}: {
  rating: RatingRecord;
  cached?: boolean;
  highlightNew?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const style = GRADE_STYLE[rating.grade] ?? GRADE_STYLE.B;
  const actionLabel = ACTION_LABELS[rating.grade] ?? ACTION_LABELS.B;
  // Legacy cached rows have no penalties → null → no strip (never fake "0 毒点").
  const penaltySummary = formatPenaltySummary(rating.penalties);

  const contentPct = Math.round((rating.breakdown.content_45 / 45) * 100);
  const repliesPct = Math.round((rating.breakdown.replies_35 / 35) * 100);
  const metricsPct = Math.round((rating.breakdown.metrics_20 / 20) * 100);

  return (
    <article
      className={`flex flex-col justify-between rounded-2xl border-[1.5px] border-[#DDE5EE] bg-white p-5 shadow-[0_6px_18px_rgba(15,23,42,0.045)] transition-shadow hover:shadow-[0_10px_24px_rgba(15,23,42,0.08)] ${style.topBorder} ${
        highlightNew ? "ring-2 ring-[#0F172A]/15" : ""
      }`}
    >
      <div>
        {/* Top Row: Grade Badge + Breakdown + Tags */}
        <div className="mb-3 flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div
              className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-xl text-2xl font-black text-white shadow-sm ${style.badgeBg}`}
            >
              {rating.grade}
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-[15px] font-extrabold text-[#0F172A]">
                  {actionLabel} · {rating.total_score}/100
                </span>
                {cached !== undefined && (
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${
                      cached
                        ? "bg-emerald-50 text-emerald-700"
                        : "bg-sky-50 text-sky-700"
                    }`}
                  >
                    {cached ? "缓存秒回" : "实时新评"}
                  </span>
                )}
              </div>
              <div className="mt-0.5 text-xs font-semibold text-[#64748B]">
                正文 {rating.breakdown.content_45}/45 · 评论{" "}
                {rating.breakdown.replies_35}/35 · 互动{" "}
                {rating.breakdown.metrics_20}/20
              </div>
            </div>
          </div>

          <div className="flex flex-wrap justify-end gap-1.5">
            {rating.tags.map((tag) => (
              <span
                key={tag}
                className="rounded-full bg-[#F1F5F9] px-2.5 py-1 text-[11px] font-bold text-[#334155]"
              >
                {tag}
              </span>
            ))}
            {rating.replies_source === "unavailable" && (
              <span className="rounded-full bg-[#FEF3C7] px-2.5 py-1 text-[11px] font-bold text-[#92400E]">
                评论源未配置·保守分
              </span>
            )}
          </div>
        </div>

        {/* 3 Mini Score Bars */}
        <div className="mb-3 grid grid-cols-3 gap-2">
          <div className="rounded-lg bg-[#F8FAFC] px-2.5 py-1.5">
            <div className="mb-1 flex justify-between text-[11px] font-semibold text-[#475569]">
              <span>正文</span>
              <span className="text-[#0F172A]">{rating.breakdown.content_45}/45</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#E2E8F0]">
              <div
                className="h-full rounded-full"
                style={{ width: `${contentPct}%`, backgroundColor: style.barColor }}
              />
            </div>
          </div>
          <div className="rounded-lg bg-[#F8FAFC] px-2.5 py-1.5">
            <div className="mb-1 flex justify-between text-[11px] font-semibold text-[#475569]">
              <span>评论</span>
              <span className="text-[#0F172A]">{rating.breakdown.replies_35}/35</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#E2E8F0]">
              <div
                className="h-full rounded-full"
                style={{ width: `${repliesPct}%`, backgroundColor: "#D97706" }}
              />
            </div>
          </div>
          <div className="rounded-lg bg-[#F8FAFC] px-2.5 py-1.5">
            <div className="mb-1 flex justify-between text-[11px] font-semibold text-[#475569]">
              <span>互动</span>
              <span className="text-[#0F172A]">{rating.breakdown.metrics_20}/20</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#E2E8F0]">
              <div
                className="h-full rounded-full"
                style={{ width: `${metricsPct}%`, backgroundColor: "#2563EB" }}
              />
            </div>
          </div>
        </div>

        {/* Toxic-point penalty strip (only when the model flagged penalties) */}
        {penaltySummary && (
          <div
            role="note"
            className="mb-3 rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-3 py-1.5 text-[12px] font-bold leading-snug text-[#B91C1C]"
            title={rating.penalties.map((p) => `${p.label}：${p.reason}`).join("\n")}
          >
            ⚠ {penaltySummary}
          </div>
        )}

        {/* Title & Author */}
        <h3 className="mb-2.5 line-clamp-2 text-[15px] font-extrabold leading-snug text-[#1E293B]">
          <a
            href={rating.url}
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-[#2563EB] hover:underline"
          >
            @{rating.author_handle}｜{rating.title}
          </a>
        </h3>

        {/* Metrics Strip */}
        <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-[#E2E8F0] bg-[#F8FAFC] px-3 py-1.5 text-[11.5px] font-semibold text-[#475569]">
          <span>
            约 <b className="text-[#0F172A]">{rating.estimated_read_mins} 分钟</b>(
            {formatCharLen(rating.char_len)})
          </span>
          <span>
            藏/赞{" "}
            <b className="text-[#0F172A]">
              {rating.metrics.bookmark_to_like_ratio.toFixed(2)}
            </b>
          </span>
          <span>
            互动率{" "}
            <b className="text-[#0F172A]">
              {rating.metrics.engagement_rate_pct.toFixed(2)}%
            </b>
          </span>
          <span>
            赞 <b className="text-[#0F172A]">{formatCompactNumber(rating.metrics.likes)}</b> · 藏{" "}
            <b className="text-[#0F172A]">{formatCompactNumber(rating.metrics.bookmarks)}</b>
          </span>
        </div>

        {/* 3 Structured Verdict Rows */}
        <div className="flex flex-col gap-2">
          <div className="rounded-lg border-l-[3px] border-l-[#0F172A] bg-[#F8FAFC] px-3 py-2 text-[12.8px] leading-relaxed text-[#334155]">
            <strong className="text-[#0F172A]">定性：</strong>
            {rating.verdict}
          </div>
          <div className="rounded-lg border-l-[3px] border-l-[#D97706] bg-[#FFFBEB] px-3 py-2 text-[12.8px] leading-relaxed text-[#334155]">
            <strong className="text-[#0F172A]">评论风向：</strong>
            {rating.reply_sentiment}
          </div>
          <div className="rounded-lg border-l-[3px] border-l-[#059669] bg-[#ECFDF5] px-3 py-2 text-[12.8px] leading-relaxed text-[#334155]">
            <strong className="text-[#0F172A]">干货/读法：</strong>
            {rating.unique_value}
          </div>
        </div>
      </div>

      {/* Footer / Expandable Detail */}
      <div className="mt-3 border-t border-[#EEF2F6] pt-2.5">
        <div className="flex items-center justify-between text-xs text-[#64748B]">
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="cursor-pointer font-semibold text-[#475569] hover:text-[#0F172A]"
          >
            {expanded ? "收起详情 ▲" : "展开完整指标 ▼"}
          </button>
          <div className="flex items-center gap-3">
            <span>X Article 长文</span>
            <a
              href={rating.url}
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold text-[#2563EB] hover:underline"
            >
              看原文 ↗
            </a>
          </div>
        </div>

        {expanded && (
          <div className="mt-2.5 rounded-lg bg-[#F8FAFC] p-3 text-[11.5px] text-[#475569]">
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
              <div>曝光：{formatCompactNumber(rating.metrics.views)}</div>
              <div>点赞：{formatCompactNumber(rating.metrics.likes)}</div>
              <div>收藏：{formatCompactNumber(rating.metrics.bookmarks)}</div>
              <div>回复：{formatCompactNumber(rating.metrics.replies)}</div>
              <div>转发：{formatCompactNumber(rating.metrics.retweets)}</div>
              <div>
                回复/赞：{rating.metrics.reply_to_like_ratio.toFixed(2)}
              </div>
            </div>
            <div className="mt-2 border-t border-[#E2E8F0] pt-2 text-[11px] text-[#64748B]">
              <div>
                评论源：
                {rating.replies_source === "twitterapi.io"
                  ? `twitterapi.io（有效评论 ${rating.substantive_reply_count} 条，过滤水评 ${rating.water_reply_count} 条）`
                  : rating.replies_notice || "未配置评论源（已按保守中立分降级）"}
              </div>
              <div className="mt-0.5">
                Tweet ID：{rating.tweet_id} · 引擎：{rating.model} · 评级时间：
                {new Date(rating.rated_at).toLocaleString("zh-CN")}
              </div>
            </div>
          </div>
        )}
      </div>
    </article>
  );
}

"use client";

import { useEffect, useRef, useState } from "react";
import type {
  Layer1Metrics,
  MetricsRefreshApiResponse,
  RatingGrade,
  RatingRecord,
} from "@/lib/types";
import {
  formatExternalArticleSummary,
  sanitizeSafeExternalUrl,
} from "@/shared/external-article";
import {
  ACTION_LABELS,
  breakdownBars,
  formatBreakdown,
  formatPenaltySummary,
} from "@/shared/scoring";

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

export function formatRelativeUpdatedTime(iso: string, nowMs = Date.now()): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffMs = nowMs - ts;
  if (diffMs < 60_000) return "刚刚";
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)} 分钟前`;
  if (diffMs < 86_400_000) return `${Math.floor(diffMs / 3_600_000)} 小时前`;
  if (diffMs < 30 * 86_400_000) return `${Math.floor(diffMs / 86_400_000)} 天前`;
  return iso.slice(0, 10);
}

export function RatingCard({
  rating,
  cached,
  highlightNew,
  onMetricsUpdated,
}: {
  rating: RatingRecord;
  cached?: boolean;
  highlightNew?: boolean;
  onMetricsUpdated?: (
    tweetId: string,
    metrics: Layer1Metrics,
    metricsUpdatedAt: string
  ) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [refreshFeedback, setRefreshFeedback] = useState<{
    tone: "success" | "muted" | "error";
    text: string;
  } | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const interval = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => {
      clearInterval(interval);
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    };
  }, []);

  const showFeedback = (tone: "success" | "muted" | "error", text: string) => {
    setRefreshFeedback({ tone, text });
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = setTimeout(() => {
      setRefreshFeedback(null);
    }, 4500);
  };

  const handleRefreshMetrics = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const res = await fetch("/api/metrics/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tweetId: rating.tweet_id }),
      });
      const json = (await res.json()) as Partial<MetricsRefreshApiResponse> & {
        message?: string;
      };
      if (!res.ok) {
        showFeedback("error", json.message || "热度刷新失败，请稍后重试");
        return;
      }
      if (json.metrics && json.metrics_updated_at) {
        onMetricsUpdated?.(rating.tweet_id, json.metrics, json.metrics_updated_at);
        setNowMs(Date.now());
      }
      if (json.refreshed) {
        showFeedback("success", "热度已更新");
      } else {
        const mins = Math.max(1, Math.ceil((json.cooldown_remaining_sec ?? 60) / 60));
        showFeedback("muted", `刚刚更新过，约 ${mins} 分钟后可再刷`);
      }
    } catch {
      showFeedback("error", "网络异常，暂无法刷新热度");
    } finally {
      setRefreshing(false);
    }
  };

  const effectiveMetricsUpdatedAt = rating.metrics_updated_at || rating.rated_at;
  const relativeUpdatedText = formatRelativeUpdatedTime(effectiveMetricsUpdatedAt, nowMs);
  const style = GRADE_STYLE[rating.grade] ?? GRADE_STYLE.B;
  const actionLabel = ACTION_LABELS[rating.grade] ?? ACTION_LABELS.B;
  // Legacy cached rows have no penalties → null → no strip (never fake "0 毒点").
  const penaltySummary = formatPenaltySummary(rating.penalties);
  const externalArticle = rating.external_article ?? null;
  const externalSummary = formatExternalArticleSummary(externalArticle);
  const safeExternalUrl = externalArticle
    ? sanitizeSafeExternalUrl(externalArticle.url)
    : null;

  const bars = breakdownBars(rating.breakdown);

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
                {formatBreakdown(rating.breakdown)}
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
          </div>
        </div>

        {/* Pure-content score bars (sub-dimensions from shared CONTENT_RUBRIC) */}
        <div
          className="mb-3 grid gap-2"
          style={{ gridTemplateColumns: `repeat(${bars.length}, minmax(0, 1fr))` }}
        >
          {bars.map((bar) => (
            <div key={bar.label} className="rounded-lg bg-[#F8FAFC] px-2.5 py-1.5">
              <div className="mb-1 flex justify-between text-[11px] font-semibold text-[#475569]">
                <span>{bar.label}</span>
                <span className="text-[#0F172A]">
                  {bar.value}/{bar.max}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#E2E8F0]">
                <div
                  className="h-full rounded-full"
                  style={{
                    width: `${Math.round((bar.value / bar.max) * 100)}%`,
                    backgroundColor: style.barColor,
                  }}
                />
              </div>
            </div>
          ))}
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

        {/* External article deep-read indicator (pure React text, sanitized http/https link only) */}
        {externalSummary && externalArticle && (
          <div
            role="note"
            className={`mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-1.5 text-[11.5px] font-semibold leading-snug ${
              externalArticle.status === "extracted"
                ? "border-[#BAE6FD] bg-[#F0F9FF] text-[#0369A1]"
                : "border-[#E2E8F0] bg-[#F8FAFC] text-[#64748B]"
            }`}
          >
            <span>
              {externalArticle.status === "extracted" ? "📄 " : "ℹ "}
              {externalSummary}
            </span>
            {safeExternalUrl && (
              <a
                href={safeExternalUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="shrink-0 font-bold underline hover:text-[#0F172A]"
              >
                外链原文 ↗
              </a>
            )}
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

        {/* Meta strip: read time + public counts + freshness/refresh (display only, never scored) */}
        <div className="mb-3 rounded-lg border border-[#E2E8F0] bg-[#F8FAFC] px-3 py-1.5 text-[11.5px] font-semibold text-[#475569]">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span>
                约 <b className="text-[#0F172A]">{rating.estimated_read_mins} 分钟</b>(
                {formatCharLen(rating.char_len)})
              </span>
              <span title="公开数据仅供参考，不参与评分">
                赞 <b className="text-[#0F172A]">{formatCompactNumber(rating.metrics.likes)}</b> · 藏{" "}
                <b className="text-[#0F172A]">{formatCompactNumber(rating.metrics.bookmarks)}</b> · 览{" "}
                <b className="text-[#0F172A]">{formatCompactNumber(rating.metrics.views)}</b>
              </span>
            </div>
            <div className="flex items-center gap-2 text-[11px] font-medium text-[#64748B]">
              {relativeUpdatedText && (
                <span
                  suppressHydrationWarning
                  title={`热度更新时间：${effectiveMetricsUpdatedAt}`}
                >
                  热度更新于 {relativeUpdatedText}
                </span>
              )}
              <button
                type="button"
                onClick={handleRefreshMetrics}
                disabled={refreshing}
                className="cursor-pointer rounded-md border border-[#CBD5E1] bg-white px-2 py-0.5 text-[11px] font-semibold text-[#475569] transition hover:border-[#94A3B8] hover:text-[#0F172A] disabled:cursor-not-allowed disabled:opacity-60"
                title="拉取最新点赞、收藏与浏览数（不改评分）"
              >
                {refreshing ? "刷新中..." : "刷新热度"}
              </button>
            </div>
          </div>
          {refreshFeedback && (
            <div
              role="status"
              className={`mt-1 text-[11px] font-semibold ${
                refreshFeedback.tone === "success"
                  ? "text-[#059669]"
                  : refreshFeedback.tone === "error"
                    ? "text-[#DC2626]"
                    : "text-[#64748B]"
              }`}
            >
              {refreshFeedback.text}
            </div>
          )}
        </div>

        {/* Structured Verdict Rows */}
        <div className="flex flex-col gap-2">
          <div className="rounded-lg border-l-[3px] border-l-[#0F172A] bg-[#F8FAFC] px-3 py-2 text-[12.8px] leading-relaxed text-[#334155]">
            <strong className="text-[#0F172A]">定性：</strong>
            {rating.verdict}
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
            <span>
              {externalArticle?.status === "extracted"
                ? `外链长文 · ${externalArticle.domain}`
                : "X Article 长文"}
            </span>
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
            </div>
            <div className="mt-1 text-[11px] text-[#94A3B8]">公开数据仅供参考，不参与评分（v1.2 起纯正文评分）</div>
            <div className="mt-2 border-t border-[#E2E8F0] pt-2 text-[11px] text-[#64748B]">
              <div>
                Tweet ID：{rating.tweet_id} · 引擎：{rating.model} · 评级时间：
                {new Date(rating.rated_at).toLocaleString("zh-CN")} · 热度更新：
                {new Date(effectiveMetricsUpdatedAt).toLocaleString("zh-CN")}
              </div>
            </div>
          </div>
        )}
      </div>
    </article>
  );
}

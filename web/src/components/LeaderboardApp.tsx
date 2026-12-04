"use client";

import { useCallback, useEffect, useState } from "react";
import type { LeaderboardResponse, RateApiResponse } from "@/lib/types";
import { GRADE_SHORT_LABELS as G } from "@/shared/scoring";
import { RatingCard } from "./RatingCard";

type ViewFilter = "all" | "good" | "avoid" | "S" | "A" | "B" | "C";
type SortOption = "score" | "latest" | "bookmarks";

export function LeaderboardApp({
  initialData,
}: {
  initialData: LeaderboardResponse;
}) {
  const [data, setData] = useState<LeaderboardResponse>(initialData);
  const [view, setView] = useState<ViewFilter>("all");
  const [selectedTag, setSelectedTag] = useState<string>("");
  const [sort, setSort] = useState<SortOption>("score");
  const [loadingList, setLoadingList] = useState(false);

  // Interactive rating form
  const [inputUrl, setInputUrl] = useState("");
  const [ratingLoading, setRatingLoading] = useState(false);
  const [rateError, setRateError] = useState<string | null>(null);
  const [liveResult, setLiveResult] = useState<RateApiResponse | null>(null);

  const fetchLeaderboard = useCallback(
    async (nextView: ViewFilter, nextTag: string, nextSort: SortOption) => {
      setLoadingList(true);
      try {
        const params = new URLSearchParams({
          view: nextView,
          sort: nextSort,
          limit: "30",
        });
        if (nextTag) params.set("tag", nextTag);
        const res = await fetch(`/api/leaderboard?${params.toString()}`, {
          cache: "no-store",
        });
        if (res.ok) {
          const json = (await res.json()) as LeaderboardResponse;
          setData(json);
        }
      } finally {
        setLoadingList(false);
      }
    },
    []
  );

  useEffect(() => {
    void fetchLeaderboard(view, selectedTag, sort);
  }, [view, selectedTag, sort, fetchLeaderboard]);

  async function handleRateSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = inputUrl.trim();
    if (!trimmed) {
      setRateError("请先粘贴 X 长文（X Article）链接或纯数字 Tweet ID");
      return;
    }

    setRatingLoading(true);
    setRateError(null);

    try {
      const res = await fetch("/api/rate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ url: trimmed }),
      });

      const json = (await res.json()) as RateApiResponse & {
        error?: string;
        message?: string;
      };

      if (!res.ok) {
        setRateError(json.message || "评级失败，请检查链接后重试");
        return;
      }

      setLiveResult(json);
      setInputUrl("");
      await fetchLeaderboard(view, selectedTag, sort);
    } catch {
      setRateError("网络请求失败，请确认本地后端服务正常");
    } finally {
      setRatingLoading(false);
    }
  }

  const goodCount = data.stats.s_count + data.stats.a_count;
  const avoidCount = data.stats.b_count + data.stats.c_count;

  return (
    <div className="min-h-screen bg-[#F4F6F9] text-[#0F172A]">
      {/* Top Bar */}
      <header className="border-b border-[#DCE3EC] bg-white/95 backdrop-blur">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-5 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-[#059669] to-[#2563EB] text-lg font-black text-white shadow-sm">
              W
            </div>
            <div>
              <h1 className="text-xl font-extrabold tracking-tight text-[#0F172A]">
                X WorthRead · X 好文榜
              </h1>
              <p className="text-xs font-medium text-[#526071]">
                3 秒识别真正值得精读的 X 长文，揪出标题党、二手整理与水评互吹
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="rounded-xl bg-[#0F172A] px-3.5 py-2 text-xs font-bold text-[#F8FAFC]">
              模型权重：<span className="text-[#38BDF8]">正文 45%</span> +{" "}
              <span className="text-[#38BDF8]">去水评论 35%</span> +{" "}
              <span className="text-[#38BDF8]">互动比值 20%</span>
            </div>
            <a
              href="#install-guide"
              className="rounded-xl border border-[#CBD5E1] bg-white px-3.5 py-2 text-xs font-bold text-[#0F172A] transition hover:bg-[#F8FAFC]"
            >
              安装 Chrome 插件
            </a>
            <a
              href="https://x.com/KeoKeoZ"
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-xl bg-[#059669] px-3.5 py-2 text-xs font-bold text-white transition hover:bg-[#047857]"
            >
              关注 @KeoKeoZ
            </a>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-5 py-7">
        {/* Interactive URL Rating Tester */}
        <section className="mb-7 rounded-2xl border-[1.5px] border-[#DDE5EE] bg-white p-5 shadow-[0_6px_18px_rgba(15,23,42,0.04)]">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-extrabold text-[#0F172A]">
                贴任意 X 长文链接，立刻测值不值得读
              </h2>
              <p className="text-xs text-[#64748B]">
                仅支持 X 长文（X Article），普通推文与长贴不参与评级；已缓存文章无限次秒回，新评免费 5 篇/天
              </p>
            </div>
            <div className="flex items-center gap-2 text-xs font-semibold text-[#475569]">
              <span className="rounded-full bg-[#ECFDF5] px-2.5 py-1 text-[#065F46]">
                已收录 {data.stats.total_rated} 篇
              </span>
              <span className="rounded-full bg-[#EFF6FF] px-2.5 py-1 text-[#1E40AF]">
                S/A 好文 {goodCount}
              </span>
              <span className="rounded-full bg-[#FEF3C7] px-2.5 py-1 text-[#92400E]">
                B/C 避雷 {avoidCount}
              </span>
            </div>
          </div>

          <form
            onSubmit={handleRateSubmit}
            className="flex flex-col gap-2.5 sm:flex-row"
          >
            <input
              type="text"
              value={inputUrl}
              onChange={(e) => setInputUrl(e.target.value)}
              placeholder="粘贴 X 长文链接 https://x.com/xxx/status/... 或纯数字 Tweet ID..."
              className="flex-1 rounded-xl border-[1.5px] border-[#CBD5E1] bg-[#F8FAFC] px-4 py-2.5 text-sm text-[#0F172A] placeholder-[#94A3B8] outline-none transition focus:border-[#2563EB] focus:bg-white"
            />
            <button
              type="submit"
              disabled={ratingLoading}
              className="cursor-pointer rounded-xl bg-[#0F172A] px-6 py-2.5 text-sm font-bold text-white transition hover:bg-[#1E293B] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {ratingLoading ? "正在三层验伪评级..." : "立即避雷评级"}
            </button>
          </form>

          {rateError && (
            <div className="mt-3 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2 text-xs font-semibold text-red-700">
              {rateError}
            </div>
          )}

          {liveResult && (
            <div className="mt-4">
              <div className="mb-2 flex items-center justify-between text-xs font-bold text-[#475569]">
                <span>
                  本次评级结果（
                  {liveResult.cached ? "命中 24h 缓存，不扣额度" : "实时完成，已自动收录至公开榜"}
                  ）
                </span>
                {liveResult.quota.remaining !== null && !liveResult.quota.bypassed && (
                  <span>
                    今日剩余免费新评：{liveResult.quota.remaining}/{liveResult.quota.limit}
                  </span>
                )}
              </div>
              <RatingCard
                rating={liveResult.rating}
                cached={liveResult.cached}
                highlightNew
              />
            </div>
          )}
        </section>

        {/* Leaderboard Filter Bar */}
        <section className="mb-5 flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {(
                [
                  { id: "all", label: `全部已评 (${data.stats.total_rated})` },
                  { id: "good", label: `S/A 精选好文 (${goodCount})` },
                  { id: "avoid", label: `B/C 避雷反面教材 (${avoidCount})` },
                  { id: "S", label: `S ${G.S} (${data.stats.s_count})` },
                  { id: "A", label: `A ${G.A} (${data.stats.a_count})` },
                  { id: "B", label: `B ${G.B} (${data.stats.b_count})` },
                  { id: "C", label: `C ${G.C} (${data.stats.c_count})` },
                ] as const
              ).map((tab) => {
                const active = view === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setView(tab.id)}
                    className={`cursor-pointer rounded-full px-3.5 py-1.5 text-xs font-bold transition ${
                      active
                        ? "bg-[#0F172A] text-white shadow-sm"
                        : "border border-[#DDE5EE] bg-white text-[#475569] hover:border-[#94A3B8] hover:text-[#0F172A]"
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-2">
              <label
                htmlFor="sort-select"
                className="text-xs font-semibold text-[#64748B]"
              >
                排序
              </label>
              <select
                id="sort-select"
                value={sort}
                onChange={(e) => setSort(e.target.value as SortOption)}
                className="rounded-lg border border-[#CBD5E1] bg-white px-2.5 py-1.5 text-xs font-bold text-[#0F172A] outline-none"
              >
                <option value="score">综合总分最高</option>
                <option value="latest">最新评级入库</option>
                <option value="bookmarks">收藏数最高</option>
              </select>
            </div>
          </div>

          {/* Topic Tags Filter */}
          {data.tags.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 text-xs font-semibold text-[#64748B]">
                主题标签：
              </span>
              <button
                type="button"
                onClick={() => setSelectedTag("")}
                className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-bold transition ${
                  selectedTag === ""
                    ? "bg-[#2563EB] text-white"
                    : "bg-white text-[#475569] hover:bg-[#E2E8F0]"
                }`}
              >
                全部主题
              </button>
              {data.tags.map((item) => {
                const active = selectedTag === item.tag;
                return (
                  <button
                    key={item.tag}
                    type="button"
                    onClick={() =>
                      setSelectedTag((prev) => (prev === item.tag ? "" : item.tag))
                    }
                    className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-bold transition ${
                      active
                        ? "bg-[#2563EB] text-white"
                        : "bg-white text-[#475569] hover:bg-[#E2E8F0]"
                    }`}
                  >
                    {item.tag} ({item.count})
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Cards Grid */}
        {loadingList && data.items.length === 0 ? (
          <div className="rounded-2xl border border-[#DDE5EE] bg-white p-12 text-center text-sm font-semibold text-[#64748B]">
            正在加载 X 好文榜...
          </div>
        ) : data.items.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-[#CBD5E1] bg-white p-12 text-center">
            <div className="text-base font-extrabold text-[#0F172A]">
              当前筛选条件下暂无已评长文
            </div>
            <p className="mt-1.5 text-xs text-[#64748B]">
              可在上方粘贴任意 X 长文（X Article）链接触发首次评级，结果将自动收录到榜单中。
            </p>
          </div>
        ) : (
          <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {data.items.map((item) => (
              <RatingCard key={item.tweet_id} rating={item} />
            ))}
          </section>
        )}

        {/* Extension Install Guide & Footer */}
        <section
          id="install-guide"
          className="mt-9 rounded-2xl border-[1.5px] border-[#DDE5EE] bg-white p-5 shadow-[0_4px_14px_rgba(15,23,42,0.03)]"
        >
          <div className="flex flex-col justify-between gap-4 md:flex-row md:items-center">
            <div>
              <h2 className="text-sm font-extrabold text-[#0F172A]">
                安装 Chrome / Ego Browser 伴侣插件（零风控架构）
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-[#526071]">
                插件绝不主动爬 X、不碰 X Cookie。刷信息流时自动秒出已缓存 S/A/B/C 等级，一键展开 120 字 Shadow DOM 避雷卡并复制高颜值 PNG 图卡。
              </p>
              <div className="mt-2.5 flex flex-wrap gap-2 text-[11.5px] font-semibold text-[#334155]">
                <span className="rounded-lg bg-[#F1F5F9] px-2.5 py-1">
                  1. 打开 chrome://extensions 开启开发者模式
                </span>
                <span className="rounded-lg bg-[#F1F5F9] px-2.5 py-1">
                  2. 点击「加载已解压的扩展程序」选择 extension/dist/
                </span>
                <span className="rounded-lg bg-[#F1F5F9] px-2.5 py-1">
                  3. 刷 x.com 长文点击「避雷评级」即可秒看结果
                </span>
              </div>
            </div>
            <a
              href="https://x.com/KeoKeoZ"
              target="_blank"
              rel="noopener noreferrer"
              className="shrink-0 self-start rounded-xl bg-[#0F172A] px-4 py-2.5 text-xs font-bold text-white transition hover:bg-[#1E293B] md:self-center"
            >
              关注作者 @KeoKeoZ 获取更新 ↗
            </a>
          </div>
        </section>
      </main>

      <footer className="border-t border-[#DCE3EC] bg-white py-4">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-2 px-5 text-xs font-semibold text-[#64748B]">
          <span>X WorthRead · 极简 X 长文避雷评分插件与公开好文榜</span>
          <span>Powered by @KeoKeoZ</span>
        </div>
      </footer>
    </div>
  );
}

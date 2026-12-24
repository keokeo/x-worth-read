import { copyOrDownloadRatingCardPng } from "./card-image";
import { evaluateLocalTagFilter } from "./dom-utils";
import { buildSafeBackendUrl } from "./security";
import {
  DEFAULT_SETTINGS,
  type ExtensionSettings,
  type RatingRecord,
} from "./types";
import { formatExternalArticleSummary } from "../../web/src/shared/external-article";
import {
  ACTION_LABELS,
  GRADE_COLORS,
  breakdownBars,
  formatPenaltySummary,
  pickBetterTitle,
} from "../../web/src/shared/scoring";

const OVERLAY_HOST_ID = "x-worthread-overlay-host";
const overlayShadowRoots = new WeakMap<HTMLElement, ShadowRoot>();

const STATIC_OVERLAY_CSS = `
:host { all: initial; }
* { box-sizing: border-box; margin: 0; padding: 0; }
.card {
  width: 400px;
  max-width: calc(100vw - 24px);
  background: #FFFFFF;
  border-radius: 16px;
  border: 1.5px solid #DDE5EE;
  border-top: 5px solid #D97706;
  box-shadow: 0 18px 42px rgba(15, 23, 42, 0.16);
  padding: 16px 18px 14px;
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", sans-serif;
  color: #0F172A;
  -webkit-font-smoothing: antialiased;
}
.top {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
  margin-bottom: 10px;
}
.badge-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
}
.badge {
  width: 44px;
  height: 44px;
  border-radius: 11px;
  color: #FFFFFF;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 22px;
  font-weight: 900;
  flex-shrink: 0;
}
.headline {
  font-size: 15px;
  font-weight: 800;
  color: #0F172A;
  display: flex;
  align-items: center;
  gap: 6px;
}
.cache-pill {
  font-size: 10.5px;
  font-weight: 700;
  padding: 2px 7px;
  border-radius: 999px;
  background: #ECFDF5;
  color: #047857;
}
.sub {
  font-size: 11.5px;
  font-weight: 600;
  color: #64748B;
  margin-top: 2px;
}
.close-btn {
  border: none;
  background: #F1F5F9;
  color: #475569;
  width: 26px;
  height: 26px;
  border-radius: 8px;
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  flex-shrink: 0;
}
.close-btn:hover { background: #E2E8F0; color: #0F172A; }
.penalty {
  margin: 0 0 10px;
  padding: 6px 10px;
  border-radius: 9px;
  border: 1px solid #FECACA;
  background: #FEF2F2;
  color: #B91C1C;
  font-size: 12px;
  font-weight: 700;
  line-height: 1.45;
  word-break: break-word;
}
.ext-note {
  margin: 0 0 10px;
  padding: 6px 10px;
  border-radius: 9px;
  border: 1px solid #BAE6FD;
  background: #F0F9FF;
  color: #0369A1;
  font-size: 11.5px;
  font-weight: 700;
  line-height: 1.45;
  word-break: break-word;
}
.ext-note.degraded {
  border-color: #E2E8F0;
  background: #F8FAFC;
  color: #64748B;
}
.bars {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
  margin-bottom: 10px;
}
.bar-box {
  background: #F8FAFC;
  border: 1px solid #E2E8F0;
  border-radius: 8px;
  padding: 6px 8px;
}
.bar-head {
  display: flex;
  justify-content: space-between;
  font-size: 10.5px;
  font-weight: 700;
  color: #475569;
  margin-bottom: 4px;
}
.bar-head b { color: #0F172A; }
.track {
  height: 5px;
  background: #E2E8F0;
  border-radius: 999px;
  overflow: hidden;
}
.fill { height: 100%; border-radius: 999px; }
.tags {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-bottom: 9px;
}
.tag {
  font-size: 11px;
  font-weight: 700;
  padding: 2.5px 8px;
  border-radius: 999px;
  background: #F1F5F9;
  color: #334155;
}
.tag.muted {
  background: #E2E8F0;
  color: #64748B;
}
.title {
  font-size: 13.5px;
  font-weight: 800;
  color: #1E293B;
  line-height: 1.38;
  margin-bottom: 8px;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.metrics {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 11.2px;
  font-weight: 600;
  color: #475569;
  background: #F8FAFC;
  border: 1px solid #E2E8F0;
  border-radius: 8px;
  padding: 5px 9px;
  margin-bottom: 9px;
}
.metrics b { color: #0F172A; }
.rows {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 12px;
}
.row {
  font-size: 12.4px;
  line-height: 1.46;
  color: #334155;
  padding: 6px 9px;
  border-radius: 8px;
  border-left: 3px solid #CBD5E1;
}
.row strong { color: #0F172A; }
.r-verdict { background: #F8FAFC; border-left-color: #0F172A; }
.r-value { background: #ECFDF5; border-left-color: #059669; }
.footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px solid #EEF2F6;
}
.brand {
  font-size: 11px;
  font-weight: 700;
  color: #64748B;
}
.actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.btn {
  border: none;
  border-radius: 8px;
  padding: 6px 11px;
  font-size: 11.8px;
  font-weight: 700;
  cursor: pointer;
  text-decoration: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.btn-primary {
  background: #0F172A;
  color: #FFFFFF;
}
.btn-primary:hover { background: #1E293B; }
.btn-ghost {
  background: #F1F5F9;
  color: #334155;
}
.btn-ghost:hover { background: #E2E8F0; }
`;

function clampPct(value: number, max: number): number {
  if (!Number.isFinite(value) || max <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((value / max) * 100)));
}

function formatCompact(n: number): string {
  return n >= 10_000 ? `${(n / 10_000).toFixed(1)}万` : String(n);
}

function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function createBarBox(
  label: string,
  score: number,
  max: number,
  color: string
): HTMLDivElement {
  const box = createEl("div", "bar-box");
  const head = createEl("div", "bar-head");
  head.appendChild(createEl("span", undefined, label));
  head.appendChild(createEl("b", undefined, `${score}/${max}`));
  box.appendChild(head);

  const track = createEl("div", "track");
  const fill = createEl("div", "fill");
  fill.style.width = `${clampPct(score, max)}%`;
  fill.style.background = color;
  track.appendChild(fill);
  box.appendChild(track);
  return box;
}

function createCalloutRow(
  rowClass: string,
  prefix: string,
  bodyText: string
): HTMLDivElement {
  const row = createEl("div", `row ${rowClass}`);
  const strong = createEl("strong", undefined, prefix);
  row.appendChild(strong);
  row.appendChild(document.createTextNode(bodyText));
  return row;
}

/**
 * Renders the 120-char floating avoid-trap rating card inside an isolated Shadow DOM host
 * using pure DOM APIs (createElement + textContent), with zero dynamic HTML interpolation.
 */
export function showFloatingRatingCard(
  rating: RatingRecord,
  settings: ExtensionSettings,
  options: { cached?: boolean; container?: HTMLElement } = {}
): HTMLElement {
  const existing = document.getElementById(OVERLAY_HOST_ID);
  if (existing) existing.remove();

  const host = document.createElement("div");
  host.id = OVERLAY_HOST_ID;
  if (!options.container) {
    host.style.position = "fixed";
    host.style.top = "72px";
    host.style.right = "20px";
    host.style.zIndex = "2147483647";
  }

  const shadow = host.attachShadow({ mode: "closed" });
  overlayShadowRoots.set(host, shadow);
  const colors = GRADE_COLORS[rating.grade] ?? GRADE_COLORS.B;
  const meta = {
    label: ACTION_LABELS[rating.grade] ?? ACTION_LABELS.B,
    color: colors.accent,
    grad: `linear-gradient(135deg, ${colors.gradStart}, ${colors.gradEnd})`,
  };
  const tagStatus = evaluateLocalTagFilter(rating.tags, settings);

  const styleEl = document.createElement("style");
  styleEl.textContent = STATIC_OVERLAY_CSS;
  shadow.appendChild(styleEl);

  const card = createEl("div", "card");
  card.style.borderTopColor = meta.color;

  // Top section
  const top = createEl("div", "top");
  const badgeWrap = createEl("div", "badge-wrap");
  const badge = createEl("div", "badge", rating.grade);
  badge.style.background = meta.grad;
  badgeWrap.appendChild(badge);

  const titleGroup = createEl("div");
  const headline = createEl("div", "headline");
  headline.appendChild(
    createEl("span", undefined, `${meta.label} · ${rating.total_score}/100`)
  );
  if (options.cached) {
    headline.appendChild(createEl("span", "cache-pill", "缓存秒回"));
  }
  titleGroup.appendChild(headline);
  titleGroup.appendChild(
    createEl(
      "div",
      "sub",
      `预计精读约 ${rating.estimated_read_mins} 分钟 · ${
        rating.external_article?.status === "extracted"
          ? `外链长文 · ${rating.external_article.domain}`
          : "X Article 长文"
      }`
    )
  );
  badgeWrap.appendChild(titleGroup);
  top.appendChild(badgeWrap);

  const closeBtn = createEl("button", "close-btn", "×");
  closeBtn.id = "xw-close";
  closeBtn.type = "button";
  closeBtn.title = "关闭";
  closeBtn.addEventListener("click", (e) => {
    if (e.isTrusted !== true) return;
    host.remove();
  });
  top.appendChild(closeBtn);
  card.appendChild(top);

  // Breakdown bars
  // Pure-content bars: the three sub-dimensions (or one 正文 bar for converted legacy records)
  const bars = createEl("div", "bars");
  const barSpecs = breakdownBars(rating.breakdown);
  bars.style.gridTemplateColumns = `repeat(${barSpecs.length}, 1fr)`;
  for (const bar of barSpecs) {
    bars.appendChild(createBarBox(bar.label, bar.value, bar.max, meta.color));
  }
  card.appendChild(bars);

  // Toxic-point penalty strip: only when penalties exist (legacy cache → none,
  // never a fake "0 毒点"). Pure textContent, zero HTML interpolation.
  const penalties = rating.penalties;
  const penaltySummary = formatPenaltySummary(penalties);
  if (penaltySummary) {
    const strip = createEl("div", "penalty", `⚠ ${penaltySummary}`);
    strip.setAttribute("role", "note");
    strip.title = penalties.map((p) => `${p.label}：${p.reason}`).join("\n");
    card.appendChild(strip);
  }

  // External article deep-read badge (pure textContent, zero HTML interpolation)
  const extMeta = rating.external_article ?? null;
  const extSummary = formatExternalArticleSummary(extMeta);
  if (extSummary && extMeta) {
    const isExtracted = extMeta.status === "extracted";
    const extEl = createEl(
      "div",
      isExtracted ? "ext-note" : "ext-note degraded",
      `${isExtracted ? "📄 " : "ℹ "}${extSummary}`
    );
    extEl.setAttribute("role", "note");
    card.appendChild(extEl);
  }

  // Tags
  const tagsWrap = createEl("div", "tags");
  for (const tag of rating.tags.slice(0, 3)) {
    tagsWrap.appendChild(createEl("span", "tag", tag));
  }
  if (tagStatus.label) {
    tagsWrap.appendChild(createEl("span", "tag muted", tagStatus.label));
  }
  card.appendChild(tagsWrap);

  // Article title
  const displayTitle = pickBetterTitle(rating.title, undefined, "无标题 X 长文");
  const headingText = rating.author_handle.trim()
    ? `@${rating.author_handle.trim()}｜${displayTitle}`
    : displayTitle;
  const titleEl = createEl("div", "title", headingText);
  titleEl.title = displayTitle;
  card.appendChild(titleEl);

  // Meta strip: read time + public counts (display only, never scored)
  const metricsDiv = createEl("div", "metrics");

  const readSpan = createEl("span");
  readSpan.appendChild(document.createTextNode("约 "));
  readSpan.appendChild(createEl("b", undefined, `${rating.estimated_read_mins} 分钟`));
  metricsDiv.appendChild(readSpan);

  const countsSpan = createEl("span");
  countsSpan.appendChild(document.createTextNode("赞 "));
  countsSpan.appendChild(createEl("b", undefined, formatCompact(rating.metrics.likes)));
  countsSpan.appendChild(document.createTextNode(" · 藏 "));
  countsSpan.appendChild(
    createEl("b", undefined, formatCompact(rating.metrics.bookmarks))
  );
  metricsDiv.appendChild(countsSpan);
  card.appendChild(metricsDiv);

  // Callout rows
  const rows = createEl("div", "rows");
  rows.appendChild(createCalloutRow("r-verdict", "定性：", rating.verdict));
  rows.appendChild(createCalloutRow("r-value", "干货/读法：", rating.unique_value));
  card.appendChild(rows);

  // Footer
  const footer = createEl("div", "footer");
  footer.appendChild(createEl("span", "brand", "X WorthRead · @KeoKeoZ"));

  const actions = createEl("div", "actions");
  const safeBoardUrl =
    buildSafeBackendUrl(settings.apiBaseUrl, "/") ??
    buildSafeBackendUrl(DEFAULT_SETTINGS.apiBaseUrl, "/");

  if (safeBoardUrl) {
    const boardLink = createEl("a", "btn btn-ghost", "好文榜");
    boardLink.setAttribute("href", safeBoardUrl);
    boardLink.setAttribute("target", "_blank");
    boardLink.setAttribute("rel", "noopener noreferrer");
    actions.appendChild(boardLink);
  }

  const copyBtn = createEl("button", "btn btn-primary", "复制图卡");
  copyBtn.id = "xw-copy-card";
  copyBtn.type = "button";
  copyBtn.addEventListener("click", async (e) => {
    if (e.isTrusted !== true) return;
    copyBtn.disabled = true;
    copyBtn.textContent = "生成 PNG 中...";
    try {
      const mode = await copyOrDownloadRatingCardPng(rating);
      copyBtn.textContent = mode === "copied" ? "已复制图卡 ✓" : "已下载 PNG ✓";
    } catch {
      copyBtn.textContent = "生成失败，重试";
    } finally {
      copyBtn.disabled = false;
      setTimeout(() => {
        copyBtn.textContent = "复制图卡";
      }, 2200);
    }
  });
  actions.appendChild(copyBtn);
  footer.appendChild(actions);
  card.appendChild(footer);

  shadow.appendChild(card);

  (options.container || document.body).appendChild(host);
  return host;
}

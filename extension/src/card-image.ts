import type { RatingRecord } from "./types";
import {
  ACTION_LABELS,
  GRADE_COLORS,
  formatPenaltySummary,
} from "../../web/src/shared/scoring";

function drawRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

const NO_START_PUNCT = /^[。，、！？；：.,!?;:）)】」』》%]/;

/** Width of one glyph for the current font (callers cache it). */
export type CharWidthFn = (ch: string) => number;

/**
 * Greedy CJK-friendly line wrapping in O(n): widths are accumulated per glyph
 * (each glyph measured once per font through the cache) instead of re-measuring
 * the whole growing candidate string for every character (O(n²) measureText).
 * Closing punctuation may hang 14px past the edge (no line starts with "，").
 * Overflowing text is ellipsized on the last allowed line.
 */
export function wrapTextLines(
  text: string,
  maxWidth: number,
  maxLines: number,
  charWidth: CharWidthFn
): string[] {
  const lines: string[] = [];
  let current = "";
  let currentW = 0;
  let overflow = false;
  const chars = Array.from(text);

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (ch === "\n") {
      lines.push(current);
      current = "";
      currentW = 0;
      if (lines.length >= maxLines) {
        overflow = i < chars.length - 1;
        break;
      }
      continue;
    }
    const w = charWidth(ch);
    const limit = NO_START_PUNCT.test(ch) ? maxWidth + 14 : maxWidth;
    if (currentW + w > limit && current.length > 0) {
      lines.push(current);
      if (lines.length >= maxLines) {
        overflow = true;
        current = "";
        break;
      }
      current = ch;
      currentW = w;
    } else {
      current += ch;
      currentW += w;
    }
  }

  if (current.length > 0) lines.push(current);
  if (overflow && lines.length > 0) {
    const lastChars = Array.from(lines[lines.length - 1]);
    lines[lines.length - 1] =
      lastChars.length > 2 ? `${lastChars.slice(0, -1).join("")}…` : `${lastChars.join("")}…`;
  }
  return lines.length > 0 ? lines : [""];
}

/** Measures `text` in `font`; implementations should cache per (font, glyph). */
export type MeasureFn = (text: string, font: string) => number;

/** Glyph-width cache over a canvas context: each (font, glyph) is measured once. */
export function createCachedMeasure(ctx: CanvasRenderingContext2D): MeasureFn {
  const cache = new Map<string, Map<string, number>>();
  return (text, font) => {
    let perFont = cache.get(font);
    if (!perFont) {
      perFont = new Map();
      cache.set(font, perFont);
    }
    let width = 0;
    for (const ch of Array.from(text)) {
      let w = perFont.get(ch);
      if (w === undefined) {
        ctx.font = font;
        w = ctx.measureText(ch).width;
        perFont.set(ch, w);
      }
      width += w;
    }
    return width;
  };
}

function formatCompact(n: number): string {
  if (n >= 10_000) return `${(n / 10_000).toFixed(1)}万`;
  return n.toLocaleString("zh-CN");
}

function formatCharLen(len: number): string {
  return len >= 1000 ? `${(len / 1000).toFixed(1)}k字` : `${len}字`;
}

const FONT_FAMILY =
  '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

export const CARD_FONTS = {
  title: `800 17px ${FONT_FAMILY}`,
  row: `500 14px ${FONT_FAMILY}`,
  penalty: `700 13px ${FONT_FAMILY}`,
  headline: `800 18px ${FONT_FAMILY}`,
  tag: `700 11.5px ${FONT_FAMILY}`,
} as const;

export const CARD_METRICS = {
  scale: 2,
  logicalWidth: 620,
  outerPad: 24,
  innerPad: 24,
  accentH: 6,
  headerH: 58,
  barsH: 44,
  metricsStripH: 34,
  footerH: 38,
  rowLineH: 22,
  rowPadV: 18,
  rowGap: 10,
  penaltyLineH: 20,
  penaltyPadV: 14,
  penaltyMaxLines: 4,
  titleLineH: 24,
  badgeSize: 52,
} as const;

export interface CardBox {
  y: number;
  h: number;
}

export interface RatingCardLayout {
  logicalWidth: number;
  logicalHeight: number;
  card: { x: number; y: number; w: number; h: number };
  contentX: number;
  contentW: number;
  headline: string;
  subtitle: string;
  header: CardBox;
  bars: CardBox;
  penalty: (CardBox & { lines: string[] }) | null;
  title: CardBox & { lines: string[] };
  metrics: CardBox;
  rows: Array<CardBox & { lines: string[]; prefix: string }>;
  footer: { lineY: number; textY: number };
  /** Every vertical block in paint order; used to prove there is no overlap. */
  blocks: CardBox[];
}

/**
 * Pure layout: all text is wrapped & measured first, then the exact card height
 * is derived from the measured blocks, so nothing is clipped or overlapped no
 * matter how long the title / verdicts / penalty strip are.
 */
export function computeRatingCardLayout(
  rating: RatingRecord,
  measure: MeasureFn
): RatingCardLayout {
  const M = CARD_METRICS;
  const card = {
    x: M.outerPad,
    y: M.outerPad,
    w: M.logicalWidth - M.outerPad * 2,
    h: 0,
  };
  const contentX = card.x + M.innerPad;
  const contentW = card.w - M.innerPad * 2;
  const charW = (font: string): CharWidthFn => (ch) => measure(ch, font);

  const action = ACTION_LABELS[rating.grade] ?? ACTION_LABELS.B;
  const headline = `${action} · ${rating.total_score}/100`;
  const penaltyTotal = rating.penalty_total ?? 0;
  const subtitle =
    `正文 ${rating.breakdown.content_45}/45 · 评论 ${rating.breakdown.replies_35}/35 · 互动 ${rating.breakdown.metrics_20}/20` +
    (penaltyTotal < 0 ? ` · 毒点 ${penaltyTotal}` : "");

  const blocks: CardBox[] = [];
  let y = card.y + M.accentH + M.innerPad;
  const take = (h: number, gapAfter: number): CardBox => {
    const box = { y, h };
    blocks.push(box);
    y += h + gapAfter;
    return box;
  };

  const header = take(M.headerH, 14);
  const bars = take(M.barsH, 14);

  const penaltySummary = formatPenaltySummary(rating.penalties ?? []);
  let penalty: RatingCardLayout["penalty"] = null;
  if (penaltySummary) {
    const lines = wrapTextLines(
      `⚠ ${penaltySummary}`,
      contentW - 28,
      M.penaltyMaxLines,
      charW(CARD_FONTS.penalty)
    );
    penalty = { ...take(M.penaltyPadV + lines.length * M.penaltyLineH, 14), lines };
  }

  const titleLines = wrapTextLines(
    `@${rating.author_handle}｜${rating.title}`,
    contentW,
    2,
    charW(CARD_FONTS.title)
  );
  const title = { ...take(titleLines.length * M.titleLineH + 8, 10), lines: titleLines };
  const metrics = take(M.metricsStripH, 14);

  const rowTextW = contentW - 30;
  const rows = (
    [
      ["定性：", rating.verdict],
      ["评论风向：", rating.reply_sentiment],
      ["干货/读法：", rating.unique_value],
    ] as const
  ).map(([prefix, body]) => {
    const lines = wrapTextLines(`${prefix}${body}`, rowTextW, 3, charW(CARD_FONTS.row));
    return { ...take(M.rowPadV + lines.length * M.rowLineH, M.rowGap), lines, prefix };
  });

  // footer: 6px air + divider + 14px + text line
  const lineY = y + 6;
  const textY = lineY + 14;
  blocks.push({ y: lineY, h: M.footerH });
  card.h = lineY + M.footerH + 14 - card.y;

  return {
    logicalWidth: M.logicalWidth,
    logicalHeight: card.h + M.outerPad * 2,
    card,
    contentX,
    contentW,
    headline,
    subtitle,
    header,
    bars,
    penalty,
    title,
    metrics,
    rows,
    footer: { lineY, textY },
    blocks,
  };
}

/**
 * Renders a crisp 2x Retina editorial PNG rating card on an offscreen HTML5 Canvas.
 * Layout is computed first (pure, cached glyph measurement) on the same canvas
 * that is then resized & painted — one canvas, no scratch canvas.
 */
export async function renderRatingCardPng(rating: RatingRecord): Promise<Blob> {
  const M = CARD_METRICS;
  const scale = M.scale;
  const colors = GRADE_COLORS[rating.grade] ?? GRADE_COLORS.B;
  const palette = { accent: colors.accent, gradStart: colors.gradStart, gradEnd: colors.gradEnd };

  const canvas = document.createElement("canvas");
  const measureCtx = canvas.getContext("2d");
  if (!measureCtx) {
    throw new Error("Canvas 2D context unavailable");
  }
  const measure = createCachedMeasure(measureCtx);
  const layout = computeRatingCardLayout(rating, measure);
  const { logicalWidth, logicalHeight, contentW } = layout;
  const { x: cardX, y: cardY, w: cardW, h: cardH } = layout.card;
  const innerPad = M.innerPad;
  const leftX = layout.contentX;

  canvas.width = logicalWidth * scale;
  canvas.height = logicalHeight * scale;
  // Resizing resets the context state; re-acquire for clarity.
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Canvas 2D context unavailable");
  }
  ctx.scale(scale, scale);

  // Outer canvas background
  ctx.fillStyle = "#F4F6F9";
  ctx.fillRect(0, 0, logicalWidth, logicalHeight);

  // Card drop shadow + white body
  ctx.save();
  ctx.shadowColor = "rgba(15, 23, 42, 0.08)";
  ctx.shadowBlur = 22;
  ctx.shadowOffsetY = 8;
  drawRoundRect(ctx, cardX, cardY, cardW, cardH, 18);
  ctx.fillStyle = "#FFFFFF";
  ctx.fill();
  ctx.restore();

  // Card crisp border
  drawRoundRect(ctx, cardX, cardY, cardW, cardH, 18);
  ctx.strokeStyle = "#DDE5EE";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Clipped top accent bar
  ctx.save();
  drawRoundRect(ctx, cardX, cardY, cardW, cardH, 18);
  ctx.clip();
  ctx.fillStyle = palette.accent;
  ctx.fillRect(cardX, cardY, cardW, 6);
  ctx.restore();

  const textX = leftX + M.badgeSize + 14;

  // 1. Grade square badge
  const headerY = layout.header.y;
  const badgeSize = M.badgeSize;
  const grad = ctx.createLinearGradient(leftX, headerY, leftX + badgeSize, headerY + badgeSize);
  grad.addColorStop(0, palette.gradStart);
  grad.addColorStop(1, palette.gradEnd);
  drawRoundRect(ctx, leftX, headerY, badgeSize, badgeSize, 13);
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.fillStyle = "#FFFFFF";
  ctx.font = `900 28px ${FONT_FAMILY}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(rating.grade, leftX + badgeSize / 2, headerY + badgeSize / 2 + 1);

  // Action-level headline & breakdown subtitle
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillStyle = "#0F172A";
  ctx.font = CARD_FONTS.headline;
  ctx.fillText(layout.headline, textX, headerY + 4);

  ctx.fillStyle = "#64748B";
  ctx.font = `600 12.5px ${FONT_FAMILY}`;
  ctx.fillText(layout.subtitle, textX, headerY + 30);

  // Right-aligned topic tag pills (up to 2), only where they cannot touch the headline
  const headlineRight = textX + measure(layout.headline, CARD_FONTS.headline) + 12;
  let tagRightX = cardX + cardW - innerPad;
  ctx.font = CARD_FONTS.tag;
  for (const tag of rating.tags.slice(0, 2).reverse()) {
    const tw = measure(tag, CARD_FONTS.tag) + 18;
    const tx = tagRightX - tw;
    if (tx < headlineRight) break;
    drawRoundRect(ctx, tx, headerY + 4, tw, 24, 12);
    ctx.fillStyle = "#F1F5F9";
    ctx.fill();
    ctx.fillStyle = "#334155";
    ctx.textBaseline = "middle";
    ctx.fillText(tag, tx + 9, headerY + 16.5);
    tagRightX = tx - 6;
  }

  // 2. Three mini progress bars
  const barsY = layout.bars.y;
  const barsH = layout.bars.h;
  const barGap = 10;
  const barW = (contentW - barGap * 2) / 3;
  const bars = [
    { label: "正文含金量", val: rating.breakdown.content_45, max: 45, color: palette.accent },
    { label: "评论风向", val: rating.breakdown.replies_35, max: 35, color: "#D97706" },
    { label: "互动比值", val: rating.breakdown.metrics_20, max: 20, color: "#2563EB" },
  ];

  bars.forEach((b, idx) => {
    const bx = leftX + idx * (barW + barGap);
    drawRoundRect(ctx, bx, barsY, barW, barsH, 9);
    ctx.fillStyle = "#F8FAFC";
    ctx.fill();
    ctx.strokeStyle = "#E2E8F0";
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.textBaseline = "top";
    ctx.font = `600 11.5px ${FONT_FAMILY}`;
    ctx.fillStyle = "#475569";
    ctx.textAlign = "left";
    ctx.fillText(b.label, bx + 10, barsY + 7);

    ctx.font = `800 11.5px ${FONT_FAMILY}`;
    ctx.fillStyle = "#0F172A";
    ctx.textAlign = "right";
    ctx.fillText(`${b.val}/${b.max}`, bx + barW - 10, barsY + 7);

    const trackX = bx + 10;
    const trackY = barsY + 28;
    const trackW = barW - 20;
    drawRoundRect(ctx, trackX, trackY, trackW, 6, 3);
    ctx.fillStyle = "#E2E8F0";
    ctx.fill();

    const fillW = Math.max(6, (trackW * b.val) / b.max);
    drawRoundRect(ctx, trackX, trackY, fillW, 6, 3);
    ctx.fillStyle = b.color;
    ctx.fill();
  });

  // 2b. Toxic-point penalty strip (dynamic height, only when penalties exist)
  ctx.textAlign = "left";
  if (layout.penalty) {
    const { y: py, h: ph, lines } = layout.penalty;
    drawRoundRect(ctx, leftX, py, contentW, ph, 9);
    ctx.fillStyle = "#FEF2F2";
    ctx.fill();
    ctx.strokeStyle = "#FECACA";
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.font = CARD_FONTS.penalty;
    ctx.fillStyle = "#B91C1C";
    ctx.textBaseline = "top";
    lines.forEach((line, idx) => {
      ctx.fillText(line, leftX + 14, py + M.penaltyPadV / 2 + 2 + idx * M.penaltyLineH);
    });
  }

  // 3. Author & article title
  ctx.textBaseline = "top";
  ctx.fillStyle = "#1E293B";
  ctx.font = CARD_FONTS.title;
  layout.title.lines.forEach((line, idx) => {
    ctx.fillText(line, leftX, layout.title.y + idx * M.titleLineH);
  });

  // 4. Metrics strip
  const metricsY = layout.metrics.y;
  const metricsStripH = layout.metrics.h;
  drawRoundRect(ctx, leftX, metricsY, contentW, metricsStripH, 9);
  ctx.fillStyle = "#F8FAFC";
  ctx.fill();
  ctx.strokeStyle = "#E2E8F0";
  ctx.lineWidth = 1;
  ctx.stroke();

  const metricsSummary = [
    `约 ${rating.estimated_read_mins} 分钟 (${formatCharLen(rating.char_len)})`,
    `藏/赞 ${rating.metrics.bookmark_to_like_ratio.toFixed(2)}`,
    `曝光 ${formatCompact(rating.metrics.views)}`,
    `赞 ${formatCompact(rating.metrics.likes)} · 藏 ${formatCompact(rating.metrics.bookmarks)}`,
  ].join("   ·   ");

  ctx.fillStyle = "#334155";
  ctx.font = `600 12px ${FONT_FAMILY}`;
  ctx.textBaseline = "middle";
  ctx.fillText(metricsSummary, leftX + 12, metricsY + metricsStripH / 2 + 0.5);

  // 5. Three color-coded verdict callout rows
  const rowStyles = [
    { bg: "#F8FAFC", border: "#0F172A" },
    { bg: "#FFFBEB", border: "#D97706" },
    { bg: "#ECFDF5", border: "#059669" },
  ];
  layout.rows.forEach((row, rowIdx) => {
    const { bg, border } = rowStyles[rowIdx];
    drawRoundRect(ctx, leftX, row.y, contentW, row.h, 9);
    ctx.fillStyle = bg;
    ctx.fill();

    ctx.save();
    drawRoundRect(ctx, leftX, row.y, contentW, row.h, 9);
    ctx.clip();
    ctx.fillStyle = border;
    ctx.fillRect(leftX, row.y, 4, row.h);
    ctx.restore();

    ctx.textBaseline = "top";
    row.lines.forEach((line, idx) => {
      const ly = row.y + 10 + idx * M.rowLineH;
      if (idx === 0 && line.startsWith(row.prefix)) {
        ctx.font = `800 14px ${FONT_FAMILY}`;
        ctx.fillStyle = "#0F172A";
        ctx.fillText(row.prefix, leftX + 14, ly);
        const prefixW = ctx.measureText(row.prefix).width;
        ctx.font = CARD_FONTS.row;
        ctx.fillStyle = "#334155";
        ctx.fillText(line.slice(row.prefix.length), leftX + 14 + prefixW, ly);
      } else {
        ctx.font = CARD_FONTS.row;
        ctx.fillStyle = "#334155";
        ctx.fillText(line, leftX + 14, ly);
      }
    });
  });

  // 6. Subtle footer signature
  ctx.strokeStyle = "#E2E8F0";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(leftX, layout.footer.lineY);
  ctx.lineTo(leftX + contentW, layout.footer.lineY);
  ctx.stroke();

  const cursorY = layout.footer.textY;
  ctx.textBaseline = "top";
  ctx.font = `700 12px ${FONT_FAMILY}`;
  ctx.fillStyle = "#475569";
  ctx.textAlign = "left";
  ctx.fillText("X WorthRead · Powered by @KeoKeoZ", leftX, cursorY);

  ctx.font = `600 11.5px ${FONT_FAMILY}`;
  ctx.fillStyle = "#94A3B8";
  ctx.textAlign = "right";
  const rightMeta =
    rating.replies_source === "unavailable"
      ? "评论源未配置·保守分"
      : "正文45% + 评论35% + 互动20%";
  ctx.fillText(rightMeta, leftX + contentW, cursorY);

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("Canvas toBlob failed"));
    }, "image/png");
  });
}

export async function copyOrDownloadRatingCardPng(
  rating: RatingRecord
): Promise<"copied" | "downloaded"> {
  const blob = await renderRatingCardPng(rating);

  try {
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof ClipboardItem !== "undefined"
    ) {
      await navigator.clipboard.write([
        new ClipboardItem({ "image/png": blob }),
      ]);
      return "copied";
    }
  } catch {
    // Fallback to file download when clipboard permission is denied
  }

  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `x-worthread-${rating.grade}-${rating.tweet_id}.png`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return "downloaded";
}

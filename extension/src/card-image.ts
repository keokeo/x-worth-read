import type { RatingGrade, RatingRecord } from "./types";

const GRADE_PALETTE: Record<
  RatingGrade,
  {
    label: string;
    accent: string;
    gradStart: string;
    gradEnd: string;
  }
> = {
  S: { label: "必读", accent: "#059669", gradStart: "#059669", gradEnd: "#10B981" },
  A: { label: "值得读", accent: "#2563EB", gradStart: "#1D4ED8", gradEnd: "#3B82F6" },
  B: { label: "扫一眼", accent: "#D97706", gradStart: "#B45309", gradEnd: "#F59E0B" },
  C: { label: "偏水跳过", accent: "#DC2626", gradStart: "#B91C1C", gradEnd: "#EF4444" },
};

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

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number
): string[] {
  const lines: string[] = [];
  let current = "";
  const chars = Array.from(text);

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (ch === "\n") {
      lines.push(current);
      current = "";
      if (lines.length >= maxLines) break;
      continue;
    }
    const candidate = current + ch;
    const isEndPunct = NO_START_PUNCT.test(ch);
    const effectiveLimit = isEndPunct ? maxWidth + 14 : maxWidth;
    if (ctx.measureText(candidate).width > effectiveLimit && current.length > 0) {
      lines.push(current);
      current = ch;
      if (lines.length >= maxLines) {
        break;
      }
    } else {
      current = candidate;
    }
  }

  if (current.length > 0 && lines.length < maxLines) {
    lines.push(current);
  } else if (current.length > 0 && lines.length === maxLines) {
    const last = lines[maxLines - 1];
    lines[maxLines - 1] =
      last.length > 2 ? `${last.slice(0, last.length - 1)}…` : `${last}…`;
  }

  return lines.length > 0 ? lines : [""];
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

/**
 * Renders a crisp 2x Retina editorial PNG rating card on an offscreen HTML5 Canvas,
 * matching the visual aesthetic of x_worth_read_eval_preview.html.
 */
export async function renderRatingCardPng(rating: RatingRecord): Promise<Blob> {
  const scale = 2;
  const logicalWidth = 620;
  const outerPad = 24;
  const cardX = outerPad;
  const cardY = outerPad;
  const cardW = logicalWidth - outerPad * 2;
  const innerPad = 24;
  const contentW = cardW - innerPad * 2;

  const palette = GRADE_PALETTE[rating.grade] ?? GRADE_PALETTE.B;

  // Measure dynamic text heights first on a scratch canvas
  const measureCanvas = document.createElement("canvas");
  const mCtx = measureCanvas.getContext("2d");
  if (!mCtx) {
    throw new Error("Canvas 2D context unavailable");
  }

  mCtx.font = `800 17px ${FONT_FAMILY}`;
  const titleText = `@${rating.author_handle}｜${rating.title}`;
  const titleLines = wrapTextLines(mCtx, titleText, contentW, 2);

  mCtx.font = `500 14px ${FONT_FAMILY}`;
  const rowTextWidth = contentW - 30;
  const verdictLines = wrapTextLines(
    mCtx,
    `定性：${rating.verdict}`,
    rowTextWidth,
    3
  );
  const replyLines = wrapTextLines(
    mCtx,
    `评论风向：${rating.reply_sentiment}`,
    rowTextWidth,
    3
  );
  const valueLines = wrapTextLines(
    mCtx,
    `干货/读法：${rating.unique_value}`,
    rowTextWidth,
    3
  );

  const rowBoxHeight = (lineCount: number) => 18 + lineCount * 22;
  const verdictH = rowBoxHeight(verdictLines.length);
  const replyH = rowBoxHeight(replyLines.length);
  const valueH = rowBoxHeight(valueLines.length);

  // Calculate exact logical height so there is zero clipping or excess whitespace
  const headerH = 58;
  const barsH = 44;
  const titleH = titleLines.length * 24 + 8;
  const metricsStripH = 34;
  const rowsTotalH = verdictH + replyH + valueH + 20;
  const footerH = 38;
  const cardH =
    6 + // top accent
    innerPad +
    headerH +
    14 +
    barsH +
    14 +
    titleH +
    10 +
    metricsStripH +
    14 +
    rowsTotalH +
    16 +
    footerH +
    14;

  const logicalHeight = cardH + outerPad * 2;

  const canvas = document.createElement("canvas");
  canvas.width = logicalWidth * scale;
  canvas.height = logicalHeight * scale;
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

  let cursorY = cardY + 6 + innerPad;
  const leftX = cardX + innerPad;

  // 1. Grade Square Badge
  const badgeSize = 52;
  const grad = ctx.createLinearGradient(
    leftX,
    cursorY,
    leftX + badgeSize,
    cursorY + badgeSize
  );
  grad.addColorStop(0, palette.gradStart);
  grad.addColorStop(1, palette.gradEnd);
  drawRoundRect(ctx, leftX, cursorY, badgeSize, badgeSize, 13);
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.fillStyle = "#FFFFFF";
  ctx.font = `900 28px ${FONT_FAMILY}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(rating.grade, leftX + badgeSize / 2, cursorY + badgeSize / 2 + 1);

  // Score headline & breakdown subtitle
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillStyle = "#0F172A";
  ctx.font = `800 18px ${FONT_FAMILY}`;
  ctx.fillText(
    `${palette.label} · ${rating.total_score}/100`,
    leftX + badgeSize + 14,
    cursorY + 4
  );

  ctx.fillStyle = "#64748B";
  ctx.font = `600 12.5px ${FONT_FAMILY}`;
  ctx.fillText(
    `正文 ${rating.breakdown.content_45}/45 · 评论 ${rating.breakdown.replies_35}/35 · 互动 ${rating.breakdown.metrics_20}/20`,
    leftX + badgeSize + 14,
    cursorY + 30
  );

  // Right-aligned topic tag pills (up to 2 on top right)
  const displayTags = rating.tags.slice(0, 2);
  let tagRightX = cardX + cardW - innerPad;
  ctx.font = `700 11.5px ${FONT_FAMILY}`;
  for (let i = displayTags.length - 1; i >= 0; i -= 1) {
    const tag = displayTags[i];
    const tw = ctx.measureText(tag).width + 18;
    const tx = tagRightX - tw;
    const ty = cursorY + 4;
    if (tx < leftX + badgeSize + 215) break;
    drawRoundRect(ctx, tx, ty, tw, 24, 12);
    ctx.fillStyle = "#F1F5F9";
    ctx.fill();
    ctx.fillStyle = "#334155";
    ctx.textBaseline = "middle";
    ctx.fillText(tag, tx + 9, ty + 12.5);
    tagRightX = tx - 6;
  }

  cursorY += headerH + 14;

  // 2. Three mini progress bars
  const barGap = 10;
  const barW = (contentW - barGap * 2) / 3;
  const bars = [
    {
      label: "正文含金量",
      val: rating.breakdown.content_45,
      max: 45,
      color: palette.accent,
    },
    {
      label: "评论风向",
      val: rating.breakdown.replies_35,
      max: 35,
      color: "#D97706",
    },
    {
      label: "互动比值",
      val: rating.breakdown.metrics_20,
      max: 20,
      color: "#2563EB",
    },
  ];

  bars.forEach((b, idx) => {
    const bx = leftX + idx * (barW + barGap);
    drawRoundRect(ctx, bx, cursorY, barW, barsH, 9);
    ctx.fillStyle = "#F8FAFC";
    ctx.fill();
    ctx.strokeStyle = "#E2E8F0";
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.textBaseline = "top";
    ctx.font = `600 11.5px ${FONT_FAMILY}`;
    ctx.fillStyle = "#475569";
    ctx.textAlign = "left";
    ctx.fillText(b.label, bx + 10, cursorY + 7);

    ctx.font = `800 11.5px ${FONT_FAMILY}`;
    ctx.fillStyle = "#0F172A";
    ctx.textAlign = "right";
    ctx.fillText(`${b.val}/${b.max}`, bx + barW - 10, cursorY + 7);

    const trackX = bx + 10;
    const trackY = cursorY + 28;
    const trackW = barW - 20;
    drawRoundRect(ctx, trackX, trackY, trackW, 6, 3);
    ctx.fillStyle = "#E2E8F0";
    ctx.fill();

    const fillW = Math.max(6, (trackW * b.val) / b.max);
    drawRoundRect(ctx, trackX, trackY, fillW, 6, 3);
    ctx.fillStyle = b.color;
    ctx.fill();
  });

  cursorY += barsH + 14;

  // 3. Author & Article Title
  ctx.textAlign = "left";
  ctx.textBaseline = "top";
  ctx.fillStyle = "#1E293B";
  ctx.font = `800 17px ${FONT_FAMILY}`;
  titleLines.forEach((line, idx) => {
    ctx.fillText(line, leftX, cursorY + idx * 24);
  });
  cursorY += titleH + 10;

  // 4. Metrics Strip
  drawRoundRect(ctx, leftX, cursorY, contentW, metricsStripH, 9);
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
  ctx.fillText(metricsSummary, leftX + 12, cursorY + metricsStripH / 2 + 0.5);
  cursorY += metricsStripH + 14;

  // 5. Three color-coded verdict callout rows
  const drawCalloutRow = (
    lines: string[],
    boxH: number,
    bg: string,
    borderColor: string,
    prefix: string
  ) => {
    drawRoundRect(ctx, leftX, cursorY, contentW, boxH, 9);
    ctx.fillStyle = bg;
    ctx.fill();

    // Left vertical accent stripe
    ctx.save();
    drawRoundRect(ctx, leftX, cursorY, contentW, boxH, 9);
    ctx.clip();
    ctx.fillStyle = borderColor;
    ctx.fillRect(leftX, cursorY, 4, boxH);
    ctx.restore();

    ctx.textBaseline = "top";
    lines.forEach((line, idx) => {
      const ly = cursorY + 10 + idx * 22;
      if (idx === 0 && line.startsWith(prefix)) {
        ctx.font = `800 14px ${FONT_FAMILY}`;
        ctx.fillStyle = "#0F172A";
        ctx.fillText(prefix, leftX + 14, ly);
        const prefixW = ctx.measureText(prefix).width;
        ctx.font = `500 14px ${FONT_FAMILY}`;
        ctx.fillStyle = "#334155";
        ctx.fillText(line.slice(prefix.length), leftX + 14 + prefixW, ly);
      } else {
        ctx.font = `500 14px ${FONT_FAMILY}`;
        ctx.fillStyle = "#334155";
        ctx.fillText(line, leftX + 14, ly);
      }
    });

    cursorY += boxH + 10;
  };

  drawCalloutRow(verdictLines, verdictH, "#F8FAFC", "#0F172A", "定性：");
  drawCalloutRow(replyLines, replyH, "#FFFBEB", "#D97706", "评论风向：");
  drawCalloutRow(valueLines, valueH, "#ECFDF5", "#059669", "干货/读法：");

  // 6. Subtle Footer Signature
  cursorY += 6;
  ctx.strokeStyle = "#E2E8F0";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(leftX, cursorY);
  ctx.lineTo(leftX + contentW, cursorY);
  ctx.stroke();

  cursorY += 14;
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

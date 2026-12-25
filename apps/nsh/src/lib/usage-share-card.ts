import type { DailyUsageResponse } from "../api/types";
import { getLocale, t } from "../i18n";
import { formatCompactTokens } from "./format";
import { formatUsageCostSummary, USAGE_WEEKS, usageGrid, usageSummary } from "./usage-model";

export interface ShareCardOptions {
  theme: "dark" | "light";
  hideProjectNames: boolean;
  rangeLabel: string;
  userName?: string;
}

export interface ShareCardRankItem {
  label: string;
  tokens: number;
  tokensText: string;
  share: number;
}

export interface ShareCardPayload {
  theme: "dark" | "light";
  rangeLabel: string;
  userLabel: string | null;
  totalText: string;
  costText: string | null;
  usedDays: number;
  currentStreak: number;
  longestStreak: number;
  dailyAvgText: string;
  cacheHitText: string;
  weeks: { level: 0 | 1 | 2 | 3 | 4; future: boolean }[][];
  monthLabels: { col: number; label: string }[];
  topProviders: ShareCardRankItem[];
  topProjects: ShareCardRankItem[];
  generatedDate: string;
}

export function maskPrivacyLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const atIdx = trimmed.indexOf("@");
  if (atIdx > 0) {
    return `${maskPrivacyLabel(trimmed.slice(0, atIdx))}@***`;
  }
  const chars = Array.from(trimmed);
  if (chars.length <= 2) return "***";
  if (chars.length <= 4) return `${chars[0]}***`;
  return `${chars[0]}${"*".repeat(Math.min(5, chars.length - 2))}${chars[chars.length - 1]}`;
}

export function buildShareCardPayload(
  usage: Omit<DailyUsageResponse, "machines"> | null,
  today: string,
  options: ShareCardOptions,
): ShareCardPayload {
  const days = usage?.days ?? [];
  const grid = usageGrid(days, today, USAGE_WEEKS);
  const summary = usageSummary(days, {
    models: usage?.models,
    projects: usage?.projects,
    today,
  });

  const dailyAvg = summary.usedDays > 0 ? Math.round(summary.total / summary.usedDays) : 0;
  const cacheHitPct = summary.cacheHit === null ? 0 : Math.round(summary.cacheHit * 100);
  const costInfo = formatUsageCostSummary(summary);
  const costText = costInfo.display
    ? t(costInfo.isPartial ? "shareCard.costPartial" : "shareCard.costFull", { cost: costInfo.display })
    : null;

  const providerTotal = Math.max(
    1,
    summary.providers.reduce((acc, p) => acc + p.tokens, 0),
  );
  const projectTotal = Math.max(
    1,
    summary.projects.reduce((acc, p) => acc + p.tokens, 0),
  );

  const monthLabels: { col: number; label: string }[] = [];
  grid.monthStarts.forEach((m, col) => {
    if (m !== null) monthLabels.push({ col, label: t("shareCard.monthLabel", { month: m }) });
  });

  const rawUserName = options.userName?.trim() || "";
  return {
    theme: options.theme,
    rangeLabel: options.rangeLabel,
    userLabel: rawUserName
      ? options.hideProjectNames
        ? maskPrivacyLabel(rawUserName)
        : rawUserName
      : null,
    totalText: formatCompactTokens(summary.total),
    costText,
    usedDays: summary.usedDays,
    currentStreak: summary.currentStreak,
    longestStreak: summary.longestStreak,
    dailyAvgText: formatCompactTokens(dailyAvg),
    cacheHitText: `${cacheHitPct}%`,
    weeks: grid.weeks.map((week) => week.map((c) => ({ level: c.level, future: c.future }))),
    monthLabels,
    topProviders: summary.providers.slice(0, 3).map((p) => ({
      label: p.label,
      tokens: p.tokens,
      tokensText: formatCompactTokens(p.tokens),
      share: p.tokens / providerTotal,
    })),
    topProjects: summary.projects.slice(0, 3).map((p) => ({
      label: options.hideProjectNames ? maskPrivacyLabel(p.name) : p.name,
      tokens: p.tokens,
      tokensText: formatCompactTokens(p.tokens),
      share: p.tokens / projectTotal,
    })),
    generatedDate: today,
  };
}

export const SHARE_CARD_MESSAGE_TYPE = "usage-card-png";

export function parseShareCardPngMessage(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as { type?: unknown; dataUrl?: unknown };
    if (parsed.type !== SHARE_CARD_MESSAGE_TYPE) return null;
    if (typeof parsed.dataUrl !== "string") return null;
    if (!parsed.dataUrl.startsWith("data:image/png;base64,")) return null;
    return parsed.dataUrl;
  } catch {
    return null;
  }
}

export function dataUrlToPngBytes(dataUrl: string): Uint8Array {
  const prefix = "data:image/png;base64,";
  if (!dataUrl.startsWith(prefix)) {
    throw new Error("Invalid PNG data URL");
  }
  const b64 = dataUrl.slice(prefix.length);
  const bytes = new Uint8Array(Buffer.from(b64, "base64"));
  const magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < magic.length; i++) {
    if (bytes[i] !== magic[i]) {
      throw new Error("Decoded bytes are not a valid PNG image");
    }
  }
  return bytes;
}

export function buildUsageShareCardHtml(payload: ShareCardPayload): string {
  const safeJson = JSON.stringify(payload).replace(/</g, "\\u003c");
  const labels = {
    reportTag: t("shareCard.reportTag"),
    yearTotalTitle: t("shareCard.yearTotalTitle"),
    activeDays: t("shareCard.activeDays"),
    daysUnit: t("shareCard.daysUnit"),
    longestStreakPrefix: t("shareCard.longestStreakPrefix"),
    cacheHitRate: t("shareCard.cacheHitRate"),
    currentStreakPrefix: t("shareCard.currentStreakPrefix"),
    dailyAvg: t("shareCard.dailyAvg"),
    dailyAvgSub: t("shareCard.dailyAvgSub"),
    heatmapTitle: t("shareCard.heatmapTitle"),
    more: t("shareCard.more"),
    less: t("shareCard.less"),
    noData: t("shareCard.noData"),
    topProviders: t("shareCard.topProviders"),
    topProjects: t("shareCard.topProjects"),
  };
  const safeLabels = JSON.stringify(labels).replace(/</g, "\\u003c");
  const isDark = payload.theme === "dark";
  const pageBg = isDark ? "#111113" : "#f7f7f9";
  return `<!DOCTYPE html>
<html lang="${getLocale()}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; background: ${pageBg}; display: flex; align-items: center; justify-content: center; overflow: hidden; }
  canvas { width: 100%; height: auto; max-height: 100%; display: block; border-radius: 12px; }
</style>
</head>
<body>
<canvas id="card" width="1600" height="1040"></canvas>
<script>
(function() {
  let DATA = ${safeJson};
  const LABELS = ${safeLabels};
  const canvas = document.getElementById("card");
  const ctx = canvas.getContext("2d");
  const W = 1600, H = 1040;

  const DARK_PALETTE = {
    bg: "#111113",
    card: "#17171b",
    border: "rgba(255,255,255,0.10)",
    hair: "rgba(255,255,255,0.07)",
    fg: "#f4f4f6",
    sub: "#94949f",
    muted: "#6d6d78",
    pillBg: "rgba(255,255,255,0.06)",
    barTrack: "rgba(255,255,255,0.08)",
    barFill: "#d4d4d8",
    heat: ["rgba(255,255,255,0.06)", "#444543", "#666765", "#8d8d8a", "#b9b8b4"]
  };
  const LIGHT_PALETTE = {
    bg: "#f7f7f9",
    card: "#ffffff",
    border: "rgba(0,0,0,0.09)",
    hair: "rgba(0,0,0,0.06)",
    fg: "#161618",
    sub: "#666670",
    muted: "#8e8e98",
    pillBg: "rgba(0,0,0,0.045)",
    barTrack: "rgba(0,0,0,0.065)",
    barFill: "#2a2a2e",
    heat: ["rgba(0,0,0,0.05)", "#c9c8c5", "#a5a4a1", "#7d7d7a", "#535451"]
  };

  const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Helvetica Neue", sans-serif';

  function roundRect(x, y, w, h, r) {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
  }

  function truncateToWidth(text, maxW) {
    if (ctx.measureText(text).width <= maxW) return text;
    let out = text;
    while (out.length > 1 && ctx.measureText(out + "…").width > maxW) {
      out = out.slice(0, -1);
    }
    return out + "…";
  }

  function render() {
    const dark = DATA.theme === "dark";
    const C = dark ? DARK_PALETTE : LIGHT_PALETTE;
    document.documentElement.style.background = C.bg;
    document.body.style.background = C.bg;
    ctx.fillStyle = C.bg;
    ctx.fillRect(0, 0, W, H);

    roundRect(40, 40, W - 80, H - 80, 32);
    ctx.fillStyle = C.card;
    ctx.fill();
    ctx.strokeStyle = C.border;
    ctx.lineWidth = 2;
    ctx.stroke();

    const PX = 104;

    ctx.save();
    ctx.translate(PX, 92);
    ctx.scale(0.36, 0.36);
    ctx.strokeStyle = C.fg;
    ctx.lineWidth = 8.8;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    const mark = new Path2D("M13 52C16 23 38 9 48 23C58 37 28 53 33 71C38 89 66 93 84 60 M16 77C26 62 52 25 74 23C96 21 82 50 57 61");
    ctx.stroke(mark);
    ctx.restore();

    ctx.fillStyle = C.fg;
    ctx.font = '600 26px ' + FONT;
    ctx.fillText("CAIRN", PX + 52, 118);
    ctx.fillStyle = C.muted;
    ctx.font = '500 22px ' + FONT;
    ctx.fillText(LABELS.reportTag, PX + 146, 117);

    const rightTag = DATA.userLabel ? DATA.userLabel + "  ·  " + DATA.rangeLabel : DATA.rangeLabel;
    ctx.font = '500 22px ' + FONT;
    const tagW = ctx.measureText(rightTag).width + 40;
    roundRect(W - PX - tagW, 84, tagW, 48, 24);
    ctx.fillStyle = C.pillBg;
    ctx.fill();
    ctx.fillStyle = C.sub;
    ctx.fillText(rightTag, W - PX - tagW + 20, 116);

    ctx.fillStyle = C.sub;
    ctx.font = '500 24px ' + FONT;
    ctx.fillText(LABELS.yearTotalTitle, PX, 206);

    ctx.fillStyle = C.fg;
    ctx.font = '700 88px ' + FONT;
    ctx.fillText(DATA.totalText, PX, 294);
    const totalW = ctx.measureText(DATA.totalText).width;
    ctx.fillStyle = C.muted;
    ctx.font = '500 32px ' + FONT;
    ctx.fillText("tokens", PX + totalW + 18, 290);
    const tokensLabelW = ctx.measureText("tokens").width;

    if (DATA.costText) {
      const costStr = String(DATA.costText);
      ctx.font = '500 22px ' + FONT;
      const cw = ctx.measureText(costStr).width + 32;
      const costX = PX + totalW + 18 + tokensLabelW + 22;
      roundRect(costX, 252, cw, 44, 12);
      ctx.fillStyle = C.pillBg;
      ctx.fill();
      ctx.fillStyle = C.sub;
      ctx.fillText(costStr, costX + 16, 282);
    }

    const kpis = [
      { label: LABELS.activeDays, val: DATA.usedDays + LABELS.daysUnit, sub: LABELS.longestStreakPrefix + DATA.longestStreak + LABELS.daysUnit },
      { label: LABELS.cacheHitRate, val: DATA.cacheHitText, sub: LABELS.currentStreakPrefix + DATA.currentStreak + LABELS.daysUnit },
      { label: LABELS.dailyAvg, val: DATA.dailyAvgText, sub: LABELS.dailyAvgSub }
    ];
    const kpiW = 248, kpiGap = 20;
    const kpiStartX = W - PX - (kpiW * 3 + kpiGap * 2);
    kpis.forEach((k, i) => {
      const kx = kpiStartX + i * (kpiW + kpiGap);
      roundRect(kx, 186, kpiW, 124, 18);
      ctx.fillStyle = C.pillBg;
      ctx.fill();
      ctx.fillStyle = C.muted;
      ctx.font = '500 20px ' + FONT;
      ctx.fillText(k.label, kx + 22, 222);
      ctx.fillStyle = C.fg;
      ctx.font = '600 36px ' + FONT;
      ctx.fillText(k.val, kx + 22, 266);
      ctx.fillStyle = C.sub;
      ctx.font = '400 18px ' + FONT;
      ctx.fillText(k.sub, kx + 22, 294);
    });

    ctx.strokeStyle = C.hair;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(PX, 354);
    ctx.lineTo(W - PX, 354);
    ctx.stroke();

    ctx.fillStyle = C.fg;
    ctx.font = '600 24px ' + FONT;
    ctx.fillText(LABELS.heatmapTitle, PX, 404);

    const legendEndX = W - PX;
    ctx.font = '400 19px ' + FONT;
    ctx.fillStyle = C.muted;
    ctx.fillText(LABELS.more, legendEndX - 20, 402);
    for (let lv = 4; lv >= 0; lv--) {
      const lx = legendEndX - 52 - (4 - lv) * 24;
      roundRect(lx, 386, 18, 18, 4);
      ctx.fillStyle = C.heat[lv];
      ctx.fill();
    }
    ctx.fillStyle = C.muted;
    ctx.fillText(LABELS.less, legendEndX - 188, 402);

    const cell = 21, gap = 5, pitch = cell + gap;
    const gridW = DATA.weeks.length * pitch - gap;
    const gridX = PX + Math.round((W - PX * 2 - gridW) / 2);
    const gridY = 468;

    ctx.fillStyle = C.muted;
    ctx.font = '400 18px ' + FONT;
    DATA.monthLabels.forEach((m) => {
      if (m.col < DATA.weeks.length - 1) {
        ctx.fillText(m.label, gridX + m.col * pitch, gridY - 16);
      }
    });

    DATA.weeks.forEach((week, col) => {
      week.forEach((c, row) => {
        if (c.future) return;
        roundRect(gridX + col * pitch, gridY + row * pitch, cell, cell, 5);
        ctx.fillStyle = C.heat[c.level] || C.heat[0];
        ctx.fill();
      });
    });

    ctx.strokeStyle = C.hair;
    ctx.beginPath();
    ctx.moveTo(PX, 684);
    ctx.lineTo(W - PX, 684);
    ctx.stroke();

    function drawRank(title, items, rx, ry, rw) {
      ctx.fillStyle = C.fg;
      ctx.font = '600 24px ' + FONT;
      ctx.fillText(title, rx, ry);
      if (!items.length) {
        ctx.fillStyle = C.muted;
        ctx.font = '400 20px ' + FONT;
        ctx.fillText(LABELS.noData, rx, ry + 56);
        return;
      }
      items.forEach((it, idx) => {
        const y = ry + 48 + idx * 62;
        const pct = Math.max(1, Math.round(it.share * 100));
        const valText = it.tokensText + "  ·  " + pct + "%";
        ctx.font = '500 20px ' + FONT;
        const vw = ctx.measureText(valText).width;
        ctx.fillStyle = C.fg;
        ctx.font = '500 22px ' + FONT;
        const maxNameW = Math.max(120, rw - vw - 24);
        const name = truncateToWidth(String(it.label), maxNameW);
        ctx.fillText(name, rx, y);
        ctx.font = '500 20px ' + FONT;
        ctx.fillStyle = C.sub;
        ctx.fillText(valText, rx + rw - vw, y);
        roundRect(rx, y + 14, rw, 10, 5);
        ctx.fillStyle = C.barTrack;
        ctx.fill();
        roundRect(rx, y + 14, Math.max(10, rw * it.share), 10, 5);
        ctx.fillStyle = C.barFill;
        ctx.fill();
      });
    }

    const colGap = 72;
    const colW = (W - PX * 2 - colGap) / 2;
    drawRank(LABELS.topProviders, DATA.topProviders, PX, 734, colW);
    drawRank(LABELS.topProjects, DATA.topProjects, PX + colW + colGap, 734, colW);

    ctx.fillStyle = C.muted;
    ctx.font = '400 18px ' + FONT;
    ctx.fillText("Generated by Cairn Desktop  ·  " + DATA.generatedDate, PX, 962);

    const markText = "cairn.dev";
    const mw = ctx.measureText(markText).width;
    ctx.fillText(markText, W - PX - mw, 962);

    try {
      const dataUrl = canvas.toDataURL("image/png");
      if (window.nsh && typeof window.nsh.postMessage === "function") {
        window.nsh.postMessage(JSON.stringify({ type: "${SHARE_CARD_MESSAGE_TYPE}", dataUrl: dataUrl }));
      }
    } catch (e) {}
  }

  window.__updateShareCard = function(next) {
    if (!next) return;
    DATA = next;
    render();
  };

  window.addEventListener("message", function(ev) {
    try {
      const parsed = typeof ev.data === "string" ? JSON.parse(ev.data) : ev.data;
      if (parsed && parsed.type === "update-share-card" && parsed.payload) {
        window.__updateShareCard(parsed.payload);
      }
    } catch (e) {}
  });

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(render).catch(render);
  } else {
    render();
  }
})();
</script>
</body>
</html>`;
}

import type { DesignVersionRecord } from "../../../../packages/shared/src/protocol/design";
import type { RightPanelTab } from "../api/types";

export type PreviewViewportMode = "desktop" | "mobile";
export type PreviewBarDensity = "wide" | "compact" | "tight";

export function resolvePreviewBarDensity(width: number): PreviewBarDensity {
  if (!Number.isFinite(width) || width <= 0 || width >= 560) return "wide";
  if (width >= 380) return "compact";
  return "tight";
}

export const MOBILE_PREVIEW_WIDTH = 390;
export const MOBILE_PREVIEW_HEIGHT = 844;
export const MOBILE_PREVIEW_BEZEL = 10;
const MOBILE_MIN_SCREEN_WIDTH = 280;
const MOBILE_MIN_SCREEN_HEIGHT = 320;
const MOBILE_CHROME_HEIGHT = 44;
const MOBILE_HORIZONTAL_MARGIN = 28;
const MOBILE_VERTICAL_MARGIN = 32;

export interface MobilePreviewFrame {
  outerW: number;
  outerH: number;
  screenW: number;
  screenH: number;
  bezel: number;
  narrow: boolean;
}

export function computeMobilePreviewFrame(
  paneWidth: number,
  paneHeight: number,
  opts?: { bottomInset?: number },
): MobilePreviewFrame {
  const usableW = Math.max(MOBILE_MIN_SCREEN_WIDTH, Math.round(paneWidth - MOBILE_HORIZONTAL_MARGIN - MOBILE_PREVIEW_BEZEL * 2));
  const screenW = Math.min(MOBILE_PREVIEW_WIDTH, usableW);
  const verticalMargin = MOBILE_VERTICAL_MARGIN + Math.max(0, opts?.bottomInset ?? 0);
  const usableH = Math.max(
    MOBILE_MIN_SCREEN_HEIGHT,
    Math.round(paneHeight - verticalMargin - MOBILE_CHROME_HEIGHT),
  );
  const screenH = Math.min(MOBILE_PREVIEW_HEIGHT, usableH);
  return {
    outerW: screenW + MOBILE_PREVIEW_BEZEL * 2,
    outerH: screenH + MOBILE_CHROME_HEIGHT,
    screenW,
    screenH,
    bezel: MOBILE_PREVIEW_BEZEL,
    narrow: screenW < MOBILE_PREVIEW_WIDTH,
  };
}

export function isHtmlPreviewTab(tab: RightPanelTab | null | undefined): tab is RightPanelTab & { outputItem: NonNullable<RightPanelTab["outputItem"]> } {
  return tab?.kind === "output-preview" && Boolean(tab.outputItem) && tab.outputItem?.markdown === undefined;
}

export function sortVersionsDesc(versions: readonly DesignVersionRecord[]): DesignVersionRecord[] {
  return [...versions].sort((a, b) => b.seq - a.seq);
}

export function pickDefaultCompareVersion(
  versions: readonly DesignVersionRecord[],
  activeVersionId: string | null,
): DesignVersionRecord | null {
  if (versions.length < 2) return null;
  const sorted = sortVersionsDesc(versions);
  const active = activeVersionId ? sorted.find((v) => v.id === activeVersionId) : sorted[0];
  if (!active) return sorted[1] ?? sorted[0] ?? null;
  const older = sorted.find((v) => v.seq < active.seq && v.id !== active.id);
  if (older) return older;
  return sorted.find((v) => v.id !== active.id) ?? null;
}

export function reconcileCompareVersionId(
  versions: readonly DesignVersionRecord[],
  activeVersionId: string | null,
  currentCompareId: string | null,
): string | null {
  if (versions.length < 2) return null;
  if (
    currentCompareId !== null &&
    currentCompareId !== activeVersionId &&
    versions.some((v) => v.id === currentCompareId)
  ) {
    return currentCompareId;
  }
  return pickDefaultCompareVersion(versions, activeVersionId)?.id ?? null;
}

export type FollowPageAction = "ignore" | "auto-advance" | "notify-latest";

export function resolveFollowPageAction(input: {
  viewingSeq: number;
  latestKnownSeq: number;
  incomingSeq: number;
}): FollowPageAction {
  if (input.incomingSeq <= input.latestKnownSeq) return "ignore";
  if (input.viewingSeq >= input.latestKnownSeq) return "auto-advance";
  return "notify-latest";
}

export function nextPreviewModeOnCompare(comparing: boolean, currentViewport: PreviewViewportMode): PreviewViewportMode {
  return comparing ? "desktop" : currentViewport;
}

export function resolveExportHtmlFileName(title: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .trim()
    .replace(/^\.+/, "");
  const base = cleaned || "preview";
  return /\.html?$/i.test(base) ? base : `${base}.html`;
}

const PRINT_SCRIPT = '<script>addEventListener("load",function(){setTimeout(function(){print()},300)})</script>';

export function buildPrintableHtml(html: string): string {
  const closeBody = html.search(/<\/body\s*>/i);
  if (closeBody >= 0) {
    return `${html.slice(0, closeBody)}${PRINT_SCRIPT}${html.slice(closeBody)}`;
  }
  return `${html}${PRINT_SCRIPT}`;
}

import type { DesignVersionRecord } from "../../../../packages/shared/src/protocol/design";
import type { RightPanelTab } from "../api/types";

export type PreviewBarDensity = "wide" | "compact" | "tight";

export function resolvePreviewBarDensity(width: number): PreviewBarDensity {
  if (!Number.isFinite(width) || width <= 0 || width >= 560) return "wide";
  if (width >= 380) return "compact";
  return "tight";
}

export function isHtmlPreviewTab(tab: RightPanelTab | null | undefined): tab is RightPanelTab & { outputItem: NonNullable<RightPanelTab["outputItem"]> } {
  return tab?.kind === "output-preview" && Boolean(tab.outputItem) && tab.outputItem?.markdown === undefined && tab.outputItem?.document === undefined;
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

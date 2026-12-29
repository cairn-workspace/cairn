export const TOP_BAR_HEIGHT = 52;

export interface Edge {
  height: number;
  middle: number;
  through: number;
}

export const SCRIM: Edge = { height: TOP_BAR_HEIGHT + 48, middle: 0.3, through: 0.1 };
export const SCRIM_INACTIVE: Edge = { ...SCRIM, middle: 0.4, through: 0.07 };
export const MASK: Edge = { height: TOP_BAR_HEIGHT + 28, middle: 0.5, through: 0.15 };

export const FOOT_SPILL = 28;
export const footEdge = (foot: number): Edge => ({ height: foot + FOOT_SPILL, middle: 0.5, through: 0.25 });
export const solidFootEdge = (foot: number): Edge => ({ height: foot + FOOT_SPILL, middle: 0.72, through: 0.04 });

export const edgeProgress = (offset: number, edge: Edge) => Math.max(0, Math.min(1, offset / edge.height));

const hexAlpha = (alpha: number) =>
  Math.round(alpha * 255)
    .toString(16)
    .padStart(2, "0");

function scrim(side: "top" | "bottom", color: string, offset: number, edge: Edge): string {
  if (offset <= 0.5) return "none";
  const at = (alpha: number) => `${color.slice(0, 7)}${hexAlpha(alpha)}`;
  const middle = (1 - edge.through) * edgeProgress(offset, edge);
  return `linear-gradient(to ${side === "top" ? "bottom" : "top"}, ${at(1)} 0px, ${at(middle)} ${edge.height * edge.middle}px, ${at(0)} ${edge.height}px)`;
}

export const topScrim = (color: string, offset: number, edge: Edge = SCRIM) => scrim("top", color, offset, edge);
export const bottomScrim = (color: string, below: number, foot: number, solid = false) => scrim("bottom", color, below, solid ? solidFootEdge(foot) : footEdge(foot));

export const LIST_FADE_PX = 20;

export function footMask(below: number, foot: number): string {
  const edge = footEdge(foot);
  const progress = edgeProgress(below, edge);
  if (progress === 0) return "none";
  const shown = 1 - (1 - edge.through) * progress;
  return `linear-gradient(to top, #00000000 0px, #000000${hexAlpha(shown)} ${edge.height * edge.middle * progress}px, #000000ff ${edge.height}px)`;
}

export function topMask(offset: number, edge: Edge = MASK): string {
  const progress = edgeProgress(offset, edge);
  const shown = 1 - (1 - edge.through) * progress;
  return `linear-gradient(to bottom, #00000000 0px, #000000${hexAlpha(shown)} ${edge.height * edge.middle * progress}px, #000000ff ${edge.height}px)`;
}

export function scrollEdgeMask(topPx: number, bottomPx: number, viewHeight: number, length = LIST_FADE_PX, toward: "bottom" | "right" = "bottom"): string {
  if (viewHeight <= 0) return "none";
  const top = Math.round(Math.max(0, Math.min(length, topPx)));
  const bottom = Math.round(Math.max(0, Math.min(length, bottomPx)));
  if (top <= 0 && bottom <= 0) return "none";
  const stops: string[] = [];
  if (top > 0) stops.push("#00000000 0px", `#000000ff ${top}px`);
  else stops.push("#000000ff 0px");
  if (bottom > 0) stops.push(`#000000ff ${Math.max(top, viewHeight - bottom)}px`, `#00000000 ${viewHeight}px`);
  else stops.push(`#000000ff ${viewHeight}px`);
  return `linear-gradient(to ${toward}, ${stops.join(", ")})`;
}

export function topFootMask(offset: number, topEdge: Edge, below: number, foot: number, viewHeight = 0): string {
  const topProgress = edgeProgress(offset, topEdge);
  const bottomEdge = footEdge(foot);
  const bottomProgress = edgeProgress(below, bottomEdge);
  if (topProgress === 0 && bottomProgress === 0) return "none";
  const topShown = 1 - (1 - topEdge.through) * topProgress;
  const topMid = topEdge.height * topEdge.middle * topProgress;
  const bottomShown = 1 - (1 - bottomEdge.through) * bottomProgress;
  const bottomMid = bottomEdge.height * bottomEdge.middle * bottomProgress;
  if (topProgress > 0 && bottomProgress === 0) {
    return `linear-gradient(to bottom, #00000000 0px, #000000${hexAlpha(topShown)} ${topMid}px, #000000ff ${topEdge.height}px)`;
  }
  if (topProgress === 0 && bottomProgress > 0) {
    return `linear-gradient(to top, #00000000 0px, #000000${hexAlpha(bottomShown)} ${bottomMid}px, #000000ff ${bottomEdge.height}px)`;
  }
  if (viewHeight > 0) {
    const bottomStart = Math.max(topEdge.height, viewHeight - bottomEdge.height);
    const bottomMidPos = Math.max(bottomStart, viewHeight - bottomMid);
    return `linear-gradient(to bottom, #00000000 0px, #000000${hexAlpha(topShown)} ${topMid}px, #000000ff ${topEdge.height}px, #000000ff ${bottomStart}px, #000000${hexAlpha(bottomShown)} ${bottomMidPos}px, #00000000 ${viewHeight}px)`;
  }
  return `linear-gradient(to bottom, #00000000 0px, #000000${hexAlpha(topShown)} ${topMid}px, #000000ff ${topEdge.height}px), linear-gradient(to top, #00000000 0px, #000000${hexAlpha(bottomShown)} ${bottomMid}px, #000000ff ${bottomEdge.height}px)`;
}

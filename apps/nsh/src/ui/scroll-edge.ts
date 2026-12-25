export const TOP_BAR_HEIGHT = 52;

interface Edge {
  height: number;
  middle: number;
  through: number;
  fullAfter?: number;
}

export const SCRIM: Edge = { height: TOP_BAR_HEIGHT + 48, middle: 0.3, through: 0.1 };
export const SCRIM_INACTIVE: Edge = { ...SCRIM, middle: 0.4, through: 0.07 };
export const underTabs = (edge: Edge): Edge => ({ ...edge, fullAfter: 24 });
export const MASK: Edge = { height: TOP_BAR_HEIGHT + 28, middle: 0.5, through: 0.15 };

export const FOOT_SPILL = 28;
export const footEdge = (foot: number): Edge => ({ height: foot + FOOT_SPILL, middle: 0.5, through: 0.25 });

export const edgeProgress = (offset: number, edge: Edge) => Math.max(0, Math.min(1, offset / (edge.fullAfter ?? edge.height)));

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
export const bottomScrim = (color: string, below: number, foot: number) => scrim("bottom", color, below, footEdge(foot));

export const LIST_FADE_PX = 20;

export function topMask(offset: number, edge: Edge = MASK): string {
  const progress = edgeProgress(offset, edge);
  const shown = 1 - (1 - edge.through) * progress;
  return `linear-gradient(to bottom, #00000000 0px, #000000${hexAlpha(shown)} ${edge.height * edge.middle * progress}px, #000000ff ${edge.height}px)`;
}

export interface ListEdges {
  above: number;
  below: number;
  view: number;
  length?: number;
  foot?: number;
  toward?: "bottom" | "right";
}

export function scrollEdgeMask({ above, below, view, length = LIST_FADE_PX, foot = 0, toward = "bottom" }: ListEdges): string {
  if (view <= 0) return "none";
  const top = Math.round(Math.max(0, Math.min(length, above)));
  const under = foot > 0 ? footEdge(foot) : { height: length, middle: 0, through: 0 };
  const progress = foot > 0 ? edgeProgress(below, under) : Math.max(0, Math.min(1, below / length));
  if (top === 0 && progress === 0) return "none";
  const stops = top > 0 ? ["#00000000 0px", `#000000ff ${top}px`] : ["#000000ff 0px"];
  const bottom = Math.round(foot > 0 ? under.height : under.height * progress);
  stops.push(`#000000ff ${progress > 0 ? Math.max(top, view - bottom) : view}px`);
  if (progress > 0 && foot > 0) {
    const shown = 1 - (1 - under.through) * progress;
    stops.push(`#000000${hexAlpha(shown)} ${Math.round(view - under.height * under.middle * progress)}px`);
  }
  if (progress > 0) stops.push(`#00000000 ${view}px`);
  return `linear-gradient(to ${toward}, ${stops.join(", ")})`;
}

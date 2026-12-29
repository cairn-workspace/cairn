import { detectType, render } from "pele";
import { DRAWN_DIAGRAM_TYPES } from "../../../../packages/shared/src/protocol/reply-diagram";


export interface DiagramColors {
  background: string;
  foreground: string;
  muted: string;
  surface: string;
  border: string;
  danger: string;
  series: readonly string[];
}

export interface Drawing {
  svg: string;
  width: number;
  height: number;
}

export function drawDiagram(source: string, maxWidth: number): Drawing | null {
  try {
    const type = detectType(source);
    if (type === null || !DRAWN_DIAGRAM_TYPES.has(type)) return null;
    const { svg, width, height } = render(source, { maxWidth });
    return { svg, width, height };
  } catch {
    return null;
  }
}

const OPENED_ZOOM = 1.5;

export function diagramDocument({ svg, width }: Drawing, colors: DiagramColors, opened = false): string {
  const theme = [
    ["bg", colors.background],
    ["fg", colors.foreground],
    ["muted", colors.muted],
    ["line", colors.muted],
    ["surface", colors.surface],
    ["surface-alt", colors.surface],
    ["border", colors.border],
    ["accent", colors.foreground],
    ["critical", colors.danger],
    ["error", colors.danger],
    ["font", "-apple-system, 'PingFang SC', 'Segoe UI', 'Microsoft YaHei UI', sans-serif"],
    ["radius", "8px"],
    ...colors.series.map((color, i) => [`series-${i + 1}`, color]),
  ]
    .map(([name, value]) => `--pele-${name}:${value}`)
    .join(";");
  const layout = opened
    ? `body{margin:0;padding:24px}svg{display:block;margin:auto;width:min(100%,${Math.round(width * OPENED_ZOOM)}px);height:auto}`
    : "body{margin:0;overflow:hidden}svg{display:block;width:100%;height:auto}";
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>:root{${theme}}${layout}</style><body>${svg}</body>`;
}

export function fitDrawing(drawing: { width: number; height: number }, room: number): { width: number; height: number } {
  const scale = Math.min(1, room / drawing.width);
  return { width: Math.round(drawing.width * scale), height: Math.ceil(drawing.height * scale) };
}

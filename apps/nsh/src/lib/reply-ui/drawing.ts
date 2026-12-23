import { type CanvasGradient, type CanvasRenderingContext2D, Path2D } from "nsh";
import type { UiView } from "./element";

const RADIANS = Math.PI / 180;

const kebab = (name: string) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

type Style = Record<string, string | number>;

const INHERITED = ["fill", "stroke", "strokeWidth", "strokeDasharray", "strokeLinecap", "strokeLinejoin", "fillOpacity", "strokeOpacity", "fontSize", "fontWeight", "textAnchor", "dominantBaseline"] as const;

function styleOf(view: UiView, parent: Style): Style {
  const style = { ...parent };
  const inline = view.attr("style");
  const extra = typeof inline === "object" && inline !== null ? (inline as Record<string, unknown>) : {};
  for (const name of INHERITED) {
    const value = extra[name] ?? view.attr(name) ?? view.attr(kebab(name));
    if (typeof value === "string" || typeof value === "number") style[name] = value;
  }
  return style;
}

const refOf = (value: unknown) => /^url\(["']?#([^"')]+)["']?\)$/.exec(String(value))?.[1];

const NAMED: Record<string, string> = { white: "#ffffff", black: "#000000" };

export function fade(color: string, opacity: number): string {
  if (opacity >= 1) return color;
  const hex = /^#([0-9a-f]{3,8})$/i.exec(NAMED[color.toLowerCase()] ?? color)?.[1];
  if (!hex) {
    const parts = /^rgba?\(([^)]*)\)$/i.exec(color)?.[1]?.split(/[\s,/]+/).filter(Boolean);
    if (!parts || parts.length < 3) return color;
    return `rgba(${parts.slice(0, 3).join(",")},${Number.parseFloat(parts[3] ?? "1") * opacity})`;
  }
  const full = hex.length < 6 ? [...hex].map((one) => one + one).join("") : hex;
  const own = full.length === 8 ? Number.parseInt(full.slice(6), 16) / 255 : 1;
  return `#${full.slice(0, 6)}${Math.round(Math.max(0, own * opacity) * 255).toString(16).padStart(2, "0")}`;
}

interface Glow {
  kind: "shadow" | "blur";
  dx: number;
  dy: number;
  spread: number;
  color: string;
}

const share = (raw: unknown, fallback = 1) => {
  const value = Number.parseFloat(String(raw));
  return Number.isFinite(value) ? value : fallback;
};

export function glowOf(value: unknown, filters: ReadonlyMap<string, UiView>): Glow | null {
  if (typeof value !== "string") return null;
  const id = refOf(value);
  if (id) {
    const parts = filters.get(id);
    const shadow = parts?.elements("feDropShadow")[0];
    if (shadow) {
      const color = String(shadow.attr("floodColor") ?? shadow.attr("flood-color") ?? "#000000");
      return { kind: "shadow", dx: num(shadow, "dx", 2), dy: num(shadow, "dy", 2), spread: num(shadow, "stdDeviation", 2), color: fade(color, share(shadow.attr("floodOpacity") ?? shadow.attr("flood-opacity"))) };
    }
    const blur = parts?.elements("feGaussianBlur")[0];
    return blur ? { kind: "blur", dx: 0, dy: 0, spread: num(blur, "stdDeviation"), color: "" } : null;
  }
  const blur = /blur\(\s*([\d.]+)/.exec(value.replace(/drop-shadow\((?:[^()]|\([^()]*\))*\)/g, ""))?.[1];
  if (blur) return { kind: "blur", dx: 0, dy: 0, spread: Number(blur), color: "" };
  const inside = /drop-shadow\(((?:[^()]|\([^()]*\))*)\)/.exec(value)?.[1];
  if (!inside) return null;
  const color = /#[0-9a-f]{3,8}\b|rgba?\([^)]*\)|\b(?:black|white)\b/i.exec(inside)?.[0] ?? "#000000";
  const [dx = 0, dy = 0, spread = 0] = inside.replace(color, "").split(/\s+/).map(Number.parseFloat).filter(Number.isFinite);
  return { kind: "shadow", dx, dy, spread: spread / 2, color };
}

const FAR = 4000;

const num = (view: UiView, name: string, fallback = 0) => {
  const value = Number.parseFloat(String(view.attr(name)));
  return Number.isFinite(value) ? value : fallback;
};

type Turn = [number, number, number, number];

export function turned([a, b, c, d]: Turn, transform: unknown): Turn {
  if (typeof transform !== "string") return [a, b, c, d];
  let now: Turn = [a, b, c, d];
  for (const { name, values } of transformsOf(transform)) {
    const [x = 0, y = x] = values;
    const [ma, mb, mc, md] = now;
    if (name === "scale") now = [ma * x, mb * x, mc * y, md * y];
    if (name === "rotate") {
      const cos = Math.cos(x * RADIANS);
      const sin = Math.sin(x * RADIANS);
      now = [ma * cos + mc * sin, mb * cos + md * sin, mc * cos - ma * sin, md * cos - mb * sin];
    }
  }
  return now;
}

const transformsOf = (transform: string) =>
  [...transform.matchAll(/(\w+)\s*\(([^)]*)\)/g)].map(([, name, inside]) => ({ name, values: inside!.split(/[\s,]+/).filter(Boolean).map(Number.parseFloat) }));

function applyTransform(cx: CanvasRenderingContext2D, transform: unknown) {
  if (typeof transform !== "string") return;
  for (const { name, values } of transformsOf(transform)) {
    const [a = 0, b, c] = values;
    if (name === "translate") cx.translate(a, b ?? 0);
    else if (name === "scale") cx.scale(a, b ?? a);
    else if (name === "rotate") {
      cx.translate(b ?? 0, c ?? 0);
      cx.rotate(a * RADIANS);
      cx.translate(-(b ?? 0), -(c ?? 0));
    }
  }
}

type Bounds = [number, number, number, number];

type Paint = string | CanvasGradient | null;

export interface DrawingInk {
  foreground: string;
  muted: string;
  surface: string;
  font: string;
}

export function viewBoxOf(svg: UiView): { x: number; y: number; width: number; height: number } {
  const parts = svg.words("viewBox").split(/[\s,]+/).map(Number.parseFloat);
  if (parts.length === 4 && parts.every(Number.isFinite) && parts[2]! > 0 && parts[3]! > 0) return { x: parts[0]!, y: parts[1]!, width: parts[2]!, height: parts[3]! };
  return { x: 0, y: 0, width: num(svg, "width", 320), height: num(svg, "height", 180) };
}

const GROUPS = /^(svg|g|a|defs)$/;

export function drawSvg(cx: CanvasRenderingContext2D, svg: UiView, scale: number, ink: DrawingInk, shownOf: (path: string) => number = () => 1) {
  const box = viewBoxOf(svg);
  const gradients = new Map<string, UiView>();
  const clips = new Map<string, UiView>();
  const filters = new Map<string, UiView>();
  const collect = (view: UiView) => {
    for (const item of view.items()) {
      if (item.kind !== "element") continue;
      if (/^(linear|radial)Gradient$/.test(item.element.name)) gradients.set(item.element.words("id"), item.element);
      else if (item.element.name === "clipPath") clips.set(item.element.words("id"), item.element);
      else if (item.element.name === "filter") filters.set(item.element.words("id"), item.element);
      else if (/^(defs|g|svg)$/.test(item.element.name)) collect(item.element);
    }
  };
  collect(svg);

  const colorOf = (value: string) => (value === "currentColor" ? ink.foreground : value === "muted" ? ink.muted : value === "surface" ? ink.surface : value);

  const paintOf = (value: string | number | undefined, bounds: Bounds): Paint => {
    if (value === undefined || value === "none" || value === "transparent") return null;
    const id = refOf(value);
    if (!id) return colorOf(String(value));
    const source = gradients.get(id);
    if (!source) return null;
    const part = (name: string, fallback: number) => {
      const raw = String(source.attr(name) ?? "");
      const value = Number.parseFloat(raw);
      return Number.isFinite(value) ? (raw.endsWith("%") ? value / 100 : value) : fallback;
    };
    const own = source.words("gradientUnits") === "userSpaceOnUse";
    const px = (value: number) => (own ? value : bounds[0] + value * bounds[2]);
    const py = (value: number) => (own ? value : bounds[1] + value * bounds[3]);
    const gradient =
      source.name === "linearGradient"
        ? cx.createLinearGradient(px(part("x1", 0)), py(part("y1", 0)), px(part("x2", 1)), py(part("y2", 0)))
        : cx.createRadialGradient(px(part("cx", 0.5)), py(part("cy", 0.5)), 0, px(part("cx", 0.5)), py(part("cy", 0.5)), part("r", 0.5) * (own ? 1 : Math.max(bounds[2], bounds[3])));
    for (const stop of source.elements("stop")) {
      const raw = String(stop.attr("offset") ?? 0);
      gradient.addColorStop(Number.parseFloat(raw) / (raw.endsWith("%") ? 100 : 1), fade(colorOf(stop.words("stopColor") || stop.words("stop-color") || "#000000"), share(stop.attr("stopOpacity") ?? stop.attr("stop-opacity"))));
    }
    return gradient;
  };

  let alpha = 1;
  let turn: Turn = [scale, 0, 0, scale];

  const plainOf = (value: string | number | undefined): string => {
    const stop = gradients.get(refOf(value) ?? "")?.elements("stop")[0];
    return colorOf(stop ? stop.words("stopColor") || stop.words("stop-color") || "#000000" : String(value ?? "currentColor"));
  };

  const shape = (path: Path2D, style: Style, bounds: Bounds, fills = true, glow: Glow | null = null) => {
    if (!glow) return paint(path, style, bounds, fills);
    const lit = fills && style.fill !== "none" ? style.fill : style.stroke;
    cx.save();
    cx.shadowColor = glow.kind === "blur" ? plainOf(lit) : glow.color;
    cx.shadowBlur = glow.spread * 2 * Math.sqrt(Math.abs(turn[0] * turn[3] - turn[1] * turn[2]));
    const dx = glow.kind === "blur" ? FAR : glow.dx;
    cx.shadowOffsetX = turn[0] * dx + turn[2] * glow.dy;
    cx.shadowOffsetY = turn[1] * dx + turn[3] * glow.dy;
    if (glow.kind === "blur") cx.translate(-FAR, 0);
    paint(path, style, bounds, fills);
    cx.restore();
  };

  const paint = (path: Path2D, style: Style, bounds: Bounds, fills: boolean) => {
    const fill = fills ? paintOf(style.fill ?? "currentColor", bounds) : null;
    if (fill) {
      cx.fillStyle = fill;
      cx.globalAlpha = alpha * share(style.fillOpacity);
      cx.fill(path);
    }
    const stroke = paintOf(style.stroke, bounds);
    if (!stroke) return;
    cx.strokeStyle = stroke;
    cx.lineWidth = Number.parseFloat(String(style.strokeWidth ?? 1)) || 1;
    cx.lineCap = (style.strokeLinecap as "round") ?? "butt";
    cx.lineJoin = (style.strokeLinejoin as "round") ?? "miter";
    cx.setLineDash(String(style.strokeDasharray ?? "").split(/[\s,]+/).map(Number.parseFloat).filter(Number.isFinite));
    cx.globalAlpha = alpha * share(style.strokeOpacity);
    cx.stroke(path);
    cx.globalAlpha = alpha;
  };

  const outlineOf = (view: UiView): { path: Path2D; bounds: Bounds; fills: boolean } | null => {
    const path = new Path2D(view.name === "path" ? view.words("d") : undefined);
    const all: Bounds = [box.x, box.y, box.width, box.height];
    switch (view.name) {
      case "path":
        return { path, bounds: all, fills: true };
      case "circle":
      case "ellipse": {
        const rx = num(view, view.name === "circle" ? "r" : "rx");
        const ry = num(view, view.name === "circle" ? "r" : "ry");
        const x = num(view, "cx");
        const y = num(view, "cy");
        path.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
        return { path, bounds: [x - rx, y - ry, rx * 2, ry * 2], fills: true };
      }
      case "rect": {
        const bounds: Bounds = [num(view, "x"), num(view, "y"), num(view, "width"), num(view, "height")];
        path.roundRect(...bounds, Math.min(num(view, "rx", num(view, "ry")), bounds[2] / 2, bounds[3] / 2));
        return { path, bounds, fills: true };
      }
      case "line":
        path.moveTo(num(view, "x1"), num(view, "y1"));
        path.lineTo(num(view, "x2"), num(view, "y2"));
        return { path, bounds: all, fills: false };
      case "polyline":
      case "polygon": {
        const points = view.words("points").trim().split(/[\s,]+/).map(Number.parseFloat);
        for (let index = 0; index + 1 < points.length; index += 2) {
          if (index === 0) path.moveTo(points[0]!, points[1]!);
          else path.lineTo(points[index]!, points[index + 1]!);
        }
        if (view.name === "polygon") path.closePath();
        return { path, bounds: all, fills: true };
      }
    }
    return null;
  };

  const inlineOf = (view: UiView, name: string): unknown => {
    const inline = view.attr("style");
    return (typeof inline === "object" && inline !== null ? (inline as Record<string, unknown>)[name] : undefined) ?? view.attr(name) ?? view.attr(kebab(name));
  };

  const draw = (view: UiView, parent: Style, path = "", around: Glow | null = null) => {
    const style = styleOf(view, parent);
    cx.save();
    const outer = { alpha, turn };
    alpha *= share(inlineOf(view, "opacity")) * (GROUPS.test(view.name) ? 1 : shownOf(path));
    cx.globalAlpha = alpha;
    applyTransform(cx, view.attr("transform"));
    turn = turned(turn, view.attr("transform"));
    for (const item of clips.get(refOf(inlineOf(view, "clipPath")) ?? "")?.items() ?? []) {
      const edge = item.kind === "element" ? outlineOf(item.element) : null;
      if (edge) cx.clip(edge.path);
    }
    const glow = glowOf(inlineOf(view, "filter"), filters) ?? around;
    const outline = outlineOf(view);
    if (outline) shape(outline.path, style, outline.bounds, outline.fills, glow);
    switch (view.name) {
      case "svg":
      case "g":
      case "a":
        for (const item of view.items()) if (item.kind === "element") draw(item.element, style, `${path}/${item.key}`, glow);
        break;
      case "text": {
        const size = Number.parseFloat(String(style.fontSize ?? 13)) || 13;
        const weight = style.fontWeight === "bold" ? 600 : (style.fontWeight ?? 400);
        cx.font = `${weight} ${size}px ${ink.font}`;
        cx.textAlign = style.textAnchor === "middle" ? "center" : style.textAnchor === "end" ? "right" : "left";
        cx.textBaseline = /middle|central/.test(String(style.dominantBaseline)) ? "middle" : "alphabetic";
        cx.fillStyle = paintOf(style.fill ?? "currentColor", [box.x, box.y, box.width, box.height]) ?? ink.foreground;
        const x = num(view, "x");
        let y = num(view, "y");
        for (const item of view.items()) {
          const own = item.kind === "element" ? item.element : null;
          if (own) y += num(own, "dy");
          cx.fillText(own ? own.text() : (item as { text: string }).text, own?.has("x") ? num(own, "x") : x, own?.has("y") ? num(own, "y") : y);
        }
        break;
      }
    }
    ({ alpha, turn } = outer);
    cx.restore();
  };

  cx.save();
  cx.scale(scale, scale);
  cx.translate(-box.x, -box.y);
  draw(svg, {});
  cx.restore();
}

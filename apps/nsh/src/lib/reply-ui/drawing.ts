import { type CanvasGradient, type CanvasRenderingContext2D, Path2D } from "nsh";
import type { UiView } from "./element";

const RADIANS = Math.PI / 180;

const kebab = (name: string) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

type Style = Record<string, string | number>;

const INHERITED = ["fill", "stroke", "strokeWidth", "strokeDasharray", "strokeLinecap", "strokeLinejoin", "fontSize", "fontWeight", "textAnchor", "dominantBaseline"] as const;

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

const num = (view: UiView, name: string, fallback = 0) => {
  const value = Number.parseFloat(String(view.attr(name)));
  return Number.isFinite(value) ? value : fallback;
};

function applyTransform(cx: CanvasRenderingContext2D, transform: unknown) {
  if (typeof transform !== "string") return;
  for (const [, name, inside] of transform.matchAll(/(\w+)\s*\(([^)]*)\)/g)) {
    const [a = 0, b, c] = inside!.split(/[\s,]+/).filter(Boolean).map(Number.parseFloat);
    if (name === "translate") cx.translate(a, b ?? 0);
    else if (name === "scale") cx.scale(a, b ?? a);
    else if (name === "rotate") {
      cx.translate(b ?? 0, c ?? 0);
      cx.rotate(a * RADIANS);
      cx.translate(-(b ?? 0), -(c ?? 0));
    }
  }
}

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

export function drawSvg(cx: CanvasRenderingContext2D, svg: UiView, scale: number, ink: DrawingInk) {
  const box = viewBoxOf(svg);
  const gradients = new Map<string, UiView>();
  const collect = (view: UiView) => {
    for (const item of view.items()) {
      if (item.kind !== "element") continue;
      if (/^(linear|radial)Gradient$/.test(item.element.name)) gradients.set(item.element.words("id"), item.element);
      else if (/^(defs|g|svg)$/.test(item.element.name)) collect(item.element);
    }
  };
  collect(svg);

  const colorOf = (value: string) => (value === "currentColor" ? ink.foreground : value === "muted" ? ink.muted : value === "surface" ? ink.surface : value);

  const paintOf = (value: string | number | undefined, bounds: [number, number, number, number]): Paint => {
    if (value === undefined || value === "none" || value === "transparent") return null;
    const id = /^url\(["']?#([^"')]+)["']?\)$/.exec(String(value))?.[1];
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
      gradient.addColorStop(Number.parseFloat(raw) / (raw.endsWith("%") ? 100 : 1), colorOf(stop.words("stopColor") || stop.words("stop-color") || "#000000"));
    }
    return gradient;
  };

  const shape = (path: Path2D, style: Style, bounds: [number, number, number, number], fills = true) => {
    const fill = fills ? paintOf(style.fill ?? "currentColor", bounds) : null;
    if (fill) {
      cx.fillStyle = fill;
      cx.fill(path);
    }
    const stroke = paintOf(style.stroke, bounds);
    if (!stroke) return;
    cx.strokeStyle = stroke;
    cx.lineWidth = Number.parseFloat(String(style.strokeWidth ?? 1)) || 1;
    cx.lineCap = (style.strokeLinecap as "round") ?? "butt";
    cx.lineJoin = (style.strokeLinejoin as "round") ?? "miter";
    cx.setLineDash(String(style.strokeDasharray ?? "").split(/[\s,]+/).map(Number.parseFloat).filter(Number.isFinite));
    cx.stroke(path);
  };

  const draw = (view: UiView, parent: Style) => {
    const style = styleOf(view, parent);
    cx.save();
    const opacity = view.attr("opacity");
    if (opacity !== undefined && Number.isFinite(Number(opacity))) cx.globalAlpha = Number(opacity);
    applyTransform(cx, view.attr("transform"));
    const path = new Path2D(view.name === "path" ? view.words("d") : undefined);
    switch (view.name) {
      case "svg":
      case "g":
      case "a":
        for (const item of view.items()) if (item.kind === "element") draw(item.element, style);
        break;
      case "path":
        shape(path, style, [box.x, box.y, box.width, box.height]);
        break;
      case "circle":
      case "ellipse": {
        const rx = num(view, view.name === "circle" ? "r" : "rx");
        const ry = num(view, view.name === "circle" ? "r" : "ry");
        const x = num(view, "cx");
        const y = num(view, "cy");
        path.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
        shape(path, style, [x - rx, y - ry, rx * 2, ry * 2]);
        break;
      }
      case "rect": {
        const bounds: [number, number, number, number] = [num(view, "x"), num(view, "y"), num(view, "width"), num(view, "height")];
        path.roundRect(...bounds, Math.min(num(view, "rx", num(view, "ry")), bounds[2] / 2, bounds[3] / 2));
        shape(path, style, bounds);
        break;
      }
      case "line":
        path.moveTo(num(view, "x1"), num(view, "y1"));
        path.lineTo(num(view, "x2"), num(view, "y2"));
        shape(path, style, [box.x, box.y, box.width, box.height], false);
        break;
      case "polyline":
      case "polygon": {
        const points = view.words("points").trim().split(/[\s,]+/).map(Number.parseFloat);
        for (let index = 0; index + 1 < points.length; index += 2) {
          if (index === 0) path.moveTo(points[0]!, points[1]!);
          else path.lineTo(points[index]!, points[index + 1]!);
        }
        if (view.name === "polygon") path.closePath();
        shape(path, style, [box.x, box.y, box.width, box.height]);
        break;
      }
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
    cx.restore();
  };

  cx.save();
  cx.scale(scale, scale);
  cx.translate(-box.x, -box.y);
  draw(svg, {});
  cx.restore();
}

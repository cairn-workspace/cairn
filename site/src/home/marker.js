// The app's marker (apps/nsh/src/lib/marker-stroke.ts), drawn under every <mark> on the homepage.
export const BLEED = 10;
const HEIGHT = 1.4;
const PX_PER_MS = 1.1;
const DRAW_AFTER_MS = 200;
const SVG = 'http://www.w3.org/2000/svg';

function chance(seed) {
  let state = seed;
  return () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  };
}

export function strokeShape(width, height, seed) {
  const next = chance(seed + 7);
  const steps = Math.max(4, Math.round(width / 34));
  const slant = (next() - 0.5) * 2;
  const left = BLEED;
  const right = left + width;
  const edge = (y, rough) =>
    Array.from({ length: steps + 1 }, (_, i) => [
      left + (width * i) / steps,
      y + slant * (i / steps) + (next() - 0.5) * rough,
    ]);
  return {
    top: edge(BLEED, 1.5),
    end: [0.12, 0.3, 0.46, 0.64, 0.84].map((k, i) => [
      right + (i % 2 ? 1 : 4) + next() * 4,
      BLEED + height * k,
    ]),
    bottom: edge(BLEED + height, 1.7).reverse(),
    start: [0.8, 0.55, 0.25].map((k, i) => [
      left - (i % 2 ? 0 : 3) - next() * 2,
      BLEED + height * k,
    ]),
  };
}

export function strokePath(width, height, seed) {
  const { top, end, bottom, start } = strokeShape(width, height, seed);
  const at = (...numbers) => numbers.map((n) => n.toFixed(1)).join(' ');
  const along = (points) =>
    points
      .slice(1)
      .map(([x, y], i) => {
        const [fromX, fromY] = points[i];
        const middle = (fromX + x) / 2;
        return `C${at(middle, fromY, middle, y, x, y)}`;
      })
      .join('');
  const straight = (points) => points.map((point) => `L${at(...point)}`).join('');
  return `M${at(...top[0])}${along(top)}${straight(end)}L${at(...bottom[0])}${along(bottom)}${straight(start)}Z`;
}

/** One box per line of text, centred on the line and sized to its type. */
export function strokeBoxes(rects, origin, fontSize) {
  const height = fontSize * HEIGHT;
  return [...rects]
    .filter(({ width }) => width >= 2)
    .map((line) => ({
      x: line.left - origin.left,
      y: line.top + line.height / 2 - height / 2 - origin.top,
      width: line.width,
      height,
    }));
}

function draw(paragraph) {
  const origin = paragraph.getBoundingClientRect();
  const boxes = [...paragraph.querySelectorAll('mark')].flatMap((mark) =>
    strokeBoxes(mark.getClientRects(), origin, parseFloat(getComputedStyle(mark).fontSize)),
  );
  let after = DRAW_AFTER_MS;
  const strokes = boxes.map(({ x, y, width, height }, index) => {
    const stroke = document.createElementNS(SVG, 'svg');
    const path = document.createElementNS(SVG, 'path');
    const took = Math.max(180, (width + BLEED * 2) / PX_PER_MS);
    stroke.setAttribute('class', 'marker');
    stroke.setAttribute('aria-hidden', 'true');
    stroke.setAttribute('width', width + BLEED * 2);
    stroke.setAttribute('height', height + BLEED * 2);
    stroke.style.cssText = `left:${x - BLEED}px;top:${y - BLEED}px;transition-duration:${took}ms;transition-delay:${after}ms`;
    path.setAttribute('d', strokePath(width, height, index + 1));
    stroke.append(path);
    after += took;
    return stroke;
  });
  for (const old of paragraph.querySelectorAll('.marker')) old.remove();
  paragraph.append(...strokes);
}

export function marker() {
  const paragraphs = [...document.querySelectorAll('p:has(mark)')];
  // Text that wraps differently needs new strokes; ones already seen stay drawn.
  const resized = new ResizeObserver((entries) => {
    for (const { target } of entries) draw(target);
  });
  const seen = new IntersectionObserver(
    (entries) =>
      entries.forEach(({ target, isIntersecting }) => {
        if (!isIntersecting) return;
        seen.unobserve(target);
        target.classList.add('inked');
      }),
    { threshold: 0.6 },
  );
  for (const paragraph of paragraphs) {
    draw(paragraph);
    resized.observe(paragraph);
    seen.observe(paragraph);
  }
  document.fonts?.ready.then(() => paragraphs.forEach(draw));
}

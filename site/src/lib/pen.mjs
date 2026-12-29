import { brandImages } from './site-icons.mjs';
import { BRAND_GLYPH } from '../../../packages/shared/src/ui-tokens/brand-mark.ts';

// One hand draws the homepage: the same ink width, the same wobble, the same pink pen.
// `ink` is the outline, `pen` the pink line, `wash` the pink scribbled behind it.
const INK = 3;
const FINE = 2.2;
const PEN = 3.4;
const MARK = BRAND_GLYPH.large.d;

function hand(seed) {
  let state = seed * 7919 + 13;
  const next = () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  };
  const shake = (by) => (next() - 0.5) * 2 * by;
  const at = (...points) =>
    points.map(([x, y]) => `${+x.toFixed(1)} ${+y.toFixed(1)}`).join(' ');

  function line([x1, y1], [x2, y2]) {
    const bend = Math.min(3, Math.hypot(x2 - x1, y2 - y1) * 0.03);
    const along = (k) => [x1 + (x2 - x1) * k + shake(bend), y1 + (y2 - y1) * k + shake(bend)];
    return `M${at([x1 + shake(0.8), y1 + shake(0.8)])}C${at(along(0.33), along(0.66), [x2 + shake(0.8), y2 + shake(0.8)])}`;
  }

  /** A rounded box in one closed stroke. */
  function box(x, y, w, h, r) {
    const corner = (cx, cy) => [cx + shake(1.3), cy + shake(1.3)];
    const [a, b, c, d] = [corner(x, y), corner(x + w, y), corner(x + w, y + h), corner(x, y + h)];
    const side = (from, to) => [(from[0] + to[0]) / 2 + shake(1.5), (from[1] + to[1]) / 2 + shake(1.5)];
    return (
      `M${at([a[0] + r, a[1]])}Q${at(side(a, b), [b[0] - r, b[1]])}Q${at(b, [b[0], b[1] + r])}` +
      `Q${at(side(b, c), [c[0], c[1] - r])}Q${at(c, [c[0] - r, c[1]])}` +
      `Q${at(side(c, d), [d[0] + r, d[1]])}Q${at(d, [d[0], d[1] - r])}` +
      `Q${at(side(d, a), [a[0], a[1] + r])}Q${at(a, [a[0] + r, a[1]])}Z`
    );
  }

  /** Back-and-forth strokes that fill a box from left to right. */
  function scribble(x, y, w, h, turns) {
    let d = `M${at([x, y + h * 0.3])}L${at([x + w * 0.02, y + h + shake(1.5)])}`;
    for (let i = 1; i <= turns; i++) {
      const right = x + (w * i) / turns;
      d += `L${at([right, y + shake(1.5)])}L${at([right + w * 0.01, y + h + shake(1.5)])}`;
    }
    return d;
  }

  return { line, box, scribble, shake };
}

const path = (kind, width, ...strokes) =>
  `<path class="${kind}" pathLength="1" stroke-width="${width}" d="${strokes.join('')}"/>`;

const mark = (x, y, size) =>
  `<path class="pen" pathLength="1" transform="translate(${x} ${y}) scale(${size / 100})" stroke-width="${+(PEN / (size / 100) * 1.25).toFixed(1)}" d="${MARK}"/>`;

const icon = (name, x, y, size) =>
  `<svg class="icon" fill="currentColor" x="${x}" y="${y}" width="${size}" height="${size}">${brandImages(name)}</svg>`;

/** `after` is when, in milliseconds, this part starts to draw once it is on screen. */
const step = (after, ...parts) => `<g data-after="${after}">${parts.join('')}</g>`;

const sheet = (kind, box, ...parts) =>
  `<svg class="${kind}" viewBox="${box}" aria-hidden="true">${parts.join('')}</svg>`;

function screen(pen, x, y, w) {
  const h = w * 0.72;
  const base = y + h;
  return {
    body: path('ink body', INK, pen.box(x, y, w, h, w * 0.09)),
    wash: path('wash', +(w * 0.14).toFixed(1), pen.scribble(x + w * 0.16, y + h * 0.19, w * 0.68, h * 0.52, 6)),
    glass: path('ink', FINE, pen.box(x + w * 0.09, y + h * 0.1, w * 0.82, h * 0.7, w * 0.05)),
    light: path('pen', PEN, pen.line([x + w * 0.79, y + h * 0.9], [x + w * 0.86, y + h * 0.9])),
    stand: path(
      'ink',
      INK,
      pen.line([x + w * 0.42, base + 1], [x + w * 0.4, base + w * 0.09]),
      pen.line([x + w * 0.58, base + 1], [x + w * 0.6, base + w * 0.09]),
      pen.line([x + w * 0.24, base + w * 0.095], [x + w * 0.76, base + w * 0.095]),
    ),
  };
}

const outline = ({ body, wash, glass, light, stand }) => body + wash + glass + light + stand;

/** A computer on the agent wall. Every seat is drawn a little differently. */
export const computer = (seed) => sheet('case', '0 0 120 104', outline(screen(hand(seed), 8, 6, 104)));

/** A pink tick with a gap around it, so it stays clear of the outline it sits on. */
export const tick = (seed) => {
  const { shake } = hand(seed);
  const d = `M${(4 + shake(1)).toFixed(1)} ${(15 + shake(1)).toFixed(1)}Q9 18 12.5 23.5Q18 11 28.5 4`;
  return sheet('tick', '0 0 32 28', path('gap', 12, d), path('pen', 4.6, d));
};

function parallel() {
  const pen = hand(3);
  const seat = (x, name, after) => {
    const { body, wash, glass, light, stand } = screen(pen, x, 98, 134);
    return step(0, body, step(after, wash), glass, light, stand, icon(name, x + 47, 98 + 23, 40));
  };
  return sheet(
    'drawing',
    '0 0 360 240',
    step(500, mark(153, 14, 54)),
    step(
      1100,
      path('pen', PEN, 'M165 71C158 86 105 64 101 89', 'M91.5 80.5L100.5 90L110 81.5'),
      path('pen', PEN, 'M195 71C202 86 255 64 259 89', 'M250 81.5L259.5 90L268.5 80.5'),
    ),
    seat(34, 'claude', 1900),
    seat(192, 'codex', 2100),
  );
}

function routine() {
  const pen = hand(8);
  const flap = (x) => pen.box(x, 74, 98, 90, 8);
  const fold = (x) => pen.line([x + 1, 119], [x + 97, 119]);
  const zero = (x) =>
    `M${x + 19} 90C${x + 3} 88 ${x - 1} 114 ${x + 1} 128C${x + 3} 152 ${x + 23} 154 ${x + 27} 134C${x + 31} 112 ${x + 29} 92 ${x + 19} 90`;
  const eight = (x) =>
    `M${x + 15} 118C${x} 114 ${x - 2} 92 ${x + 14} 90C${x + 30} 90 ${x + 28} 110 ${x + 15} 118C${x - 2} 126 ${x - 2} 150 ${x + 15} 151C${x + 32} 150 ${x + 30} 128 ${x + 15} 118`;
  return sheet(
    'drawing',
    '0 -9 360 240',
    path('ink', INK, pen.box(222, 42, 40, 16, 5)),
    path('ink body', INK, pen.box(58, 58, 244, 122, 16)),
    path('ink', FINE, flap(74), flap(188)),
    path('ink', FINE, fold(74), fold(188)),
    path('ink', INK, pen.line([92, 183], [86, 200]), pen.line([268, 183], [274, 200])),
    path('ink', 6.5, 'M180 104L180.5 105M180 134L180.5 135'),
    step(700, path('pen', 5.5, zero(89))),
    step(1000, path('pen', 5.5, eight(131))),
    step(1300, path('pen', 5.5, zero(203))),
    step(1600, path('pen', 5.5, zero(243))),
    step(2200, path('pen', PEN, 'M38 58C29 51 25 42 27 32M54 43C48 37 46 30 48 22')),
    step(2200, path('pen', PEN, 'M322 58C331 51 335 42 333 32M306 43C312 37 314 30 312 22')),
  );
}

function machines() {
  const pen = hand(12);
  const row = (y) => pen.line([213, y], [265, y]);
  return sheet(
    'drawing',
    '-12 10 360 240',
    step(
      0,
      path('ink body', INK, pen.box(204, 18, 70, 58, 7)),
      path('ink', FINE, row(37), row(57)),
      path('pen', 4.5, 'M261 27.5L261.5 27.5M261 47.5L261.5 47.5M261 66.5L261.5 66.5'),
    ),
    step(300, (({ body, glass, light, stand }) => body + glass + light + stand)(screen(pen, 196, 90, 86))),
    step(
      600,
      path('ink body', INK, pen.box(205, 172, 68, 42, 5)),
      path('ink', INK, pen.line([192, 218], [286, 218])),
    ),
    step(700, mark(48, 84, 68)),
    step(1300, path('pen', PEN, 'M122 106C152 94 150 52 184 48', 'M174.5 40.5L185.5 48L176.5 57.5')),
    step(1500, path('pen', PEN, 'M124 118C142 120 160 122 180 122', 'M170.5 113.5L181.5 122L170.5 130.5')),
    step(1700, path('pen', PEN, 'M122 130C152 142 150 188 184 192', 'M176.5 182.5L185.5 192L174.5 199.5')),
    step(2300, path('pen', FINE + 0.4, pen.line([213, 110], [243, 110]), pen.line([213, 122], [258, 122]))),
  );
}

export const scenes = () => ({ parallel: parallel(), routine: routine(), machines: machines() });

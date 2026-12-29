const strokes = [
  [
    [13, 52],
    [16, 23, 38, 9, 48, 23],
    [58, 37, 28, 53, 33, 71],
    [38, 89, 66, 93, 84, 60],
  ],
  [
    [16, 77],
    [26, 62, 52, 25, 74, 23],
    [96, 21, 82, 50, 57, 61],
  ],
];
const path = strokes
  .map(
    ([start, ...curves]) => `M${start.join(' ')}${curves.map((c) => `C${c.join(' ')}`).join('')}`,
  )
  .join(' ');
const band = 8.2;
const smallBand = 10.5;
const mark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="${band}"><path d="${path}"/></svg>`;

const plate = { fill: '#000000', ink: '#ffffff' };

const svg = (w, h, body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">${body}</svg>\n`;

function faviconSvg() {
  return svg(
    16,
    16,
    `<rect fill="${plate.fill}" width="16" height="16" rx="3.5"/><path stroke="${plate.ink}" transform="scale(.16)" d="${path}" fill="none" stroke-width="${smallBand}" stroke-linecap="round"/>`,
  );
}

function brandMarkModule() {
  return `const d =
  '${path}';

export const BRAND_GLYPH = {
  small: { box: 100, band: ${smallBand}, d },
  large: { box: 100, band: ${band}, d },
} as const;

export type BrandGlyphSize = keyof typeof BRAND_GLYPH;
`;
}

export const APP_ICON = 'apps/nsh/assets/AppIcon.icon';

const APP_ICON_SPAN = 640;

function sample([start, ...curves], steps) {
  const points = [];
  let [x, y] = start;
  for (const [a, b, c, d, e, f] of curves) {
    for (let i = points.length ? 1 : 0; i <= steps; i++) {
      const t = i / steps;
      const u = 1 - t;
      const at = (p, q, r, s) => u ** 3 * p + 3 * u * u * t * q + 3 * u * t * t * r + t ** 3 * s;
      const slope = (p, q, r, s) => u * u * (q - p) + 2 * u * t * (r - q) + t * t * (s - r);
      const dx = slope(x, a, c, e),
        dy = slope(y, b, d, f);
      const length = Math.hypot(dx, dy);
      points.push({ x: at(x, a, c, e), y: at(y, b, d, f), nx: dy / length, ny: -dx / length });
    }
    x = e;
    y = f;
  }
  return points;
}

function outline(stroke) {
  const points = sample(stroke, 48);
  const radius = band / 2;
  const edge = (side) =>
    points.map(
      ({ x, y, nx, ny }) =>
        `${(x + side * radius * nx).toFixed(3)} ${(y + side * radius * ny).toFixed(3)}`,
    );
  const right = edge(1);
  const left = edge(-1).reverse();
  const cap = `A${radius} ${radius} 0 0 1 `;
  return `M${right.join('L')}${cap}${left.join('L')}${cap}${right[0]}Z`;
}

function appIconLayer() {
  const scale = APP_ICON_SPAN / 80;
  return svg(
    1024,
    1024,
    `<g transform="translate(512 512) scale(${scale}) translate(-50 -50)"><path d="${strokes.map(outline).join('')}" fill="${plate.ink}"/></g>`,
  );
}

const srgb = (hex) =>
  `extended-srgb:${[1, 3, 5].map((i) => (Number.parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(5)).join(',')},1.00000`;

function appIconJson() {
  const solid = (color) => [{ value: { solid: srgb(color) } }];
  const icon = {
    'fill-specializations': solid(plate.fill),
    groups: [
      {
        name: 'Cairn',
        layers: [
          {
            name: 'cairn',
            'image-name': 'cairn.svg',
            glass: false,
            'fill-specializations': solid(plate.ink),
          },
        ],
        specular: false,
        shadow: { kind: 'neutral', opacity: 0 },
        translucency: { enabled: false, value: 0 },
      },
    ],
    'supported-platforms': { squares: 'shared' },
  };
  return `${JSON.stringify(icon, null, 2)}\n`;
}

export function brandFiles() {
  const favicon = faviconSvg();
  const files = [
    ['site/public/logo.svg', favicon],
    ['site/public/home-mark.svg', mark],
    ['packages/shared/src/ui-tokens/brand-mark.ts', brandMarkModule()],
  ];
  files.push([`${APP_ICON}/icon.json`, appIconJson()]);
  files.push([`${APP_ICON}/Assets/cairn.svg`, appIconLayer()]);
  return files;
}

import { encodePng } from './raster.mjs';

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

export const PLATE = {
  dark: { fill: '#151615', ink: '#cfd0cb' },
  light: { fill: '#ecebe6', ink: '#202220' },
};

const svg = (w, h, body) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">${body}</svg>\n`;

function faviconSvg() {
  return svg(
    16,
    16,
    `<style>.p{fill:${PLATE.light.fill}}.i{stroke:${PLATE.light.ink}}@media (prefers-color-scheme:dark){.p{fill:${PLATE.dark.fill}}.i{stroke:${PLATE.dark.ink}}}</style>` +
      `<rect class="p" width="16" height="16" rx="3.5"/><path class="i" transform="scale(.16)" d="${path}" fill="none" stroke-width="${smallBand}" stroke-linecap="round"/>`,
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

export const APP_ICON = 'apps/tauri/src-tauri/icons/AppIcon.icon';

const APP_ICON_SPAN = 640;
const WEB_ICON_GRADIENT = {
  light: ['#202220', '#737570'],
  dark: ['#f2f2ed', '#8c8f8a'],
};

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
    `<g transform="translate(512 512) scale(${scale}) translate(-50 -50)"><path d="${strokes.map(outline).join('')}" fill="${PLATE.light.ink}"/></g>`,
  );
}

function trayIcon(scale, awake) {
  const px = 18 * scale;
  const samples = 12;
  const side = px * samples;
  const mask = new Uint8Array(side * side);
  function disk(cx, cy, radius, alpha) {
    for (let y = Math.max(0, Math.floor(cy - radius)); y < Math.min(side, cy + radius); y++) {
      for (let x = Math.max(0, Math.floor(cx - radius)); x < Math.min(side, cx + radius); x++) {
        if ((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= radius ** 2) mask[y * side + x] = alpha;
      }
    }
  }
  for (const stroke of strokes) {
    for (const { x, y } of sample(stroke, 128))
      disk(side * (0.5 + (x - 50) * 0.011), side * (0.5 + (y - 50) * 0.011), side * 0.055, 1);
  }
  if (awake) {
    const unit = scale * samples;
    disk(14.4 * unit, 14.5 * unit, 4.2 * unit, 0);
    disk(16 * unit, 14.15 * unit, 1.65 * unit, 1);
    disk(16 * unit, 14.15 * unit, 0.8 * unit, 0);
    disk(14 * unit, 14.75 * unit, 2.25 * unit, 1);
    for (let y = 12.5 * unit; y < 14.75 * unit; y++) {
      mask.fill(1, y * side + 11.75 * unit, y * side + 16.25 * unit);
    }
  }
  const pixels = Buffer.alloc(px * px * 4);
  for (let y = 0; y < px; y++) {
    for (let x = 0; x < px; x++) {
      let coverage = 0;
      for (let j = 0; j < samples; j++)
        for (let i = 0; i < samples; i++)
          coverage += mask[(y * samples + j) * side + x * samples + i];
      pixels[(y * px + x) * 4 + 3] = Math.round((255 * coverage) / (samples * samples));
    }
  }
  return encodePng({ width: px, height: px, pixels });
}

export function trayFiles() {
  return [1, 2].flatMap((scale) =>
    [false, true].map((awake) => [
      `apps/tauri/src-tauri/icons/tray${awake ? 'Awake' : ''}Template${scale === 2 ? '@2x' : ''}.png`,
      trayIcon(scale, awake),
    ]),
  );
}

const srgb = (hex) =>
  `extended-srgb:${[1, 3, 5].map((i) => (Number.parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(5)).join(',')},1.00000`;

export function appIconJson(platform) {
  const web = platform === 'iOS';
  const byScheme = (value) => [
    { value: value('light') },
    { appearance: 'dark', value: value('dark') },
  ];
  const icon = {
    'fill-specializations': byScheme((scheme) => ({
      solid: srgb(PLATE[web ? scheme : 'dark'].fill),
    })),
    groups: [
      {
        name: 'Cairn',
        layers: [
          {
            name: 'cairn',
            'image-name': 'cairn.svg',
            glass: web,
            'fill-specializations': byScheme((scheme) =>
              web
                ? {
                    'linear-gradient': WEB_ICON_GRADIENT[scheme].map(srgb),
                    orientation: { start: { x: 0.3, y: 0.2 }, stop: { x: 0.8, y: 0.9 } },
                  }
                : { solid: srgb('#f2f2ed') },
            ),
          },
        ],
        specular: web,
        shadow: { kind: 'neutral', opacity: web ? 0.4 : 0 },
        translucency: { enabled: false, value: 0 },
      },
    ],
    'supported-platforms': { squares: 'shared' },
  };
  return `${JSON.stringify(icon, null, 2)}\n`;
}

export const WEB_ICONS = [
  { path: 'apps/web/public/icon-192.png', px: 192, rendition: 'Default', shape: 'any' },
  { path: 'apps/web/public/icon-512.png', px: 512, rendition: 'Default', shape: 'any' },
  { path: 'apps/web/public/icon-maskable-192.png', px: 192, rendition: 'Default', shape: 'bleed' },
  { path: 'apps/web/public/icon-maskable-512.png', px: 512, rendition: 'Default', shape: 'bleed' },
  { path: 'apps/web/public/icon-192-light.png', px: 192, rendition: 'Default', shape: 'bleed' },
  { path: 'apps/web/public/icon-192-dark.png', px: 192, rendition: 'Dark', shape: 'bleed' },
];

export const ICNS_SLOTS = [
  ['icp4', 16],
  ['ic11', 32],
  ['icp5', 32],
  ['ic12', 64],
  ['ic07', 128],
  ['ic13', 256],
  ['ic08', 256],
  ['ic14', 512],
  ['ic09', 512],
  ['ic10', 1024],
];

export function brandFiles() {
  const favicon = faviconSvg();
  const files = [
    ['apps/web/public/logo.svg', favicon],
    ['site/public/logo.svg', favicon],
    ['apps/web/public/logo-mark.svg', mark],
    ['site/public/home-mark.svg', mark],
    ['apps/web/src/lib/brand-mark.ts', brandMarkModule()],
  ];
  files.push([`${APP_ICON}/icon.json`, appIconJson('macOS')]);
  files.push([`${APP_ICON}/Assets/cairn.svg`, appIconLayer()]);
  return files;
}

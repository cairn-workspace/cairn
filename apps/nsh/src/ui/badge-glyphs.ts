export type BadgeGlyph =
  | "settings"
  | "folder"
  | "bar-chart"
  | "sparkles"
  | "monitor"
  | "clock"
  | "layers"
  | "git-branch"
  | "plug"
  | "message"
  | "globe"
  | "key"
  | "file-text";

const GLYPH: Record<BadgeGlyph, (cut: string) => string> = {
  settings: (cut) =>
    `<path d="M6.67 3.18L6.87 1.40L9.13 1.40L9.33 3.18L10.46 3.65L11.87 2.53L13.47 4.13L12.35 5.54L12.82 6.67L14.60 6.87L14.60 9.13L12.82 9.33L12.35 10.46L13.47 11.87L11.87 13.47L10.46 12.35L9.33 12.82L9.13 14.60L6.87 14.60L6.67 12.82L5.54 12.35L4.13 13.47L2.53 11.87L3.65 10.46L3.18 9.33L1.40 9.13L1.40 6.87L3.18 6.67L3.65 5.54L2.53 4.13L4.13 2.53L5.54 3.65Z" stroke="url(#ink)" stroke-width="1" stroke-linejoin="round"/><circle cx="8" cy="8" r="2.3" fill="${cut}"/>`,
  folder: () =>
    `<path d="M1.5 4.6C1.5 3.7 2.2 3 3.1 3H6l1.6 1.6h5.3c.9 0 1.6.7 1.6 1.6V8h-13V4.6Z" fill-opacity=".6"/><rect x="1.5" y="6.2" width="13" height="7.3" rx="1.7"/>`,
  "bar-chart": () =>
    `<rect x="2" y="8.2" width="3.2" height="5.3" rx="1.1" fill-opacity=".6"/><rect x="6.4" y="5.4" width="3.2" height="8.1" rx="1.1" fill-opacity=".8"/><rect x="10.8" y="2.5" width="3.2" height="11" rx="1.1"/>`,
  sparkles: () =>
    `<path d="M9.6 4.6c.5 3 1.7 4.300 4.700 4.800-3 .5-4.200 1.800-4.700 4.800-.5-3-1.700-4.300-4.700-4.800 3-.5 4.200-1.800 4.700-4.800Z" stroke="url(#ink)" stroke-width=".8" stroke-linejoin="round"/><path d="M4.300 1.700c.25 1.600.9 2.300 2.500 2.550-1.600.25-2.250.95-2.500 2.550-.25-1.600-.9-2.300-2.500-2.550 1.600-.25 2.250-.95 2.500-2.550Z" fill-opacity=".75"/>`,
  monitor: () =>
    `<rect x="1.500" y="2.500" width="13" height="8.800" rx="1.800"/><rect x="4.700" y="12.400" width="6.600" height="1.500" rx=".75" fill-opacity=".7"/>`,
  clock: (cut) =>
    `<circle cx="8" cy="8" r="6.300"/><path d="M8 4.500V8l2.300 1.700" fill="none" stroke="${cut}" stroke-width="1.500" stroke-linecap="round" stroke-linejoin="round"/>`,
  layers: () =>
    `<path d="M8 1.600 14.300 5 8 8.400 1.700 5 8 1.600Z" stroke="url(#ink)" stroke-width=".8" stroke-linejoin="round"/><path d="m2.700 7.500 5.300 2.900 5.300-2.900 1 .6L8 11.500 1.700 8.100l1-.6Z" fill-opacity=".75"/><path d="m2.700 10.600 5.300 2.900 5.300-2.900 1 .6L8 14.600l-6.300-3.400 1-.6Z" fill-opacity=".5"/>`,
  "git-branch": (cut) =>
    `<rect x="3.200" y="3.200" width="9.600" height="9.600" rx="1.500" transform="rotate(45 8 8)"/><g fill="${cut}" stroke="${cut}"><path d="M8 5v6M8 7.200c0 1 .8 1.500 2.300 1.500" fill="none" stroke-width="1.100" stroke-linecap="round"/><circle cx="8" cy="4.900" r=".8"/><circle cx="8" cy="11.100" r=".8"/><circle cx="10.500" cy="8.700" r=".8"/></g>`,
  plug: () =>
    `<rect x="4.700" y="1.500" width="1.700" height="4" rx=".85" fill-opacity=".7"/><rect x="9.600" y="1.500" width="1.700" height="4" rx=".85" fill-opacity=".7"/><path d="M3.300 5.200h9.400c.4 0 .8.4.8.8v1.200c0 2.500-1.900 4.500-4.400 4.700v1.800a1.100 1.100 0 0 1-2.200 0v-1.800C4.400 11.700 2.500 9.700 2.500 7.200V6c0-.4.4-.8.8-.8Z"/>`,
  message: () =>
    `<path d="M8 2C4.300 2 1.500 4.400 1.500 7.400c0 1.600.8 3 2 4-.1.900-.5 1.700-1 2.300-.2.300 0 .7.400.6 1.400-.2 2.600-.7 3.500-1.400.5.100 1.100.100 1.600.1 3.700 0 6.500-2.400 6.500-5.500S11.700 2 8 2Z"/>`,
  globe: (cut) =>
    `<circle cx="8" cy="8" r="6.300"/><g fill="none" stroke="${cut}" stroke-width="1.100"><ellipse cx="8" cy="8" rx="2.700" ry="6.300"/><path d="M1.700 8h12.600"/></g>`,
  key: (cut) =>
    `<path d="M10.100 1.700a4.200 4.200 0 0 0-4 5.500l-4.200 4.200c-.2.200-.3.500-.3.700v1.300c0 .5.4.9.9.9h1.700c.5 0 .9-.4.9-.9v-.8h.8c.5 0 .9-.4.9-.9v-.8h.6c.3 0 .5-.1.700-.3l.800-.8a4.200 4.200 0 1 0 1.200-8.100Z"/><circle cx="11.100" cy="4.900" r="1.150" fill="${cut}"/>`,
  "file-text": (cut) =>
    `<rect x="2.800" y="1.500" width="10.400" height="13" rx="1.900"/><path d="M5.500 5.200h5M5.500 8h5M5.500 10.800h3" fill="none" stroke="${cut}" stroke-width="1.200" stroke-linecap="round"/>`,
};

export function badgeGlyphUri(name: BadgeGlyph, ink: readonly [string, string], cut: string): string {
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><defs><linearGradient id="ink" gradientUnits="userSpaceOnUse" x1="8" y1="1" x2="8" y2="15"><stop offset="0" stop-color="${ink[0]}"/><stop offset="1" stop-color="${ink[1]}"/></linearGradient></defs><g fill="url(#ink)">${GLYPH[name](cut)}</g></svg>`,
  )}`;
}

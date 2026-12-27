interface Skin {
  from: string;
  to: string;
  ink: readonly [string, string];
}

const GRAPHITE: Skin = { from: "#dcdedd", to: "#bcbfbe", ink: ["#1d1f1e", "#333635"] };
const INK: Skin = { from: "#1c1d1d", to: "#2b2d2d", ink: ["#eef1fb", "#c9d0ea"] };
const BLUE: Skin = { from: "#0a8bff", to: "#006ff2", ink: ["#f1f8ff", "#bcdcff"] };
const GREEN: Skin = { from: "#12bd17", to: "#179a10", ink: ["#e6ffdf", "#aef5a4"] };
const RUST: Skin = { from: "#d3603c", to: "#c25233", ink: ["#fbeae4", "#f2c9bb"] };
const VIOLET: Skin = { from: "#6a28dc", to: "#4f2196", ink: ["#efe3ff", "#bd9df0"] };
const LAGOON: Skin = { from: "#3cc68a", to: "#2583dc", ink: ["#f3fffb", "#c3e4f7"] };

const teeth = (count: number) =>
  Array.from(
    { length: count },
    (_, i) => `<rect x="14.4" y="4.4" width="3.2" height="5" rx=".9" transform="rotate(${(360 / count) * i} 16 16)"/>`,
  ).join("");

const BADGES = {
  settings: {
    skin: GRAPHITE,
    art: () =>
      `<g fill="url(#ink)">${teeth(12)}</g><circle cx="16" cy="16" r="7.7" fill="none" stroke="url(#ink)" stroke-width="2.6"/><path d="M16 16h7.500M16 16l-3.750-6.500M16 16l-3.750 6.500" stroke="url(#ink)" stroke-width="2.100" stroke-linecap="round"/>`,
  },
  folder: {
    skin: INK,
    art: () =>
      `<defs><linearGradient id="back" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2f9fe6"/><stop offset="1" stop-color="#1d7fc4"/></linearGradient><linearGradient id="front" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#7fd0fa"/><stop offset="1" stop-color="#2e9be2"/></linearGradient></defs><path d="M6.500 9.200c0-1.200 1-2.200 2.200-2.200h4.600c.7 0 1.300.3 1.700.8l1.300 1.600h7c1.200 0 2.200 1 2.200 2.200V16h-19V9.200Z" fill="url(#back)"/><path d="M5.400 14.600c-.1-1 .7-1.800 1.700-1.800h17.800c1 0 1.800.8 1.700 1.800l-.8 8.700c-.1 1-1 1.800-2 1.800H8.200c-1 0-1.900-.8-2-1.800l-.8-8.700Z" fill="url(#front)"/>`,
  },
  "bar-chart": {
    skin: BLUE,
    art: () =>
      `<g fill="url(#ink)"><rect x="6.500" y="16.500" width="5" height="9" rx="1.500" opacity=".72"/><rect x="13.500" y="11.500" width="5" height="14" rx="1.500" opacity=".86"/><rect x="20.500" y="6.500" width="5" height="19" rx="1.500"/></g>`,
  },
  models: {
    skin: INK,
    art: () =>
      `<g stroke-width="1" stroke-linejoin="round"><path d="m16 5.800 9 5.100-9 5.100-9-5.100 9-5.100Z" fill="#f3f5ff" stroke="#f3f5ff"/><path d="M6.700 12.600 15 17.300v9L7.600 22.100c-.5-.3-.9-.9-.9-1.500v-8Z" fill="#aab4dc" stroke="#aab4dc"/><path d="M25.300 12.600 17 17.300v9l7.400-4.200c.5-.3.9-.9.9-1.500v-8Z" fill="#ccd4f0" stroke="#ccd4f0"/></g>`,
  },
  monitor: {
    skin: LAGOON,
    art: (cut: string) =>
      `<path d="M13.200 21h5.600l.7 3.300h-7L13.200 21Z" fill="url(#ink)" opacity=".7"/><rect x="10" y="23.700" width="12" height="2" rx="1" fill="url(#ink)"/><rect x="5.500" y="6.500" width="21" height="15" rx="2.400" fill="url(#ink)"/><path d="m10.200 11.300 2.900 2.700-2.900 2.700M15.200 16.900h4.300" fill="none" stroke="${cut}" stroke-width="1.700" stroke-linecap="round" stroke-linejoin="round"/>`,
  },
  clock: {
    skin: VIOLET,
    art: (cut: string) =>
      `<circle cx="16" cy="16" r="10" fill="url(#ink)"/><path d="M16 10.200V16l3.800 2.700" fill="none" stroke="${cut}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>`,
  },
  layers: {
    skin: VIOLET,
    art: () =>
      `<g fill="url(#ink)" stroke="url(#ink)" stroke-width="1" stroke-linejoin="round"><path d="m16 15.800 9.500 4.700L16 25.200l-9.500-4.700L16 15.800Z" opacity=".5"/><path d="m16 11.300 9.500 4.700-9.500 4.700L6.500 16 16 11.300Z" opacity=".72"/><path d="m16 6.800 9.500 4.700-9.500 4.700-9.500-4.700L16 6.800Z"/></g>`,
  },
  "git-branch": {
    skin: RUST,
    art: (cut: string) =>
      `<rect x="8" y="8" width="16" height="16" rx="2.600" transform="rotate(45 16 16)" fill="url(#ink)"/><g stroke="${cut}" fill="${cut}"><path d="M13.500 11.200v9.600M13.500 17.500c0-2.300 5.500-1.200 5.500-4" fill="none" stroke-width="1.600" stroke-linecap="round"/><circle cx="13.500" cy="11" r="1.500"/><circle cx="13.500" cy="21" r="1.500"/><circle cx="19" cy="13" r="1.500"/></g>`,
  },
  plug: {
    skin: INK,
    art: () =>
      `<g fill="none" stroke="url(#ink)" stroke-width="2.200" stroke-linecap="round" stroke-linejoin="round"><path d="M12.500 6.500v5M19.500 6.500v5M16 21.800v4"/></g><path d="M8.500 11.800h15v2.700c0 4.200-3.300 7.500-7.500 7.500s-7.500-3.300-7.500-7.500v-2.700Z" fill="url(#ink)" stroke="url(#ink)" stroke-width="1.200" stroke-linejoin="round"/>`,
  },
  message: {
    skin: GREEN,
    art: () =>
      `<path d="M16 6.800c-6 0-10.500 3.700-10.500 8.500 0 2.700 1.400 5 3.700 6.600-.2 1.300-.8 2.500-1.600 3.400-.4.500 0 1.100.6 1 2.100-.3 4-1.200 5.400-2.700.8.100 1.600.2 2.400.2 6 0 10.500-3.700 10.500-8.500S22 6.800 16 6.800Z" fill="url(#ink)"/>`,
  },
  globe: {
    skin: LAGOON,
    art: (cut: string) =>
      `<circle cx="16" cy="16" r="10" fill="url(#ink)"/><g fill="none" stroke="${cut}" stroke-width="1.500"><ellipse cx="16" cy="16" rx="4.200" ry="9.300"/><path d="M6.800 12.800h18.400M6.800 19.200h18.400"/></g>`,
  },
  search: {
    skin: BLUE,
    art: () =>
      `<g fill="none" stroke="url(#ink)" stroke-linecap="round"><circle cx="14.300" cy="14.300" r="6.600" stroke-width="2.800"/><path d="M19.400 19.400l5.300 5.300" stroke-width="3.600"/></g>`,
  },
  sliders: {
    skin: GRAPHITE,
    art: () =>
      `<g fill="none" stroke="url(#ink)" stroke-width="2" stroke-linecap="round"><path d="M7.500 11h17M7.500 21h17"/></g><g fill="url(#ink)"><circle cx="19.500" cy="11" r="3.200"/><circle cx="12.500" cy="21" r="3.200"/></g>`,
  },
  route: {
    skin: LAGOON,
    art: (cut: string) =>
      `<path d="M10.200 21.800h8.300a3.700 3.700 0 0 0 0-7.400h-5a3.200 3.200 0 0 1 0-6.400h5.800" fill="none" stroke="url(#ink)" stroke-width="2.400" stroke-linecap="round"/><circle cx="9.200" cy="21.800" r="3.600" fill="url(#ink)"/><circle cx="22.400" cy="8" r="3.600" fill="url(#ink)"/><circle cx="9.200" cy="21.800" r="1.300" fill="${cut}"/><circle cx="22.400" cy="8" r="1.300" fill="${cut}"/>`,
  },
  key: {
    skin: GRAPHITE,
    art: (cut: string) =>
      `<g transform="rotate(45 16 16)" fill="url(#ink)"><circle cx="16" cy="9.800" r="5.600"/><path d="M14.400 13h3.200v13l-1.600 1.700-1.600-1.700V13Z"/><rect x="16.500" y="19.200" width="4" height="2.300" rx=".6"/><rect x="16.500" y="23" width="3.200" height="2.300" rx=".6"/></g><circle cx="21.700" cy="10.300" r="1.900" fill="${cut}"/>`,
  },
  "file-text": {
    skin: BLUE,
    art: (cut: string) =>
      `<path d="M9 7.800C9 6.800 9.800 6 10.800 6h7.400L23 10.800v13.400c0 1-.8 1.800-1.800 1.800H10.800C9.800 26 9 25.200 9 24.200V7.800Z" fill="url(#ink)"/><path d="M12.500 14h7M12.500 17.500h7M12.500 21h4.300" stroke="${cut}" stroke-width="1.500" stroke-linecap="round"/>`,
  },
  flask: {
    skin: VIOLET,
    art: (cut: string) =>
      `<path d="M13 6.500v7L7.400 23a2 2 0 0 0 1.700 3h13.800a2 2 0 0 0 1.700-3L19 13.500v-7Z" fill="url(#ink)"/><path d="M11.600 6.500h8.800" stroke="url(#ink)" stroke-width="2.200" stroke-linecap="round"/><path d="M11.700 19.200h8.600l2.200 3.800a.7.7 0 0 1-.6 1H10.100a.7.7 0 0 1-.6-1Z" fill="${cut}"/>`,
  },
  microphone: {
    skin: RUST,
    art: () =>
      `<rect x="12" y="6.200" width="8" height="12.200" rx="4" fill="url(#ink)"/><path d="M8.800 15.200a7.200 7.200 0 0 0 14.400 0M16 22.400v3.200M12.200 25.600h7.600" fill="none" stroke="url(#ink)" stroke-width="2" stroke-linecap="round"/>`,
  },
} satisfies Record<string, { skin: Skin; art: (cut: string) => string }>;

export type BadgeGlyph = keyof typeof BADGES;
export const BADGE_NAMES = Object.keys(BADGES) as BadgeGlyph[];

export function badgeSvg(name: BadgeGlyph): string {
  const { skin, art } = BADGES[name];
  const picture = art(skin.to);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><defs><linearGradient id="face" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${skin.from}"/><stop offset="1" stop-color="${skin.to}"/></linearGradient><linearGradient id="ink" gradientUnits="userSpaceOnUse" x1="16" y1="5" x2="16" y2="27"><stop offset="0" stop-color="${skin.ink[0]}"/><stop offset="1" stop-color="${skin.ink[1]}"/></linearGradient><filter id="lift" x="-20%" y="-20%" width="140%" height="150%"><feDropShadow dx="0" dy=".9" stdDeviation=".8" flood-color="#000" flood-opacity=".22"/></filter></defs><rect width="32" height="32" rx="8" fill="url(#face)"/><rect x=".35" y=".35" width="31.300" height="31.300" rx="7.650" fill="none" stroke="#000" stroke-opacity=".1" stroke-width=".7"/><g filter="url(#lift)">${picture}</g></svg>`;
}

export function badgeUri(name: BadgeGlyph): string {
  return `data:image/svg+xml,${encodeURIComponent(badgeSvg(name))}`;
}

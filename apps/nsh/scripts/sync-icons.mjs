import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";

const ICON_MODULES = process.env.ICON_MODULES_DIR ?? fileURLToPath(new URL("../../../node_modules", import.meta.url));
const LUCIDE_DIR = `${ICON_MODULES}/lucide-react/dist/esm/icons`;
const SIMPLE_ICONS = await import(pathToFileURL(`${ICON_MODULES}/simple-icons/index.mjs`).href);

const LUCIDE_MAP = {
  "bar-chart": "chart-column",
  "sidebar-left": "panel-left",
  "panel-right": "panel-right",
  "search": "search",
  "compose": "square-pen",
  "chevron-down": "chevron-down",
  "chevron-right": "chevron-right",
  "chevron-up": "chevron-up",
  "chevron-left": "chevron-left",
  "chevrons-up-down": "chevrons-up-down",
  "folder": "folder",
  "layers": "layers",
  "monitor": "monitor",
  "laptop": "laptop",
  "server": "server",
  "settings": "settings",
  "refresh": "refresh-cw",
  "plus": "plus",
  "arrow-up": "arrow-up",
  "arrow-left": "arrow-left",
  "return": "corner-down-left",
  "maximize": "maximize-2",
  "minimize": "minimize-2",
  "check": "check",
  "close": "x",
  "sparkles": "sparkles",
  "terminal": "square-terminal",
  "plug": "plug",
  "message": "message-circle",
  "help": "circle-question-mark",
  "hourglass": "hourglass",
  "globe": "globe",
  "key": "key-round",
  "user": "user",
  "shield": "shield-check",
  "eye": "eye",
  "eye-off": "eye-off",
  "bell": "bell",
  "pointer": "mouse-pointer-2",
  "accessibility": "accessibility",
  "box": "box",
  "sliders": "sliders-horizontal",
  "cloud": "cloud",
  "coffee": "coffee",
  "compass": "compass",
  "code": "code-xml",
  "database": "database",
  "flask": "flask-conical",
  "rocket": "rocket",
  "zap": "zap",
  "book-open": "book-open",
  "hash": "hash",
  "star": "star",
  "heart": "heart",
  "cpu": "cpu",
  "git-branch": "git-branch",
  "wrench": "wrench",
  "flame": "flame",
  "palette": "palette",
  "copy": "copy",
  "quote": "quote",
  "paperclip": "paperclip",
  "image": "image",
  "file": "file",
  "trash": "trash",
  "log-out": "log-out",
  "download": "download",
  "share": "share-2",
  "calendar": "calendar",
  "external-link": "external-link",
  "lock": "lock",
  "play": "play",
  "grid": "layout-grid",
  "flask-conical": "flask-conical",
  "leaf": "leaf",
  "mountain": "mountain",
  "chart-column": "chart-column",
  "smartphone": "smartphone",
  "pen-tool": "pen-tool",
  "bug": "bug",
  "package": "package",
  "music": "music",
  "camera": "camera",
  "map": "map",
  "graduation-cap": "graduation-cap",
  "git-fork": "git-fork",
  "git-merge": "git-merge",
  "braces": "braces",
  "binary": "binary",
  "file-code": "file-code",
  "folder-git": "folder-git",
  "container": "container",
  "hard-drive": "hard-drive",
  "keyboard": "keyboard",
  "circuit-board": "circuit-board",
  "memory-stick": "memory-stick",
  "network": "network",
  "rss": "rss",
  "webhook": "webhook",
  "workflow": "workflow",
  "activity": "activity",
  "gauge": "gauge",
  "atom": "atom",
  "microscope": "microscope",
  "dna": "dna",
  "brain": "brain",
  "orbit": "orbit",
  "droplet": "droplet",
  "waves": "waves",
  "wind": "wind",
  "snowflake": "snowflake",
  "sun": "sun",
  "moon": "moon",
  "tree-pine": "tree-pine",
  "sprout": "sprout",
  "bird": "bird",
  "cat": "cat",
  "dog": "dog",
  "fish": "fish",
  "anchor": "anchor",
  "sailboat": "sailboat",
  "plane": "plane",
  "car": "car",
  "bike": "bike",
  "map-pin": "map-pin",
  "flag": "flag",
  "trophy": "trophy",
  "medal": "medal",
  "target": "target",
  "lightbulb": "lightbulb",
  "puzzle": "puzzle",
  "gamepad-2": "gamepad-2",
  "dices": "dices",
  "ghost": "ghost",
  "bot": "bot",
  "magnet": "magnet",
  "umbrella": "umbrella",
  "film": "film",
  "headphones": "headphones",
  "guitar": "guitar",
  "clapperboard": "clapperboard",
  "aperture": "aperture",
  "castle": "castle",
  "clock": "clock",
  "list-filter": "list-filter",
  "filter": "filter",
  "pause": "pause",
  "ellipsis-vertical": "ellipsis-vertical",
  "git-pull-request": "git-pull-request",
  "folder-open": "folder-open",
  "list-checks": "list-checks",
  "shield-check": "shield-check",
  "send": "send",
  "eraser": "eraser",
  "refresh-cw": "refresh-cw",
  "info": "info",
  "trash-2": "trash-2",
  "mail": "mail",
};

function lucideBody(fileName) {
  const src = readFileSync(`${LUCIDE_DIR}/${fileName}.mjs`, "utf8");
  const alias = src.match(/from ['"]\.\/([a-z0-9-]+)\.mjs['"]/);
  if (alias) return lucideBody(alias[1]);
  const match = src.match(/node:\s*(\[\s*\[[\s\S]*?\]\s*\])/);
  if (!match) throw new Error(`Cannot parse Lucide icon: ${fileName}`);
  const nodes = Function(`"use strict"; return (${match[1]});`)();
  return nodes
    .map(([tag, attrs]) => {
      const serialized = Object.entries(attrs)
        .filter(([k]) => k !== "key")
        .map(([k, v]) => `${k}="${String(v)}"`)
        .join(" ");
      return `<${tag} ${serialized}/>`;
    })
    .join("");
}

const lucideOut = {};
for (const [key, fileName] of Object.entries(LUCIDE_MAP)) {
  lucideOut[key] = lucideBody(fileName);
}

const SIMPLE_MAP = {
  wechat: "siWechat",
  github: "siGithub",
  linear: "siLinear",
  notion: "siNotion",
  sentry: "siSentry",
  vercel: "siVercel",
  supabase: "siSupabase",
  cloudflare: "siCloudflare",
  stripe: "siStripe",
  figma: "siFigma",
  discord: "siDiscord",
  telegram: "siTelegram",
  jira: "siJira",
  atlassian: "siAtlassian",
  postgres: "siPostgresql",
  postgresql: "siPostgresql",
  anthropic: "siAnthropic",
  claude: "siClaude",
  gemini: "siGooglegemini",
  google: "siGoogle",
  huggingface: "siHuggingface",
  posthog: "siPosthog",
  datadog: "siDatadog",
  gitlab: "siGitlab",
  airtable: "siAirtable",
  hubspot: "siHubspot",
  asana: "siAsana",
  clickup: "siClickup",
  miro: "siMiro",
  intercom: "siIntercom",
  zapier: "siZapier",
  dropbox: "siDropbox",
  zoom: "siZoom",
  gmail: "siGmail",
  googlecalendar: "siGooglecalendar",
  googledrive: "siGoogledrive",
  googledocs: "siGoogledocs",
  googlesheets: "siGooglesheets",
  tailscale: "siTailscale",
  ollama: "siOllama",
  android: "siAndroid",
  ubuntu: "siUbuntu",
  arch: "siArchlinux",
  debian: "siDebian",
  fedora: "siFedora",
  nixos: "siNixos",
  alpine: "siAlpinelinux",
  manjaro: "siManjaro",
  opensuse: "siOpensuse",
  centos: "siCentos",
  rocky: "siRockylinux",
  gentoo: "siGentoo",
  kali: "siKalilinux",
  mistral: "siMistralai",
  mcp: "siModelcontextprotocol",
};

function luminance(hex) {
  const clean = hex.replace(/^#/, "");
  const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
  const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
  const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function svgUri(svg) {
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function simpleIconEntry(icon) {
  const lightHex = `#${icon.hex}`;
  const darkHex = luminance(icon.hex) < 0.2 ? "#F0F0F3" : lightHex;
  const make = (fill) =>
    svgUri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="${fill}"><path d="${icon.path}"/></svg>`);
  return { light: make(lightHex), dark: make(darkHex) };
}

const SLACK_MULTI = svgUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">` +
    `<path fill="#E01E5A" d="M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zm1.271 0a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313z"/>` +
    `<path fill="#36C5F0" d="M8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zm0 1.271a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312z"/>` +
    `<path fill="#2EB67D" d="M18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zm-1.268 0a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312z"/>` +
    `<path fill="#ECB22E" d="M15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zm0-1.268a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z"/>` +
    `</svg>`,
);

const CONTEXT7_PATHS = [
  "M10.5724 15.2565C10.5724 17.5025 9.6613 19.3778 8.17805 21.1047H11.6319L11.6319 22.7786H6.33459V21.1895C7.95557 19.3566 8.58065 17.8628 8.58065 15.2565L10.5724 15.2565Z",
  "M17.4276 15.2565C17.4276 17.5025 18.3387 19.3778 19.822 21.1047H16.3681V22.7786H21.6654V21.1895C20.0444 19.3566 19.4194 17.8628 19.4194 15.2565H17.4276Z",
  "M10.5724 12.7435C10.5724 10.4975 9.66131 8.62224 8.17807 6.89532L11.6319 6.89532V5.22137L6.33461 5.22137V6.81056C7.95558 8.64343 8.58066 10.1373 8.58066 12.7435L10.5724 12.7435Z",
  "M17.4276 12.7435C17.4276 10.4975 18.3387 8.62224 19.822 6.89532L16.3681 6.89532L16.3681 5.22138L21.6654 5.22138V6.81056C20.0444 8.64343 19.4194 10.1373 19.4194 12.7435H17.4276Z",
];

const OPENAI_PATH =
  "M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z";

const brandsOut = {};
for (const [slug, exportName] of Object.entries(SIMPLE_MAP)) {
  const icon = SIMPLE_ICONS[exportName];
  if (!icon) continue;
  brandsOut[slug] = simpleIconEntry(icon);
}

brandsOut.slack = { light: SLACK_MULTI, dark: SLACK_MULTI };
brandsOut.openai = simpleIconEntry({ hex: "1D1D1F", path: OPENAI_PATH });
brandsOut.linux = simpleIconEntry({ hex: "1D1D1F", path: SIMPLE_ICONS.siLinux.path });
brandsOut.context7 = {
  light: svgUri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="5 5 18 18" fill="#0F766E">${CONTEXT7_PATHS.map((d) => `<path d="${d}"/>`).join("")}</svg>`),
  dark: svgUri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="5 5 18 18" fill="#2DD4BF">${CONTEXT7_PATHS.map((d) => `<path d="${d}"/>`).join("")}</svg>`),
};

const lucidePath = fileURLToPath(new URL("../src/ui/lucide-registry.ts", import.meta.url));
writeFileSync(
  lucidePath,
  `export const LUCIDE_ICONS: Record<string, string> = ${JSON.stringify(lucideOut, null, 2)};\n`,
);

const brandPath = fileURLToPath(new URL("../src/ui/brand-registry.ts", import.meta.url));
writeFileSync(
  brandPath,
  `export const BRAND_REGISTRY: Record<string, { light: string; dark: string }> = ${JSON.stringify(brandsOut, null, 2)};\n`,
);

console.log(`lucide=${Object.keys(lucideOut).length} brands=${Object.keys(brandsOut).length}`);

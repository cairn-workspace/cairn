import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";

const ICON_MODULES = process.env.ICON_MODULES_DIR ?? fileURLToPath(new URL("../../../node_modules", import.meta.url));
const RAYCAST_ICONS = "@raycast/icons@0.4.7";
const RAYCAST_DIR = process.env.RAYCAST_ICONS_DIR;
if (!RAYCAST_DIR) {
  throw new Error(`Set RAYCAST_ICONS_DIR to the unpacked tarball of \`npm pack ${RAYCAST_ICONS}\` (its package folder)`);
}
const RAYCAST_SOURCE = readFileSync(`${RAYCAST_DIR}/dist/icons.cjs.development.js`, "utf8");
const RAYCAST_GRID = 16;
const LUCIDE_GRID = 24;
const STROKE = 1.5;
const LUCIDE_DIR = `${ICON_MODULES}/lucide-react/dist/esm/icons`;
const SIMPLE_ICONS = await import(pathToFileURL(`${ICON_MODULES}/simple-icons/index.mjs`).href);

const RAYCAST_MAP = {
  "clear": "XMarkCircleFilled",
  "back": "ChevronLeft",
  "forward": "ChevronRight",
  "bar-chart": "BarChart",
  "chart-column": "BarChart",
  "sidebar-left": "AppWindowSidebarLeft",
  "panel-right": "AppWindowSidebarRight",
  "search": "MagnifyingGlass",
  "chevron-down": "ChevronDownSmall",
  "chevron-right": "ChevronRightSmall",
  "chevron-up": "ChevronUpSmall",
  "chevron-left": "ChevronLeftSmall",
  "chevrons-up-down": "ChevronUpDown",
  "folder": "Folder",
  "layers": "Layers",
  "monitor": "Desktop",
  "settings": "Cog",
  "plus": "Plus",
  "minus": "Minus",
  "arrow-up": "ArrowUp",
  "arrow-left": "ArrowLeft",
  "maximize": "ArrowsExpand",
  "minimize": "ArrowsContract",
  "check": "Check",
  "close": "Xmark",
  "sparkles": "Stars",
  "terminal": "Terminal",
  "plug": "Plug",
  "message": "SpeechBubble",
  "help": "QuestionMarkCircle",
  "check-circle": "CheckCircle",
  "x-circle": "XMarkCircle",
  "minus-circle": "MinusCircle",
  "hourglass": "Hourglass",
  "globe": "Globe01",
  "key": "Key",
  "user": "Person",
  "shield": "Shield01",
  "shield-check": "Shield01",
  "eye": "Eye",
  "eye-off": "EyeDisabled",
  "bell": "Bell",
  "box": "Box",
  "package": "Box",
  "cloud": "Cloud",
  "coffee": "MugSteam",
  "compass": "Compass",
  "code": "Code",
  "rocket": "Rocket",
  "zap": "Bolt",
  "book-open": "Book",
  "hash": "Hashtag",
  "star": "Star",
  "heart": "Heart",
  "cpu": "ComputerChip",
  "wrench": "WrenchScrewdriver",
  "copy": "CopyClipboard",
  "quote": "QuoteBlock",
  "paperclip": "Paperclip",
  "image": "Image",
  "file": "BlankDocument",
  "trash": "Trash",
  "trash-2": "Trash",
  "log-out": "Logout",
  "download": "Download",
  "calendar": "Calendar",
  "external-link": "ArrowNe",
  "lock": "Lock",
  "play": "Play",
  "pause": "Pause",
  "grid": "AppWindowGrid2X2",
  "leaf": "Leaf",
  "mountain": "Mountain",
  "smartphone": "Mobile",
  "pen-tool": "FountainTip",
  "bug": "Bug",
  "music": "Music",
  "camera": "Camera",
  "map": "Map",
  "hard-drive": "HardDrive",
  "keyboard": "Keyboard",
  "rss": "Rss",
  "gauge": "Gauge",
  "dna": "Dna",
  "droplet": "Raindrop",
  "wind": "Wind",
  "snowflake": "Snowflake",
  "sun": "Sun",
  "moon": "Moon",
  "tree-pine": "Tree",
  "bird": "Bird",
  "anchor": "Anchor",
  "sailboat": "Boat",
  "plane": "Airplane",
  "car": "Car",
  "bike": "Bike",
  "map-pin": "Pin",
  "flag": "Flag",
  "trophy": "Trophy",
  "medal": "Rosette",
  "target": "BullsEye",
  "lightbulb": "LightBulb",
  "gamepad-2": "GameController",
  "umbrella": "Umbrella",
  "film": "FilmStrip",
  "headphones": "Headphones",
  "microphone": "Microphone",
  "clock": "Clock",
  "list-filter": "Filter",
  "filter": "Filter",
  "ellipsis-vertical": "EllipsisVertical",
  "list-checks": "CheckList",
  "eraser": "Eraser",
  "info": "Info01",
  "mail": "Envelope",
  "activity": "Heartbeat",
};

const LUCIDE_MAP = {
  "link": "link",
  "refresh": "refresh-cw",
  "refresh-cw": "refresh-cw",
  "compose": "square-pen",
  "network": "network",
  "memory-stick": "memory-stick",
  "palette": "palette",
  "file-text": "file-text",
  "laptop": "laptop",
  "server": "server",
  "return": "corner-down-left",
  "pointer": "mouse-pointer-2",
  "accessibility": "accessibility",
  "sliders": "sliders-horizontal",
  "database": "database",
  "flask": "flask-conical",
  "git-branch": "git-branch",
  "flame": "flame",
  "share": "share-2",
  "flask-conical": "flask-conical",
  "graduation-cap": "graduation-cap",
  "git-fork": "git-fork",
  "git-merge": "git-merge",
  "braces": "braces",
  "binary": "binary",
  "file-code": "file-code",
  "folder-git": "folder-git",
  "container": "container",
  "circuit-board": "circuit-board",
  "webhook": "webhook",
  "workflow": "workflow",
  "atom": "atom",
  "microscope": "microscope",
  "brain": "brain",
  "orbit": "orbit",
  "waves": "waves",
  "sprout": "sprout",
  "cat": "cat",
  "dog": "dog",
  "fish": "fish",
  "puzzle": "puzzle",
  "dices": "dices",
  "ghost": "ghost",
  "bot": "bot",
  "magnet": "magnet",
  "guitar": "guitar",
  "clapperboard": "clapperboard",
  "aperture": "aperture",
  "castle": "castle",
  "git-pull-request": "git-pull-request",
  "folder-open": "folder-open",
  "send": "send",
};

function element(tag, attrs, children = "") {
  const serialized = Object.entries(attrs)
    .filter(([name]) => name !== "key" && name !== "style")
    .map(([name, value]) => `${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}="${String(value)}"`)
    .join(" ");
  return `<${tag} ${serialized}>${children}</${tag}>`;
}

function raycastBody(component) {
  const start = RAYCAST_SOURCE.indexOf(`var Svg${component} = function`);
  if (start < 0) throw new Error(`Cannot find Raycast icon: ${component}`);
  const source = RAYCAST_SOURCE.slice(start, RAYCAST_SOURCE.indexOf("\n};\n", start));
  const root = source.slice(source.indexOf("React.createElement"), source.lastIndexOf(";"));
  const React = {
    createElement: (tag, attrs, ...children) =>
      tag === "svg" ? children.join("") : element(tag, attrs, children.join("")),
  };
  return Function("React", "props", `"use strict"; return (${root});`)(React, {});
}

function lucideBody(fileName) {
  const src = readFileSync(`${LUCIDE_DIR}/${fileName}.mjs`, "utf8");
  const alias = src.match(/from ['"]\.\/([a-z0-9-]+)\.mjs['"]/);
  if (alias) return lucideBody(alias[1]);
  const match = src.match(/node:\s*(\[\s*\[[\s\S]*?\]\s*\])/);
  if (!match) throw new Error(`Cannot parse Lucide icon: ${fileName}`);
  const nodes = Function(`"use strict"; return (${match[1]});`)();
  return nodes.map(([tag, attrs]) => element(tag, attrs)).join("");
}

const lucideStroke = (STROKE * LUCIDE_GRID) / RAYCAST_GRID;
const glyphs = {};
for (const [key, component] of Object.entries(RAYCAST_MAP)) glyphs[key] = raycastBody(component);
for (const [key, fileName] of Object.entries(LUCIDE_MAP)) {
  glyphs[key] =
    `<g transform="scale(${RAYCAST_GRID / LUCIDE_GRID})" fill="none" stroke="currentColor" stroke-width="${lucideStroke}" stroke-linecap="round" stroke-linejoin="round">${lucideBody(fileName)}</g>`;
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
  opentelemetry: "siOpentelemetry",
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

const LANGFUSE_MULTI = svgUri(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">` +
    `<path fill="#FF5D5F" d="M11.925 14.781l1.823 1.465s1.395-1.036 2.421-1.188c1.076-.16 2.224.44 3.288 1.155 1.607 1.08 2.959 2.451 2.959 2.451L24 17.11s-4.367-4.732-7.83-4.304c-2.272.281-4.245 1.975-4.245 1.975z"/>` +
    `<path fill="#4E9CFF" d="M1.494 5.757L0 7.401s4.164 3.886 7.442 3.886c1.494 0 3.567-1.171 5.35-2.692 1.016-.867 2.152-1.851 3.288-1.851.763 0 1.77.404 2.72 1.466 0 0 .612-.368.986-.632.328-.232.816-.627.816-.627-1.366-1.458-3.342-2.524-4.522-2.419-1.913 0-3.288 1.191-4.992 2.568-1.703 1.377-2.42 1.945-3.646 1.945-2.062 0-5.948-3.288-5.948-3.288zM1.494 18.278L0 16.635s4.164-3.886 7.442-3.886c1.494 0 3.567 1.17 5.35 2.692 1.016.866 2.152 1.851 3.288 1.851.767 0 1.766-.421 2.72-1.494 0 0 .573.353.926.597.363.252.897.667.897.667-1.367 1.47-3.357 2.547-4.543 2.442-1.913 0-3.049-1.014-4.752-2.391-1.704-1.377-2.66-2.122-3.886-2.122-2.062 0-5.948 3.287-5.948 3.287zM20.981 9.461c-.389.269-1.016.658-1.016.658s.359.777.359 1.823c0 1.046-.329 1.943-.329 1.943s.563.351.927.597c.377.256.956.688.956.688s.687-1.435.687-3.228c0-1.793-.687-3.138-.687-3.138s-.54.41-.897.657z"/>` +
    `<path fill="#FF5D5F" d="M12.015 9.222l1.733-1.434s1.395 1.003 2.421 1.155c1.076.16 2.224-.44 3.288-1.155 1.607-1.08 2.959-2.451 2.959-2.451L24 6.89s-4.367 4.732-7.83 4.304c-2.272-.28-4.155-1.973-4.155-1.973zM7.83 4.5c2.242 0 4.125 1.913 4.125 1.913s-.524.413-.867.687c-.357.286-.926.747-.926.747S9.176 6.801 7.83 6.801c-.552 0-1.268.332-2.033.987-.59.505-1.203 1.133-1.613 1.912-.356.674-.55 1.468-.568 2.302-.024 1.047.347 2.145.956 3.018.408.586.895 1.027 1.405 1.405.661.491 1.351.837 1.853.837.536 0 1.017-.186 1.375-.358.568-.33 1.016-.718 1.016-.718l1.763 1.465s-.717.717-1.703 1.255c-.638.314-1.456.628-2.451.628-.994 0-2.148-.528-3.228-1.345-.698-.528-1.382-1.154-1.913-1.913-.87-1.244-1.318-2.758-1.315-4.274A7.568 7.568 0 012.75 7.698C4.125 5.905 6.158 4.5 7.83 4.5z"/>` +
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
brandsOut.langfuse = { light: LANGFUSE_MULTI, dark: LANGFUSE_MULTI };
brandsOut.openai = simpleIconEntry({ hex: "1D1D1F", path: OPENAI_PATH });
brandsOut.linux = simpleIconEntry({ hex: "1D1D1F", path: SIMPLE_ICONS.siLinux.path });
brandsOut.context7 = {
  light: svgUri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="5 5 18 18" fill="#0F766E">${CONTEXT7_PATHS.map((d) => `<path d="${d}"/>`).join("")}</svg>`),
  dark: svgUri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="5 5 18 18" fill="#2DD4BF">${CONTEXT7_PATHS.map((d) => `<path d="${d}"/>`).join("")}</svg>`),
};

glyphs["plus-20"] =
  '<path stroke="currentColor" stroke-linecap="round" stroke-width="1.2" d="M8 2.6v10.8M13.4 8H2.6"></path>';

const glyphPath = fileURLToPath(new URL("../src/ui/glyph-registry.ts", import.meta.url));
writeFileSync(
  glyphPath,
  `export const GLYPHS: Record<string, string> = ${JSON.stringify(glyphs, null, 2)};
`,
);

const brandPath = fileURLToPath(new URL("../src/ui/brand-registry.ts", import.meta.url));
writeFileSync(
  brandPath,
  `export const BRAND_REGISTRY: Record<string, { light: string; dark: string }> = ${JSON.stringify(brandsOut, null, 2)};\n`,
);

console.log(`raycast=${Object.keys(RAYCAST_MAP).length} lucide=${Object.keys(LUCIDE_MAP).length} brands=${Object.keys(brandsOut).length}`);

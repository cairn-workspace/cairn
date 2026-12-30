export type IconSource = "raycast" | "lucide";

export interface IconSpec {
  source: IconSource;
  icon: string;
  filled?: boolean;
  thin?: boolean;
}

const RAW_SPECS: ReadonlyArray<readonly [string, IconSource, string, { filled?: boolean; thin?: boolean }?]> = [
  ["clear", "raycast", "XMarkCircleFilled"], ["back", "raycast", "ChevronLeft"], ["forward", "raycast", "ChevronRight"],
  ["bar-chart", "raycast", "BarChart"], ["chart-column", "raycast", "BarChart"], ["sidebar-left", "raycast", "AppWindowSidebarLeft"],
  ["panel-right", "raycast", "AppWindowSidebarRight"], ["search", "raycast", "MagnifyingGlass"], ["chevron-down", "raycast", "ChevronDownSmall"],
  ["chevron-right", "raycast", "ChevronRightSmall"], ["chevron-up", "raycast", "ChevronUpSmall"], ["chevron-left", "raycast", "ChevronLeftSmall"],
  ["chevrons-up-down", "raycast", "ChevronUpDown"], ["folder", "raycast", "Folder"], ["layers", "raycast", "Layers"],
  ["monitor", "raycast", "Desktop"], ["settings", "raycast", "Cog"], ["plus", "raycast", "Plus"],
  ["plus-20", "raycast", "Plus", { thin: true }], ["minus", "raycast", "Minus"], ["arrow-up", "raycast", "ArrowUp"],
  ["arrow-down", "raycast", "ArrowDown"], ["arrow-left", "raycast", "ArrowLeft"], ["maximize", "raycast", "ArrowsExpand"],
  ["minimize", "raycast", "ArrowsContract"], ["check", "raycast", "Check"], ["close", "raycast", "Xmark"],
  ["sparkles", "raycast", "Stars"], ["terminal", "raycast", "Terminal"], ["plug", "raycast", "Plug"],
  ["message", "raycast", "SpeechBubble"], ["help", "raycast", "QuestionMarkCircle"], ["check-circle", "raycast", "CheckCircle"],
  ["x-circle", "raycast", "XMarkCircle"], ["minus-circle", "raycast", "MinusCircle"], ["hourglass", "raycast", "Hourglass"],
  ["globe", "raycast", "Globe01"], ["key", "raycast", "Key"], ["user", "raycast", "Person"],
  ["shield", "raycast", "Shield01"], ["shield-check", "raycast", "Shield01"], ["eye", "raycast", "Eye"],
  ["eye-off", "raycast", "EyeDisabled"], ["bell", "raycast", "Bell"], ["box", "raycast", "Box"],
  ["package", "raycast", "Box"], ["cloud", "raycast", "Cloud"], ["coffee", "raycast", "MugSteam"],
  ["compass", "raycast", "Compass"], ["code", "raycast", "Code"], ["rocket", "raycast", "Rocket"],
  ["zap", "raycast", "Bolt"], ["book-open", "raycast", "Book"], ["hash", "raycast", "Hashtag"],
  ["star", "raycast", "Star"], ["star-fill", "raycast", "Star", { filled: true }], ["heart", "raycast", "Heart"],
  ["cpu", "raycast", "ComputerChip"], ["wrench", "raycast", "WrenchScrewdriver"], ["copy", "raycast", "CopyClipboard"],
  ["quote", "raycast", "QuoteBlock"], ["paperclip", "raycast", "Paperclip"], ["image", "raycast", "Image"],
  ["file", "raycast", "BlankDocument"], ["file-code", "raycast", "CodeBlock"], ["trash", "raycast", "Trash"],
  ["trash-2", "raycast", "Trash"], ["log-out", "raycast", "Logout"], ["download", "raycast", "Download"],
  ["calendar", "raycast", "Calendar"], ["external-link", "raycast", "ArrowNe"], ["lock", "raycast", "Lock"],
  ["play", "raycast", "Play"], ["pause", "raycast", "Pause"], ["grid", "raycast", "AppWindowGrid2X2"],
  ["leaf", "raycast", "Leaf"], ["mountain", "raycast", "Mountain"], ["smartphone", "raycast", "Mobile"],
  ["pen-tool", "raycast", "FountainTip"], ["bug", "raycast", "Bug"], ["music", "raycast", "Music"],
  ["camera", "raycast", "Camera"], ["map", "raycast", "Map"], ["hard-drive", "raycast", "HardDrive"],
  ["keyboard", "raycast", "Keyboard"], ["rss", "raycast", "Rss"], ["gauge", "raycast", "Gauge"],
  ["dna", "raycast", "Dna"], ["droplet", "raycast", "Raindrop"], ["wind", "raycast", "Wind"],
  ["snowflake", "raycast", "Snowflake"], ["sun", "raycast", "Sun"], ["moon", "raycast", "Moon"],
  ["tree-pine", "raycast", "Tree"], ["bird", "raycast", "Bird"], ["anchor", "raycast", "Anchor"],
  ["sailboat", "raycast", "Boat"], ["plane", "raycast", "Airplane"], ["car", "raycast", "Car"],
  ["bike", "raycast", "Bike"], ["map-pin", "raycast", "Pin"], ["flag", "raycast", "Flag"],
  ["trophy", "raycast", "Trophy"], ["medal", "raycast", "Rosette"], ["target", "raycast", "BullsEye"],
  ["lightbulb", "raycast", "LightBulb"], ["gamepad-2", "raycast", "GameController"], ["umbrella", "raycast", "Umbrella"],
  ["film", "raycast", "FilmStrip"], ["headphones", "raycast", "Headphones"], ["microphone", "raycast", "Microphone"],
  ["microphone-off", "raycast", "MicrophoneDisabled"], ["clock", "raycast", "Clock"], ["list-filter", "raycast", "Filter"],
  ["filter", "raycast", "Filter"], ["ellipsis-vertical", "raycast", "EllipsisVertical"], ["list-checks", "raycast", "CheckList"],
  ["eraser", "raycast", "Eraser"], ["info", "raycast", "Info01"], ["mail", "raycast", "Envelope"],
  ["activity", "raycast", "Heartbeat"], ["link", "raycast", "Link"], ["refresh", "raycast", "ArrowClockwise"],
  ["refresh-cw", "raycast", "ArrowClockwise"], ["compose", "raycast", "Pencil"], ["network", "raycast", "Network"],
  ["memory-stick", "raycast", "MemoryStick"], ["palette", "raycast", "Swatch"], ["share", "raycast", "Upload"],
  ["command", "raycast", "CommandSymbol"], ["control", "raycast", "ChevronUp"],
  ["file-text", "lucide", "file-text"], ["laptop", "lucide", "laptop"], ["server", "lucide", "server"],
  ["shift", "lucide", "arrow-big-up"], ["option", "lucide", "option"], ["return", "lucide", "corner-down-left"],
  ["pointer", "lucide", "mouse-pointer-2"], ["accessibility", "lucide", "circle-person-arms-spread"], ["sliders", "lucide", "sliders-horizontal"],
  ["database", "lucide", "database"], ["flask", "lucide", "flask-conical"], ["git-branch", "lucide", "git-branch"],
  ["flame", "lucide", "flame"], ["flask-conical", "lucide", "flask-conical"], ["graduation-cap", "lucide", "graduation-cap"],
  ["git-fork", "lucide", "git-fork"], ["git-merge", "lucide", "git-merge"], ["braces", "lucide", "braces"],
  ["binary", "lucide", "binary"], ["folder-git", "lucide", "folder-git"], ["container", "lucide", "container"],
  ["circuit-board", "lucide", "circuit-board"], ["webhook", "lucide", "webhook"], ["workflow", "lucide", "workflow"],
  ["atom", "lucide", "atom"], ["microscope", "lucide", "microscope"], ["brain", "lucide", "brain"],
  ["orbit", "lucide", "orbit"], ["waves", "lucide", "waves-horizontal"], ["sprout", "lucide", "sprout"],
  ["cat", "lucide", "cat"], ["dog", "lucide", "dog"], ["fish", "lucide", "fish"],
  ["puzzle", "lucide", "puzzle"], ["dices", "lucide", "dices"], ["ghost", "lucide", "ghost"],
  ["bot", "lucide", "bot"], ["magnet", "lucide", "magnet"], ["guitar", "lucide", "guitar"],
  ["clapperboard", "lucide", "clapperboard"], ["aperture", "lucide", "aperture"], ["castle", "lucide", "castle"],
  ["git-pull-request", "lucide", "git-pull-request"], ["folder-open", "lucide", "folder-open"], ["send", "lucide", "send"],
  ["menu-lines", "lucide", "menu"],
];

export const ICON_SPECS: Record<string, IconSpec> = Object.fromEntries(
  RAW_SPECS.map(([key, source, icon, opts]) => [key, opts ? { source, icon, ...opts } : { source, icon }]),
);

export const RAYCAST_ICON_KEYS: readonly string[] = RAW_SPECS.filter(([, source]) => source === "raycast").map(([key]) => key);
export const LUCIDE_FALLBACK_KEYS: readonly string[] = RAW_SPECS.filter(([, source]) => source === "lucide").map(([key]) => key);

export const ALL_SF_SYMBOLS: readonly string[] = [
  "desktopcomputer",
  "cup.and.saucer.fill",
  "gearshape.fill",
  "chevron.backward",
  "chevron.forward",
];

export function isKnownIcon(name: string): boolean {
  return Object.hasOwn(ICON_SPECS, name);
}

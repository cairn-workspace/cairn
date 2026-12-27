export interface IconSpec {
  sfSymbol: string;
  lucide: string;
  filled?: boolean;
}

const RAW_SPECS: ReadonlyArray<readonly [string, string, string, boolean?]> = [
  ["clear", "xmark.circle.fill", "circle-x"], ["back", "chevron.left", "chevron-left"], ["forward", "chevron.right", "chevron-right"],
  ["bar-chart", "chart.bar", "chart-bar"], ["chart-column", "chart.bar", "chart-column"], ["sidebar-left", "sidebar.left", "panel-left"],
  ["panel-right", "sidebar.right", "panel-right"], ["search", "magnifyingglass", "search"], ["chevron-down", "chevron.down", "chevron-down"],
  ["chevron-right", "chevron.right", "chevron-right"], ["chevron-up", "chevron.up", "chevron-up"], ["chevron-left", "chevron.left", "chevron-left"],
  ["chevrons-up-down", "chevron.up.chevron.down", "chevrons-up-down"], ["folder", "folder", "folder"], ["layers", "square.3.layers.3d", "layers"],
  ["monitor", "desktopcomputer", "monitor"], ["settings", "gearshape", "settings"], ["plus", "plus", "plus"],
  ["minus", "minus", "minus"], ["arrow-up", "arrow.up", "arrow-up"], ["arrow-left", "arrow.left", "arrow-left"],
  ["maximize", "arrow.up.left.and.arrow.down.right", "maximize"], ["minimize", "arrow.down.right.and.arrow.up.left", "minimize"], ["check", "checkmark", "check"],
  ["close", "xmark", "x"], ["sparkles", "sparkles", "sparkles"], ["terminal", "terminal", "terminal"],
  ["plug", "powerplug", "plug"], ["message", "bubble.left", "message-square"], ["help", "questionmark.circle", "circle-question-mark"],
  ["check-circle", "checkmark.circle", "circle-check"], ["x-circle", "xmark.circle", "circle-x"], ["minus-circle", "minus.circle", "circle-minus"],
  ["hourglass", "hourglass", "hourglass"], ["globe", "globe", "globe"], ["key", "key", "key"],
  ["user", "person", "user"], ["shield", "shield", "shield"], ["shield-check", "checkmark.shield", "shield-check"],
  ["eye", "eye", "eye"], ["eye-off", "eye.slash", "eye-off"], ["bell", "bell", "bell"],
  ["box", "shippingbox", "box"], ["package", "shippingbox", "package"], ["cloud", "cloud", "cloud"],
  ["coffee", "cup.and.saucer", "coffee"], ["compass", "safari", "compass"], ["code", "chevron.left.forwardslash.chevron.right", "code"],
  ["rocket", "paperplane", "rocket"], ["zap", "bolt", "zap"], ["book-open", "book", "book-open"],
  ["hash", "number", "hash"], ["star", "star", "star"], ["star-fill", "star.fill", "star", true],
  ["heart", "heart", "heart"], ["cpu", "cpu", "cpu"], ["wrench", "wrench.and.screwdriver", "wrench"],
  ["copy", "doc.on.doc", "copy"], ["quote", "text.quote", "quote"], ["paperclip", "paperclip", "paperclip"],
  ["image", "photo", "image"], ["file", "doc", "file"], ["trash", "trash", "trash"],
  ["trash-2", "trash", "trash"], ["log-out", "rectangle.portrait.and.arrow.right", "log-out"], ["download", "arrow.down.circle", "download"],
  ["calendar", "calendar", "calendar"], ["external-link", "arrow.up.right.square", "external-link"], ["lock", "lock", "lock"],
  ["play", "play", "play"], ["pause", "pause", "pause"], ["grid", "square.grid.2x2", "layout-grid"],
  ["leaf", "leaf", "leaf"], ["mountain", "mountain.2", "mountain"], ["smartphone", "iphone", "smartphone"],
  ["pen-tool", "pencil.tip", "pen-tool"], ["bug", "ladybug", "bug"], ["music", "music.note", "eighth-notes"],
  ["camera", "camera", "camera"], ["map", "map", "map"], ["hard-drive", "internaldrive", "hard-drive"],
  ["keyboard", "keyboard", "keyboard"], ["rss", "dot.radiowaves.up.forward", "rss"], ["gauge", "gauge.with.needle", "gauge"],
  ["dna", "allergens", "dna"], ["droplet", "drop", "droplet"], ["wind", "wind", "wind"],
  ["snowflake", "snowflake", "snowflake"], ["sun", "sun.max", "sun"], ["moon", "moon", "moon"],
  ["tree-pine", "tree", "tree-pine"], ["bird", "bird", "bird"], ["anchor", "anchor.circle", "anchor"],
  ["sailboat", "sailboat", "sailboat"], ["plane", "airplane", "plane"], ["car", "car", "car"],
  ["bike", "bicycle", "person-cycling"], ["map-pin", "mappin", "map-pin"], ["flag", "flag", "flag"],
  ["trophy", "trophy", "trophy"], ["medal", "medal", "medal"], ["target", "target", "target"],
  ["lightbulb", "lightbulb", "lightbulb"], ["gamepad-2", "gamecontroller", "gamepad-2"], ["umbrella", "umbrella", "umbrella"],
  ["film", "film", "film"], ["headphones", "headphones", "headphones"], ["microphone", "mic", "mic"],
  ["microphone-off", "mic.slash", "mic-off"], ["clock", "clock", "clock"], ["list-filter", "line.3.horizontal.decrease", "list-filter"],
  ["filter", "line.3.horizontal.decrease", "list-filter"], ["ellipsis-vertical", "ellipsis", "ellipsis-vertical"], ["list-checks", "checklist", "list-checks"],
  ["eraser", "eraser", "eraser"], ["info", "info.circle", "info"], ["mail", "envelope", "mail"],
  ["activity", "waveform.path.ecg", "activity"], ["link", "link", "link"], ["refresh", "arrow.clockwise", "refresh-cw"],
  ["refresh-cw", "arrow.clockwise", "refresh-cw"], ["compose", "square.and.pencil", "square-pen"], ["network", "network", "network"],
  ["memory-stick", "memorychip", "memory-stick"], ["palette", "paintpalette", "palette"], ["file-text", "doc.text", "file-text"],
  ["laptop", "laptopcomputer", "laptop"], ["server", "server.rack", "server"], ["command", "command", "command"],
  ["shift", "shift", "arrow-big-up"], ["control", "control", "chevron-up"], ["option", "option", "option"],
  ["arrow-down", "arrow.down", "arrow-down"], ["return", "return", "corner-down-left"], ["pointer", "cursorarrow", "mouse-pointer-2"],
  ["accessibility", "accessibility", "circle-person-arms-spread"], ["sliders", "slider.horizontal.3", "sliders-horizontal"], ["database", "cylinder.split.1x2", "database"],
  ["flask", "flask", "flask-conical"], ["git-branch", "arrow.triangle.branch", "git-branch"], ["flame", "flame", "flame"],
  ["share", "square.and.arrow.up", "share"], ["flask-conical", "flask", "flask-conical"], ["graduation-cap", "graduationcap", "graduation-cap"],
  ["git-fork", "tuningfork", "git-fork"], ["git-merge", "arrow.triangle.merge", "git-merge"], ["braces", "curlybraces", "braces"],
  ["binary", "01.square", "binary"], ["file-code", "doc.plaintext", "file-code"], ["folder-git", "folder.badge.gearshape", "folder-git"],
  ["container", "cube.box", "container"], ["circuit-board", "cpu", "circuit-board"], ["webhook", "point.3.connected.trianglepath.dotted", "webhook"],
  ["workflow", "arrow.triangle.swap", "workflow"], ["atom", "atom", "atom"], ["microscope", "magnifyingglass.circle", "microscope"],
  ["brain", "brain", "brain"], ["orbit", "globe.americas", "orbit"], ["waves", "water.waves", "waves-horizontal"],
  ["sprout", "leaf.arrow.triangle.circlepath", "sprout"], ["cat", "cat", "cat"], ["dog", "dog", "dog"],
  ["fish", "fish", "fish"], ["puzzle", "puzzlepiece", "puzzle"], ["dices", "dice", "dices"],
  ["ghost", "theatermasks", "ghost"], ["bot", "cpu", "bot"], ["magnet", "bolt.circle", "magnet"],
  ["guitar", "guitars", "guitar"], ["clapperboard", "clapperboard", "clapperboard"], ["aperture", "camera.aperture", "aperture"],
  ["castle", "building.columns", "castle"], ["git-pull-request", "arrow.triangle.pull", "git-pull-request"], ["folder-open", "folder.fill", "folder-open"],
  ["send", "paperplane", "send"], ["plus-20", "plus", "plus"], ["menu-lines", "line.3.horizontal", "menu"],
];

export const ICON_SPECS: Record<string, IconSpec> = Object.fromEntries(
  RAW_SPECS.map(([key, sfSymbol, lucide, filled]) => [key, filled ? { sfSymbol, lucide, filled } : { sfSymbol, lucide }]),
);

const EXTRA_SYSTEM_SYMBOLS = [
  "cup.and.saucer.fill",
  "gearshape.fill",
  "chevron.backward",
  "chevron.forward",
] as const;

export const ALL_SF_SYMBOLS: readonly string[] = Array.from(
  new Set([
    ...RAW_SPECS.map(([, sfSymbol]) => sfSymbol),
    ...EXTRA_SYSTEM_SYMBOLS,
  ]),
);

export function isKnownIcon(name: string): boolean {
  return Object.hasOwn(ICON_SPECS, name);
}

export function sfSymbolFor(name: string): string {
  return (ICON_SPECS[name] ?? ICON_SPECS.folder!).sfSymbol;
}

export function lucideNameFor(name: string): string {
  return (ICON_SPECS[name] ?? ICON_SPECS.folder!).lucide;
}

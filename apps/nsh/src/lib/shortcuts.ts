import { type I18nKey, t } from "../i18n";

export type ShortcutGroupId = "nav" | "chat" | "panels" | "window";

export interface ShortcutSpec {
  readonly id: ShortcutId;
  readonly binding?: string;
  readonly keys: readonly string[];
  readonly labelKey: I18nKey;
  readonly group: ShortcutGroupId;
}

export const SHORTCUTS = {
  globalSearch: { id: "globalSearch", binding: "mod+k", keys: ["⌘", "K"], labelKey: "shortcuts.nav.search", group: "nav" },
  findInChat: { id: "findInChat", binding: "mod+f", keys: ["⌘", "F"], labelKey: "shortcuts.nav.find", group: "nav" },
  nextMatch: { id: "nextMatch", binding: "mod+g", keys: ["⌘", "G"], labelKey: "shortcuts.nav.nextMatch", group: "nav" },
  prevMatch: { id: "prevMatch", binding: "mod+shift+g", keys: ["⇧", "⌘", "G"], labelKey: "shortcuts.nav.prevMatch", group: "nav" },
  newChat: { id: "newChat", binding: "mod+n", keys: ["⌘", "N"], labelKey: "shortcuts.nav.newChat", group: "nav" },
  focusComposer: { id: "focusComposer", binding: "mod+l", keys: ["⌘", "L"], labelKey: "shortcuts.nav.focusComposer", group: "nav" },
  prevTask: { id: "prevTask", binding: "mod+alt+up", keys: ["⌥", "⌘", "↑"], labelKey: "shortcuts.nav.prevTask", group: "nav" },
  nextTask: { id: "nextTask", binding: "mod+alt+down", keys: ["⌥", "⌘", "↓"], labelKey: "shortcuts.nav.nextTask", group: "nav" },
  renameTask: { id: "renameTask", binding: "mod+alt+r", keys: ["⌥", "⌘", "R"], labelKey: "shortcuts.nav.renameTask", group: "nav" },
  goBack: { id: "goBack", binding: "mod+[", keys: ["⌘", "["], labelKey: "shortcuts.nav.back", group: "nav" },
  goForward: { id: "goForward", binding: "mod+]", keys: ["⌘", "]"], labelKey: "shortcuts.nav.forward", group: "nav" },
  openSettings: { id: "openSettings", binding: "mod+,", keys: ["⌘", ","], labelKey: "shortcuts.nav.settings", group: "nav" },
  shortcutsHelp: { id: "shortcutsHelp", binding: "mod+/", keys: ["⌘", "/"], labelKey: "shortcuts.nav.help", group: "nav" },
  sendMessage: { id: "sendMessage", keys: ["↵"], labelKey: "shortcuts.chat.send", group: "chat" },
  queueMessage: { id: "queueMessage", keys: ["⌘", "↵"], labelKey: "shortcuts.chat.queue", group: "chat" },
  copyReply: { id: "copyReply", binding: "mod+shift+c", keys: ["⇧", "⌘", "C"], labelKey: "shortcuts.chat.copyReply", group: "chat" },
  attachFiles: { id: "attachFiles", binding: "mod+shift+k", keys: ["⇧", "⌘", "K"], labelKey: "shortcuts.chat.attach", group: "chat" },
  voiceInput: { id: "voiceInput", binding: "mod+shift+d", keys: ["⇧", "⌘", "D"], labelKey: "shortcuts.chat.voice", group: "chat" },
  switchModel: { id: "switchModel", binding: "mod+shift+m", keys: ["⇧", "⌘", "M"], labelKey: "shortcuts.chat.model", group: "chat" },
  trayPanel: { id: "trayPanel", binding: "mod+shift+s", keys: ["⇧", "⌘", "S"], labelKey: "shortcuts.chat.tray", group: "chat" },
  toggleSidebar: { id: "toggleSidebar", binding: "mod+\\", keys: ["⌘", "\\"], labelKey: "shortcuts.panels.sidebar", group: "panels" },
  toggleRightPanel: { id: "toggleRightPanel", binding: "mod+.", keys: ["⌘", "."], labelKey: "shortcuts.panels.right", group: "panels" },
  toggleRightExpand: { id: "toggleRightExpand", binding: "mod+shift+.", keys: ["⇧", "⌘", "."], labelKey: "shortcuts.panels.expandRight", group: "panels" },
  toggleStageTail: { id: "toggleStageTail", binding: "mod+shift+l", keys: ["⇧", "⌘", "L"], labelKey: "shortcuts.panels.stageTail", group: "panels" },
  openRunners: { id: "openRunners", binding: "mod+shift+e", keys: ["⇧", "⌘", "E"], labelKey: "shortcuts.panels.runners", group: "panels" },
  openWorktrees: { id: "openWorktrees", binding: "alt+shift+mod+w", keys: ["⌥", "⇧", "⌘", "W"], labelKey: "shortcuts.panels.worktrees", group: "panels" },
  newRightTab: { id: "newRightTab", binding: "mod+t", keys: ["⌘", "T"], labelKey: "shortcuts.panels.newTab", group: "panels" },
  newBrowserTab: { id: "newBrowserTab", binding: "mod+alt+t", keys: ["⌥", "⌘", "T"], labelKey: "shortcuts.panels.newBrowserTab", group: "panels" },
  reopenRightTab: { id: "reopenRightTab", binding: "mod+shift+t", keys: ["⇧", "⌘", "T"], labelKey: "shortcuts.panels.reopenTab", group: "panels" },
  searchTabs: { id: "searchTabs", binding: "mod+shift+a", keys: ["⇧", "⌘", "A"], labelKey: "shortcuts.panels.searchTabs", group: "panels" },
  closeTab: { id: "closeTab", binding: "mod+w", keys: ["⌘", "W"], labelKey: "shortcuts.panels.close", group: "panels" },
  tabTasks: { id: "tabTasks", binding: "alt+shift+mod+t", keys: ["⌥", "⇧", "⌘", "T"], labelKey: "shortcuts.panels.tasks", group: "panels" },
  tabOutputs: { id: "tabOutputs", binding: "alt+shift+mod+o", keys: ["⌥", "⇧", "⌘", "O"], labelKey: "shortcuts.panels.outputs", group: "panels" },
  tabComputers: { id: "tabComputers", binding: "alt+shift+mod+c", keys: ["⌥", "⇧", "⌘", "C"], labelKey: "shortcuts.panels.computers", group: "panels" },
  tabMemory: { id: "tabMemory", binding: "alt+shift+mod+m", keys: ["⌥", "⇧", "⌘", "M"], labelKey: "shortcuts.panels.memory", group: "panels" },
  tabTerminal: { id: "tabTerminal", binding: "ctrl+shift+`", keys: ["⌃", "⇧", "`"], labelKey: "shortcuts.panels.terminal", group: "panels" },
  zoomIn: { id: "zoomIn", binding: "mod+plus", keys: ["⌘", "+"], labelKey: "shortcuts.window.zoomIn", group: "window" },
  zoomOut: { id: "zoomOut", binding: "mod+minus", keys: ["⌘", "−"], labelKey: "shortcuts.window.zoomOut", group: "window" },
  zoomReset: { id: "zoomReset", binding: "mod+0", keys: ["⌘", "0"], labelKey: "shortcuts.window.zoomReset", group: "window" },
  restartUpdate: { id: "restartUpdate", binding: "mod+r", keys: ["⌘", "R"], labelKey: "shortcuts.window.restartUpdate", group: "window" },
} as const satisfies Record<string, { id: string; binding?: string; keys: readonly string[]; labelKey: I18nKey; group: ShortcutGroupId }>;

export type ShortcutId = keyof typeof SHORTCUTS;

const GROUP_TITLES: readonly { id: ShortcutGroupId; titleKey: I18nKey }[] = [
  { id: "nav", titleKey: "shortcuts.group.nav" },
  { id: "chat", titleKey: "shortcuts.group.chat" },
  { id: "panels", titleKey: "shortcuts.group.panels" },
  { id: "window", titleKey: "shortcuts.group.window" },
];

export type ShortcutRow = { readonly keys: readonly string[]; readonly labelKey: I18nKey; readonly label: string };
export type ShortcutGroup = { readonly titleKey: I18nKey; readonly title: string; readonly items: readonly ShortcutRow[] };

const SPECS_BY_GROUP = new Map<ShortcutGroupId, ShortcutSpec[]>();
for (const spec of Object.values(SHORTCUTS) as readonly ShortcutSpec[]) {
  const list = SPECS_BY_GROUP.get(spec.group) ?? [];
  list.push(spec);
  SPECS_BY_GROUP.set(spec.group, list);
}

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = GROUP_TITLES.map(({ id, titleKey }) => ({
  titleKey,
  get title() {
    return t(titleKey);
  },
  items: (SPECS_BY_GROUP.get(id) ?? []).map((spec) => ({
    keys: spec.keys,
    labelKey: spec.labelKey,
    get label() {
      return t(spec.labelKey);
    },
  })),
}));

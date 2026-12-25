import type { SettingsSectionId } from "../api/types";
import { t } from "../i18n";
import type { BadgeGlyph } from "../ui/badge-glyphs";

export type SettingsNavItem = {
  id: SettingsSectionId;
  label: string;
  icon: BadgeGlyph;
};

export const PRIMARY_NAV_ITEMS: readonly SettingsNavItem[] = [
  { id: "general", get label() { return t("settings.nav.general"); }, icon: "settings" },
  { id: "projects", get label() { return t("settings.nav.projects"); }, icon: "folder" },
  { id: "models", get label() { return t("settings.nav.models"); }, icon: "models" },
  { id: "machines", get label() { return t("settings.nav.machines"); }, icon: "monitor" },
  { id: "apps", get label() { return t("settings.nav.apps"); }, icon: "plug" },
  { id: "skills", get label() { return t("settings.nav.skills"); }, icon: "layers" },
  { id: "usage", get label() { return t("settings.nav.usage"); }, icon: "bar-chart" },
];

export const ADVANCED_NAV_ITEMS: readonly SettingsNavItem[] = [
  { id: "web-search", get label() { return t("settings.nav.webSearch"); }, icon: "search" },
  { id: "im", get label() { return t("settings.nav.im"); }, icon: "message" },
  { id: "remote", get label() { return t("settings.nav.remote"); }, icon: "globe" },
  { id: "secrets", get label() { return t("settings.nav.secrets"); }, icon: "key" },
  { id: "voice", get label() { return t("settings.nav.voice"); }, icon: "microphone" },
  { id: "automations", get label() { return t("settings.nav.automations"); }, icon: "clock" },
  { id: "tracing", get label() { return t("settings.nav.tracing"); }, icon: "route" },
  { id: "git", label: "Git", icon: "git-branch" },
];

export const ALL_SETTINGS_NAV_ITEMS: readonly SettingsNavItem[] = [
  ...PRIMARY_NAV_ITEMS,
  ...ADVANCED_NAV_ITEMS,
];

const ADVANCED_SECTION_SET: ReadonlySet<SettingsSectionId> = new Set(
  ADVANCED_NAV_ITEMS.map((item) => item.id),
);

export function isAdvancedSettingsSection(id: SettingsSectionId): boolean {
  return ADVANCED_SECTION_SET.has(id);
}

export function shouldShowAdvancedSettings(args: {
  expanded: boolean;
  activeSection: SettingsSectionId;
  query: string;
}): boolean {
  return args.expanded || args.query.trim().length > 0 || isAdvancedSettingsSection(args.activeSection);
}

function keywordsBySection(): Partial<Record<SettingsSectionId, string>> {
  return {
    general: t("settings.keywords.general"),
    projects: t("settings.keywords.projects"),
    usage: t("settings.keywords.usage"),
    models: t("settings.keywords.models"),
    machines: t("settings.keywords.machines"),
    voice: t("settings.keywords.voice"),
    automations: t("settings.keywords.automations"),
    skills: t("settings.keywords.skills"),
    git: t("settings.keywords.git"),
    apps: t("settings.keywords.apps"),
    "web-search": t("settings.keywords.webSearch"),
    tracing: t("settings.keywords.tracing"),
    im: t("settings.keywords.im"),
    remote: t("settings.keywords.remote"),
    secrets: t("settings.keywords.secrets"),
  };
}

export function filterSettingsNavItems(
  items: readonly SettingsNavItem[],
  query: string,
  groupTitle = "",
): SettingsNavItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  const keywords = keywordsBySection();
  return items.filter((item) =>
    `${item.label} ${groupTitle} ${keywords[item.id] ?? ""}`.toLowerCase().includes(q),
  );
}

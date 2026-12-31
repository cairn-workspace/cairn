import type { SettingsSectionId } from "../api/types";
import { t } from "../i18n";
import type { BadgeGlyph } from "../ui/badge-glyphs";

export type SettingsNavItem = {
  id: SettingsSectionId;
  label: string;
  icon: BadgeGlyph;
};

export type AdvancedNavItem = SettingsNavItem & { detail: string };

export const ADVANCED_NAV_ITEM: SettingsNavItem = {
  id: "advanced",
  get label() { return t("settings.group.advanced"); },
  icon: "sliders",
};

export const PRIMARY_NAV_ITEMS: readonly SettingsNavItem[] = [
  { id: "general", get label() { return t("settings.nav.general"); }, icon: "settings" },
  { id: "machines", get label() { return t("settings.nav.machines"); }, icon: "monitor" },
  { id: "projects", get label() { return t("settings.nav.projects"); }, icon: "folder" },
  { id: "models", get label() { return t("settings.nav.models"); }, icon: "models" },
  { id: "apps", get label() { return t("settings.nav.apps"); }, icon: "plug" },
  { id: "usage", get label() { return t("settings.nav.usage"); }, icon: "bar-chart" },
];

export const ADVANCED_NAV_ITEMS: readonly AdvancedNavItem[] = [
  { id: "automations", get label() { return t("settings.nav.automations"); }, icon: "clock", get detail() { return t("settings.detail.automations"); } },
  { id: "skills", get label() { return t("settings.nav.skills"); }, icon: "layers", get detail() { return t("settings.detail.skills"); } },
  { id: "web-search", get label() { return t("settings.nav.webSearch"); }, icon: "search", get detail() { return t("settings.detail.webSearch"); } },
  { id: "im", get label() { return t("settings.nav.im"); }, icon: "message", get detail() { return t("settings.detail.im"); } },
  { id: "secrets", get label() { return t("settings.nav.secrets"); }, icon: "key", get detail() { return t("settings.detail.secrets"); } },
  { id: "voice", get label() { return t("settings.nav.voice"); }, icon: "microphone", get detail() { return t("settings.detail.voice"); } },
  { id: "tracing", get label() { return t("settings.nav.tracing"); }, icon: "route", get detail() { return t("settings.detail.tracing"); } },
  { id: "git", label: "Git", icon: "git-branch", get detail() { return t("settings.detail.git"); } },
];

export const ALL_SETTINGS_NAV_ITEMS: readonly SettingsNavItem[] = [
  ...PRIMARY_NAV_ITEMS,
  ADVANCED_NAV_ITEM,
  ...ADVANCED_NAV_ITEMS,
];

const KNOWN_SETTINGS_SECTIONS: ReadonlySet<SettingsSectionId> = new Set(
  ALL_SETTINGS_NAV_ITEMS.map((item) => item.id),
);

const ADVANCED_SECTION_SET: ReadonlySet<SettingsSectionId> = new Set(
  ADVANCED_NAV_ITEMS.map((item) => item.id),
);

export function normalizeSettingsSectionId(raw: string | null | undefined): SettingsSectionId {
  if (raw === "account") return "usage";
  if (raw === "remote") return "machines";
  if (raw && KNOWN_SETTINGS_SECTIONS.has(raw as SettingsSectionId)) return raw as SettingsSectionId;
  return "general";
}

export function isAdvancedSettingsSection(id: SettingsSectionId): boolean {
  return ADVANCED_SECTION_SET.has(id);
}

function keywordsBySection(): Partial<Record<SettingsSectionId, string>> {
  return {
    general: t("settings.keywords.general"),
    projects: t("settings.keywords.projects"),
    usage: t("settings.keywords.usage"),
    models: t("settings.keywords.models"),
    machines: `${t("settings.keywords.machines")} ${t("settings.keywords.remote")}`,
    voice: t("settings.keywords.voice"),
    automations: t("settings.keywords.automations"),
    skills: t("settings.keywords.skills"),
    git: t("settings.keywords.git"),
    apps: t("settings.keywords.apps"),
    "web-search": t("settings.keywords.webSearch"),
    tracing: t("settings.keywords.tracing"),
    im: t("settings.keywords.im"),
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

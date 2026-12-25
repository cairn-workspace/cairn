import { describe, expect, test } from "nsh/test";
import {
  ADVANCED_NAV_ITEMS,
  ALL_SETTINGS_NAV_ITEMS,
  PRIMARY_NAV_ITEMS,
  filterSettingsNavItems,
  isAdvancedSettingsSection,
  shouldShowAdvancedSettings,
} from "../src/lib/settings-nav";

describe("settings-nav grouping", () => {
  test("splits 15 settings pages into 7 primary and 8 advanced sections", () => {
    expect(PRIMARY_NAV_ITEMS.map((item) => item.id)).toEqual([
      "general",
      "projects",
      "models",
      "machines",
      "apps",
      "skills",
      "usage",
    ]);
    expect(ADVANCED_NAV_ITEMS.map((item) => item.id)).toEqual([
      "web-search",
      "im",
      "remote",
      "secrets",
      "voice",
      "automations",
      "tracing",
      "git",
    ]);
    expect(ALL_SETTINGS_NAV_ITEMS).toHaveLength(15);
  });

  test("identifies advanced sections accurately", () => {
    expect(isAdvancedSettingsSection("general")).toBe(false);
    expect(isAdvancedSettingsSection("usage")).toBe(false);
    expect(isAdvancedSettingsSection("web-search")).toBe(true);
    expect(isAdvancedSettingsSection("secrets")).toBe(true);
    expect(isAdvancedSettingsSection("git")).toBe(true);
  });

  test("keeps advanced collapsed by default and auto-expands for active advanced section or search", () => {
    expect(shouldShowAdvancedSettings({ expanded: false, activeSection: "general", query: "" })).toBe(false);
    expect(shouldShowAdvancedSettings({ expanded: true, activeSection: "general", query: "" })).toBe(true);
    expect(shouldShowAdvancedSettings({ expanded: false, activeSection: "remote", query: "" })).toBe(true);
    expect(shouldShowAdvancedSettings({ expanded: false, activeSection: "general", query: "git" })).toBe(true);
    expect(shouldShowAdvancedSettings({ expanded: false, activeSection: "general", query: "   " })).toBe(false);
  });

  test("filters advanced items by label, group title, and keywords", () => {
    const byKeyword = filterSettingsNavItems(ADVANCED_NAV_ITEMS, "远程访问", "Advanced");
    expect(byKeyword.map((item) => item.id)).toContain("remote");
    const byGroup = filterSettingsNavItems(ADVANCED_NAV_ITEMS, "advanced", "Advanced");
    expect(byGroup).toHaveLength(8);
  });
});

import { describe, expect, test } from "nsh/test";
import {
  ADVANCED_NAV_ITEM,
  ADVANCED_NAV_ITEMS,
  ALL_SETTINGS_NAV_ITEMS,
  PRIMARY_NAV_ITEMS,
  filterSettingsNavItems,
  isAdvancedSettingsSection,
} from "../src/lib/settings-nav";

describe("settings-nav grouping", () => {
  test("splits the settings pages into 7 primary, Advanced itself and 9 advanced pages", () => {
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
      "agent-tools",
      "git",
    ]);
    expect(ALL_SETTINGS_NAV_ITEMS).toHaveLength(17);
  });

  test("identifies advanced sections accurately", () => {
    expect(isAdvancedSettingsSection("general")).toBe(false);
    expect(isAdvancedSettingsSection("usage")).toBe(false);
    expect(isAdvancedSettingsSection("web-search")).toBe(true);
    expect(isAdvancedSettingsSection("secrets")).toBe(true);
    expect(isAdvancedSettingsSection("agent-tools")).toBe(true);
    expect(isAdvancedSettingsSection("git")).toBe(true);
  });

  test("every advanced page is reached from one sidebar item and says what it is for", () => {
    expect(ALL_SETTINGS_NAV_ITEMS).toContain(ADVANCED_NAV_ITEM);
    expect(isAdvancedSettingsSection("advanced")).toBe(false);
    for (const item of ADVANCED_NAV_ITEMS) expect(item.detail.length > 0).toBe(true);
  });

  test("filters advanced items by label, group title, and keywords", () => {
    const byKeyword = filterSettingsNavItems(ADVANCED_NAV_ITEMS, "远程访问", "Advanced");
    expect(byKeyword.map((item) => item.id)).toContain("remote");
    const byGroup = filterSettingsNavItems(ADVANCED_NAV_ITEMS, "advanced", "Advanced");
    expect(byGroup).toHaveLength(9);
  });
});

import { describe, expect, test } from "nsh/test";
import {
  ADVANCED_NAV_ITEM,
  ADVANCED_NAV_ITEMS,
  ALL_SETTINGS_NAV_ITEMS,
  PRIMARY_NAV_ITEMS,
  filterSettingsNavItems,
  isAdvancedSettingsSection,
  normalizeSettingsSectionId,
} from "../src/lib/settings-nav";

describe("settings-nav grouping", () => {
  test("consolidates settings into 6 primary (unifying remote into machines), Advanced itself and 8 advanced pages", () => {
    expect(PRIMARY_NAV_ITEMS.map((item) => item.id)).toEqual([
      "general",
      "machines",
      "projects",
      "models",
      "apps",
      "usage",
    ]);
    expect(ADVANCED_NAV_ITEMS.map((item) => item.id)).toEqual([
      "automations",
      "skills",
      "web-search",
      "im",
      "secrets",
      "voice",
      "tracing",
      "git",
    ]);
    expect(ALL_SETTINGS_NAV_ITEMS).toHaveLength(15);
    expect(ALL_SETTINGS_NAV_ITEMS.map((item) => item.id)).not.toContain("remote");
  });

  test("normalizes legacy section ids to their canonical unified section", () => {
    expect(normalizeSettingsSectionId("remote")).toBe("machines");
    expect(normalizeSettingsSectionId("account")).toBe("usage");
    expect(normalizeSettingsSectionId("machines")).toBe("machines");
    expect(normalizeSettingsSectionId("unknown-section")).toBe("general");
    expect(normalizeSettingsSectionId(null)).toBe("general");
  });

  test("identifies advanced sections accurately", () => {
    expect(isAdvancedSettingsSection("general")).toBe(false);
    expect(isAdvancedSettingsSection("machines")).toBe(false);
    expect(isAdvancedSettingsSection("usage")).toBe(false);
    expect(isAdvancedSettingsSection("automations")).toBe(true);
    expect(isAdvancedSettingsSection("skills")).toBe(true);
    expect(isAdvancedSettingsSection("web-search")).toBe(true);
    expect(isAdvancedSettingsSection("secrets")).toBe(true);
    expect(isAdvancedSettingsSection("git")).toBe(true);
  });

  test("every advanced page is reached from one sidebar item and says what it is for", () => {
    expect(ALL_SETTINGS_NAV_ITEMS).toContain(ADVANCED_NAV_ITEM);
    expect(isAdvancedSettingsSection("advanced")).toBe(false);
    for (const item of ADVANCED_NAV_ITEMS) expect(item.detail.length > 0).toBe(true);
  });

  test("filters primary and advanced items by label, group title, and unified keywords", () => {
    const byRemoteKeyword = filterSettingsNavItems(PRIMARY_NAV_ITEMS, "远程访问");
    expect(byRemoteKeyword.map((item) => item.id)).toContain("machines");
    const byMigrateKeyword = filterSettingsNavItems(PRIMARY_NAV_ITEMS, "migration");
    expect(byMigrateKeyword.map((item) => item.id)).toContain("machines");
    const byGroup = filterSettingsNavItems(ADVANCED_NAV_ITEMS, "advanced", "Advanced");
    expect(byGroup).toHaveLength(8);
    const byAutoKeyword = filterSettingsNavItems(ADVANCED_NAV_ITEMS, "cron");
    expect(byAutoKeyword.map((item) => item.id)).toContain("automations");
  });
});

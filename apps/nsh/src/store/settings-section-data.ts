import type { SettingsSectionId } from "../api/types";
import { loadDailyUsage, loadSchedules, loadServerAccounts, loadSettingsSection, refreshBootstrapQuiet } from "./app-store";
import { loadTracing } from "./tracing";
import { loadWebSearch } from "./web-search";

export function loadDataForSection(id: SettingsSectionId) {
  if (id === "usage" || id === "account") {
    void loadDailyUsage();
  } else if (id === "automations") {
    void loadSchedules();
  } else if (id === "models") {
    void loadServerAccounts();
    void refreshBootstrapQuiet();
  } else if (id === "git") {
    void refreshBootstrapQuiet();
  } else if (id === "web-search") {
    void loadWebSearch();
  } else if (id === "tracing") {
    void loadTracing();
  } else if (id === "machines" || id === "remote") {
    void loadSettingsSection("remote");
  } else if (id === "apps" || id === "secrets" || id === "im") {
    void loadSettingsSection(id);
  }
}

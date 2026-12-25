import { enUSAccounts } from "./en-US/accounts";
import { enUSApps } from "./en-US/apps";
import { enUSConversation } from "./en-US/conversation";
import { enUSCore } from "./en-US/core";
import { enUSMachines } from "./en-US/machines";
import { enUSMobile } from "./en-US/mobile";
import { enUSOnboarding } from "./en-US/onboarding";
import { enUSProjects } from "./en-US/projects";
import { enUSProjectsDetail } from "./en-US/projects-detail";
import { enUSProviders } from "./en-US/providers";
import { enUSSettings } from "./en-US/settings";
import { enUSSidebarPanel } from "./en-US/sidebar-panel";
import { enUSUsageVoice } from "./en-US/usage-voice";
import type { I18nKey } from "./zh-CN";

export const enUS: Record<I18nKey, string> = {
  ...enUSCore,
  ...enUSMobile,
  ...enUSMachines,
  ...enUSAccounts,
  ...enUSApps,
  ...enUSProjects,
  ...enUSProjectsDetail,
  ...enUSConversation,
  ...enUSOnboarding,
  ...enUSProviders,
  ...enUSSettings,
  ...enUSSidebarPanel,
  ...enUSUsageVoice,
};

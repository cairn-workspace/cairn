import { enUSAccounts } from "./en-US/accounts";
import { enUSApiStoreA } from "./en-US/api-store-a";
import { enUSApiStoreB } from "./en-US/api-store-b";
import { enUSApps } from "./en-US/apps";
import { enUSConversation } from "./en-US/conversation";
import { enUSCore } from "./en-US/core";
import { enUSLibCadenceFormat } from "./en-US/lib-cadence-format";
import { enUSLibDevicesMcp } from "./en-US/lib-devices-mcp";
import { enUSLibSearchVoice } from "./en-US/lib-search-voice";
import { enUSLibWorkspace } from "./en-US/lib-workspace";
import { enUSMachines } from "./en-US/machines";
import { enUSMachinesSection } from "./en-US/machines-section";
import { enUSMenubar } from "./en-US/menubar";
import { enUSMobile } from "./en-US/mobile";
import { enUSOnboarding } from "./en-US/onboarding";
import { enUSProjects } from "./en-US/projects";
import { enUSProjectsDetail } from "./en-US/projects-detail";
import { enUSProviders } from "./en-US/providers";
import { enUSScene } from "./en-US/scene";
import { enUSSettings } from "./en-US/settings";
import { enUSSidebarPanel } from "./en-US/sidebar-panel";
import { enUSUi } from "./en-US/ui";
import { enUSUsageVoice } from "./en-US/usage-voice";
import type { I18nKey } from "./zh-CN";

export const enUS: Record<I18nKey, string> = {
  ...enUSCore,
  ...enUSScene,
  ...enUSMenubar,
  ...enUSMobile,
  ...enUSMachines,
  ...enUSMachinesSection,
  ...enUSAccounts,
  ...enUSApps,
  ...enUSProjects,
  ...enUSProjectsDetail,
  ...enUSConversation,
  ...enUSOnboarding,
  ...enUSProviders,
  ...enUSSettings,
  ...enUSSidebarPanel,
  ...enUSUi,
  ...enUSUsageVoice,
  ...enUSLibCadenceFormat,
  ...enUSLibDevicesMcp,
  ...enUSLibWorkspace,
  ...enUSLibSearchVoice,
  ...enUSApiStoreA,
  ...enUSApiStoreB,
  "addProvider.loadingMachines": "Checking this device and signed-in accounts…",
  "addProvider.loadingMachinesHint": "Signed-in accounts appear automatically once the local engine starts",
  "addProvider.startLocalRunner": "Start Local Runner",
  "addProvider.startLocalService": "Start This Mac",
  "addProvider.openDevices": "Manage Devices",
};

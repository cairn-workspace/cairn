import { zhCNAccounts } from "./zh-CN/accounts";
import { zhCNApps } from "./zh-CN/apps";
import { zhCNConversation } from "./zh-CN/conversation";
import { zhCNCore } from "./zh-CN/core";
import { zhCNMachines } from "./zh-CN/machines";
import { zhCNMobile } from "./zh-CN/mobile";
import { zhCNOnboarding } from "./zh-CN/onboarding";
import { zhCNProjects } from "./zh-CN/projects";
import { zhCNProjectsDetail } from "./zh-CN/projects-detail";
import { zhCNProviders } from "./zh-CN/providers";
import { zhCNSettings } from "./zh-CN/settings";
import { zhCNSidebarPanel } from "./zh-CN/sidebar-panel";
import { zhCNUsageVoice } from "./zh-CN/usage-voice";

export const zhCN = {
  ...zhCNCore,
  ...zhCNMobile,
  ...zhCNMachines,
  ...zhCNAccounts,
  ...zhCNApps,
  ...zhCNProjects,
  ...zhCNProjectsDetail,
  ...zhCNConversation,
  ...zhCNOnboarding,
  ...zhCNProviders,
  ...zhCNSettings,
  ...zhCNSidebarPanel,
  ...zhCNUsageVoice,
} as const;

export type I18nKey = keyof typeof zhCN;

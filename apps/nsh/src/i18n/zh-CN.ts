import { zhCNAccounts } from "./zh-CN/accounts";
import { zhCNApiStoreA } from "./zh-CN/api-store-a";
import { zhCNApiStoreB } from "./zh-CN/api-store-b";
import { zhCNApps } from "./zh-CN/apps";
import { zhCNConversation } from "./zh-CN/conversation";
import { zhCNCore } from "./zh-CN/core";
import { zhCNLibCadenceFormat } from "./zh-CN/lib-cadence-format";
import { zhCNLibDevicesMcp } from "./zh-CN/lib-devices-mcp";
import { zhCNLibSearchVoice } from "./zh-CN/lib-search-voice";
import { zhCNLibWorkspace } from "./zh-CN/lib-workspace";
import { zhCNMachines } from "./zh-CN/machines";
import { zhCNMachinesSection } from "./zh-CN/machines-section";
import { zhCNMenubar } from "./zh-CN/menubar";
import { zhCNMobile } from "./zh-CN/mobile";
import { zhCNOnboarding } from "./zh-CN/onboarding";
import { zhCNProjects } from "./zh-CN/projects";
import { zhCNProjectsDetail } from "./zh-CN/projects-detail";
import { zhCNProviders } from "./zh-CN/providers";
import { zhCNScene } from "./zh-CN/scene";
import { zhCNSettings } from "./zh-CN/settings";
import { zhCNSidebarPanel } from "./zh-CN/sidebar-panel";
import { zhCNUi } from "./zh-CN/ui";
import { zhCNUsageVoice } from "./zh-CN/usage-voice";

export const zhCN = {
  ...zhCNCore,
  ...zhCNScene,
  ...zhCNMenubar,
  ...zhCNMobile,
  ...zhCNMachines,
  ...zhCNMachinesSection,
  ...zhCNAccounts,
  ...zhCNApps,
  ...zhCNProjects,
  ...zhCNProjectsDetail,
  ...zhCNConversation,
  ...zhCNOnboarding,
  ...zhCNProviders,
  ...zhCNSettings,
  ...zhCNSidebarPanel,
  ...zhCNUi,
  ...zhCNUsageVoice,
  ...zhCNLibCadenceFormat,
  ...zhCNLibDevicesMcp,
  ...zhCNLibWorkspace,
  ...zhCNLibSearchVoice,
  ...zhCNApiStoreA,
  ...zhCNApiStoreB,
  "addProvider.loadingMachines": "正在检测本机设备与登录账号…",
  "addProvider.loadingMachinesHint": "本机引擎启动后会自动显示已登录账号",
  "addProvider.startLocalRunner": "启动本机 Runner",
  "addProvider.startLocalService": "启动本机服务",
  "addProvider.openDevices": "管理设备",
} as const;

export type I18nKey = keyof typeof zhCN;

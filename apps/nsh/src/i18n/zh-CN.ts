import { zhCNAccounts } from "./zh-CN/accounts";
import { zhCNApps } from "./zh-CN/apps";
import { zhCNConversation } from "./zh-CN/conversation";
import { zhCNCore } from "./zh-CN/core";
import { zhCNMachines } from "./zh-CN/machines";
import { zhCNMobile } from "./zh-CN/mobile";
import { zhCNProjects } from "./zh-CN/projects";

export const zhCN = {
  ...zhCNCore,
  ...zhCNMobile,
  ...zhCNMachines,
  ...zhCNAccounts,
  ...zhCNApps,
  ...zhCNProjects,
  ...zhCNConversation,
  "addProvider.loadingMachines": "正在检测本机设备与登录账号…",
  "addProvider.loadingMachinesHint": "本机引擎启动后会自动显示已登录账号",
  "addProvider.startLocalRunner": "启动本机 Runner",
  "addProvider.startLocalService": "启动本机服务",
  "addProvider.openDevices": "管理设备",
} as const;

export type I18nKey = keyof typeof zhCN;

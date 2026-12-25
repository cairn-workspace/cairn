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
} as const;

export type I18nKey = keyof typeof zhCN;

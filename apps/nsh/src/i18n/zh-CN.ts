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
  "feedback.menuItem": "意见反馈",
  "feedback.title": "提交反馈",
  "feedback.messagePlaceholder": "说说遇到的问题或改进建议…",
  "feedback.includeLogs": "附带最近运行日志",
  "feedback.includeLogsHint": "自动脱敏并截断，帮助定位启动与连接问题",
  "feedback.privacyNote": "只在你点击提交后发送；内容聚合为反馈工单，不会自动派给智能体执行。",
  "feedback.submit": "提交",
  "feedback.retry": "重试",
  "feedback.done": "完成",
  "feedback.sentTitle": "反馈已送达",
  "feedback.sentBody": "已收到并生成跟踪工单，相同问题会自动聚合。",
  "feedback.queuedTitle": "已保存到发送队列",
  "feedback.queuedBody": "服务器已安全保存这条反馈，接收端恢复后会自动补发，无需重复提交。",
  "feedback.viewIssue": "查看 GitHub Issue",
  "feedback.failedGeneric": "提交失败，草稿已保留，请点击重试。",
} as const;

export type I18nKey = keyof typeof zhCN;

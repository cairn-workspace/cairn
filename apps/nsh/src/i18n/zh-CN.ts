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
  "feedback.menuItem": "意见反馈",
  "feedback.title": "提交反馈",
  "feedback.previewTitle": "预览反馈",
  "feedback.messagePlaceholder": "说说遇到的问题或改进建议…",
  "feedback.preview": "预览",
  "feedback.backToEdit": "返回修改",
  "evalSession.loading": "正在加载真实评测会话 {caseId}…",
  "feedback.uploading": "上传中…",
  "feedback.uploadFailedRetry": "上传失败 · 点此重试",
  "feedback.logsTitle": "最近运行日志",
  "feedback.logsLoading": "正在读取最近运行日志…",
  "feedback.logsEmpty": "暂无最近运行日志",
  "feedback.logsRedactedNote": "已脱敏：已隐藏 Token、密钥、邮箱与本地路径",
  "feedback.submit": "提交",
  "feedback.retry": "重试",
  "feedback.done": "完成",
  "feedback.sentTitle": "反馈已送达",
  "feedback.sentBody": "已收到并生成跟踪工单，相同问题会自动聚合。",
  "feedback.queuedTitle": "已保存到发送队列",
  "feedback.queuedBody": "服务器已安全保存这条反馈，接收端恢复后会自动补发，无需重复提交。",
  "feedback.viewIssue": "查看 GitHub Issue",
  "feedback.failedGeneric": "提交失败，草稿已保留，请点击重试",
  "feedback.errTooLarge": "内容或附件过大，请精简后重试",
  "feedback.errRejected": "提交未通过，请调整内容后重试",
  "feedback.errDelivery": "反馈服务暂时不可用，请稍后重试",
  "feedback.errNetwork": "网络异常，草稿已保留，请稍后重试",
  "feedback.errRate": "提交太频繁，请稍后再试",
  "feedback.attach": "添加附件",
  "feedback.removeAttachment": "移除 {name}",
  "feedback.errAttachmentCount": "最多只能添加 5 个附件",
  "feedback.errAttachmentSize": "附件超出大小限制（单个 10 MB，总计 25 MB）",
  "feedback.errAttachmentType": "不支持该文件类型",
  "feedback.errAttachmentUpload": "附件上传失败，请重试",
  "feedback.errAttachmentUnreadable": "无法读取拖入的文件",
} as const;

export type I18nKey = keyof typeof zhCN;

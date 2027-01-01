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
  "feedback.menuItem": "Feedback",
  "feedback.title": "Send Feedback",
  "feedback.previewTitle": "Preview Feedback",
  "feedback.messagePlaceholder": "Tell us what went wrong or what could be better…",
  "feedback.preview": "Preview",
  "feedback.backToEdit": "Edit",
  "evalSession.loading": "Loading real eval session {caseId}…",
  "feedback.uploading": "Uploading…",
  "feedback.uploadFailedRetry": "Upload failed · Retry",
  "feedback.logsTitle": "Recent logs",
  "feedback.logsLoading": "Loading recent logs…",
  "feedback.logsEmpty": "No recent runtime logs",
  "feedback.logsRedactedNote": "Sanitized: keys, emails & paths hidden",
  "feedback.submit": "Submit",
  "feedback.retry": "Retry",
  "feedback.done": "Done",
  "feedback.sentTitle": "Feedback delivered",
  "feedback.sentBody": "We received your report and grouped it into a tracked issue.",
  "feedback.queuedTitle": "Saved to the delivery queue",
  "feedback.queuedBody": "Saved on the server and will be delivered automatically once the receiver is reachable. You don't need to submit again.",
  "feedback.viewIssue": "View GitHub Issue",
  "feedback.failedGeneric": "Submission failed. Draft kept — retry.",
  "feedback.errTooLarge": "Too large. Shorten message or remove attachments.",
  "feedback.errRejected": "Could not submit. Please revise and retry.",
  "feedback.errDelivery": "Feedback service unavailable. Retry later.",
  "feedback.errNetwork": "Network error. Draft kept — please retry.",
  "feedback.errRate": "Too many submissions. Please retry shortly.",
  "feedback.attach": "Attach",
  "feedback.removeAttachment": "Remove {name}",
  "feedback.errAttachmentCount": "Up to 5 attachments allowed.",
  "feedback.errAttachmentSize": "Attachment exceeds size limit (10 MB each, 25 MB total).",
  "feedback.errAttachmentType": "Unsupported file type.",
  "feedback.errAttachmentUpload": "Attachment upload failed. Please retry.",
  "feedback.errAttachmentUnreadable": "Could not read dropped file.",
};

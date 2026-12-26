import type { zhCNMobile } from "../zh-CN/mobile";

export const enUSMobile: Record<keyof typeof zhCNMobile, string> = {
  "iosVoice.micDenied": "Allow Cairn to use the microphone in System Settings first",
  "iosVoice.speechDenied": "Allow Cairn to use speech recognition in System Settings first",

  "phoneOnboarding.step.connectComputer": "Connect Computer",
  "phoneOnboarding.step.models": "Models & Accounts",
  "phoneOnboarding.step.tools": "Tools & Integrations",

  "phoneSettings.accountCount": "{count} account(s)",
  "phoneSettings.signedOut": "Not signed in",

  "phoneTasks.title": "Tasks",
  "phoneTasks.sessions": "Sessions & search",
  "phoneTasks.newTask": "New task",
  "phoneTasks.loading": "Loading tasks",
  "phoneTasks.empty": "No active tasks yet",
};

import type { I18nKey } from "./zh-CN";

export const enUS: Record<I18nKey, string> = {
  // Start suggestions
  "start.handleWaiting": "Handle \"{title}\"",
  "start.continueTask": "Continue \"{title}\"",
  "start.summarizeRunningLabel": "Summarize {count} running tasks",
  "start.summarizeRunningPrompt": "Summarize running tasks: where each stands and whether anything is blocked",
  "start.planToday": "Review today's tasks",
  "start.recentChangesLabel": "Review recent changes",
  "start.recentChangesPrompt": "Review recent changes in this project",
  "start.setProjectGoalLabel": "Set this project's goal together",
  "start.setProjectGoalPrompt": "Help me define this project's goal and first step",

  // Local host runner & awake states
  "localHost.runner.on": "Running",
  "localHost.runner.starting": "Starting",
  "localHost.runner.served": "Managed",
  "localHost.runner.failed": "Failed to start",
  "localHost.runner.off": "Off",
  "localHost.runner.disconnected": "Disconnected",
  "localHost.awake.always": "Always on",
  "localHost.awake.whenRunnerActive": "While runner active",
  "localHost.awake.off": "Off",
  "localHost.toast.toggleRunnerFailed": "Failed to toggle local runner: {message}",
  "localHost.toast.unlockSaved": "Saved to macOS Keychain",
  "localHost.toast.unlockSaveFailed": "Failed to save unlock credentials: {message}",
  "localHost.toast.unlockCleared": "Unlock credentials cleared",
  "localHost.toast.unlockClearFailed": "Failed to clear unlock credentials: {message}",
};

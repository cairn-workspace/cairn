export const zhCN = {
  // Start suggestions
  "start.handleWaiting": "处理「{title}」",
  "start.continueTask": "继续「{title}」",
  "start.summarizeRunningLabel": "总结进行中的 {count} 个任务",
  "start.summarizeRunningPrompt": "总结正在进行的任务：各自做到哪一步，有没有卡住",
  "start.planToday": "梳理今日待办",
  "start.recentChangesLabel": "看看最近的改动",
  "start.recentChangesPrompt": "看看这个项目最近的改动",
  "start.setProjectGoalLabel": "一起定下这个项目的目标",
  "start.setProjectGoalPrompt": "帮我定下这个项目的目标和第一步",

  // Local host runner & awake states
  "localHost.runner.on": "运行中",
  "localHost.runner.starting": "启动中",
  "localHost.runner.served": "托管中",
  "localHost.runner.failed": "启动失败",
  "localHost.runner.off": "已关闭",
  "localHost.runner.disconnected": "未连接",
  "localHost.awake.always": "始终开启",
  "localHost.awake.whenRunnerActive": "执行机运行时",
  "localHost.awake.off": "关闭",
  "localHost.toast.toggleRunnerFailed": "切换本机执行机失败：{message}",
  "localHost.toast.unlockSaved": "已保存到 macOS 钥匙串",
  "localHost.toast.unlockSaveFailed": "保存解锁凭据失败：{message}",
  "localHost.toast.unlockCleared": "已清除解锁凭据",
  "localHost.toast.unlockClearFailed": "清除解锁凭据失败：{message}",
} as const;

export type I18nKey = keyof typeof zhCN;

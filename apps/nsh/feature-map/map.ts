export type Step =
  | { press: string }
  | { rightClick: string }
  | { hover: string }
  | { switchOn: string }
  | { key: string }
  | { type: string; into: string }
  | { choose: string }
  | { link: string };

export type Situation =
  | "server-unreachable"
  | "another-computer-asks-to-join"
  | "task-computer-offline"
  | "task-account-at-its-limit"
  | "every-account-at-its-limit"
  | "long-conversation"
  | "message-waiting"
  | "tasks-reported"
  | "browser-not-connected"
  | "browser-pairing"
  | "unread"
  | "just-updated"
  | "speech-model-unavailable"
  | "system-speech"
  | "nothing-connected"
  | "desktop-app"
  | "agent-asks-for-a-key"
  | "agent-asks-for-takeover";

export interface Feature {
  id: string;
  title: string;
  after?: string;
  enter: readonly Step[];
  shows: string;
  window?: "settings";
  start?: "signed-out";
  given?: Situation;
  also?: readonly string[];
  whileDragging?: readonly string[];
  use: string;
  code: readonly string[];
}

const settings = (section: string, title: string, shows: string, use: string, code: readonly string[], also: readonly string[] = []): Feature => ({
  id: `settings-${section}`, title: `设置 → ${title}`, after: "settings", window: "settings",
  enter: [{ press: `settings-nav-${section}` }], shows, also, use, code,
});

export const FEATURES: readonly Feature[] = [
  {
    id: "sign-in", title: "登录", start: "signed-out", enter: [], shows: "welcome", also: ["pairing-view"],
    use: "First window without a saved server. `pairing-this-computer-btn` starts a server on this computer; `pairing-use-server-btn` opens the form for another one.",
    code: ["src/components/PairingView.tsx", "src/lib/sign-in.ts"],
  },
  {
    id: "sign-in-server", title: "连接其他服务器", start: "signed-out", enter: [{ press: "pairing-use-server-btn" }], shows: "pairing-url-input",
    use: "Address plus pairing code or password; ⌘↩ or `pairing-confirm` connects. The same form is the sheet 设置 → 通用 → 切换服务器.",
    code: ["src/components/SignInForm.tsx"],
  },
  {
    id: "onboarding", title: "引导", after: "settings-general", enter: [{ press: "reopen-onboarding-btn" }], shows: "onboarding-overlay",
    use: "Starts by itself after the first sign-in. `onboard-next-btn` and `onboard-back-btn` walk through permissions, model accounts and tools.",
    code: ["src/components/OnboardingFlow.tsx"],
  },
  {
    id: "start", title: "起始页", enter: [{ press: "project-open-p3" }], shows: "start-page",
    use: "A conversation with no messages: greeting, message box, up to three suggestions (`start-suggestion-*`).",
    code: ["src/components/StartPage.tsx", "src/lib/start-suggestions.ts"],
  },
  {
    id: "coordinator", title: "Coordinator 对话", enter: [{ press: "nav-coordinator" }], shows: "assistant-bubble",
    also: ["conversation-pane", "user-bubble", "task-group", "sidebar"],
    use: "Type in `composer-input`, ↩ sends, ⇧↩ starts a line. Tasks it starts appear as `started-task-<id>` rows; pressing one opens the task. ⌘N starts a new conversation.",
    code: ["src/components/ConversationPane.tsx", "src/components/ConversationMessageParts.tsx", "src/components/TaskGroup.tsx", "src/components/WorkTrace.tsx", "src/components/MessageAttachments.tsx", "src/components/ConversationView.tsx", "src/components/Sidebar.tsx"],
  },
  {
    id: "task-reports", title: "任务回报", given: "tasks-reported", enter: [{ press: "nav-coordinator" }], shows: "thread-reports",
    use: "Where tasks came back to the conversation that started them: how many, and per task its closing line. Pressing `task-report-<id>` opens the task.",
    code: ["src/components/TaskGroup.tsx", "src/lib/thread-reports.ts"],
  },
  {
    id: "earlier-messages", title: "更早的消息", given: "long-conversation", enter: [{ press: "nav-coordinator" }], shows: "load-earlier-messages",
    use: "A conversation opens on its newest 40 messages. This button at the top reads the 40 before them and keeps the reader's place.",
    code: ["src/store/app-store/message-history.ts", "src/lib/place-keeper.ts", "src/ui/earlier-button.tsx"],
  },
  {
    id: "unread-marks", title: "未读的对话", given: "unread", enter: [{ press: "nav-coordinator" }], shows: "unread-p2",
    use: "A dot and a heavier name in the sidebar: `unread-coordinator`, `unread-<projectId>`. Opening the conversation while the window is in front clears it. A project with a task waiting for the user shows the amber dot instead.",
    code: ["src/store/app-store/unread.ts", "src/components/SidebarProjects.tsx"],
  },
  {
    id: "browser-setup", title: "连接用户的浏览器", given: "browser-not-connected", enter: [{ press: "nav-coordinator" }], shows: "browser-setup",
    use: "Shown when the Coordinator needs the user's own Chrome and it is not connected, waits for Allow, or is paused. `browser-setup-install` opens the extension's page, `browser-setup-continue` lets the Coordinator try again, `browser-setup-skip` asks for another way.",
    code: ["src/components/BrowserSetupCard.tsx", "src/lib/own-browser-setup.ts"],
  },
  {
    id: "browser-allow", title: "连接用户的浏览器 → 等待允许", given: "browser-pairing", enter: [{ press: "nav-coordinator" }], shows: "browser-setup-code",
    use: "The code must match the one in the extension's popup before the user presses Allow there.",
    code: ["src/components/BrowserSetupCard.tsx"],
  },
  {
    id: "queued-message", title: "排队的消息", given: "message-waiting", enter: [{ press: "nav-coordinator" }], shows: "queued-message",
    use: "↩ sends and breaks into the reply being written; ⌘↩ queues for the end of it. A queued message is faded at the end: `queued-send-now` breaks in with it, `queued-withdraw` takes it back. A task's conversation works the same. ↑ in an empty box brings back messages already sent.",
    code: ["src/components/QueuedMessageActions.tsx", "src/store/app-store/waiting-messages.ts", "src/ui/composer-editor.tsx"],
  },
  {
    id: "composer-long", title: "输入框写长以后", enter: [{ type: "把付款页的按钮改成蓝色，顺便检查一下深色模式里的对比度，再把截图发给我看，最后把改动写进更新日志里，周五之前要用", into: "composer-input" }], shows: "composer-send-btn",
    use: "The message box is one line while the words have room, and a box with the tools underneath when they do not, or with files, a quote, a question or speech.",
    code: ["src/lib/composer-shape.ts", "src/components/Composer.tsx", "src/components/ComposerDesk.tsx"],
  },
  {
    id: "found-message", title: "搜到的消息", given: "long-conversation", enter: [{ key: "mod+k" }, { type: "退款", into: "label:搜索内容" }, { press: "text:退款按原路返回，三天内到账。" }], shows: "find-bar",
    use: "Opens the conversation at that message, however long ago it was, with the words highlighted. Esc closes the find bar.",
    code: ["src/components/SearchPalette.tsx", "src/components/ConversationFind.tsx"],
  },
  {
    id: "message-search", title: "搜索消息", given: "long-conversation", enter: [{ key: "mod+k" }, { type: "退款", into: "label:搜索内容" }], shows: "text:退款按原路返回，三天内到账。",
    use: "Any word said in the Coordinator's or a project's conversation. ↩ opens the message.",
    code: ["src/components/SearchPalette.tsx", "src/lib/search-items.ts"],
  },
  {
    id: "composer-add", title: "输入框的 + 菜单", after: "coordinator", enter: [{ press: "composer-plus-btn" }], shows: "composer-plus-popover-body",
    also: ["composer-plus-popover"], whileDragging: ["file-drop-overlay"],
    use: "Files, pictures and actions of this conversation. Type to filter, ↩ runs the selected row. Files can also be dropped anywhere on the conversation, or pasted.",
    code: ["src/components/ConversationMenus.tsx", "src/components/FileDropOverlay.tsx"],
  },
  {
    id: "composer-mention", title: "@ 和 / 列表", after: "coordinator", enter: [{ type: "/", into: "composer-input" }], shows: "composer-suggestions",
    use: "`/` lists skills, `@` lists projects, tasks and computers. ↑↓ moves, ↩ inserts, Esc closes.",
    code: ["src/components/ComposerSuggestions.tsx", "src/lib/mentions.ts"],
  },
  {
    id: "secret-card", title: "填写密钥", given: "agent-asks-for-a-key", after: "coordinator", enter: [], shows: "secret-card-key-1", also: ["open-key-page"],
    use: "Paste the key into `secret-input`, ↩ or `secret-save` tests and keeps it, `secret-decline` goes on without it. Afterwards `secret-reopen` replaces it.",
    code: ["src/components/SecretCard.tsx", "src/components/WaitingSecret.tsx", "src/lib/secret-card.ts"],
  },
  {
    id: "takeover-card", title: "接管电脑", given: "agent-asks-for-takeover", after: "coordinator", enter: [], shows: "takeover-card-tk-1", also: ["takeover-open"],
    use: "Press `takeover-open` to open the computer screen and take control directly.",
    code: ["src/components/TakeoverCard.tsx", "src/lib/takeover-card.ts"],
  },
  {
    id: "model-picker", title: "模型与推理强度", after: "coordinator", enter: [{ key: "mod+shift+m" }], shows: "model-picker-search",
    use: "Sources on the left, models on the right (`model-option-<id>`), effort at the foot (`effort-rail`). Applies to this conversation.",
    code: ["src/components/ModelPickerControl.tsx"],
  },
  {
    id: "picture", title: "查看图片", after: "coordinator", enter: [{ press: "message-image-shot-1" }], shows: "media-viewer",
    use: "Pictures and videos of a message, full size. ← and → move, Esc closes.", code: ["src/components/MessageAttachments.tsx"],
  },
  {
    id: "reply-ui", title: "回答里的组件与图表", enter: [{ press: "project-open-p1" }], shows: "reply-card",
    use: "An answer can hold cards, sliders, tabs, tables, charts, diagrams and pages; moving a slider updates everything that uses its value.",
    code: ["src/components/ReplyUi.tsx", "src/components/ReplyCharts.tsx", "src/components/LiveBlocks.tsx", "src/lib/reply-ui/parse.ts"],
  },
  {
    id: "suggested-replies", title: "建议回复", after: "reply-ui", enter: [], shows: "quick-replies",
    use: "Up to three answers under the newest reply. A click sends one, ⌘↩ the first; typing or a newer message puts them away.",
    code: ["src/ui/reply-chips.tsx"],
  },
  {
    id: "voice", title: "语音输入", given: "system-speech", after: "coordinator", enter: [{ press: "composer-mic-btn" }], shows: "voice-controls",
    use: "Words land in the message box. `voice-done` (the microphone turned into stop) keeps them, `voice-send` sends them, `voice-cancel` (the plus turned into ×) or Esc drops them; holding the shortcut set in 设置 → 语音 works too.",
    code: ["src/components/VoiceControls.tsx", "src/ui/round-button.tsx", "src/lib/voice-prefs.ts", "src/lib/voice-sounds.ts"],
  },
  {
    id: "talk", title: "语音对话", given: "system-speech", after: "coordinator", enter: [{ press: "composer-talk-btn" }], shows: "talk-controls",
    use: "Two-way voice. An empty message box shows `composer-talk-btn` where the send arrow is while there are words. A pause (or `talk-say`, ↩) sends what was said, the answer is read out, then it listens again. `talk-break-in` cuts the answer short, `talk-end` or Esc ends it. Without a voice provider on the server the answer is only on screen.",
    code: ["src/lib/voice-conversation.ts", "src/lib/reply-speaker.ts", "src/components/VoiceControls.tsx"],
  },
  {
    id: "voice-fallback", title: "语音模型没连上", given: "speech-model-unavailable", after: "coordinator", enter: [{ press: "composer-mic-btn" }], shows: "voice-fallback-notice",
    use: "`voice-use-system` goes on with the speech recognition of the system.", code: ["src/components/VoiceControls.tsx"],
  },
  {
    id: "quota-exhausted", title: "全部账号用完", given: "every-account-at-its-limit", enter: [{ press: "nav-coordinator" }, { press: "recap-toggle-ex-1" }], shows: "quota-exhausted-ex-1",
    use: "Says how many tasks wait and until when; opened, it lists the accounts and what used the most.", code: ["src/components/QuotaRecapDivider.tsx"],
  },
  {
    id: "find", title: "在对话中查找", after: "coordinator", enter: [{ key: "mod+f" }], shows: "find-bar",
    use: "Type, ↩ next match, ⇧↩ previous, Esc closes.", code: ["src/components/ConversationFind.tsx"],
  },
  {
    id: "task", title: "右侧面板 → 任务标签页", enter: [{ press: "worker-row-t-merge" }], shows: "oar-work-group",
    use: "A tab in the right panel, one per task, beside the conversation. A message sent here goes to that agent; the message box is the Coordinator's. Right-click the tab (`right-task-tab-<id>`) to rename, change the account, open a helper, copy the link, archive.",
    code: ["src/components/TaskThreadTab.tsx", "src/components/ConversationView.tsx", "src/ui/task-menu.ts", "src/ui/task-account-menu.ts"],
  },
  {
    id: "task-breadcrumb", title: "任务占满窗口", after: "task", enter: [{ press: "right-expand-btn" }], shows: "panel-breadcrumb", also: ["task-origin", "task-checkout"],
    use: "With the panel over the whole window the title bar says where the task belongs. `breadcrumb-parent` and `task-origin` go back to that conversation, the task stays open beside it.",
    code: ["src/components/TaskOrigin.tsx"],
  },
  {
    id: "task-model", title: "任务的模型与推理强度", after: "task", enter: [{ press: "task-model-trigger" }], shows: "task-model-browser",
    use: "Changes this task only; the Coordinator keeps its own model.", code: ["src/components/ModelPickerControl.tsx", "src/store/app-store/models.ts"],
  },
  {
    id: "task-queued-message", title: "任务里排队的消息", given: "message-waiting", enter: [{ press: "worker-row-t-run" }], shows: "id:task-thread-tab-t-run >> queued-message",
    use: "The same as in the Coordinator's conversation.", code: ["src/components/QueuedMessageActions.tsx", "src/store/app-store/task-threads.ts"],
  },
  {
    id: "task-steps", title: "任务的每一步", after: "task", enter: [{ press: "trace-turn" }, { press: "work-tool-row >> nth=0" }], shows: "work-tool-card",
    use: "Pressing a step shows its command, output or diff; pressing again closes it.", code: ["src/components/WorkTrace.tsx"],
  },
  {
    id: "helper", title: "任务里的助手", after: "task", enter: [{ rightClick: "right-task-tab-t-merge" }, { choose: "助手 > pi · 已完成 · 123456" }], shows: "helper-inspector",
    use: "Read only: what a helper of this task did. `close-helper` returns to the task.", code: ["src/components/TaskThreadTab.tsx"],
  },
  {
    id: "task-computer-offline", title: "执行电脑离线", given: "task-computer-offline", enter: [{ press: "worker-row-t-merge" }], shows: "machine-handoff-banner",
    use: "Continue the task on another computer that is online.", code: ["src/components/TaskThreadTab.tsx"],
  },
  {
    id: "task-account-limit", title: "任务的账号到达上限", given: "task-account-at-its-limit", enter: [{ press: "worker-row-t-merge" }], shows: "task-account-limit-notice",
    use: "One button per account that still has room; pressing one moves the task there.", code: ["src/components/TaskAccountLimitNotice.tsx"],
  },
  {
    id: "task-auto-continue", title: "额度恢复后自动继续", given: "task-account-at-its-limit", enter: [{ press: "worker-row-t-merge" }], shows: "task-auto-continue",
    use: "When the limit is expected back, and whether the task then goes on by itself. `task-auto-continue-toggle` switches it.", code: ["src/components/TaskAutoContinue.tsx"],
  },
  {
    id: "task-waiting", title: "还没开工的任务", after: "panel-tasks", enter: [{ press: "task-row-t-queue" }], shows: "task-before-log",
    use: "Before the first record: state, model and computer, one per line. The link `cairn://todo/<id>` opens any task too.", code: ["src/components/TaskBeforeLog.tsx"],
  },
  {
    id: "question", title: "问题卡", enter: [{ press: "project-open-p2" }], shows: "question-panel",
    use: "Pick with 1–9 or a click, or type another answer in the message box. ↩ goes to the next question and sends after the last; Esc dismisses.",
    code: ["src/components/QuestionPanel.tsx", "src/lib/pending-question.ts"],
  },
  {
    id: "rename-task", title: "重命名任务", after: "task", enter: [{ key: "mod+alt+r" }], shows: "rename-task-sheet",
    use: "Also in the right-click menu of every task row. ↩ saves.", code: ["src/components/RenameTaskSheet.tsx"],
  },
  {
    id: "search", title: "搜索与操作", enter: [{ key: "mod+k" }], shows: "search-palette", also: ["search-palette-overlay"],
    use: "Finds tasks, projects and the words of any conversation, and runs every action of the app. Tab moves between 全部, 任务, 项目, 消息 and 操作.",
    code: ["src/components/SearchPalette.tsx", "src/lib/search-items.ts"],
  },
  {
    id: "account-menu", title: "账号菜单", enter: [{ press: "open-settings-btn" }], shows: "account-menu-settings", also: ["account-menu-changelog"],
    use: "Your name at the sidebar's foot: settings, manual, feedback, community and what is new.", code: ["src/components/Sidebar.tsx", "src/ui/menu-popover.tsx"],
  },
  {
    id: "machine-popover", title: "执行电脑", enter: [{ press: "place-menu-trigger" }], shows: "place-popover-window", also: ["place-popover-list"],
    use: "Where new tasks run: 自动 or one computer. Its foot connects another computer and opens the accounts.", code: ["src/components/Sidebar.tsx", "src/lib/machine-popover.ts"],
  },
  {
    id: "tray", title: "菜单栏面板", enter: [{ key: "mod+shift+s" }], shows: "tray-popover", also: ["tray-status-card"],
    use: "The menu bar icon opens it too: computers, accounts, keep awake, run tasks here.", code: ["src/components/TrayPopover.tsx", "src/lib/tray-status.ts"],
  },
  {
    id: "rename-project", title: "重命名项目", enter: [{ rightClick: "project-row-p1" }, { choose: "重命名" }], shows: "project-name-p1",
    use: "Also by double-clicking the name. ↩ or a click elsewhere saves, Esc keeps the old name.", code: ["src/components/SidebarNames.tsx", "src/store/sidebar-names.ts"],
  },
  {
    id: "new-group", title: "新建分组", enter: [{ rightClick: "project-row-p1" }, { choose: "移到分组 > 新建分组…" }], shows: "new-group-sheet",
    use: "移到分组 also lists the groups there are; a project can be dragged onto a group too. Right-click a group's name to rename or dissolve it, its projects stay.", code: ["src/components/SidebarNames.tsx", "src/store/sidebar-names.ts"],
  },
  {
    id: "new-project", title: "新建项目", enter: [{ hover: "project-group-项目" }, { press: "new-project-btn" }], shows: "create-project-sheet",
    use: "Name, then no repository, a folder on a computer, or GitHub. ⌘↩ creates.", code: ["src/components/CreateProjectSheet.tsx"],
  },
  {
    id: "connection-lost", title: "连不上服务器", given: "server-unreachable", enter: [], shows: "connection-notice",
    use: "The last synced content stays readable; it goes away by itself once the server answers.", code: ["src/components/ConnectionNotice.tsx"],
  },
  {
    id: "toast", title: "操作结果提示", after: "task", enter: [{ key: "mod+k" }, { type: "复制链接", into: "label:搜索内容" }, { key: "enter" }], shows: "toast-banner",
    use: "One line about what was just done, for a few seconds. `showToast` raises it from anywhere.", code: ["src/components/ToastBanner.tsx", "src/lib/toast.ts"],
  },
  {
    id: "updated", title: "已更新到新版本", given: "just-updated", enter: [], shows: "updated-notice",
    use: "The first start of a new version. `updated-notice-open` opens `changelog-sheet`.", code: ["src/components/UpdatedNotice.tsx"],
  },
  {
    id: "changelog", title: "更新内容", given: "just-updated", enter: [{ press: "updated-notice-open" }], shows: "changelog-sheet",
    use: "In-app release notes sheet with the update channel badge, notes list, and a dynamic GitHub Releases link.", code: ["src/components/UpdatedNotice.tsx", "src/lib/app-update.ts"],
  },
  {
    id: "changelog-window", title: "更新日志", enter: [{ press: "open-settings-btn" }, { press: "account-menu-changelog" }], shows: "changelog-window", also: ["changelog-window-scroll"],
    use: "Its own window with the release notes of 正式版, 预览版 and 金丝雀版, read from GitHub Releases, and a link to the full record.", code: ["src/components/UpdatedNotice.tsx", "src/lib/changelog-releases.ts"],
  },
  {
    id: "machine-asks-to-join", title: "有电脑请求加入", given: "another-computer-asks-to-join", enter: [], shows: "machine-enrollment-sheet",
    use: "Compare the code with the one on the other computer, then allow or refuse.", code: ["src/components/MachineEnrollmentSheet.tsx"],
  },
  {
    id: "disk-card", title: "磁盘提醒", enter: [], shows: "disk-card",
    use: "Appears at the sidebar's foot when a computer is almost full.", code: ["src/components/DiskCard.tsx", "src/lib/disk-notice.ts"],
  },
  {
    id: "disk-cleanup", title: "清理空间", after: "disk-card", enter: [{ press: "disk-card-open" }], shows: "disk-cleanup-sheet", also: [],
    use: "Untick what to keep; ⌘↩ clears the rest and reports what was freed.", code: ["src/components/DiskCleanupSheet.tsx"],
  },
  {
    id: "panel-tasks", title: "右侧面板 → 任务", enter: [{ key: "alt+shift+mod+t" }], shows: "tasks-section-needs_input", also: ["right-panel"],
    use: "Every task by state. ⌘. shows or hides the panel, ⌘W closes the tab, ⌘1–9 picks a tab.", code: ["src/components/TasksTab.tsx", "src/components/RightPanel.tsx"],
  },
  {
    id: "panel-outputs", title: "右侧面板 → 成果", after: "task", enter: [{ key: "alt+shift+mod+o" }], shows: "output-type",
    use: "Pages, pictures, videos and files made in this conversation. A page opens in its own tab.", code: ["src/components/RightPanel.tsx", "src/lib/outputs.ts"],
  },
  {
    id: "panel-computers", title: "右侧面板 → 远程桌面与浏览器", enter: [{ key: "alt+shift+mod+c" }], shows: "computer-machine-m1",
    use: "Live desktops and browsers of each computer; opening one shows its screen in a tab.", code: ["src/components/RightPanel.tsx", "src/lib/machine-surfaces.ts"],
  },
  {
    id: "computer-live", title: "看着 Cairn 操作一台电脑", enter: [{ key: "alt+shift+mod+b" }], shows: "computer-live-switch", also: ["computer-live-takeover-overlay"],
    use: "The picture is live and shows where Cairn acts. The switch at the foot, or pressing the picture, hands the mouse and keyboard to the user and back.",
    code: ["src/components/ComputerLive.tsx", "src/lib/desktop-screen-script.ts", "src/lib/cairn-pointer.ts"],
  },
  {
    id: "mobile-live", title: "手机与模拟器实时画面", after: "panel-computers", enter: [{ press: "mobile-device-row-m-ios-sim" }], shows: "mobile-live-view", also: ["mobile-bezel-canvas", "mobile-live-switch", "mobile-live-takeover-overlay"],
    use: "Ultra-thin 2D phone bezel viewport for iOS and Android devices with quiet Back/Home/Screenshot actions and Cairn's shared Cairn/你 takeover switch below the frame.",
    code: ["src/components/MobileLiveView.tsx", "src/lib/mobile-bezel.ts", "src/lib/mobile-device.ts", "src/ui/takeover-seat.tsx"],
  },
  {
    id: "panel-terminal", title: "右侧面板 → 终端", enter: [{ key: "ctrl+shift+`" }], shows: "terminal-pane",
    use: "A shell in this conversation's folder on the computer that runs it.", code: ["src/components/RightPanel.tsx"],
  },
  {
    id: "panel-memory", title: "右侧面板 → 记忆", enter: [{ key: "alt+shift+mod+m" }], shows: "memory-search",
    use: "What Cairn remembers for this project and for all. Pressing a row edits it.", code: ["src/components/Memories.tsx", "src/lib/memory-preview.ts"],
  },
  {
    id: "memory-edit", title: "编辑记忆", after: "panel-memory", enter: [{ press: "memory-row-mem-3" }], shows: "memory-sheet",
    use: "Change the text, ⌘↩ saves; 删除 removes it.", code: ["src/components/Memories.tsx"],
  },
  {
    id: "panel-new-tab", title: "右侧面板 → 新标签页", enter: [{ key: "mod+t" }], shows: "new-tab-page",
    use: "Choose what the tab shows. The + button lists the same kinds as a menu.", code: ["src/components/RightPanel.tsx"],
  },
  {
    id: "shortcuts", title: "快捷键", enter: [{ key: "mod+/" }], shows: "shortcuts-sheet",
    use: "Every keyboard shortcut.", code: ["src/components/ShortcutsSheet.tsx"],
  },
  {
    id: "settings", title: "设置", enter: [{ key: "mod+," }], window: "settings", shows: "settings-window", also: ["settings-page"],
    use: "A window of its own. `settings-global-search` filters the pages.", code: ["src/components/SettingsWindow.tsx", "src/ui/settings-parts.tsx"],
  },
  settings("general", "通用", "check-update-btn", "Server and account, run tasks on this computer, updates, appearance, notifications, keep awake.", ["src/components/SettingsWindow.tsx"], ["awake-mode-picker"]),
  {
    id: "settings-update", title: "应用更新", after: "settings-general", window: "settings", enter: [{ press: "check-update-btn" }], shows: "settings-update-popover",
    use: "Compact update popover with channel badge, single status line, progress bar when downloading, and one action button.", code: ["src/components/SettingsWindow.tsx", "src/lib/app-update.ts"],
  },
  {
    id: "switch-server", title: "切换服务器", after: "settings-general", window: "settings", enter: [{ press: "switch-server-btn" }], shows: "server-sheet",
    use: "Saved servers and the sign-in form for another one.", code: ["src/components/SettingsWindow.tsx", "src/components/SignInForm.tsx"],
  },
  {
    id: "unlock-this-mac", title: "锁屏时解锁这台 Mac", given: "desktop-app", after: "settings-general", window: "settings", enter: [{ press: "macos-unlock-save-btn" }], shows: "macos-unlock-sheet",
    use: "Name and password, kept in the keychain of this Mac, so agents can use the desktop while it is locked.", code: ["src/components/SettingsWindow.tsx"],
  },
  settings("usage", "用量", "usage-chart-card", "Tokens and cost by day, model, project and computer. The share button makes a picture.", ["src/components/UsageSection.tsx", "src/lib/usage-model.ts", "src/lib/usage-share-card.ts"], ["settings-usage-section"]),
  {
    id: "usage-share", title: "分享用量", after: "settings-usage", window: "settings", enter: [{ press: "usage-export-open-btn" }], shows: "usage-share-popover",
    use: "Copy or save the picture; names can be hidden.", code: ["src/components/UsageSection.tsx", "src/lib/usage-share-card.ts"],
  },
  settings("projects", "项目", "settings-project-row-p1", "All projects and the archived ones. Pressing one opens its page.", ["src/components/ProjectsSection.tsx"]),
  {
    id: "project-page", title: "项目页", after: "settings-projects", window: "settings", enter: [{ press: "settings-project-row-p1" }], shows: "project-settings-detail-p1",
    use: "Name, icon, description, instructions, memories, repositories and archive.",
    code: ["src/components/ProjectDetails.tsx", "src/components/ProjectRepositories.tsx", "src/components/ProjectIconPicker.tsx", "src/components/Memories.tsx"],
  },
  {
    id: "add-repository", title: "添加仓库", after: "project-page", window: "settings", enter: [{ press: "project-repo-add" }], shows: "add-repo-sheet",
    use: "A second GitHub repository for this project.", code: ["src/components/ProjectRepositories.tsx"],
  },
  {
    id: "project-icon", title: "项目图标与颜色", after: "project-page", window: "settings", enter: [{ press: "project-icon-btn" }], shows: "project-icon-popover",
    use: "Search an icon and pick one of the seven colours.", code: ["src/components/ProjectIconPicker.tsx", "src/lib/project-colors.ts"],
  },
  settings("models", "模型与账号", "models-split-card", "Default model, accounts by vendor with their limits, model services, favourites.", ["src/components/ModelsSection.tsx", "src/components/AccountParts.tsx", "src/components/AsyncCollection.tsx"]),
  {
    id: "add-provider", title: "添加模型来源", after: "settings-models", window: "settings", enter: [{ press: "provider-add" }], shows: "provider-sheet",
    use: "Subscription, API key, OpenAI-compatible service or a local model.", code: ["src/components/ProviderChoices.tsx", "src/components/ProviderSubscriptionTab.tsx"],
  },
  {
    id: "auto-switch", title: "额度用完自动切换", after: "settings-models", window: "settings", enter: [{ switchOn: "auto-switch-toggle" }], shows: "auto-switch-confirm-sheet",
    use: "Asks once before it is on. A task then moves to the next account of the same vendor after its current turn.", code: ["src/components/ModelsSection.tsx"],
  },
  {
    id: "account-login", title: "登录账号", after: "settings-models", window: "settings", enter: [{ press: "source-codex" }, { press: "account-add" }, { choose: "网页登录" }], shows: "account-login-sheet",
    use: "Opens the vendor's page and waits; a code from that page goes into `account-login-code`.", code: ["src/components/AccountLoginSheet.tsx"],
  },
  {
    id: "rename-account", title: "重命名账号", after: "settings-models", window: "settings", enter: [{ press: "source-claude" }, { press: "account-menu-acc-claude-2 >> nth=0" }, { choose: "重命名…" }], shows: "account-rename-sheet",
    use: "The name shown for this account everywhere.", code: ["src/components/RenameAccountSheet.tsx", "src/components/ModelsSection.tsx"],
  },
  settings("machines", "设备", "settings-machines-section", "Connected devices plus unified local capabilities: CuaDriver desktop permissions, Browser / Browser MCP control, and Mobile MCP / iPhone Use stdio presets.", ["src/components/MachinesSection.tsx", "src/ui/cua-permissions-card.tsx", "src/lib/local-capabilities.ts"]),
  {
    id: "machine-page", title: "电脑页", after: "settings-machines", window: "settings", enter: [{ press: "inspect-m1" }], shows: "machine-detail-m1",
    use: "Hardware, agent tools and updates, accounts; remove the computer from its menu.", code: ["src/components/MachinesSection.tsx"],
  },
  {
    id: "rename-machine-account", title: "电脑页 → 重命名账号", after: "machine-page", window: "settings", enter: [{ press: "label:备用 的操作" }, { choose: "重命名…" }], shows: "account-rename-sheet",
    use: "Same name as in 模型与账号.", code: ["src/components/MachinesSection.tsx"],
  },
  {
    id: "add-machine", title: "添加电脑", after: "settings-machines", window: "settings", enter: [{ press: "machines-add-btn" }], shows: "add-machine-sheet",
    use: "Desktop app, command line or a computer found on Tailscale.", code: ["src/components/MachinesSection.tsx"],
  },
  {
    id: "local-mcp", title: "接入本机设备 MCP", after: "settings-machines", window: "settings", enter: [{ press: "local-mcp-setup-mobile-mcp" }], shows: "local-mcp-sheet",
    use: "Pre-filled stdio command and args for Mobile MCP or iPhone Use, submitting a team stdio MCP connector.", code: ["src/components/MachinesSection.tsx", "src/lib/local-capabilities.ts"],
  },
  settings("web-search", "联网搜索", "web-search-section", "Which search engine tasks use, and the engines with their keys.", ["src/components/WebSearchSection.tsx"]),
  {
    id: "search-engine", title: "设置搜索引擎", after: "settings-web-search", window: "settings", enter: [{ press: "web-search-config-tavily" }], shows: "web-search-sheet",
    use: "Key or address, a connection test, and whether it takes part.", code: ["src/components/WebSearchSection.tsx"],
  },
  settings("voice", "语音", "voice-settings-section", "Engine, language, microphone trigger and vocabulary.", ["src/components/VoiceSection.tsx", "src/components/VoiceControls.tsx", "src/lib/voice-prefs.ts"]),
  settings("automations", "自动化", "settings-automations-section", "Scheduled messages. `automation-new` or a template opens the form.", ["src/components/AutomationsSection.tsx", "src/data/automation-templates.ts"]),
  {
    id: "new-automation", title: "新建自动化", after: "settings-automations", window: "settings", enter: [{ press: "automation-new" }, { choose: "手动创建" }], shows: "automation-sheet",
    use: "What to do, where and when. The summary line says the next run.", code: ["src/components/AutomationsSection.tsx", "src/lib/automation-cadence.ts"],
  },
  settings("skills", "技能", "settings-skills-section", "Skills by source, each can be switched off, the instructions given to every agent, and the skills archived for not being used.", ["src/components/SkillsSection.tsx"]),
  {
    id: "import-skill", title: "导入技能", after: "settings-skills", window: "settings", enter: [{ press: "skill-import" }], shows: "skill-sheet",
    use: "A GitHub address or folder.", code: ["src/components/SkillsSection.tsx"],
  },
  {
    id: "global-instructions", title: "通用指令", after: "settings-skills", window: "settings", enter: [{ press: "instructions-edit" }], shows: "instructions-sheet",
    use: "Text every agent gets. ⌘↩ saves.", code: ["src/components/ConnectSheets.tsx"],
  },
  settings("git", "Git", "git-autofix-summary", "Branch prefix, automatic fixes for pull requests, one block per project.", ["src/components/GitSection.tsx", "src/components/ProjectGitSettings.tsx", "src/components/ProjectBaseBranchPicker.tsx", "src/store/git-settings.ts"]),
  {
    id: "base-branch", title: "基础分支", after: "project-page", window: "settings", enter: [{ press: "project-base-branch-trigger-p1" }], shows: "project-base-branch-popover",
    also: ["project-base-branch-panel"], use: "Branches read from the repository; type to filter.", code: ["src/components/ProjectBaseBranchPicker.tsx", "src/lib/project-branches.ts"],
  },
  {
    id: "worktrees", title: "工作树", after: "settings-git", window: "settings", enter: [{ press: "git-worktrees-open" }], shows: "git-worktrees",
    use: "Working copies on every computer, their size and task; clean up the unused ones.", code: ["src/components/Worktrees.tsx", "src/lib/worktrees.ts"],
  },
  settings("apps", "应用", "settings-apps-section", "Connected apps and the catalogue. `catalog-add-<id>` connects one.", ["src/components/AppsSection.tsx", "src/lib/mcp-directory.ts"]),
  {
    id: "custom-app", title: "自定义 MCP", after: "settings-apps", window: "settings", enter: [{ press: "apps-custom" }], shows: "custom-app-sheet",
    use: "Name and address of an MCP server of your own.", code: ["src/components/AppsSection.tsx"],
  },
  {
    id: "connect-github", title: "连接 GitHub", given: "nothing-connected", after: "settings-apps", window: "settings", enter: [{ press: "catalog-add-github" }], shows: "github-sheet",
    use: "Type the shown code on GitHub's page; the sheet closes by itself.", code: ["src/components/AppsSection.tsx"],
  },
  {
    id: "composio-key", title: "Composio 密钥", given: "nothing-connected", after: "settings-apps", window: "settings", enter: [{ press: "catalog-add-gmail" }], shows: "composio-sheet",
    use: "Asked once, by the first app that connects through Composio.", code: ["src/components/AppsSection.tsx"],
  },
  settings("im", "消息渠道", "im-connect-slack", "Slack and WeChat, and the people waiting to be let in.", ["src/components/SettingsWindow.tsx", "src/components/ConnectSheets.tsx"]),
  {
    id: "connect-slack", title: "连接 Slack", after: "settings-im", window: "settings", enter: [{ press: "im-connect-slack" }], shows: "slack-sheet",
    use: "Two tokens from the Slack app.", code: ["src/components/ConnectSheets.tsx"],
  },
  {
    id: "connect-wechat", title: "连接微信", given: "nothing-connected", after: "settings-im", window: "settings", enter: [{ press: "im-connect-wechat" }], shows: "wechat-sheet",
    use: "Scan the code with WeChat; an expired one is replaced with a button.", code: ["src/components/ConnectSheets.tsx"],
  },
  settings("remote", "远程访问", "pairing-new", "Addresses of this server and the paired devices.", ["src/components/SettingsWindow.tsx", "src/lib/paired-devices.ts"]),
  {
    id: "pair-device", title: "配对新设备", after: "settings-remote", window: "settings", enter: [{ press: "pairing-new" }], shows: "pairing-sheet",
    use: "A one-time code for the other device.", code: ["src/components/ConnectSheets.tsx"],
  },
  settings("secrets", "密钥", "secret-row-sec-1", "Names of the secrets agents may use; values are never shown.", ["src/components/SettingsWindow.tsx"]),
  {
    id: "change-secret", title: "更换密钥的值", after: "settings-secrets", window: "settings", enter: [{ press: "secret-row-sec-1" }, { press: "secret-change" }], shows: "secret-value-sheet",
    use: "Writes a new value; the old one is never shown.", code: ["src/components/ConnectSheets.tsx"],
  },
  {
    id: "new-secret", title: "新建密钥", after: "settings-secrets", window: "settings", enter: [{ press: "secret-new" }], shows: "secret-sheet",
    use: "Name, value and how agents receive it.", code: ["src/components/ConnectSheets.tsx"],
  },
];

export function pathTo(id: string): readonly Feature[] {
  const feature = FEATURES.find((f) => f.id === id);
  if (!feature) throw new Error(`no feature called ${id}`);
  return feature.after ? [...pathTo(feature.after), feature] : [feature];
}

const SEEN_EVERYWHERE = ["coordinator", "settings-general"];

export function pagesOf(files: readonly string[]): string[] {
  const own = files.filter((file) => /^apps\/nsh\/(src\/|native\/|App\.tsx$)/.test(file)).map((file) => file.slice("apps/nsh/".length));
  if (own.length === 0) return [];
  const mapped = new Set(FEATURES.flatMap((feature) => feature.code));
  const touched = FEATURES.filter((feature) => feature.code.some((file) => own.includes(file))).map((feature) => feature.id);
  return [...new Set([...(own.some((file) => !mapped.has(file)) ? SEEN_EVERYWHERE : []), ...touched])];
}

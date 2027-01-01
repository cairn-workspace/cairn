export type Step =
  | { press: string }
  | { rightClick: string }
  | { hover: string }
  | { switchOn: string }
  | { key: string }
  | { type: string; into: string }
  | { choose: string }
  | { link: string }
  | { scroll: string; by: number };

export type Situation =
  | "task-asks-approval"
  | "server-unreachable"
  | "another-computer-asks-to-join"
  | "task-computer-offline"
  | "task-account-at-its-limit"
  | "task-waits-for-quota"
  | "every-account-at-its-limit"
  | "just-updated"
  | "speech-model-unavailable"
  | "system-speech"
  | "nothing-connected"
  | "desktop-app"
  | "agent-asks-for-a-key"
  | "answer-needs-you" | "agent-asks-for-code"
  | "agent-asks-for-takeover"
  | "runtime-tells-more"
  | "task-made-an-app"
  | "task-archived";

export interface Feature {
  id: string;
  title: string;
  after?: string;
  enter: readonly Step[];
  shows: string;
  window?: "settings";
  start?: "signed-out";
  on?: "phone";
  given?: Situation;
  also?: readonly string[];
  optional?: readonly string[];
  whileDragging?: readonly string[];
  use: string;
  code: readonly string[];
}

const ADVANCED_SETTINGS_SECTIONS = new Set(["web-search", "im", "secrets", "voice", "automations", "tracing", "git"]);

const settings = (section: string, title: string, shows: string, use: string, code: readonly string[], also: readonly string[] = []): Feature => ({
  id: `settings-${section}`, title: `设置 → ${title}`, after: "settings", window: "settings",
  enter: ADVANCED_SETTINGS_SECTIONS.has(section)
    ? [{ press: "settings-nav-advanced" }, { press: `settings-nav-${section}` }]
    : [{ press: `settings-nav-${section}` }],
  shows, also, use, code,
});

export const FEATURES: readonly Feature[] = [
  {
    id: "sign-in", title: "登录", start: "signed-out", enter: [], shows: "welcome", also: ["pairing-view"],
    use: "First window without a saved server. The scene plays one round once and shows nothing real. `pairing-this-computer-btn` starts a server on this computer; `pairing-use-server-btn` opens the form for another one.",
    code: ["src/features/shell/PairingView.tsx", "src/features/shell/WelcomeScene.tsx", "src/features/shell/ProductScene.tsx", "src/lib/sign-in.ts"],
  },
  {
    id: "sign-in-server", title: "连接其他服务器", start: "signed-out", enter: [{ press: "pairing-use-server-btn" }], shows: "pairing-url-input",
    use: "Address plus pairing code or password; ⌘↩ or `pairing-confirm` connects. The same form is the sheet 设置 → 通用 → 切换服务器.",
    code: ["src/features/shell/SignInForm.tsx"],
  },
  {
    id: "onboarding", title: "引导", after: "settings-general", enter: [{ press: "reopen-onboarding-btn" }], shows: "onboarding-overlay",
    use: "Starts by itself after the first sign-in. `onboard-next-btn` and `onboard-back-btn` walk through model accounts, tools and permissions; after permissions the app opens.",
    code: ["src/features/shell/OnboardingFlow.tsx"],
  },
  {
    id: "start", title: "起始页", enter: [{ press: "project-open-p3" }], shows: "start-page",
    use: "A conversation with no messages: greeting, message box, up to three suggestions (`start-suggestion-*`).",
    code: ["src/features/shell/StartPage.tsx", "src/lib/start-suggestions.ts"],
  },
  {
    id: "coordinator", title: "Coordinator 对话", enter: [{ press: "nav-coordinator" }], shows: "assistant-bubble",
    also: ["conversation-pane", "user-bubble", "task-group", "sidebar"],
    use: "Type in `composer-input`, ↩ sends, ⇧↩ starts a line. Tasks it starts appear as `started-task-<id>` rows; pressing one opens the task. ⌘N starts a new conversation.",
    code: ["src/features/conversation/ConversationPane.tsx", "src/features/conversation/ConversationSurface.tsx", "src/features/conversation/conversation-timeline.ts", "src/features/conversation/ConversationMessageParts.tsx", "src/features/conversation/HoldingUpdatesIndicator.tsx", "src/features/conversation/SharedComposerShell.tsx", "src/features/tasks/TaskGroup.tsx", "src/features/tasks/ReportedTaskGroup.tsx", "src/features/tasks/TaskOriginLink.tsx", "src/features/conversation/WorkTrace.tsx", "src/lib/reported-tasks.ts", "src/lib/task-origin.ts", "src/features/conversation/MessageAttachments.tsx", "src/features/conversation/ConversationComposer.tsx", "src/features/shell/Sidebar.tsx", "src/features/shell/SidebarProjectsSection.tsx", "src/lib/manual-unread.ts"],
  },
  {
    id: "composer-add", title: "输入框的 + 菜单", after: "coordinator", enter: [{ press: "composer-plus-btn" }], shows: "composer-plus-popover-body",
    also: ["composer-plus-popover"], whileDragging: ["file-drop-overlay"],
    use: "Files, pictures and actions of this conversation. Type to filter, ↩ runs the selected row. Files can also be dropped anywhere on the conversation, or pasted.",
    code: ["src/features/conversation/ConversationMenus.tsx", "src/features/conversation/FileDropOverlay.tsx"],
  },
  {
    id: "composer-mention", title: "@ 和 / 列表", after: "coordinator", enter: [{ type: "/", into: "composer-input" }], shows: "composer-suggestions",
    use: "`/` lists skills, `@` lists projects, starred models (the first three while none is starred), connected apps, skills, computers and tasks; typing finds any other model. ↑↓ moves, ↩ inserts, Esc closes.",
    code: ["src/features/conversation/ComposerSuggestions.tsx", "src/lib/mentions.ts"],
  },
  {
    id: "secret-card", title: "填写密钥", given: "agent-asks-for-a-key", after: "coordinator", enter: [], shows: "secret-card-key-1", also: ["open-key-page"],
    use: "Paste the key into `secret-input`, ↩ or `secret-save` tests and keeps it, `secret-decline` goes on without it. Afterwards `secret-reopen` replaces it.",
    code: ["src/features/settings/SecretCard.tsx", "src/lib/secret-card.ts"],
  },
  {
    id: "marked-sentence", title: "荧光笔划出要你定的那句", given: "answer-needs-you", after: "coordinator", enter: [], shows: "marker", also: ["quick-replies"],
    use: "The sentence that needs the user is drawn over with a marker once the reply is complete. Any answer, by a suggested reply or typed, fades the stroke.",
    code: ["src/ui/marker-text.tsx", "src/lib/marker-stroke.ts"],
  },
  {
    id: "code-card", title: "关联代码", given: "agent-asks-for-code", after: "coordinator", enter: [], shows: "code-card-code-1",
    use: "`code-add-folder` opens the folder picker, `code-add-github` takes owner/repo; `code-link` links it to the project and the agent goes on. `code-decline` goes on without it, `code-reopen` links it later.",
    code: ["src/features/preview/CodeCard.tsx", "src/lib/code-card.ts"],
  },
  {
    id: "takeover-card", title: "接管电脑", given: "agent-asks-for-takeover", after: "coordinator", enter: [], shows: "takeover-card-tk-1", also: ["takeover-open"],
    use: "Press `takeover-open` to open the computer screen and take control directly.",
    code: ["src/features/preview/TakeoverCard.tsx", "src/lib/takeover-card.ts"],
  },
  {
    id: "model-picker", title: "模型与推理强度", after: "coordinator", enter: [{ key: "mod+shift+m" }], shows: "model-picker-search",
    use: "Sources on the left, models on the right (`model-option-<id>`), effort at the foot (`effort-rail`). Applies to this conversation. `model-star-<id>` on a row adds the model to 常用 without choosing it.",
    code: ["src/features/conversation/ModelPickerControl.tsx", "src/features/conversation/FavoriteStar.tsx"],
  },
  {
    id: "model-fast", title: "Fast 与等级说明", given: "runtime-tells-more", after: "coordinator", enter: [{ key: "mod+shift+m" }], shows: "model-picker-fast-toggle", also: ["effort-option-high"],
    use: "Only for a model whose source reports `serviceTierDetails` and `thinkingDetails`. `model-picker-fast-toggle` switches the faster tier for this conversation; resting on a level says what it is for.",
    code: ["src/features/conversation/ModelPickerControl.tsx", "src/store/app-store/models.ts"],
  },
  {
    id: "task-approval", title: "任务等你同意", given: "runtime-tells-more", enter: [{ press: "worker-row-t-run" }], shows: "id:task-thread-tab-t-run >> question-panel", also: ["question-command", "question-answer"],
    use: "Rare: agents run with full access, so this only appears for a runtime or command that cannot. The panel above the task's message box shows the command and the runtime's own choices.",
    code: ["src/features/conversation/QuestionPanel.tsx", "src/lib/approval.ts", "src/lib/work-trace.ts", "src/features/tasks/TaskThreadTab.tsx"],
  },
  {
    id: "main-approval", title: "总管对话里等你同意", given: "task-asks-approval", after: "coordinator", enter: [], shows: "question-panel", also: ["question-command", "question-answer"],
    use: "The same panel in the Coordinator's conversation; the heading names the task that asks.",
    code: ["src/features/conversation/QuestionPanel.tsx", "src/lib/pending-question.ts"],
  },
  {
    id: "picture", title: "查看图片", after: "coordinator", enter: [{ press: "message-image-shot-1" }], shows: "media-viewer",
    use: "Pictures and videos of a message, full size. ← and → move, Esc closes.", code: ["src/features/conversation/MessageAttachments.tsx"],
  },
  {
    id: "reply-ui", title: "回答里的组件与图表", enter: [{ press: "project-open-p1" }], shows: "reply-card",
    use: "An answer can hold cards, sliders, tabs, tables, charts, diagrams, pages and `widget` fences (an HTML fragment drawn without a frame); moving a slider updates everything that uses its value.",
    code: ["src/features/conversation/ReplyUi.tsx", "src/features/conversation/ReplyCharts.tsx", "src/features/conversation/LiveBlocks.tsx", "src/ui/reply-markdown-styles.ts", "src/lib/reply-ui/parse.ts", "src/lib/widget.ts"],
  },
  {
    id: "voice", title: "语音输入", given: "system-speech", after: "coordinator", enter: [{ press: "composer-mic-btn" }], shows: "voice-controls",
    use: "Words land in the message box. `voice-done` keeps them, Esc drops them; holding the shortcut set in 设置 → 语音 works too.",
    code: ["src/features/conversation/VoiceControls.tsx", "src/lib/voice-prefs.ts"],
  },
  {
    id: "voice-fallback", title: "语音模型没连上", given: "speech-model-unavailable", after: "coordinator", enter: [{ press: "composer-mic-btn" }], shows: "voice-fallback-notice",
    use: "`voice-use-system` goes on with the speech recognition of the system.", code: ["src/features/conversation/VoiceControls.tsx"],
  },
  {
    id: "quota-exhausted", title: "全部账号用完", given: "every-account-at-its-limit", enter: [{ press: "nav-coordinator" }, { press: "recap-toggle-ex-1" }], shows: "quota-exhausted-ex-1",
    use: "Says how many tasks wait and until when; opened, it lists the accounts and what used the most.", code: ["src/features/conversation/QuotaRecapDivider.tsx"],
  },
  {
    id: "find", title: "在对话中查找", after: "coordinator", enter: [{ key: "mod+f" }], shows: "find-bar",
    use: "Type, ↩ next match, ⇧↩ previous, Esc closes.", code: ["src/features/conversation/ConversationFind.tsx"],
  },
  {
    id: "task", title: "右侧面板 → 任务标签页", enter: [{ press: "worker-row-t-merge" }], shows: "oar-work-group", optional: ["helper-inspector"],
    use: "A tab in the right panel, one per task, beside the conversation. A message sent here goes to that agent; `task-thread-menu-btn` renames, copies the link, archives.",
    code: ["src/features/tasks/TaskThreadTab.tsx", "src/features/conversation/ConversationSurface.tsx", "src/features/conversation/conversation-timeline.ts", "src/lib/task-artifact-anchors.ts", "src/features/tasks/TaskThreadBanners.tsx", "src/features/conversation/SharedComposerShell.tsx", "src/ui/task-menu.ts"],
  },
  {
    id: "task-steps", title: "任务的每一步", after: "task", enter: [{ scroll: "task-thread-scroll-t-merge", by: -500 }, { press: "trace-turn" }, { press: "work-tool-row >> nth=0" }], shows: "work-tool-card",
    use: "Pressing a step shows its command, output or diff; pressing again closes it.", code: ["src/features/conversation/WorkTrace.tsx"],
  },
  {
    id: "task-computer-offline", title: "执行电脑离线", given: "task-computer-offline", enter: [{ press: "worker-row-t-merge" }], shows: "machine-handoff-banner",
    use: "Continue the task on another computer that is online.", code: ["src/features/shell/MachineHandoffBanner.tsx"],
  },
  {
    id: "task-account-limit", title: "任务的账号到达上限", given: "task-account-at-its-limit", enter: [{ press: "worker-row-t-merge" }], shows: "task-account-limit-notice",
    use: "A card, because there is something to decide: one button per account that still has room moves the task there. `task-quota-resume-enable` turns the automatic continue back on.", code: ["src/features/tasks/TaskLimitNotice.tsx", "src/features/tasks/TaskAccountControls.tsx"],
  },
  {
    id: "task-limit-line", title: "任务等额度恢复", given: "task-waits-for-quota", enter: [{ press: "worker-row-t-merge" }], shows: "task-limit-line",
    use: "Nothing to decide, so one grey line at the end of the task says when it continues. `task-account-limit-model` opens the task with its model picker, which also offers to sign in to another account; `task-quota-resume-cancel` stops the automatic continue.", code: ["src/features/tasks/TaskLimitNotice.tsx", "src/features/conversation/ModelPickerControl.tsx"],
  },
  {
    id: "task-limit-models", title: "任务等额度时换模型", after: "task-limit-line", enter: [{ press: "task-account-limit-model" }], shows: "model-picker-notice",
    use: "The task opens with its model picker. The first row says which account ran out; `model-picker-sign-in` signs in to another one.", code: ["src/features/conversation/ModelPickerControl.tsx", "src/features/tasks/TaskLimitNotice.tsx"],
  },
  {
    id: "task-waiting", title: "还没开工的任务", after: "panel-tasks", enter: [{ press: "task-row-t-queue" }], shows: "task-before-log",
    use: "Before the first record: state, model and computer, one per line. The link `cairn://todo/<id>` opens any task too.", code: ["src/features/tasks/TaskBeforeLog.tsx"],
  },
  {
    id: "task-archived", title: "已归档任务", given: "task-archived", after: "panel-tasks", enter: [{ press: "tasks-section-archived" }, { press: "task-row-t-arch" }], shows: "task-archived-overlay", also: ["task-archived-restore-btn"],
    use: "Archived tasks open read-only with a frosted restore overlay over the composer; `task-archived-restore-btn` restores the task so it can continue.", code: ["src/features/tasks/TaskThreadTab.tsx", "src/features/shell/RightPanel.tsx", "src/features/tasks/TaskSelectionBar.tsx"],
  },
  {
    id: "question", title: "问题卡", enter: [{ press: "project-open-p2" }], shows: "question-panel",
    use: "Pick with 1–9 or a click, or type another answer in the message box. ↩ goes to the next question and sends after the last; Esc dismisses.",
    code: ["src/features/conversation/QuestionPanel.tsx", "src/lib/pending-question.ts"],
  },
  {
    id: "rename-task", title: "重命名任务", after: "task", enter: [{ key: "mod+alt+r" }], shows: "rename-task-sheet",
    use: "Also in the right-click menu of every task row. ↩ saves.", code: ["src/features/tasks/RenameTaskSheet.tsx"],
  },
  {
    id: "search", title: "搜索与操作", enter: [{ key: "mod+k" }], shows: "search-palette", also: ["search-palette-overlay"],
    use: "Finds tasks and projects and runs every action of the app. Tab moves between 全部, 任务, 项目 and 操作.",
    code: ["src/features/shell/SearchPalette.tsx", "src/lib/search-items.ts"],
  },
  {
    id: "machine-popover", title: "执行电脑", enter: [{ press: "place-menu-trigger" }], shows: "place-popover-window", also: ["place-popover-list"],
    use: "Where new tasks run: 自动 or one computer. Its foot connects another computer and opens the accounts.", code: ["src/features/shell/Sidebar.tsx", "src/lib/machine-popover.ts"],
  },
  {
    id: "tray", title: "菜单栏面板", enter: [{ key: "mod+shift+s" }], shows: "tray-popover", also: ["tray-status-card"],
    use: "The menu bar icon opens it too: computers, accounts, keep awake, run tasks here.", code: ["src/features/shell/TrayPopover.tsx", "src/lib/tray-status.ts"],
  },
  {
    id: "new-project", title: "新建项目", enter: [{ press: "new-project-btn" }], shows: "create-project-sheet",
    use: "Name and description are enough. `code-add-folder` or `code-add-github` links code, now or later in the project settings. ⌘↩ creates.", code: ["src/features/projects/CreateProjectSheet.tsx", "src/features/preview/CodeSource.tsx"],
  },
  {
    id: "connection-lost", title: "连不上服务器", given: "server-unreachable", enter: [], shows: "connection-notice",
    use: "The last synced content stays readable; it goes away by itself once the server answers.", code: ["src/features/shell/ConnectionNotice.tsx"],
  },
  {
    id: "toast", title: "操作结果提示", after: "task", enter: [{ key: "mod+k" }, { type: "复制链接", into: "label:搜索内容" }, { key: "enter" }], shows: "toast-banner",
    use: "One line about what was just done, for a few seconds, top right. `showToast` raises it from anywhere; every notice in that corner is a `NoticePill`.", code: ["src/features/shell/ToastBanner.tsx", "src/ui/notice-pill.tsx", "src/lib/toast.ts"],
  },
  {
    id: "updated", title: "已更新到新版本", given: "just-updated", enter: [], shows: "updated-notice",
    use: "The first start of a new version. `updated-notice-open` opens `changelog-sheet`.", code: ["src/features/shell/UpdatedNotice.tsx"],
  },
  {
    id: "changelog", title: "更新内容", given: "just-updated", enter: [{ press: "updated-notice-open" }], shows: "changelog-sheet",
    use: "In-app release notes sheet with the update channel badge, notes list, and a dynamic GitHub Releases link.", code: ["src/features/shell/UpdatedNotice.tsx", "src/lib/app-update.ts"],
  },
  {
    id: "machine-asks-to-join", title: "有电脑请求加入", given: "another-computer-asks-to-join", enter: [], shows: "machine-enrollment-sheet",
    use: "Compare the code with the one on the other computer, then allow or refuse.", code: ["src/features/settings/MachineEnrollmentSheet.tsx"],
  },
  {
    id: "disk-card", title: "磁盘提醒", enter: [], shows: "disk-card",
    use: "Appears at the sidebar's foot when a computer is almost full.", code: ["src/features/settings/DiskCard.tsx", "src/lib/disk-notice.ts"],
  },
  {
    id: "disk-cleanup", title: "清理空间", after: "disk-card", enter: [{ press: "disk-card-open" }], shows: "disk-cleanup-sheet", also: [],
    use: "Untick what to keep; ⌘↩ clears the rest and reports what was freed.", code: ["src/features/settings/DiskCleanupSheet.tsx"],
  },
  {
    id: "panel-tasks", title: "右侧面板 → 任务", enter: [{ key: "alt+shift+mod+t" }], shows: "tasks-section-needs_input", also: ["right-panel"],
    use: "Every task by state. ⌘. shows or hides the panel, ⌘W closes the tab, ⌘1–9 picks a tab.", code: ["src/features/shell/RightPanel.tsx"],
  },
  {
    id: "panel-outputs", title: "右侧面板 → 成果", after: "task", enter: [{ key: "alt+shift+mod+o" }], shows: "outputs-list",
    use: "Pages, pictures, videos and files made in this conversation. A page opens in its own tab. `right-annotate-btn` (`media-viewer-annotate` for a picture) lets you click a place and write what should change; the note waits above the composer and goes with the next message.", code: ["src/features/shell/RightPanel.tsx", "src/features/preview/AnnotatedPage.tsx", "src/features/preview/NoteParts.tsx", "src/lib/annotate-page.ts", "src/lib/outputs.ts"],
  },
  {
    id: "task-app", title: "试用任务做的网页应用", given: "task-made-an-app", after: "task", enter: [{ press: "task-app-open-t-merge" }], shows: "task-app-page", also: ["right-app-menu", "right-annotate-btn"],
    use: "A task that made something with a server offers it as a card below its reply and in Outputs. The button starts the app on the task's computer and opens it in this tab; leaving the tab for 30 minutes, `停止`, archiving the task or quitting Cairn ends it. `right-app-menu` reloads, opens the browser, shows the output or stops it; `right-annotate-btn` writes on the running page.",
    code: ["src/features/tasks/TaskApp.tsx", "src/store/app-store/task-apps.ts", "src/lib/task-app.ts"],
  },
  {
    id: "panel-computers", title: "右侧面板 → 远程桌面与浏览器", enter: [{ key: "alt+shift+mod+c" }], shows: "computer-machine-m1",
    use: "Live desktops and browsers of each computer; opening one shows its screen in a tab.", code: ["src/features/shell/RightPanel.tsx", "src/lib/machine-surfaces.ts"],
  },
  {
    id: "computer-live", title: "看着 Cairn 操作一台电脑", enter: [{ key: "alt+shift+mod+b" }], shows: "computer-live-switch", also: ["computer-live-takeover-overlay"], optional: ["browser-blank-overlay"],
    use: "The picture is live and shows where Cairn acts. Clicking the picture or pressing Escape hands the mouse and keyboard to the user and back; the single glass machine capsule at the foot switches browser hosts.",
    code: ["src/features/preview/ComputerLive.tsx", "src/lib/desktop-screen-script.ts", "src/lib/cairn-pointer.ts"],
  },
  {
    id: "mobile-live", title: "手机与模拟器实时画面", after: "panel-computers", enter: [{ press: "mobile-device-row-m-ios-sim" }], shows: "mobile-live-view", also: ["mobile-bezel-canvas", "mobile-live-switch", "mobile-live-takeover-overlay"],
    use: "Ultra-thin 2D phone bezel viewport for iOS and Android devices with quiet Back/Home/Screenshot actions and Cairn's shared Cairn/你 takeover switch below the frame.",
    code: ["src/features/preview/MobileLiveView.tsx", "src/lib/mobile-bezel.ts", "src/lib/mobile-device.ts", "src/ui/takeover-seat.tsx"],
  },
  {
    id: "panel-terminal", title: "右侧面板 → 终端", enter: [{ key: "ctrl+shift+`" }], shows: "terminal-pane",
    use: "A shell in this conversation's folder on the computer that runs it.", code: ["src/features/shell/RightPanel.tsx"],
  },
  {
    id: "panel-memory", title: "右侧面板 → 记忆", enter: [{ key: "alt+shift+mod+m" }], shows: "memory-search",
    use: "What Cairn remembers for this project and for all. Pressing a row edits it.", code: ["src/features/settings/Memories.tsx", "src/lib/memory-preview.ts"],
  },
  {
    id: "panel-side-chat", title: "右侧面板 → 侧边对话", enter: [{ press: "right-toggle-btn" }, { press: "right-newtab-btn" }, { press: "right-newtab-option-side-chat" }], shows: "side-chat-tab",
    use: "Read-only multi-turn side chat in a right-panel tab without mutating main conversation history. Triggered from + menu or /side-chat (/btw).", code: ["src/features/conversation/SideChatTab.tsx", "src/features/conversation/SharedComposerShell.tsx"],
  },
  {
    id: "memory-edit", title: "编辑记忆", after: "panel-memory", enter: [{ press: "memory-row-mem-3" }], shows: "memory-sheet",
    use: "Change the text, ⌘↩ saves; 删除 removes it.", code: ["src/features/settings/Memories.tsx"],
  },
  {
    id: "panel-new-tab", title: "右侧面板 → 新标签页", enter: [{ key: "mod+t" }], shows: "new-tab-page",
    use: "Choose what the tab shows. The + button lists the same kinds as a menu.", code: ["src/features/shell/RightPanel.tsx"],
  },
  {
    id: "account-menu", title: "Account menu", enter: [{ press: "open-settings-btn" }], shows: "account-menu-popover",
    use: "Avatar menu in the sidebar footer with Settings, Shortcuts (⌘/), Documentation, Feedback, Onboarding, and Changelog.", code: ["src/features/settings/AccountMenu.tsx", "src/features/shell/Sidebar.tsx"],
  },
  {
    id: "feedback", title: "意见反馈", after: "account-menu", enter: [{ press: "account-menu-feedback" }], shows: "feedback-sheet",
    use: "Describe the problem and attach files via the + button (recent logs are always included). ⌘↩ opens a preview showing the message, attachments, environment, and log tag before submitting; ↵ or Submit sends with a button spinner, keeping the draft on failure for retry, and settles with an optional GitHub issue link.",
    code: ["src/features/shell/FeedbackSheet.tsx", "src/features/shell/FeedbackAttachmentsBar.tsx", "src/api/feedback.ts", "src/features/settings/AccountMenu.tsx"],
  },
  {
    id: "shortcuts", title: "快捷键", enter: [{ key: "mod+/" }], shows: "shortcuts-sheet",
    use: "Every keyboard shortcut.", code: ["src/features/shell/ShortcutsSheet.tsx"],
  },
  {
    id: "settings", title: "设置", enter: [{ key: "mod+," }], window: "settings", shows: "settings-window", also: ["settings-page"],
    use: "A window of its own. `settings-global-search` filters the pages.", code: ["src/features/settings/SettingsWindow.tsx", "src/ui/settings-parts.tsx"],
  },
  settings("general", "通用", "check-update-btn", "Server and account, run tasks on this computer, updates, appearance, notifications, keep awake.", ["src/features/settings/SettingsWindow.tsx"], ["awake-mode-picker"]),
  {
    id: "settings-update", title: "应用更新", after: "settings-general", window: "settings", enter: [{ press: "check-update-btn" }], shows: "settings-update-popover",
    use: "Compact update popover with channel badge, single status line, progress bar when downloading, and one action button.", code: ["src/features/settings/SettingsWindow.tsx", "src/lib/app-update.ts"],
  },
  {
    id: "switch-server", title: "切换服务器", after: "settings-remote", window: "settings", enter: [{ press: "switch-server-btn" }], shows: "server-sheet",
    use: "Saved servers and the sign-in form for another one.", code: ["src/features/settings/SettingsWindow.tsx", "src/features/shell/SignInForm.tsx"],
  },
  {
    id: "unlock-this-mac", title: "锁屏时解锁这台 Mac", given: "desktop-app", after: "settings-general", window: "settings", enter: [{ press: "macos-unlock-save-btn" }], shows: "macos-unlock-sheet",
    use: "Name and password, kept in the keychain of this Mac, so agents can use the desktop while it is locked.", code: ["src/features/settings/SettingsWindow.tsx"],
  },
  settings("usage", "用量", "usage-chart-card", "Tokens and cost by day, model, project and computer. The share button makes a picture.", ["src/features/settings/UsageSection.tsx", "src/lib/usage-model.ts", "src/lib/usage-share-card.ts"], ["settings-usage-section"]),
  {
    id: "usage-share", title: "分享用量", after: "settings-usage", window: "settings", enter: [{ press: "usage-export-open-btn" }], shows: "usage-share-popover",
    use: "Copy or save the picture; names can be hidden.", code: ["src/features/settings/UsageSection.tsx", "src/lib/usage-share-card.ts"],
  },
  settings("projects", "项目", "settings-project-row-p1", "All projects and the archived ones. Pressing one opens its page.", ["src/features/projects/ProjectsSection.tsx"]),
  {
    id: "project-page", title: "项目页", after: "settings-projects", window: "settings", enter: [{ press: "settings-project-row-p1" }], shows: "project-settings-detail-p1",
    use: "Name, icon, description, instructions, memories, repositories and archive.",
    code: ["src/features/projects/ProjectDetails.tsx", "src/features/projects/ProjectRepositories.tsx", "src/features/projects/ProjectIconPicker.tsx", "src/features/settings/Memories.tsx"],
  },
  {
    id: "project-delete", title: "设置 → 项目 → 删除确认", after: "settings-projects", window: "settings", enter: [{ press: "project-delete-permanent-p-old" }], shows: "project-delete-sheet",
    use: "Confirms permanent deletion of an archived project; `project-delete-sheet-cancel` closes it and `project-delete-sheet-confirm` deletes.",
    code: ["src/features/projects/ProjectsSection.tsx"],
  },
  {
    id: "add-repository", title: "添加仓库", after: "project-page", window: "settings", enter: [{ press: "project-repo-add" }], shows: "add-repo-sheet",
    use: "A second GitHub repository for this project.", code: ["src/features/projects/ProjectRepositories.tsx"],
  },
  {
    id: "project-icon", title: "项目图标与颜色", after: "project-page", window: "settings", enter: [{ press: "project-icon-btn" }], shows: "project-icon-popover",
    use: "Search an icon and pick one of the seven colours.", code: ["src/features/projects/ProjectIconPicker.tsx", "src/lib/project-colors.ts"],
  },
  settings("models", "模型与账号", "models-split-card", "Default model, accounts by vendor with their limits, model services, favourites.", ["src/features/settings/ModelsSection.tsx", "src/features/settings/AccountParts.tsx", "src/features/shell/AsyncCollection.tsx"]),
  {
    id: "add-provider", title: "添加模型来源", after: "settings-models", window: "settings", enter: [{ press: "provider-add" }], shows: "provider-sheet",
    use: "Subscription, API key, OpenAI-compatible service or a local model.", code: ["src/features/settings/ProviderChoices.tsx", "src/features/settings/ProviderSubscriptionTab.tsx"],
  },
  {
    id: "edit-api-key-provider", title: "编辑 API Key 服务商", after: "settings-models", window: "settings", enter: [{ press: "source-minimax-cn" }, { press: "api-key-provider-edit-minimax-cn" }], shows: "api-key-provider-edit-sheet",
    use: "Update API key, Base URL, protocol, auth header mode, and model list for a configured API-key provider.", code: ["src/features/settings/ApiKeyProviderCard.tsx"],
  },
  {
    id: "delete-api-key-provider", title: "删除 API Key 服务商", after: "settings-models", window: "settings", enter: [{ press: "source-minimax-cn" }, { press: "api-key-provider-delete-minimax-cn" }], shows: "api-key-provider-delete-sheet",
    use: "Confirm and delete a configured API-key provider from Settings.", code: ["src/features/settings/ApiKeyProviderCard.tsx"],
  },
  {
    id: "auto-switch", title: "多账号策略", after: "settings-models", window: "settings", enter: [{ press: "source-claude" }], shows: "multi-account-policy-menu",
    use: "On by default. Toggling saves directly without a confirmation dialog; a task moves to the next account of the same vendor after its current turn.", code: ["src/features/settings/ModelsSection.tsx", "src/features/settings/MultiAccountPolicyRow.tsx"],
  },
  {
    id: "account-login", title: "登录账号", after: "settings-models", window: "settings", enter: [{ press: "source-codex" }, { press: "account-add" }, { choose: "网页登录" }], shows: "account-login-sheet",
    use: "Opens the vendor's page and waits; a code from that page goes into `account-login-code`.", code: ["src/features/settings/AccountLoginSheet.tsx"],
  },
  {
    id: "rename-account", title: "重命名账号", after: "settings-models", window: "settings", enter: [{ press: "source-claude" }, { press: "account-menu-acc-claude-2 >> nth=0" }, { choose: "重命名…" }], shows: "account-rename-sheet",
    use: "The name shown for this account everywhere.", code: ["src/features/settings/ModelsSection.tsx"],
  },
  {
    id: "limit-reset", title: "用掉一次额度重置", given: "runtime-tells-more", after: "settings-models", window: "settings", enter: [{ press: "source-codex" }], shows: "limit-reset-acc-codex-1", also: ["limit-reset-use-acc-codex-1"],
    use: "How many limit resets this account has and when the nearest one ends. `limit-reset-use-<id>` asks each time, then spends the one that ends first.",
    code: ["src/features/settings/LimitResetRow.tsx", "src/features/settings/ModelsSection.tsx"],
  },
  settings("machines", "设备", "settings-machines-section", "Connected devices plus unified local capabilities: CuaDriver desktop permissions, Browser / Browser MCP control, and Mobile MCP / iPhone Use stdio presets.", ["src/features/settings/MachinesSection.tsx", "src/ui/cua-permissions-card.tsx", "src/lib/local-capabilities.ts"]),
  {
    id: "runtime-list-updates", title: "设备 → 运行环境更新与补齐弹窗", given: "runtime-tells-more", after: "settings-machines", window: "settings", enter: [{ press: "runtime-list-update-trigger" }], shows: "runtime-list-update-popover",
    use: "Compact glass popover matching General updates: lists available runtime updates and cross-machine union gaps with muted missing entries, unified 3px progress bar, and one-click sync/update actions.",
    code: ["src/features/settings/MachinesSection.tsx", "src/lib/runtime-updates.ts"],
  },
  {
    id: "machine-page", title: "电脑页", after: "settings-machines", window: "settings", enter: [{ press: "inspect-m1" }], shows: "machine-detail-m1",
    use: "Hardware, agent tools and updates, accounts; remove the computer from its menu.", code: ["src/features/settings/MachinesSection.tsx"],
  },
  {
    id: "runtime-detail-updates", title: "电脑页 → 运行环境更新弹窗", after: "machine-page", window: "settings", enter: [{ press: "runtime-detail-update-trigger" }], shows: "runtime-detail-update-popover",
    use: "Compact glass popover for one device's runtime updates, missing union targets, check updates, and unified 3px progress bar.",
    code: ["src/features/settings/MachinesSection.tsx", "src/lib/runtime-updates.ts"],
  },
  {
    id: "install-progress", title: "电脑页 → 安装进度", given: "runtime-tells-more", after: "machine-page", window: "settings", enter: [], shows: "install-progress-codex",
    use: "While an agent tool installs or updates: the step, how much is done, and the reason when it fails.",
    code: ["src/features/shell/InstallProgressLine.tsx", "src/features/settings/MachinesSection.tsx"],
  },
  {
    id: "rename-machine-account", title: "电脑页 → 重命名账号", after: "machine-page", window: "settings", enter: [{ press: "label:备用 的操作" }, { choose: "重命名…" }], shows: "machine-account-rename-sheet",
    use: "Same name as in 模型与账号.", code: ["src/features/settings/MachinesSection.tsx"],
  },
  {
    id: "add-machine", title: "添加执行机", after: "settings-machines", window: "settings", enter: [{ press: "machines-add-btn" }], shows: "add-machine-sheet",
    use: "Top Tailscale auto-discovery with one-click connect, shared server URL picker, and two manual tabs (desktop computer or headless CLI).", code: ["src/features/settings/AddRunnerSheet.tsx", "src/features/settings/MachinesSection.tsx"],
  },
  {
    id: "local-mcp", title: "接入本机设备 MCP", after: "settings-machines", window: "settings", enter: [{ press: "local-mcp-setup-mobile-mcp" }], shows: "local-mcp-sheet",
    use: "Pre-filled stdio command and args for Mobile MCP or iPhone Use, submitting a team stdio MCP connector.", code: ["src/features/settings/MachinesSection.tsx", "src/lib/local-capabilities.ts"],
  },
  settings("web-search", "联网搜索", "web-search-section", "Which search engine tasks use, and the engines with their keys.", ["src/features/settings/WebSearchSection.tsx"]),
  {
    id: "search-engine", title: "设置搜索引擎", after: "settings-web-search", window: "settings", enter: [{ press: "web-search-config-tavily" }], shows: "web-search-sheet",
    use: "Key or address, a connection test, and whether it takes part.", code: ["src/features/settings/WebSearchSection.tsx"],
  },
  settings("advanced", "高级", "advanced-section", "Lists the advanced pages; `settings-nav-<page>` opens one, `settings-title-advanced` or Back returns.", ["src/features/settings/AdvancedSection.tsx", "src/lib/settings-nav.ts"]),
  settings("tracing", "追踪", "tracing-section", "Where conversations and tasks are traced (Langfuse or any OTLP address), the switch, the last delivery and what is sent.", ["src/features/settings/TracingSection.tsx", "src/lib/tracing.ts", "src/store/tracing.ts"]),
  {
    id: "tracing-connection", title: "连接追踪服务", after: "settings-tracing", window: "settings", enter: [{ press: "tracing-connect" }], shows: "tracing-sheet",
    use: "Service, address and keys, a connection test, and removal.", code: ["src/features/settings/TracingSection.tsx"],
  },
  settings("voice", "语音", "voice-settings-section", "Engine, language, microphone trigger and vocabulary.", ["src/features/settings/VoiceSection.tsx", "src/features/conversation/VoiceControls.tsx", "src/lib/voice-prefs.ts", "src/features/settings/SpeakerSettings.tsx"]),
  {
    id: "speaker-service", title: "设置朗读服务", after: "settings-voice", window: "settings", enter: [{ press: "speaker-config-gemini" }], shows: "speaker-sheet",
    use: "API key, voice picker, key refusal check, and removal.", code: ["src/features/settings/SpeakerSettings.tsx", "src/lib/reply-speaker.ts"],
  },
  settings("automations", "自动化", "settings-automations-section", "Scheduled messages. `automation-new` or a template opens the form.", ["src/features/settings/AutomationsSection.tsx", "src/features/settings/AutomationLedgerPanel.tsx", "src/lib/automation-ledger.ts", "src/lib/automation-templates.ts"]),
  {
    id: "automations-ledger", title: "自动化运行台账", after: "settings-automations", window: "settings", enter: [{ press: "automations-tab-ledger" }], shows: "automations-ledger-panel",
    use: "Inspect recent automation runs and webhook deliveries, expand failure reasons and payload summaries, and retry.", code: ["src/features/settings/AutomationLedgerPanel.tsx", "src/lib/automation-ledger.ts"],
  },
  {
    id: "new-automation", title: "新建自动化", after: "settings-automations", window: "settings", enter: [{ press: "automation-new" }, { choose: "手动创建" }], shows: "automation-sheet",
    use: "What to do, where and when. The summary line says the next run.", code: ["src/features/settings/AutomationsSection.tsx", "src/lib/automation-cadence.ts"],
  },
  settings("skills", "技能", "settings-skills-section", "Skills by source, each can be switched off, and the instructions given to every agent.", ["src/features/settings/SkillsSection.tsx"]),
  {
    id: "import-skill", title: "导入技能", after: "settings-skills", window: "settings", enter: [{ press: "skill-import" }], shows: "skill-sheet",
    use: "A GitHub address or folder.", code: ["src/features/settings/SkillsSection.tsx"],
  },
  {
    id: "global-instructions", title: "通用指令", after: "settings-skills", window: "settings", enter: [{ press: "instructions-edit" }], shows: "instructions-sheet",
    use: "Text every agent gets. ⌘↩ saves.", code: ["src/features/settings/ConnectSheets.tsx"],
  },
  settings("git", "Git", "git-autofix-summary", "Branch prefix, automatic fixes for pull requests, one block per project.", ["src/features/projects/GitSection.tsx", "src/features/projects/ProjectGitSettings.tsx", "src/features/projects/ProjectBaseBranchPicker.tsx", "src/store/git-settings.ts"]),
  {
    id: "base-branch", title: "基础分支", after: "project-page", window: "settings", enter: [{ press: "project-base-branch-trigger-p1" }], shows: "project-base-branch-popover",
    also: ["project-base-branch-panel"], use: "Branches read from the repository; type to filter.", code: ["src/features/projects/ProjectBaseBranchPicker.tsx", "src/lib/project-branches.ts"],
  },
  {
    id: "worktrees", title: "工作树", after: "settings-git", window: "settings", enter: [{ press: "git-worktrees-open" }], shows: "git-worktrees",
    use: "Working copies on every computer, their size and task; clean up the unused ones.", code: ["src/features/projects/Worktrees.tsx", "src/lib/worktrees.ts"],
  },
  settings("apps", "应用", "settings-apps-section", "Connected apps and the catalogue. `catalog-add-<id>` connects one.", ["src/features/settings/AppsSection.tsx", "src/lib/mcp-directory.ts"]),
  {
    id: "custom-app", title: "自定义 MCP", after: "settings-apps", window: "settings", enter: [{ press: "apps-custom" }], shows: "custom-app-sheet",
    use: "Name and address of an MCP server of your own.", code: ["src/features/settings/AppsSection.tsx"],
  },
  {
    id: "connector-detail", title: "连接器详情", after: "settings-apps", window: "settings", enter: [{ press: "app-inspect-mcp-1" }], shows: "connector-detail-sheet",
    use: "Shows a connected app's status, tools, rename, reconnect, and disconnect actions.", code: ["src/features/settings/ConnectorDetailSheet.tsx", "src/features/settings/AppsSection.tsx"],
  },
  {
    id: "connect-github", title: "连接 GitHub", given: "nothing-connected", after: "settings-apps", window: "settings", enter: [{ press: "catalog-add-github" }], shows: "github-sheet",
    use: "Type the shown code on GitHub's page; the sheet closes by itself.", code: ["src/features/settings/AppsSection.tsx"],
  },
  {
    id: "composio-key", title: "Composio 密钥", given: "nothing-connected", after: "settings-apps", window: "settings", enter: [{ press: "catalog-add-gmail" }], shows: "composio-sheet",
    use: "Asked once, by the first app that connects through Composio.", code: ["src/features/settings/AppsSection.tsx"],
  },
  settings("im", "消息渠道", "im-connect-slack", "Slack and WeChat, and the people waiting to be let in.", ["src/features/settings/SettingsWindow.tsx", "src/features/settings/ConnectSheets.tsx"]),
  {
    id: "connect-slack", title: "连接 Slack", after: "settings-im", window: "settings", enter: [{ press: "im-connect-slack" }], shows: "slack-sheet",
    use: "Two tokens from the Slack app.", code: ["src/features/settings/ConnectSheets.tsx"],
  },
  {
    id: "connect-wechat", title: "连接微信", given: "nothing-connected", after: "settings-im", window: "settings", enter: [{ press: "im-connect-wechat" }], shows: "wechat-sheet",
    use: "Scan the code with WeChat; an expired one is replaced with a button.", code: ["src/features/settings/ConnectSheets.tsx"],
  },
  settings("remote", "连接与迁移", "remote-add-device-btn", "Unified server connection, migration wizard with target discovery, reachable addresses, and paired devices.", ["src/features/settings/RemoteSection.tsx", "src/features/settings/ServerConnectionSheet.tsx", "src/lib/paired-devices.ts"]),
  {
    id: "pair-device", title: "配对客户端设备", after: "settings-remote", window: "settings", enter: [{ press: "remote-add-device-btn" }], shows: "pairing-sheet",
    use: "A one-time code or QR for pairing a client phone or view/chat-only desktop.", code: ["src/features/settings/ConnectSheets.tsx"],
  },
  {
    id: "self-host-relay", title: "远程接入方式", after: "settings-remote", window: "settings", enter: [{ press: "remote-access-guide-btn" }], shows: "relay-guide-sheet",
    use: "Top SegmentedControl switcher for 4 remote access paths (Tailscale, NAT VPS frp relay, SSH reverse tunnel, Cloudflare Workers E2EE relay), per-tab Copy for AI prompt, and docs link.", code: ["src/features/settings/SettingsWindow.tsx", "src/features/settings/RemoteAccessGuideSheet.tsx"],
  },
  settings("secrets", "密钥", "secret-row-sec-1", "Names of the secrets agents may use; values are never shown.", ["src/features/settings/SettingsWindow.tsx"]),
  {
    id: "change-secret", title: "更换密钥的值", after: "settings-secrets", window: "settings", enter: [{ press: "secret-row-sec-1" }, { press: "secret-change" }], shows: "secret-value-sheet",
    use: "Writes a new value; the old one is never shown.", code: ["src/features/settings/ConnectSheets.tsx"],
  },
  {
    id: "new-secret", title: "新建密钥", after: "settings-secrets", window: "settings", enter: [{ press: "secret-new" }], shows: "secret-sheet",
    use: "Name, value and how agents receive it.", code: ["src/features/settings/ConnectSheets.tsx"],
  },
  {
    id: "phone-home", title: "手机 → 首页", on: "phone", enter: [], shows: "phone-home", also: ["phone-tab-dock", "phone-tab-chat", "phone-tab-tasks", "phone-tab-tabs", "phone-sessions", "phone-drawer-btn", "conversation-pane"],
    use: "Everything the desktop sidebar lists, as the first page. The box at the foot opens the Coordinator with the keyboard up.",
    code: ["src/features/shell/PhoneShell.mobile.tsx", "src/features/shell/PhoneHome.mobile.tsx", "src/features/shell/PhoneTabDock.mobile.tsx", "src/lib/phone-nav.ts"],
  },
  {
    id: "phone-drawer", title: "手机 → 左侧抽屉", on: "phone", after: "phone-home", enter: [{ press: "phone-drawer-btn" }], shows: "phone-drawer", also: ["phone-drawer-runners-btn", "phone-drawer-coordinator", "phone-drawer-all-threads", "phone-drawer-new-folder", "open-settings-btn"],
    use: "Slide-over workspace drawer matching desktop Sidebar with runner/search actions, Coordinator, collapsible folder/project tree, and account footer.",
    code: ["src/features/shell/PhoneDrawer.mobile.tsx", "src/features/shell/PhoneShell.mobile.tsx"],
  },
  {
    id: "phone-tasks", title: "手机 → Tasks", on: "phone", after: "phone-home", enter: [{ press: "phone-tab-tasks" }], shows: "phone-tasks", also: ["phone-tasks-title", "phone-tasks-actions", "phone-tasks-new"],
    use: "Standalone Tasks top-level tab with centered title, dual action capsule, grouped task stream, and dark skeleton rows.",
    code: ["src/features/tasks/PhoneTasks.mobile.tsx", "src/ui/loading.tsx", "src/features/shell/PhoneHome.mobile.tsx"],
  },
  {
    id: "phone-tabs", title: "手机 → 多标签工作区", on: "phone", after: "phone-home", enter: [{ press: "phone-tab-tabs" }], shows: "phone-tabs", also: ["phone-tabs-add", "phone-tab-view-tabs"],
    use: "Desktop-parity RightPanel multi-tab workspace with +, tab switcher, close controls, and shared RightTabBody.",
    code: ["src/features/shell/PhoneTabs.mobile.tsx", "src/features/shell/RightPanel.tsx", "src/features/shell/PhoneTabDock.mobile.tsx"],
  },
  {
    id: "phone-make", title: "手机 → Make 产物中心", on: "phone", after: "phone-tabs", enter: [{ press: "nav-make" }], shows: "phone-make", also: ["phone-make-filters", "phone-make-list"],
    use: "Cross-session artifact and output center with dismissible warm Hero card, category pills, featured card, and action sheet.",
    code: ["src/features/tasks/PhoneMake.mobile.tsx", "src/lib/outputs.ts", "src/lib/phone-nav.ts"],
  },
  {
    id: "phone-sessions", title: "手机 → 执行机与任务", on: "phone", after: "phone-home", enter: [{ press: "phone-sessions" }], shows: "phone-sessions-sheet", also: ["phone-sessions-close", "phone-sessions-refresh", "phone-sessions-new-folder", "phone-sessions-add-repo"],
    use: "Full-height dark modal listing cross-machine coding sessions, folder session creation, and repository binding.",
    code: ["src/features/shell/PhoneSessionsSheet.mobile.tsx", "src/ui/phone-sheet.tsx", "src/features/shell/PhoneHome.mobile.tsx"],
  },
  {
    id: "phone-conversation", title: "手机 → 对话", on: "phone", after: "phone-home", enter: [{ press: "phone-drawer-btn" }, { press: "phone-drawer-project-p3" }], shows: "conversation-scroll", also: ["phone-back", "phone-panels"],
    use: "Swipe from the left edge or `phone-back` returns. `phone-panels` lists the pages the desktop keeps in its right panel.",
    code: ["src/features/shell/PhoneShell.mobile.tsx", "src/features/conversation/ConversationMenus.tsx"],
  },
  {
    id: "phone-menu", title: "手机 → 菜单", on: "phone", after: "phone-conversation", enter: [{ press: "phone-panels" }], shows: "phone-menu",
    use: "Every native menu of the desktop is this sheet on a phone. A press outside closes it.",
    code: ["src/features/shell/PhoneMenu.mobile.tsx", "src/lib/popup-menu.ts", "src/ui/phone-sheet.tsx"],
  },
  {
    id: "phone-settings", title: "手机 → 设置", on: "phone", after: "phone-drawer", enter: [{ press: "open-settings-btn" }], shows: "phone-settings",
    use: "One row per settings page, `settings-nav-<id>`.",
    code: ["src/features/settings/PhoneSettings.mobile.tsx"],
  },
  {
    id: "stage-coordinator-portal",
    title: "放大阅读态总管灵动舱",
    after: "panel-tasks",
    enter: [{ press: "right-expand-btn" }],
    shows: "stage-portal-compact-pill",
    also: ["stage-portal-compact-btn", "stage-portal-history-btn"],
    optional: [
      "stage-portal-composer",
      "stage-portal-tail-popover",
      "stage-plus-popover",
      "stage-portal-needs-you-dot",
    ],
    use: "Liquid Glass Coordinator dock over expanded HTML previews, TaskApp tabs, and MediaViewer. Always starts as a compact glass pill (`stage-portal-compact-pill`), also while the Coordinator works, asks (`stage-portal-needs-you-dot`) or has replied; only hover, click, swipe, `⌘L`, or a new attachment or quote opens `stage-portal-composer`. `stage-portal-history-btn` or `⇧⌘L` toggles the floating conversation tail, and `Esc` dismisses layers in LIFO order.",
    code: [
      "src/features/shell/StageCoordinatorPortal.tsx",
      "src/lib/stage-portal.ts",
      "src/lib/stage-portal-actions.ts",
    ],
  },
  {
    id: "phone-settings-page", title: "手机 → 设置的一页", on: "phone", after: "phone-settings", enter: [{ press: "settings-nav-general" }], shows: "settings-page",
    use: "The same page as on the desktop; `phone-back` returns to the list.",
    code: ["src/features/settings/PhoneSettings.mobile.tsx", "src/features/settings/SettingsWindow.tsx"],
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

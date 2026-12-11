// Every screen an interface inventory captures. A recipe reaches one screen by the shortest real
// path: a fixture scenario (`?scenario=`), clicks, hover or text selection on it, or a live
// server (`live:` names a profile in SERVERS) with the state the screen needs.
// `covers` lists the ids from surfaces.mjs the capture shows; coverage.mjs fails on any id
// no successful capture covers.

const P = 'ZAQczKCu0MOAzC1ZqcFlX';
const DLG = '[role=dialog],[role=alertdialog]';
const MENU = '[role=menu]';
const POP = '[data-slot=popover-content]';
const SEL = '[data-slot=select-content]';
const ASIDE = 'aside.side-panel';
const tid = (p, id) => p.getByTestId(id).first();
const click = async (loc) => {
  await loc.click({ timeout: 6000 });
  await loc.page().waitForTimeout(400);
};

// Below 640px the sidebar lives behind the top bar's menu button.
const openSidebar = async (p, { variant }) => {
  if (variant.width < 500) await click(tid(p, 'narrow-menu'));
};

// The 2026-12-11 inventory (1440 light): [group, id, name, url, root, steps].
const FIRST = [

  ['设置', 'set-account', '设置 · 账号', '/app/settings/account?scenario=providers-fleet', DLG],
  ['设置', 'set-routing-providers', '设置 · 模型 · 服务商', '/app/settings/routing?scenario=model-routing', DLG],
  ['设置', 'set-routing-empty', '设置 · 模型 · 空状态', '/app/settings/routing?scenario=model-routing-empty', DLG],
  ['设置', 'set-provider-detail', '设置 · 服务商详情', '/app/settings/routing?scenario=providers-fleet&item=provider%3Aprov-anthropic', DLG],
  ['设置', 'set-routing-rules', '设置 · 模型 · 路由与常用', '/app/settings/routing?scenario=routing-settings&tab=routing', DLG],
  ['设置', 'set-machines', '设置 · 执行机', '/app/settings/machines?scenario=06', DLG],
  ['设置', 'set-machine-detail', '设置 · 执行机详情', '/app/settings/machines?scenario=machines-master-detail&machine=md-omarchy', DLG],
  ['设置', 'set-skills', '设置 · 技能', '/app/settings/skills?scenario=06', DLG],
  ['设置', 'set-skill-detail', '设置 · 技能详情', '/app/settings/skills?scenario=06', DLG, async (p) => { await click(p.locator('[data-testid^=skill-row]').first()); }],
  ['设置', 'set-mcp', '设置 · 应用 (MCP)', '/app/settings/mcp?scenario=07', DLG],
  ['设置', 'set-im', '设置 · 聊天应用', '/app/settings/im?scenario=providers-fleet', DLG],
  ['设置', 'set-remote', '设置 · 远程访问', '/app/settings/remote?scenario=01', DLG],
  ['设置', 'set-secrets', '设置 · 密钥与环境变量', '/app/settings/secrets?scenario=secrets-list', DLG],
  ['设置', 'set-search', '设置 · 搜索结果', '/app/settings/account?scenario=providers-fleet', DLG, async (p) => { await p.keyboard.type('color'); await p.waitForTimeout(500); }],
  ['路由对话框', 'project-new', '新建项目', '/app/project/new?scenario=01', DLG],
  ['路由对话框', 'project-settings', '项目设置', `/app/project/${P}/settings?scenario=r2-24c`, DLG],
  ['路由对话框', 'run-trace', '运行记录', '/app?scenario=run-trace&trace=1', DLG],
  ['路由对话框', 'usage', '用量', '/app/usage?scenario=home-c', DLG],
  ['页面', 'machine-authorize', '执行机授权页', '/app/machines/authorize?scenario=06', 'body'],
  ['页面', 'tray', '托盘面板', '/tray?scenario=home-c', 'body'],
  ['抽屉', 'drawer-details', '抽屉 · 详情', '/app?scenario=home-c&pane=tasks', ASIDE],
  ['抽屉', 'drawer-computer', '抽屉 · 电脑', '/app?scenario=home-c-computers&pane=machines', ASIDE],
  ['抽屉', 'drawer-advanced', '抽屉 · 高级（Coordinator，有异常）', '/app?scenario=run-trace&pane=memory', ASIDE],
  ['抽屉', 'drawer-advanced-project', '抽屉 · 高级（项目）', `/app?scenario=home-c&project=${P}&chat=1&pane=memory`, ASIDE],
  ['抽屉', 'drawer-memory', '抽屉 · 高级 › 记忆', '/app?scenario=home-c&pane=memory', ASIDE, async (p) => { await click(tid(p, 'advanced-row-memory')); }],
  ['抽屉', 'drawer-schedules', '抽屉 · 高级 › 定时', '/app?scenario=r3-93&pane=tasks&tab=scheduled', ASIDE],
  ['抽屉', 'drawer-made', '抽屉 · 高级 › 成果', '/app?scenario=home-c-made-many&pane=made', ASIDE],
  ['抽屉', 'drawer-trace', '抽屉 · 高级 › 运行记录', '/app?scenario=run-trace&pane=trace', ASIDE],
  ['抽屉', 'artifact-panel', '文件面板', '/app?scenario=chief-files-markdown&artifact=team-files/att-release-notes.md&artifactName=release-notes.md', ASIDE],
  ['设置表单', 'add-provider', '添加服务商', '/app/settings/routing?scenario=01', DLG, async (p) => { await click(tid(p, 'routing-add-provider')); }],
  ['设置表单', 'add-provider-custom', '添加服务商 · 自定义端点', '/app/settings/routing?scenario=01', DLG, async (p) => { await click(tid(p, 'routing-add-provider')); await click(p.getByRole('dialog').getByText('自定义端点').first()); }],
  ['设置表单', 'upstream-picker', '从上游选择模型', '/app/settings/routing?scenario=providers-fleet&item=provider%3Aprov-relay', DLG, async (p) => { await click(p.getByRole('button', { name: /从上游选择/ }).first()); }],
  ['设置表单', 'replace-cred', '更换凭据', '/app/settings/routing?scenario=providers-fleet&item=provider%3Aprov-anthropic', DLG, async (p) => { await click(tid(p, 'provider-more-actions')); await click(p.getByRole('menuitem', { name: /更换凭据/ }).first()); }],
  ['设置表单', 'model-test-result', '模型测试结果浮层', '/app/settings/routing?scenario=providers-fleet&item=provider%3Aprov-anthropic', POP, async (p) => { await click(tid(p, 'provider-test-all')); await p.waitForTimeout(800); await click(tid(p, 'model-test-result')); }],
  ['设置表单', 'add-machine', '添加执行机', '/app/settings/machines?scenario=06', DLG, async (p) => { await click(p.getByRole('button', { name: '添加执行机' }).first()); }],
  ['设置表单', 'new-skill', '新建技能', '/app/settings/skills?scenario=01', DLG, async (p) => { await click(p.getByRole('button', { name: /新建技能|新建/ }).first()); }],
  ['设置表单', 'import-skill', '导入技能', '/app/settings/skills?scenario=01', DLG, async (p) => { await click(tid(p, 'resource-import')); }],
  ['设置表单', 'mcp-connect', 'MCP · 连接 GitHub', '/app/settings/mcp?scenario=mcp-connect-github', DLG],
  ['设置表单', 'mcp-signin', 'MCP · 前往登录', '/app/settings/mcp?scenario=mcp-confirm-host', DLG],
  ['设置表单', 'mcp-add-server', 'MCP · 添加服务器', '/app/settings/mcp?scenario=mcp-add-server', DLG],
  ['设置表单', 'mcp-manage', 'MCP · 管理连接', '/app/settings/mcp?scenario=mcp-manage-needs-auth', DLG],
  ['设置表单', 'mcp-device', 'MCP · GitHub 设备码', '/app/settings/mcp?scenario=mcp-github-device-code', DLG],
  ['设置表单', 'composio-key', '配置 Composio 密钥', '/app/settings/mcp?scenario=01', DLG, async (p) => { await click(p.getByRole('button', { name: /Gmail/ }).first()); }],
  ['设置表单', 'secret-add', '添加密钥或环境变量', '/app/settings/secrets?scenario=secrets-list', DLG, async (p) => { await click(p.getByRole('button', { name: '新建', exact: true }).first()); }],
  ['设置表单', 'secret-bulk', '批量添加密钥', '/app/settings/secrets?scenario=secrets-list', DLG, async (p) => { await click(tid(p, 'secret-bulk')); }],
  ['确认框', 'confirm-del-machine', '删除执行机', '/app/settings/machines?scenario=06&machine=Kd8fG2hJ4mN9pQ1rStUvWx3', '[role=alertdialog]', async (p) => { await click(tid(p, 'machine-menu')); await click(tid(p, 'machine-menu-delete')); }],
  ['确认框', 'confirm-rm-provider', '移除服务商', '/app/settings/routing?scenario=model-routing', '[role=alertdialog]', async (p) => { await click(tid(p, 'provider-more-actions')); await click(p.getByRole('menuitem', { name: /移除/ }).first()); }],
  ['确认框', 'confirm-del-skill', '删除技能', '/app/settings/skills?scenario=06', '[role=alertdialog]', async (p) => { await click(tid(p, 'skill-row-menu')); await click(tid(p, 'skill-row-menu-delete')); }],
  ['确认框', 'confirm-del-schedule', '删除定时', '/app?scenario=r3-93&pane=tasks&tab=scheduled', '[role=alertdialog]', async (p) => { await click(tid(p, 'schedule-row-menu-button')); await click(p.getByRole('menuitem', { name: /删除/ }).first()); }],
  ['确认框', 'confirm-del-task', '删除任务', '/app?scenario=home-c&pane=tasks', '[role=alertdialog]', async (p) => { await click(tid(p, 'task-row-menu-button')); await click(p.getByRole('menuitem', { name: /删除/ }).first()); }],
  ['确认框', 'confirm-del-secret', '删除密钥', '/app/settings/secrets?scenario=secrets-list', '[role=alertdialog]', async (p) => { await click(tid(p, 'secret-menu')); await click(tid(p, 'secret-menu-delete')); }],
  ['确认框', 'confirm-rotate-webhook', '轮换 Webhook 地址', '/app?scenario=r3-93&pane=tasks&tab=scheduled', '[role=alertdialog]', async (p) => { await click(p.locator('[data-slot=schedule-row]').filter({ hasText: '把部署结果同步到看板' }).first()); await click(tid(p, 'schedule-webhook-rotate')); }],
  ['其他对话框', 'cmdk', '⌘K 搜索', '/app?scenario=05', DLG],
  ['其他对话框', 'cmdk-query', '⌘K 搜索 · 有输入', '/app?scenario=05b', DLG],
  ['其他对话框', 'feedback', '反馈问题', '/app?scenario=home-c', DLG, async (p, ctx) => { await openSidebar(p, ctx); await click(tid(p, 'sidebar-account')); await click(tid(p, 'sidebar-account-feedback')); }],
  ['其他对话框', 'guide', '快捷键与工作台指南', '/app?scenario=home-c', DLG, async (p, ctx) => { await openSidebar(p, ctx); await click(tid(p, 'sidebar-account')); await click(tid(p, 'sidebar-account-docs')); }],
  ['其他对话框', 'code-expand', '代码块展开', '/app?scenario=chief-code', DLG, async (p) => { const blk = p.locator('pre').first(); await blk.hover(); await click(tid(p, 'md-code-expand')); }],
  ['其他对话框', 'rename-task', '重命名任务', '/app?scenario=home-c&pane=tasks', DLG, async (p) => { await click(tid(p, 'task-row-menu-button')); await click(p.getByRole('menuitem', { name: /重命名/ }).first()); }],
  ['其他对话框', 'new-group', '新建分组', `/app?scenario=home-c&project=${P}&chat=1&pane=memory`, DLG, async (p) => { await click(tid(p, 'advanced-row-group')); await click(tid(p, 'advanced-group-new')); }],
  ['其他对话框', 'rename-machine', '重命名执行机', '/app?scenario=home-c-computers&pane=machines', DLG, async (p) => { await click(tid(p, 'machine-menu')); await click(tid(p, 'machine-rename')); }],
  ['选择器', 'schedule-new', '新建定时', '/app?scenario=home-c&pane=tasks&tab=scheduled', DLG, async (p) => { await click(tid(p, 'schedule-new')); }],
  ['选择器', 'schedule-edit', '编辑定时', '/app?scenario=r3-93&pane=tasks&tab=scheduled', DLG, async (p) => { await click(p.locator('[data-slot=schedule-row]').first()); }],
  ['选择器', 'schedule-hour', '定时 · 小时下拉', '/app?scenario=home-c&pane=tasks&tab=scheduled', SEL, async (p) => { await click(tid(p, 'schedule-new')); await click(p.getByRole('combobox', { name: '时' })); }],
  ['选择器', 'schedule-task-picker', '定时 · 任务筛选器', '/app?scenario=home-c&pane=tasks&tab=scheduled', '[role=listbox]', async (p) => { await click(tid(p, 'schedule-new')); await click(p.getByRole('combobox', { name: '任务' })); }],
  ['选择器', 'routing-model-picker', '路由 · 模型选择器', '/app/settings/routing?scenario=routing-settings&tab=routing', '[role=listbox]', async (p) => { await click(p.locator('[data-testid=routing-rule-new-coordinator] .routing-rule-model-select').first()); }],
  ['选择器', 'frequent-add', '常用模型 · 添加', '/app/settings/routing?scenario=routing-settings&tab=routing', '[role=listbox]', async (p) => { await click(tid(p, 'frequent-models-add')); }],
  ['选择器', 'runner-switcher', '切换执行机菜单', '/app?scenario=sidebar-ref', MENU, async (p, ctx) => { await openSidebar(p, ctx); await click(tid(p, 'sidebar-place-switcher')); }],
  ['选择器', 'account-popover', '账号浮层', '/app?scenario=home-c', POP, async (p, ctx) => { await openSidebar(p, ctx); await click(tid(p, 'sidebar-account')); }],
  ['选择器', 'project-menu', '侧栏项目 ••• 菜单', '/app?scenario=sidebar-ref', MENU, async (p, ctx) => { await openSidebar(p, ctx); const row = p.locator('[data-testid^=sidebar-project-row], [data-slot=sidebar-project-row]').first(); await row.hover(); await click(tid(p, 'sidebar-project-menu')); }],
  ['选择器', 'composer-plus', '输入框 + 菜单', '/app?scenario=home-c', MENU, async (p) => { await click(tid(p, 'composer-plus')); }],
  // Below 640px the meter is a line in the + menu (composer-plus), with no popover of its own.
  ['选择器', 'context-meter', '上下文用量浮层', '/app?scenario=chief-draft', POP, async (p) => { await click(tid(p, 'composer-context-meter')); }, { variants: ['1440-light', '1440-dark'] }],
  // Below 640px the same row opens the model sheet (model-sheet).
  ['选择器', 'model-chip', '模型选择浮层（抽屉 · 高级 › 模型）', '/app?scenario=home-c-models', POP, async (p) => { await openAdvanced(p); await click(p.getByTestId('panel-model-row').locator('button').first()); }, { variants: ['1440-light', '1440-dark'] }],
  ['选择器', 'icon-picker', '图标选择器', `/app?scenario=home-c&project=${P}&chat=1&pane=memory`, POP, async (p) => { await click(p.getByTestId('advanced-list').getByText('图标')); }],
  ['选择器', 'group-menu', '移到分组菜单', `/app?scenario=home-c&project=${P}&chat=1&pane=memory`, MENU, async (p) => { await click(tid(p, 'advanced-row-group')); }],
  ['选择器', 'task-menu', '任务行菜单', '/app?scenario=home-c&pane=tasks', MENU, async (p) => { await click(tid(p, 'task-row-menu-button')); }],
  ['选择器', 'machine-menu', '电脑菜单', '/app?scenario=home-c-computers&pane=machines', MENU, async (p) => { await click(tid(p, 'machine-menu')); }],
  ['选择器', 'trace-scope', '运行记录 · 范围选择', '/app?scenario=run-trace&trace=1', `${POP},${MENU},${SEL}`, async (p) => { await click(tid(p, 'run-trace-scope')); }],
  ['选择器', 'skills-sort', '技能 · 排序菜单', '/app/settings/skills?scenario=08', MENU, async (p) => { await click(p.getByRole('button', { name: /排序/ }).first()); }],
  ['选择器', 'provider-more', '服务商 · 更多菜单', '/app/settings/routing?scenario=model-routing', MENU, async (p) => { await click(tid(p, 'provider-more-actions')); }],
  ['选择器', 'repo-menu', '新建项目 · 仓库菜单', '/app/project/new?scenario=01', MENU, async (p) => { await click(p.locator('#prj-new-repo')); }],
  ['选择器', 'github-picker', '新建项目 · GitHub 仓库选择', '/app/project/new?scenario=github-picker', `${POP},${MENU},${DLG}`, async (p) => { await click(p.locator('#prj-new-repo')); await click(p.getByRole('menuitemradio', { name: /GitHub/ }).first()); }],
  ['选择器', 'lang-select', '语言下拉', '/app/settings/account?scenario=13-lang', SEL],
];
const FIRST_COVERS = {
  'set-account': ['settings/settings-page.tsx:SettingsDialog/DialogShell', 'route:/app/settings/account'],
  'set-routing-providers': ['route:/app/settings/routing'],
  'set-machines': ['route:/app/settings/machines'],
  'set-skills': ['route:/app/settings/skills'],
  'set-mcp': ['route:/app/settings/mcp'],
  'set-im': ['route:/app/settings/im'],
  'set-remote': ['route:/app/settings/remote'],
  'set-secrets': ['route:/app/settings/secrets'],
  'set-search': ['components/settings/settings-search.tsx:SettingsSearch/Popover'],
  'project-new': ['route:/app/project/new', 'pages/project-new-page.tsx:ProjectNewPage/RouteDialog#2'],
  'project-settings': ['route:/app/project/:id/settings', 'pages/project-settings-page.tsx:ProjectSettingsPage/RouteDialog#2'],
  'run-trace': ['runs/run-trace.tsx:RunTraceDialog/RouteDialog'],
  'usage': ['route:/app/usage', 'routes/usage-page.tsx:UsagePage/RouteDialog'],
  'machine-authorize': ['route:/app/machines/authorize'],
  'tray': ['route:/tray'],
  'drawer-details': ['route:/app'],
  'add-provider': ['resources/create-provider-dialog.tsx:CreateProviderDialog/DialogShell'],
  'upstream-picker': ['resources/upstream-model-picker.tsx:UpstreamModelPicker/DialogShell'],
  'replace-cred': ['resources/provider-editors.tsx:ProviderMoreActionsMenu/DialogShell'],
  'model-test-result': ['resources/provider-editors.tsx:CheckResultPopover/Popover'],
  'add-machine': ['resources/create-machine-dialog.tsx:CreateMachineDialog/DialogShell'],
  'new-skill': ['resources/skill-dialog.tsx:SkillDialog/DialogShell'],
  'import-skill': ['resources/skill-import-dialog.tsx:SkillImportDialog/DialogShell'],
  'mcp-connect': ['resources/mcp-connector-dialog.tsx:CatalogConnectDialog/DialogShell'],
  'mcp-signin': ['resources/mcp-connector-dialog.tsx:McpSignInDialog/DialogShell'],
  'mcp-add-server': ['resources/mcp-connector-dialog.tsx:CustomServerDialog/DialogShell'],
  'mcp-manage': ['resources/mcp-connector-dialog.tsx:ManageConnectorDialog/DialogShell'],
  'mcp-device': ['resources/mcp-github-device-dialog.tsx:GithubDeviceDialog/DialogShell'],
  'composio-key': ['resources/connect-apps/composio-key-dialog.tsx:ComposioKeyDialog/DialogShell'],
  'secret-add': ['resources/secret-dialog.tsx:SecretDialog/DialogShell'],
  'secret-bulk': ['resources/bulk-secret-dialog.tsx:BulkSecretDialog/DialogShell'],
  'confirm-del-machine': ['resources/machine-row.tsx:MachineRowView/DeleteConfirm'],
  'confirm-rm-provider': ['resources/providers-page.tsx:ProvidersSection/AlertDialogShell'],
  'confirm-del-skill': ['resources/skills-page.tsx:SkillsPage/DeleteConfirm'],
  'confirm-del-schedule': ['board/tasks-schedule-menu.tsx:ScheduleRowMenu/DeleteConfirm'],
  'confirm-del-task': ['board/task-row-menu.tsx:TaskRowMenu/DeleteConfirm'],
  'confirm-del-secret': ['resources/secrets-page.tsx:SecretsPage/DeleteConfirm'],
  'confirm-rotate-webhook': ['schedules/schedule-dialog.tsx:ScheduleEditor/AlertDialogShell'],
  'cmdk': ['overlay/search-panel.tsx:SearchPanel/DialogShell'],
  'feedback': ['components/feedback-dialog.tsx:FeedbackDialog/DialogShell'],
  'guide': ['board/sidebar-account.tsx:SidebarAccount/DialogShell'],
  'code-expand': ['detail/chat-markdown.tsx:CodeBlock/DialogShell'],
  'rename-task': ['board/task-row-menu.tsx:RenameDialog/DialogShell'],
  'new-group': ['board/home-c.tsx:HomeC/DialogShell'],
  'rename-machine': ['board/machines-panel.tsx:RenameMachineDialog/DialogShell'],
  'schedule-new': ['schedules/schedule-dialog.tsx:ScheduleEditor/DialogShell'],
  'context-meter': ['chief/context-meter-ring.tsx:ContextMeterRing/Popover'],
  'model-chip': ['chief/composer-model-chip.tsx:ModelPicker/Popover'],
  'icon-picker': ['board/project-icon-picker.tsx:ProjectIconPicker/Popover'],
  'trace-scope': ['runs/run-trace.tsx:CoordinatorScopePicker/Popover'],
  'account-popover': ['board/sidebar-account.tsx:SidebarAccount/Popover'],
};

const S = (file, component, tag) => `${file}:${component}/${tag}`;

async function dragSelect(page, locator) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  await page.mouse.move(box.x + 4, box.y + Math.min(box.height / 2, 12));
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 4, box.y + Math.min(box.height / 2, 12), { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(600);
}

// Screens the 12-11 run left as "not reached", and every surface coverage.mjs found uncaptured.
const NEXT = [
  {
    group: '对话',
    id: 'task-ref-hover',
    name: '任务引用悬停卡',
    url: '/app?scenario=home-c',
    root: '[data-testid=chief-task-ref-hover]',
    touch: false,
    steps: async (p) => {
      await p.getByTestId('chief-task-ref').first().hover();
      await p.waitForTimeout(900);
    },
    covers: [S('chief/chief-task-trunk.tsx', 'TaskBranch', 'Popover')],
  },
  {
    group: '对话',
    id: 'selection-reply',
    name: '选中文字回复条',
    url: '/app?scenario=home-c',
    root: '[data-testid=selection-reply-bar]',
    touch: false,
    steps: async (p) => {
      const bubble = p.locator('[data-reply-source] [data-slot=reply-bubble]').first();
      await dragSelect(p, bubble);
    },
    covers: [S('chief/selection-reply.tsx', 'SelectionReply', 'Popover')],
  },
  {
    group: '对话',
    id: 'selection-reply-box',
    name: '选中文字回复 · 引用框',
    url: '/app?scenario=home-c',
    root: '[data-testid=selection-quote-box]',
    touch: false,
    steps: async (p) => {
      await dragSelect(p, p.locator('[data-reply-source] [data-slot=reply-bubble]').first());
      await click(p.getByTestId('selection-quote'));
    },
    covers: [],
  },
  {
    group: '外壳',
    id: 'narrow-drawer',
    name: '手机侧栏抽屉',
    url: '/app?scenario=home-c',
    root: '[data-slot=dialog-content]',
    variants: ['390-light', '390-dark'],
    steps: async (p) => {
      await click(tid(p, 'narrow-menu'));
    },
    covers: [S('board/app-sidebar.tsx', 'AppSidebar', 'Dialog')],
  },
  {
    group: '确认框',
    id: 'confirm-stop-done',
    name: '停止并标记完成',
    url: '/app?scenario=home-c&pane=tasks',
    root: '[role=alertdialog]',
    steps: async (p) => {
      const row = p.locator('[data-slot=task-row-frame]').filter({ hasText: 'Orb canary round 7' });
      await click(row.getByRole('checkbox'));
      await click(tid(p, 'tasks-selection-resolve'));
    },
    covers: [S('board/stop-and-done-confirm.tsx', 'StopAndDoneConfirm', 'AlertDialogShell')],
  },
  {
    group: '选择器',
    id: 'turn-facts',
    name: '运行记录 · tokens 浮层',
    url: '/app?scenario=run-trace&trace=1',
    root: POP,
    steps: async (p, { variant }) => {
      if (variant.width < 500) await click(p.getByRole('dialog').locator('li button').first());
      await click(p.getByTestId('run-trace-stats').getByRole('button', { name: /tokens/ }).first());
    },
    covers: [S('runs/run-trace.tsx', 'TurnFacts', 'Popover')],
  },
  {
    group: '路由对话框',
    id: 'project-settings-missing',
    name: '项目设置 · 找不到项目',
    live: 'installed',
    url: '/app/project/no-such-project/settings',
    root: DLG,
    covers: [S('pages/project-settings-page.tsx', 'ProjectSettingsPage', 'RouteDialog#1')],
  },
];

// --- helpers for live recipes ---------------------------------------------------------------

// Settings → 模型 → 添加服务商 → one preset.
async function openPreset(p, preset, settle = 800) {
  await click(tid(p, 'routing-add-provider'));
  await click(p.getByRole('dialog').last().locator(`[data-preset-id=${preset}]`));
  await p.waitForTimeout(settle);
}

// A token server signs a browser in through a one-time pairing link, as a phone does; the
// session cookie is reused for later captures so the device list stays one device long.
async function pairSignIn(p, server) {
  if (server.cookies === undefined) {
    const { code, environmentId } = await server.api('POST', '/api/remote/pairing');
    await p.goto(`${server.base}/app#pair=${code}&env=${environmentId}`);
    await p.waitForTimeout(3000);
    server.cookies = await p.context().cookies();
  }
  await p.context().addCookies(server.cookies);
}

// Signs the browser in as the owner with the server sign-in password (an external session).
async function passwordSignIn(p, server) {
  if (server.cookies === undefined) {
    await p.goto(`${server.base}/app`);
    await p.getByLabel('服务器登录密码').fill(PASSWORD);
    await p.keyboard.press('Enter');
    await p.waitForTimeout(2500);
    server.cookies = await p.context().cookies();
  }
  await p.context().addCookies(server.cookies);
}

const json = (p, glob, body, status = 200) =>
  p.route(glob, (route) => route.fulfill({ status, json: body }));

// The desktop app's host bridge (window.cairnDesktop), as apps/web/e2e/desktop-host.spec.ts
// stands it in: screens that exist only inside the desktop shell.
// `antigravity`: a local Antigravity CLI is installed and its browser sign-in is under way.
const desktopShell = (activeId, { antigravity = false } = {}) =>
  `(${(active, withAntigravity) => {
    const status = {
      activeId: active,
      connections: [
        { id: 'local', kind: 'local', name: 'This computer', url: null },
        { id: 'remote-mini', kind: 'remote', name: 'Mac mini', url: 'https://mac-mini.tail0000.ts.net:8443' },
        { id: 'remote-studio', kind: 'remote', name: 'Studio', url: 'https://studio.tail0000.ts.net:8443' },
      ],
      residentSupported: false,
      residentInstalled: false,
      attachedToResident: false,
    };
    window.cairnDesktop = {
      host: {
        status: async () => status,
        addRemote: async () => status,
        removeRemote: async () => status,
        switch: async () => new Promise(() => {}),
        setResident: async () => status,
        backToActive: async () => {},
      },
      boot: { onError: () => {}, getError: async () => null, retry: async () => {} },
    };
    if (withAntigravity)
      window.cairnDesktop.antigravity = {
        status: async () => ({ installed: true, loggedIn: false, canLogin: true, source: 'managed' }),
        import: async () => ({ ok: false, reason: 'failed' }),
        signIn: () => new Promise(() => {}),
        cancelLogin: async () => {},
      };
  }})(${JSON.stringify(activeId)}, ${JSON.stringify(antigravity)})`;

// One Antigravity subscription, unbound, whose three online Runners are all signed out.
async function antigravityAccount(p, { expired = false } = {}) {
  const runners = [
    ['m-mini', 'Studio-Mac-mini'],
    ['m-mac', 'studioMac'],
    ['m-linux', 'linux-box'],
  ].map(([runnerId, name]) => ({ runnerId, name, online: true, status: 'missing_local_login' }));
  await json(p, '**/api/teams/*/antigravity-subscriptions', [
    {
      id: 'ag-sub-1',
      kind: 'antigravity-subscription',
      label: 'Antigravity 订阅',
      hasToken: expired,
      runnerId: null,
      runnerName: null,
      runnerLogin: 'missing_local_login',
      runnerModels: [],
      runnerLogins: runners,
      expiresAt: expired ? Date.now() - 86_400_000 : null,
      enabled: true,
      createdAt: 1,
    },
  ]);
  await json(p, '**/api/teams/*/antigravity-subscriptions/ag-sub-1/steps', { steps: [], hasEarlier: false });
  await json(p, '**/api/teams/*/machines/*/antigravity/login/start', {
    status: 'awaiting_code',
    loginId: 'login-1',
    // Passes validateAntigravityAuthUrl (packages/shared/src/antigravity-login-url.ts).
    authUrl:
      'https://accounts.google.com/o/oauth2/v2/auth?client_id=inventory&response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=inventory',
  });
}
const openAntigravity = async (p) => click(p.locator('[data-instance-id="subscription:ag-sub-1"]'));

// Tailnet discovery and one runner bootstrap job, after the states in
// apps/web/e2e/machine-tailnet-add.spec.ts.
async function tailnet(p, mode) {
  const now = Date.now();
  const peer = (o) => ({
    id: 'linux-node',
    name: 'linux-box',
    os: 'linux',
    online: true,
    lastSeen: now,
    sshHostKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest'],
    readiness: 'ready',
    reason: 'ready',
    enrolledMachineId: null,
    ...o,
  });
  const peers = [
    peer(),
    peer({ id: 'linux-no-ssh', name: 'linux-studio', sshHostKeys: [], readiness: 'needs-ssh', reason: 'linux-no-ssh' }),
    peer({ id: 'studio-mac', name: 'studio-mac', os: 'darwin', sshHostKeys: [], readiness: 'needs-ssh', reason: 'macos-no-ssh' }),
    peer({ id: 'offline-mac', name: 'offline-mac', os: 'darwin', online: false, lastSeen: now - 172_800_000, readiness: 'offline', reason: 'offline' }),
    peer({ id: 'work-pc', name: 'work-pc', os: 'windows', readiness: 'unsupported', reason: 'windows' }),
  ];
  const base = {
    id: 'job-1', peerId: 'linux-node', peerName: 'linux-box', os: 'linux', errorKind: null, message: null,
    consentUrl: null, installPath: '~/.cairn/versions/0.1.2', version: '0.1.2', service: null,
    machineId: 'machine-new', enrollmentId: null, loginUser: 'owner', createdAt: now, updatedAt: now,
  };
  const jobs = {
    progress: { ...base, status: 'enrolling', step: 'enrolling' },
    check: { ...base, status: 'enrolling', step: 'enrolling', errorKind: 'check-mode', consentUrl: 'https://login.tailscale.com/f/ssh?node=linux-box.test' },
    failed: { ...base, status: 'failed', step: 'installing', errorKind: 'auth-refused', message: 'Tailscale did not allow this login user.', installPath: null, version: null, machineId: null },
    online: { ...base, status: 'online', step: 'starting', service: 'systemd' },
  };
  const job = jobs[mode];
  let started = false;
  await json(p, '**/api/remote/tailscale', { state: 'ready', url: 'https://server.tail.test', consentUrl: null });
  await p.route('**/api/remote/tailnet/peers', (route) =>
    route.fulfill({ json: { state: 'ready', peers, jobs: started && job ? [job] : [] } }),
  );
  await p.route('**/api/remote/tailnet/jobs', (route) => {
    started = true;
    return route.fulfill({ status: 201, json: job });
  });
}
const addMachine = async (p) => click(p.getByRole('button', { name: '添加执行机' }).first());

// The task's OAR session records: the model it runs and its first turn.
async function taskSession(p) {
  const at = Date.now() - 60_000;
  const record = (n, kind, payload) => ({
    sessionId: 'oar-inventory', runEpoch: 1, oarSeq: n, globalSeq: n, at: at + n * 1000, kind,
    payload: { agentPath: [], ...payload },
  });
  await json(p, '**/api/oar/sessions/oar-inventory/records**', {
    sessionId: 'oar-inventory',
    records: [
      record(1, 'lifecycle', { event: 'model', model: 'relay/relay-model' }),
      record(2, 'user', { text: '检查依赖更新和许可证变化，列出需要处理的项。' }),
      record(3, 'assistant', { text: '读了 package.json 和锁文件：3 个依赖有新版本，许可证没有变化。', messageId: 'r1' }),
    ],
    checkpoint: null,
    latestGlobalSeq: 3,
    nextBeforeSeq: null,
  });
}

// The drawer's 高级 section: the phone's bottom tab, or the drawer tab on a wide screen.
async function openAdvanced(p) {
  await p.waitForTimeout(500);
  if ((await p.getByTestId('phone-tab-advanced').count()) > 0) await click(tid(p, 'phone-tab-advanced'));
  else {
    if ((await p.getByTestId('drawer-tab-advanced').count()) === 0) await click(tid(p, 'drawer-toggle'));
    await click(tid(p, 'drawer-tab-advanced'));
  }
}

async function openMemory(p) {
  await openAdvanced(p);
  await click(tid(p, 'advanced-row-memory'));
  await click(p.getByRole('button', { name: /打开记忆：release-checklist/ }).first());
}

// The memory detail keeps the file's actions behind 更多操作 in its head.
async function memoryAction(p, name) {
  await click(p.getByRole('dialog').getByRole('button', { name: '更多操作' }));
  await click(p.getByRole('menuitem', { name }));
}

const repoInput = (p) => p.getByRole('dialog').getByLabel('GitHub 仓库（owner/repo）');

const LIVE = [
  // 订阅登录
  { group: '订阅登录', id: 'sub-claude', name: 'Claude 订阅 · 粘贴 token', live: 'installed', url: '/app/settings/routing', root: DLG,
    steps: (p) => openPreset(p, 'claude-subscription'),
    covers: [S('resources/claude-subscriptions.tsx', 'AddClaudeSubscriptionDialog', 'CliSubscriptionDialog')] },
  { group: '订阅登录', id: 'sub-chatgpt', name: 'ChatGPT 订阅 · 设备码登录', live: 'installed', url: '/app/settings/routing', root: DLG,
    steps: (p) => openPreset(p, 'openai-codex', 5000), covers: [] },
  { group: '订阅登录', id: 'sub-devin', name: 'Devin 订阅', live: 'installed', url: '/app/settings/routing', root: DLG,
    steps: (p) => openPreset(p, 'devin-subscription'),
    covers: [S('resources/devin-subscriptions.tsx', 'AddDevinSubscriptionDialog', 'CliSubscriptionDialog')] },
  { group: '订阅登录', id: 'sub-antigravity', name: 'Antigravity 订阅', live: 'installed', url: '/app/settings/routing', root: DLG,
    steps: (p) => openPreset(p, 'antigravity-subscription', 1500),
    covers: [S('resources/antigravity-subscriptions.tsx', 'AddAntigravitySubscriptionDialog', 'CliSubscriptionDialog')] },
  { group: '订阅登录', id: 'sub-antigravity-relogin', name: 'Antigravity · 重新登录', live: 'installed', url: '/app/settings/routing', root: DLG,
    init: desktopShell('local', { antigravity: true }), before: (p) => antigravityAccount(p, { expired: true }),
    steps: async (p) => { await openAntigravity(p); await click(p.getByRole('button', { name: '重新登录' }).first()); },
    covers: [S('resources/antigravity-subscriptions.tsx', 'AntigravityReloginDialog', 'CliSubscriptionDialog')] },
  { group: '订阅登录', id: 'sub-antigravity-runners', name: 'Antigravity · 未登录的执行机', live: 'installed', url: '/app/settings/routing', root: POP,
    before: antigravityAccount,
    steps: async (p) => { await openAntigravity(p); await click(tid(p, 'antigravity-remote-login-list-trigger')); },
    covers: [S('resources/antigravity-subscriptions.tsx', 'AntigravityRemoteLogin', 'Popover')] },
  { group: '订阅登录', id: 'sub-antigravity-remote', name: 'Antigravity · 在执行机上登录', live: 'installed', url: '/app/settings/routing', root: DLG,
    before: antigravityAccount,
    steps: async (p) => {
      await openAntigravity(p);
      await click(tid(p, 'antigravity-remote-login-list-trigger'));
      await click(tid(p, 'antigravity-remote-login-m-linux'));
      await p.waitForTimeout(1500);
    },
    covers: [S('resources/antigravity-subscriptions.tsx', 'AntigravityRemoteLoginDialog', 'DialogShell')] },

  // 聊天应用
  { group: '聊天应用', id: 'set-im-live', name: '设置 · 聊天应用（已连接一个）', live: 'installed', url: '/app/settings/im', root: DLG, covers: [] },
  { group: '聊天应用', id: 'im-slack', name: '连接 Slack', live: 'installed', url: '/app/settings/im', root: DLG,
    steps: async (p) => { await click(tid(p, 'im-menu-im-slack-1')); await click(tid(p, 'im-connect-another-im-slack-1')); },
    covers: [S('routes/im-page.tsx', 'SlackConnectDialog', 'DialogShell')] },
  { group: '聊天应用', id: 'im-wechat', name: '连接微信 · 扫码', live: 'installed', url: '/app/settings/im', root: DLG,
    steps: async (p) => { await click(tid(p, 'im-connect-wechat')); await p.waitForTimeout(5000); },
    covers: [S('routes/im-page.tsx', 'WechatLoginDialog', 'DialogShell')] },
  { group: '聊天应用', id: 'im-delete', name: '删除聊天应用连接', live: 'installed', url: '/app/settings/im', root: '[role=alertdialog]',
    steps: async (p) => { await click(tid(p, 'im-menu-im-slack-1')); await click(tid(p, 'im-delete-im-slack-1')); },
    covers: [S('routes/im-page.tsx', 'ImConnectionsPage', 'DeleteConfirm')] },

  // 远程访问（页面地址不是 loopback 才能配对）
  { group: '远程访问', id: 'set-remote-live', name: '设置 · 远程访问（局域网地址）', live: 'lan', url: '/app/settings/remote', root: DLG,
    before: (p, { server }) => pairSignIn(p, server), covers: [] },
  { group: '远程访问', id: 'sign-in-password', name: '设置登录密码', live: 'owner', url: '/app/settings/remote', root: DLG,
    before: (p, { server }) => passwordSignIn(p, server),
    steps: (p) => click(tid(p, 'sign-in-password-open')),
    covers: [S('routes/remote-access-page.tsx', 'SignInPasswordDialog', 'DialogShell')] },
  { group: '远程访问', id: 'remote-revoke-device', name: '撤销已登录设备', live: 'lan', url: '/app/settings/remote', root: '[role=alertdialog]',
    before: (p, { server }) => pairSignIn(p, server),
    steps: (p) => click(p.getByRole('button', { name: '撤销设备' }).first()),
    covers: [S('routes/remote-access-page.tsx', 'RemoteAccessPage', 'DeleteConfirm')] },
  { group: '远程访问', id: 'pairing', name: '配对新设备', live: 'lan', url: '/app/settings/remote', root: DLG,
    before: (p, { server }) => pairSignIn(p, server),
    steps: async (p) => { await click(tid(p, 'pair-new-device')); await p.waitForTimeout(1000); },
    covers: [S('routes/remote-access-page.tsx', 'PairingDialog', 'DialogShell')] },

  // 记忆
  { group: '记忆', id: 'memory-detail', name: '记忆详情', live: 'installed', url: '/app', root: DLG,
    steps: openMemory, covers: [S('chief/memory-panel.tsx', 'MemoryPanel', 'DialogShell')] },
  { group: '记忆', id: 'memory-actions', name: '记忆详情 · 更多操作菜单', live: 'installed', url: '/app', root: MENU,
    steps: async (p) => { await openMemory(p); await click(p.getByRole('dialog').getByRole('button', { name: '更多操作' })); },
    covers: [] },
  { group: '记忆', id: 'memory-delete', name: '删除记忆', live: 'installed', url: '/app', root: '[role=alertdialog]',
    steps: async (p) => { await openMemory(p); await memoryAction(p, '删除…'); },
    covers: [S('chief/memory-panel.tsx', 'MemoryPanel', 'AlertDialogShell#1')] },
  { group: '记忆', id: 'memory-discard', name: '放弃未保存的记忆修改', live: 'installed', url: '/app', root: '[role=alertdialog]',
    steps: async (p) => {
      await openMemory(p);
      await memoryAction(p, '编辑');
      await tid(p, 'memory-edit-content').fill('只保留第一步。');
      await p.keyboard.press('Escape');
      await p.waitForTimeout(500);
    },
    covers: [S('chief/memory-panel.tsx', 'MemoryPanel', 'AlertDialogShell#2')] },

  // 项目：GitHub 连接与仓库
  { group: '项目', id: 'github-device', name: '新建项目 · 连接 GitHub（设备码）', live: 'installed', url: '/app/project/new', root: DLG,
    steps: async (p) => {
      await click(p.locator('#prj-new-repo'));
      await click(p.getByRole('menu').getByText('GitHub 仓库'));
      await p.waitForTimeout(800);
      await click(p.locator('#prj-new-repo'));
      await p.waitForTimeout(4000);
    },
    covers: [S('pages/github-connection-device-dialog.tsx', 'GithubConnectionDeviceDialog', 'DialogShell')] },
  { group: '项目', id: 'project-new-folder', name: '新建项目 · 浏览本地文件夹', live: 'installed', url: '/app/project/new', root: POP,
    steps: async (p) => {
      await click(p.locator('#prj-new-repo'));
      await click(p.getByRole('menu').getByText('本地文件夹'));
      await p.waitForTimeout(600);
      await click(p.getByRole('dialog').getByRole('button', { name: '浏览' }).first());
      await p.waitForTimeout(1200);
    },
    covers: [S('pages/project-new-page.tsx', 'ProjectNewPage', 'Popover'), S('pages/dir-browser.tsx', 'DirBrowser', 'PopoverContent')] },
  { group: '项目', id: 'project-new-blocked', name: '新建项目 · 还没接入模型', live: 'fresh', url: '/app/project/new', root: DLG,
    covers: [S('pages/project-new-page.tsx', 'ProjectNewPage', 'RouteDialog#1')] },
  { group: '项目', id: 'project-convert-confirm', name: '项目设置 · 转换为 GitHub 仓库', live: 'installed', url: (c) => `/app/project/${c.projectId}/settings`, root: '[role=alertdialog]',
    steps: async (p) => { await repoInput(p).fill('acme/harbor-api'); await click(p.getByRole('dialog').getByRole('button', { name: '转换', exact: true })); },
    covers: [S('pages/project-settings-page.tsx', 'ProjectSettingsPage', 'AlertDialogShell')] },
  // A field error fills the field's own line in its row (C34), so these are states of the project settings window.
  { group: '项目', id: 'project-convert-error', name: '项目设置 · 仓库格式不对（转换）', live: 'installed', url: (c) => `/app/project/${c.projectId}/settings`, root: DLG,
    steps: async (p) => { await repoInput(p).fill('harbor-api'); await click(p.getByRole('dialog').getByRole('button', { name: '转换', exact: true })); const alert = p.getByRole('alert').filter({ hasText: 'owner/repo' }); await alert.waitFor(); await alert.scrollIntoViewIfNeeded(); },
    covers: [] },
  { group: '项目', id: 'project-repo-error', name: '项目设置 · 仓库格式不对（GitHub 项目）', live: 'installed', url: (c) => `/app/project/${c.githubProjectId}/settings`, root: DLG,
    steps: async (p) => { await repoInput(p).fill('harbor-api'); await repoInput(p).press('Enter'); await p.getByRole('alert').filter({ hasText: 'owner/repo' }).waitFor(); },
    covers: [] },
  { group: '项目', id: 'project-branch-error', name: '项目设置 · 分支读取失败', live: 'installed', url: (c) => `/app/project/${c.projectId}/settings`, root: DLG,
    before: (p) => json(p, '**/api/projects/*/branches', { error: 'git unavailable' }, 500),
    steps: async (p) => { const alert = p.getByRole('alert').filter({ hasText: '读取失败' }); await alert.waitFor({ timeout: 15000 }); await alert.scrollIntoViewIfNeeded(); },
    covers: [] },

  // Webhook、压缩、令牌门、首次启动
  { group: '定时', id: 'webhook-reveal', name: 'Webhook 地址（新建后）', live: 'installed', url: '/app?pane=tasks&tab=scheduled', root: '[role=alertdialog]',
    // A task holds one schedule, so every variant gets its own task to schedule.
    before: (p, { server, projectId, variant }) =>
      server.api('POST', `/api/projects/${projectId}/todos`, {
        title: `同步部署结果（${variant.key}）`,
        spec: '把部署结果同步到看板。',
        start: false,
      }),
    steps: async (p) => {
      await click(tid(p, 'schedule-new'));
      await click(tid(p, 'schedule-frequency'));
      await click(p.getByRole('option', { name: 'Webhook', exact: true }));
      await p.getByRole('dialog').getByRole('textbox').first().fill('把部署结果同步到看板');
      await click(p.getByRole('dialog').getByRole('button', { name: '保存' }));
      await p.waitForTimeout(800);
    },
    covers: [S('schedules/schedule-dialog.tsx', 'WebhookUrlRevealDialog', 'AlertDialogShell')] },
  { group: '定时', id: 'schedule-date', name: '定时 · 选日期', url: '/app?scenario=home-c&pane=tasks&tab=scheduled', root: '[data-testid=date-picker]',
    steps: async (p) => {
      await click(tid(p, 'schedule-new'));
      await click(tid(p, 'schedule-frequency'));
      await click(p.getByRole('option', { name: '单次', exact: true }));
      await click(p.getByRole('dialog').getByRole('button', { name: /^日期:/ }));
    },
    covers: [S('components/date-picker.tsx', 'DatePicker', 'Popover')] },
  { group: '对话', id: 'compaction', name: '压缩前的对话', live: 'installed', url: (c) => `/app?thread=${c.threadId}`, root: DLG,
    steps: async (p) => { await click(tid(p, 'chief-compaction-open')); await p.waitForTimeout(800); },
    covers: [S('chief/compaction-dialog.tsx', 'CompactionDialog', 'DialogShell')] },
  { group: '对话', id: 'file-preview', name: '回复里的文件预览', live: 'installed', url: (c) => `/app?thread=${c.threadId}`, root: DLG,
    before: (p) => json(p, '**/api/conversations/*/messages/*/file', { status: 'ok', text: '# 周报\n\n- 看板计数修复已合并\n- 空列隐藏计数\n- board-count.spec.ts 通过\n' }),
    steps: async (p) => { await click(p.getByTestId('message-file-link').first()); await p.waitForTimeout(800); },
    covers: [S('detail/workspace-file-link.tsx', 'WorkspaceFileLink', 'DialogShell')] },
  { group: '登录', id: 'token-gate-unset', name: '访问令牌门 · 还没设密码', live: 'gate', url: '/app', root: DLG,
    covers: [S('overlay/token-gate.tsx', 'TokenGate', 'DialogShell')] },
  { group: '登录', id: 'token-gate', name: '访问令牌门 · 输入密码', live: 'gatePassword', url: '/app', root: DLG, covers: [] },
  { group: '登录', id: 'token-gate-wrong', name: '访问令牌门 · 密码错误', live: 'gatePassword', url: '/app', root: DLG,
    steps: async (p) => {
      await p.getByLabel('服务器登录密码').fill('wrong-password');
      await p.keyboard.press('Enter');
      await p.waitForTimeout(1200);
    },
    covers: [] },
  { group: '首次启动', id: 'first-run', name: '首次启动 · 接入模型', live: 'fresh', url: '/app', root: '[data-testid=first-run-setup]', covers: [] },
  { group: '首次启动', id: 'first-run-confirm', name: '首次启动 · 确认设置', live: 'freshModel', url: '/app', root: '[data-testid=first-run-setup]', covers: [] },
  { group: '首次启动', id: 'connect-remote-host', name: '首次启动 · 连接远程主机（桌面端）', live: 'fresh', url: '/app', root: DLG,
    init: desktopShell('local'),
    steps: (p) => click(tid(p, 'first-run-connect-host')),
    covers: [S('resources/connect-remote-host-dialog.tsx', 'ConnectRemoteHostDialog', 'DialogShell')] },

  // Tailnet 向导：发现的电脑、安装中、等确认、失败、上线
  ...[
    ['peers', '发现的电脑', null],
    ['progress', '安装中', 'progress'],
    ['check', '等 Tailscale 确认', 'check'],
    ['failed', '登录被拒', 'failed'],
    ['online', '已上线', 'online'],
  ].map(([key, label, mode]) => ({
    group: 'Tailnet 向导',
    id: `tailnet-${key}`,
    name: `添加执行机 · Tailnet · ${label}`,
    live: 'installed',
    url: '/app/settings/machines',
    root: DLG,
    before: (p) => tailnet(p, mode),
    steps: async (p) => {
      await addMachine(p);
      await p.waitForTimeout(800);
      if (mode !== null) await click(tid(p, 'tailnet-start'));
      await p.waitForTimeout(800);
    },
    covers: [],
  })),

  // 更换主机（桌面端）
  { group: '更换主机', id: 'host-change', name: '更换主机', url: '/app/settings/machines?scenario=06', root: DLG,
    init: desktopShell('local'),
    steps: (p) => click(tid(p, 'desktop-host-change')),
    covers: [S('resources/host-change-dialog.tsx', 'HostChangeDialog', 'DialogShell')] },
  { group: '更换主机', id: 'host-change-new', name: '更换主机 · 新地址校验', url: '/app/settings/machines?scenario=06', root: DLG,
    init: desktopShell('local'),
    steps: async (p) => {
      await click(tid(p, 'desktop-host-change'));
      await click(p.getByTestId('host-change-dialog').getByText('新地址', { exact: true }));
      await tid(p, 'host-change-address').fill('http://100.64.0.12:8787');
      await tid(p, 'host-change-address').press('Enter');
      await p.waitForTimeout(400);
    },
    covers: [] },
  { group: '更换主机', id: 'host-change-account', name: '更换主机 · 从账号菜单（远程主机上）', url: '/app?scenario=06', root: DLG,
    init: desktopShell('remote-studio'),
    steps: async (p, { variant }) => {
      if (variant.width < 500) await click(tid(p, 'narrow-menu'));
      await click(tid(p, 'sidebar-account'));
      await click(tid(p, 'account-host-change'));
    },
    covers: [] },

  // 其余没被 12-11 截到的界面
  { group: '选择器', id: 'model-sheet', name: '模型选择（手机底部弹层）', url: '/app?scenario=home-c-models', root: '[data-testid=composer-model-picker]',
    variants: ['390-light', '390-dark'],
    steps: async (p) => { await click(tid(p, 'composer-plus')); await click(tid(p, 'composer-model-row')); },
    covers: [S('chief/composer-model-chip.tsx', 'ModelPicker', 'Dialog')] },
  // A task keeps the model it started on: its head shows the model's mark, named by the tooltip, with no picker.
  { group: '选择器', id: 'task-model', name: '任务的模型（抽屉标题栏）', live: 'installed', url: (c) => `/app?pane=tasks&task=${c.todoId}`, root: '[data-testid=task-stream-view]',
    variants: ['1440-light', '1440-dark'], before: taskSession,
    steps: async (p) => { await p.getByTestId('task-model').waitFor({ timeout: 15000 }); await p.getByTestId('task-model').hover(); await p.waitForTimeout(700); },
    covers: [] },
  { group: '外壳', id: 'settings-load-error', name: '设置加载失败', url: '/app/settings/account?scenario=home-c', root: DLG,
    before: (p) => p.route('**/assets/settings-page-*.js', (route) => route.abort()),
    // A failed chunk preload can first reload the page once (stale-build-reload.ts).
    steps: (p) => p.locator(DLG).first().waitFor({ timeout: 15_000 }),
    covers: [S('chief/chief-root.tsx', 'ChiefRoot', 'DialogShell')] },
  { group: '选择器', id: 'connect-apps-more', name: '应用 · 更多分类', url: '/app/settings/mcp?scenario=07', root: POP,
    steps: (p) => click(tid(p, 'connect-apps-category-more')),
    covers: [S('resources/connect-apps/connect-apps-view.tsx', 'ConnectAppsView', 'Popover')] },
  { group: '确认框', id: 'confirm-del-connector', name: '删除应用连接', url: '/app/settings/mcp?scenario=mcp-manage-needs-auth', root: '[role=alertdialog]',
    steps: (p) => click(p.getByRole('dialog').last().getByRole('button', { name: '删除', exact: true })),
    covers: [S('resources/mcp-connector-dialog.tsx', 'ManageConnectorDialog', 'DeleteConfirm')] },
  { group: '确认框', id: 'confirm-rm-team-provider', name: '移除服务商', url: '/app/settings/routing?scenario=providers-fleet&item=provider%3Aprov-anthropic', root: '[role=alertdialog]',
    steps: async (p) => { await click(tid(p, 'provider-more-actions')); await click(p.getByRole('menuitem', { name: /移除/ }).first()); },
    covers: [S('resources/provider-editors.tsx', 'TeamProviderEditor', 'AlertDialogShell')] },
  { group: '选择器', id: 'provider-add-model', name: '添加服务商 · 添加模型', url: '/app/settings/routing?scenario=01', root: POP,
    steps: async (p) => {
      await click(tid(p, 'routing-add-provider'));
      await click(p.getByRole('dialog').last().getByText('自定义端点').first());
      await click(p.getByRole('dialog').last().getByRole('button', { name: '添加模型' }));
    },
    covers: [S('resources/provider-model-list.tsx', 'ProviderModelChips', 'Popover')] },
  { group: '确认框', id: 'confirm-secret-convert', name: '转为机密', url: '/app/settings/secrets?scenario=secrets-list', root: '[role=alertdialog]',
    steps: async (p) => {
      await click(p.getByTestId('secret-menu').nth(1));
      await click(tid(p, 'secret-menu-convert'));
    },
    covers: [S('resources/secrets-page.tsx', 'SecretsPage', 'AlertDialogShell')] },
  { group: '确认框', id: 'confirm-skill-overwrite', name: '覆盖技能的本地修改', url: '/app/settings/skills?scenario=skills-list', root: '[role=alertdialog]',
    steps: async (p) => {
      await click(p.getByTestId('resource-row').filter({ hasText: 'release-notes' }).first());
      await click(tid(p, 'skill-detail-update'));
    },
    covers: [S('resources/skill-detail-view.tsx', 'SkillDetailView', 'AlertDialogShell')] },
  { group: '页面', id: 'oar-sessions', name: '轨迹列表', live: 'installed', url: '/oar/sessions', root: 'body', covers: ['route:/oar/sessions'] },
  { group: '页面', id: 'oar-session', name: '任务运行记录流', live: 'installed', url: '/oar/sessions/oar-inventory', root: 'body',
    before: taskSession, covers: ['route:/oar/sessions/:sessionId'] },
  { group: '页面', id: 'oar-session-details', name: '任务运行记录流 · 详情', live: 'installed', url: '/oar/sessions/oar-inventory', root: 'body',
    before: taskSession, steps: async (p) => { await click(p.getByTestId('oar-worker-inspector-toggle')); await p.getByTestId('oar-inspector').waitFor(); },
    covers: [] },
  { group: '页面', id: 'oar-coordinator', name: 'Coordinator 运行记录流', live: 'installed', url: (c) => `/oar/coordinator/${c.threadId}`, root: 'body',
    covers: ['route:/oar/coordinator/:threadId'] },
  // Last on the installed server: typing "@" leaves a draft in the Coordinator composer.
  { group: '选择器', id: 'mention-inline', name: '输入框 @ 提及', live: 'installed', url: '/app', root: '.mention-inline',
    // The Coordinator draft is kept on the server: clear what an earlier variant typed.
    steps: async (p) => {
      await click(tid(p, 'chief-composer-input'));
      await p.keyboard.press('ControlOrMeta+A');
      await p.keyboard.press('Backspace');
      await p.keyboard.type('@');
      await p.waitForTimeout(1500);
    },
    covers: [S('overlay/mention-inline.tsx', 'MentionInline', 'Popover')] },
];

const fromFirst = ([group, id, name, url, root, steps, extra = {}]) => ({
  group,
  id,
  name,
  url,
  root,
  ...(steps ? { steps } : {}),
  ...extra,
  covers: FIRST_COVERS[id] ?? [],
  firstRun: true,
});

export const RECIPES = [...FIRST.map(fromFirst), ...NEXT, ...LIVE];

// Live server profiles: `boot` goes to live.mjs bootServer, `seed(server)` creates the state
// and returns values recipes use in `url` and `steps`.
const TOKEN = 'inventory-token-0123456789abcdef0123456789';
const PASSWORD = 'inventory-password-1';
export const SERVERS = {
  fresh: { boot: {} },
  gate: { boot: { token: TOKEN, env: { CAIRN_REQUIRE_TOKEN: '1' } } },
  gatePassword: {
    boot: { token: TOKEN, env: { CAIRN_REQUIRE_TOKEN: '1' } },
    seed: async (s) => {
      await s.api('PUT', '/api/remote/sign-in-password', { password: PASSWORD });
    },
  },
  owner: {
    boot: { token: TOKEN, env: { CAIRN_REQUIRE_TOKEN: '1' } },
    seed: async (s) => {
      await s.api('PATCH', '/api/user/me', { locale: 'zh' });
      await s.api('PUT', '/api/remote/sign-in-password', { password: PASSWORD });
    },
  },
  lan: { boot: { token: TOKEN, lan: true }, seed: seedLan },
  freshModel: { boot: {}, seed: seedProvider },
  installed: { boot: {}, seed: seedInstall },
};

const MEMORY_INDEX = `# 团队记忆

- 发布前先跑 preflight，再进推送队列。
- 回复负责人一律用中文，先讲场景再讲实现。
`;
const MEMORY_TOPIC = `# 发布检查清单

1. rebase 到 origin/main，跑 \`node scripts/ops/preflight.mjs --wait\`。
2. 通过推送队列落地，盯 CI 到绿。
3. 生产只读核对：health 返回的 SHA 包含这次提交。
`;

const teamOf = async (s) => (await s.api('GET', '/api/teams'))[0].id;

// A model provider and no saved Coordinator rule: first-run setup opens on its confirm step.
async function seedProvider(s) {
  const teamId = await teamOf(s);
  await s.api('POST', `/api/teams/${teamId}/providers`, {
    providerId: 'relay',
    label: 'Relay',
    baseUrl: 'http://127.0.0.1:9/v1',
    api: 'openai-completions',
    models: [{ id: 'relay-model', name: 'relay-model' }],
  });
  return { teamId };
}

// A provider and a saved Coordinator rule: first-run setup is done.
async function seedModel(s) {
  const { teamId } = await seedProvider(s);
  await s.api('PATCH', `/api/teams/${teamId}/routing-rules/coordinator`, {
    provider: 'relay',
    modelId: 'relay-model',
  });
  return { teamId };
}

// The owner picked 简体中文 and has a project, so first-run setup stays away.
async function seedLan(s) {
  const teamId = await teamOf(s);
  await s.api('PATCH', '/api/user/me', { locale: 'zh' });
  await s.api('POST', '/api/projects', { name: 'Cairn', teamId });
  return { teamId };
}

async function gitRepo(dir) {
  const { execFileSync } = await import('node:child_process');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(dir);
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  execFileSync('git', ['-C', dir, '-c', 'user.name=inventory', '-c', 'user.email=inventory@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return dir;
}

// An installed Cairn: a Coordinator model, a local project with a task, a project already on
// GitHub, team memory files, a Slack connection, and a Coordinator thread whose earlier turns
// were compacted and whose last reply names files in a Runner workspace.
async function seedInstall(s) {
  const { teamId } = await seedModel(s);
  await s.api('PATCH', '/api/user/me', { locale: 'zh' });
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const project = await s.api('POST', '/api/projects', {
    name: 'Cairn', teamId, kind: 'local', localPath: await gitRepo(join(s.work, 'cairn')),
  });
  const harbor = await s.api('POST', '/api/projects', {
    name: 'Harbor API', teamId, kind: 'local', localPath: await gitRepo(join(s.work, 'harbor')),
  });
  const todo = await s.api('POST', `/api/projects/${project.id}/todos`, {
    title: '每周依赖巡检',
    spec: '检查依赖更新和许可证变化，列出需要处理的项。',
    start: false,
  });
  const memory = join(s.home, 'server/memory/teams', teamId, 'team');
  mkdirSync(join(memory, 'memory'), { recursive: true });
  writeFileSync(join(memory, 'MEMORY.md'), MEMORY_INDEX);
  writeFileSync(join(memory, 'memory/release-checklist.md'), MEMORY_TOPIC);

  // Rows no API writes without a model, a runner or a GitHub account behind it.
  const { chief } = await s.api('GET', `/api/teams/${teamId}/chief`);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(s.home, 'server/server.db'));
  db.prepare("update project set repoKind = 'github', githubRepo = 'acme/harbor-api', localPath = null where id = ?").run(harbor.id);
  db.prepare('update todo set latestBuildId = ? where id = ?').run('oar-inventory', todo.id);
  const now = Date.now();
  db.prepare(
    "insert into im_connection (id, teamId, userId, platform, accountLabel, secretCipher, status, createdAt, updatedAt) values ('im-slack-1', ?, ?, 'slack', 'Acme 工作区', 'inventory', 'ready', ?, ?)",
  ).run(teamId, chief.userId, now, now);
  const threadId = 'chief-inventory-thread';
  const t0 = now - 3_600_000;
  db.prepare(
    'insert into chief_thread (id, chiefId, userId, teamId, title, createdAt, updatedAt, sessionId, sessionOpenedAt) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(threadId, chief.id, chief.userId, teamId, '看板计数修复', t0, t0 + 60_000, 'inventory-session', t0);
  const rows = [
    ['m1', 'user', '看板拖完卡片计数不对，修一下'],
    ['m2', 'assistant', '看了 run_builds 的结果：error: 计数没刷新 (src/board/count.ts:42)。拖动结束时只更新了目标列，源列的计数没减。'],
    ['m3', 'user', '顺便把空列的计数也隐藏掉'],
    ['m4', 'assistant', '好，空列不再显示 0，拖进第一张卡时再出现计数。'],
    ['c1', 'system', JSON.stringify({ kind: 'compaction', firstKept: 'm5', entries: 4, boundaryAt: null })],
    ['m5', 'user', '现在怎么样了？写个周报给我'],
    ['m6', 'assistant', '修好了：源列和目标列的计数都会刷新，空列隐藏计数。周报写在 docs/weekly-report.md。'],
  ];
  const insert = db.prepare(
    'insert into chief_message (id, threadId, role, content, createdAt, fileSource) values (?, ?, ?, ?, ?, ?)',
  );
  const source = JSON.stringify({ stepId: 'step-1', machineId: 'machine-1', generation: null, workspace: '/work/cairn' });
  rows.forEach(([id, role, text], i) =>
    insert.run(id, threadId, role, JSON.stringify(text), t0 + i * 60_000, id === 'm6' ? source : null),
  );
  db.close();
  return { teamId, projectId: project.id, githubProjectId: harbor.id, todoId: todo.id, threadId };
}

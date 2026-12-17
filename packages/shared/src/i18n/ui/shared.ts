import type { UiText } from './types.js';

export const UI_SHARED = {
  'message.merge_announcement': { zh: '发起了合并', en: 'started a merge' },
  'message.review_announcement': { zh: '发起了 AI 审核', en: 'started an AI review' },
  'message.confirm_announcement': { zh: '通过了确认', en: 'approved the plan' },
  'message.done_announcement': { zh: '标记为已完成', en: 'marked it done' },
  'message.verify_announcement': { zh: '发起了交付验证', en: 'started delivery verification' },
  'message.split_announcement': { zh: '发起了拆解', en: 'started splitting the task' },
  'message.done_row': { zh: '🎉 任务已完成', en: '🎉 Task done' },
  'message.stopped': { zh: '已取消', en: 'Cancelled' },
  'message.rework_reuse_note': {
    zh: '返工回到本分支继续{pr}。',
    en: 'Rework continues on this branch{pr}.',
  },
  'message.rework_reuse_pr': { zh: '，更新原 PR #{n}', en: ', updating the original PR #{n}' },
  'message.rework_new_branch_note': {
    zh: '原 PR {pr} {tail}（{branch}）。',
    en: 'Original PR {pr} {tail} ({branch}).',
  },
  'message.rework_new_branch_merged': {
    zh: '已合并，返工在新分支上重启',
    en: 'merged; rework restarts on a new branch',
  },
  'message.rework_new_branch_closed': {
    zh: '已关闭，返工在新分支上重启',
    en: 'closed; rework restarts on a new branch',
  },
  'message.merged_pr_guard_note': {
    zh: '守卫生效：本任务首 PR #{n}{url} 已在 GitHub 合并，本轮已指示执行侧不再开新 PR（如确有改动，在会话分支上提交并推送）。',
    en: "Guard active: this task's first PR #{n}{url} was merged on GitHub, so this round told the executor not to open another PR (if changes are really needed, commit and push them on the session branch).",
  },
  'message.pr_url': { zh: '（{url}）', en: ' ({url})' },
  'message.second_pr_warning': {
    zh: '警告：本轮开出了新 PR #{n}，而本任务首 PR #{merged}{url} 已合并——疑似重复交付，请人工复核。',
    en: "Warning: this round opened a new PR #{n} while this task's first PR #{merged}{url} was already merged — likely a duplicate delivery; please review manually.",
  },
  'message.project_renamed': {
    zh: '项目已从「{from}」改名为「{to}」。',
    en: 'Project renamed from "{from}" to "{to}".',
  },
  'message.project_repo_retargeted': {
    zh: '项目的 GitHub 仓库已从「{from}」更换为「{to}」。',
    en: 'The project\'s GitHub repository changed from "{from}" to "{to}".',
  },
  'message.project_converted': {
    zh: '项目形态已从 local 转换为 GitHub（{githubRepo}）。',
    en: 'The project moved from local to GitHub ({githubRepo}).',
  },
  'message.project_converted_local': {
    zh: '项目形态已从 GitHub 转换为 local。',
    en: 'The project moved from GitHub to local.',
  },

  'gate.merge_refusal.info_card': {
    zh: '信息卡的产出是报告附件，不进合并：要把内容落进仓库，请建下游代码卡走正常流程',
    en: 'An info card produces report attachments and is never merged: to put the content in the repository, create a downstream code card and go through the normal flow',
  },

  'agent.tool.push': { zh: '推送分支', en: 'Push branches' },
  'agent.tool.skill_create': { zh: '创建技能', en: 'Create skills' },
  'agent.tool.skill_update': { zh: '更新技能', en: 'Update skills' },
  'agent.tool.push.copy': {
    zh: '允许该 Agent 随时提交并推送其工作分支（自行合并发布改动时需要）。',
    en: 'Allow this Agent to commit and push its work branch at any time (needed when it merges release changes itself).',
  },
  'agent.tool.skill_create.copy': {
    zh: '允许该 Agent 向团队技能库添加新技能。',
    en: 'Allow this Agent to add new skills to the team skill library.',
  },
  'agent.tool.skill_update.copy': {
    zh: '允许该 Agent 修改团队技能库中已有的技能。',
    en: 'Allow this Agent to edit existing skills in the team skill library.',
  },
  'agent.permission.secrets': {
    zh: '任务执行时，该 Agent 可在需要密钥的执行步中按需取用团队密钥，每次取用都会留下记录；密钥不预置进 shell 环境。所在执行机需要 {binary} CLI {version} 及以上。',
    en: 'While a task runs, this Agent can fetch team secrets on demand during steps that need them; every fetch is recorded, and secrets are never preloaded into the shell environment. The machine it runs on needs {binary} CLI {version} or newer.',
  },
  'agent.permission.responsibility': {
    zh: '说明该 Agent 的常驻职责，可多行。该说明会注入它执行的每个任务的系统提示词，也会提供给 Coordinator 用于分派。',
    en: "Describe this Agent's standing responsibility; multiple lines are fine. It is injected into the system prompt of every task the Agent runs and is also given to the Coordinator for dispatch.",
  },
  'agent.permission.default_skill': {
    zh: '该 Agent 执行任何任务时自动携带的团队技能，无需在消息中 @ 引用。',
    en: 'The team skill this Agent always carries when running a task; no @ mention in the message is needed.',
  },
  'agent.permission.skills_allowlist': {
    zh: '该 Agent 执行任务时可读取的团队技能范围。开启「不限制」= 全量可读；关闭后仅勾选的技能可读，未勾选一律拒绝——「不限制」与全不勾是两种状态，可随时互转。',
    en: 'The range of team skills this Agent can read while running tasks. Turning on "Unrestricted" means all skills are readable; with it off, only checked skills are readable and unchecked ones are refused — "Unrestricted" and "nothing checked" are two different states you can switch between at any time.',
  },

  'step.kind.plan': { zh: '规划', en: 'Plan' },
  'step.kind.build': { zh: '执行', en: 'Build' },
  'step.kind.session': { zh: '会话', en: 'Session' },
  'step.kind.merge': { zh: '合并', en: 'Merge' },
  'step.kind.chief': { zh: '编排', en: 'Coordinator' },
  'step.kind.review': { zh: '审核', en: 'Review' },
  'step.kind.verify': { zh: '验证', en: 'Verify' },

  'phase.todo.semantics': { zh: '已建档未开始', en: 'Created but not started' },
  'phase.queued.semantics': {
    zh: '已启动，等待空闲执行机',
    en: 'Started, waiting for a free runner',
  },
  'phase.planning.semantics': {
    zh: '读仓库写计划',
    en: 'Reading the repository and writing a plan',
  },
  'phase.confirm.semantics': { zh: '计划就绪等你', en: 'Plan ready, waiting for you' },
  'phase.building.semantics': { zh: '在改', en: 'Changing code' },
  'phase.needs_input.semantics': {
    zh: 'agent 问了问题，等按 requestId 回答',
    en: 'The agent asked a question; the answer is matched by requestId',
  },
  'phase.waiting_merge.semantics': {
    zh: '代码改动已就绪，等待合并',
    en: 'Code changes ready, waiting to merge',
  },
  'phase.done.semantics': {
    zh: '已接受，若选了则已合并',
    en: 'Accepted, and merged if merge was chosen',
  },
  'phase.failed.semantics': { zh: 'run 停在错误上', en: 'The run stopped on an error' },
  'phase.stopped.semantics': { zh: '你在它交付前停下了', en: 'You stopped it before delivery' },
  'phase.closed.semantics': { zh: '未完成即搁置', en: 'Shelved before it was finished' },

  'board.column.todo': { zh: '待开始', en: 'To start' },
  'board.column.running': { zh: '执行中', en: 'Running' },
  'board.column.needs_attention': { zh: '待处理', en: 'Needs attention' },
  'board.column.done': { zh: '已完成', en: 'Done' },

  'chief.rebind_confirm': {
    zh: '更换 Coordinator 的 Agent？Coordinator 的记忆保存在其运行所用的 Agent 上。切换至 <agent> 后，记忆将变为 <agent> 的记忆，当前记忆不会迁移。',
    en: "Switch the Coordinator's agent? The Coordinator's memory lives on the agent it runs on. After switching to <agent>, the memory becomes <agent>'s memory; current memory is not migrated.",
  },
  'chief.input_placeholder': { zh: '有什么可以帮你的？', en: 'How can I help?' },
  'chief.input_placeholder_steering': {
    zh: '继续说，会直接打断',
    en: 'Keep going; this interrupts the current turn',
  },
  'chief.input_placeholder_queued': {
    zh: '尚未开始，新消息会排在后面',
    en: 'Not started yet; new messages are queued',
  },

  'mcp.github.description': {
    zh: '仓库、议题、拉取请求与工作流',
    en: 'Repositories, issues, pull requests and workflows',
  },
  'mcp.github.token_label': { zh: '个人访问令牌', en: 'Personal access token' },
  'mcp.github.token_help': {
    zh: '新建细粒度令牌，选好仓库，给 Contents、Issues、Pull\u00a0requests 读写权限。',
    en: 'Create a fine-grained token, pick the repositories, and grant read/write access to Contents, Issues and Pull requests.',
  },
  'mcp.github.option.readonly': { zh: '只读', en: 'Read-only' },
  'mcp.github.option.toolsets': { zh: '工具集', en: 'Toolsets' },
  'mcp.cloudflare.description': {
    zh: '边缘函数、域名解析与对象存储',
    en: 'Edge functions, DNS and object storage',
  },
  'mcp.cloudflare.token_label': { zh: 'API 令牌', en: 'API token' },
  'mcp.linear.description': { zh: '议题、项目与迭代周期', en: 'Issues, projects and cycles' },
  'mcp.linear.token_label': { zh: 'API 密钥', en: 'API key' },
  'mcp.notion.description': { zh: '页面与数据库', en: 'Pages and databases' },
  'mcp.sentry.description': { zh: '错误与性能问题', en: 'Errors and performance issues' },
  'mcp.supabase.description': {
    zh: '数据库、函数与项目管理',
    en: 'Databases, functions and project management',
  },
  'mcp.supabase.token_label': { zh: '个人访问令牌', en: 'Personal access token' },
  'mcp.supabase.option.project': { zh: '项目 ref', en: 'Project ref' },
  'mcp.supabase.option.readonly': { zh: '只读', en: 'Read-only' },
  'mcp.context7.description': {
    zh: '最新的库文档与代码示例，也支持登录',
    en: 'Up-to-date library docs and code examples, with sign-in supported',
  },
  'mcp.context7.token_label': { zh: 'API 密钥', en: 'API key' },
  'mcp.huggingface.description': {
    zh: '模型、数据集与演示应用',
    en: 'Models, datasets and demo apps',
  },
  'mcp.huggingface.token_label': { zh: '访问令牌', en: 'Access token' },

  'design.element.page_annotation': {
    zh: '页面标注（画在下面的标注图上）',
    en: 'Page annotation (drawn on the marked image below)',
  },
  'design.comment.header': {
    zh: '【批注 · {todoRef}】只改这些批注点到的位置；别的改动先列成后续建议，不要顺手改。',
    en: '[Comments · {todoRef}] Change only what these comments point at; list anything else as follow-up suggestions instead of changing it along the way.',
  },
  'design.comment.current_text': {
    zh: '（当前文字：「{text}」）',
    en: ' (current text: "{text}")',
  },
  'design.comment.line': {
    zh: '{pin}. {fileName} v{version} · {target}{text}：{note}',
    en: '{pin}. {fileName} v{version} · {target}{text}: {note}',
  },
  'design.comment.mark': { zh: '   标注图：', en: '   Marked image:' },
  'design.comment.file_version': { zh: '{fileName} 第 {version} 版', en: '{fileName} v{version}' },
  'design.comment.summary': { zh: '批注 {count} 条 · {files}', en: '{count} comments · {files}' },
  'design.comment.summary_text': { zh: '「{text}」', en: '"{text}"' },
  'design.list_separator': { zh: '、', en: ', ' },

  'ui.fs_pick.choose_folder': {
    zh: 'cairn · 选择项目文件夹',
    en: 'cairn · Choose a project folder',
  },

  'artifact.anchor.selection': { zh: '选区', en: 'Selection' },
  'artifact.anchor.selection_page': { zh: '第 {page} 页的选区', en: 'Selection on page {page}' },
  'artifact.anchor.line': { zh: '第 {from} 行', en: 'Line {from}' },
  'artifact.anchor.lines': { zh: '第 {from}–{to} 行', en: 'Lines {from}–{to}' },
  'artifact.anchor.shapes': {
    zh: '白板上的 {count} 个图形',
    en: '{count} shapes on the whiteboard',
  },
  'artifact.anchor.slide': { zh: '第 {slide} 页幻灯片', en: 'Slide {slide}' },

  'provider.github_copilot.label': {
    zh: 'GitHub Copilot 订阅',
    en: 'GitHub Copilot subscription',
  },
  'provider.chatgpt.label': { zh: 'ChatGPT 订阅', en: 'ChatGPT subscription' },

  'notification.banner.title': { zh: '浏览器通知未开启', en: 'Browser notifications are off' },
  'notification.banner.body': {
    zh: '标签页切换到后台时，通过桌面通知提醒你。',
    en: 'Get a desktop notification when a tab goes to the background.',
  },
  'notification.banner.action': { zh: '开启', en: 'Turn on' },
} as const satisfies Record<string, UiText>;

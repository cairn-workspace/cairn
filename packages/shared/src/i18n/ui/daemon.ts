import type { UiText } from './types.js';

export const UI_DAEMON = {
  'daemon.acp.workspace_busy': {
    zh: '另一个对话仍在使用这个工作区，等了 {seconds} 秒也没结束。等它结束后再发一次这条消息。',
    en: 'Another conversation is still using this workspace and did not finish within {seconds} seconds. Send this message again after it ends.',
  },

  'daemon.browser.first_use_note': {
    zh: '[第一次使用浏览器：这台 Mac 没有 Google Chrome，Cairn 刚下载好了自己的浏览器组件（约 100 MB，只下载这一次）。]',
    en: '[First time using the browser: this Mac has no Google Chrome, so Cairn just downloaded its own browser component (about 100 MB, a one-time download).]',
  },
  'daemon.browser.download_too_large': {
    zh: '下载的文件大小超出限制',
    en: 'The downloaded file exceeds the size limit',
  },
  'daemon.browser.download_checksum': {
    zh: '下载的文件校验不通过',
    en: 'The downloaded file failed its checksum',
  },
  'daemon.browser.download_launch_failed': {
    zh: '下载的浏览器组件在这台 Mac 上启动不了',
    en: 'The downloaded browser component cannot start on this Mac',
  },
  'daemon.browser.download_dir_busy': {
    zh: '另一次下载还占着安装目录，最多 15 分钟后可以重试',
    en: 'Another download is still using the install directory; retry in at most 15 minutes',
  },
  'daemon.browser.download_in_progress': {
    zh: '浏览器组件还在下载（已完成 {percent}%），下载会在后台继续；请过一两分钟再让我打开一次。',
    en: 'The browser component is still downloading ({percent}% complete); the download continues in the background. Ask me to open it again in a minute or two.',
  },
  'daemon.browser.download_failed': {
    zh: '浏览器组件下载失败：{reason}。请再让我打开一次，会重新下载。',
    en: 'The browser component failed to download: {reason}. Ask me to open it again and it will download again.',
  },
  'daemon.browser.launch_failed_fallback': {
    zh: '安装后启动不了',
    en: 'it cannot start after installation',
  },
  'daemon.browser.too_many_browsers': {
    zh: '这台 Mac 上同时打开的浏览器太多了，请过半小时再试。',
    en: 'Too many browsers are open on this Mac at the same time; try again in half an hour.',
  },

  'daemon.attachments.invalid_key': {
    zh: '[图片附件形态不合法（key 语法外）——该图片未交付]',
    en: '[Invalid image attachment form (outside the key grammar) — the image was not delivered]',
  },
  'daemon.attachments.unavailable': {
    zh: '[图片附件 {key} 不可用：{reason} — 该图片未交付]',
    en: '[Image attachment {key} is unavailable: {reason} — the image was not delivered]',
  },
  'daemon.attachments.described': {
    zh: '[图片附件 {fileName} — 当前模型看不到图片，已由视觉模型 {attribution} 转录为文字：\n{text}]',
    en: '[Image attachment {fileName} — the current model cannot see images, so the vision model {attribution} transcribed it to text:\n{text}]',
  },
  'daemon.attachments.materialized_text_only': {
    zh: '[图片附件 {fileName} — 当前模型看不到图片，已保存为本地文件：{path}；如需文字内容，可用 bash 运行 tesseract "{path}" stdout 转录]',
    en: '[Image attachment {fileName} — the current model cannot see images, so it was saved as a local file: {path}; for its text, run tesseract "{path}" stdout with bash]',
  },
  'daemon.attachments.materialized_log': {
    zh: 'attachment materialized: {fileName} → {path} ({mimeType} 不支持内联交付，走 Read 路线)',
    en: 'attachment materialized: {fileName} → {path} ({mimeType} cannot be delivered inline, using the Read route)',
  },
  'daemon.attachments.materialized_read': {
    zh: '[图片附件 {fileName}（{mimeType} 不支持内联交付）——用 Read 工具读取以下路径查看图片：{path}]',
    en: '[Image attachment {fileName} ({mimeType} cannot be delivered inline) — read this path with the Read tool to view the image: {path}]',
  },

  'daemon.claude.subscription_missing': {
    zh: 'claude-code 步骤没有启动：团队暂无可用的 Claude 订阅。执行机自己的 Claude 登录不会被使用。补法：在终端运行 `claude setup-token`，把 token 添加到 cairn 的「设置 → 模型路由」。',
    en: 'The claude-code step did not start: the team has no available Claude subscription. A Claude sign-in on the Runner itself is not used. To fix: run `claude setup-token` in a terminal and add the token under cairn Settings → Model routing.',
  },
  'daemon.claude.team_auth_failed': {
    zh: '你的 Claude 订阅登录已失效（token 被拒绝或已撤销），Coordinator 和任务暂时无法使用。补法：在终端运行 `claude setup-token` 拿一个新 token，到 cairn 的「设置 → 模型路由」里打开这个订阅，在「凭据」里换上，无需移除。CLI 原因：{cliMessage}',
    en: 'Your Claude subscription sign-in is no longer valid (the token was rejected or revoked), so the Coordinator and tasks cannot use it for now. To fix: run `claude setup-token` in a terminal, then open this subscription in cairn Settings → Model routing and paste the new token under Credential; no need to remove it. CLI reason: {cliMessage}',
  },

  'daemon.workspace.local_repo_unreachable': {
    zh: 'local 形态项目无法在 Runner「{machineName}」上执行步骤：仓库路径 {repoPath} 在本机不可达（{reason}）。local 形态的仓库真值在登记机的文件系统上，其它 Runner 看不到该路径——本项目只能在仓库所在 Runner 上运行。补法（任选其一）：① 把任务的钉选 Runner 改回仓库所在 Runner（或取消钉选，由该 Runner 认领）；② 跨机开发请用 GitHub 形态建项目（githubRepo 为真值）。',
    en: 'local projects cannot run steps on Runner "{machineName}": the repository path {repoPath} is unreachable on this computer ({reason}). The source of truth for a local repository is the file system of the computer that registered it, so other Runners cannot see that path—this project can only run on the Runner that holds the repository. To fix (choose one): 1) point the task\'s pinned Runner back to the Runner that holds the repository (or unpin it and let that Runner claim the task); 2) to work across computers, create a GitHub project instead (githubRepo as the source of truth).',
  },
  'daemon.workspace.local_reason.not_found': { zh: '路径不存在', en: 'the path does not exist' },
  'daemon.workspace.local_reason.not_git': {
    zh: '不是 git 仓库',
    en: 'it is not a Git repository',
  },
  'daemon.workspace.local_reason.not_absolute': {
    zh: '需要绝对路径',
    en: 'an absolute path is required',
  },
  'daemon.workspace.local_reason.protected_folder': {
    zh: '不能选择根目录、主目录或桌面/文稿/下载等系统文件夹',
    en: 'system folders such as the root, home, Desktop, Documents or Downloads cannot be used',
  },
  'daemon.workspace.local_reason.not_directory': {
    zh: '路径不是文件夹',
    en: 'the path is not a folder',
  },

  'daemon.git.merge_result': {
    zh: 'git merge origin/{branch} 结果为 "{output}"',
    en: 'git merge origin/{branch} returned "{output}"',
  },
  'daemon.git.push_denied': {
    zh: 'Agent 未获「{tool}」授权——本轮提交保留在本地工作分支 {branch}，未推送到远端',
    en: 'The agent lacks the "{tool}" permission, so this round\'s commit stays on the local work branch {branch} and was not pushed',
  },
  'daemon.git.plain_folder_conflict': {
    zh: '以下文件在你的本地文件夹里也有冲突改动，未自动覆盖原文件夹：{files}。任务改动已保留在本次任务记录中。',
    en: "These files also have conflicting changes in your local folder, so the original folder was not overwritten: {files}. The task's changes are kept in this task's record.",
  },
  'daemon.git.plain_folder_disabled': {
    zh: '本地文件夹快照超时，本轮已停用保护快照（未中断任务运行）。',
    en: 'The local folder snapshot timed out, so protected snapshots are disabled for this round (the task kept running).',
  },
  'daemon.git.plain_folder_incomplete': {
    zh: '本地文件夹写回未完成（{status}）。',
    en: 'Writing back to the local folder did not finish ({status}).',
  },
  'daemon.git.brief_marker': {
    zh: '分支 {branch} 的历史里带着运行简报的标记块（{files}）——agent 在步内自行提交时 daemon 拦不住。合并前请确认这些文件不该进交付物',
    en: 'The history of branch {branch} contains run-brief marker blocks ({files}); the daemon cannot stop the agent from committing inside a step. Before merging, confirm these files should not be part of the deliverable.',
  },

  'daemon.shadow.partial_write_unknown': {
    zh: '上次本地文件夹写回或撤销中断，目录状态未知，请先手动核对后再操作',
    en: 'The last local-folder write-back or undo was interrupted, so the folder state is unknown; check it manually before continuing.',
  },
  'daemon.shadow.partial_write': {
    zh: '上次写回在完成前中断，请手动检查本地目录改动',
    en: 'The last write-back was interrupted before finishing; check the changes in the local folder manually.',
  },
  'daemon.shadow.snapshot_disabled': {
    zh: '快照超时，本目录本轮已停用保护快照',
    en: 'The snapshot timed out, so protected snapshots are disabled for this folder this round.',
  },
  'daemon.shadow.target_missing': {
    zh: '目标本地文件夹已不存在或被移动',
    en: 'The target local folder no longer exists or was moved.',
  },
  'daemon.shadow.target_replaced': {
    zh: '目标本地文件夹已被替换或初始化为 Git 仓库',
    en: 'The target local folder was replaced or initialized as a Git repository.',
  },
  'daemon.shadow.target_replaced_refuse': {
    zh: '目标本地文件夹已被替换或初始化为 Git 仓库，拒绝写入',
    en: 'The target local folder was replaced or initialized as a Git repository, so writing was refused.',
  },
  'daemon.shadow.merge_conflict': {
    zh: '合并冲突：{files}',
    en: 'Merge conflict: {files}',
  },
  'daemon.shadow.concurrent_modified': {
    zh: '写回期间目标文件被修改：{files}',
    en: 'Target files changed during write-back: {files}',
  },
  'daemon.shadow.snapshot_missing_record': {
    zh: '找不到该任务的快照记录',
    en: 'The snapshot record for this task was not found.',
  },
  'daemon.shadow.partial_write_undo': {
    zh: '上次本地文件夹写回中断，请先手动核对目录',
    en: 'The last local-folder write-back was interrupted; check the folder manually first.',
  },
  'daemon.shadow.in_place_no_merge': {
    zh: '原地运行的大目录任务不支持单独再合并',
    en: 'A large-folder task that runs in place cannot be merged back separately.',
  },
  'daemon.shadow.undone_no_merge': {
    zh: '本次本地目录改动已撤销，如需再次改动请新建或重跑任务',
    en: 'This local-folder change was undone; create or rerun the task if you need more changes.',
  },
  'daemon.shadow.history_missing': {
    zh: '历史快照已被清理或缺失，无法自动撤销',
    en: 'The history snapshot was cleaned up or is missing, so it cannot be undone automatically.',
  },
  'daemon.shadow.undo_conflict': {
    zh: '撤销冲突：{files}',
    en: 'Undo conflict: {files}',
  },
  'daemon.shadow.undo_concurrent_modified': {
    zh: '撤销期间目标文件被修改：{files}',
    en: 'Target files changed during undo: {files}',
  },

  'daemon.step.root_cause': {
    zh: '；根因: {cause}',
    en: '; root cause: {cause}',
  },
  'daemon.step.fresh_session_reset_log': {
    zh: '返工新会话：工作区回退到分支头',
    en: 'Fresh rework session: workspace reset to the branch head',
  },
  'daemon.step.fresh_session_reset_failed': {
    zh: '新会话轮未能回退工作区到分支头（{reason}）——上一轮未提交的改动可能带入本轮',
    en: 'The fresh session could not reset the workspace to the branch head ({reason}); uncommitted changes from the previous round may carry into this one.',
  },
  'daemon.step.image_rejected': {
    zh: '图片未被模型读取：模型 {model} 拒绝了图片输入（{detail}），已将图片改为文字转录或本地文件交付并重试本步骤',
    en: 'The model did not read the images: model {model} rejected image input ({detail}), so the images were delivered as text transcriptions or local files and this step was retried.',
  },
  'daemon.step.image_unsupported': {
    zh: '图片未被模型读取：模型 {model} 不支持图片输入，{count} 张图片已改用文字转录或本地文件交付',
    en: 'The model did not read the images: model {model} does not support image input, so {count} image(s) were delivered as text transcriptions or local files instead.',
  },
  'daemon.step.mcp_servers_not_started': {
    zh: '本轮没有加载 MCP 服务：{servers} 启动失败，已在不带这些工具的情况下继续。',
    en: 'These MCP servers did not load this turn: {servers}. The turn continued without their tools.',
  },
  'daemon.step.steer_image_unsupported': {
    zh: '图片未被模型读取：追加消息中的 {count} 张图片未以图片形式交付（当前模型不支持图片输入），已改用文字转录或本地文件交付',
    en: 'The model did not read the images: {count} image(s) in the appended message were not delivered as images (the current model does not support image input) and were delivered as text transcriptions or local files instead.',
  },
  'daemon.step.workspace_wait': {
    zh: '另一个对话正在使用这个工作区，这条消息在等它结束后再继续（最多 {seconds} 秒）。',
    en: 'Another conversation is using this workspace; this message will continue after it ends (up to {seconds} seconds).',
  },
  'daemon.step.start_commit_unavailable': {
    zh: '步起点 commit 不可得',
    en: 'The step-start commit is unavailable',
  },
  'daemon.step.review_rewind_failed': {
    zh: '审核检出未能回退到本轮起点（{reason}）——本轮审核对工作区的写入可能残留，合并前请确认工作区状态',
    en: 'The review step could not rewind to the start of this round ({reason}); writes from this review may remain in the workspace, so confirm the workspace state before merging.',
  },
  'daemon.step.preparing_workspace': {
    zh: '准备工作区...',
    en: 'Preparing workspace...',
  },

  'daemon.verdict.schema_failed': {
    zh: 'verdict JSON 契约校验失败：{failure}',
    en: 'Verdict JSON contract check failed: {failure}',
  },
  'daemon.verdict.review_not_found': {
    zh: '审核步输出中未找到 verdict JSON（agent 未按契约输出）',
    en: 'No verdict JSON found in the review step output (the agent did not follow the contract).',
  },
  'daemon.verdict.verify_not_found': {
    zh: '验证步输出中未找到 verdict JSON（agent 未按契约输出）',
    en: 'No verdict JSON found in the verify step output (the agent did not follow the contract).',
  },
  'daemon.verdict.finding_format': {
    zh: 'findings[{index}]({where}): 格式错误',
    en: 'findings[{index}]({where}): malformed',
  },
  'daemon.verdict.findings_dropped': {
    zh: '（注：{count} 条 finding 因格式问题被丢弃：{list}）',
    en: '(Note: {count} finding(s) were dropped for formatting problems: {list})',
  },
  'daemon.verdict.evidence_format': {
    zh: 'evidence[{index}]: 格式错误',
    en: 'evidence[{index}]: malformed',
  },
  'daemon.verdict.evidence_dropped': {
    zh: '（注：{count} 条 evidence 因格式问题被丢弃：{list}）',
    en: '(Note: {count} evidence item(s) were dropped for formatting problems: {list})',
  },

  'daemon.machine.runners_page': { zh: '执行机', en: 'Runners' },
  'daemon.list.comma': { zh: '、', en: ', ' },
  'daemon.list.semicolon': { zh: '；', en: '; ' },
  'daemon.list.quoted_separator': { zh: '」「', en: '" and "' },
} as const satisfies Record<string, UiText>;

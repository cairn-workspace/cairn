import type { UiText } from './types.js';

export const UI_HTTP = {
  'http.common.list_separator': { zh: '，', en: ', ' },
  'http.common.enum_separator': { zh: '、', en: ', ' },

  'http.ci.grind_blocked_check': {
    zh: '「{name}」（{conclusion}）',
    en: '"{name}" ({conclusion})',
  },
  'http.ci.grind_blocked_branch_ref': { zh: '分支「{branch}」', en: 'branch "{branch}"' },
  'http.ci.grind_blocked': {
    zh: 'PR #{pr} 的 head {head} 上，检查 {names} 的结论不算通过：磨绿不推进、也不派修复步。等它重新运行，或由人处理。',
    en: 'On the head {head} of PR #{pr}, the check results for {names} do not count as passing: CI grind neither advances nor dispatches a fix step. Wait for it to rerun, or handle it by hand.',
  },

  'http.step_kind.plan': { zh: '规划', en: 'planning' },
  'http.step_kind.build': { zh: '执行', en: 'build' },
  'http.step_kind.session': { zh: '会话', en: 'session' },
  'http.step_kind.merge': { zh: '合并', en: 'merge' },
  'http.step_kind.chief': { zh: '编排', en: 'orchestration' },
  'http.step_kind.review': { zh: '审核', en: 'review' },
  'http.step_kind.verify': { zh: '验证', en: 'verification' },

  'http.merge.stale_build': {
    zh: '这次运行已不是任务的当前运行（任务重新运行过），cairn 不经它合并 PR #{pr}',
    en: "This run is no longer the task's current run (the task was run again), so cairn will not merge PR #{pr} through it",
  },
  'http.merge.busy_step': {
    zh: '本任务还有一个{kind}步在排队或正在运行，它收尾时还会推送提交：等它运行完成再合并。',
    en: 'The task still has a {kind} step queued or running, and it will push commits when it finishes: wait for it to finish before merging.',
  },
  'http.merge.reason_timeout': { zh: '请求超时', en: 'the request timed out' },
  'http.merge.reason_network': { zh: '网络错误', en: 'network error' },
  'http.merge.reason_malformed': {
    zh: 'HTTP {status}，应答读不出',
    en: 'HTTP {status}, unreadable response',
  },
  'http.merge.keep_branch_hint': {
    zh: '分支和 PR 保留，可在 GitHub 上核对后合并',
    en: 'the branch and PR are kept, so you can check them on GitHub and merge there',
  },
  'http.merge.no_secret_box': {
    zh: 'PR #{pr} 要经 GitHub 合并，但 server 没有配置密钥（secret box），读不了团队的 GitHub 连接：请检查 server 的密钥配置。',
    en: 'PR #{pr} has to be merged through GitHub, but the server has no secret box configured, so it cannot read the team GitHub connection: check the server secret configuration.',
  },
  'http.merge.reconnect': { zh: '重新连接 GitHub', en: 'reconnect GitHub' },
  'http.merge.connect': { zh: '连接 GitHub', en: 'connect GitHub' },
  'http.merge.failed_connect': {
    zh: '任务处于失败态：{connect} 后重新请求合并',
    en: 'The task is in the failed phase: {connect}, then request the merge again',
  },
  'http.merge.connect_next': {
    zh: '请{connect} 后重新请求合并，或直接在 GitHub 上合并这张 PR（{hint}；私有仓库没有连接时对账读不到它）',
    en: '{connect}, then request the merge again, or merge this PR directly on GitHub ({hint}; reconciliation cannot read a private repository without a connection)',
  },
  'http.merge.unreadable_connection': {
    zh: 'PR #{pr} 要经 GitHub 合并，但团队的 GitHub 连接解不开（密钥换过或密文损坏）：{next}。',
    en: 'PR #{pr} has to be merged through GitHub, but the team GitHub connection cannot be decrypted (the key changed or the ciphertext is damaged): {next}.',
  },
  'http.merge.no_connection': {
    zh: 'PR #{pr} 要经 GitHub 合并，但团队没有连接 GitHub：{next}。',
    en: 'PR #{pr} has to be merged through GitHub, but the team has not connected GitHub: {next}.',
  },
  'http.merge.in_flight': {
    zh: 'PR #{pr} 的合并请求正在进行，等它返回后再试。',
    en: 'A merge request for PR #{pr} is already running; try again when it returns.',
  },
  'http.merge.phase_changed': {
    zh: '读取 PR 期间任务相位已变为 {phase}，没有发起合并',
    en: "The task's phase changed to {phase} while the PR was being read, so no merge was started",
  },
  'http.merge.unreadable_pr': {
    zh: '读不到 PR #{pr} 在 GitHub 上的状态（网络、限流或 GitHub 连接失效），没有发起合并：请稍后重试。',
    en: 'Could not read the state of PR #{pr} on GitHub (network, rate limit or an expired GitHub connection), so no merge was started: try again later.',
  },
  'http.merge.closed_unmerged': {
    zh: 'PR #{pr} 在 GitHub 上已关闭且未合并，无法合并：重新打开它，或重新运行任务。',
    en: 'PR #{pr} is closed but not merged on GitHub, so it cannot be merged: reopen it, or run the task again.',
  },
  'http.merge.foreign_head': {
    zh: 'PR #{pr} 的 head 不是本任务在 {owner}/{repo} 的工作分支「{branch}」，cairn 不合并它：请在 GitHub 上核对这张 PR。',
    en: 'The head of PR #{pr} is not this task\'s working branch "{branch}" in {owner}/{repo}, so cairn will not merge it: check this PR on GitHub.',
  },
  'http.merge.no_write_access': {
    zh: 'PR #{pr} 的作者对仓库没有写权限（author_association {association}），cairn 不经 API 合并它：请在 GitHub 上核对后合并（{hint}）。',
    en: 'The author of PR #{pr} has no write access to the repository (author_association {association}), so cairn will not merge it through the API: check it on GitHub and merge there ({hint}).',
  },
  'http.merge.missing': { zh: '缺失', en: 'missing' },
  'http.merge.already_merged': {
    zh: 'PR #{pr} 已在 GitHub 合并，没有再发起合并：{hint}。',
    en: 'PR #{pr} is already merged on GitHub, so no merge was started: {hint}.',
  },
  'http.merge.already_merged_row': {
    zh: 'PR #{pr} 已在 GitHub 合并：cairn 对账核对后收尾（核对不上时在时间线说明）。',
    en: 'PR #{pr} is already merged on GitHub: cairn reconciliation will confirm it and wrap up (the timeline explains if it cannot).',
  },
  'http.merge.no_checkpoint': {
    zh: '本任务没有可核对的推送提交（执行步未回报有效的提交 SHA），cairn 不经 GitHub 合并 PR #{pr}：请在 GitHub 上核对后合并（{hint}），或重新运行任务。',
    en: 'This task has no pushed commit to check (the execute step did not report a valid commit SHA), so cairn will not merge PR #{pr} through GitHub: check it on GitHub and merge there ({hint}), or run the task again.',
  },
  'http.merge.head_mismatch': {
    zh: 'PR #{pr} 的 head 是 {head}，不是本任务最后推送的提交 {checkpoint}：GitHub 可能尚未同步刚推送的提交（稍后重试），或分支上有了别的提交（有人推送，或点了 Update branch）。cairn 只合并它推送过的提交；请在 GitHub 上核对后合并（{hint}），或让任务再跑一轮。',
    en: 'The head of PR #{pr} is {head}, not the commit this task pushed last, {checkpoint}: GitHub may not have synced the new push yet (retry later), or the branch has other commits (someone pushed, or clicked Update branch). cairn merges only the commit it pushed; check it on GitHub and merge there ({hint}), or run the task again.',
  },
  'http.merge.rate_limit_retry': {
    zh: '，{seconds} 秒后再试',
    en: '; try again in {seconds}s',
  },
  'http.merge.rate_limit_reset': {
    zh: '，限流在 {at} 解除',
    en: '; the rate limit lifts at {at}',
  },
  'http.merge.detail_suffix': { zh: '：{message}', en: ': {message}' },
  'http.merge.rate_limited': {
    zh: 'GitHub 限流，没有处理合并 PR #{pr} 的请求（HTTP {status}{when}）{detail}——稍后重新请求合并，或直接在那里合并（{hint}）',
    en: 'GitHub is rate limiting, so the request to merge PR #{pr} was not handled (HTTP {status}{when}){detail} — request the merge again later, or merge directly there ({hint})',
  },
  'http.merge.unauthorized': {
    zh: 'GitHub 不认团队的 GitHub 连接（HTTP 401），PR #{pr} 没有合并：请重新连接 GitHub 后重新请求合并。',
    en: 'GitHub does not accept the team GitHub connection (HTTP 401), so PR #{pr} was not merged: reconnect GitHub and request the merge again.',
  },
  'http.merge.refused': {
    zh: 'GitHub 拒绝合并 PR #{pr}（HTTP {status}）{detail}——可在 GitHub 上处理后直接在那里合并（{hint}）',
    en: 'GitHub refused to merge PR #{pr} (HTTP {status}){detail} — handle it on GitHub and merge directly there ({hint})',
  },
  'http.merge.merged_row': {
    zh: 'PR #{pr} 已由 cairn 经 GitHub 合并（squash，合并提交 {sha}）',
    en: 'PR #{pr} was merged by cairn through GitHub (squash, merge commit {sha})',
  },
  'http.merge.unconfirmed_row': {
    zh: '已请 GitHub 合并 PR #{pr}，GitHub 没有明确答复（{reason}）。cairn 对账会读这张 PR；尚未确认合并结果，不会重复发起合并。',
    en: 'Asked GitHub to merge PR #{pr}, but GitHub gave no clear answer ({reason}). cairn reconciliation will read this PR; the merge is not confirmed yet, so it will not request it again.',
  },
  'http.merge.duplicate_delivery': {
    zh: '本任务已有已合并的 PR #{prior}，本 build 又开了 PR #{pr}——疑似重复交付，拒绝发起合并（请人工复核后处理）',
    en: 'This task already has merged PR #{prior} and this build opened PR #{pr} as well — this looks like a duplicate delivery, so no merge was started (review it by hand first)',
  },
  'http.merge.local_path_missing': {
    zh: '本地项目没有仓库路径，拒绝走未受控合并',
    en: 'The local project has no repository path, so it will not go through an uncontrolled merge',
  },
  'http.merge.in_place': {
    zh: '原地运行的大目录任务直接作用于原目录，无需单独合并',
    en: 'An in-place task on a large folder works on that folder directly, so it needs no separate merge',
  },
  'http.merge.local_already_merged': {
    zh: '本次本地目录改动已合并，无需重复合并',
    en: 'This local folder change is already merged, so it needs no second merge',
  },
  'http.merge.local_undone': {
    zh: '本次本地目录改动已撤销，如需再次改动请新建或重跑任务',
    en: 'This local folder change was undone; to change it again, create a new task or run this one again',
  },
  'http.merge.local_default_branch_unreadable': {
    zh: '无法读取本地仓库默认分支，拒绝走未受控合并',
    en: "Could not read the local repository's default branch, so it will not go through an uncontrolled merge",
  },
  'http.merge.step_in_flight': {
    zh: '这个构建已有一个合并步在排队或正在运行，等它结束再发起',
    en: 'This build already has a merge step queued or running; start another one after it finishes',
  },
  'http.merge.local_failed': {
    zh: '合并没有成功：{reason}',
    en: 'The merge did not succeed: {reason}',
  },

  'http.ci.conflict_rounds_max': {
    zh: 'PR #{pr} 与默认分支「{branch}」冲突，已自动解冲突 {rounds} 轮仍冲突：不再派解冲突步，由人处理（在 GitHub 上解决冲突，或打回重做）。',
    en: 'PR #{pr} conflicts with the default branch "{branch}" and is still conflicted after {rounds} automatic conflict rounds: no more conflict steps will be queued and a person has to handle it (resolve the conflict on GitHub, or send it back for rework).',
  },
  'http.ci.adopt_pull': {
    zh: 'PR #{from} {reason}；本任务工作分支「{branch}」上{state}的 PR #{to} 改记为本任务的 PR，对账接着读它。',
    en: 'PR #{from} {reason}; PR #{to}, {state} on this task\'s working branch "{branch}", is now recorded as this task\'s PR and reconciliation will follow it.',
  },
  'http.ci.pr_state_open': { zh: '开着', en: 'open' },
  'http.ci.pr_state_merged': { zh: '已合并', en: 'merged' },
  'http.ci.behind_default': {
    zh: 'PR #{pr} 落后于默认分支「{branch}」。cairn 不替人更新分支，合并由人做：在 GitHub 上点 Update branch（即 PUT pulls/{pr}/update-branch，带 expected_head_sha 为当前 head），CI 重新运行后再合并。',
    en: 'PR #{pr} is behind the default branch "{branch}". cairn does not update branches for people, so a person does the merge: click Update branch on GitHub (PUT pulls/{pr}/update-branch with expected_head_sha set to the current head), then merge after CI runs again.',
  },
  'http.ci.merged_commit': { zh: '合并提交 {sha}', en: 'merge commit {sha}' },
  'http.ci.merged_by': { zh: '由 {user} 合并', en: 'merged by {user}' },
  'http.ci.merged_row': { zh: 'PR #{pr} 已在 GitHub 合并', en: 'PR #{pr} was merged on GitHub' },
  'http.ci.merged_row_detail': { zh: '{merged}（{detail}）', en: '{merged} ({detail})' },
  'http.ci.foreign_head': {
    zh: 'PR #{pr} 的 head 不是本任务在 {repo} 的工作分支「{branch}」，可能是别人 fork 里同名分支开的 PR。对账不据它收尾或打回；任务留在审核关口，由人核对这张 PR。',
    en: 'The head of PR #{pr} is not this task\'s working branch "{branch}" in {repo}; it may be a PR from a same-named branch in a fork owned by someone else. Reconciliation will not wrap up or send back the task based on it; the task stays at the review gate for a person to check this PR.',
  },
  'http.ci.adopt_reason_foreign': {
    zh: '的 head 不是本任务的工作分支',
    en: "head is not this task's working branch",
  },
  'http.ci.merged_into_other': {
    zh: 'PR #{pr} 合并进了分支「{base}」，不是默认分支「{default}」，改动尚未进入默认分支。任务留在审核关口，由人决定下一步。',
    en: 'PR #{pr} was merged into branch "{base}", not the default branch "{default}", so the change has not reached the default branch. The task stays at the review gate for a person to decide the next step.',
  },
  'http.ci.closed_other_base': {
    zh: 'PR #{pr} 的目标分支是「{base}」，不是默认分支「{default}」；它在 GitHub 关闭且未合并，可能是从工作分支往别的分支开的另一张 PR。对账不据它打回；任务留在审核关口，由人核对这张 PR。',
    en: 'The base branch of PR #{pr} is "{base}", not the default branch "{default}"; it was closed without merging on GitHub and may be another PR opened from the working branch to a different branch. Reconciliation will not send the task back based on it; the task stays at the review gate for a person to check this PR.',
  },
  'http.ci.adopt_reason_closed': {
    zh: '在 GitHub 关闭且未合并',
    en: 'closed without merging on GitHub',
  },
  'http.ci.closed_unmerged_row': {
    zh: 'PR #{pr} 已在 GitHub 关闭且未合并，多半是有人决定不要这次改动。是否重做由人决定；重启任务会新开分支与 PR。',
    en: 'PR #{pr} was closed without merging on GitHub, most likely because someone decided against this change. A person decides whether to redo it; restarting the task opens a new branch and PR.',
  },
  'http.ci.compare_unreadable': {
    zh: 'PR #{pr} 已在 GitHub 合并，但暂时读不到 compare（GitHub 出错、超时或限流），无法确认分支提交 {commit} 在这次合并里；稍后重试。',
    en: 'PR #{pr} was merged on GitHub, but the compare is unreadable for now (GitHub error, timeout or rate limit), so it cannot be confirmed that branch commit {commit} is part of this merge; retry later.',
  },
  'http.ci.compare_missing': {
    zh: 'PR #{pr} 已在 GitHub 合并（合并时 head {head}），但 GitHub 上找不到分支提交 {commit}（可能从没推送过），无法确认它在这次合并里。任务留在审核关口。',
    en: 'PR #{pr} was merged on GitHub (head {head} at merge time), but branch commit {commit} cannot be found on GitHub (it may never have been pushed), so it cannot be confirmed as part of this merge. The task stays at the review gate.',
  },
  'http.ci.compare_invalid': {
    zh: 'PR #{pr} 已在 GitHub 合并，但执行机回报的分支提交不是有效的提交 SHA，无法核对它是否在这次合并里。任务留在审核关口。',
    en: 'PR #{pr} was merged on GitHub, but the branch commit reported by the runner is not a valid commit SHA, so it cannot be checked against this merge. The task stays at the review gate.',
  },
  'http.ci.compare_diverged': {
    zh: 'PR #{pr} 已在 GitHub 合并（合并时 head {head}），但分支提交 {commit} 不是那个 head 的祖先：合并之后又推了提交，或分支被改写过。这部分改动可能尚未进入默认分支；任务留在审核关口，由人把这个提交另行合入默认分支。',
    en: 'PR #{pr} was merged on GitHub (head {head} at merge time), but branch commit {commit} is not an ancestor of that head: commits were pushed after the merge, or the branch was rewritten. Some of this change may not have reached the default branch; the task stays at the review gate for a person to merge this commit into the default branch separately.',
  },

  'http.dispatch.missing_devin': {
    zh: '执行机 {name} 尚未安装 Devin（托管下载失败或未上线）：等它上线或重启执行机。',
    en: 'Runner {name} does not have Devin installed yet (the managed download failed or is not available): wait for it or restart the runner.',
  },
  'http.dispatch.missing_antigravity': {
    zh: '执行机 {name} 尚未安装 Antigravity（agy 未检测到且托管下载失败或未上线）：请安装 agy 或重启执行机。',
    en: 'Runner {name} does not have Antigravity installed yet (agy was not detected and the managed download failed or is not available): install agy or restart the runner.',
  },
  'http.dispatch.missing_runtime': {
    zh: '执行机 {name} 上没有检测到 {runtime}：安装后重启执行机。',
    en: '{runtime} was not found on runner {name}: install it and restart the runner.',
  },
  'http.dispatch.model_delisted': {
    zh: '执行机 {name} 的模型 {model} 已被上游下架（/v1/messages 404）。换一个活模型，或联系上游恢复上架。',
    en: 'Model {model} on runner {name} was delisted upstream (/v1/messages 404). Switch to a live model, or ask the upstream to list it again.',
  },
  'http.dispatch.models_unreported': {
    zh: '执行机 {name} 尚未上报模型清单（后台服务版本过旧或未上线），无法校验模型 {model}。',
    en: 'Runner {name} has not reported its model list yet (its agent is outdated or offline), so model {model} cannot be checked.',
  },
  'http.dispatch.model_not_configured': {
    zh: '执行机 {name} 未配置模型 {model}（在该执行机的 ~/.claude/settings.json 配上，或在路由规则里换模型）。',
    en: 'Model {model} is not configured on runner {name} (add it to ~/.claude/settings.json on that runner, or pick another model in the routing rules).',
  },
  'http.dispatch.quota_hold': {
    zh: '等额度：模型额度用尽，已挂起等待恢复（{message}）。下次尝试 {when}，额度恢复后将自动继续，无需人工重新运行。',
    en: 'Waiting for quota: the model ran out of quota and the step is parked until it recovers ({message}). Next attempt at {when}; it continues automatically once quota returns, with no need to run it again.',
  },

  'http.runner.already_started': {
    zh: '这个任务已经开工，换执行机请新开任务',
    en: 'This task has already started; to use another runner, create a new task',
  },
  'http.runner.local_project_pinned': {
    zh: '项目代码只在一台执行机上，不能改到别的执行机',
    en: 'The project code lives on one runner only, so it cannot move to another runner',
  },
  'http.runner.session_started': {
    zh: '这个任务已经开过会话，换执行机请新开任务',
    en: 'This task already has a session; to use another runner, create a new task',
  },
  'http.runner.cannot_run': {
    zh: '{machine} 现在无法运行这个任务',
    en: '{machine} cannot run this task right now',
  },
  'http.runner.target_offline': {
    zh: '{machine} 现在离线，等它上线后再切',
    en: '{machine} is offline; wait until it is online before moving the task',
  },
  'http.runner.task_archived': {
    zh: '这个任务已经归档，不能换执行机',
    en: 'This task is archived and cannot move to another runner',
  },
  'http.runner.task_finished': {
    zh: '这个任务已经结束，不能换执行机',
    en: 'This task has finished and cannot move to another runner',
  },
  'http.runner.move_continue': {
    zh: '继续这个任务，把它换到 {machine} 上跑。当前分支上的改动都已提交并推送，接着做完剩下的部分。',
    en: 'Continue this task on {machine}. Its branch is committed and pushed; pick up the remaining work there.',
  },

  'http.todo.failed_to_review_manual': {
    zh: 'failed 任务的审核关口恢复由合并/审核重新运行动作发起（build 腿已交付时），手动改相不收',
    en: 'A failed task returns to the review gate through a merge or review rerun action (when the build leg has delivered); a manual phase change is not accepted',
  },
  'http.todo.done_to_todo_without_changes': {
    zh: '无变更产物的已完成任务不能拖回待处理（没有可重开验收的东西）',
    en: 'A finished task with no changes cannot be dragged back to pending (there is nothing to reopen for acceptance)',
  },
  'http.todo.github_issue_move': {
    zh: '从 GitHub issue 导入的任务不能换项目',
    en: 'A task imported from a GitHub issue cannot move to another project',
  },
  'http.todo.started_move': {
    zh: '这张卡已经开始了，不能换项目',
    en: 'This card has already started, so it cannot move to another project',
  },
  'http.todo.orchestrate_phase': {
    zh: 'orchestrate 仅适用于 待开始/失败 相位（当前 {phase}）',
    en: 'orchestrate only applies to the pending/failed phases (currently {phase})',
  },

  'http.build.confirm_phase': {
    zh: '确认仅适用于待确认（confirm）关口，当前相位 {phase}',
    en: 'Confirm only applies at the confirm gate (currently {phase})',
  },
  'http.build.restart_phase': {
    zh: 'restart 仅适用于 failed 相位（当前 {phase}）',
    en: 'restart only applies to the failed phase (currently {phase})',
  },
  'http.build.stalled_run': {
    zh: '这一轮已经结束，但任务没有收到结果，系统把它标为失败。',
    en: 'This round ended but the task received no result, so the system marked it failed.',
  },

  'http.routing.platform_locked': {
    zh: '运行中不能改，换平台请新开任务',
    en: 'This cannot change while the task is running; create a new task to switch platforms',
  },
  'http.routing.switch_reason_provider_unavailable': {
    zh: '服务商不可用',
    en: 'the provider is unavailable',
  },
  'http.routing.switch_reason_missing_key': { zh: '未配置密钥', en: 'no API key is configured' },

  'http.top_models.stale': {
    zh: '常用模型已在别处改动，这次保存没有生效。刷新页面后再改一次。',
    en: 'The frequently used models changed elsewhere, so this save did not apply. Refresh the page and change them again.',
  },

  'http.chief.cancel_reason': { zh: '用户取消了本次提问', en: 'The user cancelled this question' },

  'http.git.undo_failed': { zh: '撤销失败', en: 'Undo failed' },
} as const satisfies Record<string, UiText>;

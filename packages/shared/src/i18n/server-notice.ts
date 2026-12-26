import { z } from 'zod';
import type { StallNoticeReason } from '../records/message.js';
import { LOCALES, type Locale, localeSchema } from './locale.js';

export { LOCALES, type Locale, localeSchema };

export type ServerTextVars = Record<string, string | number>;

export const SERVER_TEXT = {
  quota_wait_quota: {
    zh: '{provider} 额度用完：任务停在「到点继续」，点一下按恢复时间继续运行。',
    en: '{provider} is out of quota. The task waits on Resume at reset; one press continues it at the reset time.',
  },
  quota_wait_capacity: {
    zh: '{provider} 限流：任务停在「到点继续」，点一下按恢复时间继续运行。',
    en: '{provider} is rate-limited. The task waits on Resume at reset; one press continues it at the reset time.',
  },
  model_fallback_quota: {
    zh: '已换备用模型：{from} 额度用完，改用 {to} 继续运行。换了服务商不续旧会话，任务说明会重新带上。',
    en: 'Fallback model: {from} ran out of quota, so {to} continues the run. Switching providers does not continue the old session, so the task prompt is carried over.',
  },
  model_fallback_model_unavailable: {
    zh: '已换备用模型：{from} 模型不可用，改用 {to} 继续运行。换了服务商不续旧会话，任务说明会重新带上。',
    en: 'Fallback model: {from} is unavailable, so {to} continues the run. Switching providers does not continue the old session, so the task prompt is carried over.',
  },
  model_fallback_auth: {
    zh: '已换备用模型：{from} 认证失败，改用 {to} 继续运行。换了服务商不续旧会话，任务说明会重新带上。',
    en: 'Fallback model: {from} failed authentication, so {to} continues the run. Switching providers does not continue the old session, so the task prompt is carried over.',
  },
  model_fallback_capacity: {
    zh: '已换备用模型：{from} 限流，改用 {to} 继续运行。换了服务商不续旧会话，任务说明会重新带上。',
    en: 'Fallback model: {from} is rate-limited, so {to} continues the run. Switching providers does not continue the old session, so the task prompt is carried over.',
  },
  model_fallback_provider_outage: {
    zh: '已换备用模型：{from} 服务暂时不可用，改用 {to} 继续运行。换了服务商不续旧会话，任务说明会重新带上。',
    en: 'Fallback model: {from} service is temporarily unavailable, so {to} continues the run. Switching providers does not continue the old session, so the task prompt is carried over.',
  },
  model_fallback_network: {
    zh: '已换备用模型：{from} 网络连接失败，改用 {to} 继续运行。换了服务商不续旧会话，任务说明会重新带上。',
    en: 'Fallback model: {from} network connection failed, so {to} continues the run. Switching providers does not continue the old session, so the task prompt is carried over.',
  },
  route_switch_missing_key: {
    zh: '已换备用模型：{from}（未配置密钥），改用 {to} 运行。',
    en: 'Fallback model: {from} (no key configured); running on {to}.',
  },
  route_switch_provider_unavailable: {
    zh: '已换备用模型：{from}（服务商不可用），改用 {to} 运行。',
    en: 'Fallback model: {from} (provider unavailable); running on {to}.',
  },
  no_machine_capability_missing: {
    zh: '没有在线执行机满足要求（缺 {missing}），已等待 {minutes} 分钟',
    en: 'No online machine meets the requirements (missing {missing}); waiting {minutes} min',
  },
  no_machine_machine_retired: {
    zh: '这一步绑定的执行机已删除或注销，这一步不会改派：重新注册这台执行机，或在「设置 → 模型」中重新配置，已等待 {minutes} 分钟',
    en: 'The machine bound to this step was removed or signed out, and the step will not be reassigned. Register that machine again or reconfigure it in Settings → Models; waiting {minutes} min',
  },
  no_machine_machine_retired_named: {
    zh: '{runner} 已删除或注销，这一步不会改派：重新注册这台执行机，或在「设置 → 模型」中重新配置，已等待 {minutes} 分钟',
    en: '{runner} was removed or signed out, and this step will not be reassigned. Register that machine again or reconfigure it in Settings → Models; waiting {minutes} min',
  },
  no_machine_github_push_missing: {
    zh: '在线执行机无法推送到该 GitHub 仓库，在执行机上运行 gh auth login 后自动继续，已等待 {minutes} 分钟',
    en: 'The online machine cannot push to that GitHub repository. Run gh auth login on the machine and the step continues; waiting {minutes} min',
  },
  no_machine_github_push_missing_named: {
    zh: '{runner} 无法推送到该 GitHub 仓库，在{runner}上运行 gh auth login 后自动继续，已等待 {minutes} 分钟',
    en: '{runner} cannot push to that GitHub repository. Run gh auth login on {runner} and the step continues; waiting {minutes} min',
  },
  no_machine_runner_cannot_run: {
    zh: '{runner} 无法运行这一步，不会改派到其他执行机，已等待 {minutes} 分钟',
    en: '{runner} cannot run this step and it will not be reassigned; waiting {minutes} min',
  },
  no_machine_no_runner: {
    zh: '没有可运行这一步的在线执行机，已等待 {minutes} 分钟',
    en: 'No online machine can run this step; waiting {minutes} min',
  },
  schedule_failed_retry: {
    zh: '计划运行失败：{reason}（5 分钟后重试）',
    en: 'Scheduled run failed: {reason} (will retry in 5m)',
  },
  schedule_failed_paused: {
    zh: '计划运行失败：{reason}（计划已暂停）',
    en: 'Scheduled run failed: {reason} (schedule paused)',
  },
  local_merge_failed: {
    zh: '本地合并失败：{reason}',
    en: 'Local merge failed: {reason}',
  },
  notif_title_plan_ready: { zh: '方案已就绪', en: 'Plan ready' },
  notif_title_build_review: { zh: '构建待审核', en: 'Build needs review' },
  notif_title_coordinator_handoff: { zh: '需要你决定', en: 'Needs your decision' },
  notif_title_task_fallback: { zh: '任务', en: 'Task' },
  away_task_done: { zh: '任务「{title}」已完成', en: 'Task "{title}" finished' },
  away_task_failed: { zh: '任务「{title}」运行失败', en: 'Task "{title}" failed' },
  away_schedule_run: {
    zh: '任务「{title}」计划运行结束',
    en: 'Scheduled run for "{title}" finished',
  },
  away_build_review: { zh: '任务「{title}」等你审核', en: 'Task "{title}" is ready for review' },
  away_plan_ready: {
    zh: '任务「{title}」的方案等你确认',
    en: 'Task "{title}" has a plan to approve',
  },
  away_coordinator_handoff: {
    zh: '任务「{title}」交给你处理',
    en: 'Task "{title}" is handed to you',
  },
  away_watchdog_flag: {
    zh: '任务「{title}」需要你处理',
    en: 'Task "{title}" needs your attention',
  },
  away_no_machine: { zh: '任务「{title}」没有可用的执行机', en: 'No machine can run "{title}"' },
  away_quota_wait: { zh: '任务「{title}」在等额度', en: 'Task "{title}" is waiting for quota' },
  away_model_fallback: {
    zh: '任务「{title}」换用了备用模型',
    en: 'Task "{title}" switched to a fallback model',
  },
  away_chief_message: { zh: '任务「{title}」有新消息', en: '"{title}" has a new message' },
  away_chief_question: { zh: '「{title}」需要你回答', en: '"{title}" needs your answer' },
  away_default: { zh: '任务「{title}」有新消息', en: '"{title}" has a new message' },
  push_daily_brief: { zh: '每日简报', en: 'Daily brief' },
  push_computer_login_title: { zh: '需要你登录', en: 'Sign-in needed' },
  push_computer_login_body: {
    zh: 'Coordinator 需要你接管它的电脑。',
    en: 'The Coordinator needs you to take over its computer.',
  },
  im_pairing_requested: {
    zh: '你的配对请求已记录：请在 Cairn 应用弹窗或「设置 → 聊天应用」里批准后，再继续对话。',
    en: 'Your pairing request is recorded. Approve it in the Cairn app or Settings → Chat apps, then keep chatting.',
  },
  im_pairing_approved: {
    zh: '已通过配对：现在可以直接在这里和 Cairn 对话。',
    en: 'Pairing approved: you can talk to Cairn here now.',
  },
  im_turn_failed: {
    zh: '本轮处理失败：{reason}。请再发一次。',
    en: 'This turn failed: {reason}. Send it again.',
  },
  im_failure_timeout: { zh: '模型运行环境启动超时', en: 'the model runtime did not start in time' },
  im_failure_tools: {
    zh: '模型运行环境需要的工具服务未能按时启动',
    en: 'the tool services the model runtime needs did not start in time',
  },
  im_failure_disconnected: {
    zh: '模型服务连接断开了',
    en: 'the model service disconnected',
  },
  im_failure_skills: { zh: '技能服务连不上', en: 'the skills service is unreachable' },
  im_failure_unknown: { zh: '服务没有记录原因', en: 'the service recorded no reason' },
  im_card_processed: { zh: '已处理', en: 'Done' },
  im_card_processed_period: { zh: '已处理。', en: 'Done.' },
  im_card_already_handled: {
    zh: '这条消息已经处理过了。',
    en: 'This message was already handled.',
  },
  im_card_approval_gone: {
    zh: '这条审批已经处理过或失效了。',
    en: 'This approval was already handled or has expired.',
  },
  im_card_selected: { zh: '已选择：{option}', en: 'Selected: {option}' },
  merge_card_header: { zh: '合并确认', en: 'Merge' },
  merge_card_question: { zh: '确认合并这个任务？', en: 'Merge this task?' },
  merge_card_merge: { zh: '合并到主干并验收上线', en: 'Merge and check it live' },
  merge_card_pull_request: { zh: '仅提 PR 暂不合并', en: 'Open a pull request only' },
  merge_card_revise: { zh: '暂不合并，继续修改', en: 'Do not merge, keep working on it' },
  merge_card_facts: {
    zh: '合到 {target} · 版本 {sha} · 改了 {files} 个文件',
    en: 'Into {target} · version {sha} · files changed: {files}',
  },
  merge_card_head_moved: {
    zh: '问你之后代码又改过，已换成最新版本的确认，请再点一次。',
    en: 'The code changed after you were asked. A new card shows the latest version; confirm once more.',
  },
  merge_card_task_running: {
    zh: '这个任务又在改了，改完再确认合并。',
    en: 'This task is being changed again. Confirm the merge when it finishes.',
  },
  merge_card_nothing: {
    zh: '这个任务已经没有可合并的改动。',
    en: 'This task has no changes left to merge.',
  },
  im_working: { zh: '正在处理…', en: 'Working on it...' },
  im_turn_stopped: { zh: '已停止当前运行。', en: 'Stopped the active run.' },
  im_card_sender_only: {
    zh: '只有发起这条请求的发送者才能操作这张卡片。',
    en: 'Only the original requester can respond to this card.',
  },
  im_owner_access_required: {
    zh: '只有所有者才能执行这个操作。',
    en: 'Owner access is required for this action.',
  },
  im_stop_none_active: {
    zh: '当前没有你在运行中的任务。',
    en: 'You do not have an active run in this thread.',
  },
  proposal_refused: {
    zh: '你选择了不执行，没有执行。',
    en: 'You chose not to run it; nothing ran.',
  },
  proposal_executed: { zh: '已按你的批准执行。', en: 'Ran as you approved.' },
  proposal_failed: {
    zh: '批准后执行失败，没有改动任何数据。',
    en: 'The approved action failed; no data changed.',
  },
  proposal_expired: { zh: '审批已过期，没有执行。', en: 'The approval expired; nothing ran.' },
  proposal_superseded: {
    zh: '这张审批已被新的审批替换，没有执行。',
    en: 'A newer approval replaced this one; nothing ran.',
  },
  stall_permission_wait_chief: {
    zh: '正在等待你确认一个问题或审批操作，尚未收到回复。',
    en: 'Waiting for you to answer a question or approve an action; no reply yet.',
  },
  stall_permission_wait_worker: {
    zh: '任务正在等待你的确认或权限授权，尚未收到回复。',
    en: 'The task is waiting for your answer or permission; no reply yet.',
  },
  stall_local_merge_stalled: {
    zh: '本地合并步骤长时间无新进展，未自动重启，请检查是否卡在本地冲突或终端确认。',
    en: 'The local merge step has made no progress for a while and was not restarted automatically. Check whether it is stuck on a local conflict or a terminal prompt.',
  },
  stall_missing_tools_requeued: {
    zh: '检测到 Cairn 宿主工具未挂载，已停止旧会话并新建会话重试一次。',
    en: 'Cairn host tools were not mounted. The old session was stopped and a new session started to retry once.',
  },
  stall_missing_tools_requeued_missing: {
    zh: '检测到 Cairn 宿主工具未挂载，已停止旧会话并新建会话重试一次。（还缺：{missing}）',
    en: 'Cairn host tools were not mounted. The old session was stopped and a new session started to retry once. (Still missing: {missing})',
  },
  stall_missing_tools_terminal: {
    zh: '重新发起会话后 Cairn 宿主工具仍未挂载，已停止当前运行，请检查运行器或 MCP 配置。',
    en: 'Cairn host tools were still not mounted after the new session, so the run was stopped. Check the runner or MCP configuration.',
  },
  stall_missing_tools_terminal_missing: {
    zh: '重新发起会话后 Cairn 宿主工具仍未挂载，已停止当前运行，请检查运行器或 MCP 配置。（还缺：{missing}）',
    en: 'Cairn host tools were still not mounted after the new session, so the run was stopped. Check the runner or MCP configuration. (Still missing: {missing})',
  },
  stall_dead_turn_requeued: {
    zh: '原运行器已失联且心跳中断，已自动重新排队继续执行。',
    en: 'The original runner stopped responding and its heartbeat is gone; the task was requeued automatically.',
  },
  stall_dead_turn_requeued_missing: {
    zh: '原运行器已失联且心跳中断，已自动重新排队继续执行。（还缺：{missing}）',
    en: 'The original runner stopped responding and its heartbeat is gone; the task was requeued automatically. (Still missing: {missing})',
  },
  stall_quota_parked_chief: {
    zh: '模型 {provider} 额度或限流持续重试超过 60 秒，已暂停等待恢复。',
    en: 'Model {provider} has been rate-limited or out of quota for over 60 seconds; the run is paused until it recovers.',
  },
  quota_wait_no_fallback: {
    zh: '{provider} 额度用完，且没有其它可用的模型：任务停在「到点继续」，点一下按恢复时间继续；或在「设置 > 模型」里换一个模型立即重新开始。',
    en: '{provider} is out of quota and no other configured model can run this task. It waits on Resume at reset; or switch a model in Settings > Model to restart it at once.',
  },
  workspace_wait_notice: {
    zh: '另一个对话正在使用这个工作区，这条消息在等它结束后再继续（最多 {seconds} 秒）。',
    en: 'Another conversation is using this workspace. This message waits for it to finish (up to {seconds}s), then continues.',
  },
  main_task_copy_notice: {
    zh: 'Coordinator 在这个项目里建了任务 {task}，它的进展和结果也会显示在这里。',
    en: 'The Coordinator created {task} in this project; its progress and result show here too.',
  },
  request_twin_notice: {
    zh: '{earlier} 已被 {new} 接替：它的请求改到了新卡片上。',
    en: '{earlier} was replaced by {new}: its request moved to the new card.',
  },
  merge_landed_notice: {
    zh: '任务「{task}」已合并：改动已并入默认分支。',
    en: 'Task "{task}" is merged: the change is on the default branch.',
  },
  merge_unconfirmed_notice: {
    zh: '任务「{task}」：合并步已完成；PR 的合并状态以 GitHub 对账结果为准，Cairn 读到合并后再记录。',
    en: 'Task "{task}": the merge step finished; the PR merge state follows GitHub reconciliation, and Cairn records it once it reads the merge.',
  },
  merge_stopped_notice: {
    zh: '任务「{task}」：合并没有完成，合并步被停止。',
    en: 'Task "{task}": the merge did not finish because the merge step was stopped.',
  },
  merge_conflict_stuck_notice: {
    zh: '任务「{task}」接不上最新主干：{reason}',
    en: 'Task "{task}" could not catch up with the latest main: {reason}',
  },
  merge_failed_notice: {
    zh: '任务「{task}」：合并没有成功：{detail}',
    en: 'Task "{task}": the merge did not succeed: {detail}',
  },
} as const satisfies Record<string, { zh: string; en: string }>;

export type ServerTextKey = keyof typeof SERVER_TEXT;

const PLACEHOLDER = /\{(\w+)\}/g;

export function serverText(locale: Locale, key: ServerTextKey, vars?: ServerTextVars): string {
  const template = SERVER_TEXT[key][locale];
  if (vars === undefined) return template;
  return template.replace(PLACEHOLDER, (match, name: string) =>
    Object.hasOwn(vars, name) ? String(vars[name]) : match,
  );
}

export function serverTextOrNull(
  locale: Locale,
  key: string,
  vars?: ServerTextVars,
): string | null {
  return Object.hasOwn(SERVER_TEXT, key) ? serverText(locale, key as ServerTextKey, vars) : null;
}

export const STALL_TEXT_KEYS = {
  permission_wait_chief: 'stall_permission_wait_chief',
  permission_wait_worker: 'stall_permission_wait_worker',
  local_merge_stalled: 'stall_local_merge_stalled',
  missing_tools_requeued: 'stall_missing_tools_requeued',
  missing_tools_requeued_missing: 'stall_missing_tools_requeued_missing',
  missing_tools_terminal: 'stall_missing_tools_terminal',
  missing_tools_terminal_missing: 'stall_missing_tools_terminal_missing',
  dead_turn_requeued: 'stall_dead_turn_requeued',
  dead_turn_requeued_missing: 'stall_dead_turn_requeued_missing',
  quota_parked_chief: 'stall_quota_parked_chief',
  quota_wait_no_fallback: 'quota_wait_no_fallback',
  model_fallback_quota: 'model_fallback_quota',
  model_fallback_model_unavailable: 'model_fallback_model_unavailable',
  model_fallback_auth: 'model_fallback_auth',
  model_fallback_capacity: 'model_fallback_capacity',
  model_fallback_provider_outage: 'model_fallback_provider_outage',
  model_fallback_network: 'model_fallback_network',
  route_switch_missing_key: 'route_switch_missing_key',
  route_switch_provider_unavailable: 'route_switch_provider_unavailable',
} as const satisfies Record<StallNoticeReason, ServerTextKey>;

export const SERVER_NOTICE_KIND = 'server_notice';
export const SERVER_NOTICE_REASONS = [
  'quota_wait_quota',
  'quota_wait_capacity',
  'quota_wait_no_fallback',
  'model_fallback_quota',
  'model_fallback_model_unavailable',
  'model_fallback_auth',
  'model_fallback_capacity',
  'model_fallback_provider_outage',
  'model_fallback_network',
  'route_switch_missing_key',
  'route_switch_provider_unavailable',
  'no_machine_capability_missing',
  'no_machine_machine_retired',
  'no_machine_machine_retired_named',
  'no_machine_github_push_missing',
  'no_machine_github_push_missing_named',
  'no_machine_runner_cannot_run',
  'no_machine_no_runner',
  'schedule_failed_retry',
  'schedule_failed_paused',
  'local_merge_failed',
  'stall_permission_wait_chief',
  'stall_permission_wait_worker',
  'stall_local_merge_stalled',
  'stall_missing_tools_requeued',
  'stall_missing_tools_requeued_missing',
  'stall_missing_tools_terminal',
  'stall_missing_tools_terminal_missing',
  'stall_dead_turn_requeued',
  'stall_dead_turn_requeued_missing',
  'stall_quota_parked_chief',
] as const;
export type ServerNoticeReason = (typeof SERVER_NOTICE_REASONS)[number];

export const serverNoticePartSchema = z.object({
  reason: z.enum(SERVER_NOTICE_REASONS),
  vars: z.record(z.string(), z.string()).optional(),
});
export type ServerNoticePart = z.infer<typeof serverNoticePartSchema>;

export const serverNoticeSchema = z.object({
  kind: z.literal(SERVER_NOTICE_KIND),
  parts: z.array(serverNoticePartSchema).min(1).max(8),
});
export type ServerNotice = z.infer<typeof serverNoticeSchema>;

export function serverNotice(
  reason: ServerNoticeReason,
  vars?: Record<string, string>,
): ServerNotice {
  return { kind: SERVER_NOTICE_KIND, parts: [vars === undefined ? { reason } : { reason, vars }] };
}

export function renderServerNotice(locale: Locale, notice: ServerNotice): string {
  return notice.parts
    .map((part) => serverTextOrNull(locale, part.reason, part.vars))
    .filter((text): text is string => text !== null)
    .join('\n');
}

const SHORT_NOTIFICATION_TITLES: Partial<Record<string, ServerTextKey>> = {
  plan_ready: 'notif_title_plan_ready',
  build_review: 'notif_title_build_review',
  coordinator_handoff: 'notif_title_coordinator_handoff',
};

const AWAY_TITLES: Partial<Record<string, ServerTextKey>> = {
  todo_done: 'away_task_done',
  todo_failed: 'away_task_failed',
  schedule_run: 'away_schedule_run',
  build_review: 'away_build_review',
  plan_ready: 'away_plan_ready',
  coordinator_handoff: 'away_coordinator_handoff',
  watchdog_flag: 'away_watchdog_flag',
  no_machine: 'away_no_machine',
  quota_wait: 'away_quota_wait',
  model_fallback: 'away_model_fallback',
  chief_message: 'away_chief_message',
};

export function notificationTitleText(locale: Locale, type: string, title: string): string {
  const key = SHORT_NOTIFICATION_TITLES[type];
  return key === undefined
    ? title || serverText(locale, 'notif_title_task_fallback')
    : serverText(locale, key);
}

export function awayNotificationTitle(
  locale: Locale,
  type: string,
  title: string,
  question: boolean,
): string {
  if (type === 'chief_message' && question) {
    return serverText(locale, 'away_chief_question', { title });
  }
  const key = AWAY_TITLES[type] ?? 'away_default';
  return serverText(locale, key, { title });
}

import type { UiText } from './types.js';

export const UI_MISC = {
  'misc.runner.authed_machines': {
    zh: '{count} 台已登录电脑',
    en: '{count} signed-in computers',
  },

  'misc.default_project.research': { zh: '调研', en: 'Research' },
  'misc.provider.other': { zh: '模型服务商', en: 'the model provider' },

  'misc.schedule.untitled': { zh: '未命名定时任务', en: 'Untitled schedule' },
  'misc.schedule.provider_tool_used': {
    zh: '检测到你本轮使用了{provider}自带的定时任务工具。Cairn 不会读取或修改它；需要定时任务时请使用 Cairn 自己的定时任务。',
    en: 'This turn used the scheduled-task tool built into {provider}. Cairn does not read or modify it; use a Cairn schedule when you need one.',
  },
  'misc.schedule.unparsed': {
    zh: '检测到你本轮的回复在{provider}里创建了云端定时任务「{title}」，但 Cairn 读不出它的执行时间，所以没有自动重建。请在本对话里重新设置 Cairn 定时任务，并到{provider}里删除原来的任务。',
    en: 'The reply in this turn created the cloud schedule "{title}" in {provider}, but Cairn could not read its run time, so it was not rebuilt. Set up a Cairn schedule in this conversation and delete the original in {provider}.',
  },
  'misc.schedule.already_covered': {
    zh: '检测到你本轮的回复在{provider}里创建了云端定时任务「{title}」。Cairn 的定时任务已经覆盖了同一件事；请到{provider}里删除原来的任务，以后只用 Cairn 的定时任务。',
    en: 'The reply in this turn created the cloud schedule "{title}" in {provider}. A Cairn schedule already covers the same job; delete the original in {provider} and use Cairn schedules from now on.',
  },
  'misc.schedule.converted': {
    zh: '检测到你本轮的回复在{provider}里创建了云端定时任务「{title}」。它不会出现在 Cairn 的定时任务里，也不会把结果带回对话。已在 Cairn 重新创建同名定时任务{next}。请到{provider}里删除原来的任务，以后只用 Cairn 的定时任务。',
    en: 'The reply in this turn created the cloud schedule "{title}" in {provider}. It does not appear in the Cairn schedule list and its results do not come back to the conversation. The same schedule now exists in Cairn{next}. Delete the original in {provider} and use Cairn schedules from now on.',
  },
  'misc.schedule.converted_next': { zh: '，下次运行 {at}', en: ', next run {at}' },
  'misc.schedule.rebuild_failed': {
    zh: '检测到你本轮的回复在{provider}里创建了云端定时任务「{title}」，但 Cairn 未能重建它（{reason}）。请在本对话里重新设置 Cairn 定时任务，并到{provider}里删除原来的任务。',
    en: 'The reply in this turn created the cloud schedule "{title}" in {provider}, but Cairn could not rebuild it ({reason}). Set up a Cairn schedule in this conversation and delete the original in {provider}.',
  },

  'misc.secret_request.notice': {
    zh: '需要 {name} 的密钥：{description}',
    en: 'Needs the key for {name}: {description}',
  },
  'misc.code_request.notice': {
    zh: '「{project}」需要关联代码：{description}',
    en: 'Link the code of "{project}": {description}',
  },
  'misc.project_create_request.notice': {
    zh: '建议新建项目「{name}」：{description}',
    en: 'Create project "{name}": {description}',
  },
  'misc.project_create_request.notice_plain': {
    zh: '建议新建项目「{name}」',
    en: 'Create project "{name}"',
  },
  'misc.question.with_options': { zh: '{question}（{options}）', en: '{question} ({options})' },
} as const satisfies Record<string, UiText>;

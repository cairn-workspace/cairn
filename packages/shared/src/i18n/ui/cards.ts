import type { UiText } from './types.js';

export const UI_CARDS = {
  'card.header.approval': { zh: '审批', en: 'Approval' },
  'card.header.websiteApproval': { zh: '网站授权', en: 'Website access' },
  'card.header.question': { zh: '问题', en: 'Question' },

  'card.choice.approve': { zh: '批准执行', en: 'Approve' },
  'card.choice.refuse': { zh: '不执行', en: 'Decline' },
  'card.choice.always': { zh: '以后都允许', en: 'Always allow' },
  'card.choice.send': { zh: '发送', en: 'Send' },
  'card.choice.declineSend': { zh: '不发', en: "Don't send" },

  'card.ending.refused': {
    zh: '你选择了不执行，没有执行。',
    en: 'You chose not to run it; nothing ran.',
  },
  'card.ending.executed': { zh: '已按你的批准执行。', en: 'Ran as you approved.' },
  'card.ending.failed': {
    zh: '批准后执行失败，没有改动任何数据。',
    en: 'The approved action failed; no data changed.',
  },
  'card.ending.expired': { zh: '审批已过期，没有执行。', en: 'The approval expired; nothing ran.' },
  'card.ending.superseded': {
    zh: '这张审批已被新的审批替换，没有执行。',
    en: 'A newer approval replaced this one; nothing ran.',
  },

  'card.field.to': { zh: '收件人', en: 'To' },
  'card.field.cc': { zh: '抄送', en: 'Cc' },
  'card.field.bcc': { zh: '密送', en: 'Bcc' },
  'card.field.subject': { zh: '主题', en: 'Subject' },
  'card.field.title': { zh: '标题', en: 'Title' },
  'card.field.body': { zh: '正文', en: 'Body' },
  'card.field.text': { zh: '内容', en: 'Content' },
  'card.field.url': { zh: '网址', en: 'URL' },
  'card.field.command': { zh: '命令', en: 'Command' },

  'card.call.parameters': { zh: '参数：', en: 'Parameters:' },
  'card.call.parameterEntry': { zh: '{key}：{value}', en: '{key}: {value}' },
  'card.call.fieldBlock': { zh: '{label}：', en: '{label}:' },
  'card.call.fieldInline': { zh: '{label}：{value}', en: '{label}: {value}' },

  'card.todoDelete.line': {
    zh: '「{title}」（项目 {project}，{phase}）',
    en: '"{title}" (project {project}, {phase})',
  },
  'card.todoDelete.separator': { zh: '；', en: '; ' },
  'card.todoDelete.question': {
    zh: '删除 {count} 个任务：{items}。它们的构建、对话和定时会一起删除，无法恢复。',
    en: 'Delete {count} tasks: {items}. Their builds, chats and schedules are deleted with them, and this cannot be undone.',
  },
  'card.projectDelete.question': {
    zh: '删除项目「{name}」：它的任务、构建、对话和定时会一起删除，正在运行的工作会被移除，删除后无法恢复。',
    en: 'Delete project "{name}": its tasks, builds, chats and schedules are deleted with it, running work is stopped, and this cannot be undone.',
  },
  'card.outbound.question': {
    zh: '对外发送：{subject}\n{call}\n\n只会按上面的内容发出，发出后无法收回。',
    en: 'Sending out: {subject}\n{call}\n\nOnly the content above is sent, and it cannot be recalled once sent.',
  },
  'card.external.send': {
    zh: '对外发送到「{target}」，发出后无法收回。',
    en: 'Send to "{target}"; it cannot be recalled once sent.',
  },
  'card.external.submit': {
    zh: '对外提交到「{target}」，发出后无法收回。',
    en: 'Submit to "{target}"; it cannot be undone once sent.',
  },
  'card.meteredKey.question': {
    zh: '订阅额度已用完，继续「{model}」只能改用按量计费的 API key「{provider}」，这一次会从该 key 扣费。',
    en: 'The subscription quota is exhausted. Continuing "{model}" would spend on the metered API key "{provider}" for this run.',
  },
  'card.websiteSecret.question': {
    zh: '允许在 {origin} 代填机密 {name}？仅限电脑 {machine}；之后在这台电脑的同一网站自动可用，密码不会交给模型。换网站、电脑或密码后会重新询问。',
    en: 'Allow filling secret {name} on {origin}? Limited to computer {machine}; after that it is filled automatically on the same site on this computer, and the password is never given to the model. It asks again if the site, computer or password changes.',
  },
  'card.browser.unavailable': {
    zh: '没有可用的浏览器：请在一台电脑上打开最新版 Cairn，Cairn 会自动装好代理浏览器。',
    en: 'No browser is available: open the latest Cairn on a computer; Cairn installs the agent browser by itself.',
  },
} as const satisfies Record<string, UiText>;

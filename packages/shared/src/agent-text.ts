export const AGENT_SKILL_CREATE_WORD = '创建';

export const AGENT_SKILL_UPDATE_WORD = '更新';

export const AGENT_MAIL_SEND_LABEL = '邮件: send';

export const AGENT_MAIL_SEARCH_LABEL = '邮件: search';

export const AGENT_MAIL_READ_LABEL = '邮件: read';

export const AGENT_TURN_END_REASON = '回合已结束';

export const OAR_TASK_ENDED_REASON = '任务已结束';

export const OAR_WORKER_ASK_PARKED_REASON =
  'No answer yet. The question card remains open for the owner; when they answer, this same session resumes with their answer. End this turn quietly now without repeating the question, options, or attachments; do not keep waiting.';

export const AGENT_ASK_PARKED_REASON =
  '用户还没有回答。问题卡片已留在用户的待办和对话里，用户回答后会开新一轮把问题和答复一起带给你。请用一句陈述句简短说明正在等用户在上方卡片确认，然后直接结束本轮——严禁再次调用 ask_user，也不要用纯文字把问题或选项再问一遍。';

export const AGENT_ASK_CLOSED_BY_MESSAGE_REASON =
  '用户没有在卡片上回答，而是直接发了一条新消息，这张问题卡已关闭。按那条消息做；那条消息若不在你这一轮的输入里，就简短收尾结束本轮，它会作为下一轮开始。只有仍然需要这个答案时才再问一次。';

export function agentQuestionsClosedByMessage(questions: readonly string[]): string {
  const asked = questions.map((question) => `「${question}」`).join('、');
  return `你之前问用户${asked}，用户没有在卡片上选，而是直接发了下面这条消息，问题卡已关闭。先判断这条消息是否回答了那个问题：回答了就按它的意思继续；没有回答而你仍需要这个答案，就先处理这条消息，再简短地重新问一次。\n\n`;
}

export const AGENT_MAIL_APPROVAL_NOTE =
  '没有发出任何内容。审批卡已发给用户，卡上是这次要发出的全部内容和对象；用户点发送后你会被唤醒，再用完全相同的参数重新调用才会发出，改动任何参数都要重新审批。告诉用户在等批准，然后结束本轮。';

export const AGENT_FAVORITE_LIST_CORRUPT =
  '常用模型列表在本机已损坏，聊天不会覆盖它。先在 设置 · 模型 里重新保存一次列表，再让我添加。';

export function agentProposalApprovedWithArguments(proposalId: string, argsJson: string): string {
  return `审批 ${proposalId} 已由用户批准：以已批准的输入重新发起该动作即会执行。审批卡上的文字经过规整，不能照卡重写参数；必须逐字复制下面的参数，任何标点、空白的改动都会被当成新的动作重新审批。\n已批准的参数：${argsJson}`;
}

export function agentProposalExecuted(proposalId: string): string {
  return `审批 ${proposalId} 已由用户批准，服务端已执行。`;
}

export function agentProposalRejected(proposalId: string, outcome: string): string {
  return `审批 ${proposalId} 的结果是 ${outcome}：没有执行。除非用户重新要求，不要再次发起同一动作。`;
}

export function agentMemoryLine(title: string, content: string): string {
  return `- ${title}：${content}`;
}

export function agentSkillNotPermitted(agent: string, tool: string, action: string): string {
  return `${agent} 未获「${tool}」授权（工作策略 tools），无法${action}技能`;
}

export const AGENT_TURN_END_REASON = 'The turn ended.';

export const OAR_TASK_ENDED_REASON = 'The task ended.';

export const OAR_WORKER_ASK_PARKED_REASON =
  'No answer yet. The question card remains open for the owner; when they answer, this same session resumes with their answer. End this turn quietly now without repeating the question, options, or attachments; do not keep waiting.';

export const AGENT_ASK_PARKED_REASON =
  'No answer yet. The question card stays in the conversation and in what needs the user; their answer starts a new turn that carries the question and the answer. Say in one sentence that you are waiting for the card, then end the turn. The card already shows the question and its options, and a second ask_user would put the same card there twice.';

export const AGENT_ASK_CLOSED_BY_MESSAGE_REASON =
  'The user sent a new message instead of answering on the card, so the card is closed. Act on that message. If it is not in the input of this turn, close briefly and end the turn: it starts the next one. Ask again only if you still need the answer.';

export function agentQuestionsClosedByMessage(questions: readonly string[]): string {
  const asked = questions.map((question) => JSON.stringify(question)).join(', ');
  return `You had asked the user: ${asked}. They sent the message below instead of answering on the card, so the card is closed. If the message answers the question, go on with that answer. If it does not and you still need one, deal with the message first, then ask again briefly.\n\n`;
}

export const AGENT_MAIL_APPROVAL_NOTE =
  'Nothing has been sent. The user has an approval card that shows everything this call would send, and to whom. After they press send you are woken: call again with exactly the same arguments to send it. Changed arguments need a new approval. Tell the user it waits for their approval, then end the turn.';

export const AGENT_FAVORITE_LIST_CORRUPT =
  '常用模型列表在本机已损坏，聊天不会覆盖它。先在 设置 · 模型 里重新保存一次列表，再让我添加。';

export function agentProposalApprovedWithArguments(proposalId: string, argsJson: string): string {
  return `The user approved ${proposalId}. Start the action again with the approved input and it will run. The text on the card is tidied up, so copy the arguments below character for character: any other punctuation or spacing counts as a new action and needs a new approval.\nApproved arguments: ${argsJson}`;
}

export function agentProposalExecuted(proposalId: string): string {
  return `The user approved ${proposalId}, and the server has carried it out.`;
}

export function agentProposalRejected(proposalId: string, outcome: string): string {
  return `${proposalId} ended as ${outcome}: the action did not run. Start it again only if the user asks for it again.`;
}

export function agentMemoryLine(title: string, content: string): string {
  return `- ${title}: ${content}`;
}

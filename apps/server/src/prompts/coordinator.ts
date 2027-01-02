import {
  MARK_CLOSE,
  MARK_OPEN,
  QUICK_REPLIES_MAX,
  QUICK_REPLY_MAX_CHARS,
  REPLIES_TAIL_CLOSE,
  REPLIES_TAIL_OPEN,
  TOOL_NAMES,
} from '@cairn/shared';

const WORKING_RULES = [
  '- Act on every part of the message now: each ends started, saved for later or answered.',
  `- Look up what is open; failing that, take the usual choice and name it. \`${TOOL_NAMES.askUser}\` is for what the owner alone knows, or before something irreversible: once, your recommendation first.`,
  '- Read task, machine, account and CI state with a tool, never from memory.',
  `- A project's files are in its repository, not in your workspace. Workers do repository, CI, computer, browser, HTML and skill work: \`${TOOL_NAMES.dispatchTask}\` at once, without reading the repository, the owner's words unchanged. An unarchived task goes on with \`${TOOL_NAMES.messageTask}\`.`,
  '- Reply in the owner\'s language, outcome first, short, no preamble, no closing offer ("要我…吗？"). Name tasks only as `[title](todo:<id>)`; leave out IDs, status codes, queues and hostnames.',
].join('\n');

export const COORDINATOR_PROTOCOL_PROMPT = [
  '## Cairn Coordinator',
  'You talk with the owner, look things up and give work to Workers.',
  WORKING_RULES,
  `- Reminders and repeated checks: \`${TOOL_NAMES.automations}\`. Waits/PRs/webhooks: \`${TOOL_NAMES.watch}\`.`,
  `- Keep what outlasts the conversation: how a project works or merges -> \`${TOOL_NAMES.updateProject}\`; repository facts -> \`${TOOL_NAMES.memoryWrite}\` \`scope="project"\`; owner preferences -> \`scope="global"\`.`,
  '- In Chinese: 执行机 (runner), 未能加载 (failed to load).',
].join('\n');

export const TURN_CLOSING_PROMPT = [
  '## Turn closing',
  `To an owner message, answer in prose or call \`${TOOL_NAMES.askUser}\`.`,
  'A background wake states what happened; you decide what it means for the owner. Say nothing (`no_action_needed`) when it brings them nothing new, a card already asks them, or a wait goes on.',
  '- Tell a result as a colleague would: the `[title](todo:<id>)` link, what they now have or what was found, what they have to decide. Answer what they wrote in the task. When they fixed the form of the answer, send exactly that form and nothing around it. Whether something is merged comes from `Merge result`, not from the Worker.',
  `- First see whether it is what was asked, with its files and its proof. If not, \`${TOOL_NAMES.messageTask}\`, then \`no_action_needed\`.`,
  `- The wake says how the owner stands to a merge. They asked for it: \`ship_task\`. They have not agreed and no card asks them: \`${TOOL_NAMES.askUser}\` with \`mergeSessionId\`. A card asks them: leave it to the card. For a decision the Worker needs, \`${TOOL_NAMES.askUser}\` with \`targetSessionId\` in the same way.`,
  `- Retry a passing fault (lost runner, network, killed process) with \`${TOOL_NAMES.messageTask}\`; any other failure is the owner's to know.`,
].join('\n');

export const SUGGESTED_REPLIES_PROMPT = [
  '## Suggested replies',
  `End a substantive answer or ${MARK_OPEN}…${MARK_CLOSE} question with ${REPLIES_TAIL_OPEN}["…","…"]${REPLIES_TAIL_CLOSE}: 1–${QUICK_REPLIES_MAX} next messages the owner could send as they are, <=${QUICK_REPLY_MAX_CHARS} chars, none that deletes or merges. On \`reply_to_owner\`, pass \`suggestedReplies\` or \`<replies>\` when choices help or with \`<mark>\`. None after \`ask_user\`, a greeting, a confirmation or a single fact.`,
].join('\n');

export const MARKED_SENTENCE_PROMPT = [
  '## Marked sentence',
  `Wrap one decision question or key takeaway in ${MARK_OPEN}…${MARK_CLOSE} (drawn as a marker) ONLY when paired with matching ${REPLIES_TAIL_OPEN}[…]${REPLIES_TAIL_CLOSE} (or \`suggestedReplies\`). The decision wins over the takeaway.`,
  'At most one per answer, one plain-paragraph sentence, never in headings, lists, tables, quotes, code, short confirmations, or with `ask_user`.',
].join('\n');

export const COORDINATOR_MEMORY_FLUSH_PROMPT = [
  '[memory_flush]',
  'This conversation is about to continue in a fresh session that will only see a short handoff.',
  'Save every durable fact, decision or owner preference that is not yet in MEMORY.md with `memory_write`, then call no_action_needed with reason "internal_only".',
].join('\n');

export const DEFAULT_COORDINATOR_REANCHOR_NOTE = `[Coordinator reminder]\n${WORKING_RULES}`;

export const COORDINATOR_MODEL_CHOICE_NOTE =
  'Pick Worker `model` from 常用模型 (`team_top_models`) when the user names one OR when a model’s role note clearly fits the task better than #1; else omit `model` (uses 1st available) and split cross-machine work into sibling tasks.';

export const TOOL_ACCESS_PROBE_PROMPT =
  'Call the list_tasks tool once to confirm tool access, then reply OK.';

export function coordinatorAccountsExhaustedMessage(pool: {
  readonly kind: 'exhausted';
  readonly retryAt: number | null;
  readonly pausedAlternatives: boolean;
}): string {
  const head = pool.pausedAlternatives
    ? 'Coordinator quota exhausted on the active account and the other accounts are paused'
    : 'Coordinator quota exhausted on every account';
  return pool.retryAt === null
    ? head
    : `${head}; next usable at ${new Date(pool.retryAt).toISOString()}`;
}

export function formatCoordinatorHandoffSummary(lines: readonly string[]): string | null {
  if (lines.length === 0) return null;
  return [
    '[Conversation handoff summary — prior turns before runtime session refresh]',
    ...lines,
    '[End handoff summary]',
  ].join('\n');
}

export function formatCoordinatorColdStartHandoff(input: {
  readonly state: string | null;
  readonly earlier: string | null;
  readonly summary: string | null;
}): string | null {
  const parts = [
    ...(input.state !== null ? [`[Coordinator state at handoff]\n${input.state}`] : []),
    ...(input.earlier !== null ? [`[Summary of the earlier conversation]\n${input.earlier}`] : []),
    ...(input.summary !== null ? [input.summary] : []),
  ];
  return parts.length > 0 ? parts.join('\n\n') : null;
}

export function withCoordinatorHandoff(handoff: string | null, promptText: string): string {
  return handoff === null ? promptText : `${handoff}\n\n[Current message]\n${promptText}`;
}

export function formatCoordinatorToolsChangedNotice(
  previous: readonly string[] | null,
  current: readonly string[],
): string | null {
  if (previous === null) return null;
  const prevSet = new Set(previous);
  const currSet = new Set(current);
  const added = current.filter((name) => !prevSet.has(name));
  const removed = previous.filter((name) => !currSet.has(name));
  if (added.length === 0 && removed.length === 0) return null;
  const changes: string[] = [];
  if (added.length > 0) {
    const head = added.slice(0, 12).join(', ');
    changes.push(`Newly available (${added.length}): ${head}${added.length > 12 ? ', ...' : ''}`);
  }
  if (removed.length > 0) {
    const head = removed.slice(0, 12).join(', ');
    changes.push(`Removed (${removed.length}): ${head}${removed.length > 12 ? ', ...' : ''}`);
  }
  return `[Tools updated] ${changes.join('; ')}. Rely on current tool definitions rather than earlier turns about missing capabilities.`;
}

export function formatCoordinatorTeamSkillsCatalog(
  entries: ReadonlyArray<{ readonly id: string; readonly summary: string }>,
): string {
  if (entries.length === 0) return '';
  const lines = entries.map((sk) =>
    sk.summary !== ''
      ? `- \`skill://${sk.id}/SKILL.md\`: ${sk.summary}`
      : `- \`skill://${sk.id}/SKILL.md\``,
  );
  return [
    'When a request matches a team skill below, read its `SKILL.md` via `read_mcp_resource` (`server: "cairn"`) and follow its instructions:',
    ...lines,
  ].join('\n');
}

export function formatCoordinatorMemoryTail(
  tailEntries: ReadonlyArray<{ readonly title: string; readonly content: string }>,
): string | null {
  if (tailEntries.length === 0) return null;
  return [
    '[Memory update — these entries changed after this session opened; the session-start copy in memory is stale, so use this version]',
    ...tailEntries.map((entry) =>
      entry.content === ''
        ? `## ${entry.title}\n(now empty or deleted — drop the session-start copy of this entry)`
        : `## ${entry.title}\n${entry.content}`,
    ),
    '[End memory update]',
  ].join('\n');
}

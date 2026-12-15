import { agentMemoryLine } from './agent-text.js';
import { MEMORY_VERIFY_NOTE } from './records/memory.js';

export const TURN_STATE_OPEN = '<turn_state>';
export const TURN_STATE_CHANGED = 'Changed since your last note:';

function stateEntries(body: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const line of body.split('\n')) {
    const colon = line.indexOf(': ');
    entries.set(colon === -1 ? line : line.slice(0, colon), line);
  }
  return entries;
}

export function turnStateDelta(baseline: string, current: string): string | null {
  const before = stateEntries(baseline);
  const after = stateEntries(current);
  const changed = [
    ...[...after].filter(([key, line]) => before.get(key) !== line).map(([, line]) => line),
    ...[...before.keys()].filter((key) => !after.has(key)).map((key) => `${key}: none`),
  ];
  return changed.length === 0 ? null : [TURN_STATE_CHANGED, ...changed].join('\n');
}
export const PICKED_PROJECT_OPEN = '【输入框选定项目：';
export const CHANNEL_GREETING_OPEN = '【项目对话】';
const LEGACY_CHANNEL_GREETING_OPEN = '【新频道】';

export function isChannelGreetingPrompt(prompt: string | null | undefined): boolean {
  return (
    prompt?.startsWith(PICKED_PROJECT_OPEN) === true &&
    (prompt.split('\n')[1]?.startsWith(CHANNEL_GREETING_OPEN) === true ||
      prompt.split('\n')[1]?.startsWith(LEGACY_CHANNEL_GREETING_OPEN) === true)
  );
}

export const PROJECT_INSTRUCTIONS_HEADING = '## 项目说明（';

export const PROJECT_MEMORY_HEADING = '## 项目记忆（';

export const MEMORY_RECALL_HEADING = '## 相关记忆（';

export function formatProjectInstructionsSection(
  projectName: string,
  instructions: string,
): string {
  return `${PROJECT_INSTRUCTIONS_HEADING}${projectName}）\n${instructions}`;
}

export function formatMemorySection(
  heading: string,
  memories: ReadonlyArray<{ title: string; content: string }>,
): string {
  return `${heading}\n${MEMORY_VERIFY_NOTE}\n${memories.map((m) => agentMemoryLine(m.title, m.content)).join('\n')}`;
}

const PICKED_PROJECT_LINE_RE = /^【输入框选定项目：[^\n]*）】\n/;

export function stripTurnContext(text: string): string {
  const body = text.replace(PICKED_PROJECT_LINE_RE, '');
  const cuts = [
    TURN_STATE_OPEN,
    PROJECT_INSTRUCTIONS_HEADING,
    PROJECT_MEMORY_HEADING,
    MEMORY_RECALL_HEADING,
  ]
    .map((heading) => body.indexOf(`\n\n${heading}`))
    .filter((at) => at !== -1);
  return cuts.length === 0 ? body : body.slice(0, Math.min(...cuts));
}

import type { TaskRequest } from '../protocol/task-request.js';

export const DIFFICULTIES = ['easy', 'standard', 'hard'] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

export type CandidateHarness = 'claude-code' | 'pi' | 'devin' | 'antigravity';

export const CODEX_MODEL = { provider: 'openai-codex', modelId: 'gpt-6.1-sol' } as const;

const DIFFICULTY_MARKER = /difficulty:(easy|standard|hard)\b/i;
const HARD_SPEC_CHARS = 3000;
const EASY_SPEC_CHARS = 300;

export function classifyDifficulty(todo: {
  title: string;
  spec: string | null;
  request?: Pick<TaskRequest, 'difficulty'> | null;
}): Difficulty {
  if (todo.request?.difficulty != null) return todo.request.difficulty;
  const text = `${todo.title}\n${todo.spec ?? ''}`;
  const marked = DIFFICULTY_MARKER.exec(text)?.[1]?.toLowerCase();
  if (marked !== undefined) return marked as Difficulty;
  const length = (todo.spec ?? '').length;
  if (length >= HARD_SPEC_CHARS) return 'hard';
  if (length < EASY_SPEC_CHARS) return 'easy';
  return 'standard';
}

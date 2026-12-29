import { findBracketLinks } from '../tools/linear-text.js';
import { chiefThreadTitle } from './chief.js';

export const TRANSCRIPT_PROMPT_ROW_ID_PREFIX = 'user-';

export function orchestratedTodoIdOf(prompt: string | null): string | null {
  const [request] = findBracketLinks(
    prompt ?? '',
    {
      opener: /(?:^|\n)编排请求：\[/,
      labelEnd: /\]/,
      head: '](todo:',
      targetEnd: /[)\s]/,
    },
    (label, target) => label !== '' && target !== '',
  );
  return request?.target ?? null;
}

export function orchestrateThreadTitle(title: string): string {
  return chiefThreadTitle(title);
}

export function legacyOrchestrateThreadTitle(seqNum: number): string {
  return chiefThreadTitle(`开始任务 #${seqNum}`);
}

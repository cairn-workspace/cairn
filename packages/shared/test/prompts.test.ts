import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  buildOrchestratePrompt,
  buildRestartPrompt,
  RESTART_FEEDBACK_MAX_CHARS,
  withRetryLessons,
} from '../src/protocol/prompts.js';

describe('restart prompt', () => {
  test('short-feedback base shape unchanged (HEAD + original + TAIL)', () => {
    const prompt = buildRestartPrompt('把测试也补上');
    expect(prompt).toContain('把测试也补上');
    expect(prompt.startsWith("The last run failed. The user's feedback:\n<feedback>\n")).toBe(true);
    expect(
      prompt.endsWith('\n</feedback>\nUse this feedback in this run and finish the task.'),
    ).toBe(true);
  });

  test('over-long feedback truncated to the cap with marker and preserved HEAD/TAIL', () => {
    const feedback = '返'.repeat(RESTART_FEEDBACK_MAX_CHARS + 500);
    const prompt = buildRestartPrompt(feedback);
    expect(prompt.startsWith("The last run failed. The user's feedback:\n<feedback>\n")).toBe(true);
    expect(
      prompt.endsWith('\n</feedback>\nUse this feedback in this run and finish the task.'),
    ).toBe(true);
    expect(prompt).toContain('feedback cut here');
    const embedded = prompt.slice("The last run failed. The user's feedback:\n<feedback>\n".length);
    expect(embedded.startsWith('返'.repeat(RESTART_FEEDBACK_MAX_CHARS))).toBe(true);
    expect(embedded.length).toBeLessThan(feedback.length);
  });

  test('truncation never splits a surrogate pair', () => {
    const feedback = `${'a'.repeat(3999)}😀${'b'.repeat(10)}`;
    const prompt = buildRestartPrompt(feedback);
    expect(prompt).not.toContain('😀');
    expect(prompt).toContain('a'.repeat(3999));
  });
});

test('lessons follow the instruction, and without lessons the instruction stays as it is', () => {
  expect(withRetryLessons('Fix the button', null)).toBe('Fix the button');
  expect(withRetryLessons('Fix the button', '- run lint')).toBe('Fix the button\n\n- run lint');
});

test('a start request says whether the last run failed and which model the user chose', () => {
  const todo = { id: 't1', seqNum: 3, spec: 'Fix the button' };
  expect(buildOrchestratePrompt(todo)).toContain('Check the context');
  expect(buildOrchestratePrompt(todo)).not.toContain('The last run failed');
  expect(buildOrchestratePrompt({ ...todo, failed: true })).toContain('The last run failed');
  expect(buildOrchestratePrompt({ ...todo, pinnedModel: 'pi/m1' })).toContain('Model: pi/m1 (');
});

describe('task decisions reach the agent through one renderer', () => {
  const ROOT = join(import.meta.dirname, '..', '..', '..');
  const SOURCE_DIRS = ['apps/server/src', 'apps/daemon/src', 'packages/shared/src'];
  const RENDERER_HOME = 'packages/shared/src/protocol/prompts.ts';
  const RENDERER_CALLERS: string[] = ['apps/server/src/services/oar/dispatch-request-lineage.ts'];

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sourceFiles(path);
      return /\.tsx?$/.test(name) ? [path] : [];
    });
  }

  const files = SOURCE_DIRS.flatMap((dir) => sourceFiles(join(ROOT, dir))).map((path) => ({
    path: relative(ROOT, path),
    text: readFileSync(path, 'utf8'),
  }));

  test('only the lineage renderer formats the decisions section and no source splices raw decisions', () => {
    const callers = files
      .filter(({ path }) => path !== RENDERER_HOME)
      .filter(({ text }) => text.includes('appendDecisionsNote('))
      .map(({ path }) => path);
    expect(callers.sort()).toEqual(RENDERER_CALLERS.sort());

    const splicers = files
      .filter(({ text }) => /specWithDecisions|decidedSpec|spec[^\n;]{0,80}\.decisions/.test(text))
      .map(({ path }) => path);
    expect(splicers).toEqual([]);
  });
});

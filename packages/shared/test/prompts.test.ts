import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, test } from 'vitest';
import { buildPlanFirstRoundInstruction, buildPlanRewritePrompt } from '../src/prompts/task.js';
import { PLAN_FILE_NAME } from '../src/records/plan.js';
import {
  appendConfirmedPlanNote,
  appendPlanLocationNote,
  buildConfirmedPlanNote,
  buildPlanLocationNote,
  buildReplanPrompt,
  buildRestartPrompt,
  buildReviewRejectPrompt,
  buildTaskPromptText,
  composeTaskPromptWithInstruction,
  fenceMailText,
  RESTART_FEEDBACK_MAX_CHARS,
} from '../src/records/prompts.js';

describe('mail fence labels', () => {
  test('keep only the intended punctuation from an untrusted external id', () => {
    expect(fenceMailText('a,b/c+d:e@f_g.h-i', 'body')).toContain('【邮件原文 · abc+d:e@f_g.h-i】');
  });
});

describe('confirmed plan note', () => {
  const TASK_TEXT = buildTaskPromptText('方案位置探针', '降级后的执行步要读到本机已确认的方案。');
  const PLAN_FILE = '/home/u/.cairn/plans/conv-1/plan.md';
  const NOTE = buildConfirmedPlanNote(PLAN_FILE);

  test('shape: head marker + absolute path + trailing constraint', () => {
    expect(NOTE.startsWith('已确认方案位置：')).toBe(true);
    expect(NOTE).toContain(PLAN_FILE);
    expect(NOTE).toContain('不要改写它');
  });

  test('append = single newline, and idempotent', () => {
    const once = appendConfirmedPlanNote(TASK_TEXT, PLAN_FILE);
    expect(once).toBe(`${TASK_TEXT}\n${NOTE}`);
    expect(appendConfirmedPlanNote(once, PLAN_FILE)).toBe(once);
  });
});

describe('restart prompt and task instruction composition', () => {
  const TASK_TEXT = buildTaskPromptText('重启探针', '第一轮会失败，重启轮要带上反馈。');

  test('short-feedback base shape unchanged (HEAD + original + TAIL)', () => {
    const prompt = buildRestartPrompt('把测试也补上');
    expect(prompt).toContain('把测试也补上');
    expect(prompt.startsWith('上一轮执行失败。用户反馈：「')).toBe(true);
    expect(
      prompt.endsWith(
        '」。请把反馈纳入本轮：涉及方案先输出更新后的 plan.md（覆盖 Context/Changes/Edge cases/Verification 四段），再忠实执行完成任务。',
      ),
    ).toBe(true);
  });

  test('over-long feedback truncated to the cap with marker and preserved HEAD/TAIL', () => {
    const feedback = '返'.repeat(RESTART_FEEDBACK_MAX_CHARS + 500);
    const prompt = buildRestartPrompt(feedback);
    expect(prompt.startsWith('上一轮执行失败。用户反馈：「')).toBe(true);
    expect(
      prompt.endsWith(
        '」。请把反馈纳入本轮：涉及方案先输出更新后的 plan.md（覆盖 Context/Changes/Edge cases/Verification 四段），再忠实执行完成任务。',
      ),
    ).toBe(true);
    expect(prompt).toContain('反馈过长，已截断');
    const embedded = prompt.slice('上一轮执行失败。用户反馈：「'.length);
    expect(embedded.startsWith('返'.repeat(RESTART_FEEDBACK_MAX_CHARS))).toBe(true);
    expect(embedded.length).toBeLessThan(feedback.length);
  });

  test('truncation never splits a surrogate pair', () => {
    const feedback = `${'a'.repeat(3999)}😀${'b'.repeat(10)}`;
    const prompt = buildRestartPrompt(feedback);
    expect(prompt).not.toContain('😀');
    expect(prompt).toContain('a'.repeat(3999));
  });

  test('composeTaskPromptWithInstruction puts task text first, instruction last, blank line separated', () => {
    const instruction = buildRestartPrompt('把测试也补上');
    const composed = composeTaskPromptWithInstruction(TASK_TEXT, instruction);
    expect(composed).toBe(`${TASK_TEXT}\n\n${instruction}`);
    expect(composed.startsWith(TASK_TEXT)).toBe(true);
    expect(composed.endsWith(instruction)).toBe(true);
  });
});

describe('review reject prompt', () => {
  const FEEDBACK = '关闭按钮挪到左边，文案改成「返回」';

  test('embeds feedback verbatim, preserves session branch, and differs from confirm replan', () => {
    const prompt = buildReviewRejectPrompt(FEEDBACK);
    expect(prompt).toContain(FEEDBACK);
    expect(prompt).toContain('会话分支');
    expect(prompt).not.toBe(buildReplanPrompt(FEEDBACK));
  });
});

describe('plan first-round and handoff location prompts', () => {
  const TASK_TEXT = buildTaskPromptText('契约探针', '首轮规划要被告知 plan.md 契约。');
  const CONTRACT = buildPlanFirstRoundInstruction();
  const REWRITE = buildPlanRewritePrompt();
  const PLAN_FILE = '/home/u/.cairn/plans/0198f6c0-0000-7000-8000-000000000000/plan.md';
  const NOTE = buildPlanLocationNote(PLAN_FILE);

  test('contract and rewrite templates stay location-agnostic', () => {
    expect(CONTRACT).toContain(PLAN_FILE_NAME);
    expect(CONTRACT).toContain('交接位置');
    expect(CONTRACT).toContain('（覆盖 Context/Changes/Edge cases/Verification 四段）');
    expect(CONTRACT).not.toContain('工作区根目录');

    expect(REWRITE).toContain(PLAN_FILE_NAME);
    expect(REWRITE).toContain('交接位置');
    expect(REWRITE).not.toContain('工作区根目录');
  });

  test('handoff location note shape, append, idempotency, and combined shape', () => {
    expect(NOTE.startsWith(`${PLAN_FILE_NAME} 交接位置：`)).toBe(true);
    expect(NOTE).toContain(PLAN_FILE);
    expect(NOTE).toContain('仓库检出之外');
    expect(NOTE).toContain('git add');

    const once = appendPlanLocationNote(REWRITE, PLAN_FILE);
    expect(once).toBe(`${REWRITE}\n${NOTE}`);
    expect(appendPlanLocationNote(once, PLAN_FILE)).toBe(once);

    const composed = composeTaskPromptWithInstruction(TASK_TEXT, CONTRACT);
    expect(composed).toBe(`${TASK_TEXT}\n\n${CONTRACT}`);
  });
});

describe('task decisions reach the agent through one renderer', () => {
  const ROOT = join(import.meta.dirname, '..', '..', '..');
  const SOURCE_DIRS = ['apps/server/src', 'apps/daemon/src', 'packages/shared/src'];
  const RENDERER_HOME = 'packages/shared/src/records/prompts.ts';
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

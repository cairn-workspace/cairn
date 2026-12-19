import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { pendingQuestions } from '../src/board/needs-you.js';
import { chiefDraftKeys } from '../src/coordinator/draft-keys.js';
import { unavailableModelNote } from '../src/settings/model-picker.js';
import { EN } from '../src/i18n/en.js';
import { translate } from '../src/i18n/translate.js';

const readSrc = (rel: string) =>
  readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf8');

describe('a Coordinator draft belongs to one conversation', () => {
  test('the main conversation and a project conversation never share a key', () => {
    expect(chiefDraftKeys(null)).toEqual({ scope: 'chief', localKey: 'cairn.chief-draft' });
    expect(chiefDraftKeys('p1')).toEqual({ scope: 'chief:p1', localKey: 'cairn.chief-draft.p1' });
    expect(chiefDraftKeys('p2').scope).not.toBe(chiefDraftKeys('p1').scope);
  });
});

describe('delete confirm, failed facts, and model picker labels', () => {
  test('the delete confirm summary wraps, so a sentence that does not fit stays readable', () => {
    const source = readSrc('overlay/delete-confirm.tsx');
    const summaryClass = source.match(/className="delete-confirm-summary[^"]*"/)?.[0] ?? '';
    expect(summaryClass).not.toBe('');
    expect(summaryClass).not.toContain('whitespace-nowrap');
    expect(summaryClass).not.toContain('overflow-hidden');
  });

  test('an unavailable model pick names its provider (C20)', () => {
    expect(unavailableModelNote('opencode-go', '不可用')).toBe('opencode-go · 不可用');
    expect(unavailableModelNote(undefined, '不可用')).toBe('不可用');
    expect(unavailableModelNote('', '不可用')).toBe('不可用');
  });
});

describe('needs-you, project links, branch labels, and layout checks', () => {
  test('only pending Coordinator questions are listed', () => {
    const question = (status: 'pending' | 'answered') => ({
      kind: 'question' as const,
      requestId: `q-${status}`,
      status,
      answers: null,
      questions: [{ header: 'h', question: 'Which first?', options: [{ label: 'A' }] }],
    });
    expect(pendingQuestions([question('pending'), question('answered')])).toHaveLength(1);
  });

  test('the default branch label is translated with the branch name intact', () => {
    expect(translate('zh', EN, '{branch}（默认）', { branch: 'main' })).toBe('main（默认）');
    expect(translate('en', EN, '{branch}（默认）', { branch: 'main' })).toBe('main (default)');
  });

  test('project files has no route or navigation entry', () => {
    expect(readSrc('App.tsx')).not.toContain("path: '/app/project/:id/files'");
    expect(readSrc('board/home-c.tsx')).not.toMatch(/\/app\/project\/\$\{[^}]+\}\/files/);
    expect(readSrc('api/hooks.ts')).toContain('export const useProjectFiles');
  });

  test('full-viewport overlays size from their fixed inset edges', () => {
    const tokenGate = readSrc('overlay/token-gate.tsx');
    const settings = readSrc('settings/settings-page.tsx');
    expect(tokenGate).toContain('width="auto"');
    expect(tokenGate).not.toContain('width="100vw"');
    expect(settings).toContain("width={tabs ? 'auto' : 'var(--settings-w)'}");
    expect(settings).not.toContain("'100vw'");
  });

  test('the heatmap outline takes its pitch from the layout size, not a transformed bounding box', () => {
    const source = readFileSync(resolve(import.meta.dirname, '../src/routes/usage-page.tsx'), 'utf8');
    expect(source).toContain('borderBoxSize');
    expect(source).not.toMatch(/pitch: \(grid\.getBoundingClientRect/);
  });
});

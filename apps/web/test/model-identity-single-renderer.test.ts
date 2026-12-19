import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import * as identity from '../src/components/model-identity.js';
import { ModelIdentity } from '../src/components/model-identity.js';
import type { ModelOption } from '../src/fixtures/records.js';

const SRC = resolve(import.meta.dirname, '../src');

const BRAND_SOURCE =
  /from '[./]*(?:components\/|icons\/|resources\/|oar\/)?(?:brand-marks|lobehub-brand-colors|provider-preset-icon|runtime-brand-icon|oar-brands)\.js'/;

const DRAWS_A_RUNTIME_VENDOR_OR_PROVIDER = new Set([
  'board/task-stream-view.tsx',
  'chief/task-execution-display.ts',
  'components/accounts/account-vendors.ts',
  'components/brand-marks.tsx',
  'components/model-identity.tsx',
  'components/runtime-brand-icon.tsx',
  'design/components-more.tsx',
  'design/product-accounts.tsx',
  'oar/helper-sub-rows.tsx',
  'oar/runtime-brand-icon.tsx',
  'oar/worker-helpers-bar.tsx',
  'resources/create-provider-dialog.tsx',
  'resources/listed-providers.ts',
  'resources/machine-row.tsx',
  'resources/provider-preset-icon.tsx',
  'resources/runner-runtimes-panel.tsx',
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

const GEMINI_ON_ANTIGRAVITY: ModelOption = {
  runtime: 'antigravity',
  provider: 'antigravity',
  providerLabel: 'Antigravity',
  modelId: 'gemini-4-hydrogen',
  modelName: 'Gemini 4 Hydrogen',
};

describe('one renderer draws every model', () => {
  test.each([
    ['a Gemini model on Antigravity', GEMINI_ON_ANTIGRAVITY, 'gemini'],
    ['a Claude model on Claude Code', { modelId: 'claude-opus-5-5', provider: 'claude-code' }, 'claude'],
    ['a GPT model on Codex', { modelId: 'gpt-5.5', provider: 'codex' }, 'openai'],
    ['a SWE model on Devin', { modelId: 'swe-2-1-medium', provider: 'devin' }, 'swe'],
    ['a provider-keyed model id', { modelId: 'openrouter/deepseek-v4' }, 'deepseek'],
    ['Hunyuan on CodeBuddy', { modelId: 'hy4flash', provider: 'codebuddy' }, 'hunyuan'],
    ['Hunyuan on an OpenCode relay', { modelId: 'opencode-go/hy4-flash', provider: 'opencode' }, 'hunyuan'],
    ['Nemotron on OpenCode', { modelId: 'opencode/nemotron-3.5-lightning-free', provider: 'opencode' }, 'nvidia'],
    ['MAI on Copilot', { modelId: 'github-copilot/mai-code-2', provider: 'opencode' }, 'microsoft'],
    ['Step on CodeBuddy', { modelId: 'step-5', provider: 'codebuddy' }, 'stepfun'],
    ['LongCat on OpenCode Go', { modelId: 'opencode-go/longcat-2.5', provider: 'opencode' }, 'longcat'],
    ['an unknown model on a relay', { modelId: 'e2e-model', provider: 'e2e-relay' }, 'other'],
  ])("%s carries its own family's mark, never its runtime's", (_case, model, family) => {
    const html = renderToStaticMarkup(createElement(ModelIdentity, { model }));
    expect(html).toContain(`data-model-family="${family}"`);
  });

  test('a model reads the same name with or without its mark', () => {
    const named = renderToStaticMarkup(
      createElement(ModelIdentity, {
        model: { modelId: 'gemini-4-hydrogen', provider: 'antigravity' },
        options: [GEMINI_ON_ANTIGRAVITY],
      }),
    );
    expect(named).toContain('Gemini 4 Hydrogen');
    const mark = renderToStaticMarkup(
      createElement(ModelIdentity, { model: GEMINI_ON_ANTIGRAVITY, mark: true }),
    );
    expect(mark).toContain('data-model-family="gemini"');
  });

  test('the identity module offers no model mark outside ModelIdentity', () => {
    expect(Object.keys(identity).sort()).toEqual([
      'EngineLabel',
      'EngineMark',
      'ModelIdentity',
      'SourceMark',
      'SubscriptionMark',
      'engineMarkFor',
      'engineRuntimeOf',
      'modelFamilyOf',
    ]);
  });

  test('only files that draw a runtime, vendor or provider import a brand mark', () => {
    const importers = sourceFiles(SRC)
      .filter((path) => BRAND_SOURCE.test(readFileSync(path, 'utf8')))
      .map((path) => relative(SRC, path).split('\\').join('/'));
    expect(importers.filter((path) => !DRAWS_A_RUNTIME_VENDOR_OR_PROVIDER.has(path))).toEqual([]);
  });

  test('a runtime or source mark is drawn only beside a runtime or source name', () => {
    const SOURCE_ROWS = new Set([
      'components/model-browser.tsx',
      'components/accounts/account-parts.tsx',
      'design/components-more.tsx',
      'resources/listed-providers.ts',
      'resources/machine-row.tsx',
      'resources/runner-runtimes-panel.tsx',
    ]);
    const users = sourceFiles(SRC)
      .filter((path) => /\b(EngineMark|EngineLabel|engineMarkFor|SourceMark)\b/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(SRC, path).split('\\').join('/'))
      .filter((path) => path !== 'components/model-identity.tsx');
    expect(users.filter((path) => !SOURCE_ROWS.has(path))).toEqual([]);
  });

  test('only the name resolver formats a model name', () => {
    const formatters = sourceFiles(SRC)
      .filter((path) => readFileSync(path, 'utf8').includes('formatModelDisplayName'))
      .map((path) => relative(SRC, path).split('\\').join('/'));
    expect(formatters).toEqual(['components/model-name.ts']);
  });
});

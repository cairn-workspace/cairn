import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { pickerSectionForGroup } from '../src/resources/provider-picker-tiers.js';

describe('provider picker directories', () => {
  test('files every preset group under the 订阅 or the API key directory', () => {
    expect(pickerSectionForGroup('subscription')).toBe('subscription');
    expect(pickerSectionForGroup('vendor')).toBe('vendor');
    expect(pickerSectionForGroup('cloud')).toBe('vendor');
    expect(pickerSectionForGroup('inference')).toBe('vendor');
    expect(pickerSectionForGroup('gateway')).toBe('vendor');
  });

  test('carries no quick-start, Claude CLI prereq or per-group legend', () => {
    const dialogSrc = readFileSync(
      resolve(import.meta.dirname, '../src/resources/create-provider-dialog.tsx'),
      'utf8',
    );
    expect(dialogSrc).not.toContain("vendor: '模型厂商'");
    expect(dialogSrc).not.toContain('cloud:');
    expect(dialogSrc).not.toContain('inference:');
    expect(dialogSrc).not.toContain('gateway:');
    expect(dialogSrc).not.toContain('first-run-quick-start');
    expect(dialogSrc).not.toContain('推荐快速开始');
    expect(dialogSrc).not.toContain('Coordinator 可直接用');
    expect(dialogSrc).not.toContain('claude-subscription-prereq');
    expect(dialogSrc).not.toContain('需先装 Claude Code CLI');
  });
});

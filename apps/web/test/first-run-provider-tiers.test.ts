import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  PROVIDER_PICKER_SECTIONS,
  pickerSectionForGroup,
} from '../src/resources/provider-picker-tiers.js';

describe('provider picker 3-group structure', () => {
  test('exposes subscription and vendor sections and maps all preset groups into them', () => {
    expect(PROVIDER_PICKER_SECTIONS).toEqual(['subscription', 'vendor']);
    expect(pickerSectionForGroup('subscription')).toBe('subscription');
    expect(pickerSectionForGroup('vendor')).toBe('vendor');
    expect(pickerSectionForGroup('cloud')).toBe('vendor');
    expect(pickerSectionForGroup('inference')).toBe('vendor');
    expect(pickerSectionForGroup('gateway')).toBe('vendor');
  });

  test('renders only the 3 groups (订阅, 模型厂商, 自定义) without quick-start or Claude CLI prereq', () => {
    const dialogSrc = readFileSync(
      resolve(import.meta.dirname, '../src/resources/create-provider-dialog.tsx'),
      'utf8',
    );
    expect(dialogSrc).toContain("subscription: '订阅'");
    expect(dialogSrc).toContain("vendor: '模型厂商'");
    expect(dialogSrc).toContain("custom: '自定义'");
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

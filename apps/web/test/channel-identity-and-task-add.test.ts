import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { attentionTitle, routeTitleLabel } from '../src/board/attention-title.js';

const IDENTITY_DICT: Record<string, string> = {
  设置: 'Settings',
  用量: 'Usage',
  新建项目: 'New project',
  项目设置: 'Project settings',
};

const enT = (key: string) => IDENTITY_DICT[key] ?? key;

describe('UI-11 channel identity and route titles', () => {
  test('formats per-route document titles while preserving Coordinator home attention count', () => {
    expect(attentionTitle(0, null)).toBe('Cairn');
    expect(attentionTitle(3, null)).toBe('(3) Cairn');
    expect(attentionTitle(0, 'cairn')).toBe('cairn · Cairn');
    expect(attentionTitle(2, 'Settings')).toBe('(2) Settings · Cairn');

    expect(routeTitleLabel('/app', '?project=p1&chat=1', 'cairn', enT)).toBe('cairn');
    expect(routeTitleLabel('/app', '', null, enT)).toBeNull();
    expect(routeTitleLabel('/app/settings/routing', '', null, enT)).toBe('Settings');
    expect(routeTitleLabel('/app/usage', '', null, enT)).toBe('Usage');
    expect(routeTitleLabel('/app/project/new', '', null, enT)).toBe('New project');
    expect(routeTitleLabel('/app/project/p1/settings', '', 'cairn', enT)).toBe('cairn');
    expect(routeTitleLabel('/app/project/p1/settings', '', null, enT)).toBe('Project settings');

    const homeSrc = readFileSync(resolve(import.meta.dirname, '../src/board/home-c.tsx'), 'utf8');
    expect(homeSrc).toContain('channel-identity');
    expect(homeSrc).toContain('CoordinatorGlyph');
  });
});

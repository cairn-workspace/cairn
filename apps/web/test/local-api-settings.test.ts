import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EN } from '../src/i18n/en.js';
import { SETTINGS_ROW_INDEX } from '../src/settings/settings-index.js';

describe('Local scripts API settings removal', () => {
  it('omits the redundant local scripts API entry from settings search and EN dictionary', () => {
    expect(SETTINGS_ROW_INDEX.find((row) => row.label === '本地脚本接口')).toBeUndefined();
    expect('本地脚本' in EN).toBe(false);
    expect('本地脚本接口' in EN).toBe(false);
    expect('切换本地脚本接口' in EN).toBe(false);
    expect('由环境变量控制' in EN).toBe(false);
  });

  it('does not expose a Local scripts API toggle or section in AccountPage or API hooks', () => {
    const accountPage = readFileSync(
      resolve(import.meta.dirname, '../src/routes/account-page.tsx'),
      'utf8',
    );
    const hooks = readFileSync(resolve(import.meta.dirname, '../src/api/hooks.ts'), 'utf8');
    expect(accountPage).not.toContain('local-api-toggle');
    expect(accountPage).not.toContain('local-api-url');
    expect(accountPage).not.toContain('account-local-api');
    expect(accountPage).not.toContain('useLocalApi');
    expect(hooks).not.toContain('useLocalApi');
    expect(hooks).not.toContain('useSetLocalApiEnabled');
  });
});

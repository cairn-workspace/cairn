import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { User } from 'lucide-react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ProfileHeader } from '../src/components/profile-card.js';
import { SettingsNav } from '../src/components/settings/settings-nav.js';
import { SeededAvatar } from '../src/components/ui/seeded-avatar.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { BackupSettingsSection } from '../src/resources/backup-settings-section.js';
import { SETTINGS_SECTION_IDS } from '../src/settings/settings-href.js';
import { SETTINGS_ROW_INDEX } from '../src/settings/settings-index.js';
import { ServerVersionLabel } from '../src/settings/settings-version-footer.js';

const WEB_SRC = resolve(import.meta.dirname, '../src');

function readSrc(relPath: string): string {
  return readFileSync(resolve(WEB_SRC, relPath), 'utf8');
}

describe('settings-account-layout Direction 1', () => {
  it('promotes backup into SETTINGS_SECTION_IDS and maps all 4 backup rows to section backup', () => {
    expect(SETTINGS_SECTION_IDS).toContain('backup');
    const backupRows = SETTINGS_ROW_INDEX.filter((row) => row.section === 'backup').map(
      (row) => row.label,
    );
    expect(backupRows).toEqual(['自动备份', '导出数据', '导入数据', '历史备份']);
  });

  it('renders visible sidebar group headings and version footer slot in SettingsNav', () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(
          I18nProvider,
          {
            initialLocale: 'zh',
            children: createElement(SettingsNav, {
              groups: [
                {
                  heading: '通用',
                  items: [{ id: 'account', label: '账号', Icon: User }],
                },
                {
                  heading: '安全与数据',
                  items: [{ id: 'backup', label: '数据与备份', Icon: User }],
                },
              ],
              current: 'account',
              hrefFor: (id) => `/app/settings/${id}`,
              search: createElement('div', null, 'search'),
              footer: createElement('div', { 'data-testid': 'account-about' }, '开发版 · 1234567'),
            }),
          },
        ),
      ),
    );
    expect(html).not.toContain('sr-only');
    expect(html).toContain('>通用<');
    expect(html).toContain('>安全与数据<');
    expect(html).toContain('data-testid="settings-version-footer"');
    expect(html).toContain('data-testid="account-about"');
  });

  it('unifies desktop breadcrumb header and removes about/backup blocks from AccountPage', () => {
    const settingsPage = readSrc('settings/settings-page.tsx');
    expect(settingsPage).toContain("id: 'backup'");
    expect(settingsPage).toContain('SettingsVersionFooter');
    expect(settingsPage).toMatch(
      /data-testid="settings-title"[\s\S]*?data-testid="settings-head"/,
    );

    const accountPage = readSrc('routes/account-page.tsx');
    expect(accountPage).not.toContain('BackupSettingsSection');
    expect(accountPage).not.toContain('account-about');
    expect(accountPage).not.toContain('server-version');
    expect(accountPage).not.toContain('account-desktop-update-');
  });

  it('moves backup export explanation to InfoTip info= and renders Empty outside live managed mode', () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        createElement(
          I18nProvider,
          { initialLocale: 'zh', children: createElement(BackupSettingsSection) },
        ),
      ),
    );
    expect(emptyHtml).toContain('data-testid="account-backup"');
    expect(emptyHtml).toContain('连接服务端后可管理自动备份与数据导入导出');

    const backupSection = readSrc('resources/backup-settings-section.tsx');
    expect(backupSection).not.toContain('<SettingsSection');
    expect(backupSection).not.toContain('min-w-28');
    expect(backupSection).toContain('<Empty');
    expect(backupSection).toContain("label={t('导出数据')}");
    expect(backupSection).toContain(
      "info={t('导出所有对话、任务、附件和配置到本地文件（不含密钥文件）')}",
    );
    expect(backupSection).not.toContain(
      "status={t('导出所有对话、任务、附件和配置到本地文件（不含密钥文件）')}",
    );
    expect(backupSection).toContain("t('下载备份')");
    expect(backupSection).toContain("t('选择文件')");
    expect(backupSection).toMatch(/>\s*\{t\('恢复'\)\}\s*<\/Button>/);
    expect(backupSection).not.toMatch(/>\s*\{t\('恢复到这份备份'\)\}\s*<\/Button>/);
    expect(backupSection).toMatch(
      /<SettingsCard>[\s\S]*data-testid="backup-history-toggle"[\s\S]*<\/SettingsCard>[\s\S]*historyOpen && snapshots\.length > 0 && \(\s*<SettingsCard>/,
    );
  });

  it('keeps the nav search row line-free at title height, drops mismatched 设置 prefix, and groups nav cleanly', () => {
    const navHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(
          I18nProvider,
          {
            initialLocale: 'zh',
            children: createElement(SettingsNav, {
              groups: [
                {
                  heading: null,
                  items: [{ id: 'account', label: '账号', Icon: User }],
                },
              ],
              current: 'account',
              hrefFor: (id) => `/app/settings/${id}`,
              search: createElement('div', { 'data-testid': 'search-probe' }, 'search'),
              footer: createElement('div', { 'data-testid': 'account-about' }, '开发版 · 1234567'),
            }),
          },
        ),
      ),
    );
    expect(navHtml).toMatch(/<div class="flex h-12 flex-none items-center px-2"/);
    expect(navHtml).not.toMatch(/\bborder-(b|r|t)\b/);
    expect(navHtml).toContain('data-testid="settings-version-footer"');
    expect(navHtml).not.toMatch(/nav[^>]*class="[^"]*\bpx-4\b/);

    const navNoSearchHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(
          I18nProvider,
          {
            initialLocale: 'zh',
            children: createElement(SettingsNav, {
              groups: [{ heading: null, items: [{ id: 'general', label: '通用', Icon: User }] }],
              current: 'general',
              hrefFor: (id) => `/app/project/p1/settings/${id}`,
              search: null,
            }),
          },
        ),
      ),
    );
    expect(navNoSearchHtml).not.toContain('border-b border-border');

    const settingsPage = readSrc('settings/settings-page.tsx');
    expect(settingsPage).toContain('data-testid="settings-breadcrumb-root"');
    expect(settingsPage).toContain('sectionRootHref');
    expect(settingsPage).toContain('setBreadcrumbTail');
    expect(settingsPage).not.toContain('toolbarSlot');
    expect(settingsPage).not.toContain('orientation="vertical"');
    expect(settingsPage).not.toContain('peer-has-[button,a,[role=tablist]]:block');
    expect(settingsPage).toMatch(
      /data-testid="settings-title"[\s\S]*?data-testid="settings-breadcrumb-root"[\s\S]*?data-testid="settings-head"[^>]*text-ui font-medium/,
    );
    expect(settingsPage).toContain("heading: null");
    expect(settingsPage).toContain("heading: '连接'");
    expect(settingsPage).not.toContain("heading: '通用'");
    expect(settingsPage).not.toContain("heading: '消息'");

    const shell = readSrc('pages/shell.tsx');
    expect(shell).not.toContain('toolbarSlot');
    expect(shell).toContain('SettingsBreadcrumbTail');

    const secretsPage = readSrc('resources/secrets-page.tsx');
    expect(secretsPage).not.toMatch(/<PageShell[^>]*\bactions=/);
    expect(secretsPage).toContain('data-testid="secrets-toolbar"');
    expect(secretsPage).toContain('data-testid="secrets-precedence-note"');
    expect(secretsPage).toMatch(
      /data-testid="secrets-toolbar"[\s\S]*?<ResourceList>[\s\S]*?<\/QueryBoundary>[\s\S]*?data-testid="secrets-precedence-note"/,
    );

    const skillsPage = readSrc('resources/skills-page.tsx');
    expect(skillsPage).not.toMatch(/<PageShell[^>]*\bactions=/);
    expect(skillsPage).toContain('data-testid="skills-toolbar"');

    const mcpPage = readSrc('resources/mcp-servers-page.tsx');
    expect(mcpPage).not.toMatch(/<PageShell[^>]*\bactions=/);
    expect(mcpPage).toContain('ConnectAppsView');
    expect(mcpPage).toContain('CustomMcpView');

    const remotePage = readSrc('routes/remote-access-page.tsx');
    expect(remotePage).not.toMatch(/<PageShell[^>]*\bactions=/);
  });

  it('keeps font-mono on commit hash only in ServerVersionLabel, uses size-4 edit icon, and merges theme into account card', () => {
    const footerHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(ServerVersionLabel, {
          pending: false,
          version: null,
          commit: '6eda1efbf689',
        }),
      }),
    );
    expect(footerHtml).toContain('开发版 · <span class="font-mono">6eda1ef</span>');
    expect(footerHtml).not.toMatch(/class="[^"]*\bfont-mono\b[^"]*" data-testid="server-version"/);

    const headerHtml = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(ProfileHeader, {
          avatar: createElement(SeededAvatar, {
            className: 'size-14',
            name: 'xmon',
            fallback: '/avatar-user.png',
          }),
          name: 'xmon',
          onRename: () => {},
        }),
      }),
    );
    expect(headerHtml).toContain('size-4');
    expect(headerHtml).not.toContain('lucide-square-pen size-5');

    const accountPage = readSrc('routes/account-page.tsx');
    expect(accountPage).not.toContain("title={t('外观')}");
    expect(accountPage).toMatch(
      /className="account-card"[\s\S]*?testId="account-appearance"[\s\S]*?<\/SettingsCard>/,
    );
  });
});

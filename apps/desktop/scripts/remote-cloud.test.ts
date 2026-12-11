import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MenuItemConstructorOptions } from 'electron';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { makeTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { appMenuTemplate } from '../src/app-menu.js';
import { readConnectionCatalog } from '../src/connections.js';
import { switchActiveHost } from '../src/host-lifecycle.js';
import { readPersistedDesktopLocale, writePersistedDesktopLocale } from '../src/locale.js';
import { offlinePageHtml } from '../src/offline-page.js';
import {
  isAllowedRemoteAuthUrl,
  isAllowedSameOriginArtifactUrl,
  isOfflineHttpStatus,
  isSameOriginUrl,
} from '../src/remote-auth.js';
import { trayMenuTemplate } from '../src/tray-menu.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('persisted desktop locale', () => {
  test('persists the Cairn app locale so offline fallback matches user language even when OS is en-US', () => {
    const dir = makeTestTempDir('cairn-desktop-locale-');
    tempDirs.push(dir);
    expect(readPersistedDesktopLocale(dir)).toBeNull();
    writePersistedDesktopLocale(dir, 'zh');
    expect(readPersistedDesktopLocale(dir)).toBe('zh');
    writePersistedDesktopLocale(dir, 'en');
    expect(readPersistedDesktopLocale(dir)).toBe('en');
  });
});

describe('offlinePageHtml', () => {
  test('renders zh copy with Cairn tokens, calm retry button, and no host-switch recovery CTA', () => {
    const html = offlinePageHtml({
      locale: 'zh',
      hostName: 'Cloud <prod>',
      hostUrl: 'https://cloud.example.com',
      remote: true,
    });
    expect(html).toContain('无法连接 Cloud &lt;prod&gt;');
    expect(html).toContain('https://cloud.example.com');
    expect(html).toContain('立即重试');
    expect(html).toContain('正在自动重试…');
    expect(html).not.toContain('data-switch-id');
    expect(html).not.toContain('切换主机');
    expect(html).not.toContain('Switch to This computer');
    expect(html).not.toContain('Switch host');
    expect(html).not.toContain('unreachable');
    expect(html).not.toContain('Error:');
    expect(html).toContain('#f4f4f4');
    expect(html).toContain('#292c2f');
  });

  test('renders en copy cleanly without contractions, unreachable, or switch-host buttons', () => {
    const html = offlinePageHtml({
      locale: 'en',
      hostName: 'Cloud',
      hostUrl: 'https://cloud.example.com',
      remote: true,
    });
    expect(html).toContain('Cannot connect to Cloud');
    expect(html).toContain('Retry now');
    expect(html).toContain('Retrying automatically…');
    expect(html).not.toContain('Switch to This computer');
    expect(html).not.toContain('Switch host');
    expect(html).not.toContain('unreachable');
    expect(html).not.toContain("n't");
  });

  test('renders high-contrast secondary buttons in light and dark modes', () => {
    const html = offlinePageHtml({
      locale: 'zh',
      hostName: 'Mac mini',
      hostUrl: 'https://mini.tailnet.ts.net',
      remote: true,
    });
    expect(html).toContain('--secondary-bg:');
    expect(html).toContain('--secondary-line:');
    expect(html).toContain('border-color: var(--secondary-line);');
    expect(html).not.toContain(
      '.btn-secondary {\n    background: transparent;\n    color: var(--ink);\n    border-color: var(--line);',
    );
  });
});

describe('isAllowedRemoteAuthUrl', () => {
  const origin = 'https://cloud.example.com';
  const issuer = 'https://auth.example.com';

  test('allows app origin, exact https Clerk issuer, and dedicated OAuth auth paths', () => {
    expect(isAllowedRemoteAuthUrl('https://cloud.example.com/app', origin, issuer)).toBe(true);
    expect(isAllowedRemoteAuthUrl('https://auth.example.com/v1/oauth', origin, issuer)).toBe(true);
    expect(
      isAllowedRemoteAuthUrl('https://accounts.google.com/o/oauth2/v2/auth', origin, issuer),
    ).toBe(true);
    expect(isAllowedRemoteAuthUrl('https://github.com/login/oauth/authorize', origin, issuer)).toBe(
      true,
    );
    expect(
      isAllowedRemoteAuthUrl('https://clerk.shared.lcl.dev/v1/oauth_callback', origin, issuer),
    ).toBe(true);
  });

  test('rejects wildcard accounts.dev, http auth issuers, non-auth github repos, data URLs, and arbitrary sites', () => {
    expect(isAllowedRemoteAuthUrl('https://attacker.accounts.dev/sign-in', origin, issuer)).toBe(
      false,
    );
    expect(
      isAllowedRemoteAuthUrl('https://attacker.clerk.accounts.dev/sign-in', origin, null),
    ).toBe(false);
    expect(
      isAllowedRemoteAuthUrl('http://auth.example.com/v1/oauth', origin, 'http://auth.example.com'),
    ).toBe(false);
    expect(isAllowedRemoteAuthUrl('https://github.com/org/repo/pull/1', origin, issuer)).toBe(
      false,
    );
    expect(isAllowedRemoteAuthUrl('data:text/html,<script>alert(1)</script>', origin, issuer)).toBe(
      false,
    );
    expect(isAllowedRemoteAuthUrl('https://evil.example.net/phish', origin, issuer)).toBe(false);
    expect(isAllowedRemoteAuthUrl('javascript:alert(1)', origin, issuer)).toBe(false);
    expect(isAllowedRemoteAuthUrl('file:///etc/passwd', origin, issuer)).toBe(false);
  });
});

describe('isOfflineHttpStatus and isSameOriginUrl', () => {
  test('treats gateway error codes (502/503/504) on the configured origin as offline', () => {
    expect(isOfflineHttpStatus(502)).toBe(true);
    expect(isOfflineHttpStatus(503)).toBe(true);
    expect(isOfflineHttpStatus(504)).toBe(true);
    expect(isOfflineHttpStatus(200)).toBe(false);
    expect(isOfflineHttpStatus(401)).toBe(false);
    expect(isOfflineHttpStatus(500)).toBe(false);
    expect(isSameOriginUrl('https://cloud.example.com/app', 'https://cloud.example.com')).toBe(
      true,
    );
    expect(isSameOriginUrl('https://other.example.com/app', 'https://cloud.example.com')).toBe(
      false,
    );
    expect(isSameOriginUrl('data:text/html,hi', 'https://cloud.example.com')).toBe(false);
  });
});

// 12-11: a host is changed in one place, the 更换主机 dialog, which confirms before it changes anything. The menus
// open that dialog; they carry no list of hosts to switch to.
describe('更换主机 in the native menus', () => {
  const radios = (entries: MenuItemConstructorOptions[]): string[] =>
    entries.flatMap((item) => [
      ...(item.type === 'radio' ? [String(item.label)] : []),
      ...(Array.isArray(item.submenu) ? radios(item.submenu) : []),
    ]);
  const click = (item: MenuItemConstructorOptions | undefined): void =>
    (item?.click as (() => void) | undefined)?.();

  test('the menu bar has 更换主机…, which opens the 更换主机 dialog, and no list of hosts', () => {
    for (const [locale, label] of [
      ['zh', '更换主机…'],
      ['en', 'Change Host…'],
    ] as const) {
      const send = vi.fn();
      const menu = appMenuTemplate(
        { status: 'idle' },
        { check: vi.fn(), install: vi.fn() },
        { send, back: vi.fn(), forward: vi.fn() },
        locale,
      );
      const change = ((menu[0]?.submenu ?? []) as MenuItemConstructorOptions[]).find(
        (item) => item.label === label,
      );
      expect(change, `${locale}: ${label} in the Cairn menu`).toBeDefined();
      click(change);
      expect(send).toHaveBeenCalledWith('change-host');
      expect(radios(menu)).toEqual([]);
    }
  });

  test('the tray menu has 更换主机…, which opens the dialog in the window, and no list of hosts', () => {
    for (const [locale, label] of [
      ['zh', '更换主机…'],
      ['en', 'Change Host…'],
    ] as const) {
      const changeHost = vi.fn();
      const items = trayMenuTemplate(
        'cloud.example.com',
        'system',
        false,
        { open: vi.fn(), setKeepAwake: vi.fn(), changeHost, quit: vi.fn() },
        locale,
      );
      const change = items.find((item) => item.label === label);
      expect(change, `${locale}: ${label} in the tray`).toBeDefined();
      click(change);
      expect(changeHost).toHaveBeenCalledOnce();
      expect(radios(items)).toEqual(
        locale === 'zh'
          ? ['屏幕常亮', '屏幕可熄灭']
          : ['Keep the screen on', 'Let the screen sleep'],
      );
    }
  });

  test('trayMenuTemplate says the local runner is served when this computer already runs one', () => {
    const items = trayMenuTemplate(null, 'system', false, {
      open: vi.fn(),
      setKeepAwake: vi.fn(),
      runnerServed: true,
      quit: vi.fn(),
    });
    expect(items[0]).toMatchObject({
      label: "Served by this computer's Cairn runner",
      enabled: false,
    });
  });

  test('更换主机 to a host saved at plain http says to use its https address and stays put', () => {
    const dir = makeTestTempDir('cairn-switch-http-');
    tempDirs.push(dir);
    writeFileSync(
      join(dir, 'connections.json'),
      JSON.stringify({
        activeId: 'local',
        items: [
          { id: 'remote-mini', name: 'Mac mini', url: 'http://100.64.0.21:8787' },
          { id: 'remote-studio', name: 'Studio', url: 'https://studio.tailnet.ts.net' },
        ],
      }),
    );
    const said: string[] = [];
    const restartedOn: string[] = [];
    // What the 更换主机 dialog's 更换 runs (desktop-host:switch).
    const change = (id: string) =>
      switchActiveHost(dir, id, {
        locale: 'zh',
        say: (line) => said.push(line),
        restart: () => restartedOn.push(readConnectionCatalog(dir).activeId),
      });

    change('remote-mini');
    expect(said).toEqual(['请使用主机的 https:// 地址。']);
    expect(restartedOn).toEqual([]);
    expect(readConnectionCatalog(dir).activeId).toBe('local');

    change('remote-studio');
    expect(said).toHaveLength(1);
    expect(restartedOn).toEqual(['remote-studio']);
  });
});

describe('isAllowedSameOriginArtifactUrl', () => {
  const origin = 'https://cloud.example.com';

  test('allows same-origin non-download design pages, print pages, and attachments', () => {
    expect(isAllowedSameOriginArtifactUrl(`${origin}/api/design/versions/v1/page`, origin)).toBe(
      true,
    );
    expect(
      isAllowedSameOriginArtifactUrl(`${origin}/api/design/versions/v1/page?print=1`, origin),
    ).toBe(true);
    expect(isAllowedSameOriginArtifactUrl(`${origin}/api/attachments/a1`, origin)).toBe(true);
  });

  test('rejects download=1, non-artifact routes, cross-origin URLs, and non-web protocols', () => {
    expect(isAllowedSameOriginArtifactUrl(`${origin}/api/attachments/a1?download=1`, origin)).toBe(
      false,
    );
    expect(isAllowedSameOriginArtifactUrl(`${origin}/app/settings`, origin)).toBe(false);
    expect(
      isAllowedSameOriginArtifactUrl(
        'https://other.example.com/api/design/versions/v1/page',
        origin,
      ),
    ).toBe(false);
    expect(isAllowedSameOriginArtifactUrl('javascript:alert(1)', origin)).toBe(false);
    expect(isAllowedSameOriginArtifactUrl('file:///etc/passwd', origin)).toBe(false);
  });
});

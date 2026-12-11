import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { detectClientDeviceName } from '../src/api/auth.js';
import { I18nProvider } from '../src/i18n/provider.js';
import {
  buildRemotePairingLink,
  formatDeviceActivity,
  PairedDevicesSection,
  RemoteRoutesSection,
} from '../src/routes/remote-access-page.js';

describe('remote-access-page clarity', () => {
  it('renders 访问地址 section heading, tailnet label, and copy buttons for routes', () => {
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(RemoteRoutesSection, {
          addresses: [
            { source: 'lan', origin: 'http://10.140.0.3:8787' },
            { source: 'tailnet', origin: 'http://100.106.216.59:8787' },
          ],
        }),
      }),
    );
    expect(html).toContain('访问地址');
    expect(html).toContain('http://10.140.0.3:8787');
    expect(html).toContain('http://100.106.216.59:8787');
    expect(html).toContain('Tailscale');
    expect(html).toContain('局域网');
    expect(html.match(/复制地址/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('renders 已登录设备 section heading with readable activity time instead of raw masked token prefix', () => {
    const now = 1_700_000_000_000;
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(PairedDevicesSection, {
          devices: [
            {
              id: 'dev-1',
              name: 'macOS',
              masked: 'cairn_dev_e28f9f…',
              createdAt: now - 3 * 3_600_000,
              lastSeenAt: now - 5 * 60_000,
            },
            {
              id: 'dev-2',
              name: 'Browser',
              masked: 'cairn_dev_1e82f9…',
              createdAt: now - 2 * 86_400_000,
              lastSeenAt: null,
            },
          ],
          now,
          revokingPending: false,
          onRevoke: vi.fn(),
        }),
      }),
    );
    expect(html).toContain('已登录设备');
    expect(html).not.toContain('cairn_dev_');
    expect(html).toContain('5 分钟前');
    expect(html).toContain('2 天前');
    expect(
      formatDeviceActivity(
        {
          id: 'dev-1',
          name: 'macOS',
          masked: 'cairn_dev_x…',
          createdAt: now - 3_600_000,
          lastSeenAt: now - 120_000,
        },
        now,
        (s, vars) => (vars ? s.replace('{time}', String(vars.time ?? vars.n ?? '')) : s),
      ),
    ).toContain('最近活跃');
  });

  it('renders 当前设备 badge for the current paired device and localizes legacy Browser name', () => {
    const now = 1_700_000_000_000;
    const html = renderToStaticMarkup(
      createElement(I18nProvider, {
        initialLocale: 'zh',
        children: createElement(PairedDevicesSection, {
          devices: [
            {
              id: 'dev-1',
              name: 'iPhone · Safari',
              masked: 'cairn_dev_e28f9f…',
              createdAt: now - 3 * 3_600_000,
              lastSeenAt: now - 5 * 60_000,
              current: true,
            },
            {
              id: 'dev-2',
              name: 'Browser',
              masked: 'cairn_dev_1e82f9…',
              createdAt: now - 2 * 86_400_000,
              lastSeenAt: null,
            },
          ],
          now,
          revokingPending: false,
          onRevoke: vi.fn(),
        }),
      }),
    );
    expect(html).toContain('当前设备');
    expect(html).toContain('网页浏览器');
    expect(html).not.toContain('>Browser<');
  });

  it('detectClientDeviceName derives readable OS, browser and desktop labels', () => {
    expect(
      detectClientDeviceName(
        {
          userAgent:
            'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1',
        },
        false,
      ),
    ).toBe('iPhone · Safari');
    expect(
      detectClientDeviceName(
        {
          userAgent:
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
        },
        false,
      ),
    ).toBe('macOS · Chrome');
    expect(
      detectClientDeviceName(
        {
          userAgent:
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15',
        },
        false,
      ),
    ).toBe('macOS · Safari');
    expect(
      detectClientDeviceName(
        { userAgent: 'Mozilla/5.0 CairnDesktop/0.2.3 Electron/34.0.0', userAgentData: { platform: 'macOS' } },
        true,
      ),
    ).toBe('Cairn Desktop (macOS)');
    expect(detectClientDeviceName({}, false)).toBe('Browser');
  });

  it('includes signal and sig in pairing link when wss:// signalUrl is configured', () => {
    const result = buildRemotePairingLink({
      origin: 'http://127.0.0.1:8787',
      code: 'CODE-9',
      environmentId: 'env-zero-lan',
      signalUrl: 'wss://signal.example.com',
      signalToken: 'room-token-secret-1234',
    });
    expect(result.link).toContain('signal=wss%3A%2F%2Fsignal.example.com');
    expect(result.link).toContain('sig=room-token-secret-1234');
    expect(result.displayTarget).toBe('wss://signal.example.com');
  });
});

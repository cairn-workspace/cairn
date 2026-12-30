import { describe, expect, it, vi } from 'vitest';

const { lookupMock } = vi.hoisted(() => ({
  lookupMock: vi.fn(async (_host: string, opts: { all?: boolean; verbatim?: boolean }) => {
    if (opts?.all !== true || opts?.verbatim !== true) {
      throw new Error('expected all:true and verbatim:true');
    }
    return [{ address: '93.184.216.34', family: 4 }];
  }),
}));

vi.mock('node:dns/promises', () => ({
  lookup: lookupMock,
}));

import { isCairnPage } from '../src/machine/browser/cairn-origin.js';

describe('isCairnPage', () => {
  const origins = ['http://127.0.0.1:8787', 'https://cairn.example.com', '   ', 'app.local:8080'];
  const own = ['192.168.1.50', 'fd00::42'];

  it('rejects non-http(s) URLs and handles blob/filesystem wrappers and unparseable http URLs', async () => {
    await expect(isCairnPage('about:blank', origins, async () => [], own)).resolves.toBe(false);
    await expect(isCairnPage('file:///etc/passwd', origins, async () => [], own)).resolves.toBe(
      false,
    );
    await expect(
      isCairnPage('blob:http://127.0.0.1:8787/abc', origins, async () => [], own),
    ).resolves.toBe(true);
    await expect(
      isCairnPage('filesystem:https://cairn.example.com/temp/a', origins, async () => [], own),
    ).resolves.toBe(true);
    await expect(isCairnPage('http://[::1', origins, async () => [], own)).resolves.toBe(true);
  });

  it('matches configured host+port origins and rejects mismatched ports', async () => {
    await expect(
      isCairnPage(
        'https://cairn.example.com:443/chat',
        origins,
        async () => ['93.184.216.34'],
        own,
      ),
    ).resolves.toBe(true);
    await expect(
      isCairnPage('https://app.local:8080/tasks', origins, async () => ['93.184.216.34'], own),
    ).resolves.toBe(true);
    await expect(
      isCairnPage('http://127.0.0.1:9999/other', origins, async () => [], own),
    ).resolves.toBe(false);
    await expect(
      isCairnPage('http://127.0.0.1:80/other', ['http://example.com'], async () => [], own),
    ).resolves.toBe(true);
    await expect(
      isCairnPage(
        'http://plain.example.com/p',
        ['http://plain.example.com:80'],
        async () => ['93.184.216.34'],
        own,
      ),
    ).resolves.toBe(true);
    await expect(
      isCairnPage(
        'https://cairn.example.com/p',
        ['https://cairn.example.com:80'],
        async () => ['93.184.216.34'],
        own,
      ),
    ).resolves.toBe(false);
  });

  it('identifies loopback, wildcard, IPv4-mapped, and machine-local IP/localhost targets', async () => {
    const resolve = vi.fn(async () => ['93.184.216.34']);
    const localPages = [
      'http://localhost:8787/',
      'http://sub.localhost:8787/',
      'http://127.0.0.2:8787/',
      'http://0.0.0.0:8787/',
      'http://[::]:8787/',
      'http://[::1]:8787/',
      'http://[::ffff:127.0.0.1]:8787/',
      'http://[::ffff:7f00:1]:8787/',
      'http://192.168.1.50:8787/',
      'http://[fd00::42]:8787/',
    ];
    for (const url of localPages) {
      await expect(isCairnPage(url, origins, resolve, own)).resolves.toBe(true);
    }
    expect(resolve).not.toHaveBeenCalled();

    await expect(isCairnPage('http://8.8.8.8:8787/', origins, resolve, own)).resolves.toBe(false);
  });

  it('resolves hostnames via DNS and fails closed when resolution fails', async () => {
    await expect(
      isCairnPage('http://devbox.ts.net:8787/', origins, async () => ['93.184.216.34'], own),
    ).resolves.toBe(false);
    await expect(
      isCairnPage(
        'http://devbox.ts.net:8787/',
        origins,
        async () => ['93.184.216.34', '192.168.1.50'],
        own,
      ),
    ).resolves.toBe(true);
    await expect(
      isCairnPage(
        'http://mapped-wildcard.local:8787/',
        origins,
        async () => ['::ffff:0.0.0.0'],
        own,
      ),
    ).resolves.toBe(true);
    await expect(
      isCairnPage(
        'http://offline.local:8787/',
        origins,
        async () => {
          throw new Error('ENOTFOUND');
        },
        own,
      ),
    ).resolves.toBe(true);

    await expect(
      isCairnPage('http://default-resolver.example:8787/', origins, undefined, own),
    ).resolves.toBe(false);
    expect(lookupMock).toHaveBeenCalledWith('default-resolver.example', {
      all: true,
      verbatim: true,
    });
  });
});

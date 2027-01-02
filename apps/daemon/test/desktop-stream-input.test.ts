import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { spawnMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: spawnMock };
});

import { writeSystemClipboard } from '../src/machine/desktop/desktop-stream-input.js';

interface FakeChild {
  readonly emitter: EventEmitter;
  readonly written: Array<{ data: string; encoding: string }>;
  readonly child: EventEmitter & { stdin: { end: (data: string, encoding: string) => void } };
}

function makeFakeChild(behavior: (emitter: EventEmitter) => void): FakeChild {
  const emitter = new EventEmitter();
  const written: Array<{ data: string; encoding: string }> = [];
  const child = Object.assign(emitter, {
    stdin: {
      end(data: string, encoding: string) {
        written.push({ data, encoding });
        queueMicrotask(() => behavior(emitter));
      },
    },
  });
  return { emitter, written, child };
}

afterEach(() => {
  spawnMock.mockReset();
  vi.restoreAllMocks();
});

describe('writeSystemClipboard', () => {
  it('spawns pbcopy on darwin with UTF-8 locale defaults and preserves existing locale', async () => {
    const first = makeFakeChild((em) => em.emit('exit', 0));
    spawnMock.mockReturnValueOnce(first.child);

    await writeSystemClipboard('hello mac', { platform: 'darwin', env: {} });

    expect(spawnMock).toHaveBeenCalledWith(
      '/usr/bin/pbcopy',
      [],
      expect.objectContaining({
        env: expect.objectContaining({ LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' }),
        stdio: ['pipe', 'ignore', 'ignore'],
      }),
    );
    expect(first.written).toEqual([{ data: 'hello mac', encoding: 'utf8' }]);

    const second = makeFakeChild((em) => em.emit('exit', 0));
    spawnMock.mockReturnValueOnce(second.child);
    await writeSystemClipboard('custom', {
      platform: 'darwin',
      env: { LANG: 'zh_CN.UTF-8', LC_ALL: 'C.UTF-8' },
    });
    expect(spawnMock.mock.calls[1]?.[2]).toMatchObject({
      env: { LANG: 'zh_CN.UTF-8', LC_ALL: 'C.UTF-8' },
    });
  });

  it('rejects on darwin when pbcopy exits non-zero, exits null, or emits error', async () => {
    spawnMock.mockReturnValueOnce(makeFakeChild((em) => em.emit('exit', 2)).child);
    await expect(writeSystemClipboard('fail', { platform: 'darwin', env: {} })).rejects.toThrow(
      'pbcopy exited 2',
    );

    spawnMock.mockReturnValueOnce(makeFakeChild((em) => em.emit('exit', null)).child);
    await expect(
      writeSystemClipboard('null-code', { platform: 'darwin', env: {} }),
    ).rejects.toThrow('pbcopy exited unknown');

    spawnMock.mockReturnValueOnce(
      makeFakeChild((em) => em.emit('error', new Error('spawn failed'))).child,
    );
    await expect(writeSystemClipboard('err', { platform: 'darwin', env: {} })).rejects.toThrow(
      'spawn failed',
    );
  });

  it('uses xsel on linux with explicit display override and stops on success', async () => {
    const xsel = makeFakeChild((em) => em.emit('exit', 0));
    spawnMock.mockReturnValueOnce(xsel.child);

    await writeSystemClipboard('hello linux', {
      platform: 'linux',
      env: { DISPLAY: ':0' },
      display: ':99',
    });

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledWith(
      'xsel',
      ['-b', '-i'],
      expect.objectContaining({
        env: expect.objectContaining({ DISPLAY: ':99' }),
        stdio: ['pipe', 'ignore', 'ignore'],
      }),
    );
    expect(xsel.written).toEqual([{ data: 'hello linux', encoding: 'utf8' }]);
  });

  it('silently falls back from xsel ENOENT to xclip without warning', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const enoent = Object.assign(new Error('spawn xsel ENOENT'), { code: 'ENOENT' });
    const xsel = makeFakeChild((em) => em.emit('error', enoent));
    const xclip = makeFakeChild((em) => em.emit('exit', 0));
    spawnMock.mockReturnValueOnce(xsel.child).mockReturnValueOnce(xclip.child);

    await writeSystemClipboard('fallback', { platform: 'linux', env: {} });

    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(spawnMock.mock.calls[1]?.[0]).toBe('xclip');
    expect(spawnMock.mock.calls[1]?.[1]).toEqual(['-selection', 'clipboard', '-i']);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('warns on non-ENOENT linux helper failures and falls back to xclip', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const xsel = makeFakeChild((em) => em.emit('exit', 1));
    const xclip = makeFakeChild((em) => em.emit('exit', null));
    spawnMock.mockReturnValueOnce(xsel.child).mockReturnValueOnce(xclip.child);

    await writeSystemClipboard('both fail', { platform: 'linux', env: { DISPLAY: ':1' } });

    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenNthCalledWith(
      1,
      '[desktop-stream-input] clipboard write helper failed',
      { cmd: 'xsel', err: 'xsel exited 1' },
    );
    expect(warnSpy).toHaveBeenNthCalledWith(
      2,
      '[desktop-stream-input] clipboard write helper failed',
      { cmd: 'xclip', err: 'xclip exited unknown' },
    );
  });

  it('does nothing on unsupported platforms', async () => {
    await writeSystemClipboard('ignored', { platform: 'win32', env: {} });
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

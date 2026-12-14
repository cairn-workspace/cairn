import { describe, expect, it, vi } from 'vitest';
import {
  hasNonLatin1Chars,
  isBlockedRemoteShortcut,
  isMacViewerPlatform,
  isMetaModifierKey,
  normalizeRemoteClipboardText,
  resolveMetaModifierKeysym,
  resolveRemoteShortcut,
  sendRemoteKeyCombo,
  XK_SUPER_L,
  XK_SUPER_R,
} from '../src/board/desktop-keymap.js';

describe('desktop-keymap (s198)', () => {
  it('detects macOS viewer platforms from navigator metadata', () => {
    expect(isMacViewerPlatform({ platform: 'MacIntel' })).toBe(true);
    expect(isMacViewerPlatform({ userAgentData: { platform: 'macOS' } })).toBe(true);
    expect(
      isMacViewerPlatform({
        platform: 'Linux x86_64',
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
      }),
    ).toBe(false);
    expect(
      isMacViewerPlatform({ platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0)' }),
    ).toBe(false);
  });

  it('blocks Cmd+Tab and Cmd+Q on Mac viewers regardless of target OS', () => {
    expect(
      isBlockedRemoteShortcut(
        { metaKey: true, ctrlKey: false, altKey: false, key: 'Tab', code: 'Tab' },
        true,
      ),
    ).toBe(true);
    expect(
      isBlockedRemoteShortcut(
        { metaKey: true, ctrlKey: false, altKey: false, key: 'q', code: 'KeyQ' },
        true,
      ),
    ).toBe(true);
    expect(
      resolveRemoteShortcut(
        { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: 'Tab', code: 'Tab' },
        { macViewer: true, targetPlatform: 'darwin' },
      ),
    ).toEqual({ kind: 'block' });
    expect(
      resolveRemoteShortcut(
        { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: 'q', code: 'KeyQ' },
        { macViewer: true, targetPlatform: 'linux' },
      ),
    ).toEqual({ kind: 'block' });
  });

  it('maps Mac Cmd+C/V/X/A/Z/Shift+Z/F/S/W/T/L to Ctrl+... on Linux targets', () => {
    const cases: Array<[string, string, boolean, number, boolean]> = [
      ['c', 'KeyC', false, 0x0063, false],
      ['v', 'KeyV', false, 0x0076, true],
      ['x', 'KeyX', false, 0x0078, false],
      ['a', 'KeyA', false, 0x0061, false],
      ['z', 'KeyZ', false, 0x007a, false],
      ['Z', 'KeyZ', true, 0x005a, false],
      ['f', 'KeyF', false, 0x0066, false],
      ['s', 'KeyS', false, 0x0073, false],
      ['w', 'KeyW', false, 0x0077, false],
      ['t', 'KeyT', false, 0x0074, false],
      ['l', 'KeyL', false, 0x006c, false],
    ];
    for (const [key, code, shiftKey, keysym, isPaste] of cases) {
      expect(
        resolveRemoteShortcut(
          { metaKey: true, ctrlKey: false, altKey: false, shiftKey, key, code },
          { macViewer: true, targetPlatform: 'linux' },
        ),
      ).toEqual({
        kind: 'remap',
        modifier: 'ctrl',
        shift: shiftKey,
        keysym,
        code,
        isPaste,
      });
    }
  });

  it('passes Cmd through on Mac -> Mac targets and handles Cmd+V paste sync', () => {
    expect(
      resolveRemoteShortcut(
        { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: 'c', code: 'KeyC' },
        { macViewer: true, targetPlatform: 'darwin' },
      ),
    ).toEqual({ kind: 'passthrough' });

    expect(
      resolveRemoteShortcut(
        { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, key: 'v', code: 'KeyV' },
        { macViewer: true, targetPlatform: 'darwin' },
      ),
    ).toEqual({ kind: 'paste', modifier: 'cmd', keysym: 0x0076, code: 'KeyV' });
  });

  it('keeps Ctrl on Windows/Linux viewers and handles Ctrl+V paste sync', () => {
    expect(
      resolveRemoteShortcut(
        { metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, key: 'c', code: 'KeyC' },
        { macViewer: false, targetPlatform: 'linux' },
      ),
    ).toEqual({ kind: 'passthrough' });

    expect(
      resolveRemoteShortcut(
        { metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, key: 'v', code: 'KeyV' },
        { macViewer: false, targetPlatform: 'linux' },
      ),
    ).toEqual({ kind: 'paste', modifier: 'ctrl', keysym: 0x0076, code: 'KeyV' });
  });

  it('releases Meta/Super and sends full Ctrl+Shift+key down/up sequence via sendKey', () => {
    const sendKey = vi.fn();
    sendRemoteKeyCombo(
      { sendKey },
      { modifier: 'ctrl', shift: true, keysym: 0x005a, code: 'KeyZ' },
    );
    expect(sendKey.mock.calls).toEqual([
      [0xffe7, 'MetaLeft', false],
      [0xffe8, 'MetaRight', false],
      [0xffeb, 'SuperLeft', false],
      [0xffec, 'SuperRight', false],
      [0xffe3, 'ControlLeft', true],
      [0xffe1, 'ShiftLeft', true],
      [0x005a, 'KeyZ', true],
      [0x005a, 'KeyZ', false],
      [0xffe1, 'ShiftLeft', false],
      [0xffe3, 'ControlLeft', false],
    ]);
  });

  it('uses the Command/Super keysym rather than Meta for Mac paste combos', () => {
    const sendKey = vi.fn();
    sendRemoteKeyCombo({ sendKey }, { modifier: 'cmd', keysym: 0x0076, code: 'KeyV' });
    expect(sendKey.mock.calls).toEqual([
      [0xffe7, 'MetaLeft', false],
      [0xffe8, 'MetaRight', false],
      [0xffeb, 'SuperLeft', false],
      [0xffec, 'SuperRight', false],
      [0xffeb, 'SuperLeft', true],
      [0x0076, 'KeyV', true],
      [0x0076, 'KeyV', false],
      [0xffeb, 'SuperLeft', false],
    ]);
  });

  it('detects CJK/non-Latin1 text and decodes UTF-8 bytes from Latin-1 ServerCutText', () => {
    expect(hasNonLatin1Chars('hello')).toBe(false);
    expect(hasNonLatin1Chars('\u4f60\u597d\u4e16\u754c')).toBe(true);

    const utf8Bytes = new TextEncoder().encode('\u4e2d\u6587\u6d4b\u8bd5');
    const latin1 = Array.from(utf8Bytes, (b) => String.fromCharCode(b)).join('');
    expect(normalizeRemoteClipboardText(latin1)).toBe('\u4e2d\u6587\u6d4b\u8bd5');
    expect(normalizeRemoteClipboardText('plain ascii')).toBe('plain ascii');
  });

  it('identifies Meta modifier keys and resolves Super keysyms for Mac->Mac passthrough', () => {
    expect(isMetaModifierKey({ key: 'Meta', code: 'MetaLeft' })).toBe(true);
    expect(isMetaModifierKey({ key: 'Meta', code: 'MetaRight' })).toBe(true);
    expect(isMetaModifierKey({ key: 'Control', code: 'ControlLeft' })).toBe(false);
    expect(resolveMetaModifierKeysym('MetaLeft')).toBe(XK_SUPER_L);
    expect(resolveMetaModifierKeysym('MetaRight')).toBe(XK_SUPER_R);
  });
});

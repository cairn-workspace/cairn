import type { MachineOsPlatform } from '@cairn/shared';

export interface RfbKeySender {
  sendKey: (keysym: number, code: string, down?: boolean) => void;
}

export interface KeyEventLike {
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey?: boolean;
  key: string;
  code: string;
}

export type RemoteShortcutAction =
  | { kind: 'block' }
  | {
      kind: 'remap';
      modifier: 'ctrl';
      shift: boolean;
      keysym: number;
      code: string;
      isPaste: boolean;
    }
  | {
      kind: 'paste';
      modifier: 'cmd' | 'ctrl';
      keysym: number;
      code: string;
    }
  | { kind: 'passthrough' };

export const XK_SHIFT_L = 0xffe1;
export const XK_CONTROL_L = 0xffe3;
export const XK_META_L = 0xffe7;
export const XK_META_R = 0xffe8;
export const XK_SUPER_L = 0xffeb;
export const XK_SUPER_R = 0xffec;

export function isMetaModifierKey(event: Pick<KeyEventLike, 'key' | 'code'>): boolean {
  return event.code === 'MetaLeft' || event.code === 'MetaRight' || event.key === 'Meta';
}

export function resolveMetaModifierKeysym(code: string): number {
  return code === 'MetaRight' ? XK_SUPER_R : XK_SUPER_L;
}

const MAC_TO_LINUX_KEYSYMS: Readonly<
  Record<string, { lower: number; upper?: number; code: string }>
> = {
  a: { lower: 0x0061, code: 'KeyA' },
  c: { lower: 0x0063, code: 'KeyC' },
  f: { lower: 0x0066, code: 'KeyF' },
  l: { lower: 0x006c, code: 'KeyL' },
  s: { lower: 0x0073, code: 'KeyS' },
  t: { lower: 0x0074, code: 'KeyT' },
  v: { lower: 0x0076, code: 'KeyV' },
  w: { lower: 0x0077, code: 'KeyW' },
  x: { lower: 0x0078, code: 'KeyX' },
  z: { lower: 0x007a, upper: 0x005a, code: 'KeyZ' },
};

export function isMacViewerPlatform(
  nav: {
    platform?: string;
    userAgent?: string;
    userAgentData?: { platform?: string };
  } | null = typeof navigator !== 'undefined' ? navigator : null,
): boolean {
  if (nav === null) return false;
  const uaPlatform = nav.userAgentData?.platform;
  if (typeof uaPlatform === 'string' && uaPlatform.length > 0) {
    return /mac/i.test(uaPlatform);
  }
  if (typeof nav.platform === 'string' && nav.platform.length > 0) {
    return /mac/i.test(nav.platform);
  }
  if (typeof nav.userAgent === 'string') {
    return /macintosh|mac os x/i.test(nav.userAgent);
  }
  return false;
}

export function resolveMacTargetShortcut(
  event: KeyEventLike,
): { keysym: number; code: string; shift: boolean; isPaste: boolean } | null {
  if (!event.metaKey || event.ctrlKey || event.altKey) return null;
  const lowerKey = event.key.toLowerCase();
  const entry = MAC_TO_LINUX_KEYSYMS[lowerKey];
  if (entry === undefined) return null;
  const shift = Boolean(event.shiftKey);
  if (shift && entry.upper === undefined) return null;
  return {
    keysym: shift && entry.upper !== undefined ? entry.upper : entry.lower,
    code: entry.code,
    shift,
    isPaste: lowerKey === 'v' && !shift,
  };
}

export function isBlockedRemoteShortcut(event: KeyEventLike, macViewer: boolean): boolean {
  if (!macViewer || !event.metaKey || event.ctrlKey || event.altKey) return false;
  if (event.code === 'Tab' || event.key === 'Tab') return true;
  if (event.code === 'KeyQ' || event.key.toLowerCase() === 'q') return true;
  return false;
}

export function isCopyOrCutShortcut(event: KeyEventLike, macViewer: boolean): boolean {
  if (event.altKey || event.shiftKey) return false;
  const lowerKey = event.key.toLowerCase();
  const isCopyKey =
    lowerKey === 'c' || lowerKey === 'x' || event.code === 'KeyC' || event.code === 'KeyX';
  if (!isCopyKey) return false;
  return macViewer ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

export function resolveRemoteShortcut(
  event: KeyEventLike,
  options: { macViewer: boolean; targetPlatform?: MachineOsPlatform },
): RemoteShortcutAction {
  const { macViewer, targetPlatform = 'linux' } = options;
  if (isBlockedRemoteShortcut(event, macViewer)) {
    return { kind: 'block' };
  }

  const lowerKey = event.key.toLowerCase();
  const shift = Boolean(event.shiftKey);

  if (macViewer && targetPlatform !== 'darwin') {
    if (event.metaKey && !event.ctrlKey && !event.altKey) {
      const entry = MAC_TO_LINUX_KEYSYMS[lowerKey];
      if (entry !== undefined && (!shift || entry.upper !== undefined)) {
        const keysym = shift && entry.upper !== undefined ? entry.upper : entry.lower;
        return {
          kind: 'remap',
          modifier: 'ctrl',
          shift,
          keysym,
          code: entry.code,
          isPaste: lowerKey === 'v' && !shift,
        };
      }
    }
    return { kind: 'passthrough' };
  }

  if (macViewer && targetPlatform === 'darwin') {
    if (
      event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !shift &&
      (lowerKey === 'v' || event.code === 'KeyV')
    ) {
      return { kind: 'paste', modifier: 'cmd', keysym: 0x0076, code: 'KeyV' };
    }
    return { kind: 'passthrough' };
  }

  if (!macViewer && event.ctrlKey && !event.metaKey && !event.altKey && !shift) {
    if (lowerKey === 'v' || event.code === 'KeyV') {
      return { kind: 'paste', modifier: 'ctrl', keysym: 0x0076, code: 'KeyV' };
    }
  }

  return { kind: 'passthrough' };
}

export function releaseRemoteModifiers(rfb: RfbKeySender): void {
  rfb.sendKey(XK_META_L, 'MetaLeft', false);
  rfb.sendKey(XK_META_R, 'MetaRight', false);
  rfb.sendKey(XK_SUPER_L, 'SuperLeft', false);
  rfb.sendKey(XK_SUPER_R, 'SuperRight', false);
}

export function sendRemoteKeyCombo(
  rfb: RfbKeySender,
  combo: { modifier: 'ctrl' | 'cmd'; shift?: boolean; keysym: number; code: string },
): void {
  if (combo.modifier === 'ctrl') {
    releaseRemoteModifiers(rfb);
    rfb.sendKey(XK_CONTROL_L, 'ControlLeft', true);
    if (combo.shift) rfb.sendKey(XK_SHIFT_L, 'ShiftLeft', true);
    rfb.sendKey(combo.keysym, combo.code, true);
    rfb.sendKey(combo.keysym, combo.code, false);
    if (combo.shift) rfb.sendKey(XK_SHIFT_L, 'ShiftLeft', false);
    rfb.sendKey(XK_CONTROL_L, 'ControlLeft', false);
    return;
  }

  releaseRemoteModifiers(rfb);
  rfb.sendKey(XK_SUPER_L, 'SuperLeft', true);
  if (combo.shift) rfb.sendKey(XK_SHIFT_L, 'ShiftLeft', true);
  rfb.sendKey(combo.keysym, combo.code, true);
  rfb.sendKey(combo.keysym, combo.code, false);
  if (combo.shift) rfb.sendKey(XK_SHIFT_L, 'ShiftLeft', false);
  rfb.sendKey(XK_SUPER_L, 'SuperLeft', false);
}

export function hasNonLatin1Chars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0xff) return true;
  }
  return false;
}

export function normalizeRemoteClipboardText(raw: string): string {
  if (raw.length === 0) return raw;
  let hasHighByte = false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code > 0xff) return raw;
    if (code >= 0x80) hasHighByte = true;
  }
  if (!hasHighByte) return raw;
  try {
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) {
      bytes[i] = raw.charCodeAt(i);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return raw;
  }
}

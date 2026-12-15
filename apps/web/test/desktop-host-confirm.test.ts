import { describe, expect, it } from 'vitest';
import type { DesktopHostStatus } from '../src/desktop-shell.js';
import { EN } from '../src/i18n/en.js';
import { type TFunc, translate } from '../src/i18n/translate.js';
import { hostChangeCopy } from '../src/resources/desktop-host-confirm.js';
import { hostChangeTargets, hostOriginOf } from '../src/resources/host-change-dialog.js';

const zh: TFunc = (key, vars) => translate('zh', EN, key, vars);
const en: TFunc = (key, vars) => translate('en', EN, key, vars);

const status = (activeId: string): DesktopHostStatus => ({
  activeId,
  connections: [
    { id: 'local', kind: 'local', name: 'Local', url: null },
    { id: 'mini', kind: 'remote', name: 'Mac mini', url: 'http://100.64.0.9:8787' },
    { id: 'ian', kind: 'remote', name: 'Cairn 最新界面', url: 'http://100.106.216.59:5174' },
  ],
  residentSupported: false,
  residentInstalled: false,
  attachedToResident: false,
});

describe('the 更换主机 dialog', () => {
  it('says the app restarts on the chosen host and nothing moves, with one 更换 action', () => {
    const copy = hostChangeCopy(zh);
    expect(copy.title).toBe('更换主机');
    expect(copy.note).toContain('项目和对话留在各自的主机上');
    expect(copy.confirmLabel).toBe('更换');
    expect(hostChangeCopy(en).confirmLabel).toBe('Change');
  });

  it('offers every other saved host and a new address from any active host (local or remote)', () => {
    const fromLocal = hostChangeTargets(status('local'));
    expect(fromLocal.saved.map((conn) => conn.id)).toEqual(['mini', 'ian']);
    expect(fromLocal.canAdd).toBe(true);

    const fromRemote = hostChangeTargets(status('ian'));
    expect(fromRemote.saved.map((conn) => conn.id)).toEqual(['local', 'mini']);
    expect(fromRemote.canAdd).toBe(true);

    for (const active of ['local', 'mini', 'ian'] as const) {
      const targets = hostChangeTargets(status(active));
      expect(targets.saved.map((conn) => conn.id)).not.toContain(active);
      expect(targets.saved).toHaveLength(2);
      expect(targets.canAdd).toBe(true);
    }
  });

  it('shows a host address as its origin, never a path, fragment or pairing code', () => {
    expect(
      hostOriginOf('http://100.106.216.59:5174/app#pair=8YyQ9lD8H-qvtgTYbJbi923G9McYE6_E&env=1e6b'),
    ).toBe('http://100.106.216.59:5174');
    expect(hostOriginOf(null)).toBeNull();
  });
});

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import {
  MachineIcon,
  MachineIdentityContext,
  MachineName,
  machinePlatformLabel,
  type NamedMachine,
} from '../src/components/machine-label.js';

function render(capabilities: NamedMachine['capabilities']): string {
  return renderToStaticMarkup(createElement(MachineName, { machine: { displayName: 'runner', capabilities } }));
}

describe('machine OS identity', () => {
  test.each([
    ['darwin', 'arch', 'macOS'],
    ['windows', 'ubuntu', 'Windows'],
    ['linux', 'arch', 'Arch Linux'],
    ['linux', 'ubuntu', 'Ubuntu'],
    ['linux', 'debian', 'Debian'],
    ['linux', 'manjaro', 'Manjaro'],
    ['linux', 'unknown-derivative', 'Linux'],
    ['linux', 'Arch', 'Linux'],
    ['linux', 'constructor', 'Linux'],
    ['linux', undefined, 'Linux'],
  ] as const)('renders %s / %s as %s', (osPlatform, osDistribution, label) => {
    const html = render({ osPlatform, osDistribution });
    expect(html).toContain(`data-slot="machine-os-icon" aria-hidden="true" title="${label}"`);
    expect(html).not.toContain('aria-label=');
    expect(html).toContain('runner');
  });

  test('Arch and Ubuntu have different marks; unknown OS never borrows a Linux mark', () => {
    const arch = render({ osPlatform: 'linux', osDistribution: 'arch' });
    const ubuntu = render({ osPlatform: 'linux', osDistribution: 'ubuntu' });
    expect(arch.match(/<path d="([^"]+)"/)?.[1]).not.toBe(ubuntu.match(/<path d="([^"]+)"/)?.[1]);
    expect(render({ osPlatform: 'other', osDistribution: 'arch' })).toContain('aria-hidden="true"');
    expect(render(undefined)).not.toContain('aria-label=');
  });

  test('the row names the distro and the arch for every platform it maps', () => {
    expect(
      machinePlatformLabel({
        capabilities: { osPlatform: 'linux', osDistribution: 'debian', arch: 'x64' },
      }),
    ).toBe('Debian · x64');
    expect(
      machinePlatformLabel({
        capabilities: { osPlatform: 'linux', osDistribution: 'debian', arch: 'arm64' },
      }),
    ).toBe('Debian · arm64');
    expect(machinePlatformLabel({ capabilities: { osPlatform: 'darwin', arch: 'arm64' } })).toBe(
      'macOS · arm64',
    );
    expect(machinePlatformLabel({ capabilities: { osPlatform: 'windows', arch: 'x64' } })).toBe(
      'Windows · x64',
    );
    expect(machinePlatformLabel({ capabilities: { osPlatform: 'linux' } })).toBe('Linux');
    expect(machinePlatformLabel({ capabilities: {} })).toBeNull();
  });

  test('duplicate-name suffixes survive the leading mark and plain-text names stay escaped', () => {
    const machine: NamedMachine = { id: 'machine-one1234', displayName: 'Arch <runner>', capabilities: { osPlatform: 'linux' } };
    const html = renderToStaticMarkup(createElement(MachineName, { machine, all: [machine, { id: 'other-5678', displayName: machine.displayName }] }));
    expect(html).toContain('Arch &lt;runner&gt;');
    expect(html).toContain('#1234');
    expect(html).toContain('title="Linux"');
  });

  test('id-only references resolve current metadata, never guess by name or replace explicit metadata', () => {
    const machines: NamedMachine[] = [{ id: 'arch-1', displayName: 'runner', capabilities: { osPlatform: 'linux', osDistribution: 'arch' } }];
    for (const [machine, expected] of [
      [{ id: 'arch-1', displayName: 'previous-name' }, 'Arch Linux'],
      [{ id: 'other-id', displayName: 'runner' }, null],
      [{ displayName: 'runner' }, null],
      [{ id: 'arch-1', displayName: 'runner', capabilities: { osPlatform: 'linux', osDistribution: 'ubuntu' } }, 'Ubuntu'],
    ] as const) {
      const html = renderToStaticMarkup(createElement(MachineIdentityContext.Provider, { value: machines, children: createElement(MachineName, { machine }) }));
      if (expected === null) expect(html).not.toContain('title=');
      else expect(html).toContain(`title="${expected}"`);
    }
  });

  test('renders 3B frosted plate with mask-cut presence dot reflecting online state and context lookup', () => {
    const onlineHtml = renderToStaticMarkup(
      createElement(MachineIcon, {
        machine: { displayName: 'mac-mini', capabilities: { osPlatform: 'darwin' }, online: true },
      }),
    );
    expect(onlineHtml).toContain('machine-plate-bg');
    expect(onlineHtml).toContain('data-slot="machine-presence-dot"');
    expect(onlineHtml).toContain('data-online="true"');
    expect(onlineHtml).toContain('<mask');
    expect(onlineHtml).toContain('fill="var(--mask-cut)"');

    const offlineHtml = renderToStaticMarkup(
      createElement(MachineIcon, {
        machine: { displayName: 'ubuntu-box', capabilities: { osPlatform: 'linux', osDistribution: 'ubuntu' }, online: false },
      }),
    );
    expect(offlineHtml).toContain('data-online="false"');

    const resolvedOnlineHtml = renderToStaticMarkup(
      createElement(MachineIdentityContext.Provider, {
        value: [
          {
            id: 'm-1',
            displayName: 'mini',
            capabilities: { osPlatform: 'darwin' },
            online: true,
          },
        ],
        children: createElement(MachineName, { machine: { id: 'm-1', displayName: 'mini' } }),
      }),
    );
    expect(resolvedOnlineHtml).toContain('data-online="true"');
  });
});

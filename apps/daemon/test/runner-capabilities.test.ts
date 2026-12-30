import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createDisabledDesktopController } from '../src/inventory/capabilities/disabled-desktop.js';
import { createRunnerCapabilityRegistry } from '../src/inventory/capabilities/toggles.js';
import { resolveDesktopHostPaths } from '../src/machine/desktop-host/paths.js';
import { startDesktopHostServer } from '../src/machine/desktop-host/service.js';
import { agentReachEnabled, webToolsPathEntries } from '../src/machine/web-tools.js';

const tempDirs: string[] = [];
const disposables: Array<() => Promise<void> | void> = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-cap-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('runner optional capability toggles and lazy loading (#6833)', () => {
  test('defaults all optional capabilities enabled, persists patches, and recovers from corrupt file', () => {
    const home = makeTempHome();
    const reg = createRunnerCapabilityRegistry({ home });
    expect(reg.getToggles()).toEqual({ cua: true, voice: true, webFetch: true });

    const updated = reg.setToggles({ voice: false, webFetch: false });
    expect(updated.toggles).toEqual({ cua: true, voice: false, webFetch: false });
    expect(updated.updatedAt).not.toBeNull();

    const reloaded = createRunnerCapabilityRegistry({ home });
    expect(reloaded.getToggles()).toEqual({ cua: true, voice: false, webFetch: false });

    writeFileSync(join(home, 'capabilities.json'), '{not-valid-json', 'utf8');
    const recovered = createRunnerCapabilityRegistry({ home });
    expect(recovered.getToggles()).toEqual({ cua: true, voice: true, webFetch: true });
  });

  test('loadIfEnabled skips loader when disabled and records loaded capabilities when enabled', async () => {
    const home = makeTempHome();
    const reg = createRunnerCapabilityRegistry({ home });
    reg.setToggles({ cua: false, voice: true });

    const cuaLoader = vi.fn(async () => ({ kind: 'cua' }));
    const voiceLoader = vi.fn(async () => ({ kind: 'voice' }));

    expect(await reg.loadIfEnabled('cua', cuaLoader)).toBeNull();
    expect(cuaLoader).not.toHaveBeenCalled();

    expect(await reg.loadIfEnabled('voice', voiceLoader)).toEqual({ kind: 'voice' });
    expect(voiceLoader).toHaveBeenCalledTimes(1);
    expect(reg.snapshot().loaded).toEqual(['voice']);
  });

  test('webFetch toggle gates agentReachEnabled and webToolsPathEntries', () => {
    const home = makeTempHome();
    writeFileSync(join(home, 'agent-reach.enabled'), 'enabled\n', 'utf8');
    expect(agentReachEnabled(home)).toBe(true);
    expect(webToolsPathEntries(home).length).toBeGreaterThan(0);

    const reg = createRunnerCapabilityRegistry({ home });
    reg.setToggles({ webFetch: false });

    expect(agentReachEnabled(home)).toBe(false);
    expect(webToolsPathEntries(home)).toEqual([]);
  });

  test('disabled desktop controller reports ready=false and rejects screen connections', async () => {
    const ctrl = createDisabledDesktopController();
    expect(ctrl.current().ready).toBe(false);
    expect((await ctrl.refresh()).ready).toBe(false);
    expect(ctrl.resolveToolDriver().binary).toBeNull();
    await expect(
      ctrl.connectScreen({ kind: 'view', signal: new AbortController().signal }),
    ).rejects.toThrow(/disabled/i);
    await ctrl.close();
  });

  test('desktop-host exposes GET and PATCH /host/capabilities', async () => {
    const home = makeTempHome();
    const paths = resolveDesktopHostPaths({ home, platform: 'linux' });
    const handle = await startDesktopHostServer({ paths, autoBoot: false, localOnly: true });
    disposables.push(() => handle.close());

    const headers = {
      authorization: `Bearer ${handle.token}`,
      'content-type': 'application/json',
    };

    const getRes = await fetch(`${handle.url}/host/capabilities`, { headers });
    expect(getRes.status).toBe(200);
    const initial = (await getRes.json()) as {
      toggles: { cua: boolean; voice: boolean; webFetch: boolean };
    };
    expect(initial.toggles).toEqual({ cua: true, voice: true, webFetch: true });

    const patchRes = await fetch(`${handle.url}/host/capabilities`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ cua: false, voice: false }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      toggles: { cua: boolean; voice: boolean; webFetch: boolean };
    };
    expect(patched.toggles).toEqual({ cua: false, voice: false, webFetch: true });

    const badRes = await fetch(`${handle.url}/host/capabilities`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ unknownKey: true }),
    });
    expect(badRes.status).toBe(400);
  });
});

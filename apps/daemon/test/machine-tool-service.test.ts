import { AGENT_BROWSER_OWNER_CONTROL_REFUSED } from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import type { AgentBrowserInstall } from '../src/browser/agent-browser.js';
import { createMachineToolService } from '../src/machine-tools/service.js';

const install: AgentBrowserInstall = {
  binary: '/tools/agent-browser',
  chrome: '/tools/chrome',
  profilesRoot: '/profiles',
};

function serviceOf(overrides: Partial<Parameters<typeof createMachineToolService>[0]> = {}) {
  const run = vi.fn(async () => ({ text: 'browser result' }));
  const service = createMachineToolService({
    serverUrl: 'https://cairn.example',
    profilesRoot: '/profiles',
    resolveInstall: () => ({ install, unavailableReason: null }),
    run,
    ...overrides,
  });
  return { service, run };
}

describe('machine tool service', () => {
  test('lists browser tools ready only when both agent-browser and Chrome resolve', () => {
    const ready = serviceOf().service.list();
    expect(ready.map((tool) => [tool.name, tool.ready])).toEqual([
      ['browser_navigate', true],
      ['browser_snapshot', true],
      ['browser_act', true],
    ]);
    const snapshot = ready.find((tool) => tool.name === 'browser_snapshot');
    expect(snapshot?.inputSchema).not.toHaveProperty('properties.screenshot');

    for (const resolution of [
      { install: null, unavailableReason: 'agent-browser is not installed on this computer' },
      { install: null, unavailableReason: 'Chrome is not installed on this computer' },
    ]) {
      const tools = serviceOf({ resolveInstall: () => resolution }).service.list();
      expect(tools).toHaveLength(3);
      for (const tool of tools) {
        expect(tool.ready).toBe(false);
        expect(tool.unavailableReason).toBe(resolution.unavailableReason);
      }
    }
  });

  test('call returns the browser text through the injected runner with the scope-derived session', async () => {
    const { service, run } = serviceOf();
    const outcome = await service.call(
      'browser_navigate',
      { url: 'https://example.com' },
      { scopeKey: 'browser:chief-u-team', signal: new AbortController().signal },
    );
    expect(outcome).toEqual({ ok: true, text: 'browser result' });
    expect(run).toHaveBeenCalledWith(
      'browser_navigate',
      { url: 'https://example.com' },
      expect.objectContaining({
        install,
        session: 'chief:chief-u-team',
        cairnOrigins: ['https://cairn.example'],
      }),
    );
  });

  test('a not-ready tool refuses as tool_not_ready without invoking the browser', async () => {
    const { service, run } = serviceOf({
      resolveInstall: () => ({
        install: null,
        unavailableReason: 'Chrome is not installed on this computer',
      }),
    });
    await expect(
      service.call(
        'browser_navigate',
        { url: 'https://example.com' },
        {
          scopeKey: 'browser:chief-u-team',
          signal: new AbortController().signal,
        },
      ),
    ).resolves.toEqual({
      ok: false,
      reason: 'tool_not_ready',
      message: 'Chrome is not installed on this computer',
    });
    expect(run).not.toHaveBeenCalled();
  });

  test('owner control refuses before any browser work and never queues behind it', async () => {
    const { service, run } = serviceOf();
    service.setOwnerControlProbe(() => true);
    const outcome = await service.call(
      'browser_snapshot',
      {},
      { scopeKey: 'browser:chief-u-team', signal: new AbortController().signal },
    );
    expect(outcome).toEqual({
      ok: false,
      reason: 'owner_holds_control',
      message: AGENT_BROWSER_OWNER_CONTROL_REFUSED,
    });
    expect(run).not.toHaveBeenCalled();
  });

  test('hostTools exposes only ready tools and converts a tool failure into an Error', async () => {
    const ready = serviceOf().service.hostTools({
      scopeKey: 'browser:worker-session-1',
      signal: new AbortController().signal,
    });
    expect(ready.map((tool) => tool.name)).toEqual([
      'browser_navigate',
      'browser_snapshot',
      'browser_act',
    ]);
    await expect(ready[0]?.invoke({ url: 'https://example.com' })).resolves.toBe('browser result');

    const failing = serviceOf({
      run: vi.fn(async () => {
        throw new Error('browser exploded');
      }),
    }).service.hostTools({
      scopeKey: 'browser:worker-session-1',
      signal: new AbortController().signal,
    });
    await expect(failing[0]?.invoke({ url: 'https://example.com' })).rejects.toThrow(
      'browser exploded',
    );

    const unready = serviceOf({
      resolveInstall: () => ({
        install: null,
        unavailableReason: 'agent-browser is not installed on this computer',
      }),
    }).service.hostTools({
      scopeKey: 'browser:worker-session-1',
      signal: new AbortController().signal,
    });
    expect(unready).toEqual([]);
  });
});

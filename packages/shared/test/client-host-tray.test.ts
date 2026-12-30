import { describe, expect, test } from 'vitest';
import type { SidecarLifecycleManager, SidecarSnapshot } from '../src/node/client-host/sidecar.js';
import {
  classifyPublishedCheck,
  createTrayController,
  deriveTrayRunnerState,
  deriveTrayRunnerStateFromSidecar,
  runnerCheckState,
  trayLabels,
} from '../src/node/client-host/tray.js';
import type { DesktopTrayState } from '../src/protocol/desktop-shell.js';

describe('client-host tray controller', () => {
  test('derives runner state and check item state matching desktop shell transitions', () => {
    expect(
      deriveTrayRunnerState({
        hasRunner: true,
        runnerStarting: false,
        hasServer: true,
        hasBootError: false,
        runnerDisabledByUser: false,
        local: true,
      }),
    ).toBe('on');
    expect(
      deriveTrayRunnerState({
        hasRunner: false,
        runnerStarting: true,
        hasServer: true,
        hasBootError: false,
        runnerDisabledByUser: false,
        local: true,
      }),
    ).toBe('starting');
    expect(
      deriveTrayRunnerState({
        hasRunner: false,
        runnerStarting: false,
        hasServer: true,
        hasBootError: true,
        runnerDisabledByUser: false,
        local: true,
      }),
    ).toBe('failed');
    expect(
      deriveTrayRunnerState({
        hasRunner: false,
        runnerStarting: false,
        hasServer: true,
        hasBootError: false,
        runnerDisabledByUser: true,
        local: true,
      }),
    ).toBe('off');
    expect(
      deriveTrayRunnerState({
        hasRunner: false,
        runnerStarting: false,
        hasServer: true,
        hasBootError: false,
        runnerDisabledByUser: false,
        local: true,
      }),
    ).toBe('served');
    expect(
      deriveTrayRunnerState({
        hasRunner: false,
        runnerStarting: false,
        hasServer: false,
        hasBootError: false,
        runnerDisabledByUser: false,
        local: false,
      }),
    ).toBe('off');

    expect(runnerCheckState('on')).toEqual({ checked: true, enabled: true });
    expect(runnerCheckState('starting')).toEqual({ checked: true, enabled: false });
    expect(runnerCheckState('served')).toEqual({ checked: false, enabled: false });
    expect(runnerCheckState('off')).toEqual({ checked: false, enabled: true });
    expect(runnerCheckState('failed')).toEqual({ checked: false, enabled: true });
  });

  test('classifies published check ids and builds localized tray labels', () => {
    expect(classifyPublishedCheck('keep-awake')).toEqual({ kind: 'legacy-keep-awake' });
    expect(classifyPublishedCheck('keep-awake-screen-on')).toEqual({
      kind: 'keep-awake-mode',
      mode: 'screen-on',
    });
    expect(classifyPublishedCheck('keep-awake-awake')).toEqual({
      kind: 'keep-awake-mode',
      mode: 'screen-on',
    });
    expect(classifyPublishedCheck('keep-awake-system')).toEqual({
      kind: 'keep-awake-mode',
      mode: 'system',
    });
    expect(classifyPublishedCheck('keep-awake-lid-closed')).toEqual({
      kind: 'keep-awake-mode',
      mode: 'lid-closed',
    });
    expect(classifyPublishedCheck('runner')).toEqual({ kind: 'runner' });
    expect(classifyPublishedCheck('custom-item')).toEqual({ kind: 'other' });

    expect(trayLabels('zh', { local: true, name: null })).toEqual({
      open: '打开 Cairn',
      host: '主机：本机',
      changeHost: '更换主机…',
      stayAwake: '保持唤醒',
      quit: '退出 Cairn',
    });
    expect(trayLabels('en', { local: false, name: 'devbox.ts.net' }).host).toBe(
      'Host: devbox.ts.net',
    );
  });

  test('emits optimistic transition and settles on setRunnerEnabled success', async () => {
    const observed: DesktopTrayState[] = [];
    const requested: boolean[] = [];
    const controller = createTrayController({
      initialRunner: 'off',
      setRunnerEnabled: async (enabled) => {
        requested.push(enabled);
        return enabled;
      },
    });

    const unsub = controller.subscribe((state) => observed.push(state));
    const active = await controller.setRunnerEnabled(true);
    expect(active).toBe(true);
    expect(requested).toEqual([true]);
    expect(controller.getState().runner).toBe('on');
    expect(observed.map((s) => s.runner)).toEqual(['starting', 'on']);

    const stopped = await controller.setRunnerEnabled();
    expect(stopped).toBe(false);
    expect(requested).toEqual([true, false]);
    expect(controller.getState().runner).toBe('off');
    expect(observed.map((s) => s.runner)).toEqual(['starting', 'on', 'off']);
    unsub();
  });

  test('rolls back tray runner state and notifies subscribers when setRunnerEnabled API errors', async () => {
    const observed: DesktopTrayState[] = [];
    const controller = createTrayController({
      initialRunner: 'off',
      setRunnerEnabled: async () => {
        throw new Error('server unreachable');
      },
    });

    controller.subscribe((state) => observed.push(state));
    await expect(controller.setRunnerEnabled(true)).rejects.toThrow('server unreachable');

    expect(controller.getState().runner).toBe('off');
    expect(observed.map((s) => s.runner)).toEqual(['starting', 'off']);
  });

  test('rolls back from on to on when disabling runner fails', async () => {
    const observed: DesktopTrayState[] = [];
    const controller = createTrayController({
      initialRunner: 'on',
      setRunnerEnabled: async () => {
        throw new Error('503 service unavailable');
      },
    });

    controller.subscribe((state) => observed.push(state));
    await expect(controller.setRunnerEnabled(false)).rejects.toThrow('503 service unavailable');

    expect(controller.getState().runner).toBe('on');
    expect(observed.map((s) => s.runner)).toEqual(['off', 'on']);
  });

  test('validates published menus via parseNativeTrayMenu and dispatches row routes', () => {
    const controller = createTrayController();
    const published = controller.publishMenu({
      label: 'Cairn',
      items: [
        {
          kind: 'row',
          id: 'session-1',
          title: 'Session 1',
          open: { kind: 'path', path: '/app/sessions/1' },
        },
        {
          kind: 'switch',
          id: 'runner',
          title: 'Local Runner',
          on: false,
          enabled: true,
        },
      ],
    });
    expect(published.ok).toBe(true);

    const actions: Array<{ id: string; route: string | null }> = [];
    controller.onAction((action) => actions.push(action));
    expect(controller.triggerAction('session-1')).toEqual({
      id: 'session-1',
      route: '/app/sessions/1',
    });
    expect(actions).toEqual([{ id: 'session-1', route: '/app/sessions/1' }]);
  });

  test('derives served only when local and server are both true and maps sidecar snapshot fields', () => {
    expect(
      deriveTrayRunnerState({
        hasRunner: false,
        runnerStarting: false,
        hasServer: true,
        hasBootError: false,
        runnerDisabledByUser: false,
        local: false,
      }),
    ).toBe('off');
    expect(
      deriveTrayRunnerState({
        hasRunner: false,
        runnerStarting: false,
        hasServer: false,
        hasBootError: false,
        runnerDisabledByUser: false,
        local: true,
      }),
    ).toBe('off');

    const baseSnapshot: SidecarSnapshot = {
      status: 'running',
      origin: 'http://127.0.0.1:8787',
      serverPid: null,
      runnerPid: null,
      externalRunnerPid: null,
      runnerStarting: false,
      runnerDisabledByUser: false,
      lastBootError: null,
      attemptCount: 1,
    };
    expect(deriveTrayRunnerStateFromSidecar({ ...baseSnapshot, runnerPid: 1001 }, true)).toBe('on');
    expect(deriveTrayRunnerStateFromSidecar({ ...baseSnapshot, serverPid: 2002 }, true)).toBe(
      'served',
    );
    expect(
      deriveTrayRunnerStateFromSidecar(
        {
          ...baseSnapshot,
          lastBootError: { message: 'boot failed', activeId: 'local', hostUrl: null },
        },
        true,
      ),
    ).toBe('failed');
    expect(deriveTrayRunnerStateFromSidecar(baseSnapshot, true)).toBe('off');
  });

  test('defaults to local host and lidClosedAvailable=false when omitted', () => {
    const snapshot: SidecarSnapshot = {
      status: 'running',
      origin: 'http://127.0.0.1:8787',
      serverPid: 4242,
      runnerPid: null,
      externalRunnerPid: null,
      runnerStarting: false,
      runnerDisabledByUser: false,
      lastBootError: null,
      attemptCount: 1,
    };
    const fakeSidecar: SidecarLifecycleManager = {
      getState: () => snapshot,
      getAuthToken: () => null,
      runnerInFlightCount: () => 0,
      getBootError: () => null,
      recordBootError: () => {},
      clearBootError: () => {},
      subscribe: () => () => {},
      startLocal: async () => 'http://127.0.0.1:8787',
      startLocalRunner: async () => false,
      startRemoteRunner: async () => false,
      setRunnerEnabled: async () => false,
      retryBoot: async () => 'http://127.0.0.1:8787',
      reapOrphans: async () => [],
      shutdownAll: async () => {},
    };
    const controller = createTrayController({ sidecar: fakeSidecar });
    expect(controller.getState().runner).toBe('served');
    expect(controller.getState().lidClosedAvailable).toBe(false);
  });
});

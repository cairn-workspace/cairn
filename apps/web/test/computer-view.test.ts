import { describe, expect, it } from 'vitest';
import { desktopSetupState } from '../src/board/desktop-setup.js';
import {
  browserDeepLinkTarget,
  canShowBrowserView,
  clearComputerViewPick,
  defaultComputerView,
  nextComputerSelectParams,
  prewarmDesktopIds,
  readComputerViewPicks,
  resolveComputerView,
  saveComputerViewPick,
  streamableDesktopMachineIds,
} from '../src/board/machines-panel.js';

describe('opening the 电脑 pane', () => {
  it('warms only the desktops their runner reports ready, so no screen request is refused', () => {
    const machines = [
      { id: 'm-ready', displayName: 'ready', registeredName: 'ready', online: true, capabilities: { mcpServers: [], skills: [], desktop: { ready: true } } },
      {
        id: 'm-setup',
        displayName: 'setup', registeredName: 'setup',
        online: true,
        capabilities: { mcpServers: [], skills: [], desktop: { ready: false, reason: 'needs-permission' } },
      },
      { id: 'm-old', displayName: 'old', registeredName: 'old', online: true, capabilities: { mcpServers: [], skills: [] } },
    ] as Parameters<typeof streamableDesktopMachineIds>[0];
    const desktop = (id: string, machineId: string) => ({
      id,
      kind: 'desktop',
      state: 'running',
      machine: { id: machineId, online: true },
    });
    expect(
      prewarmDesktopIds(
        [desktop('c-ready', 'm-ready'), desktop('c-setup', 'm-setup'), desktop('c-old', 'm-old')],
        streamableDesktopMachineIds(machines),
      ),
    ).toEqual(['c-ready']);
  });
});

describe('computer panel default and resolved view', () => {
  it('defaults this computer to browser and remote runners to desktop when desktop needs no setup', () => {
    expect(defaultComputerView({ desktopState: 'live', isHere: true })).toBe('browser');
    expect(defaultComputerView({ desktopState: 'connecting', isHere: true })).toBe('browser');
    expect(defaultComputerView({ desktopState: 'not-streamed', isHere: true })).toBe('browser');

    expect(defaultComputerView({ desktopState: 'live', isHere: false })).toBe('desktop');
    expect(defaultComputerView({ desktopState: 'connecting', isHere: false })).toBe('desktop');
    expect(defaultComputerView({ desktopState: 'not-streamed', isHere: false })).toBe('desktop');
  });

  it('keeps desktop setup states visible on desktop first', () => {
    expect(defaultComputerView({ desktopState: 'needs-permission', isHere: true })).toBe('desktop');
    expect(defaultComputerView({ desktopState: 'not-installed', isHere: true })).toBe('desktop');
    expect(defaultComputerView({ desktopState: 'needs-permission', isHere: false })).toBe(
      'desktop',
    );
    expect(
      desktopSetupState({
        ready: false,
        reason: 'screen-sharing-off',
        detail: 'macOS Screen Sharing (127.0.0.1:5900) unavailable',
      }),
    ).toBe('screen-sharing-off');
    expect(defaultComputerView({ desktopState: 'screen-sharing-off', isHere: true })).toBe(
      'desktop',
    );
  });

  it('shows the view switch on this online computer and on remote runners with an active browser', () => {
    expect(canShowBrowserView({ online: true, isHere: true, hasBrowser: false })).toBe(true);
    expect(canShowBrowserView({ online: true, isHere: true, hasBrowser: true })).toBe(true);
    expect(canShowBrowserView({ online: true, isHere: false, hasBrowser: true })).toBe(true);
    expect(canShowBrowserView({ online: true, isHere: false, hasBrowser: false })).toBe(false);
    expect(canShowBrowserView({ online: false, isHere: true, hasBrowser: false })).toBe(false);
    expect(canShowBrowserView({ online: false, isHere: false, hasBrowser: true })).toBe(false);
  });

  it('resolves per-machine preferences, browser deep links, and bidirectional switches', () => {
    expect(
      resolveComputerView({
        online: true,
        desktopState: 'live',
        isHere: true,
        hasBrowser: false,
        pickedView: undefined,
        browserAsked: false,
      }),
    ).toBe('browser');

    expect(
      resolveComputerView({
        online: true,
        desktopState: 'live',
        isHere: true,
        hasBrowser: false,
        pickedView: 'desktop',
        browserAsked: false,
      }),
    ).toBe('desktop');

    expect(
      resolveComputerView({
        online: true,
        desktopState: 'live',
        isHere: false,
        hasBrowser: true,
        pickedView: undefined,
        browserAsked: false,
      }),
    ).toBe('desktop');

    expect(
      resolveComputerView({
        online: true,
        desktopState: 'live',
        isHere: false,
        hasBrowser: true,
        pickedView: 'browser',
        browserAsked: false,
      }),
    ).toBe('browser');

    expect(
      resolveComputerView({
        online: true,
        desktopState: 'live',
        isHere: false,
        hasBrowser: true,
        pickedView: undefined,
        browserAsked: true,
      }),
    ).toBe('browser');

    expect(
      resolveComputerView({
        online: true,
        desktopState: 'live',
        isHere: false,
        hasBrowser: true,
        pickedView: 'desktop',
        browserAsked: true,
      }),
    ).toBe('desktop');

    expect(
      resolveComputerView({
        online: true,
        desktopState: 'live',
        isHere: false,
        hasBrowser: false,
        pickedView: 'browser',
        browserAsked: true,
      }),
    ).toBe('desktop');
  });
});

describe('computer panel view persistence and browser deep-link coordination', () => {
  it('persists and clears per-machine view picks across storage sessions', () => {
    const backing = new Map<string, string>();
    const storage = {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => {
        backing.set(key, value);
      },
      removeItem: (key: string) => {
        backing.delete(key);
      },
    } as Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

    expect(readComputerViewPicks(storage)).toEqual({});
    expect(saveComputerViewPick('m-here', 'desktop', storage)).toEqual({ 'm-here': 'desktop' });
    expect(saveComputerViewPick('m-remote', 'browser', storage)).toEqual({
      'm-here': 'desktop',
      'm-remote': 'browser',
    });
    expect(readComputerViewPicks(storage)).toEqual({
      'm-here': 'desktop',
      'm-remote': 'browser',
    });
    expect(clearComputerViewPick('m-remote', storage)).toEqual({ 'm-here': 'desktop' });
    expect(readComputerViewPicks(storage)).toEqual({ 'm-here': 'desktop' });
  });

  it('waits for here and computers queries before resolving browser deep-link override target', () => {
    expect(
      browserDeepLinkTarget({
        herePending: true,
        computersPending: false,
        agentBrowserMachineId: null,
        hereKey: 'm-here',
      }),
    ).toEqual({ ready: false, targetKey: null });

    expect(
      browserDeepLinkTarget({
        herePending: false,
        computersPending: true,
        agentBrowserMachineId: null,
        hereKey: 'm-here',
      }),
    ).toEqual({ ready: false, targetKey: null });

    expect(
      browserDeepLinkTarget({
        herePending: false,
        computersPending: false,
        agentBrowserMachineId: 'm-remote',
        hereKey: 'm-here',
      }),
    ).toEqual({ ready: true, targetKey: 'm-remote' });

    expect(
      browserDeepLinkTarget({
        herePending: false,
        computersPending: false,
        agentBrowserMachineId: null,
        hereKey: 'm-here',
      }),
    ).toEqual({ ready: true, targetKey: 'm-here' });
  });

  it('clears sticky pane=browser when manually switching to a different runner', () => {
    const switched = nextComputerSelectParams(
      new URLSearchParams('pane=browser'),
      'm-other',
      'm-remote',
    );
    expect(switched.get('pane')).toBe('machines');
    expect(switched.get('machine')).toBe('m-other');

    const same = nextComputerSelectParams(
      new URLSearchParams('pane=browser'),
      'm-remote',
      'm-remote',
    );
    expect(same.get('pane')).toBe('browser');
    expect(same.get('machine')).toBe('m-remote');

    const regular = nextComputerSelectParams(
      new URLSearchParams('pane=machines'),
      'm-other',
      'm-here',
    );
    expect(regular.get('pane')).toBe('machines');
    expect(regular.get('machine')).toBe('m-other');
  });
});

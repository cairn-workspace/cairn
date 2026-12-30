import {
  type DesktopRunnerState,
  type DesktopTrayState,
  type KeepAwakeMode,
  keepAwakeModeForItemId,
  type NativeTrayMenu,
  type NativeTrayMenuParseResult,
  parseNativeTrayMenu,
} from '../../protocol/desktop-shell.js';
import type { SidecarLifecycleManager, SidecarSnapshot } from './sidecar.js';

export type TrayLocale = 'zh' | 'en';

export interface TrayHostShown {
  local: boolean;
  name: string | null;
}

export interface TrayLabels {
  open: string;
  host: string;
  changeHost: string;
  stayAwake: string;
  quit: string;
}

export interface TrayRunnerCheckState {
  checked: boolean;
  enabled: boolean;
}

export type PublishedCheckTarget =
  | { kind: 'legacy-keep-awake' }
  | { kind: 'keep-awake-mode'; mode: KeepAwakeMode }
  | { kind: 'runner' }
  | { kind: 'other' };

export interface TrayRunnerStateInputs {
  hasRunner: boolean;
  runnerStarting: boolean;
  hasServer: boolean;
  hasBootError: boolean;
  runnerDisabledByUser: boolean;
  local: boolean;
}

export interface TrayActionPayload {
  id: string;
  route: string | null;
}

export interface TrayControllerOptions {
  initialRunner?: DesktopRunnerState;
  initialKeepAwake?: KeepAwakeMode;
  lidClosedAvailable?: boolean;
  accent?: string | null;
  host?: TrayHostShown;
  sidecar?: SidecarLifecycleManager;
  setRunnerEnabled?: (enabled: boolean) => Promise<boolean>;
}

export interface TrayController {
  getState(): DesktopTrayState;
  getHost(): TrayHostShown;
  getPublishedMenu(): NativeTrayMenu | null;
  subscribe(listener: (state: DesktopTrayState) => void): () => void;
  onAction(listener: (payload: TrayActionPayload) => void): () => void;
  setKeepAwakeMode(mode: KeepAwakeMode): DesktopTrayState;
  setLidClosedAvailable(available: boolean): DesktopTrayState;
  setAccent(accent: string | null): DesktopTrayState;
  setHostShown(host: TrayHostShown): DesktopTrayState;
  syncFromSidecar(snapshot: SidecarSnapshot): DesktopTrayState;
  publishMenu(rawMenu: unknown): NativeTrayMenuParseResult;
  triggerAction(id: string): TrayActionPayload;
  setRunnerEnabled(enabled?: boolean): Promise<boolean>;
  dispose(): void;
}

export function deriveTrayRunnerState(inputs: TrayRunnerStateInputs): DesktopRunnerState {
  if (inputs.hasRunner) return 'on';
  if (inputs.runnerStarting) return 'starting';
  if (inputs.hasBootError) return 'failed';
  if (inputs.runnerDisabledByUser) return 'off';
  if (inputs.local && inputs.hasServer) return 'served';
  return 'off';
}

export function deriveTrayRunnerStateFromSidecar(
  snapshot: SidecarSnapshot,
  local: boolean,
): DesktopRunnerState {
  return deriveTrayRunnerState({
    hasRunner: snapshot.runnerPid !== null,
    runnerStarting: snapshot.runnerStarting,
    hasServer: snapshot.serverPid !== null,
    hasBootError: snapshot.lastBootError !== null,
    runnerDisabledByUser: snapshot.runnerDisabledByUser,
    local,
  });
}

export function runnerCheckState(runner: DesktopRunnerState): TrayRunnerCheckState {
  return {
    checked: runner === 'on' || runner === 'starting',
    enabled: runner !== 'starting' && runner !== 'served',
  };
}

export function classifyPublishedCheck(id: string): PublishedCheckTarget {
  if (id === 'keep-awake') return { kind: 'legacy-keep-awake' };
  if (id === 'runner') return { kind: 'runner' };
  if (id === 'keep-awake-awake') return { kind: 'keep-awake-mode', mode: 'screen-on' };
  const mode = keepAwakeModeForItemId(id);
  if (mode !== null) return { kind: 'keep-awake-mode', mode };
  return { kind: 'other' };
}

export function trayLabels(locale: TrayLocale, host: TrayHostShown): TrayLabels {
  const hostName = host.name?.trim() ?? '';
  if (locale === 'zh') {
    return {
      open: '打开 Cairn',
      host: host.local ? '主机：本机' : `主机：${hostName.length > 0 ? hostName : 'Cairn'}`,
      changeHost: '更换主机…',
      stayAwake: '保持唤醒',
      quit: '退出 Cairn',
    };
  }
  return {
    open: 'Open Cairn',
    host: host.local ? 'Host: This Computer' : `Host: ${hostName.length > 0 ? hostName : 'Cairn'}`,
    changeHost: 'Change Host…',
    stayAwake: 'Stay Awake',
    quit: 'Quit Cairn',
  };
}

function statesEqual(a: DesktopTrayState, b: DesktopTrayState): boolean {
  return (
    a.runner === b.runner &&
    a.keepAwake === b.keepAwake &&
    a.lidClosedAvailable === b.lidClosedAvailable &&
    a.accent === b.accent
  );
}

export function createTrayController(options: TrayControllerOptions = {}): TrayController {
  const sidecar = options.sidecar;
  let host: TrayHostShown = options.host
    ? { local: options.host.local, name: options.host.name }
    : { local: true, name: null };
  let state: DesktopTrayState = {
    runner: sidecar
      ? deriveTrayRunnerStateFromSidecar(sidecar.getState(), host.local)
      : (options.initialRunner ?? 'off'),
    keepAwake: options.initialKeepAwake ?? 'system',
    lidClosedAvailable: options.lidClosedAvailable ?? false,
    accent: options.accent ?? null,
  };
  let publishedMenu: NativeTrayMenu | null = null;
  let publishedRoutes = new Map<string, string>();
  const stateListeners = new Set<(next: DesktopTrayState) => void>();
  const actionListeners = new Set<(payload: TrayActionPayload) => void>();

  function emitState(): void {
    const snapshot = { ...state };
    for (const listener of stateListeners) {
      listener(snapshot);
    }
  }

  function updateState(next: DesktopTrayState): DesktopTrayState {
    if (!statesEqual(state, next)) {
      state = next;
      emitState();
    }
    return { ...state };
  }

  const unsubSidecar = sidecar
    ? sidecar.subscribe((snapshot) => {
        updateState({
          ...state,
          runner: deriveTrayRunnerStateFromSidecar(snapshot, host.local),
        });
      })
    : null;

  return {
    getState() {
      return { ...state };
    },
    getHost() {
      return { ...host };
    },
    getPublishedMenu() {
      return publishedMenu;
    },
    subscribe(listener) {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    onAction(listener) {
      actionListeners.add(listener);
      return () => {
        actionListeners.delete(listener);
      };
    },
    setKeepAwakeMode(mode) {
      return updateState({ ...state, keepAwake: mode });
    },
    setLidClosedAvailable(available) {
      return updateState({ ...state, lidClosedAvailable: available });
    },
    setAccent(accent) {
      return updateState({ ...state, accent });
    },
    setHostShown(nextHost) {
      host = { local: nextHost.local, name: nextHost.name };
      const runner = sidecar
        ? deriveTrayRunnerStateFromSidecar(sidecar.getState(), host.local)
        : state.runner;
      return updateState({ ...state, runner });
    },
    syncFromSidecar(snapshot) {
      return updateState({
        ...state,
        runner: deriveTrayRunnerStateFromSidecar(snapshot, host.local),
      });
    },
    publishMenu(rawMenu) {
      const parsed = parseNativeTrayMenu(rawMenu);
      if (parsed.ok) {
        publishedMenu = parsed.menu;
        const nextRoutes = new Map<string, string>();
        for (const item of parsed.menu.items) {
          if (item.kind === 'row' && item.open?.kind === 'path') {
            nextRoutes.set(item.id, item.open.path);
          }
        }
        publishedRoutes = nextRoutes;
      }
      return parsed;
    },
    triggerAction(id) {
      const payload: TrayActionPayload = {
        id,
        route: publishedRoutes.get(id) ?? null,
      };
      for (const listener of actionListeners) {
        listener(payload);
      }
      return payload;
    },
    async setRunnerEnabled(enabled?: boolean) {
      const previousRunner = state.runner;
      const currentlyActive = previousRunner === 'on' || previousRunner === 'starting';
      const target = enabled ?? !currentlyActive;
      const optimisticRunner: DesktopRunnerState = target ? 'starting' : 'off';
      updateState({ ...state, runner: optimisticRunner });

      const executor =
        options.setRunnerEnabled ??
        (sidecar ? (flag: boolean) => sidecar.setRunnerEnabled(flag) : null);
      if (!executor) {
        const settledRunner: DesktopRunnerState = target ? 'on' : 'off';
        updateState({ ...state, runner: settledRunner });
        return target;
      }

      try {
        const active = await executor(target);
        const settledRunner: DesktopRunnerState = sidecar
          ? deriveTrayRunnerStateFromSidecar(sidecar.getState(), host.local)
          : active
            ? 'on'
            : 'off';
        updateState({ ...state, runner: settledRunner });
        return active;
      } catch (error) {
        updateState({ ...state, runner: previousRunner });
        throw error;
      }
    },
    dispose() {
      unsubSidecar?.();
      stateListeners.clear();
      actionListeners.clear();
    },
  };
}

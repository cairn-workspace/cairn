import type { DesktopTrayState, NativeTrayMenu } from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useChiefThreads, useMachines, useTasks } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { useDailyUsage } from '../api/usage-daily.js';
import { tasksFromQuery } from '../board/tasks-sections.js';
import { threadTurnInFlight } from '../coordinator/orchestration-inflight.js';
import { type DesktopTrayBridge, desktopTray } from '../desktop-shell.js';
import { useI18n } from '../i18n/provider.js';
import { type TrayGroup, type TrayUsage, trayGroups, trayUsage } from './tray-groups.js';
import { trayMenuForHost, trayMenuModel } from './tray-native.js';

const TRAY_REFRESH_MS = 30_000;
const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function useTrayBridgeState(bridge: DesktopTrayBridge | null): {
  state: DesktopTrayState | null;
  stateReady: boolean;
} {
  const [state, setState] = useState<DesktopTrayState | null>(null);
  const [stateReady, setStateReady] = useState(bridge === null);

  useEffect(() => {
    if (bridge === null) {
      setStateReady(true);
      return;
    }
    let active = true;
    setStateReady(false);
    void bridge
      .state()
      .then((first) => {
        if (active && first !== null) setState(first);
      })
      .catch((err) => {
        console.error('[tray-sync] failed to read tray state', err);
      })
      .finally(() => {
        if (active) setStateReady(true);
      });
    const unsubscribe = bridge.subscribe((next) => {
      if (!active) return;
      setStateReady(true);
      setState(next);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [bridge]);

  return { state, stateReady };
}

export function useTrayData(
  enabled: boolean,
  onOpened: (refresh: () => void) => () => void,
): {
  groups: TrayGroup[];
  usage: TrayUsage | null;
  coordinatorBusy: boolean;
  now: number;
} {
  const { live, teamId } = useLiveData();
  const client = useQueryClient();
  const [now, setNow] = useState(Date.now);
  const queryEnabled = live && enabled;
  const tasksQ = useTasks(teamId, queryEnabled);
  const machinesQ = useMachines(teamId, queryEnabled);
  const usageQ = useDailyUsage(teamId, 1, TIME_ZONE, queryEnabled);
  const threadsQ = useChiefThreads(teamId, queryEnabled);

  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => {
      setNow(Date.now());
      void client.invalidateQueries({ queryKey: ['machines', teamId] });
      void client.invalidateQueries({ queryKey: ['usage-daily', teamId] });
    }, TRAY_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [client, teamId, enabled]);

  useEffect(() => {
    if (!enabled) return;
    return onOpened(() => {
      setNow(Date.now());
      void client.invalidateQueries({ queryKey: ['tasks', teamId] });
      void client.invalidateQueries({ queryKey: ['machines', teamId] });
      void client.invalidateQueries({ queryKey: ['usage-daily', teamId] });
    });
  }, [onOpened, client, teamId, enabled]);

  const groups = useMemo(
    () => trayGroups(tasksFromQuery(tasksQ.data), machinesQ.data, now),
    [tasksQ.data, machinesQ.data, now],
  );
  const usage = useMemo(() => trayUsage(usageQ.data), [usageQ.data]);
  return {
    groups,
    usage,
    coordinatorBusy: threadsQ.data?.some(threadTurnInFlight) ?? false,
    now,
  };
}

export function usePublishTrayMenu({
  bridge,
  stateReady,
  menu,
  locale,
}: {
  bridge: DesktopTrayBridge | null;
  stateReady: boolean;
  menu: ReturnType<typeof trayMenuForHost>;
  locale: 'zh' | 'en';
}): void {
  const lastPublishedRef = useRef<string>('');

  useEffect(() => {
    if (bridge === null || !stateReady) return;
    const serialized = `${locale}:${JSON.stringify(menu)}`;
    if (serialized === lastPublishedRef.current) return;
    lastPublishedRef.current = serialized;
    bridge.publish(menu as NativeTrayMenu, locale);
  }, [bridge, menu, locale, stateReady]);
}

export function useDesktopTraySync(): void {
  const compactStartup =
    typeof window !== 'undefined' &&
    (window as Window & { __CAIRN_COMPACT_STARTUP__?: boolean }).__CAIRN_COMPACT_STARTUP__ === true;
  const bridge = useMemo(() => (compactStartup ? null : desktopTray()), [compactStartup]);
  const enabled = bridge !== null;
  const { t, locale } = useI18n();
  const { user } = useLiveData();
  const { state, stateReady } = useTrayBridgeState(bridge);
  const onOpened = useCallback(
    (refresh: () => void) => bridge?.onOpened(refresh) ?? (() => {}),
    [bridge],
  );
  const { groups, usage, coordinatorBusy, now } = useTrayData(enabled, onOpened);
  const input = useMemo(
    () => ({
      groups,
      usage,
      coordinatorBusy,
      state,
      userName: user.displayName,
      now,
      t,
    }),
    [groups, usage, coordinatorBusy, state, user.displayName, now, t],
  );
  const model = useMemo(() => trayMenuModel(input), [input]);
  const menu = useMemo(() => trayMenuForHost(input, model), [input, model]);
  usePublishTrayMenu({ bridge, stateReady, menu, locale });
}

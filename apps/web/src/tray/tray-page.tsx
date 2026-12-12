import {
  type DesktopTrayOpen,
  type DesktopTrayState,
  keepAwakeModeForItemId,
  type NativeTrayMenu,
} from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import {
  ChartColumn,
  Check,
  ChevronDown,
  ChevronRight,
  Coffee,
  Laptop,
  Settings,
} from 'lucide-react';
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useChiefThreads, useMachines, useTasks } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { useDailyUsage } from '../api/usage-daily.js';
import { tasksFromQuery } from '../board/tasks-sections.js';
import { threadTurnInFlight } from '../chief/orchestration-inflight.js';
import { BrandGlyph } from '../components/brand-glyph.js';
import { MachineIcon } from '../components/machine-label.js';
import { StatusGlyph } from '../components/status-glyph.js';
import { Button } from '../components/ui/button.js';
import { Input } from '../components/ui/input.js';
import { SeededAvatar } from '../components/ui/seeded-avatar.js';
import { Switch } from '../components/ui/switch.js';
import { desktopTray } from '../desktop-shell.js';
import { useI18n } from '../i18n/provider.js';
import { USAGE_PATH } from '../resources/hrefs.js';
import {
  popoverGroups,
  type TrayGroup,
  type TrayText,
  type TrayUsage,
  trayGroups,
  trayUsage,
} from './tray-groups.js';
import { TrayHeadMeta } from './tray-meta.js';
import { RUNNER_WORD, trayMenuForHost, trayMenuModel } from './tray-native.js';

const ON_MAC = typeof navigator !== 'undefined' && navigator.userAgent.includes('Macintosh');

const TRAY_REFRESH_MS = 30_000;
const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

function useTrayData(onOpened: (refresh: () => void) => () => void): {
  groups: TrayGroup[];
  usage: TrayUsage | null;
  coordinatorBusy: boolean;
  now: number;
} {
  const { live, teamId } = useLiveData();
  const client = useQueryClient();
  const [now, setNow] = useState(Date.now);
  const tasksQ = useTasks(teamId, live);
  const machinesQ = useMachines(teamId, live);
  const usageQ = useDailyUsage(teamId, 1, TIME_ZONE, live);
  const threadsQ = useChiefThreads(teamId, live);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(Date.now());
      void client.invalidateQueries({ queryKey: ['machines', teamId] });
      void client.invalidateQueries({ queryKey: ['usage-daily', teamId] });
    }, TRAY_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [client, teamId]);

  useEffect(
    () =>
      onOpened(() => {
        setNow(Date.now());
        void client.invalidateQueries({ queryKey: ['tasks', teamId] });
        void client.invalidateQueries({ queryKey: ['machines', teamId] });
        void client.invalidateQueries({ queryKey: ['usage-daily', teamId] });
      }),
    [onOpened, client, teamId],
  );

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

function moveFocus(event: KeyboardEvent<HTMLElement>, hide: () => void) {
  if (event.key === 'Escape') {
    event.preventDefault();
    hide();
    return;
  }
  const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
  if (step === 0) return;
  event.preventDefault();
  const items = [
    ...event.currentTarget.querySelectorAll<HTMLElement>(
      'button:enabled, [role="switch"]:not([data-disabled]), input[type=radio]:enabled',
    ),
  ];
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next = at === -1 ? (step === 1 ? 0 : items.length - 1) : at + step;
  items[(next + items.length) % items.length]?.focus();
}

function TrayItem({
  glyph,
  label,
  hint,
  warn = false,
  tip,
  keepLabel = false,
  testId,
  onClick,
}: {
  glyph?: ReactNode;
  label: string;
  hint?: string;
  warn?: boolean;
  tip?: string;
  keepLabel?: boolean;
  testId?: string;
  onClick?: () => void;
}) {
  return (
    <Button
      variant="ghost"
      data-testid={testId}
      title={tip}
      className={cn('tray-item', keepLabel && 'tray-item-keep')}
      disabled={onClick === undefined}
      onClick={onClick}
    >
      <span className="tray-item-glyph">{glyph}</span>
      <span className="tray-item-label">{label}</span>
      {hint !== undefined && (
        <span className={cn('tray-item-hint', warn && 'tray-warn')}>{hint}</span>
      )}
    </Button>
  );
}

export function TrayPage() {
  const { t, locale } = useI18n();
  const { user } = useLiveData();
  const bridge = useMemo(desktopTray, []);
  const [state, setState] = useState<DesktopTrayState | null>(null);
  const [stateReady, setStateReady] = useState(bridge === null);
  const onOpened = useCallback(
    (refresh: () => void) => bridge?.onOpened(refresh) ?? (() => {}),
    [bridge],
  );
  const { groups: allGroups, usage, coordinatorBusy, now } = useTrayData(onOpened);
  const groups = useMemo(() => popoverGroups(allGroups), [allGroups]);
  const say = (text: TrayText) => t(text.key, text.vars);
  const rootRef = useRef<HTMLElement | null>(null);
  const lastPublishedRef = useRef<string>('');
  const [expanded, setExpanded] = useState(false);
  const awakeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (bridge === null) return;
    void bridge
      .state()
      .then((first) => {
        if (first !== null) setState(first);
      })
      .finally(() => {
        setStateReady(true);
      });
    return bridge.subscribe((next) => {
      setStateReady(true);
      setState(next);
    });
  }, [bridge]);

  useEffect(() => {
    const root = rootRef.current;
    if (bridge === null || root === null) return;
    const observer = new ResizeObserver(() => bridge.resize(root.offsetHeight));
    observer.observe(root);
    return () => observer.disconnect();
  }, [bridge]);

  useEffect(() => {
    const forget = () => {
      setExpanded(false);
      (document.activeElement as HTMLElement | null)?.blur();
    };
    window.addEventListener('blur', forget);
    return () => window.removeEventListener('blur', forget);
  }, []);

  const input = useMemo(
    () => ({
      groups: allGroups,
      usage,
      coordinatorBusy,
      state,
      userName: user.displayName,
      now,
      t,
    }),
    [allGroups, usage, coordinatorBusy, state, user.displayName, now, t],
  );
  const model = useMemo(() => trayMenuModel(input), [input]);
  const menu = useMemo(() => trayMenuForHost(input, model), [input, model]);
  const awake = model.items.find((item) => item.kind === 'disclosure' && item.id === 'keep-awake');
  useEffect(() => {
    if (bridge === null || !stateReady) return;
    const serialized = JSON.stringify(menu);
    if (serialized === lastPublishedRef.current) return;
    lastPublishedRef.current = serialized;
    bridge.publish(menu as NativeTrayMenu, locale);
  }, [bridge, menu, locale, stateReady]);

  const open = (target: DesktopTrayOpen) => bridge?.open(target);
  const runner = state?.runner ?? 'starting';
  const runnerOn = runner === 'on' || runner === 'starting';
  const accent = state?.accent == null ? {} : { '--tray-accent': state.accent };

  return (
    <section
      ref={rootRef}
      aria-label="Cairn"
      data-testid="tray-popover"
      className={cn('tray-pop', !ON_MAC && 'tray-pop-opaque')}
      style={accent as CSSProperties}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && expanded) {
          event.preventDefault();
          setExpanded(false);
          awakeRef.current?.focus();
          return;
        }
        moveFocus(event, () => bridge?.hide());
      }}
    >
      <div data-testid="tray-rows" className="flex flex-col">
        <TrayItem
          glyph={<BrandGlyph className="size-4" />}
          label="Coordinator"
          hint={coordinatorBusy ? t('正在回复') : undefined}
          onClick={() => open({ kind: 'path', path: '/app' })}
        />
        {groups.map((group) => (
          <section
            key={group.key}
            aria-label={group.literal ? group.label : t(group.label)}
            className="flex flex-col"
          >
            <h2 className="tray-head">
              <span className="tray-head-name">
                {group.os !== undefined && (
                  <MachineIcon machine={{ capabilities: group.os }} className="size-3" />
                )}
                <span className="min-w-0 truncate">
                  {group.literal ? group.label : t(group.label)}
                </span>
              </span>
              {group.meta !== undefined && (
                <TrayHeadMeta meta={group.meta} tip={say(group.meta.tip)} />
              )}
            </h2>
            {group.rows.map((row) => (
              <TrayItem
                key={row.key}
                glyph={row.note === undefined ? <StatusGlyph kind={row.glyph} /> : undefined}
                label={row.note === undefined ? row.title : say(row.note)}
                hint={row.hint === undefined ? undefined : say(row.hint)}
                warn={row.warn}
                tip={row.tip === undefined ? undefined : say(row.tip)}
                onClick={() => open({ kind: 'path', path: row.path })}
              />
            ))}
          </section>
        ))}
        {groups.length === 0 && <TrayItem label={t('没有等你的事')} />}
      </div>

      {usage !== null && (
        <>
          <div className="tray-rule" aria-hidden="true" />
          <div className="flex flex-col">
            <TrayItem
              testId="tray-usage"
              keepLabel
              glyph={<ChartColumn className="size-4" aria-hidden="true" />}
              label={t('今天用了 {tokens} tokens', { tokens: usage.tokens })}
              onClick={() => open({ kind: 'path', path: USAGE_PATH })}
            />
          </div>
        </>
      )}

      <div className="tray-row">
        <label htmlFor="tray-runner-switch" className="tray-tile">
          <span className="tray-badge">
            <Laptop className="size-4" aria-hidden="true" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="tray-tile-title">{t('本机执行机')}</span>
            <span className="tray-tile-sub">{t(RUNNER_WORD[runner])}</span>
          </span>
          <Switch
            id="tray-runner-switch"
            size="sm"
            checked={runnerOn}
            aria-label={t('本机执行机')}
            data-testid="tray-runner"
            data-state={runner}
            disabled={bridge === null || runner === 'starting' || runner === 'served'}
            onCheckedChange={(checked) => void bridge?.setRunner(checked)}
          />
        </label>
        <Button
          variant="ghost"
          className="tray-disc"
          title={t('设置')}
          aria-label={t('设置')}
          onClick={() => open({ kind: 'command', command: 'settings' })}
        >
          <Settings className="size-5" aria-hidden="true" />
        </Button>
      </div>

      {awake !== undefined && (
        <div>
          <Button
            ref={awakeRef}
            variant="ghost"
            className="tray-tile tray-awake-tile"
            aria-label={awake.title}
            aria-description={[awake.detail, awake.help].filter(Boolean).join('. ')}
            aria-expanded={expanded}
            disabled={!awake.enabled || bridge === null}
            onClick={() => setExpanded((value) => !value)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowRight' && !expanded) {
                event.preventDefault();
                event.stopPropagation();
                setExpanded(true);
              }
            }}
          >
            <span className="tray-badge">
              <Coffee className="size-4" aria-hidden="true" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="tray-tile-title">{awake.title}</span>
              <span className="tray-tile-sub">{awake.detail}</span>
            </span>
            {expanded ? (
              <ChevronDown className="size-4" aria-hidden="true" />
            ) : (
              <ChevronRight className="size-4" aria-hidden="true" />
            )}
          </Button>
          {expanded && (
            <fieldset
              aria-label={awake.title}
              className="tray-awake-choices"
              onKeyDown={(event) => {
                const step =
                  event.key === 'ArrowDown' || event.key === 'ArrowRight'
                    ? 1
                    : event.key === 'ArrowUp' || event.key === 'ArrowLeft'
                      ? -1
                      : 0;
                if (!step) return;
                event.preventDefault();
                event.stopPropagation();
                const choices = [
                  ...event.currentTarget.querySelectorAll<HTMLElement>(
                    'button:enabled, input[type=radio]:enabled',
                  ),
                ];
                const index = choices.indexOf(document.activeElement as HTMLElement);
                choices[(index + step + choices.length) % choices.length]?.focus();
              }}
            >
              {awake.children
                .filter((child) => ON_MAC || child.id !== 'keep-awake-lid-closed')
                .map((child) => (
                  <label key={child.id} htmlFor={child.id} className="tray-item tray-awake-choice">
                    <Input
                      type="radio"
                      id={child.id}
                      name="tray-keep-awake"
                      checked={child.on}
                      aria-label={child.title}
                      aria-description={child.tip}
                      disabled={!child.enabled || bridge === null}
                      data-testid={`tray-${child.id}`}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          event.currentTarget.click();
                        }
                      }}
                      onClick={(event) => {
                        const keyboard = event.detail === 0;
                        const mode = keepAwakeModeForItemId(child.id);
                        if (mode === null || !child.enabled) return;
                        bridge?.setKeepAwake(mode);
                        setExpanded(false);
                        if (keyboard) awakeRef.current?.focus();
                      }}
                      onChange={() => {}}
                    />
                    <span className="tray-item-glyph">
                      {child.on && <Check className="size-4" aria-hidden="true" />}
                    </span>
                    <span className="tray-item-label">{child.title}</span>
                    {child.tip && <span className="tray-item-hint">{child.tip}</span>}
                  </label>
                ))}
            </fieldset>
          )}
        </div>
      )}

      <div className="tray-rule" aria-hidden="true" />
      <div className="flex flex-col">
        <TrayItem
          glyph={
            <SeededAvatar
              name={user.displayName}
              src={user.avatarUrl}
              fallback={user.displayName.slice(0, 1)}
              className="size-4"
            />
          }
          label={user.displayName}
        />
        <TrayItem
          label={t('退出 Cairn')}
          testId="tray-quit"
          hint={ON_MAC ? '⌘Q' : undefined}
          onClick={() => bridge?.quit()}
        />
      </div>
    </section>
  );
}

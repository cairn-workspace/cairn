import type { ComputerRecord } from '@cairn/shared';
import { cn } from 'cn';
import { Globe, Maximize2, Minimize2 } from 'lucide-react';
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { Link, useSearchParams } from 'react-router';
import { useAuth } from '../api/auth.js';
import { prewarmComputerScreen } from '../api/computer-screen.js';
import { useApiMutations, useComputers, useHereMachine } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { useComputerControl } from '../api/use-computer-control.js';
import { EmptyState } from '../components/empty-state.js';
import { ICON_BTN, IconTooltip } from '../components/icon-tooltip.js';
import { MachineIcon } from '../components/machine-label.js';
import { QueryBoundary, type QueryLike } from '../components/query-state.js';
import { SegmentedTabs } from '../components/segmented.js';
import { Button } from '../components/ui/button.js';
import { DIALOG_BUTTON, DialogShell } from '../components/ui/dialog-shell.js';
import { Input } from '../components/ui/input.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { toastError } from '../components/ui/toaster.js';
import type { FixtureScreen, MachineRow } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { useKeyCommand } from '../keymap/keymap.js';
import { OarInspectorShellPanel } from '../oar/inspector-shell-panel.js';
import { createMachineShellAdapter } from '../oar/machine-shell-adapter.js';
import { safeSessionStorage } from '../safe-storage.js';
import { settingsHref } from '../settings/settings-href.js';
import {
  BrowserAction,
  BrowserPane,
  BrowserPaneActiveContext,
  BrowserStatus,
  useBrowserPane,
} from './browser-pane.js';
import { MachineMenu } from './computer-actions-menu.js';
import { DEFAULT_WARM_DESKTOP_POOL_LIMIT, touchWarmDesktopPool } from './desktop-live-cache.js';
import { type DesktopLiveStatus, DesktopLiveView } from './desktop-live-view.js';
import {
  DesktopSetup,
  type DesktopSetupState,
  desktopSetupState,
  isDesktopSetupState,
} from './desktop-setup.js';
import { DRAWER_ROW, DRAWER_ROW_CURRENT, DRAWER_SECTION_LABEL, ROW_STACK } from './drawer-rows.js';
import { desktopControlOnline } from './machine-capabilities.js';
import { machineDesktopComputer, machineScreenComputer } from './machine-screen-target.js';
import { joinMeta, relativeTime } from './rel-time.js';
import { screenControlStatus, useScreenControl } from './screen-control.js';
import { ThreadLink } from './thread-link.js';
import { PANE_PARAM } from './work-panel.js';

type PrewarmComputerCandidate = {
  id: string;
  kind: string;
  state: string;
  machine: { id: string; online: boolean };
};

export function streamableDesktopMachineIds(machines: readonly MachineRow[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const machine of machines) {
    if (machine.id !== undefined && machine.capabilities?.desktop?.ready === true)
      ids.add(machine.id);
  }
  return ids;
}

export function prewarmDesktopIds(
  computers: readonly PrewarmComputerCandidate[],
  streamable: ReadonlySet<string>,
  skipMachineId?: string | null,
): string[] {
  const ids: string[] = [];
  for (const candidate of computers) {
    if (
      candidate.kind === 'desktop' &&
      candidate.state === 'running' &&
      candidate.machine.online &&
      streamable.has(candidate.machine.id) &&
      (skipMachineId == null || candidate.machine.id !== skipMachineId)
    ) {
      ids.push(candidate.id);
    }
  }
  return ids;
}

export function prewarmDesktopKey(
  computers: readonly PrewarmComputerCandidate[],
  streamable: ReadonlySet<string>,
  skipMachineId?: string | null,
): string {
  return prewarmDesktopIds(computers, streamable, skipMachineId).join('\u0000');
}

export function coordinatorMachine(machines: readonly MachineRow[]): MachineRow | null {
  const online = machines.filter((machine) => machine.online === true);
  const pool = online.length > 0 ? online : machines;
  const preferred =
    online.length > 0
      ? (pool.find((machine) => machine.chiefHost === true) ??
        pool.find((machine) => machine.isDefault === true))
      : (pool.find((machine) => machine.isDefault === true) ??
        pool.find((machine) => machine.chiefHost === true));
  return preferred ?? pool.find((machine) => machine.kind === 'local') ?? pool[0] ?? null;
}

const RENAME_FORM = 'machine-rename-form';

function RenameMachineDialog({
  machineId,
  name,
  onClose,
}: {
  machineId: string;
  name: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { teamId } = useLiveData();
  const { patchMachine } = useApiMutations(teamId);
  const [draft, setDraft] = useState(name);
  const trimmed = draft.trim();
  const unchanged = trimmed === '' || trimmed === name;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (unchanged) return;
    patchMachine.mutate(
      { id: machineId, body: { name: trimmed } },
      { onSuccess: onClose, onError: (error) => toastError(t('重命名失败，请重试。'), error) },
    );
  };
  return (
    <DialogShell
      title={t('重命名执行机')}
      open
      onClose={onClose}
      size="s"
      footer={
        <>
          <Button variant="secondary" className={DIALOG_BUTTON} onClick={onClose}>
            {t('取消')}
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={RENAME_FORM}
            className={DIALOG_BUTTON}
            disabled={unchanged || patchMachine.isPending}
          >
            {t('保存')}
          </Button>
        </>
      }
    >
      <form id={RENAME_FORM} onSubmit={submit}>
        <Input
          autoFocus
          maxLength={64}
          data-testid="machine-rename-input"
          aria-label={t('执行机名称')}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
      </form>
    </DialogShell>
  );
}

type CardLine = { kind: 'busy' | 'wait' | 'fail' | 'quiet'; node: ReactNode; title?: string };

function useCardLine({
  machine,
  computer,
  controlFailed,
}: {
  machine: MachineRow;
  computer: ComputerRecord | null;
  controlFailed: boolean;
}): CardLine | null {
  const { t } = useI18n();
  if (machine.online !== true) {
    const seen = machine.lastSeenAt ?? 0;
    return {
      kind: 'quiet',
      node: seen > 0 ? joinMeta([t('离线'), relativeTime(seen, Date.now(), t)]) : t('离线'),
      title: t('在这台执行机上打开 Cairn，它就会上线'),
    };
  }
  if (controlFailed) return { kind: 'fail', node: t('未能接管，电脑没有响应') };
  if (computer?.state === 'failed') return { kind: 'fail', node: t('电脑无响应，文件均保留') };
  if (computer?.handoffReason != null)
    return {
      kind: 'wait',
      node: <span data-testid="machine-screen-note">{t('需要你登录')}</span>,
    };
  // The frame says 正在连接 for the same fact (C1).
  if (computer?.state === 'starting') return { kind: 'quiet', node: t('正在连接') };
  const activity = computer?.activity ?? null;
  if (activity === null || !activity.inUse) return null;
  const linkCls = 'min-w-0 truncate rounded-(--radius-tile) outline-none hover:underline';
  return {
    kind: 'busy',
    node: (
      <span data-testid="machine-activity" className="flex min-w-0 gap-1">
        {activity.todoId === null ? (
          <Link to="/app" className={linkCls}>
            {t('Coordinator')}
          </Link>
        ) : (
          <ThreadLink todoId={activity.todoId} className={linkCls}>
            {activity.title}
          </ThreadLink>
        )}
        <span className="flex-none">{t('正在用')}</span>
      </span>
    ),
  };
}

const LINE_INK: Record<CardLine['kind'], string> = {
  busy: 'text-content-secondary',
  wait: 'text-(--waiting-ink)',
  fail: 'text-destructive',
  quiet: 'text-content-secondary',
};

// The selected runner's one-line status in its name row: who is using it, a login it waits on, or a failure.
function RunnerLine({
  machine,
  computer,
  controlFailed,
  className,
}: {
  machine: MachineRow;
  computer: ComputerRecord | null;
  controlFailed: boolean;
  className?: string;
}) {
  const line = useCardLine({ machine, computer, controlFailed });
  if (line === null) return null;
  return (
    <span
      data-testid="machine-line"
      data-line={line.kind}
      title={line.title}
      className={cn(
        'flex h-8 min-w-0 items-center truncate px-3 text-ui tabular-nums',
        LINE_INK[line.kind],
        className,
      )}
    >
      {line.node}
    </span>
  );
}

// What the tab shows for the selected runner (DuskBot's computer tab). Every state is about the selected runner, and
// every runner is treated alike, the one this page is open on included (ian 12-11, equal devices). `browser` is the
// Coordinator's browser on the 浏览器 side of a runner where it is open (`ComputerView`); every other state is the 桌面
// side: a desktop that is not ready says why and offers its fix (`DesktopSetupState`), and a ready one streams live
// (`DesktopLiveView`): connecting, live, or lost when the stream drops. A runner that reports no desktop at all (one
// from before s112) has nothing to stream (not-streamed). Asleep comes only from fixtures: no runner reports a sleeping
// display.
export type ScreenState =
  | 'browser'
  | 'live'
  | 'asleep'
  | 'connecting'
  | 'lost'
  | 'offline'
  | 'not-streamed'
  | DesktopSetupState;

export type DesktopScreenState = Exclude<ScreenState, 'browser'>;

export function screenStateOf({
  machine,
  computer,
  fixture,
  stream,
}: {
  machine: MachineRow;
  computer: ComputerRecord | null;
  fixture: FixtureScreen | undefined;
  // The live desktop stream's own state, when the runner has a desktop to stream.
  stream: DesktopLiveStatus | null;
}): DesktopScreenState {
  if (machine.online !== true) return 'offline';
  const setup = desktopSetupState(machine.capabilities?.desktop);
  if (setup !== null) return setup;
  if (fixture !== undefined) return fixture.state;
  if (stream !== null) return stream;
  if (computer?.state === 'starting') return 'connecting';
  return 'not-streamed';
}

export type ComputerView = 'desktop' | 'browser';

export function canShowBrowserView({
  online,
  isHere,
  hasBrowser,
}: {
  online: boolean;
  isHere: boolean;
  hasBrowser: boolean;
}): boolean {
  return online && (isHere || hasBrowser);
}

export function defaultComputerView({
  desktopState,
  isHere,
}: {
  desktopState: DesktopScreenState;
  isHere: boolean;
}): ComputerView {
  if (isDesktopSetupState(desktopState)) return 'desktop';
  return isHere ? 'browser' : 'desktop';
}

export function resolveComputerView({
  online,
  desktopState,
  isHere,
  hasBrowser,
  pickedView,
  browserAsked,
}: {
  online: boolean;
  desktopState: DesktopScreenState;
  isHere: boolean;
  hasBrowser: boolean;
  pickedView: ComputerView | undefined;
  browserAsked: boolean;
}): ComputerView {
  if (!canShowBrowserView({ online, isHere, hasBrowser })) return 'desktop';
  if (pickedView !== undefined) return pickedView;
  if (browserAsked) return 'browser';
  return defaultComputerView({ desktopState, isHere });
}

const MACHINE_PARAM = 'machine';
const COMPUTER_VIEW_PICKS_KEY = 'cairn.computer-view-picks';
let fallbackComputerViewPicks: Readonly<Record<string, ComputerView>> = {};

type SessionStorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function readComputerViewPicks(
  storage: SessionStorageLike | null = safeSessionStorage(),
): Readonly<Record<string, ComputerView>> {
  if (storage === null) return { ...fallbackComputerViewPicks };
  try {
    const raw = storage.getItem(COMPUTER_VIEW_PICKS_KEY);
    if (raw === null) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const result: Record<string, ComputerView> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v === 'desktop' || v === 'browser') result[k] = v;
    }
    return result;
  } catch {
    return {};
  }
}

function writeComputerViewPicks(
  picks: Readonly<Record<string, ComputerView>>,
  storage: SessionStorageLike | null,
): Readonly<Record<string, ComputerView>> {
  if (storage === null) {
    fallbackComputerViewPicks = picks;
    return picks;
  }
  try {
    if (Object.keys(picks).length === 0) {
      storage.removeItem(COMPUTER_VIEW_PICKS_KEY);
    } else {
      storage.setItem(COMPUTER_VIEW_PICKS_KEY, JSON.stringify(picks));
    }
  } catch {
    fallbackComputerViewPicks = picks;
  }
  return picks;
}

export function saveComputerViewPick(
  machineKey: string,
  view: ComputerView,
  storage: SessionStorageLike | null = safeSessionStorage(),
): Readonly<Record<string, ComputerView>> {
  const next: Record<string, ComputerView> = {
    ...readComputerViewPicks(storage),
    [machineKey]: view,
  };
  return writeComputerViewPicks(next, storage);
}

export function clearComputerViewPick(
  machineKey: string,
  storage: SessionStorageLike | null = safeSessionStorage(),
): Readonly<Record<string, ComputerView>> {
  const current = readComputerViewPicks(storage);
  if (current[machineKey] === undefined) return current;
  const { [machineKey]: _, ...rest } = current;
  return writeComputerViewPicks(rest, storage);
}

export function browserDeepLinkTarget({
  herePending,
  computersPending,
  agentBrowserMachineId,
  hereKey,
}: {
  herePending: boolean;
  computersPending: boolean;
  agentBrowserMachineId: string | null;
  hereKey: string | null;
}): { ready: boolean; targetKey: string | null } {
  if (herePending || computersPending) return { ready: false, targetKey: null };
  return { ready: true, targetKey: agentBrowserMachineId ?? hereKey };
}

export function nextComputerSelectParams(
  prev: URLSearchParams,
  nextKey: string,
  currentKey: string | null,
): URLSearchParams {
  const next = new URLSearchParams(prev);
  if (next.get(PANE_PARAM) === 'browser' && nextKey !== currentKey) {
    next.set(PANE_PARAM, 'machines');
  }
  next.set(MACHINE_PARAM, nextKey);
  return next;
}

const keyOf = (machine: MachineRow) => machine.id ?? machine.registeredName;

// The runner on the computer this page is open on, as the server matches it; fixtures put it on the local runner.
// `pending` holds while the first answer is on its way, so the tab does not draw one runner and then jump to another.
function useHere(
  machines: readonly MachineRow[],
  refetchIntervalMs: number | false,
): { key: string | null; pending: boolean } {
  const { live, teamId } = useLiveData();
  const auth = useAuth();
  const hereQ = useHereMachine(teamId, live, refetchIntervalMs);
  const here = live
    ? machines.find((machine) => machine.id !== undefined && machine.id === hereQ.data)
    : machines.find((machine) => machine.kind === 'local');
  return {
    key: here === undefined ? null : keyOf(here),
    pending: live && !auth.gateOpen && (teamId === undefined || hereQ.isPending),
  };
}

// The frame: a 16:10 sheet inside the drawer sheet (V37, Rex's window material), r10 with the sheet edge.
const SCREEN_FRAME_BASE =
  'relative flex aspect-[16/10] w-full flex-none flex-col items-center justify-center gap-2 rounded-(--radius-sheet) bg-background px-6 text-center shadow-(--sheet-edge)';
const SCREEN_FRAME = cn(SCREEN_FRAME_BASE, 'overflow-hidden');
const ENLARGED_SCREEN_FRAME =
  'relative flex min-h-0 w-full flex-1 flex-col items-center justify-center gap-2 overflow-hidden rounded-(--radius-sheet) bg-background px-6 text-center shadow-(--sheet-edge)';
// A desktop fix holds the same 16:10 box, so the runner list never moves; what does not fit (an open 详情, a long
// command in a narrow drawer) scrolls inside it, centred while it fits.
const SETUP_FRAME = cn(SCREEN_FRAME_BASE, 'justify-start overflow-y-auto py-3');

// What a runner is, for its empty frame: this computer, the Coordinator's runner, else an online runner (an offline
// one draws its own frame; a runner with the Coordinator's browser says so with its 桌面/浏览器 switch).
function runnerRole(machine: MachineRow, here: boolean, t: (key: string) => string): string {
  const facts = [
    here ? t('本机') : null,
    machine.chiefHost === true ? t('Coordinator 在这台执行机上运行') : null,
  ].filter((fact) => fact !== null);
  return facts.length === 0 ? t('执行机在线') : facts.join(t('，'));
}

interface LiveDesktop {
  teamId: string;
  computer: ComputerRecord;
  leaseId: string | null;
  held: boolean;
  onStatus: (status: DesktopLiveStatus) => void;
}

interface WarmDesktopEntry {
  teamId: string;
  computer: ComputerRecord;
  machine: MachineRow;
  name: string;
  leaseId: string | null;
  held: boolean;
  active: boolean;
  onStatus: (status: DesktopLiveStatus) => void;
}

function ScreenFrame({
  state,
  hidden = false,
  machine,
  name,
  here,
  fixture,
  live,
  warmPool,
  enlarged,
  onWake,
}: {
  state: DesktopScreenState;
  hidden?: boolean;
  machine: MachineRow;
  name: string;
  // The runner is on the computer this page is open on: its empty frame names it 本机.
  here: boolean;
  fixture: FixtureScreen | undefined;
  live: LiveDesktop | null;
  warmPool: readonly WarmDesktopEntry[];
  enlarged: boolean;
  onWake: () => void;
}) {
  const { t } = useI18n();
  const seen = machine.lastSeenAt ?? 0;
  const desktop = machine.capabilities?.desktop;
  const showLiveStream =
    !hidden && live !== null && (state === 'connecting' || state === 'live' || state === 'lost');
  const showSetup =
    !hidden && !showLiveStream && isDesktopSetupState(state) && desktop !== undefined;
  const frameClass = cn(
    showLiveStream
      ? enlarged
        ? ENLARGED_SCREEN_FRAME
        : SCREEN_FRAME
      : showSetup
        ? SETUP_FRAME
        : SCREEN_FRAME,
    hidden && 'hidden',
  );
  const renderWarmViews = () =>
    warmPool.map((entry) => {
      const entryDesktop = entry.machine.capabilities?.desktop;
      const entrySettingsHref =
        entry.machine.id === undefined
          ? null
          : `${settingsHref('machines')}?${new URLSearchParams({ machine: entry.machine.id })}`;
      const isActive = showLiveStream && entry.active;
      return (
        <DesktopLiveView
          key={entry.computer.id}
          teamId={entry.teamId}
          computer={entry.computer}
          leaseId={isActive ? entry.leaseId : null}
          held={isActive ? entry.held : false}
          active={isActive}
          name={entry.name}
          {...(entry.machine.capabilities?.osPlatform !== undefined
            ? { targetPlatform: entry.machine.capabilities.osPlatform }
            : {})}
          screenLocked={entryDesktop?.screenLocked === true}
          loginWindow={entryDesktop?.loginWindow === true}
          autoUnlockConfigured={entryDesktop?.autoUnlockConfigured === true}
          settingsHref={entrySettingsHref}
          onStatus={entry.onStatus}
        />
      );
    });
  return (
    <div
      data-testid={hidden ? 'computer-screen-frame-warm' : 'computer-screen-frame'}
      data-fixture={
        !hidden &&
        !showLiveStream &&
        !showSetup &&
        state !== 'not-streamed' &&
        fixture !== undefined
          ? ''
          : undefined
      }
      aria-hidden={hidden ? true : undefined}
      className={frameClass}
    >
      {renderWarmViews()}
      {hidden || showLiveStream ? null : showSetup ? (
        <DesktopSetup state={state} machine={machine} name={name} desktop={desktop} />
      ) : state === 'not-streamed' ? (
        <EmptyState
          testId="computer-screen-empty"
          className="p-0"
          media={<MachineIcon machine={machine} className="size-8" />}
          title={runnerRole(machine, here, t)}
          description={t('这台执行机的桌面接通后，会显示在这里')}
        />
      ) : state === 'live' && fixture?.image !== undefined ? (
        <img
          src={fixture.image}
          alt={t('{name} 的屏幕', { name })}
          draggable={false}
          className="absolute inset-0 size-full object-cover"
        />
      ) : state === 'asleep' ? (
        <>
          <span className="text-ui text-content-secondary">{t('已休眠')}</span>
          <Button
            variant="secondary"
            size="sm"
            data-testid="computer-screen-wake"
            className="px-3 pointer-coarse:h-11"
            onClick={onWake}
          >
            {t('唤醒')}
          </Button>
        </>
      ) : state === 'connecting' ? (
        <span className="flex items-center gap-2 text-ui text-content-secondary">
          <RingSpinner aria-hidden="true" className="size-4" />
          {t('正在连接')}
        </span>
      ) : state === 'offline' ? (
        <>
          <span className="text-ui text-foreground">
            {seen > 0 ? joinMeta([t('离线'), relativeTime(seen, Date.now(), t)]) : t('离线')}
          </span>
          <span className="max-w-64 text-caption text-content-secondary">
            {t('在这台执行机上打开 Cairn，它就会上线')}
          </span>
        </>
      ) : null}
    </div>
  );
}

function RunnerRow({
  machine,
  current,
  onSelect,
}: {
  machine: MachineRow;
  current: boolean;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const online = machine.online === true;
  const seen = machine.lastSeenAt ?? 0;
  const name = machine.displayName;
  const osPlatform = machine.capabilities?.osPlatform ?? 'unknown';
  return (
    <button
      type="button"
      data-slot="drawer-row"
      data-testid="runner-row"
      aria-current={current ? 'true' : undefined}
      onClick={onSelect}
      className={cn(DRAWER_ROW, 'justify-start gap-3', current && DRAWER_ROW_CURRENT)}
    >
      <span
        aria-hidden="true"
        data-testid="runner-mark"
        data-online={online}
        data-os-platform={osPlatform}
        className={cn(
          'grow-light inline-flex size-4 flex-none items-center justify-center',
          online ? 'text-foreground' : 'text-content-faint',
        )}
      >
        <MachineIcon machine={machine} className="size-4" />
      </span>
      <span
        className={cn('min-w-0 flex-1 truncate', !online && 'text-content-secondary')}
        title={name}
      >
        {name}
      </span>
      {online ? (
        <span
          aria-hidden="true"
          data-testid="runner-online-dot"
          className="grow-light size-1.5 flex-none rounded-full bg-running"
        />
      ) : (
        <span className="flex-none text-content-secondary tabular-nums">
          {seen > 0 ? joinMeta([t('离线'), relativeTime(seen, Date.now(), t)]) : t('离线')}
        </span>
      )}
    </button>
  );
}

const COMPUTERS_TAB_REFRESH_MS = 5_000;

/**
 * The drawer's 电脑 tab (plan S7): one 16:10 screen frame for the selected runner, its caption and actions above, its
 * status strip below, then the runner switcher. Watching is the default; 接管 is explicit.
 */
export function ComputersTab({
  active = true,
  machines,
  query,
  screens,
  wide,
  onToggleWide,
}: {
  machines: readonly MachineRow[];
  query?: QueryLike;
  screens?: Readonly<Record<string, FixtureScreen>>;
  wide: boolean;
  onToggleWide: () => void;
  active?: boolean;
}) {
  return (
    <BrowserPaneActiveContext.Provider value={active}>
      <ComputersTabContent
        machines={machines}
        query={query}
        screens={screens}
        wide={wide}
        onToggleWide={onToggleWide}
        active={active}
      />
    </BrowserPaneActiveContext.Provider>
  );
}

function ComputersTabContent({
  machines,
  query,
  screens,
  wide,
  onToggleWide,
  active,
}: {
  machines: readonly MachineRow[];
  query?: QueryLike;
  screens?: Readonly<Record<string, FixtureScreen>>;
  wide: boolean;
  onToggleWide: () => void;
  active: boolean;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const auth = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const computersQ = useComputers(
    teamId,
    live && !auth.gateOpen,
    active ? COMPUTERS_TAB_REFRESH_MS : false,
  );
  const browserPane = useBrowserPane();
  const agentBrowser = browserPane.computer;
  const here = useHere(machines, active ? COMPUTERS_TAB_REFRESH_MS : false);
  const hereKey = here.key;
  const [waking, setWaking] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [terminalFor, setTerminalFor] = useState<string | null>(null);
  const [viewPicks, setViewPicks] = useState<Readonly<Record<string, ComputerView>>>(() =>
    readComputerViewPicks(),
  );
  const [enlarged, setEnlarged] = useState(false);
  const enlargedRef = useRef(enlarged);
  enlargedRef.current = enlarged;
  const inlineSlotRef = useRef<HTMLDivElement | null>(null);
  const [portalHost] = useState<HTMLDivElement | null>(() => {
    if (typeof document === 'undefined') return null;
    const hostEl = document.createElement('div');
    hostEl.dataset.slot = 'computer-screen-portal';
    hostEl.className = 'contents';
    return hostEl;
  });

  const setInlineSlot = useCallback(
    (node: HTMLDivElement | null) => {
      inlineSlotRef.current = node;
      if (
        node !== null &&
        portalHost !== null &&
        !enlargedRef.current &&
        portalHost.parentNode !== node
      ) {
        node.appendChild(portalHost);
      }
    },
    [portalHost],
  );

  useLayoutEffect(() => {
    if (portalHost === null) return;
    if (enlarged) {
      document.body.appendChild(portalHost);
      document.documentElement.dataset.computerEnlarged = 'true';
    } else {
      if (inlineSlotRef.current !== null && portalHost.parentNode !== inlineSlotRef.current) {
        inlineSlotRef.current.appendChild(portalHost);
      }
      delete document.documentElement.dataset.computerEnlarged;
    }
  }, [enlarged, portalHost]);

  useLayoutEffect(() => {
    if (portalHost === null) return;
    return () => {
      delete document.documentElement.dataset.computerEnlarged;
      portalHost.remove();
    };
  }, [portalHost]);

  const host = coordinatorMachine(machines);
  const ordered = host === null ? machines : [host, ...machines.filter((m) => m !== host)];
  const asked = searchParams.get(MACHINE_PARAM);
  // An entry that opens the browser (`pane=browser`: a login card, the browser row) lands on the runner it runs on.
  const browserAsked = searchParams.get(PANE_PARAM) === 'browser';
  const [lastBrowserAsked, setLastBrowserAsked] = useState(browserAsked);
  const [browserDeepLinkPending, setBrowserDeepLinkPending] = useState(browserAsked);
  if (browserAsked !== lastBrowserAsked) {
    setLastBrowserAsked(browserAsked);
    setBrowserDeepLinkPending(browserAsked);
  }
  const deepLink = browserDeepLinkTarget({
    herePending: here.pending,
    computersPending: live && !auth.gateOpen && computersQ.isPending,
    agentBrowserMachineId: agentBrowser?.machine.id ?? null,
    hereKey,
  });
  useEffect(() => {
    if (!browserDeepLinkPending || !deepLink.ready) return;
    if (deepLink.targetKey !== null) {
      setViewPicks(clearComputerViewPick(deepLink.targetKey));
    }
    setBrowserDeepLinkPending(false);
  }, [browserDeepLinkPending, deepLink.ready, deepLink.targetKey]);
  const selected =
    machines.find((machine) => keyOf(machine) === asked) ??
    (browserAsked && agentBrowser !== null
      ? machines.find((machine) => machine.id === agentBrowser.machine.id)
      : undefined) ??
    machines.find((machine) => keyOf(machine) === hereKey) ??
    host;
  const selectedKey = selected === null ? null : keyOf(selected);
  const select = (machine: MachineRow) => {
    setSearchParams((prev) => nextComputerSelectParams(prev, keyOf(machine), selectedKey), {
      replace: true,
    });
  };

  const computers = useMemo(
    () => (computersQ.data ?? []).filter((computer) => computer.kind !== 'browser'),
    [computersQ.data],
  );
  const streamableDesktops = useMemo(() => streamableDesktopMachineIds(machines), [machines]);
  const desktopPrewarmKey = useMemo(
    () => (here.pending ? '' : prewarmDesktopKey(computers, streamableDesktops, hereKey)),
    [computers, streamableDesktops, here.pending, hereKey],
  );
  const computer = selected === null ? null : machineScreenComputer(computers, selected.id);
  const desktopComputer = selected === null ? null : machineDesktopComputer(computers, selected.id);
  const control = useComputerControl({ teamId, computer: desktopComputer ?? computer });
  const [desktopStreams, setDesktopStreams] = useState<Record<string, DesktopLiveStatus>>({});
  const updateDesktopStream = useCallback((computerId: string, status: DesktopLiveStatus) => {
    setDesktopStreams((prev) =>
      prev[computerId] === status ? prev : { ...prev, [computerId]: status },
    );
  }, []);
  const liveDesktopTargets = useMemo(() => {
    const map = new Map<string, { computer: ComputerRecord; machine: MachineRow; name: string }>();
    if (teamId === undefined) return map;
    for (const machine of machines) {
      if (machine.online !== true) continue;
      if (machine.id === undefined || !streamableDesktops.has(machine.id)) continue;
      if (screens?.[keyOf(machine)] !== undefined) continue;
      const target = machineDesktopComputer(computers, machine.id);
      if (target === null) continue;
      map.set(target.id, {
        computer: target,
        machine,
        name: machine.displayName,
      });
    }
    return map;
  }, [computers, machines, screens, streamableDesktops, teamId]);
  const validDesktopIds = useMemo(() => new Set(liveDesktopTargets.keys()), [liveDesktopTargets]);
  const selectedIsHere = selectedKey !== null && hereKey === selectedKey;
  const selectedFixture = selectedKey === null ? undefined : screens?.[selectedKey];
  const selectedBrowser =
    selected !== null &&
    agentBrowser !== null &&
    agentBrowser.machine.id === selected.id &&
    selected.online === true
      ? agentBrowser
      : null;
  const selectedStream =
    desktopComputer !== null && selectedFixture === undefined && teamId !== undefined
      ? (desktopStreams[desktopComputer.id] ?? 'connecting')
      : null;
  const selectedDerived =
    selected === null
      ? null
      : screenStateOf({
          machine: selected,
          computer,
          fixture: selectedFixture,
          stream: selectedStream,
        });
  const selectedDesktopState =
    selectedDerived === 'asleep' && waking === selectedKey ? 'connecting' : selectedDerived;
  const selectedView =
    selected === null || selectedDesktopState === null || selectedKey === null
      ? 'desktop'
      : resolveComputerView({
          online: selected.online === true,
          desktopState: selectedDesktopState,
          isHere: selectedIsHere,
          hasBrowser: selectedBrowser !== null,
          pickedView:
            browserDeepLinkPending && (!deepLink.ready || deepLink.targetKey === selectedKey)
              ? undefined
              : viewPicks[selectedKey],
          browserAsked,
        });
  const activeLiveComputerId =
    active &&
    !here.pending &&
    selected !== null &&
    selectedView !== 'browser' &&
    desktopComputer !== null &&
    teamId !== undefined &&
    validDesktopIds.has(desktopComputer.id)
      ? desktopComputer.id
      : null;
  const [warmPoolIds, setWarmPoolIds] = useState<string[]>([]);
  const resolvedWarmPoolIds = useMemo(
    () =>
      touchWarmDesktopPool(
        warmPoolIds,
        activeLiveComputerId,
        validDesktopIds,
        DEFAULT_WARM_DESKTOP_POOL_LIMIT,
      ),
    [warmPoolIds, activeLiveComputerId, validDesktopIds],
  );
  useEffect(() => {
    setWarmPoolIds((prev) => {
      const next = touchWarmDesktopPool(
        prev,
        activeLiveComputerId,
        validDesktopIds,
        DEFAULT_WARM_DESKTOP_POOL_LIMIT,
      );
      return prev.length === next.length && prev.every((id, index) => id === next[index])
        ? prev
        : next;
    });
  }, [activeLiveComputerId, validDesktopIds]);
  const screen = useScreenControl(control);
  useKeyCommand('desktop.shrink', () => setEnlarged(false), enlarged && !screen.held);
  useEffect(() => {
    if (selectedView === 'browser' && enlarged) setEnlarged(false);
  }, [selectedView, enlarged]);
  useEffect(() => {
    if (
      !active ||
      !live ||
      teamId === undefined ||
      screens !== undefined ||
      desktopPrewarmKey === ''
    ) {
      return;
    }
    for (const id of desktopPrewarmKey.split('\u0000')) {
      prewarmComputerScreen(teamId, id);
    }
  }, [active, live, teamId, screens, desktopPrewarmKey]);
  const loadShellAdapter = useMemo(
    () =>
      createMachineShellAdapter(t('手动终端已就绪；当前未连接执行机终端，按键不会发送到执行机。')),
    [t],
  );

  const body = (() => {
    if (selected === null) return null;
    const key = keyOf(selected);
    const name = selected.displayName;
    const fixture = screens?.[key];
    const isHere = hereKey === key;
    // The Coordinator's browser, when it is open on this runner and the runner is online: the frame can show it.
    const browser =
      agentBrowser !== null && agentBrowser.machine.id === selected.id && selected.online === true
        ? agentBrowser
        : null;
    const live: LiveDesktop | null =
      desktopComputer !== null &&
      liveDesktopTargets.has(desktopComputer.id) &&
      fixture === undefined &&
      teamId !== undefined
        ? {
            teamId,
            computer: desktopComputer,
            leaseId: control.leaseId,
            held: screen.held,
            onStatus: (status) => updateDesktopStream(desktopComputer.id, status),
          }
        : null;
    const stream = live === null ? null : (desktopStreams[live.computer.id] ?? 'connecting');
    const warmPool: WarmDesktopEntry[] =
      teamId === undefined
        ? []
        : [...resolvedWarmPoolIds].sort().flatMap((computerId): WarmDesktopEntry[] => {
            const target = liveDesktopTargets.get(computerId);
            if (target === undefined) return [];
            const isActive = live !== null && live.computer.id === computerId;
            return [
              {
                teamId,
                computer: target.computer,
                machine: target.machine,
                name: target.name,
                leaseId: isActive ? control.leaseId : null,
                held: isActive ? screen.held : false,
                active: isActive,
                onStatus: (nextStatus) => updateDesktopStream(computerId, nextStatus),
              },
            ];
          });
    const derived = screenStateOf({ machine: selected, computer, fixture, stream });
    const desktopState = derived === 'asleep' && waking === key ? 'connecting' : derived;
    const online = selected.online === true;
    const hasBrowser = browser !== null;
    const showViewSwitch = canShowBrowserView({ online, isHere, hasBrowser });
    const view = resolveComputerView({
      online,
      desktopState,
      isHere,
      hasBrowser,
      pickedView:
        browserDeepLinkPending && (!deepLink.ready || deepLink.targetKey === key)
          ? undefined
          : viewPicks[key],
      browserAsked,
    });
    const state: ScreenState = view === 'browser' ? 'browser' : desktopState;
    const pickView = (next: ComputerView) => {
      setBrowserDeepLinkPending(false);
      setViewPicks(saveComputerViewPick(key, next));
      if (next === 'browser') setEnlarged(false);
    };
    const machineSettings =
      selected.id === undefined
        ? null
        : `${settingsHref('machines')}?${new URLSearchParams({ machine: selected.id })}`;
    const terminalOpen = terminalFor === key;
    // 接管 pauses the Coordinator on this computer so the user can act on it: offered while the screen is live, and
    // whenever the computer waits on the user (a login) while its runner is online, stream or not.
    const takeover =
      state === 'live' ||
      (state !== 'browser' &&
        computer?.handoffReason != null &&
        desktopControlOnline(selected, computer));
    const screenFigure = (
      <figure
        data-testid="computer-screen"
        data-state={state}
        data-enlarged={enlarged ? 'true' : undefined}
        className={
          enlarged
            ? 'desktop-titlebar-overlay fixed inset-0 z-(--z-modal) m-0 flex min-w-0 flex-col gap-2 bg-background pt-[max(1rem,var(--titlebar-safe-top))] pr-[max(1rem,env(safe-area-inset-right))] pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))]'
            : 'm-0 flex min-w-0 flex-col gap-1'
        }
      >
        <figcaption
          data-testid="computer-name-row"
          className="flex h-8 items-center gap-1 pointer-coarse:h-12"
        >
          <span
            data-testid="computer-screen-caption"
            className={cn(DRAWER_SECTION_LABEL, 'min-w-0 truncate')}
          >
            {name}
          </span>
          <span aria-hidden="true" className="min-w-0 flex-1 basis-0" />
          <span data-testid="computer-controls" className="contents">
            {showViewSwitch && (
              <span data-testid="computer-view" className="flex flex-none">
                <SegmentedTabs
                  value={view}
                  label={t('桌面或浏览器')}
                  onChange={pickView}
                  options={[
                    { value: 'desktop', label: t('桌面'), testId: 'computer-view-desktop' },
                    { value: 'browser', label: t('浏览器'), testId: 'computer-view-browser' },
                  ]}
                />
              </span>
            )}
            <span
              data-testid="computer-status"
              className="flex h-8 min-w-0 shrink-[1000] flex-wrap justify-end overflow-hidden pl-2"
            >
              <span aria-hidden="true" className="h-8 w-0" />
              {state === 'browser' ? (
                browser !== null ? (
                  <BrowserStatus pane={browserPane} />
                ) : null
              ) : takeover && (state === 'live' || screen.held || control.failed) ? (
                <span className="flex h-8 items-center text-ui whitespace-nowrap text-content-secondary">
                  {screenControlStatus(control, screen.held, t)}
                </span>
              ) : (
                state !== 'offline' && (
                  <RunnerLine
                    machine={selected}
                    computer={computer}
                    controlFailed={control.failed}
                    className="px-0"
                  />
                )
              )}
            </span>
            {state === 'browser' ? (
              browser !== null ? (
                <BrowserAction pane={browserPane} />
              ) : null
            ) : (
              <>
                {takeover && (
                  <Button
                    variant={screen.held ? 'primary' : 'secondary'}
                    size="sm"
                    data-testid="machine-take-over"
                    disabled={control.busy}
                    className="flex-none px-3 pointer-coarse:h-11"
                    onClick={() => screen.want(!screen.held)}
                  >
                    {screen.held ? t('交还') : t('接管')}
                  </Button>
                )}
                {(state === 'live' || enlarged) && (
                  <IconTooltip
                    label={enlarged ? t('缩小') : t('放大')}
                    trigger={
                      <button
                        type="button"
                        data-testid="desktop-screen-enlarge"
                        aria-pressed={enlarged}
                        aria-keyshortcuts={enlarged ? 'Escape' : undefined}
                        className={ICON_BTN}
                        onClick={() => setEnlarged((prev) => !prev)}
                      />
                    }
                  >
                    {enlarged ? (
                      <Minimize2 aria-hidden="true" className="size-4" />
                    ) : (
                      <Maximize2 aria-hidden="true" className="size-4" />
                    )}
                  </IconTooltip>
                )}
              </>
            )}
          </span>
          <MachineMenu
            name={name}
            machineSettings={machineSettings}
            onRename={selected.id === undefined ? null : () => setRenaming(true)}
            terminalOpen={terminalOpen}
            onTerminal={() => setTerminalFor(terminalOpen ? null : key)}
          />
        </figcaption>
        {state === 'browser' &&
          (browser !== null ? (
            <BrowserPane pane={browserPane} wide={wide} onToggleWide={onToggleWide} />
          ) : (
            <div data-testid="computer-screen-frame" className={SCREEN_FRAME}>
              <EmptyState
                testId="computer-screen-empty"
                className="p-0"
                media={<Globe aria-hidden="true" className="size-8 text-content-secondary" />}
                title={runnerRole(selected, isHere, t)}
                description={t('Coordinator 在本机打开浏览器后，会显示在这里')}
              />
            </div>
          ))}
        <ScreenFrame
          state={desktopState}
          hidden={state === 'browser' || !active}
          machine={selected}
          name={name}
          here={isHere}
          fixture={fixture}
          live={live}
          warmPool={warmPool}
          enlarged={enlarged}
          onWake={() => setWaking(key)}
        />
      </figure>
    );
    return (
      <>
        <div ref={setInlineSlot} className="contents" />
        {portalHost !== null ? createPortal(screenFigure, portalHost) : screenFigure}
        {terminalOpen && (
          <OarInspectorShellPanel
            defaultOpen
            className="min-h-72"
            runners={[{ id: key, label: name }]}
            loadAdapter={loadShellAdapter}
            labels={{
              title: t('手动终端'),
              runnerLabel: t('执行机'),
              terminalTitle: t('手动终端'),
              emptyRunners: t('暂无可用的终端'),
              connecting: t('正在连接'),
              connected: t('已连接'),
              closed: t('已关闭'),
              error: t('无法连接手动终端'),
            }}
          />
        )}
        {renaming && selected.id !== undefined && (
          <RenameMachineDialog
            machineId={selected.id}
            name={name}
            onClose={() => setRenaming(false)}
          />
        )}
      </>
    );
  })();

  return (
    <div data-testid="computers-tab" className="flex flex-col gap-3 px-2 pt-1 pb-6">
      <QueryBoundary
        query={query}
        isEmpty={machines.length === 0}
        active={active}
        loadingLabel={t('正在加载执行机')}
        errorTitle={t('执行机未能加载')}
        empty={
          <div className="flex flex-col items-start gap-3 px-3 py-2">
            <p className="m-0 text-ui text-content-secondary">{t('暂无执行机')}</p>
            <Button
              variant="secondary"
              size="sm"
              data-testid="machines-add"
              className="px-3 pointer-coarse:h-11"
              render={<Link to={settingsHref('machines')} />}
            >
              {t('添加执行机')}
            </Button>
          </div>
        }
      >
        {body}
        {!wide && (
          <section data-testid="runner-switcher" aria-label={t('执行机')} className={ROW_STACK}>
            <h3 className={DRAWER_SECTION_LABEL}>
              {t('执行机')}
              <span className="tabular-nums">{machines.length}</span>
            </h3>
            {ordered.map((machine) => (
              <RunnerRow
                key={keyOf(machine)}
                machine={machine}
                current={selected !== null && keyOf(machine) === keyOf(selected)}
                onSelect={() => select(machine)}
              />
            ))}
          </section>
        )}
      </QueryBoundary>
    </div>
  );
}

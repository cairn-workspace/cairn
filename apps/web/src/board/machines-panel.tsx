import type { ComputerRecord } from '@cairn/shared';
import { cn } from 'cn';
import { Maximize2, Minimize2 } from 'lucide-react';
import { type FormEvent, type ReactNode, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useAuth } from '../api/auth.js';
import { useApiMutations, useComputers, useHereMachine } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { useComputerControl } from '../api/use-computer-control.js';
import { EmptyState } from '../components/empty-state.js';
import { ICON_BTN_ICON, IconTooltip, PANE_ICON_BTN } from '../components/icon-tooltip.js';
import { MachineIcon, machineDisplayName } from '../components/machine-label.js';
import { QueryBoundary, type QueryLike } from '../components/query-state.js';
import { SegmentedTabs } from '../components/segmented.js';
import { Button } from '../components/ui/button.js';
import { DIALOG_BUTTON, DialogShell } from '../components/ui/dialog-shell.js';
import { Input } from '../components/ui/input.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { toastError } from '../components/ui/toaster.js';
import type { FixtureScreen, MachineRow } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { OarInspectorShellPanel } from '../oar/inspector-shell-panel.js';
import { createMachineShellAdapter } from '../oar/machine-shell-adapter.js';
import { settingsHref } from '../settings/settings-href.js';
import { BrowserControls, BrowserPane, useBrowserPane } from './browser-pane.js';
import { MachineMenu } from './computer-actions-menu.js';
import {
  DesktopSetup,
  type DesktopSetupState,
  desktopSetupState,
  isDesktopSetupState,
} from './desktop-setup.js';
import { DRAWER_ROW, DRAWER_ROW_CURRENT, DRAWER_SECTION_LABEL, ROW_STACK } from './drawer-rows.js';
import { desktopControlOnline } from './machine-capabilities.js';
import { machineScreenComputer } from './machine-screen-target.js';
import { joinMeta, relativeTime } from './rel-time.js';
import { screenControlStatus, useScreenControl } from './screen-control.js';
import { ThreadLink } from './thread-link.js';
import { PANE_PARAM } from './work-panel.js';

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
  if (computer?.state === 'starting') return { kind: 'quiet', node: t('正在启动') };
  const activity = computer?.activity ?? null;
  if (activity === null || !activity.inUse) return null;
  const linkCls =
    'min-w-0 truncate rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50';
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

// The selected runner's one-line status in the control row above its frame: who is using it, a login it waits on, or a
// failure.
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
// side: a desktop that is not ready says why and offers its fix (`DesktopSetupState`), a ready one shows the desktop,
// and so does a runner that reports no desktop at all (one from before s112). The desktop stream is a backend lane, so
// live data yields offline, connecting or not-streamed; live and asleep come from fixtures until the stream ships.
export type ScreenState =
  | 'browser'
  | 'live'
  | 'asleep'
  | 'connecting'
  | 'offline'
  | 'not-streamed'
  | DesktopSetupState;

export type DesktopScreenState = Exclude<ScreenState, 'browser'>;

export function screenStateOf({
  machine,
  computer,
  fixture,
}: {
  machine: MachineRow;
  computer: ComputerRecord | null;
  fixture: FixtureScreen | undefined;
}): DesktopScreenState {
  if (machine.online !== true) return 'offline';
  const setup = desktopSetupState(machine.capabilities?.desktop);
  if (setup !== null) return setup;
  if (fixture !== undefined) return fixture.state;
  if (computer?.state === 'starting') return 'connecting';
  return 'not-streamed';
}

// Which side of a runner whose Coordinator browser is open the frame shows. The owner's pick wins; else a desktop that
// needs fixing (never hidden behind the browser), else 浏览器 while the agent or the owner is using it, else 桌面.
export type ComputerView = 'desktop' | 'browser';

export function defaultComputerView(
  desktopState: DesktopScreenState,
  browser: ComputerRecord,
): ComputerView {
  if (isDesktopSetupState(desktopState)) return 'desktop';
  const inUse = browser.activity?.inUse === true || browser.controlHolder !== 'none';
  return inUse ? 'browser' : 'desktop';
}

const MACHINE_PARAM = 'machine';

const keyOf = (machine: MachineRow) => machine.id ?? machine.name;

// The runner on the computer this page is open on, as the server matches it; fixtures put it on the local runner.
// `pending` holds while the first answer is on its way, so the tab does not draw one runner and then jump to another.
function useHere(
  machines: readonly MachineRow[],
  refetchIntervalMs: number,
): { key: string | null; pending: boolean } {
  const { live, teamId } = useLiveData();
  const hereQ = useHereMachine(teamId, live, refetchIntervalMs);
  const here = live
    ? machines.find((machine) => machine.id !== undefined && machine.id === hereQ.data)
    : machines.find((machine) => machine.kind === 'local');
  return { key: here === undefined ? null : keyOf(here), pending: live && hereQ.isLoading };
}

// The frame: a 16:10 sheet inside the drawer sheet (V37, Rex's window material), r10 with the sheet edge.
const SCREEN_FRAME_BASE =
  'relative flex aspect-[16/10] w-full flex-none flex-col items-center justify-center gap-2 rounded-(--radius-sheet) bg-background px-6 text-center shadow-(--sheet-edge)';
const SCREEN_FRAME = cn(SCREEN_FRAME_BASE, 'overflow-hidden');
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

function ScreenFrame({
  state,
  machine,
  name,
  here,
  fixture,
  onWake,
}: {
  state: DesktopScreenState;
  machine: MachineRow;
  name: string;
  // The runner is on the computer this page is open on: its empty frame names it 本机.
  here: boolean;
  fixture: FixtureScreen | undefined;
  onWake: () => void;
}) {
  const { t } = useI18n();
  const seen = machine.lastSeenAt ?? 0;
  const desktop = machine.capabilities?.desktop;
  if (isDesktopSetupState(state) && desktop !== undefined) {
    return (
      <div data-testid="computer-screen-frame" className={SETUP_FRAME}>
        <DesktopSetup state={state} machine={machine} name={name} desktop={desktop} />
      </div>
    );
  }
  if (state === 'not-streamed') {
    return (
      <div data-testid="computer-screen-frame" className={SCREEN_FRAME}>
        <EmptyState
          testId="computer-screen-empty"
          className="p-0"
          media={<MachineIcon machine={machine} className="size-8" />}
          title={runnerRole(machine, here, t)}
          description={t('这台执行机的桌面接通后，会显示在这里')}
        />
      </div>
    );
  }
  return (
    <div
      data-testid="computer-screen-frame"
      data-fixture={fixture !== undefined ? '' : undefined}
      className={SCREEN_FRAME}
    >
      {state === 'live' && fixture?.image !== undefined ? (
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
  const name = machineDisplayName(machine);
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
        data-mark={online ? 'online' : 'idle'}
        data-mark-size="s"
        className="grow-light"
      />
      <span className="min-w-0 flex-1 truncate" title={name}>
        {name}
      </span>
      {!online && (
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
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const auth = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const computersQ = useComputers(teamId, live && !auth.gateOpen, COMPUTERS_TAB_REFRESH_MS);
  const browserPane = useBrowserPane();
  const agentBrowser = browserPane.computer;
  const here = useHere(machines, COMPUTERS_TAB_REFRESH_MS);
  const hereKey = here.key;
  const [waking, setWaking] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [terminalFor, setTerminalFor] = useState<string | null>(null);
  const [viewPicks, setViewPicks] = useState<Readonly<Record<string, ComputerView>>>({});

  const host = coordinatorMachine(machines);
  const ordered = host === null ? machines : [host, ...machines.filter((m) => m !== host)];
  const asked = searchParams.get(MACHINE_PARAM);
  // An entry that opens the browser (`pane=browser`: a login card, the browser row) lands on the runner it runs on.
  const browserAsked = searchParams.get(PANE_PARAM) === 'browser';
  const selected =
    machines.find((machine) => keyOf(machine) === asked) ??
    (browserAsked && agentBrowser !== null
      ? machines.find((machine) => machine.id === agentBrowser.machine.id)
      : undefined) ??
    machines.find((machine) => keyOf(machine) === hereKey) ??
    host;
  const select = (machine: MachineRow) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set(MACHINE_PARAM, keyOf(machine));
        return next;
      },
      { replace: true },
    );
  };

  const computers = (computersQ.data ?? []).filter((computer) => computer.kind !== 'browser');
  const computer = selected === null ? null : machineScreenComputer(computers, selected.id);
  const control = useComputerControl({ teamId, computer });
  const screen = useScreenControl(control);
  const loadShellAdapter = useMemo(
    () =>
      createMachineShellAdapter(t('手动终端已就绪；当前未连接执行机终端，按键不会发送到执行机。')),
    [t],
  );

  const body = (() => {
    if (selected === null) return null;
    const key = keyOf(selected);
    const name = machineDisplayName(selected);
    const fixture = screens?.[key];
    const isHere = hereKey === key;
    // The Coordinator's browser, when it is open on this runner and the runner is online: the frame can show it.
    const browser =
      agentBrowser !== null && agentBrowser.machine.id === selected.id && selected.online === true
        ? agentBrowser
        : null;
    const derived = screenStateOf({ machine: selected, computer, fixture });
    const desktopState = derived === 'asleep' && waking === key ? 'connecting' : derived;
    const view: ComputerView =
      browser === null
        ? 'desktop'
        : (viewPicks[key] ??
          (browserAsked ? 'browser' : defaultComputerView(desktopState, browser)));
    const state: ScreenState = view === 'browser' ? 'browser' : desktopState;
    const pickView = (next: ComputerView) => {
      setViewPicks((picks) => ({ ...picks, [key]: next }));
      if (next === 'desktop' && wide) onToggleWide();
    };
    const machineSettings =
      selected.id === undefined
        ? null
        : `${settingsHref('machines')}?${new URLSearchParams({ machine: selected.id })}`;
    const caption =
      state === 'browser'
        ? t('Coordinator 的浏览器')
        : state === 'not-streamed' || isDesktopSetupState(state)
          ? name
          : t('{name} 的屏幕', { name });
    const terminalOpen = terminalFor === key;
    // 接管 pauses the Coordinator on this computer so the user can act on it: offered while the screen is live, and
    // whenever the computer waits on the user (a login) while its runner is online, stream or not.
    const takeover =
      state === 'live' ||
      (state !== 'browser' &&
        computer?.handoffReason != null &&
        desktopControlOnline(selected, computer));
    return (
      <>
        <figure
          data-testid="computer-screen"
          data-state={state}
          className="m-0 flex min-w-0 flex-col gap-1"
        >
          <figcaption className="flex h-8 items-center gap-1">
            <span
              data-testid="computer-screen-caption"
              className={cn(DRAWER_SECTION_LABEL, 'min-w-0 flex-1 truncate')}
            >
              {caption}
            </span>
            {state === 'browser' && (
              <IconTooltip
                label={wide ? t('收起浏览器宽度') : t('展开浏览器')}
                side="bottom"
                trigger={
                  <Button
                    variant="ghost"
                    size="icon"
                    data-testid="browser-expand-wide"
                    aria-pressed={wide}
                    aria-label={wide ? t('收起浏览器宽度') : t('展开浏览器')}
                    onClick={onToggleWide}
                    className={PANE_ICON_BTN}
                  />
                }
              >
                {wide ? (
                  <Minimize2 aria-hidden="true" className={ICON_BTN_ICON} strokeWidth={1.75} />
                ) : (
                  <Maximize2 aria-hidden="true" className={ICON_BTN_ICON} strokeWidth={1.75} />
                )}
              </IconTooltip>
            )}
            <MachineMenu
              name={name}
              machineSettings={machineSettings}
              onRename={selected.id === undefined ? null : () => setRenaming(true)}
              terminalOpen={terminalOpen}
              onTerminal={() => setTerminalFor(terminalOpen ? null : key)}
            />
          </figcaption>
          <div
            data-testid="computer-controls"
            className="flex h-11 flex-none items-center gap-3 pl-3 pointer-coarse:h-12"
          >
            {browser !== null && (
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
            {state === 'browser' ? (
              <BrowserControls pane={browserPane} />
            ) : (
              <>
                {takeover && (state === 'live' || screen.held || control.failed) ? (
                  <span className="min-w-0 flex-1 truncate text-ui text-content-secondary">
                    {screenControlStatus(control, screen.held, t)}
                  </span>
                ) : (
                  <span className="flex min-w-0 flex-1">
                    {state !== 'offline' && (
                      <RunnerLine
                        machine={selected}
                        computer={computer}
                        controlFailed={control.failed}
                        className="px-0"
                      />
                    )}
                  </span>
                )}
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
              </>
            )}
          </div>
          {state === 'browser' ? (
            <BrowserPane pane={browserPane} />
          ) : (
            <ScreenFrame
              state={state}
              machine={selected}
              name={name}
              here={isHere}
              fixture={fixture}
              onWake={() => setWaking(key)}
            />
          )}
        </figure>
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
        query={query === undefined || !here.pending ? query : { ...query, isPending: true }}
        isEmpty={machines.length === 0}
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

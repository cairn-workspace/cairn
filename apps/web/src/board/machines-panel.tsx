import type { ComputerRecord, ComputerStep } from '@cairn/shared';
import { cn } from 'cn';
import { Laptop, Monitor, Plus } from 'lucide-react';
import {
  type FormEvent,
  Fragment,
  type ReactElement,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link, useLocation } from 'react-router';
import { useAuth } from '../api/auth.js';
import { useApiMutations, useComputerSteps, useComputers } from '../api/hooks.js';
import { useAgyRuntimeInventory } from '../api/oar-runtimes.js';
import { useLiveData } from '../api/provider.js';
import { useComputerControl } from '../api/use-computer-control.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { ListCard } from '../components/list-card.js';
import { MachineIcon, machineDisplayName } from '../components/machine-label.js';
import { QueryBoundary, type QueryLike } from '../components/query-state.js';
import { SidePanel, SidePanelHead, SidePanelTitle } from '../components/side-panel.js';
import { Button } from '../components/ui/button.js';
import {
  DIALOG_PRIMARY_BUTTON,
  DIALOG_TEXT_BUTTON,
  DialogShell,
} from '../components/ui/dialog-shell.js';
import { Input } from '../components/ui/input.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs.js';
import { toastError } from '../components/ui/toaster.js';
import type { MachineRow } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { OarInspectorShellPanel } from '../oar/inspector-shell-panel.js';
import { createMachineShellAdapter } from '../oar/machine-shell-adapter.js';
import { settingsHref } from '../settings/settings-href.js';
import { BrowserPane, useAgentBrowser } from './browser-pane.js';
import { MachineMenu } from './computer-actions-menu.js';
import { fleetStatus, fleetStatusLine } from './fleet-status.js';
import { desktopControlOnline } from './machine-capabilities.js';
import { type AgyStatusTone, summarizeAgyRuntime } from './machine-runtime-status.js';
import { machineScreenComputer } from './machine-screen-target.js';
import { hasScreenTile, MachineScreenTile } from './machine-screen-tile.js';
import { MachineStepPanel } from './machine-step-panel.js';
import { joinMeta, relativeTime } from './rel-time.js';
import { useScreenControl } from './screen-control.js';
import { ThreadLink } from './thread-link.js';

type MachineView = 'desktop' | 'browser' | 'terminal';

const MACHINE_VIEW_TABS: readonly { value: MachineView; labelKey: string; testId: string }[] = [
  { value: 'desktop', labelKey: '实况桌面', testId: 'machine-view-desktop' },
  { value: 'browser', labelKey: '浏览器视口', testId: 'machine-view-browser' },
  { value: 'terminal', labelKey: '手动终端', testId: 'machine-view-terminal' },
];

const STATUS_TONE_CLS: Record<AgyStatusTone, string> = {
  normal: 'text-foreground',
  quiet: 'text-content-tertiary',
  wait: 'text-(--waiting-ink)',
  fail: 'text-destructive',
};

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

function StatusDot({ online, className }: { online: boolean; className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-testid="machine-status-dot"
      data-online={online}
      className={cn(
        'grow-light block size-1.5 flex-none rounded-full',
        online ? 'bg-running' : 'rounded-full border border-content-tertiary bg-background',
        className,
      )}
    />
  );
}

function MachineGlyph({ machine, clean = false }: { machine: MachineRow; clean?: boolean }) {
  return (
    <span className="relative flex flex-none text-content-secondary">
      <MachineIcon machine={machine} className="size-5" />
      {!clean && (
        <StatusDot
          online={machine.online === true}
          className="absolute -right-0.5 -bottom-0.5 ring-2 ring-background"
        />
      )}
    </span>
  );
}

const COMPUTERS_PANEL_REFRESH_MS = 5_000;

export function MachineChip({
  machines,
  open,
  onToggle,
  round = false,
}: {
  machines: readonly MachineRow[];
  open: boolean;
  onToggle: () => void;
  round?: boolean;
}) {
  const { t } = useI18n();
  const host = coordinatorMachine(machines);
  const fleet = fleetStatus(machines);
  const label = joinMeta([
    t('执行机'),
    host === null ? null : machineDisplayName(host),
    fleetStatusLine(fleet, t),
  ]);
  return (
    <IconTooltip
      label={label}
      side="bottom"
      trigger={
        <Button
          variant="ghost"
          size="icon"
          aria-pressed={open}
          onClick={onToggle}
          data-testid="machines-button"
          className={cn(
            'relative text-content-tertiary hover:text-foreground aria-pressed:bg-(--hover-1) aria-pressed:text-foreground',
            round &&
              'size-11.5 rounded-full bg-popover text-foreground shadow-(--e2) hover:bg-popover dark:hover:bg-popover aria-pressed:bg-(--hover-1) dark:aria-pressed:bg-(--hover-1)',
          )}
        />
      }
    >
      <Laptop aria-hidden="true" className={round ? 'size-5.5' : undefined} />
      {fleet.online + fleet.offline > 0 && (
        <span
          aria-hidden="true"
          data-slot="fleet-badge"
          data-fleet={fleet.offline > 0 ? 'offline' : 'online'}
          className={cn(
            'absolute size-2 rounded-full ring-2',
            round ? 'right-2.5 bottom-3 ring-popover' : 'right-1 bottom-1.5 ring-background',
            fleet.online === 0
              ? cn(
                  'rounded-full border bg-background',
                  fleet.offline > 0 ? 'border-destructive' : 'border-content-tertiary',
                )
              : fleet.offline > 0
                ? 'bg-destructive'
                : 'bg-running',
          )}
        />
      )}
    </IconTooltip>
  );
}

const ROW_CLS =
  'h-auto w-full justify-start gap-5 rounded-none py-2 pr-4 pl-5 text-left font-normal whitespace-normal hover:bg-(--menu-hover) dark:hover:bg-(--menu-hover)';

const LINE_ROW_CLS = 'h-9 py-0 pointer-coarse:h-11';

function LineRow({
  icon,
  label,
  render,
}: {
  icon: ReactNode;
  label: string;
  render: ReactElement;
}) {
  return (
    <Button variant="ghost" render={render} className={cn(ROW_CLS, LINE_ROW_CLS)}>
      <span className="flex flex-none text-content-secondary">{icon}</span>
      <span className="min-w-0 flex-1 truncate text-ui text-foreground">{label}</span>
    </Button>
  );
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
          <Button variant="ghost" className={DIALOG_TEXT_BUTTON} onClick={onClose}>
            {t('取消')}
          </Button>
          <Button
            type="submit"
            form={RENAME_FORM}
            className={DIALOG_PRIMARY_BUTTON}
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
  quiet: 'text-content-tertiary',
};

/**
 * One machine's interactive surface. Each tab owns its own component tree;
 * leaving the terminal tab (or closing the surface) disposes that machine's
 * xterm instance through the shell panel lifecycle. No CUA decorations are
 * layered over the existing screen or browser components.
 */
function MachineSurface({
  machine,
  name,
  computer,
  control: _control,
  screen: _screen,
  teamId,
  view,
  onViewChange,
  onClose,
}: {
  machine: MachineRow;
  name: string;
  computer: ComputerRecord | null;
  control: ReturnType<typeof useComputerControl>;
  screen: ReturnType<typeof useScreenControl>;
  teamId: string | undefined;
  view: MachineView;
  onViewChange: (view: MachineView) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const agentBrowser = useAgentBrowser();
  const loadShellAdapter = useMemo(
    () =>
      createMachineShellAdapter(t('手动终端已就绪；当前未连接执行机终端，按键不会发送到执行机。')),
    [t],
  );
  const _screenLive =
    computer !== null && teamId !== undefined && desktopControlOnline(machine, computer);
  const browserHere = agentBrowser !== null && agentBrowser.machine.id === machine.id;

  return (
    <Tabs
      value={view}
      onValueChange={(next) => onViewChange(next as MachineView)}
      data-testid="machine-surface"
      className="flex min-w-0 flex-col gap-2 border-t border-border px-3 py-3"
    >
      <TabsList
        variant="line"
        aria-label={t('执行机交互面板')}
        data-testid="machine-surface-tabs"
        className="flex w-full justify-start gap-1 overflow-x-auto border-b border-border"
      >
        {MACHINE_VIEW_TABS.map((tab) => (
          <TabsTrigger
            key={tab.value}
            value={tab.value}
            data-testid={tab.testId}
            className="h-8 flex-none px-2.5 text-caption text-content-secondary data-active:text-foreground pointer-coarse:h-11"
          >
            {t(tab.labelKey)}
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent value="desktop" data-testid="machine-surface-desktop" className="min-h-0">
        <p
          data-testid="machine-desktop-unavailable"
          className="m-0 px-1 py-6 text-ui text-content-tertiary"
        >
          {t('这台执行机的桌面不可用')}
        </p>
      </TabsContent>
      <TabsContent value="browser" data-testid="machine-surface-browser" className="min-h-0">
        {agentBrowser === null ? (
          <p
            data-testid="machine-browser-empty"
            className="m-0 px-1 py-6 text-ui text-content-tertiary"
          >
            {t('Coordinator 尚未打开浏览器')}
          </p>
        ) : browserHere ? (
          <BrowserPane hosted onClose={onClose} onShowChat={onClose} />
        ) : (
          <p
            data-testid="machine-browser-empty"
            className="m-0 px-1 py-6 text-ui text-content-tertiary"
          >
            {t('这台执行机没有浏览器会话')}
          </p>
        )}
      </TabsContent>
      <TabsContent value="terminal" data-testid="machine-surface-terminal" className="min-h-0">
        <OarInspectorShellPanel
          className="min-h-72"
          runners={[{ id: machine.id ?? machine.name, label: name }]}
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
      </TabsContent>
    </Tabs>
  );
}

function MachineCard({
  machine,
  computer,
  step,
  stepsSettled,
  teamId,
  openScreen,
}: {
  machine: MachineRow;
  computer: ComputerRecord | null;
  step: ComputerStep | null;
  stepsSettled: boolean;
  teamId: string | undefined;
  openScreen: boolean;
}) {
  const { t } = useI18n();
  const [surfaceOpen, setSurfaceOpen] = useState(false);
  const [view, setView] = useState<MachineView>('desktop');
  const [renaming, setRenaming] = useState(false);
  const [screenRequested, setScreenRequested] = useState(openScreen);
  const control = useComputerControl({ teamId, computer });
  const screen = useScreenControl(control);
  const screenLive =
    computer !== null && teamId !== undefined && desktopControlOnline(machine, computer);
  const name = machineDisplayName(machine);
  const machineSettings =
    machine.id === undefined
      ? null
      : `${settingsHref('machines')}?${new URLSearchParams({ machine: machine.id })}`;
  const line = useCardLine({
    machine,
    computer,
    controlFailed: control.failed,
  });
  const openView = (next: MachineView) => {
    setView(next);
    setSurfaceOpen(true);
  };
  const watch = screenLive ? () => openView('desktop') : null;
  const takeOver = () => {
    screen.want(true);
    openView('desktop');
  };

  const wasScreenLive = useRef(screenLive);
  useEffect(() => {
    if (wasScreenLive.current && !screenLive && view === 'desktop') setSurfaceOpen(false);
    wasScreenLive.current = screenLive;
  }, [screenLive, view]);

  useEffect(() => {
    if (!screenRequested || !screenLive) return;
    setView('desktop');
    setSurfaceOpen(true);
    setScreenRequested(false);
  }, [screenRequested, screenLive]);

  return (
    <div data-testid="machine-card" className="flex flex-col">
      <div className="flex min-h-14 items-center gap-3 py-2 pr-3 pl-4">
        {hasScreenTile(machine) ? (
          <MachineScreenTile
            machine={machine}
            name={name}
            onWatch={watch}
            dot={
              <StatusDot
                online={machine.online === true}
                className="absolute -right-0.5 -bottom-0.5 ring-2 ring-background"
              />
            }
          />
        ) : (
          <MachineGlyph machine={machine} clean />
        )}
        <span data-testid="machine-list-row" className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-ui text-foreground" title={name}>
            {name}
          </span>
          {line !== null && (
            <span
              data-testid="machine-line"
              data-line={line.kind}
              title={line.title}
              className={cn('flex min-w-0 truncate text-meta tabular-nums', LINE_INK[line.kind])}
            >
              {line.node}
            </span>
          )}
        </span>
        {screenLive && !surfaceOpen && computer?.handoffReason != null && (
          <Button
            variant="outline"
            size="sm"
            data-testid="machine-take-over"
            className="flex-none px-3 pointer-coarse:h-11"
            onClick={takeOver}
          >
            {t('接管')}
          </Button>
        )}
        <IconTooltip
          label={t('交互面板')}
          trigger={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-pressed={surfaceOpen}
              data-testid="machine-interact"
              className="flex-none text-content-tertiary hover:text-foreground aria-pressed:bg-(--hover-1) aria-pressed:text-foreground pointer-coarse:size-11"
              onClick={() => setSurfaceOpen((open) => !open)}
            />
          }
        >
          <Monitor aria-hidden="true" className="size-5" strokeWidth={1.75} />
        </IconTooltip>
        <MachineMenu
          machineName={name}
          settingsHref={machineSettings}
          onRename={machine.id === undefined ? null : () => setRenaming(true)}
          onWatch={watch}
        />
      </div>
      {step !== null && machine.online === true && (
        <MachineStepPanel
          key={step.machineId}
          step={step}
          noScreenPermission={machine.capabilities?.hostPermissions?.screenRecording === 'denied'}
          settingsHref={machineSettings}
          onWatch={watch}
          growOnMount={stepsSettled}
        />
      )}
      {surfaceOpen && (
        <MachineSurface
          machine={machine}
          name={name}
          computer={computer}
          control={control}
          screen={screen}
          teamId={teamId}
          view={view}
          onViewChange={setView}
          onClose={() => setSurfaceOpen(false)}
        />
      )}
      {renaming && machine.id !== undefined && (
        <RenameMachineDialog
          machineId={machine.id}
          name={name}
          onClose={() => setRenaming(false)}
        />
      )}
    </div>
  );
}

export function MachinesPanel({
  machines,
  onClose,
  query,
  hosted = false,
  embedded = false,
}: {
  machines: readonly MachineRow[];
  onClose: () => void;
  query?: QueryLike;
  hosted?: boolean;
  embedded?: boolean;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const auth = useAuth();
  const { search } = useLocation();
  const computersQ = useComputers(teamId, live && !auth.gateOpen, COMPUTERS_PANEL_REFRESH_MS);
  const stepsQ = useComputerSteps(teamId, live && !auth.gateOpen);
  const runtimeQ = useAgyRuntimeInventory(live && !auth.gateOpen);
  const runtime = summarizeAgyRuntime(runtimeQ.data);
  const stepsSettled = useRef(false);
  useEffect(() => {
    if (stepsQ.isFetched) stepsSettled.current = true;
  }, [stepsQ.isFetched]);
  const params = new URLSearchParams(search);
  const linkedMachine = params.get('screen') === '1' ? params.get('machine') : null;
  const computers = (computersQ.data ?? []).filter((computer) => computer.kind !== 'browser');
  const host = coordinatorMachine(machines);
  const ordered = host === null ? machines : [host, ...machines.filter((m) => m !== host)];
  const computerFor = (machine: MachineRow): ComputerRecord | null =>
    machineScreenComputer(computers, machine.id);
  const stepFor = (machine: MachineRow): ComputerStep | null =>
    stepsQ.data?.find((step) => step.machineId === machine.id) ?? null;
  const keyOf = (machine: MachineRow) => machine.id ?? machine.name;
  const addRow = (
    <div data-testid="machines-add">
      <LineRow
        icon={<Plus aria-hidden="true" className="size-5.5" />}
        label={t('添加执行机')}
        render={<Link to={settingsHref('machines')} />}
      />
    </div>
  );

  const listBody = (
    <div
      className={cn(
        embedded
          ? 'flex flex-col gap-3'
          : 'flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 pb-6',
        !embedded && (hosted ? 'pt-3' : 'pt-1'),
      )}
    >
      {!embedded && !auth.gateOpen && (
        <ListCard outlined className="flex-none">
          <div className="flex flex-col gap-2 px-4 py-3">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className="text-ui font-medium">{t('AGY 运行时')}</span>
              <span className="min-w-0 truncate text-meta text-content-tertiary">
                {t('来自最近一次执行机上报，非本机实时探测')}
              </span>
            </div>
            <QueryBoundary
              query={runtimeQ}
              isEmpty={false}
              empty={null}
              loadingLabel={t('正在加载运行时状态')}
              errorTitle={t('运行时状态未能加载')}
              skeletonRows={4}
            >
              <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-meta">
                {runtime.lines.map((line) => (
                  <Fragment key={line.key}>
                    <span className="text-content-tertiary">{t(line.labelKey)}</span>
                    <span
                      data-testid={`machine-agy-${line.key}`}
                      title={line.detail}
                      className={cn('truncate tabular-nums', STATUS_TONE_CLS[line.tone])}
                    >
                      {t(line.valueKey, line.vars)}
                    </span>
                  </Fragment>
                ))}
              </div>
              <p
                role="status"
                data-testid="machine-agy-guidance"
                className="m-0 min-h-5 text-meta text-(--waiting-ink)"
              >
                {t(runtime.guidanceKey)}
              </p>
            </QueryBoundary>
          </div>
        </ListCard>
      )}
      <QueryBoundary
        query={query}
        isEmpty={machines.length === 0}
        loadingLabel={t('正在加载执行机')}
        errorTitle={t('执行机未能加载')}
        empty={
          <ListCard outlined className="flex-none">
            {addRow}
          </ListCard>
        }
      >
        <ListCard outlined className="flex-none">
          {ordered.map((machine) => (
            <MachineCard
              key={keyOf(machine)}
              machine={machine}
              computer={computerFor(machine)}
              step={stepFor(machine)}
              stepsSettled={stepsSettled.current}
              teamId={teamId}
              openScreen={linkedMachine !== null && keyOf(machine) === linkedMachine}
            />
          ))}
          {addRow}
        </ListCard>
      </QueryBoundary>
    </div>
  );
  if (hosted) return listBody;
  return (
    <SidePanel label={t('执行机')} onDismiss={onClose}>
      <SidePanelHead closeLabel={t('关闭')} onClose={onClose}>
        <SidePanelTitle>{t('执行机')}</SidePanelTitle>
      </SidePanelHead>
      {listBody}
    </SidePanel>
  );
}

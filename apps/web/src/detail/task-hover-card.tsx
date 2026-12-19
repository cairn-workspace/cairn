import type { TodoExecution, TodoWaitingOn } from '@cairn/shared';
import { cn } from 'cn';
import { Terminal } from 'lucide-react';
import {
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useModelCatalog } from '../api/conversation-model.js';
import { useMachines, useProjects } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { ProjectAvatar } from '../board/project-avatar.js';
import { relativeTime } from '../board/rel-time.js';
import { MachineIdentityContext } from '../components/machine-identity-context.js';
import { MachineIcon, useMachineNameOf } from '../components/machine-label.js';
import { ModelIdentity } from '../components/model-identity.js';
import { TaskGlyph } from '../components/task-glyph.js';
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover.js';
import { ShimmerText } from '../components/ui/shimmer-text.js';
import { type StatusTone, statusTonePill } from '../components/ui/status-chip.js';
import { taskExecutionDisplay } from '../coordinator/task-execution-display.js';
import { useI18n } from '../i18n/provider.js';
import { taskStatus } from '../phase.js';
import type { Phase } from '../types/records.js';

const COLD_DELAY = 200;
const WARM_WINDOW = 600;
const CLICK_COOLDOWN = 450;
const SCROLL_COOLDOWN = 220;
interface HoverCardHandle {
  hide: () => void;
  onScroll: () => void;
  containsTrigger: (target: Node) => boolean;
}

const hoverCards: {
  open: number;
  lastClosedAt: number;
  suppressUntil: number;
  active: HoverCardHandle | null;
  pending: HoverCardHandle | null;
} = { open: 0, lastClosedAt: 0, suppressUntil: 0, active: null, pending: null };

let scrollListening = false;

function handleHoverCardsScroll(event: Event): void {
  const target = event.target;
  for (const slot of [hoverCards.pending, hoverCards.active]) {
    if (slot === null) continue;
    if (target instanceof Node && target !== document && !slot.containsTrigger(target)) {
      continue;
    }
    slot.onScroll();
  }
}

function syncScrollListener(): void {
  if (typeof window === 'undefined') return;
  const shouldListen = hoverCards.pending !== null || hoverCards.active !== null;
  if (shouldListen && !scrollListening) {
    scrollListening = true;
    window.addEventListener('scroll', handleHoverCardsScroll, { capture: true, passive: true });
  } else if (!shouldListen && scrollListening) {
    scrollListening = false;
    window.removeEventListener('scroll', handleHoverCardsScroll, { capture: true });
  }
}

export function dismissTaskHoverCard(): void {
  hoverCards.pending?.hide();
  hoverCards.active?.hide();
  hoverCards.lastClosedAt = 0;
  syncScrollListener();
}

export function createWarmHoverCardController(
  setOpen: (open: boolean) => void,
  getTriggerEl?: () => HTMLElement | null,
) {
  let shown = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const containsTrigger = (target: Node): boolean => {
    const triggerEl = getTriggerEl?.() ?? null;
    return triggerEl === null || target.contains(triggerEl);
  };
  const clearPending = () => {
    clearTimeout(timer);
    timer = undefined;
    if (hoverCards.pending === pendingHandle) hoverCards.pending = null;
    syncScrollListener();
  };
  const hide = (recordWarm = true) => {
    clearPending();
    if (!shown) return;
    shown = false;
    hoverCards.open = Math.max(0, hoverCards.open - 1);
    if (hoverCards.active === activeHandle) hoverCards.active = null;
    if (recordWarm) hoverCards.lastClosedAt = Date.now();
    syncScrollListener();
    setOpen(false);
  };
  const closeOnClick = () => {
    hoverCards.pending?.hide();
    hoverCards.suppressUntil = Date.now() + CLICK_COOLDOWN;
    if (hoverCards.active !== null && hoverCards.active !== activeHandle) hoverCards.active.hide();
    hide(false);
    hoverCards.lastClosedAt = 0;
  };
  const onScroll = () => {
    hoverCards.pending?.hide();
    hoverCards.suppressUntil = Date.now() + SCROLL_COOLDOWN;
    hide(false);
    hoverCards.lastClosedAt = 0;
  };
  const pendingHandle: HoverCardHandle = {
    hide: clearPending,
    onScroll,
    containsTrigger,
  };
  const activeHandle: HoverCardHandle = {
    hide: () => hide(true),
    onScroll,
    containsTrigger,
  };
  const show = () => {
    clearPending();
    if (hoverCards.active !== null && hoverCards.active !== activeHandle) hoverCards.active.hide();
    shown = true;
    hoverCards.open += 1;
    hoverCards.active = activeHandle;
    syncScrollListener();
    setOpen(true);
  };
  const onOpenChange = (
    next: boolean,
    details?: { reason?: string; cancel?: () => void; allowPropagation?: () => void },
  ) => {
    if (details?.reason === 'trigger-press') {
      details.cancel?.();
      closeOnClick();
      return;
    }
    if (!next) {
      if (details?.reason === 'escape-key') details.allowPropagation?.();
      return hide();
    }
    if (Date.now() < hoverCards.suppressUntil) {
      details?.cancel?.();
      return;
    }
    if (shown) return;
    const warm = hoverCards.open > 0 || Date.now() - hoverCards.lastClosedAt < WARM_WINDOW;
    clearPending();
    if (warm) show();
    else {
      hoverCards.pending = pendingHandle;
      syncScrollListener();
      timer = setTimeout(show, COLD_DELAY);
    }
  };
  return {
    onOpenChange,
    onPointerLeave: () => {
      clearPending();
      if (shown) hide(true);
    },
    onClick: closeOnClick,
    onScroll,
    dispose: () => hide(false),
  };
}

export function useWarmHoverCard(triggerRef?: RefObject<HTMLElement | null>) {
  const [open, setOpen] = useState(false);
  const controllerRef = useRef<ReturnType<typeof createWarmHoverCardController> | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = createWarmHoverCardController(
      setOpen,
      () => triggerRef?.current ?? null,
    );
  }
  const controller = controllerRef.current;
  useEffect(() => controller.dispose, [controller]);
  return {
    root: { open, onOpenChange: controller.onOpenChange },
    onPointerLeave: controller.onPointerLeave,
    onClick: controller.onClick,
  };
}

interface HoverMetaRow {
  slot: string;
  label: string;
  value: string;
  content: ReactNode;
}

function staggerStyle(index: number): CSSProperties {
  return { '--stagger': index } as CSSProperties;
}

export interface TaskHoverCardData {
  label: string;
  phase?: Phase | undefined;
  phaseAt?: number | undefined;
  now?: number | undefined;
  ageText?: string | undefined;
  projectId?: string | undefined;
  projectName?: string | undefined;
  execution?: TodoExecution | undefined;
  failureCause?: string | undefined;
  waitingOn?: TodoWaitingOn | undefined;
  waitNotice?: string | null | undefined;
  statusLabel?: string | undefined;
  statusTone?: StatusTone | undefined;
  statusGlyph?: ReactNode | undefined;
}

export function TaskHoverCardBody({
  label,
  phase,
  phaseAt,
  now,
  ageText,
  projectId,
  projectName,
  execution,
  failureCause,
  waitingOn,
  waitNotice = null,
  statusLabel,
  statusTone,
  statusGlyph,
}: TaskHoverCardData) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const { options: catalog } = useModelCatalog(true);
  const liveProject = useProjects(teamId, live, { includeArchived: true }).data?.find(
    (p) => p.id === projectId,
  );
  const resolvedProjectName = liveProject?.name ?? projectName ?? null;
  const liveMachines = useMachines(teamId, live).data ?? [];
  const contextMachines = useContext(MachineIdentityContext);
  const machines = liveMachines.length > 0 ? liveMachines : contextMachines;
  const machineNameOf = useMachineNameOf();

  const exec = taskExecutionDisplay(execution, catalog);
  const machineId = exec?.machineId ?? waitingOn?.waitingFor?.machineId ?? null;
  const machine = machineId !== null ? machines.find((m) => m.id === machineId) : undefined;
  const fallbackName =
    machineId !== null
      ? machineNameOf(machineId, waitingOn?.waitingFor?.name ?? '')
      : (waitingOn?.waitingFor?.name ?? '');
  const machineName = machine?.displayName ?? (fallbackName !== '' ? fallbackName : null);
  const age = phaseAt !== undefined ? relativeTime(phaseAt, now ?? Date.now(), t) : (ageText ?? '');

  const baseStatus = phase === undefined ? null : taskStatus(phase);
  const resolvedTone = statusTone ?? baseStatus?.tone ?? null;
  const resolvedWord = statusLabel ?? (baseStatus !== null ? t(baseStatus.word) : null);
  const resolvedGlyph =
    statusGlyph !== undefined ? (
      statusGlyph
    ) : phase !== undefined ? (
      <TaskGlyph phase={phase} onTint className="size-3.5 shrink-0" />
    ) : null;
  const running =
    statusTone !== undefined
      ? statusTone === 'running'
      : phase === 'planning' || phase === 'building';
  const callout =
    phase === 'failed' && failureCause !== undefined
      ? {
          slot: 'task-ref-failure',
          cls: 'bg-tint-fail-soft text-tint-fail-ink',
          text: t(failureCause),
        }
      : waitNotice !== null
        ? { slot: 'task-ref-waits', cls: 'bg-tint-wait-soft text-tint-wait-ink', text: waitNotice }
        : phase === 'waiting_merge'
          ? {
              slot: 'task-ref-waits',
              cls: 'bg-tint-wait-soft text-tint-wait-ink',
              text: t('代码改动已就绪，待合并'),
            }
          : null;

  const rows: HoverMetaRow[] = [];
  if (exec?.modelId != null) {
    rows.push({
      slot: 'model',
      label: t('模型'),
      value: exec.modelLabel ?? exec.modelId,
      content: (
        <ModelIdentity
          model={{ modelId: exec.modelId, provider: exec.provider }}
          options={catalog}
          className="gap-1.5"
          markClassName="size-3.5"
          nameClassName="font-medium text-foreground"
        />
      ),
    });
  }
  if (exec?.harnessLabel != null) {
    rows.push({
      slot: 'harness',
      label: t('环境'),
      value: exec.harnessLabel,
      content: (
        <>
          <Terminal aria-hidden="true" className="size-3.5 flex-none text-content-secondary" />
          <span className="min-w-0 truncate font-medium text-foreground">{exec.harnessLabel}</span>
        </>
      ),
    });
  }
  if (machineName !== null) {
    const machineLabel =
      machine !== undefined && !machine.online ? `${machineName} · ${t('离线')}` : machineName;
    rows.push({
      slot: 'machine',
      label: t('执行机'),
      value: machineLabel,
      content: (
        <>
          <MachineIcon
            machine={machine ?? { id: machineId, capabilities: undefined }}
            className="size-3.5 flex-none text-content-secondary"
          />
          <span className="min-w-0 truncate font-medium text-foreground">{machineLabel}</span>
        </>
      ),
    });
  }
  if (resolvedProjectName !== null) {
    rows.push({
      slot: 'project',
      label: t('项目'),
      value: resolvedProjectName,
      content: (
        <>
          <ProjectAvatar
            name={resolvedProjectName}
            icon={liveProject?.icon}
            className="size-3.5 [&_svg]:size-3.5"
          />
          <span className="min-w-0 truncate text-content-secondary">{resolvedProjectName}</span>
        </>
      ),
    });
  }

  let stagger = 0;

  return (
    <>
      <div
        data-slot="task-hover-stagger"
        style={staggerStyle(stagger++)}
        className="flex items-center justify-between gap-2"
      >
        {resolvedTone !== null && resolvedWord !== null ? (
          <span
            data-slot="task-ref-status"
            className={cn(
              'inline-flex h-5 min-w-0 items-center gap-1 rounded-full px-2 text-caption font-medium',
              statusTonePill(resolvedTone),
            )}
          >
            {resolvedGlyph}
            <ShimmerText active={running} className="truncate leading-none">
              {resolvedWord}
            </ShimmerText>
          </span>
        ) : (
          <span />
        )}
        {age !== '' && (
          <span
            data-slot="task-ref-age"
            className="flex-none text-caption text-content-secondary tabular-nums"
          >
            {age}
          </span>
        )}
      </div>
      <p
        data-slot="task-hover-stagger"
        style={staggerStyle(stagger++)}
        className="m-0 line-clamp-2 text-ui leading-snug font-medium text-foreground"
      >
        {label}
      </p>
      {callout !== null && (
        <p
          data-slot="task-hover-stagger"
          data-callout={callout.slot}
          style={staggerStyle(stagger++)}
          className={cn('m-0 rounded-(--radius-control) px-2.5 py-1.5 text-caption', callout.cls)}
        >
          <span data-slot={callout.slot} className="line-clamp-2">
            {callout.text}
          </span>
        </p>
      )}
      {rows.length > 0 && (
        <dl
          data-slot="task-hover-stagger"
          style={staggerStyle(stagger)}
          className="m-0 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-1.5 rounded-(--radius-control) bg-group px-2.5 py-2 text-caption"
        >
          <div data-slot="task-ref-meta" className="contents">
            {rows.map((row) => (
              <div key={row.slot} data-slot={`task-ref-${row.slot}`} className="contents">
                <dt className="whitespace-nowrap text-content-secondary">{row.label}</dt>
                <dd className="m-0 flex min-w-0 items-center gap-1.5" title={row.value}>
                  {row.content}
                </dd>
              </div>
            ))}
          </div>
        </dl>
      )}
    </>
  );
}

const HOVER_CARD_GAP = 6;

type HoverCardSide = 'top' | 'bottom' | 'left' | 'right' | 'inline-start' | 'inline-end';

export function hoverCardOffset(trigger: HTMLElement | null, side: HoverCardSide): number {
  if (trigger === null || side === 'top' || side === 'bottom') return HOVER_CARD_GAP;
  const sheet = trigger.closest('.sheet');
  if (sheet === null) return HOVER_CARD_GAP;
  const own = trigger.getBoundingClientRect();
  const edge = sheet.getBoundingClientRect();
  const inset =
    side === 'left' || side === 'inline-start' ? own.left - edge.left : edge.right - own.right;
  return Math.max(0, inset) + HOVER_CARD_GAP;
}

export function TaskHoverCard({
  card,
  trigger,
  children,
  side = 'top',
  align = 'start',
  nativeButton = true,
  role,
  testId,
  contentClassName,
}: {
  card: TaskHoverCardData;
  trigger: ReactElement<Record<string, unknown>>;
  children: ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  nativeButton?: boolean;
  role?: string;
  testId?: string;
  contentClassName?: string;
}) {
  const triggerRef = useRef<HTMLElement | null>(null);
  const attachTriggerRef = useCallback((node: HTMLElement | null) => {
    triggerRef.current = node;
  }, []);
  const hover = useWarmHoverCard(triggerRef);

  return (
    <Popover {...hover.root}>
      <PopoverTrigger
        ref={attachTriggerRef}
        openOnHover
        delay={0}
        closeDelay={0}
        nativeButton={nativeButton}
        {...(role !== undefined ? { role } : {})}
        onClick={hover.onClick}
        onPointerLeave={hover.onPointerLeave}
        render={trigger}
      >
        {children}
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align={align}
        sideOffset={({ side: placed }) => hoverCardOffset(triggerRef.current, placed)}
        collisionPadding={12}
        positionerClassName="pointer-events-none"
        data-testid={testId}
        data-task-hover-card=""
        className={cn(
          'pointer-events-none w-66 max-w-[calc(100vw-24px)] gap-2 px-3 py-2.5',
          contentClassName,
        )}
      >
        <TaskHoverCardBody {...card} />
      </PopoverContent>
    </Popover>
  );
}

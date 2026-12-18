import type { TodoExecution, TodoWaitingOn } from '@cairn/shared';
import { cn } from 'cn';
import { ChevronRight, Terminal } from 'lucide-react';
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from 'react';
import { useModelCatalog } from '../api/conversation-model.js';
import { useMachines, useProjects } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { ProjectAvatar } from '../board/project-avatar.js';
import { relativeTime } from '../board/rel-time.js';
import { taskExecutionDisplay } from '../chief/task-execution-display.js';
import { MachineIcon, useMachineNameOf } from '../components/machine-label.js';
import { ModelIdentity } from '../components/model-identity.js';
import { Separator } from '../components/ui/separator.js';
import type { StatusTone } from '../components/ui/status-chip.js';
import type { Phase } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { taskStatus } from '../phase.js';

const COLD_DELAY = 200;
const WARM_WINDOW = 600;
const CLICK_COOLDOWN = 450;
const hoverCards: {
  open: number;
  lastClosedAt: number;
  suppressUntil: number;
  active: (() => void) | null;
} = { open: 0, lastClosedAt: 0, suppressUntil: 0, active: null };

export function createWarmHoverCardController(setOpen: (open: boolean) => void) {
  let shown = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hide = (recordWarm = true) => {
    clearTimeout(timer);
    if (!shown) return;
    shown = false;
    hoverCards.open = Math.max(0, hoverCards.open - 1);
    if (hoverCards.active === hide) hoverCards.active = null;
    if (recordWarm) hoverCards.lastClosedAt = Date.now();
    setOpen(false);
  };
  const closeOnClick = () => {
    hoverCards.suppressUntil = Date.now() + CLICK_COOLDOWN;
    if (hoverCards.active !== null && hoverCards.active !== hide) hoverCards.active();
    hide(false);
    hoverCards.lastClosedAt = 0;
  };
  const show = () => {
    if (hoverCards.active !== null && hoverCards.active !== hide) hoverCards.active();
    shown = true;
    hoverCards.open += 1;
    hoverCards.active = hide;
    setOpen(true);
  };
  const onOpenChange = (next: boolean, details?: { reason?: string; cancel?: () => void }) => {
    if (details?.reason === 'trigger-press') {
      details.cancel?.();
      closeOnClick();
      return;
    }
    if (!next) return hide();
    if (Date.now() < hoverCards.suppressUntil) {
      details?.cancel?.();
      return;
    }
    if (shown) return;
    const warm = hoverCards.open > 0 || Date.now() - hoverCards.lastClosedAt < WARM_WINDOW;
    clearTimeout(timer);
    if (warm) show();
    else timer = setTimeout(show, COLD_DELAY);
  };
  return {
    onOpenChange,
    onPointerLeave: () => clearTimeout(timer),
    onClick: closeOnClick,
    dispose: () => hide(false),
  };
}

export function useWarmHoverCard() {
  const [open, setOpen] = useState(false);
  const controllerRef = useRef<ReturnType<typeof createWarmHoverCardController> | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = createWarmHoverCardController(setOpen);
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

const STATUS_BADGE_TONE: Record<StatusTone, string> = {
  running: 'bg-tint-working text-tint-working-ink',
  confirm: 'bg-tint-wait text-tint-wait-ink',
  failed: 'bg-tint-fail text-tint-fail-ink',
  idle: 'bg-tint-quiet text-tint-quiet-ink',
  done: 'bg-tint-quiet text-tint-quiet-ink',
};

function staggerStyle(index: number): CSSProperties {
  return { '--stagger': index } as CSSProperties;
}

export function TaskHoverCardBody({
  label,
  phase,
  phaseAt,
  projectId,
  execution,
  failureCause,
  waitingOn,
  waitNotice,
  statusGlyph,
}: {
  label: string;
  phase?: Phase | undefined;
  phaseAt?: number | undefined;
  projectId?: string | undefined;
  execution?: TodoExecution | undefined;
  failureCause?: string | undefined;
  waitingOn?: TodoWaitingOn | undefined;
  waitNotice: string | null;
  statusGlyph: ReactNode;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const { options: catalog } = useModelCatalog(true);
  const project = useProjects(teamId, live, { includeArchived: true }).data?.find(
    (p) => p.id === projectId,
  );
  const machines = useMachines(teamId, live).data ?? [];
  const machineNameOf = useMachineNameOf();

  const exec = taskExecutionDisplay(execution, catalog);
  const machineId = exec?.machineId ?? waitingOn?.waitingFor?.machineId ?? null;
  const machine = machineId !== null ? machines.find((m) => m.id === machineId) : undefined;
  const fallbackName =
    machineId !== null
      ? machineNameOf(machineId, waitingOn?.waitingFor?.name ?? '')
      : (waitingOn?.waitingFor?.name ?? '');
  const machineName = machine?.displayName ?? (fallbackName !== '' ? fallbackName : null);
  const age = relativeTime(phaseAt, Date.now(), t);

  const status = phase === undefined ? null : taskStatus(phase);
  const running = phase === 'planning' || phase === 'building';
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
      label: t('运行环境'),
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
      label: t('所在执行机'),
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
  if (project !== undefined) {
    rows.push({
      slot: 'project',
      label: t('项目'),
      value: project.name,
      content: (
        <>
          <ProjectAvatar
            name={project.name}
            icon={project.icon}
            className="size-3.5 [&_svg]:size-3.5"
          />
          <span className="min-w-0 truncate text-content-secondary">{project.name}</span>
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
        {status !== null ? (
          <span
            data-slot="task-ref-status"
            className={cn(
              'inline-flex h-5 min-w-0 items-center gap-1 rounded-full px-2 text-caption font-medium',
              STATUS_BADGE_TONE[status.tone],
            )}
          >
            {statusGlyph}
            <span
              className={cn(
                'truncate leading-none',
                running && 'shimmer motion-reduce:shimmer-none',
              )}
            >
              {t(status.word)}
            </span>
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
          className={cn(
            'm-0 line-clamp-2 rounded-(--radius-control) px-2.5 py-1.5 text-caption',
            callout.cls,
          )}
        >
          <span data-slot={callout.slot}>{callout.text}</span>
        </p>
      )}
      {rows.length > 0 && (
        <dl
          data-slot="task-hover-stagger"
          style={staggerStyle(stagger++)}
          className="m-0 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 rounded-(--radius-control) bg-group px-2.5 py-2 text-caption"
        >
          <div data-slot="task-ref-meta" className="contents">
            {rows.map((row) => (
              <div key={row.slot} data-slot={`task-ref-${row.slot}`} className="contents">
                <dt className="text-content-secondary">{row.label}</dt>
                <dd className="m-0 flex min-w-0 items-center gap-1.5" title={row.value}>
                  {row.content}
                </dd>
              </div>
            ))}
          </div>
        </dl>
      )}
      <div
        data-slot="task-hover-stagger"
        style={staggerStyle(stagger)}
        className="flex flex-col gap-1.5"
      >
        <Separator className="bg-border-subtle" />
        <div className="flex items-center justify-between text-caption text-content-secondary">
          <span>{t('打开任务')}</span>
          <ChevronRight aria-hidden="true" className="size-3.5 text-content-faint" />
        </div>
      </div>
    </>
  );
}

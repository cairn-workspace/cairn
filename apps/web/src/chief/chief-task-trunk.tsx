import { cn } from 'cn';
import { type CSSProperties, type ReactNode, useContext, useEffect, useRef, useState } from 'react';
import { useMachines, useProjects } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { ProjectAvatar } from '../board/project-avatar.js';
import { relativeTime } from '../board/rel-time.js';
import { ThreadLink } from '../board/thread-link.js';
import { GrowText } from '../components/growth.js';
import { MachineIcon, machineDisplayName } from '../components/machine-label.js';
import { EngineMark, ModelMark } from '../components/model-identity.js';
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover.js';
import {
  TaskTile,
  ThreadUnreadContext,
  TodoGlanceContext,
  taskStatusInk,
  useStartsAfter,
} from '../detail/segments.js';
import { useI18n } from '../i18n/provider.js';
import { PHASE_UI } from '../phase.js';
import {
  hasSwarmActivity,
  SwarmCapsule,
  swarmStageLabel,
  swarmStageMeta,
} from './swarm-capsule.js';
import { type TaskExecutionDisplay, taskExecutionDisplay } from './task-execution-display.js';
import {
  growDelays,
  hoverTaskRef,
  leaveTaskRef,
  markGrown,
  useHoveredTaskRef,
  useTaskRefSignal,
} from './task-ref-signal.js';

const TRUNK_X = 18.75;
const POPUP_STILL = 'duration-0 data-open:animate-none data-closed:animate-none';
const COLD_DELAY = 350;
const WARM_WINDOW = 600;
const hoverCards = { open: 0, lastClosedAt: 0 };

function useWarmHoverCard() {
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const shown = useRef(false);
  const show = () => {
    shown.current = true;
    hoverCards.open += 1;
    setOpen(true);
  };
  const hide = () => {
    clearTimeout(timer.current);
    if (!shown.current) return;
    shown.current = false;
    hoverCards.open -= 1;
    hoverCards.lastClosedAt = Date.now();
    setOpen(false);
  };
  useEffect(() => hide, []);
  const onOpenChange = (next: boolean) => {
    if (!next) return hide();
    if (shown.current) return;
    const warm = hoverCards.open > 0 || Date.now() - hoverCards.lastClosedAt < WARM_WINDOW;
    clearTimeout(timer.current);
    if (warm) show();
    else timer.current = setTimeout(show, COLD_DELAY);
  };
  return {
    root: { open, onOpenChange },
    onPointerLeave: () => clearTimeout(timer.current),
    onClick: hide,
  };
}
const ROW_H = 28;
const ROW_MID = 14;
const BEND = 6;
const BRANCH_END = 28;

function BranchGuide({ top, grow, trunkHl }: { top: boolean; grow: boolean; trunkHl: boolean }) {
  const drawn = grow ? { pathLength: 1 } : {};
  return (
    <svg
      aria-hidden="true"
      data-slot="task-ref-guide"
      className="pointer-events-none absolute inset-y-0 left-0 h-full w-8 overflow-visible text-(--task-ref-line)"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
    >
      {!top && (
        <line
          data-slot="task-ref-trunk"
          data-hl={trunkHl ? '' : undefined}
          x1={TRUNK_X}
          x2={TRUNK_X + 0.001}
          y1="100%"
          y2="0"
          {...drawn}
        />
      )}
      <path
        data-slot="task-ref-elbow"
        data-end={top ? '' : undefined}
        {...drawn}
        strokeLinecap="round"
        d={`M${TRUNK_X} ${ROW_H}V${ROW_MID + BEND}A${BEND} ${BEND} 0 0 1 ${TRUNK_X + BEND} ${ROW_MID}H${BRANCH_END}`}
      />
    </svg>
  );
}

function InlineExecutionChip({ exec }: { exec: TaskExecutionDisplay }) {
  if (exec.summary === null) return null;
  return (
    <span
      data-slot="task-ref-exec"
      className="ml-1 inline-flex h-5 max-w-[46%] shrink-0 items-center gap-1 rounded-(--radius-tile) bg-group px-1.5 text-caption text-content-secondary"
    >
      {exec.modelId !== null ? (
        <ModelMark modelId={exec.modelId} provider={exec.provider} className="size-3 flex-none" />
      ) : (
        <EngineMark runtime={exec.runtime} className="size-3 flex-none" />
      )}
      {exec.modelLabel !== null && (
        <span data-slot="task-ref-model-inline" className="min-w-0 truncate">
          {exec.modelLabel}
        </span>
      )}
      {exec.modelLabel !== null && exec.harnessDistinctFromModel && (
        <span aria-hidden="true" className="hidden flex-none text-content-faint sm:inline">
          ·
        </span>
      )}
      {exec.harnessDistinctFromModel && exec.harnessLabel !== null && (
        <span
          data-slot="task-ref-harness-inline"
          className={cn('shrink-0 truncate', exec.modelLabel !== null && 'hidden sm:inline')}
        >
          {exec.harnessLabel}
        </span>
      )}
    </span>
  );
}

function TaskBranch({
  todoId,
  top,
  rooted,
  live,
  growDelay,
  trunkHl,
}: {
  todoId: string;
  top: boolean;
  rooted: boolean;
  live: boolean;
  growDelay?: number | undefined;
  trunkHl: boolean;
}) {
  const { t } = useI18n();
  const glance = useContext(TodoGlanceContext)?.get(todoId);
  const card = useWarmHoverCard();
  const startsAfter = useStartsAfter(todoId, glance?.phase);
  const unread = useContext(ThreadUnreadContext)?.has(todoId) === true;
  const [delay] = useState(growDelay);
  const grow = delay !== undefined;
  const signal = useTaskRefSignal(todoId);
  useEffect(() => {
    if (live) markGrown(todoId);
  }, [live, todoId]);
  if (glance === undefined) return null;
  const displayPhase = live && glance.phase === 'done' ? 'building' : glance.phase;
  const title = glance.title ?? t('任务');
  const exec = taskExecutionDisplay(glance.execution);
  const swarm = hasSwarmActivity(glance.swarm) ? glance.swarm : null;
  const lineNode = (
    <div
      className="group/line relative flex h-7 items-center"
      data-slot="task-ref-line"
      data-grow={grow ? '' : undefined}
      data-hl={signal.hovered ? '' : undefined}
      style={grow ? ({ '--grow-delay': `${delay}ms` } as CSSProperties) : undefined}
      onPointerEnter={() => hoverTaskRef(todoId)}
      onPointerLeave={() => leaveTaskRef(todoId)}
    >
      {rooted && <BranchGuide top={top} grow={grow} trunkHl={trunkHl} />}
      <Popover {...card.root}>
        <PopoverTrigger
          openOnHover
          delay={0}
          onPointerLeave={card.onPointerLeave}
          onClick={card.onClick}
          nativeButton={false}
          role="link"
          render={
            <ThreadLink
              todoId={todoId}
              data-phase={displayPhase}
              data-testid="chief-task-ref"
              onFocus={() => hoverTaskRef(todoId)}
              onBlur={() => leaveTaskRef(todoId)}
              className={cn(
                rooted ? 'ml-7 max-w-[calc(100%-1.75rem)]' : 'max-w-full',
                'flex h-7 min-w-0 cursor-pointer items-center gap-1.5 rounded-(--radius-control) px-1.5 text-ui text-foreground no-underline transition-colors duration-(--dur-fast) hover:bg-(--menu-hover) group-data-[hl]/line:bg-(--menu-hover)',
              )}
            />
          }
        >
          <TaskTile phase={displayPhase} className={grow ? 'grow-pop' : undefined} />
          <span className="min-w-0 truncate">{grow ? <GrowText text={title} /> : title}</span>
          {exec !== null && <InlineExecutionChip exec={exec} />}
          {unread && (
            <span
              role="img"
              aria-label={t('有新动态')}
              data-slot="task-mention-unread"
              className="size-1.5 flex-none rounded-full bg-(--card-button)"
            />
          )}
          <span className="sr-only">
            {[t(PHASE_UI[displayPhase].chip), exec?.summary ?? undefined, startsAfter]
              .filter((line) => line !== undefined)
              .map((line) => `${t('，')}${line}`)
              .join('')}
          </span>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="start"
          data-testid="chief-task-ref-hover"
          className={cn('w-80 gap-2 p-3', POPUP_STILL)}
        >
          {card.root.open && <TaskPlace todoId={todoId} />}
        </PopoverContent>
      </Popover>
    </div>
  );
  if (swarm === null) return lineNode;
  return (
    <div className="flex flex-col">
      {lineNode}
      <div className="relative">
        {rooted && (
          <svg
            aria-hidden="true"
            data-slot="task-ref-guide"
            className="pointer-events-none absolute inset-y-0 left-0 h-full w-8 overflow-visible text-(--task-ref-line)"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
          >
            <line
              data-slot="task-ref-trunk"
              data-hl={trunkHl || signal.hovered ? '' : undefined}
              x1={TRUNK_X}
              x2={TRUNK_X + 0.001}
              y1="0"
              y2="100%"
            />
          </svg>
        )}
        <SwarmCapsule todoId={todoId} swarm={swarm} rooted={rooted} />
      </div>
    </div>
  );
}

interface HoverMetaRow {
  slot: string;
  label: string;
  value: string;
  icon: ReactNode;
  muted?: boolean;
}

function TaskPlace({ todoId }: { todoId: string }) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const glance = useContext(TodoGlanceContext)?.get(todoId);
  const project = useProjects(teamId, live, { includeArchived: true }).data?.find(
    (p) => p.id === glance?.projectId,
  );
  const machines = useMachines(teamId, live).data ?? [];
  const startsAfter = useStartsAfter(todoId, glance?.phase);
  if (glance === undefined) return null;

  const exec = taskExecutionDisplay(glance.execution);
  const machineId = exec?.machineId ?? glance.waitingOn?.waitingFor?.machineId ?? null;
  const machine = machineId !== null ? machines.find((m) => m.id === machineId) : undefined;
  const machineName =
    machine !== undefined
      ? machineDisplayName(machine)
      : (glance.waitingOn?.waitingFor?.name ?? null);
  const age = relativeTime(glance.phaseAt, Date.now(), t);

  const waitNotice =
    startsAfter ??
    (glance.waitingOn?.on === 'machine'
      ? t('等待执行机上线')
      : glance.waitingOn?.on === 'quota'
        ? t('等待额度恢复')
        : null);

  const rows: HoverMetaRow[] = [];
  if (exec?.modelLabel != null) {
    rows.push({
      slot: 'model',
      label: t('模型'),
      value: exec.modelLabel,
      icon: (
        <ModelMark modelId={exec.modelId} provider={exec.provider} className="size-3.5 flex-none" />
      ),
    });
  }
  if (exec?.harnessLabel != null) {
    rows.push({
      slot: 'harness',
      label: t('运行环境'),
      value: exec.harnessLabel,
      icon: <EngineMark runtime={exec.runtime} className="size-3.5 flex-none" />,
    });
  }
  if (machineName !== null) {
    const machineLabel =
      machine !== undefined && !machine.online ? `${machineName} · ${t('离线')}` : machineName;
    rows.push({
      slot: 'machine',
      label: t('所在执行机'),
      value: machineLabel,
      icon: (
        <MachineIcon
          machine={machine ?? { id: machineId, capabilities: undefined }}
          className="size-3.5 flex-none text-content-secondary"
        />
      ),
    });
  }
  if (hasSwarmActivity(glance.swarm)) {
    const stageMeta = swarmStageMeta(glance.swarm);
    rows.push({
      slot: 'swarm',
      label: t('协作状态'),
      value: swarmStageLabel(glance.swarm, t),
      icon: (
        <span
          aria-hidden="true"
          className={cn('size-2 flex-none rounded-full', stageMeta.dotClass)}
        />
      ),
    });
  }
  if (project !== undefined) {
    rows.push({
      slot: 'project',
      label: t('项目'),
      value: project.name,
      icon: (
        <ProjectAvatar
          name={project.name}
          icon={project.icon}
          className="size-3.5 [&_svg]:size-3.5"
        />
      ),
      muted: true,
    });
  }

  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <TaskTile phase={glance.phase} />
          <span className={cn('truncate text-caption font-medium', taskStatusInk(glance.phase))}>
            {t(PHASE_UI[glance.phase].chip)}
          </span>
        </div>
        {age !== '' && (
          <span
            data-slot="task-ref-age"
            className="flex-none text-caption text-content-secondary tabular-nums"
          >
            {age}
          </span>
        )}
      </div>
      <p className="m-0 line-clamp-2 text-ui leading-snug font-medium text-foreground">
        {glance.title ?? t('任务')}
      </p>
      {glance.phase === 'failed' && glance.failureReason !== undefined && (
        <p
          data-slot="task-ref-failure"
          className="m-0 line-clamp-2 rounded-(--radius-control) bg-tint-fail-soft px-2.5 py-1.5 text-caption text-tint-fail-ink"
        >
          {glance.failureReason}
        </p>
      )}
      {glance.phase !== 'failed' && waitNotice !== null && (
        <p
          data-slot="task-ref-waits"
          className="m-0 line-clamp-2 rounded-(--radius-control) bg-tint-wait-soft px-2.5 py-1.5 text-caption text-tint-wait-ink"
        >
          {waitNotice}
        </p>
      )}
      {rows.length > 0 && (
        <dl
          data-slot="task-ref-meta"
          className="m-0 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 rounded-(--radius-control) bg-group px-2.5 py-2 text-caption"
        >
          {rows.map((row) => (
            <div key={row.slot} data-slot={`task-ref-${row.slot}`} className="contents">
              <dt className="text-content-secondary">{row.label}</dt>
              <dd
                className="m-0 flex min-w-0 items-center gap-1.5 text-foreground"
                title={row.value}
              >
                {row.icon}
                <span
                  className={cn(
                    'min-w-0 truncate',
                    row.muted === true ? 'text-content-secondary' : 'font-medium',
                  )}
                >
                  {row.value}
                </span>
              </dd>
            </div>
          ))}
        </dl>
      )}
    </>
  );
}

export function TaskTrunk({
  todoIds,
  rooted = true,
  live = false,
  ready = true,
}: {
  todoIds: readonly string[];
  rooted?: boolean;
  live?: boolean;
  ready?: boolean;
}) {
  const glances = useContext(TodoGlanceContext);
  const shown = todoIds.filter(
    (id) => glances?.get(id) !== undefined && glances.get(id)?.internal !== true,
  );
  const presentRef = useRef<Set<string> | null>(null);
  if (presentRef.current === null && ready) {
    presentRef.current = new Set(todoIds);
  }
  const fresh =
    presentRef.current === null ? [] : shown.filter((id) => !presentRef.current?.has(id));
  const delays = growDelays(fresh, live && presentRef.current !== null);
  const stemGrowRef = useRef<boolean | null>(null);
  if (stemGrowRef.current === null && shown.length > 0 && presentRef.current !== null) {
    stemGrowRef.current = presentRef.current.size === 0 && delays.size > 0;
  }
  const stemGrow = stemGrowRef.current === true;
  const hovered = useHoveredTaskRef();
  const hoveredIndex = hovered === null ? -1 : shown.indexOf(hovered);
  if (shown.length === 0) return null;
  return (
    <div
      className={cn('relative flex flex-col', rooted && 'pb-1.5')}
      data-testid="chief-task-trunk"
    >
      {shown.map((todoId, n) => (
        <TaskBranch
          key={todoId}
          todoId={todoId}
          top={n === 0}
          rooted={rooted}
          live={live}
          growDelay={delays.get(todoId)}
          trunkHl={hoveredIndex >= 0 && n > hoveredIndex}
        />
      ))}
      {rooted && (
        <svg
          aria-hidden="true"
          data-slot="task-ref-guide"
          data-grow={stemGrow ? '' : undefined}
          data-hl={hoveredIndex >= 0 ? '' : undefined}
          className="pointer-events-none absolute bottom-0 left-0 h-1.5 w-8 overflow-visible text-(--task-ref-line)"
        >
          <line
            data-slot="task-ref-stem"
            x1={TRUNK_X}
            x2={TRUNK_X + 0.001}
            y1="100%"
            y2="0"
            stroke="currentColor"
            strokeWidth="1.5"
            {...(stemGrow ? { pathLength: 1 } : {})}
          />
        </svg>
      )}
    </div>
  );
}

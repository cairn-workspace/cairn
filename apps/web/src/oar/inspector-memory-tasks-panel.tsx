import type { MemoryLayer, Phase } from '@cairn/shared';
import { cn } from 'cn';
import type { ReactNode } from 'react';

export type OarMemoryTasksStatus = 'ready' | 'loading' | 'error';

export interface OarInspectorMemoryEntry {
  id: string;
  title: string;
  content: string;
  layer?: MemoryLayer;
  updatedAt?: number | null;
}

export interface OarInspectorTaskEntry {
  id: string;
  title: string;
  phase: Phase;
  phaseAt?: number | null;
}

export interface OarInspectorMemoryTasksPanelLabels {
  title: string;
  memoryTitle: string;
  tasksTitle: string;
  memoryLoading: string;
  tasksLoading: string;
  memoryEmpty: string;
  tasksEmpty: string;
  memoryError: string;
  tasksError: string;
  memoryCount: string;
  tasksCount: string;
  updated: string;
  layer: Record<MemoryLayer, string>;
  phase: Record<Phase, string>;
}

export interface OarInspectorMemoryTasksPanelProps {
  memories: readonly OarInspectorMemoryEntry[];
  tasks: readonly OarInspectorTaskEntry[];
  memoryStatus?: OarMemoryTasksStatus;
  tasksStatus?: OarMemoryTasksStatus;
  memoryError?: string | null;
  tasksError?: string | null;
  labels?: Partial<OarInspectorMemoryTasksPanelLabels>;
  className?: string;
}

const DEFAULT_LABELS: OarInspectorMemoryTasksPanelLabels = {
  title: 'Memory and tasks',
  memoryTitle: 'Memory',
  tasksTitle: 'Tasks',
  memoryLoading: 'Loading memory',
  tasksLoading: 'Loading tasks',
  memoryEmpty: 'No memories',
  tasksEmpty: 'No tasks',
  memoryError: 'Could not load memory',
  tasksError: 'Could not load tasks',
  memoryCount: '{n} memories',
  tasksCount: '{n} tasks',
  updated: 'Updated {date}',
  layer: {
    core: 'Core',
    scratchpad: 'Scratchpad',
    searchable: 'Searchable',
  },
  phase: {
    todo: 'Todo',
    queued: 'Queued',
    planning: 'Planning',
    confirm: 'Needs confirmation',
    building: 'Building',
    needs_input: 'Needs input',
    done: 'Done',
    failed: 'Failed',
    stopped: 'Stopped',
    closed: 'Closed',
  },
};

const PHASE_DOT: Record<Phase, string> = {
  todo: 'bg-pebble-idle',
  queued: 'bg-pebble-working',
  planning: 'bg-pebble-working',
  confirm: 'bg-pebble-waiting',
  building: 'bg-pebble-working',
  needs_input: 'bg-pebble-waiting',
  done: 'bg-pebble-resolved',
  failed: 'bg-tint-fail-ink',
  stopped: 'bg-pebble-idle',
  closed: 'bg-pebble-resolved',
};

function mergeLabels(
  overrides?: Partial<OarInspectorMemoryTasksPanelLabels>,
): OarInspectorMemoryTasksPanelLabels {
  return {
    ...DEFAULT_LABELS,
    ...overrides,
    layer: { ...DEFAULT_LABELS.layer, ...overrides?.layer },
    phase: { ...DEFAULT_LABELS.phase, ...overrides?.phase },
  };
}

function summaryOf(content: string): string {
  for (const line of content.split('\n')) {
    const text = line.trim().replace(/^[-*]\s+/, '');
    if (text !== '') return text;
  }
  return '';
}

function dateOf(at: number): string {
  const date = new Date(at);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

function StateLine({ testId, children }: { testId: string; children: ReactNode }) {
  return (
    <div
      data-testid={testId}
      className="flex min-h-16 flex-1 items-center justify-center px-4 py-6 text-center text-ui text-content-secondary"
    >
      {children}
    </div>
  );
}

function SectionState({
  prefix,
  status,
  errorLabel,
  errorMessage,
  loadingLabel,
  emptyLabel,
  empty,
}: {
  prefix: string;
  status: OarMemoryTasksStatus;
  errorLabel: string;
  errorMessage?: string | null;
  loadingLabel: string;
  emptyLabel: string;
  empty: boolean;
}) {
  if (status === 'loading')
    return <StateLine testId={`${prefix}-loading`}>{loadingLabel}</StateLine>;
  if (status === 'error') {
    return (
      <div
        data-testid={`${prefix}-error`}
        className="flex min-h-16 flex-1 flex-col items-center justify-center px-4 py-6 text-center"
      >
        <p className="m-0 text-ui text-content-secondary">{errorLabel}</p>
        {errorMessage !== undefined && errorMessage !== null && errorMessage !== '' && (
          <p
            data-testid={`${prefix}-error-message`}
            className="m-0 mt-1 text-caption text-tint-fail-ink"
          >
            {errorMessage}
          </p>
        )}
      </div>
    );
  }
  if (empty) return <StateLine testId={`${prefix}-empty`}>{emptyLabel}</StateLine>;
  return null;
}

function MemoryRow({
  memory,
  labels,
}: {
  memory: OarInspectorMemoryEntry;
  labels: OarInspectorMemoryTasksPanelLabels;
}) {
  const layer = memory.layer ?? 'core';
  const summary = summaryOf(memory.content);
  return (
    <li
      data-testid="oar-memory-row"
      data-layer={layer}
      className="flex min-w-0 flex-col gap-0.5 border-b border-border px-3 py-2 last:border-b-0"
    >
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate text-ui text-foreground" title={memory.title}>
          {memory.title}
        </span>
        <span className="flex-none text-caption text-content-secondary">{labels.layer[layer]}</span>
      </div>
      {summary !== '' && (
        <p className="m-0 truncate text-caption text-content-secondary">{summary}</p>
      )}
      {memory.updatedAt != null && (
        <span className="text-caption tabular-nums text-content-secondary">
          {labels.updated.replace('{date}', dateOf(memory.updatedAt))}
        </span>
      )}
    </li>
  );
}

function TaskRow({
  task,
  labels,
}: {
  task: OarInspectorTaskEntry;
  labels: OarInspectorMemoryTasksPanelLabels;
}) {
  return (
    <li
      data-testid="oar-task-row"
      data-phase={task.phase}
      className="flex min-w-0 items-center gap-2 border-b border-border px-3 py-2 last:border-b-0"
    >
      <span aria-hidden className={cn('size-1.5 flex-none rounded-full', PHASE_DOT[task.phase])} />
      <span className="min-w-0 flex-1 truncate text-ui text-foreground" title={task.title}>
        {task.title}
      </span>
      <span className="flex-none text-caption text-content-secondary">
        {labels.phase[task.phase]}
      </span>
    </li>
  );
}

export function OarInspectorMemoryTasksPanel({
  memories,
  tasks,
  memoryStatus = 'ready',
  tasksStatus = 'ready',
  memoryError,
  tasksError,
  labels: labelOverrides,
  className,
}: OarInspectorMemoryTasksPanelProps) {
  const labels = mergeLabels(labelOverrides);
  const bothReady = memoryStatus === 'ready' && tasksStatus === 'ready';

  return (
    <div
      data-testid="oar-inspector-memory-tasks-panel"
      data-memory-status={memoryStatus}
      data-tasks-status={tasksStatus}
      className={cn(
        'flex min-w-0 flex-col overflow-hidden rounded-(--radius-card) bg-card text-foreground shadow-(--e1)',
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2 border-b border-border px-3 py-2">
        <span className="flex-none text-ui font-medium">{labels.title}</span>
        {bothReady && (
          <span
            data-testid="oar-memory-tasks-summary"
            className="min-w-0 truncate text-caption tabular-nums text-content-secondary"
          >
            {labels.memoryCount.replace('{n}', String(memories.length))} ·{' '}
            {labels.tasksCount.replace('{n}', String(tasks.length))}
          </span>
        )}
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <section
          data-testid="oar-memory-section"
          data-status={memoryStatus}
          className="flex min-w-0 flex-col"
        >
          <div className="flex items-baseline gap-2 border-b border-border px-3 py-2">
            <h3 className="m-0 text-ui font-medium text-foreground">{labels.memoryTitle}</h3>
            {memoryStatus === 'ready' && (
              <span className="text-caption tabular-nums text-content-secondary">
                {labels.memoryCount.replace('{n}', String(memories.length))}
              </span>
            )}
          </div>
          <SectionState
            prefix="oar-memory"
            status={memoryStatus}
            errorLabel={labels.memoryError}
            errorMessage={memoryError}
            loadingLabel={labels.memoryLoading}
            emptyLabel={labels.memoryEmpty}
            empty={memories.length === 0}
          />
          {memoryStatus === 'ready' && memories.length > 0 && (
            <ul className="m-0 list-none p-0">
              {memories.map((memory) => (
                <MemoryRow key={memory.id} memory={memory} labels={labels} />
              ))}
            </ul>
          )}
        </section>

        <section
          data-testid="oar-tasks-section"
          data-status={tasksStatus}
          className="flex min-w-0 flex-col border-t border-border"
        >
          <div className="flex items-baseline gap-2 border-b border-border px-3 py-2">
            <h3 className="m-0 text-ui font-medium text-foreground">{labels.tasksTitle}</h3>
            {tasksStatus === 'ready' && (
              <span className="text-caption tabular-nums text-content-secondary">
                {labels.tasksCount.replace('{n}', String(tasks.length))}
              </span>
            )}
          </div>
          <SectionState
            prefix="oar-tasks"
            status={tasksStatus}
            errorLabel={labels.tasksError}
            errorMessage={tasksError}
            loadingLabel={labels.tasksLoading}
            emptyLabel={labels.tasksEmpty}
            empty={tasks.length === 0}
          />
          {tasksStatus === 'ready' && tasks.length > 0 && (
            <ul className="m-0 list-none p-0">
              {tasks.map((task) => (
                <TaskRow key={task.id} task={task} labels={labels} />
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

export default OarInspectorMemoryTasksPanel;

import { cn } from 'cn';
import { ChevronRight } from 'lucide-react';
import { type RefObject, useEffect, useId, useRef, useState } from 'react';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';

export type OarShellConnectionState = 'connecting' | 'connected' | 'closed' | 'error';

export interface OarShellRunner {
  id: string;
  label: string;
}

/** Port for a terminal implementation (`@xterm/xterm` primary). */
export interface OarTerminalAdapter {
  mount(container: HTMLElement): void;
  dispose(): void;
}

export type OarTerminalAdapterLoader = () => Promise<OarTerminalAdapter>;
export type OarTerminalAdapterFactory = () => OarTerminalAdapter;

export type OarShellErrorReason = 'load-failed' | 'mount-failed';

export interface ManualShellControllerOptions {
  onStateChange?: (state: OarShellConnectionState, reason: OarShellErrorReason | null) => void;
}

function safeDispose(adapter: OarTerminalAdapter): void {
  try {
    adapter.dispose();
  } catch (error) {
    /* teardown is best-effort; a failed dispose must not leak into state */
    console.warn('Manual shell adapter dispose failed', error);
  }
}

/**
 * Lifecycle owner for one manual terminal. It only knows the adapter port and
 * the container; nothing here reads or drives an orchestration state machine.
 * The generation token makes a dispose during a lazy adapter load discard the
 * late adapter instead of mounting it.
 */
export class ManualShellController {
  private adapter: OarTerminalAdapter | null = null;
  private state: OarShellConnectionState = 'closed';
  private reason: OarShellErrorReason | null = null;
  private token = 0;

  constructor(private readonly options: ManualShellControllerOptions = {}) {}

  getState(): OarShellConnectionState {
    return this.state;
  }

  getErrorReason(): OarShellErrorReason | null {
    return this.reason;
  }

  private setState(state: OarShellConnectionState, reason: OarShellErrorReason | null): void {
    this.state = state;
    this.reason = reason;
    this.options.onStateChange?.(state, reason);
  }

  private releaseAdapter(): void {
    const adapter = this.adapter;
    this.adapter = null;
    if (adapter !== null) safeDispose(adapter);
  }

  async mount(
    container: HTMLElement,
    runnerId: string,
    load: OarTerminalAdapterLoader,
    fallback?: OarTerminalAdapterFactory,
  ): Promise<void> {
    const token = ++this.token;
    this.releaseAdapter();
    if (runnerId === '') {
      this.setState('closed', null);
      return;
    }
    this.setState('connecting', null);

    let adapter: OarTerminalAdapter;
    try {
      adapter = await load();
    } catch {
      if (token !== this.token) return;
      if (fallback === undefined) {
        this.setState('error', 'load-failed');
        return;
      }
      adapter = fallback();
    }

    if (token !== this.token) {
      safeDispose(adapter);
      return;
    }

    try {
      adapter.mount(container);
    } catch {
      safeDispose(adapter);
      this.setState('error', 'mount-failed');
      return;
    }

    this.adapter = adapter;
    this.setState('connected', null);
  }

  dispose(): void {
    this.token += 1;
    this.releaseAdapter();
    if (this.state !== 'closed') this.setState('closed', null);
  }
}

export interface UseManualShellMountOptions {
  runnerId: string | null;
  loadAdapter?: OarTerminalAdapterLoader;
  fallbackAdapter?: OarTerminalAdapterFactory;
  onStateChange?: (state: OarShellConnectionState, reason: OarShellErrorReason | null) => void;
}

export interface ManualShellMount {
  containerRef: RefObject<HTMLDivElement | null>;
  state: OarShellConnectionState;
  reason: OarShellErrorReason | null;
}

/**
 * Lazy mount hook: the adapter is imported/created only after the terminal
 * host is on screen with a selected runner, and disposed on unmount or when
 * the runner changes. Keeping the loaders in refs avoids remounting on every
 * parent render.
 */
export function useManualShellMount({
  runnerId,
  loadAdapter,
  fallbackAdapter,
  onStateChange,
}: UseManualShellMountOptions): ManualShellMount {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [state, setState] = useState<OarShellConnectionState>('closed');
  const [reason, setReason] = useState<OarShellErrorReason | null>(null);

  const loadRef = useRef(loadAdapter);
  loadRef.current = loadAdapter;
  const fallbackRef = useRef(fallbackAdapter);
  fallbackRef.current = fallbackAdapter;
  const onChangeRef = useRef(onStateChange);
  onChangeRef.current = onStateChange;

  useEffect(() => {
    const container = containerRef.current;
    const load = loadRef.current;
    if (container === null || runnerId === null || runnerId === '' || load === undefined) {
      setState('closed');
      setReason(null);
      return;
    }
    const controller = new ManualShellController({
      onStateChange: (next, nextReason) => {
        setState(next);
        setReason(nextReason);
        onChangeRef.current?.(next, nextReason);
      },
    });
    void controller.mount(container, runnerId, load, fallbackRef.current);
    return () => controller.dispose();
  }, [runnerId]);

  return { containerRef, state, reason };
}

export interface OarInspectorShellPanelLabels {
  title: string;
  runnerLabel: string;
  terminalTitle: string;
  emptyRunners: string;
  connecting: string;
  connected: string;
  closed: string;
  error: string;
  expand?: string;
  collapse?: string;
}

export type OarHandoffState = 'OAR_ACTIVE' | 'HANDOFF_DRAINING' | 'TUI_ACTIVE';

export interface OarInspectorShellPanelProps {
  runners: readonly OarShellRunner[];
  selectedRunnerId?: string | null;
  onSelectRunner?: (id: string) => void;
  loadAdapter?: OarTerminalAdapterLoader;
  fallbackAdapter?: OarTerminalAdapterFactory;
  /** Controlled state for fixture/static rendering; the hook drives it live. */
  state?: OarShellConnectionState;
  /** Controlled drawer open state; omit for uncontrolled disclosure. */
  open?: boolean;
  /** Initial drawer open state when uncontrolled. Defaults to false (collapsed). */
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** §11 GUI ⇄ TUI exclusive handoff state. */
  handoffState?: OarHandoffState;
  onSwitchToTui?: () => void;
  onReturnToGui?: () => void;
  labels?: Partial<OarInspectorShellPanelLabels>;
  className?: string;
}

const DEFAULT_LABELS: OarInspectorShellPanelLabels = {
  title: 'Manual shell',
  runnerLabel: 'Runner',
  terminalTitle: 'Manual terminal',
  emptyRunners: 'No runners available',
  connecting: 'Connecting',
  connected: 'Connected',
  closed: 'Closed',
  error: 'Cannot connect to the manual shell',
  expand: 'Show raw terminal',
  collapse: 'Hide raw terminal',
};

const STATE_CLASS: Record<OarShellConnectionState, string> = {
  connecting: 'text-content-secondary',
  connected: 'text-running-text',
  closed: 'text-content-secondary',
  error: 'text-tint-fail-ink',
};

function mergeLabels(
  overrides?: Partial<OarInspectorShellPanelLabels>,
): OarInspectorShellPanelLabels {
  return { ...DEFAULT_LABELS, ...overrides };
}

export function OarInspectorShellPanel({
  runners,
  selectedRunnerId,
  onSelectRunner,
  loadAdapter,
  fallbackAdapter,
  state: controlledState,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  handoffState = 'OAR_ACTIVE',
  onSwitchToTui,
  onReturnToGui,
  labels: labelOverrides,
  className,
}: OarInspectorShellPanelProps) {
  const labels = mergeLabels(labelOverrides);
  const [internalRunnerId, setInternalRunnerId] = useState<string | null>(null);
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const drawerId = useId();
  const open = controlledOpen ?? internalOpen;

  const activeRunnerId =
    selectedRunnerId !== undefined
      ? selectedRunnerId
      : (internalRunnerId ?? runners[0]?.id ?? null);

  const mount = useManualShellMount({
    runnerId: open && runners.length > 0 ? activeRunnerId : null,
    loadAdapter,
    fallbackAdapter,
  });

  const state = controlledState ?? mount.state;

  const selectRunner = (id: string) => {
    setInternalRunnerId(id);
    onSelectRunner?.(id);
  };

  const { t } = useI18n();
  const toggleOpen = () => {
    const next = !open;
    if (controlledOpen === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };

  return (
    <div
      data-testid="oar-inspector-shell-panel"
      data-status={state}
      data-open={open ? 'true' : 'false'}
      className={cn(
        'flex min-w-0 flex-col overflow-hidden rounded-(--radius-card) bg-card text-foreground shadow-(--e1)',
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2 border-b border-border px-3 py-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={open}
          aria-controls={open ? drawerId : undefined}
          data-testid="oar-shell-toggle"
          onClick={toggleOpen}
          className="h-7 min-w-0 gap-1.5 px-1.5 text-ui font-medium text-foreground pointer-coarse:min-h-11"
        >
          <ChevronRight
            aria-hidden="true"
            strokeWidth={1.75}
            className={cn('size-4 flex-none text-content-secondary', open && 'rotate-90')}
          />
          <span className="truncate">{labels.title}</span>
        </Button>
        <span className="text-caption text-content-secondary">
          {open ? labels.collapse : labels.expand}
        </span>
        {(onSwitchToTui !== undefined || onReturnToGui !== undefined) && (
          <Button
            type="button"
            variant="secondary"
            size="xs"
            data-testid="oar-handoff-toggle"
            disabled={handoffState === 'HANDOFF_DRAINING'}
            onClick={() => {
              if (handoffState === 'TUI_ACTIVE') onReturnToGui?.();
              else if (handoffState === 'OAR_ACTIVE') onSwitchToTui?.();
            }}
            className="ml-auto"
          >
            {handoffState === 'TUI_ACTIVE'
              ? t('回到对话')
              : handoffState === 'HANDOFF_DRAINING'
                ? t('正在排空回合…')
                : t('切到终端')}
          </Button>
        )}
        {open && runners.length > 0 && (
          <fieldset className="m-0 ml-auto inline-flex min-w-0 items-center gap-0.5 rounded-(--radius-control) border-0 bg-secondary p-0.5">
            <legend className="sr-only">{labels.runnerLabel}</legend>
            {runners.map((runner) => (
              <button
                key={runner.id}
                type="button"
                data-testid="oar-shell-runner"
                data-runner-id={runner.id}
                aria-pressed={runner.id === activeRunnerId}
                onClick={() => selectRunner(runner.id)}
                className="inline-flex h-7 min-w-0 items-center justify-center rounded-(--radius-control) px-2 text-caption text-content-secondary focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-(--e1)"
              >
                <span className="truncate" title={runner.label}>
                  {runner.label}
                </span>
              </button>
            ))}
          </fieldset>
        )}
      </div>

      {handoffState !== 'OAR_ACTIVE' && (
        <div
          data-testid="oar-handoff-banner"
          className="flex items-center justify-between gap-2 border-b border-border bg-tint-wait-soft px-3 py-1.5 text-caption text-tint-wait-ink"
        >
          <span>{t('此会话当前已在终端中打开')}</span>
        </div>
      )}

      {open && (
        <div id={drawerId} data-testid="oar-shell-drawer" className="flex min-h-0 flex-1 flex-col">
          {runners.length === 0 ? (
            <div
              data-testid="oar-shell-empty"
              className="flex min-h-24 flex-1 items-center justify-center px-4 py-8 text-center text-ui text-content-secondary"
            >
              {labels.emptyRunners}
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col">
              <div
                data-testid="oar-shell-status"
                role="status"
                className={cn('px-3 pt-2 text-caption', STATE_CLASS[state])}
              >
                {labels[state]}
              </div>
              <div className="relative m-2 min-h-48 flex-1 overflow-hidden rounded-(--radius-control) border border-border bg-(--surface-1)">
                <div
                  ref={mount.containerRef}
                  data-testid="oar-shell-terminal-host"
                  title={labels.terminalTitle}
                  className="absolute inset-0"
                />
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default OarInspectorShellPanel;

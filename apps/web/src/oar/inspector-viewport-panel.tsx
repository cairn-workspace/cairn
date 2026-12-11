import { cn } from 'cn';
import { MonitorSmartphone } from 'lucide-react';
import type { ReactNode } from 'react';

export type OarViewportKind = 'desktop' | 'browser';

export type OarViewportStatus = 'ready' | 'loading' | 'error';

export interface OarInspectorViewportSnapshot {
  kind: OarViewportKind;
  width: number;
  height: number;
  url?: string | null;
  /** A captured data URL for the current viewport, when one exists. */
  imageUrl?: string | null;
  capturedAt?: number | null;
}

export interface OarInspectorViewportPanelLabels {
  title: string;
  frameAlt: string;
  loading: string;
  empty: string;
  error: string;
  noFrame: string;
  url: string;
  captured: string;
  dimensions: string;
  kind: Record<OarViewportKind, string>;
}

export interface OarInspectorViewportPanelProps {
  viewport: OarInspectorViewportSnapshot | null;
  status?: OarViewportStatus;
  errorMessage?: string | null;
  labels?: Partial<OarInspectorViewportPanelLabels>;
  className?: string;
}

const DEFAULT_LABELS: OarInspectorViewportPanelLabels = {
  title: 'Viewport',
  frameAlt: 'Live viewport snapshot',
  loading: 'Loading viewport',
  empty: 'No viewport selected',
  error: 'Could not load the viewport',
  noFrame: 'No frame captured yet',
  url: 'URL',
  captured: 'Captured {time}',
  dimensions: '{w} × {h}',
  kind: {
    desktop: 'Desktop',
    browser: 'Browser',
  },
};

function mergeLabels(
  overrides?: Partial<OarInspectorViewportPanelLabels>,
): OarInspectorViewportPanelLabels {
  return {
    ...DEFAULT_LABELS,
    ...overrides,
    kind: { ...DEFAULT_LABELS.kind, ...overrides?.kind },
  };
}

function dimensionsOf(
  viewport: OarInspectorViewportSnapshot,
  labels: OarInspectorViewportPanelLabels,
): string {
  return labels.dimensions
    .replace('{w}', String(viewport.width))
    .replace('{h}', String(viewport.height));
}

function timeOf(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function StateLine({ testId, children }: { testId: string; children: ReactNode }) {
  return (
    <div
      data-testid={testId}
      className="flex min-h-24 flex-1 items-center justify-center px-4 py-8 text-center text-ui text-content-secondary"
    >
      {children}
    </div>
  );
}

export function OarInspectorViewportPanel({
  viewport,
  status = 'ready',
  errorMessage,
  labels: labelOverrides,
  className,
}: OarInspectorViewportPanelProps) {
  const labels = mergeLabels(labelOverrides);

  return (
    <div
      data-testid="oar-inspector-viewport-panel"
      data-status={status}
      data-kind={viewport?.kind}
      className={cn(
        'flex min-w-0 flex-col overflow-hidden rounded-(--radius-card) bg-card text-foreground shadow-(--e1)',
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2 border-b border-border px-3 py-2">
        <span className="flex-none text-ui font-medium">{labels.title}</span>
        {status === 'ready' && viewport !== null && (
          <span
            data-testid="oar-viewport-meta"
            className="min-w-0 truncate text-caption tabular-nums text-content-secondary"
          >
            {labels.kind[viewport.kind]} · {dimensionsOf(viewport, labels)}
          </span>
        )}
      </div>

      {status === 'loading' && (
        <StateLine testId="oar-viewport-loading">{labels.loading}</StateLine>
      )}

      {status === 'error' && (
        <div
          data-testid="oar-viewport-error"
          className="flex min-h-24 flex-1 flex-col items-center justify-center px-4 py-8 text-center"
        >
          <p className="m-0 text-ui text-content-secondary">{labels.error}</p>
          {errorMessage !== undefined && errorMessage !== null && errorMessage !== '' && (
            <p
              data-testid="oar-viewport-error-message"
              className="m-0 mt-1 text-caption text-tint-fail-ink"
            >
              {errorMessage}
            </p>
          )}
        </div>
      )}

      {status === 'ready' && viewport === null && (
        <StateLine testId="oar-viewport-empty">{labels.empty}</StateLine>
      )}

      {status === 'ready' && viewport !== null && viewport.imageUrl == null && (
        <StateLine testId="oar-viewport-no-frame">
          <span className="flex flex-col items-center gap-2">
            <MonitorSmartphone
              aria-hidden
              className="size-5.5 text-content-secondary"
              strokeWidth={1.75}
            />
            <span>{labels.noFrame}</span>
          </span>
        </StateLine>
      )}

      {status === 'ready' && viewport !== null && viewport.imageUrl != null && (
        <div className="m-2 flex min-h-24 flex-1 items-center justify-center overflow-hidden rounded-(--radius-control) border border-border bg-(--screen-letterbox)">
          <img
            data-testid="oar-viewport-frame"
            src={viewport.imageUrl}
            alt={labels.frameAlt}
            className="max-h-full max-w-full object-contain"
          />
        </div>
      )}

      {status === 'ready' && viewport !== null && (
        <div className="flex min-w-0 items-baseline gap-2 border-t border-border px-3 py-2">
          {viewport.url != null && viewport.url !== '' && (
            <>
              <span className="flex-none text-caption text-content-secondary">{labels.url}</span>
              <span
                data-testid="oar-viewport-url"
                className="min-w-0 flex-1 truncate font-mono text-caption text-content-secondary"
                title={viewport.url}
              >
                {viewport.url}
              </span>
            </>
          )}
          {viewport.capturedAt != null && (
            <span className="ml-auto flex-none text-caption tabular-nums text-content-secondary">
              {labels.captured.replace('{time}', timeOf(viewport.capturedAt))}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export default OarInspectorViewportPanel;

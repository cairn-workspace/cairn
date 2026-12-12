import { cn } from 'cn';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { withPreviewCsp } from '../board/design/srcdoc.js';
import { compileTsxInParentWorker } from './tsx-preview-client.js';

export type OarArtifactKind = 'html' | 'tsx';

export type OarPreviewStatus = 'ready' | 'loading' | 'error';

export interface OarHtmlArtifactVersion {
  id: string;
  label: string;
  kind: 'html';
  html: string;
  createdAt?: string;
}

export interface OarTsxArtifactVersion {
  id: string;
  label: string;
  kind: 'tsx';
  source: string;
  /** Compiled bundle output produced by the in-browser TSX worker. */
  compiledHtml?: string | null;
  createdAt?: string;
}

export type OarArtifactVersion = OarHtmlArtifactVersion | OarTsxArtifactVersion;

export interface OarInspectorPreviewPanelLabels {
  title: string;
  versionsLabel: string;
  frameTitle: string;
  empty: string;
  loading: string;
  error: string;
  noVersion: string;
  emptyVersion: string;
  uncompiled: string;
  externalBlocked: string;
  kind: Record<OarArtifactKind, string>;
}

export interface OarInspectorPreviewPanelProps {
  versions: readonly OarArtifactVersion[];
  status?: OarPreviewStatus;
  errorMessage?: string | null;
  selectedVersionId?: string | null;
  onSelectVersion?: (id: string) => void;
  labels?: Partial<OarInspectorPreviewPanelLabels>;
  className?: string;
}

/** Strict iframe sandbox shared with the design frame; no same-origin. */
export const PREVIEW_SANDBOX = 'allow-scripts allow-forms allow-downloads';

const DEFAULT_LABELS: OarInspectorPreviewPanelLabels = {
  title: 'Deliverables',
  versionsLabel: 'Artifact versions',
  frameTitle: 'Deliverable preview',
  empty: 'No deliverable versions',
  loading: 'Loading preview',
  error: 'Could not load the preview',
  noVersion: 'Select a version to preview',
  emptyVersion: 'This version has no preview content',
  uncompiled: 'This TSX version has not been compiled',
  externalBlocked: 'This version references an external resource and was not loaded',
  kind: {
    html: 'HTML',
    tsx: 'TSX',
  },
};

const ATTR_REF = /(?:src|href|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi;
const IMPORT_REF = /@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)')/gi;

function isExternalRef(value: string): boolean {
  return /^(?:https?:)?\/\//i.test(value.trim());
}

/** External CDN/style/script references embedded in a preview document. The
 *  CSP already blocks them at runtime; this list drives the honest error. */
export function findExternalResources(content: string): string[] {
  const found: string[] = [];
  for (const match of content.matchAll(ATTR_REF)) {
    const value = match[1] ?? match[2] ?? match[3] ?? '';
    if (isExternalRef(value)) found.push(value.trim());
  }
  for (const match of content.matchAll(CSS_URL)) {
    const value = match[1] ?? match[2] ?? match[3] ?? '';
    if (isExternalRef(value)) found.push(value.trim());
  }
  for (const match of content.matchAll(IMPORT_REF)) {
    const value = match[1] ?? match[2] ?? '';
    if (isExternalRef(value)) found.push(value.trim());
  }
  return [...new Set(found)];
}

interface PreviewBuild {
  srcDoc: string | null;
  reason: 'ok' | 'empty' | 'uncompiled' | 'external';
  external: readonly string[];
}

function buildPreview(version: OarArtifactVersion): PreviewBuild {
  const content = version.kind === 'tsx' ? (version.compiledHtml ?? '') : version.html;
  if (content.trim() === '') {
    return {
      srcDoc: null,
      reason: version.kind === 'tsx' ? 'uncompiled' : 'empty',
      external: [],
    };
  }
  const external = findExternalResources(content);
  if (external.length > 0) return { srcDoc: null, reason: 'external', external };
  return { srcDoc: withPreviewCsp(content), reason: 'ok', external: [] };
}

/** The guarded srcdoc for a version, or null when it cannot be rendered. */
export function previewSrcdocFor(version: OarArtifactVersion): string | null {
  return buildPreview(version).srcDoc;
}

function mergeLabels(
  overrides?: Partial<OarInspectorPreviewPanelLabels>,
): OarInspectorPreviewPanelLabels {
  return {
    ...DEFAULT_LABELS,
    ...overrides,
    kind: { ...DEFAULT_LABELS.kind, ...overrides?.kind },
  };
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

export function OarInspectorPreviewPanel({
  versions,
  status = 'ready',
  errorMessage,
  selectedVersionId,
  onSelectVersion,
  labels: labelOverrides,
  className,
}: OarInspectorPreviewPanelProps) {
  const labels = mergeLabels(labelOverrides);
  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(null);

  const activeId =
    selectedVersionId !== undefined
      ? selectedVersionId
      : (internalSelectedId ?? versions[versions.length - 1]?.id ?? null);
  const selected = versions.find((version) => version.id === activeId) ?? null;
  const needsWorkerCompile =
    selected !== null &&
    selected.kind === 'tsx' &&
    (selected.compiledHtml == null || selected.compiledHtml.trim() === '') &&
    selected.source.trim() !== '';
  const tsxSource = selected?.kind === 'tsx' ? selected.source : null;
  const tsxVersionId = selected?.kind === 'tsx' ? selected.id : null;
  const [compiledMap, setCompiledMap] = useState<
    Record<string, { source: string; html: string | null; error: string | null }>
  >({});

  useEffect(() => {
    if (!needsWorkerCompile || tsxVersionId === null || tsxSource === null) return;
    const cached = compiledMap[tsxVersionId];
    if (cached !== undefined && cached.source === tsxSource) return;
    let cancelled = false;
    void compileTsxInParentWorker(tsxSource).then((result) => {
      if (cancelled) return;
      setCompiledMap((prev) => ({
        ...prev,
        [tsxVersionId]: result.ok
          ? { source: tsxSource, html: result.html, error: null }
          : { source: tsxSource, html: null, error: result.error },
      }));
    });
    return () => {
      cancelled = true;
    };
  }, [needsWorkerCompile, tsxVersionId, tsxSource, compiledMap]);

  const workerEntry =
    needsWorkerCompile && tsxVersionId !== null ? compiledMap[tsxVersionId] : undefined;
  const canUseWorker = typeof Worker !== 'undefined';
  const workerCompiling =
    canUseWorker &&
    needsWorkerCompile &&
    (workerEntry === undefined || workerEntry.source !== tsxSource);
  const workerError =
    needsWorkerCompile && workerEntry !== undefined && workerEntry.source === tsxSource
      ? workerEntry.error
      : null;

  const effectiveSelected = useMemo<OarArtifactVersion | null>(() => {
    if (selected === null) return null;
    if (
      needsWorkerCompile &&
      selected.kind === 'tsx' &&
      workerEntry !== undefined &&
      workerEntry.source === selected.source &&
      workerEntry.html !== null
    ) {
      return { ...selected, compiledHtml: workerEntry.html };
    }
    return selected;
  }, [selected, needsWorkerCompile, workerEntry]);

  const preview = useMemo(
    () => (effectiveSelected === null ? null : buildPreview(effectiveSelected)),
    [effectiveSelected],
  );
  const effectiveStatus: OarPreviewStatus =
    status !== 'ready'
      ? status
      : workerCompiling
        ? 'loading'
        : workerError !== null
          ? 'error'
          : 'ready';
  const effectiveErrorMessage = status === 'error' ? errorMessage : (workerError ?? errorMessage);

  const selectVersion = (id: string) => {
    setInternalSelectedId(id);
    onSelectVersion?.(id);
  };

  const showSwitcher = status === 'ready' && versions.length > 1;

  return (
    <div
      data-testid="oar-inspector-preview-panel"
      data-status={effectiveStatus}
      data-kind={selected?.kind}
      className={cn(
        'flex min-w-0 flex-col overflow-hidden rounded-(--radius-card) bg-card text-foreground shadow-(--e1)',
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2 border-b border-border px-3 py-2">
        <span className="flex-none text-ui font-medium">{labels.title}</span>
        {selected !== null && (
          <span
            data-testid="oar-preview-version-label"
            className="flex min-w-0 items-baseline gap-1.5 text-caption text-content-secondary"
          >
            <span className="truncate" title={selected.label}>
              {selected.label}
            </span>
            <span className="flex-none">{labels.kind[selected.kind]}</span>
          </span>
        )}
        {showSwitcher && (
          <fieldset className="m-0 ml-auto inline-flex min-w-0 items-center gap-0.5 rounded-(--radius-control) border-0 bg-secondary p-0.5">
            <legend className="sr-only">{labels.versionsLabel}</legend>
            {versions.map((version) => (
              <button
                key={version.id}
                type="button"
                data-testid="oar-preview-version"
                data-version-id={version.id}
                aria-pressed={version.id === activeId}
                onClick={() => selectVersion(version.id)}
                className="inline-flex h-7 min-w-0 items-center justify-center rounded-(--radius-control) px-2 text-caption text-content-secondary focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-(--e1)"
              >
                <span className="truncate" title={version.label}>
                  {version.label}
                </span>
              </button>
            ))}
          </fieldset>
        )}
      </div>

      {effectiveStatus === 'loading' && (
        <StateLine testId="oar-preview-loading">{labels.loading}</StateLine>
      )}

      {effectiveStatus === 'error' && (
        <div
          data-testid="oar-preview-error"
          className="flex min-h-24 flex-1 flex-col items-center justify-center px-4 py-8 text-center"
        >
          <p className="m-0 text-ui text-content-secondary">{labels.error}</p>
          {effectiveErrorMessage !== undefined &&
            effectiveErrorMessage !== null &&
            effectiveErrorMessage !== '' && (
              <p
                data-testid="oar-preview-error-message"
                className="m-0 mt-1 text-caption text-tint-fail-ink"
              >
                {effectiveErrorMessage}
              </p>
            )}
        </div>
      )}

      {effectiveStatus === 'ready' && versions.length === 0 && (
        <StateLine testId="oar-preview-empty">{labels.empty}</StateLine>
      )}

      {effectiveStatus === 'ready' && versions.length > 0 && selected === null && (
        <StateLine testId="oar-preview-no-version">{labels.noVersion}</StateLine>
      )}

      {effectiveStatus === 'ready' && preview !== null && preview.reason === 'uncompiled' && (
        <StateLine testId="oar-preview-uncompiled">{labels.uncompiled}</StateLine>
      )}

      {effectiveStatus === 'ready' && preview !== null && preview.reason === 'empty' && (
        <StateLine testId="oar-preview-empty-version">{labels.emptyVersion}</StateLine>
      )}

      {effectiveStatus === 'ready' && preview !== null && preview.reason === 'external' && (
        <div
          data-testid="oar-preview-blocked"
          data-external-count={preview.external.length}
          className="flex min-h-24 flex-1 items-center justify-center px-4 py-8 text-center text-ui text-content-secondary"
        >
          {labels.externalBlocked}
        </div>
      )}

      {effectiveStatus === 'ready' &&
        preview !== null &&
        preview.reason === 'ok' &&
        preview.srcDoc !== null && (
          <div className="relative min-h-0 flex-1 bg-(--page-preview)">
            <iframe
              data-testid="oar-preview-frame"
              title={labels.frameTitle}
              sandbox={PREVIEW_SANDBOX}
              srcDoc={preview.srcDoc}
              className="size-full border-0 bg-(--page-preview)"
            />
          </div>
        )}
    </div>
  );
}

export default OarInspectorPreviewPanel;

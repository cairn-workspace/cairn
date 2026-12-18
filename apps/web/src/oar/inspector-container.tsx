import { cn } from 'cn';
import { createElement, lazy, type ReactNode, Suspense, useState } from 'react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs.js';
import type { OarInspectorDiffPanelProps } from './inspector-diff-panel.js';
import type { OarInspectorPreviewPanelProps } from './inspector-preview-panel.js';
import type { OarInspectorShellPanelProps } from './inspector-shell-panel.js';
import type { OarInspectorViewportPanelProps } from './inspector-viewport-panel.js';

export type OarInspectorTabId = 'diff' | 'preview' | 'shell' | 'viewport';

export const OAR_INSPECTOR_TAB_ORDER = [
  'diff',
  'preview',
  'shell',
  'viewport',
] as const satisfies readonly OarInspectorTabId[];

/** A tab panel supplied by the caller: an already-built node (which may be a
 *  `React.lazy` element) or a synchronous renderer resolved only when its tab
 *  is active. */
export type OarInspectorTabSlot = ReactNode | (() => ReactNode);

export interface OarInspectorContainerLabels {
  tablist: string;
  loading: string;
  tabs: Record<OarInspectorTabId, string>;
}

export interface OarInspectorContainerProps {
  /** Controlled active tab. Omit to let the container track its own state. */
  activeTab?: OarInspectorTabId;
  /** Initial tab when uncontrolled. Defaults to the first tab (`diff`). */
  defaultTab?: OarInspectorTabId;
  onTabChange?: (tab: OarInspectorTabId) => void;
  /** Per-tab panels. A supplied slot overrides the default lazy panel. */
  slots?: Partial<Record<OarInspectorTabId, OarInspectorTabSlot>>;
  /** Props for the default lazy `diff` panel (used when `slots.diff` is absent). */
  diffPanelProps?: Omit<OarInspectorDiffPanelProps, 'className'>;
  /** Props for the default lazy `preview` panel (used when `slots.preview` is absent). */
  previewPanelProps?: Omit<OarInspectorPreviewPanelProps, 'className'>;
  /** Props for the default lazy `shell` panel (used when `slots.shell` is absent). */
  shellPanelProps?: Omit<OarInspectorShellPanelProps, 'className'>;
  /** Props for the default lazy `viewport` panel (used when `slots.viewport` is absent). */
  viewportPanelProps?: Omit<OarInspectorViewportPanelProps, 'className'>;
  labels?: Partial<OarInspectorContainerLabels>;
  className?: string;
}

const DEFAULT_LABELS: OarInspectorContainerLabels = {
  tablist: 'Inspector',
  loading: 'Loading panel',
  tabs: {
    diff: 'Diff & files',
    preview: 'Preview',
    shell: 'Shell',
    viewport: 'Viewport',
  },
};

// Every heavy panel is split out of the entry bundle: the type imports above
// are erased, and each module (with its dependencies) enters only when its tab
// is first opened.
const LazyDiffPanel = lazy(() => import('./inspector-diff-panel.js'));
const LazyPreviewPanel = lazy(() => import('./inspector-preview-panel.js'));
const LazyShellPanel = lazy(() => import('./inspector-shell-panel.js'));
const LazyViewportPanel = lazy(() => import('./inspector-viewport-panel.js'));

const DEFAULT_DIFF_PROPS: Omit<OarInspectorDiffPanelProps, 'className'> = { files: [] };
const DEFAULT_PREVIEW_PROPS: Omit<OarInspectorPreviewPanelProps, 'className'> = {
  versions: [],
};
const DEFAULT_SHELL_PROPS: Omit<OarInspectorShellPanelProps, 'className'> = { runners: [] };
const DEFAULT_VIEWPORT_PROPS: Omit<OarInspectorViewportPanelProps, 'className'> = {
  viewport: null,
};

function mergeLabels(
  overrides?: Partial<OarInspectorContainerLabels>,
): OarInspectorContainerLabels {
  return {
    ...DEFAULT_LABELS,
    ...overrides,
    tabs: { ...DEFAULT_LABELS.tabs, ...overrides?.tabs },
  };
}

function isInspectorTab(value: unknown): value is OarInspectorTabId {
  return (
    typeof value === 'string' && (OAR_INSPECTOR_TAB_ORDER as readonly string[]).includes(value)
  );
}

function PanelLoading({ label }: { label: string }) {
  return (
    <div
      data-testid="oar-inspector-panel-loading"
      className="flex min-h-24 items-center justify-center px-4 py-8 text-center text-ui text-content-secondary"
    >
      {label}
    </div>
  );
}

/** The default lazy panel for a tab, with real prop types and honest empty
 *  defaults so an unsupplied tab still mounts something usable. */
function defaultPanel(tab: OarInspectorTabId, props: OarInspectorContainerProps): ReactNode {
  switch (tab) {
    case 'diff':
      return createElement(LazyDiffPanel, props.diffPanelProps ?? DEFAULT_DIFF_PROPS);
    case 'preview':
      return createElement(LazyPreviewPanel, props.previewPanelProps ?? DEFAULT_PREVIEW_PROPS);
    case 'shell':
      return createElement(LazyShellPanel, props.shellPanelProps ?? DEFAULT_SHELL_PROPS);
    case 'viewport':
      return createElement(LazyViewportPanel, props.viewportPanelProps ?? DEFAULT_VIEWPORT_PROPS);
  }
}

function resolveSlot(tab: OarInspectorTabId, props: OarInspectorContainerProps): ReactNode {
  const slot = props.slots?.[tab];
  if (slot !== undefined) return typeof slot === 'function' ? slot() : slot;
  return defaultPanel(tab, props);
}

interface PanelBodyProps {
  tab: OarInspectorTabId;
  props: OarInspectorContainerProps;
  labels: OarInspectorContainerLabels;
}

/** Mounted only while its tab is active, so a hidden tab's renderer never runs
 *  and switching to an already-loaded tab has nothing left to fetch. */
function PanelBody({ tab, props, labels }: PanelBodyProps) {
  return (
    <Suspense fallback={<PanelLoading label={labels.loading} />}>
      {resolveSlot(tab, props)}
    </Suspense>
  );
}

export function OarInspectorContainer(props: OarInspectorContainerProps) {
  const { activeTab, defaultTab = 'diff', onTabChange, labels: labelOverrides, className } = props;
  const labels = mergeLabels(labelOverrides);
  const [internalTab, setInternalTab] = useState<OarInspectorTabId>(defaultTab);
  const current = activeTab ?? internalTab;

  const changeTab = (value: unknown) => {
    if (!isInspectorTab(value) || value === current) return;
    setInternalTab(value);
    onTabChange?.(value);
  };

  return (
    <Tabs
      value={current}
      onValueChange={changeTab}
      data-testid="oar-inspector"
      data-active-tab={current}
      className={cn(
        '@container/oar-inspector flex min-w-0 flex-col overflow-hidden rounded-(--radius-card) bg-card text-foreground shadow-(--e1)',
        className,
      )}
    >
      <TabsList
        variant="line"
        aria-label={labels.tablist}
        data-testid="oar-inspector-tablist"
        className="flex w-full justify-start gap-1 overflow-x-auto border-b border-border px-2"
      >
        {OAR_INSPECTOR_TAB_ORDER.map((tab) => (
          <TabsTrigger
            key={tab}
            value={tab}
            data-testid={`oar-inspector-tab-${tab}`}
            className="h-8 flex-none px-2.5 text-caption text-content-secondary data-active:text-foreground pointer-coarse:h-11"
          >
            {labels.tabs[tab]}
          </TabsTrigger>
        ))}
      </TabsList>

      {OAR_INSPECTOR_TAB_ORDER.map((tab) => (
        <TabsContent
          key={tab}
          value={tab}
          data-testid={`oar-inspector-panel-${tab}`}
          className="min-h-0 flex-1 overflow-auto"
        >
          <PanelBody tab={tab} props={props} labels={labels} />
        </TabsContent>
      ))}
    </Tabs>
  );
}

export default OarInspectorContainer;

import {
  Brain,
  FileText,
  Globe,
  Laptop,
  ListChecks,
  type LucideIcon,
  PackageCheck,
  ScrollText,
} from 'lucide-react';
import { releaseInlineArtifact } from './artifact/inline-artifact.js';
import { releaseBrowserPaneResources } from './browser-pane.js';

export interface SidePanelAvailabilityContext {
  hasBrowser: boolean;
  hasTrace: boolean;
  hasFiles: boolean;
}

export interface SidePanelLifecycleContext {
  teamId?: string | undefined;
  browserId?: string | null | undefined;
  fileKeys?: readonly string[] | undefined;
  onOpenBrowser?: () => void;
  onReleaseBrowserLease?: (teamId: string, computerId: string, leaseId: string) => void;
  onReleaseFile?: (key: string) => void;
  onReleaseTrace?: () => void;
  onReleaseMemory?: () => void;
}

export interface SidePanelPaneDefinition {
  label: string;
  shortcut: string;
  icon: LucideIcon;
  phoneTab: boolean;
  launchable: boolean;
  available: (ctx: SidePanelAvailabilityContext) => boolean;
  open: (ctx: SidePanelLifecycleContext) => void;
  release: (ctx: SidePanelLifecycleContext) => void;
}

export const SIDE_PANEL_PANES = {
  tasks: {
    label: '任务',
    shortcut: 'T',
    icon: ListChecks,
    phoneTab: true,
    launchable: true,
    available: () => true,
    open: () => {},
    release: () => {},
  },
  made: {
    label: '成果',
    shortcut: 'D',
    icon: PackageCheck,
    phoneTab: true,
    launchable: true,
    available: () => true,
    open: () => {},
    release: () => {},
  },
  browser: {
    label: 'Coordinator 的浏览器',
    shortcut: 'B',
    icon: Globe,
    phoneTab: false,
    launchable: true,
    available: (ctx) => ctx.hasBrowser,
    open: (ctx) => ctx.onOpenBrowser?.(),
    release: (ctx) =>
      releaseBrowserPaneResources(ctx.teamId, ctx.browserId, ctx.onReleaseBrowserLease),
  },
  machines: {
    label: '执行机',
    shortcut: 'C',
    icon: Laptop,
    phoneTab: true,
    launchable: true,
    available: () => true,
    open: () => {},
    release: () => {},
  },
  trace: {
    label: '运行记录',
    shortcut: 'L',
    icon: ScrollText,
    phoneTab: true,
    launchable: true,
    available: (ctx) => ctx.hasTrace,
    open: () => {},
    release: (ctx) => ctx.onReleaseTrace?.(),
  },
  memory: {
    label: '记忆',
    shortcut: 'M',
    icon: Brain,
    phoneTab: true,
    launchable: true,
    available: () => true,
    open: () => {},
    release: (ctx) => ctx.onReleaseMemory?.(),
  },
  artifact: {
    label: '文件',
    shortcut: 'F',
    icon: FileText,
    phoneTab: false,
    launchable: false,
    available: (ctx) => ctx.hasFiles,
    open: () => {},
    release: (ctx) => {
      for (const key of ctx.fileKeys ?? []) {
        releaseInlineArtifact(key);
        ctx.onReleaseFile?.(key);
      }
    },
  },
} as const satisfies Record<string, SidePanelPaneDefinition>;

export type SidePanelPane = keyof typeof SIDE_PANEL_PANES;

export const SIDE_PANEL_PANE_ORDER = Object.keys(SIDE_PANEL_PANES) as readonly SidePanelPane[];

export function isSidePanelPane(value: string): value is SidePanelPane {
  return Object.hasOwn(SIDE_PANEL_PANES, value);
}

export function availableSidePanelPanes(ctx: SidePanelAvailabilityContext): SidePanelPane[] {
  return SIDE_PANEL_PANE_ORDER.filter(
    (pane) => SIDE_PANEL_PANES[pane].launchable && SIDE_PANEL_PANES[pane].available(ctx),
  );
}

export function runSidePanelOpen(pane: SidePanelPane, ctx: SidePanelLifecycleContext = {}): void {
  SIDE_PANEL_PANES[pane].open(ctx);
}

export function runSidePanelRelease(
  pane: SidePanelPane,
  ctx: SidePanelLifecycleContext = {},
): void {
  SIDE_PANEL_PANES[pane].release(ctx);
}

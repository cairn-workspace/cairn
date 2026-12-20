import { cn } from 'cn';
import { Maximize2, Minimize2, X } from 'lucide-react';
import { type ReactNode, useLayoutEffect, useMemo, useState } from 'react';
import { IconTooltip } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { WindowControlsReserve } from '../components/window-controls.js';
import { useI18n } from '../i18n/provider.js';
import type { FileTarget } from './file-pane.js';
import { RULED_TITLE_ROW } from './sheet-toolbar-slot.js';
import { FileSwitcher, HeadRule, SidePanelHeadContext } from './side-panel-head.js';
import { SIDE_PANEL_PANES, type SidePanelPane } from './side-panel-panes.js';

const HEAD_ICON = 'text-content-secondary hover:text-foreground';
const TITLE_AND_TOOLS_MIN = 340;

export function SidePanelTabBar({
  files,
  activePane,
  activeFileKey,
  maximized,
  narrow,
  hideHead = false,
  toolbarSlot,
  focusSwitcher,
  onSelectFile,
  onCloseFile,
  onCloseOtherFiles,
  onToggleMaximized,
  onCollapse,
  children,
}: {
  files: readonly FileTarget[];
  activePane: SidePanelPane | null;
  activeFileKey: string | null;
  maximized: boolean;
  narrow: boolean;
  hideHead?: boolean;
  toolbarSlot?: ReactNode;
  focusSwitcher?: ReactNode;
  onSelectFile: (target: FileTarget) => void;
  onCloseFile: (key: string) => void;
  onCloseOtherFiles: (key: string) => void;
  onToggleMaximized: () => void;
  onCollapse: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const [room, setRoom] = useState<number | null>(null);
  const [claimed, setClaimed] = useState(false);
  const isArtifactActive = activePane === 'artifact';
  const stacked = isArtifactActive && room !== null && room < TITLE_AND_TOOLS_MIN;
  const toolsBelow = stacked && claimed;
  useLayoutEffect(() => {
    if (slot === null) return;
    const measure = () => {
      setRoom(slot.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    return () => observer.disconnect();
  }, [slot]);
  const activeFile = files.find((file) => file.key === activeFileKey) ?? null;
  const head = useMemo(
    () => ({
      slot,
      files,
      activeFileKey,
      onSelectFile,
      onCloseFile,
      onCloseOtherFiles,
      stacked,
      claim: setClaimed,
    }),
    [slot, files, activeFileKey, onSelectFile, onCloseFile, onCloseOtherFiles, stacked],
  );

  return (
    <SidePanelHeadContext.Provider value={head}>
      {!hideHead && (
        <div
          data-panel-head=""
          data-tauri-drag-region="deep"
          data-testid={isArtifactActive ? 'artifact-panel-head' : 'side-panel-head'}
          className={cn(
            'desktop-titlebar-head flex flex-none items-center gap-1 pr-2 pl-3',
            narrow ? 'h-12 border-b border-border' : RULED_TITLE_ROW,
          )}
        >
          {toolbarSlot}
          {focusSwitcher}
          <div
            ref={setSlot}
            data-testid="side-panel-head-slot"
            className="flex min-w-0 flex-1 items-center gap-1"
          >
            {isArtifactActive && !claimed && activeFile !== null && (
              <FileSwitcher name={activeFile.name} />
            )}
            {activePane !== null && !isArtifactActive && (
              <span
                data-testid="side-panel-title"
                className="truncate px-1.5 text-ui font-medium text-foreground"
              >
                {t(SIDE_PANEL_PANES[activePane].label)}
              </span>
            )}
          </div>
          {activePane !== null && <HeadRule className={toolsBelow ? 'invisible' : undefined} />}
          {!narrow && (
            <IconTooltip
              label={maximized ? t('退出全屏') : t('全屏')}
              side="bottom"
              trigger={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  data-testid={isArtifactActive ? 'artifact-full' : 'side-panel-maximize'}
                  data-panel-maximize=""
                  aria-label={maximized ? t('退出全屏') : t('全屏')}
                  aria-pressed={maximized}
                  onClick={onToggleMaximized}
                  className={HEAD_ICON}
                />
              }
            >
              {maximized ? (
                <Minimize2 aria-hidden className="size-4" />
              ) : (
                <Maximize2 aria-hidden className="size-4" />
              )}
            </IconTooltip>
          )}
          <IconTooltip
            label={t('关闭')}
            side="bottom"
            trigger={
              <Button
                variant="ghost"
                size="icon-sm"
                data-panel-close=""
                data-testid={isArtifactActive ? 'artifact-close' : 'side-panel-close'}
                aria-label={t('关闭')}
                onClick={onCollapse}
                className={`${HEAD_ICON} pointer-coarse:size-11`}
              />
            }
          >
            <X aria-hidden className="size-4" />
          </IconTooltip>
          <WindowControlsReserve />
        </div>
      )}
      {children}
    </SidePanelHeadContext.Provider>
  );
}

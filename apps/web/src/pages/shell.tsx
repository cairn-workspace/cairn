import { type ReactNode, useContext } from 'react';
import { createPortal } from 'react-dom';
import { AppSidebar } from '../board/app-sidebar.js';
import type { SidebarSelected } from '../board/sidebar.js';
import { InfoTip } from '../components/info-tip.js';
import { SegmentedTabs } from '../components/segmented.js';
import { SHEET, SHEET_ROW } from '../components/sheet.js';
import { WindowControlsReserve } from '../components/window-controls.js';
import { useI18n } from '../i18n/provider.js';
import type { FixtureSet } from '../types/records.js';
import { EmbeddedShell } from './embedded-shell.js';

export {
  EmbeddedShell,
  type EmbeddedShellValue,
  type SettingsBreadcrumbTail,
  useEmbeddedShellActive,
} from './embedded-shell.js';

export interface PageTab {
  id: string;
  label: string;
  disabled?: boolean;
}

export function TabGroup({
  tabs,
  tab,
  onTab,
}: {
  tabs: PageTab[];
  tab: string;
  onTab?: (id: string) => void;
}) {
  const { t } = useI18n();
  return (
    <SegmentedTabs
      optionHandle="page-tab"
      value={tab}
      onChange={(next) => onTab?.(next)}
      options={tabs.map((item) => ({
        value: item.id,
        label: t(item.label),
        disabled: item.disabled === true,
      }))}
    />
  );
}

function pageInfoTip(info?: string) {
  return info !== undefined ? <InfoTip info={info} /> : null;
}

export function PageTopbar({
  title,
  info,
  tabs,
  tab,
  onTab,
  actions,
}: {
  title: ReactNode;
  info?: string;
  tabs?: PageTab[];
  tab?: string;
  onTab?: (id: string) => void;
  actions?: ReactNode;
}) {
  return (
    <header
      data-testid="page-topbar"
      data-tauri-drag-region="deep"
      className="desktop-titlebar-head flex h-14 flex-none items-center gap-3 px-6 whitespace-nowrap"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <h1 className="min-w-0 truncate voice-title text-title text-foreground">{title}</h1>
        {pageInfoTip(info)}
      </div>
      {tabs != null && tab != null && <TabGroup tabs={tabs} tab={tab} onTab={onTab} />}
      <div className="ml-auto flex flex-none items-center gap-0.5">{actions}</div>
      <WindowControlsReserve />
    </header>
  );
}

interface PageShellProps {
  route: string;
  fixture: FixtureSet;
  selected?: SidebarSelected;
  title: ReactNode;
  info?: string;
  tabs?: PageTab[];
  tab?: string;
  onTab?: (id: string) => void;
  actions?: ReactNode;
  bleed?: boolean;
  fixedViewport?: boolean;
  children: ReactNode;
}

export function PageShell({
  route,
  fixture,
  selected,
  title,
  info,
  tabs,
  tab,
  onTab,
  actions,
  bleed = false,
  fixedViewport = false,
  children,
}: PageShellProps) {
  const shell = useContext(EmbeddedShell);
  const embedded = shell !== null;
  return (
    <div
      className={
        embedded
          ? 'flex h-full min-w-0 flex-1 overflow-hidden'
          : 'page-shell flex h-full overflow-hidden bg-(--surface-1)'
      }
      data-route={route}
    >
      {!embedded && <AppSidebar fixture={fixture} selected={selected} />}
      <div className={embedded ? 'relative flex min-w-0 flex-1' : `page-main ${SHEET_ROW}`}>
        <div
          data-slot={embedded ? undefined : 'sheet'}
          className={embedded ? 'contents' : `${SHEET} flex-col`}
        >
          <div className="page-main-col flex min-h-0 min-w-0 flex-1 flex-col">
            {embedded ? (
              info !== undefined &&
              shell.titleMetaSlot !== null &&
              createPortal(pageInfoTip(info), shell.titleMetaSlot)
            ) : (
              <PageTopbar
                title={title}
                info={info}
                tabs={tabs}
                tab={tab}
                onTab={onTab}
                actions={actions}
              />
            )}
            <div
              className={
                fixedViewport
                  ? `flex min-h-0 flex-1 flex-col overflow-hidden max-md:overflow-y-auto${bleed ? '' : ' px-4'}`
                  : `flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto${bleed ? '' : ' px-4'}`
              }
            >
              {bleed ? (
                children
              ) : (
                <div
                  data-testid="page-col"
                  className={embedded ? 'w-full pt-1 pb-6' : 'mx-auto w-192 max-w-full pt-4'}
                >
                  {children}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

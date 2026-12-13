import { BRAND } from '@cairn/shared';
import { BookOpen, MessageSquare, Monitor, Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useLiveData } from '../api/provider.js';
import { KeyHint } from '../components/key-hint.js';
import { Button } from '../components/ui/button.js';
import { DIALOG_BUTTON, DialogShell } from '../components/ui/dialog-shell.js';
import { Kbd } from '../components/ui/kbd.js';
import { MENU_SEPARATOR_CLS } from '../components/ui/menu.js';
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover.js';
import { SeededAvatar } from '../components/ui/seeded-avatar.js';
import { Separator } from '../components/ui/separator.js';
import { type DesktopHostStatus, desktopHost } from '../desktop-shell.js';
import { useI18n } from '../i18n/provider.js';
import { keyLabel, listedKeyCommands, useKeyCommand } from '../keymap/keymap.js';
import { HostChangeDialog } from '../resources/host-change-dialog.js';

const ACCOUNT_AVATAR_CLS = 'size-5 flex-none';
const POPOVER_AVATAR_CLS = 'size-8 flex-none';
const MENU_ICON_CLS = 'size-4 flex-none text-muted-foreground';
// The account panel is a menu: menu rows (32px, the menu-item corner) and dividers inset to the text column.
const PANEL_ROW_CLS =
  'h-8 w-full justify-start gap-2 rounded-(--radius-control) px-2.5 font-normal pointer-coarse:h-11';
const PANEL_SEPARATOR_CLS = `${MENU_SEPARATOR_CLS} data-horizontal:w-auto`;

export interface SidebarAccountPanelProps {
  displayName: string;
  avatarSrc: string | null | undefined;
  // Opens the 更换主机 dialog; absent outside the desktop app.
  onChangeHost?: () => void;
  onCommandPalette?: () => void;
  onOpenDocs?: () => void;
  onFeedback?: () => void;
}

export function SidebarAccountPanel(props: SidebarAccountPanelProps) {
  const { t } = useI18n();
  const { displayName, avatarSrc, onChangeHost, onCommandPalette, onOpenDocs, onFeedback } = props;
  return (
    <>
      <div className="flex items-center gap-2 px-2.5 py-2">
        <SeededAvatar
          className={POPOVER_AVATAR_CLS}
          name={displayName}
          src={avatarSrc}
          fallback="/avatar-user.png"
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-ui font-medium text-foreground">{displayName}</span>
          </div>
          <p
            className="truncate text-xs text-muted-foreground"
            data-testid="sidebar-account-subtitle"
          >
            {t('本机模式')}
          </p>
        </div>
      </div>
      <Separator className={PANEL_SEPARATOR_CLS} />
      {onChangeHost !== undefined && (
        <>
          <Button
            variant="ghost"
            size="sm"
            className={PANEL_ROW_CLS}
            data-testid="account-host-change"
            onClick={onChangeHost}
          >
            <Monitor className={MENU_ICON_CLS} />
            <span className="truncate">{t('更换主机')}</span>
          </Button>
          <Separator className={PANEL_SEPARATOR_CLS} />
        </>
      )}
      <div className="flex flex-col">
        <Button
          variant="ghost"
          size="sm"
          className={PANEL_ROW_CLS}
          data-testid="sidebar-account-command"
          onClick={onCommandPalette}
        >
          <Search className={MENU_ICON_CLS} />
          <span className="truncate">{t('命令面板')}</span>
          <KeyHint className="ml-auto pl-3">{keyLabel('search.toggle')}</KeyHint>
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className={PANEL_ROW_CLS}
          data-testid="sidebar-account-docs"
          onClick={onOpenDocs}
        >
          <BookOpen className={MENU_ICON_CLS} />
          <span className="truncate">{t('使用文档')}</span>
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className={PANEL_ROW_CLS}
          data-testid="sidebar-account-feedback"
          onClick={onFeedback}
        >
          <MessageSquare className={MENU_ICON_CLS} />
          <span className="truncate">{t('发送反馈')}</span>
        </Button>
      </div>
    </>
  );
}

export function SidebarAccount({
  compact = false,
  onSearch,
  onFeedback,
}: {
  compact?: boolean;
  onSearch: () => void;
  onFeedback?: () => void;
}) {
  const { t } = useI18n();
  const { user } = useLiveData();
  const [open, setOpen] = useState(false);
  const [docsOpen, setDocsOpen] = useState(false);
  const [hostStatus, setHostStatus] = useState<DesktopHostStatus | null>(null);
  const [changingHost, setChangingHost] = useState(false);

  const displayName = user.displayName.trim() !== '' ? user.displayName : BRAND.manifestName;
  const avatarSrc = user.avatarUrl;
  const hostBridge = desktopHost();
  useEffect(() => {
    if (!open || hostBridge === null) return;
    let cancelled = false;
    void hostBridge.status().then(
      (next) => {
        if (!cancelled) setHostStatus(next);
      },
      () => {
        if (!cancelled) setHostStatus(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [hostBridge, open]);

  const openCommandPalette = () => {
    setOpen(false);
    onSearch();
  };

  const openDocsModal = () => {
    setOpen(false);
    setDocsOpen(true);
  };

  const openFeedbackModal = () => {
    setOpen(false);
    onFeedback?.();
  };

  const openHostChange = () => {
    setOpen(false);
    setChangingHost(true);
  };

  // The desktop app's 更换主机… (menu bar and tray) opens the same dialog.
  useKeyCommand(
    'host.change',
    () => {
      if (hostBridge === null) return false;
      void hostBridge.status().then(
        (next) => {
          setHostStatus(next);
          setChangingHost(true);
        },
        () => setHostStatus(null),
      );
      return undefined;
    },
    hostBridge !== null,
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size={compact ? 'icon' : 'sm'}
            data-testid="sidebar-account"
            aria-label={compact ? displayName : undefined}
            // Plate-less at rest like Rex's footer icons; the shared press rules paint hover, press and menu-open. The
            // avatar's centre sits 25px from the sidebar's left edge (the corner line).
            className={
              compact
                ? 'size-9 justify-center rounded-full p-0 text-foreground'
                : 'h-8 max-w-full min-w-0 justify-start gap-2 rounded-full pr-2 pl-1.5 font-normal text-content-secondary hover:text-foreground aria-expanded:text-foreground'
            }
          />
        }
      >
        <SeededAvatar
          className={compact ? 'size-7 flex-none rounded-full' : ACCOUNT_AVATAR_CLS}
          name={displayName}
          src={avatarSrc}
          fallback="/avatar-user.png"
        />
        {!compact && <span className="truncate text-ui">{displayName}</span>}
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        data-testid="sidebar-account-popover"
        className="w-64 gap-0 p-(--menu-pad)"
      >
        <SidebarAccountPanel
          displayName={displayName}
          avatarSrc={avatarSrc}
          {...(hostBridge !== null && hostStatus !== null ? { onChangeHost: openHostChange } : {})}
          onCommandPalette={openCommandPalette}
          onOpenDocs={openDocsModal}
          onFeedback={openFeedbackModal}
        />
      </PopoverContent>
      {hostBridge !== null && hostStatus !== null && (
        <HostChangeDialog
          open={changingHost}
          status={hostStatus}
          bridge={hostBridge}
          onClose={() => setChangingHost(false)}
          onStatus={setHostStatus}
        />
      )}
      {docsOpen && (
        <DialogShell
          title={t('快捷键与工作台指南')}
          open
          size="s"
          onClose={() => setDocsOpen(false)}
          footer={
            <Button
              variant="primary"
              type="button"
              className={DIALOG_BUTTON}
              onClick={() => setDocsOpen(false)}
            >
              {t('关闭')}
            </Button>
          }
        >
          <div className="flex flex-col gap-3 text-ui text-content-secondary">
            <p className="m-0">
              {t('左栏切换执行机与项目频道，点击顶栏居中胶囊展开右侧详情、内嵌浏览器与高级面板。')}
            </p>
            <div
              data-testid="shortcut-list"
              className="flex flex-col gap-2 rounded-(--radius-card) bg-card p-3 text-foreground"
            >
              {listedKeyCommands().map(({ id, title }) => (
                <div key={id} className="flex items-center justify-between gap-2">
                  <span>{t(title)}</span>
                  <Kbd>{keyLabel(id)}</Kbd>
                </div>
              ))}
            </div>
          </div>
        </DialogShell>
      )}
    </Popover>
  );
}

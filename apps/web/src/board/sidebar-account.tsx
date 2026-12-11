import { BRAND } from '@cairn/shared';
import { BookOpen, Laptop, MessageSquare, Monitor, Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useLiveData } from '../api/provider.js';
import { KeyHint } from '../components/key-hint.js';
import { modChord } from '../components/shortcut-hint.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { DIALOG_BUTTON, DialogShell } from '../components/ui/dialog-shell.js';
import { Kbd } from '../components/ui/kbd.js';
import { MENU_SEPARATOR_CLS } from '../components/ui/menu.js';
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover.js';
import { SeededAvatar } from '../components/ui/seeded-avatar.js';
import { Separator } from '../components/ui/separator.js';
import { toastError } from '../components/ui/toaster.js';
import { type DesktopHostStatus, desktopHost } from '../desktop-shell.js';
import { useI18n } from '../i18n/provider.js';

const ACCOUNT_AVATAR_CLS = 'size-5 flex-none';
const POPOVER_AVATAR_CLS = 'size-8 flex-none';
const MENU_ICON_CLS = 'size-4 flex-none text-muted-foreground';
// The account panel is a menu: menu rows (32px, the menu-item corner) and dividers inset to the text column.
const PANEL_ROW_CLS =
  'h-8 w-full justify-start gap-2 rounded-(--radius-menu-item) px-2.5 font-normal pointer-coarse:h-11';
const PANEL_SEPARATOR_CLS = `${MENU_SEPARATOR_CLS} data-horizontal:w-auto`;

export interface AccountHostRow {
  id: string;
  label: string;
  active: boolean;
  local: boolean;
  switchable: boolean;
}

export interface SidebarAccountPanelProps {
  displayName: string;
  avatarSrc: string | null | undefined;
  onRemoteHost: boolean;
  desktopHostAvailable: boolean;
  hosts?: readonly AccountHostRow[];
  switchingHost: boolean;
  onCommandPalette?: () => void;
  onOpenDocs?: () => void;
  onFeedback?: () => void;
  onSwitchHost?: (id: string) => void;
}

export function SidebarAccountPanel(props: SidebarAccountPanelProps) {
  const { t } = useI18n();
  const {
    displayName,
    avatarSrc,
    onRemoteHost,
    desktopHostAvailable,
    hosts,
    switchingHost,
    onCommandPalette,
    onOpenDocs,
    onFeedback,
    onSwitchHost,
  } = props;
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
      {desktopHostAvailable && hosts !== undefined && hosts.length > 1 && (
        <>
          <div className="flex flex-col" data-testid="account-host-list">
            <div className="px-2.5 pt-1 text-caption font-medium text-content-secondary">
              {t('主机')}
            </div>
            {hosts.map((host) => (
              <Button
                key={host.id}
                variant="ghost"
                size="sm"
                className={PANEL_ROW_CLS}
                data-testid="account-host-row"
                data-host-id={host.id}
                data-host-active={host.active ? 'true' : 'false'}
                aria-current={host.active ? 'true' : undefined}
                disabled={!host.switchable || switchingHost}
                onClick={() => onSwitchHost?.(host.id)}
              >
                {host.local ? (
                  <Laptop className={MENU_ICON_CLS} />
                ) : (
                  <Monitor className={MENU_ICON_CLS} />
                )}
                <span className="truncate">{host.label}</span>
                {host.active && (
                  <Badge variant="outline" className="ml-auto flex-none font-normal">
                    {t('当前')}
                  </Badge>
                )}
              </Button>
            ))}
            {onRemoteHost && (
              <p className="px-2.5 text-ui text-muted-foreground" data-testid="account-host-hint">
                {t('远程工作区只能切回本机')}
              </p>
            )}
          </div>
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
          <KeyHint className="ml-auto pl-3">{modChord('K')}</KeyHint>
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
  onSearch?: () => void;
  onFeedback?: () => void;
} = {}) {
  const { t } = useI18n();
  const { user } = useLiveData();
  const [open, setOpen] = useState(false);
  const [docsOpen, setDocsOpen] = useState(false);
  const [hostStatus, setHostStatus] = useState<DesktopHostStatus | null>(null);
  const [switchingHost, setSwitchingHost] = useState(false);

  const displayName = user.displayName.trim() !== '' ? user.displayName : BRAND.manifestName;
  const avatarSrc = user.avatarUrl;
  const hostBridge = desktopHost();
  const localConnection = hostStatus?.connections.find((conn) => conn.kind === 'local') ?? null;
  const onRemoteHost =
    hostStatus !== null && localConnection !== null && hostStatus.activeId !== localConnection.id;
  const hosts: AccountHostRow[] =
    hostStatus === null
      ? []
      : hostStatus.connections.map((conn) => ({
          id: conn.id,
          label: conn.kind === 'local' ? t('本机') : conn.name,
          active: conn.id === hostStatus.activeId,
          local: conn.kind === 'local',
          switchable:
            conn.id !== hostStatus.activeId && (onRemoteHost ? conn.kind === 'local' : true),
        }));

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
    if (onSearch !== undefined) {
      onSearch();
      return;
    }
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'k', metaKey: true, ctrlKey: true, bubbles: true }),
    );
  };

  const openDocsModal = () => {
    setOpen(false);
    setDocsOpen(true);
  };

  const openFeedbackModal = () => {
    setOpen(false);
    onFeedback?.();
  };

  const handleSwitchHost = async (id: string) => {
    if (hostBridge === null) return;
    setSwitchingHost(true);
    try {
      const next = await hostBridge.switch(id);
      if (next !== null) setHostStatus(next);
      setOpen(false);
    } catch (error) {
      toastError(t('切换主机失败，请重试。'), error);
    } finally {
      setSwitchingHost(false);
    }
  };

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
                : 'h-8 max-w-full min-w-0 justify-start gap-2 rounded-(--radius-button) pr-2 pl-1.5 font-normal text-content-secondary hover:text-foreground aria-expanded:text-foreground'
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
          onRemoteHost={onRemoteHost}
          desktopHostAvailable={hostBridge !== null}
          hosts={hosts}
          switchingHost={switchingHost}
          onCommandPalette={openCommandPalette}
          onOpenDocs={openDocsModal}
          onFeedback={openFeedbackModal}
          onSwitchHost={(id) => void handleSwitchHost(id)}
        />
      </PopoverContent>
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
            <div className="flex flex-col gap-2 rounded-xl bg-card p-3 text-foreground">
              <div className="flex items-center justify-between gap-2">
                <span>{t('全局搜索与命令面板')}</span>
                <Kbd>⌘K</Kbd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>{t('聚焦当前对话输入框')}</span>
                <Kbd>⌘J</Kbd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>{t('收起或展开侧边栏')}</span>
                <Kbd>⌘\</Kbd>
              </div>
            </div>
          </div>
        </DialogShell>
      )}
    </Popover>
  );
}

import { Ellipsis } from 'lucide-react';
import { useNavigate } from 'react-router';
import { ICON_BTN_ICON, IconTooltip, PANE_ICON_BTN } from '../components/icon-tooltip.js';
import { KeyedMenuContent, KeyedMenuItem } from '../components/menu-keys.js';
import { Button } from '../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu.js';
import { useI18n } from '../i18n/provider.js';
import { settingsHref } from '../settings/settings-href.js';

// The selected runner's actions: rename, its settings and the manual terminal, then adding a runner (plan S7 moves
// Add Runner here from the list).
export function MachineMenu({
  name,
  machineSettings,
  onRename,
  terminalOpen,
  onTerminal,
}: {
  name: string;
  machineSettings: string | null;
  onRename: (() => void) | null;
  terminalOpen: boolean;
  onTerminal: () => void;
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  return (
    <DropdownMenu>
      <IconTooltip
        label={t('{name} 的操作', { name })}
        side="bottom"
        trigger={
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                data-testid="machine-menu"
                aria-label={t('{name} 的操作', { name })}
                className={PANE_ICON_BTN}
              />
            }
          />
        }
      >
        <Ellipsis aria-hidden="true" className={ICON_BTN_ICON} strokeWidth={1.75} />
      </IconTooltip>
      <KeyedMenuContent side="bottom" align="end" sideOffset={4} className="w-auto min-w-40">
        {onRename !== null && (
          <KeyedMenuItem shortcut="N" data-testid="machine-rename" onClick={onRename}>
            {t('重命名')}
          </KeyedMenuItem>
        )}
        {machineSettings !== null && (
          <KeyedMenuItem
            shortcut="E"
            data-testid="machine-settings"
            onClick={() => void navigate(machineSettings)}
          >
            {t('执行机设置')}
          </KeyedMenuItem>
        )}
        <KeyedMenuItem shortcut="T" data-testid="machine-terminal" onClick={onTerminal}>
          {terminalOpen ? t('关闭手动终端') : t('手动终端')}
        </KeyedMenuItem>
        <DropdownMenuSeparator />
        <KeyedMenuItem
          shortcut="A"
          data-testid="machines-add"
          onClick={() => void navigate(settingsHref('machines'))}
        >
          {t('添加执行机')}
        </KeyedMenuItem>
      </KeyedMenuContent>
    </DropdownMenu>
  );
}

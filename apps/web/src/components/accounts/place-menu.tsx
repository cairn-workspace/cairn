import type { MachineRecord } from '@cairn/shared';
import { ChevronLeft, ChevronRight, Laptop, Plus, Server } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { useNavigate } from 'react-router';
import { hostOfMachine, useAccountHosts } from '../../api/runner-accounts.js';
import { useNarrow } from '../../board/use-narrow.js';
import { useI18n } from '../../i18n/provider.js';
import { settingsHref } from '../../settings/settings-href.js';
import { machineDisplayName } from '../machine-display-name.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '../ui/dropdown-menu.js';
import { HostAccountsMenu, HostRowLabel } from './account-switch-menu.js';
import { hostNeedsYou } from './account-vendors.js';

const ROW_CLS = 'h-auto min-h-11 cursor-pointer items-center gap-3 py-1.5';

function HostGlyph({ kind }: { kind: MachineRecord['kind'] }) {
  return kind === 'local' ? (
    <Laptop className="size-4 flex-none text-content-secondary" />
  ) : (
    <Server className="size-4 flex-none text-content-secondary" />
  );
}

/**
 * True when a runner's current account is out of quota or signed out: the switcher wears the ochre dot (L2). The menu
 * lists runners, so the Coordinator's accounts, kept in Settings › 模型 › 服务商, raise no dot here.
 */
export function usePlacesNeedYou(): boolean {
  const { hosts } = useAccountHosts({ includeServer: false });
  return hosts.some((host) => hostNeedsYou(host));
}

/**
 * The sidebar's 切换执行机 menu (direction A, 12-12): one row per host; a host that reports accounts opens them, grouped by
 * vendor, on hover (a drill-in on a phone), and a click there switches, two clicks from any page.
 */
export function PlaceMenu({
  machines,
  search,
  trigger,
}: {
  machines: MachineRecord[];
  /** The page's own search params, kept when the menu opens Settings › 执行机. */
  search: string;
  trigger: ReactNode;
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const narrow = useNarrow();
  const [drill, setDrill] = useState<string | null>(null);
  const now = Date.now();
  const places = machines.map((machine) => ({
    id: machine.id,
    machine,
    host: hostOfMachine(machine),
  }));
  const drilled = narrow ? places.find((place) => place.id === drill)?.host : undefined;
  const openMachines = () => navigate({ pathname: settingsHref('machines'), search });
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (!open) setDrill(null);
      }}
    >
      {trigger}
      <DropdownMenuContent
        align="start"
        sideOffset={8}
        data-testid="sidebar-place-menu"
        className="w-72"
      >
        {drilled != null ? (
          <>
            <DropdownMenuItem
              data-testid="place-back"
              closeOnClick={false}
              onClick={() => setDrill(null)}
              className="gap-2 font-medium"
            >
              <ChevronLeft aria-hidden className="text-content-secondary" />
              <span className="truncate">{drilled.name}</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <HostAccountsMenu host={drilled} />
          </>
        ) : (
          <>
            {places.map(({ id, machine, host }) => {
              const label =
                host === null ? (
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-ui leading-4.5 font-medium text-foreground">
                      {machineDisplayName(machine)}
                    </span>
                    {machine.hostname && (
                      <span className="truncate text-caption leading-4 text-content-secondary">
                        {machine.hostname}
                      </span>
                    )}
                  </span>
                ) : (
                  <HostRowLabel host={host} now={now} />
                );
              const glyph = <HostGlyph kind={machine.kind} />;
              if (host === null)
                return (
                  <DropdownMenuItem
                    key={id}
                    data-testid={`place-option-${id}`}
                    onClick={openMachines}
                    className={ROW_CLS}
                  >
                    {glyph}
                    {label}
                  </DropdownMenuItem>
                );
              if (narrow)
                return (
                  <DropdownMenuItem
                    key={id}
                    data-testid={`place-option-${id}`}
                    closeOnClick={false}
                    onClick={() => setDrill(id)}
                    className={ROW_CLS}
                  >
                    {glyph}
                    {label}
                    <ChevronRight aria-hidden className="text-content-secondary" />
                  </DropdownMenuItem>
                );
              return (
                <DropdownMenuSub key={id}>
                  <DropdownMenuSubTrigger data-testid={`place-option-${id}`} className={ROW_CLS}>
                    {glyph}
                    {label}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent data-testid={`place-accounts-${id}`} className="w-80">
                    <HostAccountsMenu host={host} />
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              );
            })}
            {places.length > 0 && <DropdownMenuSeparator />}
            <DropdownMenuItem
              data-testid="sidebar-connect-server"
              onClick={openMachines}
              className="h-auto min-h-11 cursor-pointer items-center gap-3 py-1.5 whitespace-nowrap"
            >
              <Plus className="size-4 flex-none text-content-secondary" />
              <span className="whitespace-nowrap text-ui">{t('连接电脑或服务器…')}</span>
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

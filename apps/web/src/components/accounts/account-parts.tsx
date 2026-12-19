import { MODEL_SOURCE_RUNTIME_LABELS, MODEL_SOURCE_RUNTIMES } from '@cairn/shared';
import { cn } from 'cn';
import type { ComponentType, ReactNode, SVGProps } from 'react';
import type {
  MachineProvider,
  MachineWithProviders,
  ProviderRuntime,
} from '../../api/claude-accounts.js';
import type { AccountHost } from '../../api/runner-accounts.js';
import { useI18n } from '../../i18n/provider.js';
import { CODE_PILL_CLS } from '../code-pill.js';
import { MachineIcon, MachineName } from '../machine-label.js';
import { engineMarkFor } from '../model-identity.js';
import { SETTINGS_ROW_CLS, SettingsCard } from '../settings-list.js';
import { RingSpinner } from '../ui/ring-spinner.js';
import { StatusChip, type StatusTone } from '../ui/status-chip.js';
import { hostOsWord, hostShortName } from './account-vendors.js';

const DAY = 86_400_000;

type Mark = ComponentType<SVGProps<SVGSVGElement>>;

export const PROVIDERS: Record<ProviderRuntime, { label: string; Mark: Mark }> = Object.fromEntries(
  MODEL_SOURCE_RUNTIMES.map((runtime) => [
    runtime,
    {
      label: runtime === 'pi' ? 'Pi' : MODEL_SOURCE_RUNTIME_LABELS[runtime],
      Mark: engineMarkFor(runtime),
    },
  ]),
) as Record<ProviderRuntime, { label: string; Mark: Mark }>;

export function useClock(): (ts: number, now: number) => string {
  const { locale } = useI18n();
  const tag = locale === 'en' ? 'en-US' : 'zh-CN';
  return (ts, now) =>
    new Intl.DateTimeFormat(
      tag,
      ts - now < DAY
        ? { hour: '2-digit', minute: '2-digit', hour12: false }
        : ts - now < 6 * DAY
          ? { weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }
          : { month: 'short', day: 'numeric' },
    ).format(ts);
}

const LOGIN_CHIP: Record<MachineProvider['login'], { tone: StatusTone; label: string }> = {
  'logged-in': { tone: 'done', label: '已登录' },
  'logged-out': { tone: 'confirm', label: '未登录' },
  unknown: { tone: 'idle', label: '状态未知' },
};

export function ProviderRow({ provider }: { provider: MachineProvider }) {
  const { t } = useI18n();
  const chip = LOGIN_CHIP[provider.login];
  const { label: name, Mark } = PROVIDERS[provider.runtime];
  const meta = [provider.plan, provider.version].filter((part): part is string => part !== null);
  return (
    <div
      data-testid="provider-row"
      data-runtime={provider.runtime}
      data-login={provider.login}
      className={cn(SETTINGS_ROW_CLS, 'flex-wrap justify-start gap-x-4 gap-y-1')}
    >
      <span className="flex w-32 flex-none items-center gap-2 text-ui text-foreground">
        <Mark width={16} height={16} className="flex-none text-foreground" />
        {name}
      </span>
      <StatusChip tone={chip.tone} className="flex-none">
        {t(chip.label)}
      </StatusChip>
      <span className="flex min-w-0 flex-auto items-center gap-3 text-ui text-content-secondary">
        {meta.length > 0 && <span className="truncate font-mono">{meta.join(' · ')}</span>}
        {provider.login === 'logged-out' && provider.loginCommand !== null && (
          <span className="truncate">
            {t('在这台执行机上运行')}{' '}
            <code data-testid="provider-login-command" className={CODE_PILL_CLS}>
              {provider.loginCommand}
            </code>
          </span>
        )}
      </span>
    </div>
  );
}

export function MachineProvidersCard({
  machine,
  online,
}: {
  machine: MachineWithProviders;
  online: ReactNode;
}) {
  const { t } = useI18n();
  const providers = machine.providers ?? [];
  return (
    <section
      data-testid="machine-providers"
      data-machine-id={machine.id}
      className="flex flex-col gap-2"
    >
      <header className="flex items-center gap-3 px-1">
        <h3 className="m-0 truncate text-ui font-semibold text-foreground">
          <MachineName machine={machine} />
        </h3>
        {online}
      </header>
      <SettingsCard>
        {providers.length === 0 ? (
          <div className={cn(SETTINGS_ROW_CLS, 'text-ui text-content-secondary')}>
            {t('这台执行机尚未上报服务商状态')}
          </div>
        ) : (
          providers.map((provider) => <ProviderRow key={provider.runtime} provider={provider} />)
        )}
      </SettingsCard>
    </section>
  );
}

export function HostLabel({
  host,
  hosts,
  className,
}: {
  host: AccountHost;
  hosts: readonly AccountHost[];
  className?: string;
}) {
  const name = hostShortName(host, hosts);
  const os = hostOsWord(host);
  return (
    <span
      data-testid="account-host"
      data-host-id={host.id}
      className={cn(
        'inline-flex min-w-0 items-center gap-1 text-caption text-content-secondary',
        className,
      )}
      title={os === null ? name : `${name} · ${os}`}
    >
      <MachineIcon
        machine={{
          id: host.id,
          online: host.online,
          ...(host.capabilities === undefined ? {} : { capabilities: host.capabilities }),
        }}
        showPresence={!host.online}
        className="size-4"
      />
      <span className="min-w-0 truncate">{name}</span>
      {os !== null && <span className="flex-none text-(--text-faint)">· {os}</span>}
    </span>
  );
}

export function Waiting({ text }: { text: string }) {
  return (
    <div className="flex min-h-8 items-center gap-2">
      <RingSpinner aria-hidden className="size-4 flex-none" />
      <span role="status" className="min-w-0 flex-1 text-ui text-content-secondary">
        {text}
      </span>
    </div>
  );
}

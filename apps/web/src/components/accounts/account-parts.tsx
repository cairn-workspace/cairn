import { cn } from 'cn';
import type { AccountHost } from '../../api/runner-accounts.js';
import { MachineIcon } from '../machine-label.js';
import { RingSpinner } from '../ui/ring-spinner.js';
import { hostOsWord, hostShortName } from './account-vendors.js';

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

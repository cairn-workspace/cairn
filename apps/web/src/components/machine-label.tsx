import { cn } from 'cn';
import { useContext, useId } from 'react';
import {
  type SimpleIcon,
  siAlmalinux,
  siAlpinelinux,
  siArchlinux,
  siCachyos,
  siCentos,
  siDebian,
  siElementary,
  siEndeavouros,
  siFedora,
  siGentoo,
  siKalilinux,
  siLinux,
  siLinuxmint,
  siManjaro,
  siNixos,
  siOpensuse,
  siPopos,
  siRockylinux,
  siUbuntu,
  siVoidlinux,
  siZorin,
} from 'simple-icons';
import { LOBEHUB_MONO } from '../icons/lobehub-mono.js';

const SUFFIX_LENGTH = 4;
const NON_ALPHANUMERIC = /[^a-z0-9]/gi;

import { MachineIdentityContext, type NamedMachine } from './machine-identity-context.js';

export { MachineIdentityContext, type NamedMachine };

const DISTRIBUTIONS: Readonly<Record<string, SimpleIcon>> = {
  almalinux: siAlmalinux,
  alpine: siAlpinelinux,
  arch: siArchlinux,
  cachyos: siCachyos,
  centos: siCentos,
  debian: siDebian,
  elementary: siElementary,
  endeavouros: siEndeavouros,
  fedora: siFedora,
  gentoo: siGentoo,
  kali: siKalilinux,
  linuxmint: siLinuxmint,
  manjaro: siManjaro,
  nixos: siNixos,
  opensuse: siOpensuse,
  'opensuse-leap': siOpensuse,
  'opensuse-tumbleweed': siOpensuse,
  pop: siPopos,
  rocky: siRockylinux,
  ubuntu: siUbuntu,
  void: siVoidlinux,
  zorin: siZorin,
};

export function machineOsIdentity(machine: Pick<NamedMachine, 'capabilities'>) {
  const platform = machine.capabilities?.osPlatform;
  if (platform === 'darwin') return { label: 'macOS', ...LOBEHUB_MONO.apple };
  if (platform === 'windows') return { label: 'Windows', ...LOBEHUB_MONO.microsoft };
  if (platform !== 'linux') return null;
  const id = machine.capabilities?.osDistribution;
  const icon =
    (id !== undefined && Object.hasOwn(DISTRIBUTIONS, id) ? DISTRIBUTIONS[id] : undefined) ??
    siLinux;
  return { label: icon.title, viewBox: '0 0 24 24', paths: [icon.path] };
}

const ARCH_LABELS: Readonly<Record<string, string>> = {
  x64: 'x64',
  arm64: 'arm64',
  arm: 'arm',
  ia32: 'ia32',
};

export function machineArchLabel(machine: Pick<NamedMachine, 'capabilities'>): string | null {
  const arch = machine.capabilities?.arch;
  return arch === undefined ? null : (ARCH_LABELS[arch] ?? null);
}

export function machinePlatformLabel(machine: Pick<NamedMachine, 'capabilities'>): string | null {
  const os = machineOsIdentity(machine)?.label ?? null;
  const arch = machineArchLabel(machine);
  if (os === null) return arch;
  return arch === null ? os : `${os} · ${arch}`;
}

export function MachineIcon({
  machine,
  className,
  online: onlineProp,
  showPresence = true,
}: {
  machine: Pick<NamedMachine, 'id' | 'capabilities' | 'online'> & { displayName?: string | null };
  className?: string;
  online?: boolean | null;
  showPresence?: boolean;
}) {
  const maskId = useId();
  const machines = useContext(MachineIdentityContext);
  const known = machine.id == null ? undefined : machines.find((row) => row.id === machine.id);
  const identity = machineOsIdentity({ capabilities: machine.capabilities ?? known?.capabilities });
  const resolvedOnline =
    onlineProp !== undefined
      ? onlineProp
      : machine.online !== undefined
        ? machine.online
        : known?.online;
  const presence = showPresence && typeof resolvedOnline === 'boolean' ? resolvedOnline : null;
  return (
    <span
      data-slot="machine-os-icon"
      aria-hidden="true"
      title={identity?.label}
      data-online={presence === null ? undefined : String(presence)}
      className={cn(
        'inline-flex size-5 flex-none items-center justify-center select-none',
        className,
      )}
    >
      <svg aria-hidden="true" viewBox="0 0 24 24" className="size-full">
        {presence !== null && (
          <mask id={maskId}>
            <rect width="24" height="24" fill="var(--mask-keep)" />
            <circle cx="19.2" cy="19.2" r="4.6" fill="var(--mask-cut)" />
          </mask>
        )}
        <g mask={presence !== null ? `url(#${maskId})` : undefined}>
          <rect x="1.5" y="1.5" width="21" height="21" rx="6" className="machine-plate-bg" />
          {identity === null ? (
            <g
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="6.5" y="7" width="11" height="7.5" rx="1.5" />
              <line x1="9.5" y1="17.2" x2="14.5" y2="17.2" />
              <line x1="12" y1="14.5" x2="12" y2="17.2" />
            </g>
          ) : (
            <g
              transform="translate(5.76 5.76) scale(0.52)"
              fill="currentColor"
              fillRule="evenodd"
              clipRule="evenodd"
            >
              {identity.paths.map((d) => (
                <path key={d} d={d} />
              ))}
            </g>
          )}
        </g>
        {presence !== null && (
          <circle
            data-slot="machine-presence-dot"
            data-online={String(presence)}
            cx="19.2"
            cy="19.2"
            r="3"
            className={presence ? 'fill-running' : 'fill-(--text-faint)'}
          />
        )}
      </svg>
    </span>
  );
}

export function machineSecondary(
  machine: NamedMachine,
  all: readonly NamedMachine[],
): string | null {
  if (machine.id == null) return null;
  const twins = all.filter(
    (other) => other.id !== machine.id && other.displayName === machine.displayName,
  );
  if (twins.length === 0) return null;
  return `#${machine.id.replace(NON_ALPHANUMERIC, '').slice(-SUFFIX_LENGTH)}`;
}

export function useMachineNameOf(): (id: string | null | undefined, recorded: string) => string {
  const machines = useContext(MachineIdentityContext);
  return (id, recorded) => {
    const known = id == null ? undefined : machines.find((row) => row.id === id);
    return known?.displayName ?? recorded;
  };
}

export function MachineName({
  machine,
  all = [],
  showIcon = true,
  compact = false,
}: {
  machine: NamedMachine;
  all?: readonly NamedMachine[];
  showIcon?: boolean;
  compact?: boolean;
}) {
  const name = useMachineNameOf()(machine.id, machine.displayName);
  const secondary = machineSecondary(machine, all);
  return (
    <span
      className={cn(
        'inline-flex max-w-full min-w-0 items-center align-middle',
        compact ? 'gap-1.5' : 'gap-2',
      )}
    >
      {showIcon && <MachineIcon machine={machine} className={compact ? 'size-4' : 'size-5'} />}
      <span className="min-w-0 wrap-anywhere">
        {name}
        {secondary !== null && (
          <span className="text-content-secondary">
            {' · '}
            <span data-testid="machine-secondary">{secondary}</span>
          </span>
        )}
      </span>
    </span>
  );
}

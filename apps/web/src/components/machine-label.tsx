import { cn } from 'cn';
import { Monitor } from 'lucide-react';
import { useContext } from 'react';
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

import { machineDisplayName } from './machine-display-name.js';

export { machineDisplayName };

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
}: {
  machine: Pick<NamedMachine, 'id' | 'capabilities'> & { name?: string | null };
  className?: string;
}) {
  const machines = useContext(MachineIdentityContext);
  const known = machine.id == null ? undefined : machines.find((row) => row.id === machine.id);
  const identity = machineOsIdentity({ capabilities: machine.capabilities ?? known?.capabilities });
  return (
    <span
      data-slot="machine-os-icon"
      aria-hidden
      title={identity?.label}
      className={cn('inline-flex size-5 flex-none items-center justify-center', className)}
    >
      {identity === null ? (
        <Monitor aria-hidden className="size-full" />
      ) : (
        <svg
          aria-hidden
          viewBox={identity.viewBox}
          fill="currentColor"
          fillRule="evenodd"
          clipRule="evenodd"
          className="size-full"
        >
          {identity.paths.map((d) => (
            <path key={d} d={d} />
          ))}
        </svg>
      )}
    </span>
  );
}

export function machineSecondary(
  machine: NamedMachine,
  all: readonly NamedMachine[],
): string | null {
  if (machine.id == null) return null;
  const name = machineDisplayName(machine);
  const twins = all.filter(
    (other) => other.id !== machine.id && machineDisplayName(other) === name,
  );
  if (twins.length === 0) return null;
  return `#${machine.id.replace(NON_ALPHANUMERIC, '').slice(-SUFFIX_LENGTH)}`;
}

export function useMachineNameOf(): (id: string | null | undefined, recorded: string) => string {
  const machines = useContext(MachineIdentityContext);
  return (id, recorded) => {
    const known = id == null ? undefined : machines.find((row) => row.id === id);
    return machineDisplayName(known ?? { name: recorded });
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
  const name = useMachineNameOf()(machine.id, machine.name);
  const secondary = machineSecondary(machine, all);
  return (
    <span
      className={cn(
        'inline-flex max-w-full min-w-0 items-center align-middle',
        compact ? 'gap-1.5' : 'gap-2',
      )}
    >
      {showIcon && <MachineIcon machine={machine} className={compact ? 'size-3.5' : undefined} />}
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

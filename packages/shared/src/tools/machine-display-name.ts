const MDNS_SUFFIX = /\.local$/i;
const MAC_NAME_CONFLICT_SUFFIX = /-\d+$/;
const MAC_COMPUTER_NAME_CONFLICT_SUFFIX = /(?:-\d+|\s\(\d+\))$/;
const ENROLLED_RUNNER_SUFFIX = / runner$/i;
const INTERNAL_RUNNER_NAME = /^verify-mac-/i;
const INTERNAL_RUNNER_TAGS: ReadonlySet<string> = new Set(['internal']);
const VERSION_SHAPE = /^[A-Za-z0-9._-]+$/;

function networkName(host: string): string {
  return host.replace(MDNS_SUFFIX, '').replace(MAC_NAME_CONFLICT_SUFFIX, '');
}

export function machineDisplayName(machine: {
  name: string;
  capabilities?: { computerName?: string; hostname?: string } | null;
}): string {
  const computerName = machine.capabilities?.computerName;
  const hostname = machine.capabilities?.hostname;
  if (computerName === undefined || hostname === undefined) return machine.name;
  return networkName(machine.name) === networkName(hostname) ? computerName : machine.name;
}

interface CleanMachineNameSource {
  name: string;
  capabilities?: {
    computerName?: string | undefined;
    hostname?: string | undefined;
    osPlatform?: string | undefined;
    osDistribution?: string | undefined;
    osVersion?: string | undefined;
  } | null;
}

const LINUX_DISTRO_LABELS: Readonly<Record<string, string>> = {
  ubuntu: 'Ubuntu',
  debian: 'Debian',
  raspbian: 'Raspberry Pi OS',
  arch: 'Arch Linux',
  archlinux: 'Arch Linux',
  manjaro: 'Manjaro',
  fedora: 'Fedora',
  rhel: 'Red Hat Enterprise Linux',
  centos: 'CentOS',
  rocky: 'Rocky Linux',
  almalinux: 'AlmaLinux',
  opensuse: 'openSUSE',
  'opensuse-leap': 'openSUSE Leap',
  'opensuse-tumbleweed': 'openSUSE Tumbleweed',
  alpine: 'Alpine Linux',
  nixos: 'NixOS',
  gentoo: 'Gentoo',
  kali: 'Kali Linux',
  linuxmint: 'Linux Mint',
  pop: 'Pop!_OS',
};

const ROLLING_LINUX_DISTROS: ReadonlySet<string> = new Set([
  'arch',
  'archlinux',
  'manjaro',
  'gentoo',
  'opensuse-tumbleweed',
]);

function nonBlank(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text === undefined || text === '' ? undefined : text;
}

function friendlyComputerName(computerName: string): string {
  return computerName
    .replace(MDNS_SUFFIX, '')
    .replace(MAC_COMPUTER_NAME_CONFLICT_SUFFIX, '')
    .trim();
}

function isDetectedName(name: string, hostname: string | undefined): boolean {
  if (MDNS_SUFFIX.test(name)) return true;
  if (hostname === undefined) return false;
  const detected = networkName(hostname).toLowerCase();
  return (
    networkName(name).toLowerCase() === detected ||
    networkName(name.replace(ENROLLED_RUNNER_SUFFIX, '')).toLowerCase() === detected
  );
}

function linuxName(distribution: string | undefined, version: string | undefined): string {
  const id = distribution?.trim().toLowerCase();
  const label = id === undefined ? undefined : LINUX_DISTRO_LABELS[id];
  if (id === undefined || label === undefined) return 'Linux';
  const release = nonBlank(version);
  if (ROLLING_LINUX_DISTROS.has(id) || release === undefined || !VERSION_SHAPE.test(release)) {
    return label;
  }
  return `${label} ${release}`;
}

function windowsName(version: string | undefined): string {
  const release = nonBlank(version);
  return release !== undefined && VERSION_SHAPE.test(release) ? `Windows ${release}` : 'Windows';
}

export function cleanMachineDisplayName(machine: CleanMachineNameSource): string {
  const name = machine.name.trim();
  const capabilities = machine.capabilities ?? undefined;
  const hostname = nonBlank(capabilities?.hostname);
  if (name === '' || !isDetectedName(name, hostname)) return name;
  const computerName = nonBlank(capabilities?.computerName);
  switch (capabilities?.osPlatform) {
    case 'darwin':
      return (
        (computerName !== undefined ? friendlyComputerName(computerName) : '') ||
        networkName(hostname ?? name).trim() ||
        'Mac'
      );
    case 'windows':
      return windowsName(capabilities.osVersion);
    case 'linux':
      return linuxName(capabilities.osDistribution, capabilities.osVersion);
    default:
      return computerName !== undefined ? friendlyComputerName(computerName) || name : name;
  }
}

export function isInternalRunner(machine: {
  name: string;
  tags?: readonly string[] | null | undefined;
}): boolean {
  if (INTERNAL_RUNNER_NAME.test(machine.name.trim())) return true;
  return (machine.tags ?? []).some((tag) => INTERNAL_RUNNER_TAGS.has(tag.trim().toLowerCase()));
}

const MDNS_SUFFIX = /\.local$/i;
const MAC_NAME_CONFLICT_SUFFIX = /-\d+$/;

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

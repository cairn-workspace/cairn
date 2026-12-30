import type { DiscoveredLanHost } from '@cairn/shared';
import { type BonjourBrowseClient, browseLanHostsWithBonjour } from '@cairn/shared/mdns-browse';
import { Bonjour } from 'bonjour-service';

export type { DiscoveredLanHost };

export function browseLanCairnHosts(options?: {
  timeoutMs?: number;
  selfInstanceId?: string | null;
  excludeInstanceIds?: Iterable<string>;
  env?: NodeJS.ProcessEnv;
  createBonjour?: () => BonjourBrowseClient;
  probeReachable?: ((host: DiscoveredLanHost) => Promise<boolean>) | null;
  probeTimeoutMs?: number;
}): Promise<DiscoveredLanHost[]> {
  return browseLanHostsWithBonjour({
    ...options,
    defaultTimeoutMs: 1500,
    defaultCreateBonjour: () => new Bonjour(),
  });
}

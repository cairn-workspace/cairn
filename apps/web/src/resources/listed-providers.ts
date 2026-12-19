import {
  type AccountVendor,
  acpAgentIdFromProvider,
  type ModelSource,
  orderByKeys,
  PROVIDER_OAUTH_PRESET_IDS,
  type ProviderRecord,
  SUBSCRIPTION_PRESET_IDS,
} from '@cairn/shared';
import { Server } from 'lucide-react';
import { useSearchParams } from 'react-router';
import { useModelSources, useProviders } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { type AccountHost, useAccountHosts } from '../api/runner-accounts.js';
import { listedVendors, VENDOR_MARKS } from '../components/accounts/account-vendors.js';
import { AnthropicMark } from '../components/brand-marks.js';
import { engineMarkFor } from '../components/model-identity.js';
import { vendorOfOption } from '../components/model-select-core.js';
import type { ProviderMark } from '../components/providers/provider-panel.js';
import type { ModelOption } from '../fixtures/records.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { presetMarkOf } from './provider-preset-icon.js';

export const isSubscriptionProvider = (record: Pick<ProviderRecord, 'providerId'>) =>
  (PROVIDER_OAUTH_PRESET_IDS as readonly string[]).includes(record.providerId) ||
  (SUBSCRIPTION_PRESET_IDS as readonly string[]).includes(record.providerId);

export function providerMark(record: ProviderRecord): ProviderMark {
  const preset = presetMarkOf(record.providerId);
  if (preset !== undefined) return preset;
  if (record.api === 'anthropic-messages') return AnthropicMark;
  return Server;
}

interface Listing {
  key: string;
  name: string;
  Mark: ProviderMark;
}

export type VendorListing = Listing & { kind: 'vendor'; vendor: AccountVendor };
export type TeamListing = Listing & { kind: 'team'; record: ProviderRecord };
export type AcpListing = Listing & { kind: 'acp'; provider: string; agentId: string };
export type ListedProvider = VendorListing | TeamListing | AcpListing;

export function vendorListing(vendor: AccountVendor): VendorListing {
  const { name, Mark } = VENDOR_MARKS[vendor];
  return { kind: 'vendor', key: `account:${vendor}`, name, Mark, vendor };
}

export function teamListing(record: ProviderRecord): TeamListing {
  return {
    kind: 'team',
    key: `provider:${record.id}`,
    name: record.label,
    Mark: providerMark(record),
    record,
  };
}

export function acpListing(source: ModelSource): AcpListing {
  const provider = source.provider ?? 'acp';
  const agentId = acpAgentIdFromProvider(provider) ?? provider;
  return {
    kind: 'acp',
    key: provider,
    name: source.providerLabel ?? agentId,
    Mark: engineMarkFor(provider),
    provider,
    agentId,
  };
}

export function listedProviders({
  hosts,
  providers,
  order,
  acpSources = [],
}: {
  hosts: readonly AccountHost[];
  providers: readonly ProviderRecord[];
  order: readonly string[] | null;
  acpSources?: readonly ModelSource[];
}) {
  const keyOf = (listing: Listing) => [listing.key];
  const acpMap = new Map<string, AcpListing>();
  for (const source of acpSources) {
    if (source.runtime !== 'acp' || source.runnable === false) continue;
    const provider = source.provider ?? 'acp';
    if (vendorOfOption({ runtime: 'acp', provider }) !== null || acpMap.has(provider)) continue;
    acpMap.set(provider, acpListing(source));
  }
  const teams = providers.map(teamListing);
  const subscriptions: Array<VendorListing | TeamListing> = [
    ...listedVendors(hosts).map(vendorListing),
    ...teams.filter((listing) => isSubscriptionProvider(listing.record)),
  ];
  return {
    subscriptions: orderByKeys(subscriptions, keyOf, order),
    keys: orderByKeys(
      teams.filter((listing) => !isSubscriptionProvider(listing.record)),
      keyOf,
      order,
    ),
    acps: orderByKeys([...acpMap.values()], keyOf, order),
  };
}

export function listedKeyOf(
  option: Pick<ModelOption, 'runtime' | 'provider'>,
  listed: readonly ListedProvider[],
): string | null {
  const vendor = vendorOfOption(option);
  const vendorEntry =
    vendor === null
      ? undefined
      : listed.find((entry) => entry.kind === 'vendor' && entry.vendor === vendor);
  if (vendorEntry !== undefined) return vendorEntry.key;
  if (option.runtime === 'acp') {
    return (
      listed.find((entry) => entry.kind === 'acp' && entry.provider === option.provider)?.key ??
      null
    );
  }
  if (option.runtime !== 'pi') return null;
  return (
    listed.find((entry) => entry.kind === 'team' && entry.record.providerId === option.provider)
      ?.key ?? null
  );
}

export function useListedProviders(): { providers: ListedProvider[]; loading: boolean } {
  const { live, teamId } = useLiveData();
  const [searchParams] = useSearchParams();
  const fixture = resolveScenario(searchParams);
  const providersQ = useProviders(teamId, live);
  const sourcesQ = useModelSources(teamId, live);
  const { hosts, query } = useAccountHosts();
  const allSources = live
    ? (sourcesQ.data?.sources ?? [])
    : (fixture.resources?.providerSources ?? []);
  const { subscriptions, keys, acps } = listedProviders({
    hosts,
    providers: live ? (providersQ.data?.providers ?? []) : (fixture.resources?.providers ?? []),
    order: live ? (providersQ.data?.order ?? null) : (fixture.resources?.providerOrder ?? null),
    acpSources: allSources.filter((s) => s.runtime === 'acp'),
  });
  return {
    providers: [...subscriptions, ...keys, ...acps],
    loading: live && (providersQ.isPending || query.isPending || sourcesQ.isPending),
  };
}

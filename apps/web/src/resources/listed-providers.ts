import { type AccountVendor, orderByKeys, type ProviderRecord } from '@cairn/shared';
import { Server } from 'lucide-react';
import { useSearchParams } from 'react-router';
import { useProviders } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { type AccountHost, useAccountHosts } from '../api/runner-accounts.js';
import { listedVendors, VENDOR_MARKS } from '../components/accounts/account-vendors.js';
import { AnthropicMark } from '../components/brand-marks.js';
import { vendorOfOption } from '../components/model-select-core.js';
import type { ProviderMark } from '../components/providers/provider-panel.js';
import type { ModelOption } from '../fixtures/records.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { presetMarkOf } from './provider-preset-icon.js';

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
export type ListedProvider = VendorListing | TeamListing;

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

export function listedProviders({
  hosts,
  providers,
  order,
}: {
  hosts: readonly AccountHost[];
  providers: readonly ProviderRecord[];
  order: readonly string[] | null;
}): { vendors: VendorListing[]; teams: TeamListing[] } {
  const keyOf = (listing: Listing) => [listing.key];
  return {
    vendors: orderByKeys(listedVendors(hosts).map(vendorListing), keyOf, order),
    teams: orderByKeys(providers.map(teamListing), keyOf, order),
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
  const { hosts, query } = useAccountHosts();
  const { vendors, teams } = listedProviders({
    hosts,
    providers: live ? (providersQ.data?.providers ?? []) : (fixture.resources?.providers ?? []),
    order: live ? (providersQ.data?.order ?? null) : (fixture.resources?.providerOrder ?? null),
  });
  return {
    providers: [...vendors, ...teams],
    loading: live && (providersQ.isPending || query.isPending),
  };
}

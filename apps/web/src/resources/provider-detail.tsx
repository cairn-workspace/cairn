import type { AccountVendor, ProviderRecord } from '@cairn/shared';
import type { AccountHosts } from '../api/runner-accounts.js';
import { AccountVendorDetail } from '../components/accounts/accounts-vendor-panel.js';
import type { ModelOption } from '../fixtures/records.js';
import { type ProviderEditActions, TeamProviderEditor } from './provider-editors.js';

export type ProviderDetailSource =
  | {
      readonly kind: 'subscription';
      readonly vendor: AccountVendor;
      readonly accountHosts: Pick<AccountHosts, 'hosts' | 'runnerCount'>;
      readonly providers: readonly ProviderRecord[];
      readonly models: readonly ModelOption[];
      readonly onOpenProvider: (providerId: string) => void;
    }
  | {
      readonly kind: 'key';
      readonly record: ProviderRecord;
      readonly deadModels: ReadonlySet<string>;
      readonly actions: ProviderEditActions;
    };

export function ProviderDetail({ source }: { source: ProviderDetailSource }) {
  switch (source.kind) {
    case 'subscription':
      return (
        <AccountVendorDetail
          key={source.vendor}
          vendor={source.vendor}
          accountHosts={source.accountHosts}
          providers={source.providers}
          models={source.models}
          onOpenProvider={source.onOpenProvider}
        />
      );
    case 'key':
      return (
        <TeamProviderEditor
          key={source.record.id}
          record={source.record}
          deadModels={source.deadModels}
          actions={source.actions}
        />
      );
  }
}

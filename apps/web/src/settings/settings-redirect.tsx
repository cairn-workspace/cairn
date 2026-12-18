import { Navigate, useLocation } from 'react-router';
import { type AppTarget, sameSurfaceTo } from '../nav/app-nav.js';
import { type SettingsSectionId, settingsHref } from './settings-href.js';
import { SETTINGS_REDIRECT_STATE } from './use-settings-overlay.js';

const LEGACY_ACCOUNT_PARAMS = ['tab', 'vendor'];

function withoutParams(params: URLSearchParams, names: readonly string[]): URLSearchParams {
  for (const name of names) params.delete(name);
  return params;
}

export function legacyAccountsTarget(place: { search: string; hash?: string }): AppTarget {
  return sameSurfaceTo({ pathname: settingsHref('routing'), ...place }, (params) =>
    withoutParams(params, [...LEGACY_ACCOUNT_PARAMS, 'scope']),
  );
}

export function SettingsRedirect({ section }: { section: SettingsSectionId }) {
  const { search, hash } = useLocation();
  return (
    <Navigate
      to={sameSurfaceTo({ pathname: settingsHref(section), search, hash })}
      state={SETTINGS_REDIRECT_STATE}
      replace
    />
  );
}

export function opensLegacyAccounts(params: URLSearchParams): boolean {
  if (params.get('tab') === 'routing') return false;
  return params.has('vendor') || params.get('tab') === 'accounts';
}

export function LegacyModelRoutingRedirect() {
  const { search, hash } = useLocation();
  const routing = new URLSearchParams(search).get('tab') === 'routing';
  return (
    <Navigate
      to={
        routing
          ? sameSurfaceTo({ pathname: settingsHref('routing'), search, hash }, (params) =>
              withoutParams(params, LEGACY_ACCOUNT_PARAMS),
            )
          : legacyAccountsTarget({ search, hash })
      }
      state={SETTINGS_REDIRECT_STATE}
      replace
    />
  );
}

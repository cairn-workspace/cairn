import { Navigate, useLocation, useParams } from 'react-router';
import { sameSurfaceTo } from '../nav/app-nav.js';
import { settingsHref } from '../settings/settings-href.js';
import { SETTINGS_REDIRECT_STATE } from '../settings/use-settings-overlay.js';

export function MachineDetailRedirect() {
  const { search } = useLocation();
  const machineId = useParams<{ id: string }>().id ?? '';
  return (
    <Navigate
      to={sameSurfaceTo({ pathname: settingsHref('machines'), search }, (params) => {
        params.set('machine', machineId);
        return params;
      })}
      state={SETTINGS_REDIRECT_STATE}
      replace
    />
  );
}

import { useRef } from 'react';
import {
  type Location,
  matchRoutes,
  type RouteObject,
  useLocation,
  useNavigate,
} from 'react-router';
import { settingsSectionOf } from './settings-href.js';

interface PageEntry {
  location: Location;
  historyIndex: number | null;
}

function currentHistoryIndex(): number | null {
  const index: unknown = window.history.state?.idx;
  return typeof index === 'number' ? index : null;
}

export const SETTINGS_REDIRECT_STATE = { settingsRedirect: true } as const;

function arrivedBySettingsRedirect(location: Location): boolean {
  const state: unknown = location.state;
  return (
    typeof state === 'object' &&
    state !== null &&
    'settingsRedirect' in state &&
    state.settingsRedirect === true
  );
}

export function useSettingsOverlay(dialogRoutes: RouteObject[]) {
  const location = useLocation();
  const navigate = useNavigate();
  const section = settingsSectionOf(location.pathname);
  const open = section !== null || matchRoutes(dialogRoutes, location) !== null;
  const lastPage = useRef<PageEntry | null>(null);
  const pageBeforeLast = useRef<PageEntry | null>(null);
  const undoneRedirect = useRef<Location | null>(null);
  if (!open) {
    if (lastPage.current?.location !== location) {
      pageBeforeLast.current = lastPage.current;
      lastPage.current = { location, historyIndex: currentHistoryIndex() };
    }
  } else if (arrivedBySettingsRedirect(location) && undoneRedirect.current !== location) {
    undoneRedirect.current = location;
    lastPage.current = pageBeforeLast.current;
  }
  const curParams = new URLSearchParams(location.search);
  const fallbackParams = new URLSearchParams();
  const scenario = curParams.get('scenario');
  if (scenario !== null) fallbackParams.set('scenario', scenario);
  const sim = curParams.get('sim');
  if (sim !== null) fallbackParams.set('sim', sim);
  const fallbackQs = fallbackParams.toString();
  const pageLocation: Partial<Location> = lastPage.current?.location ?? {
    pathname: '/app',
    search: fallbackQs === '' ? '' : `?${fallbackQs}`,
    hash: '',
  };
  const close = () => {
    const page = lastPage.current;
    const now = currentHistoryIndex();
    if (page?.historyIndex != null && now != null && page.historyIndex < now) {
      navigate(page.historyIndex - now);
      return;
    }
    navigate(
      { pathname: pageLocation.pathname, search: pageLocation.search, hash: pageLocation.hash },
      { replace: true },
    );
  };
  return { open, section, pageLocation, close };
}

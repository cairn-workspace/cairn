import { useSyncExternalStore } from 'react';
import { matchRoutes, type RouteObject } from 'react-router';
import { useSidePanelOpen } from '../board/app-sidebar.js';
import { useNarrow, usePanelDocked } from '../board/use-narrow.js';
import { settingsSectionOf } from '../settings/settings-href.js';
import { Toaster } from './ui/toaster.js';

const PANEL_TOAST_INSET = 16;
const COMPOSER_CLEARANCE = 112;

export function PanelAwareToaster({
  router,
  dialogRoutes,
}: {
  router: {
    subscribe: (listener: () => void) => () => void;
    state: { location: { pathname: string; search: string } };
  };
  dialogRoutes: RouteObject[];
}) {
  const location = useSyncExternalStore(router.subscribe, () => router.state.location);
  const docked = usePanelDocked();
  const narrow = useNarrow();
  const panelOpen = useSidePanelOpen(location.pathname, location.search);
  if (narrow) return <Toaster />;
  const dialogOpen =
    matchRoutes(dialogRoutes, location) !== null || settingsSectionOf(location.pathname) !== null;
  const panelOnly = docked && panelOpen;
  return (
    <Toaster
      position="bottom-right"
      offset={{
        right: PANEL_TOAST_INSET,
        bottom: panelOnly || dialogOpen ? PANEL_TOAST_INSET : COMPOSER_CLEARANCE,
      }}
    />
  );
}

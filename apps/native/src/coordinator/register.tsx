import { registerNativeRoute } from '../core/routes.js';
import { registerSlot } from '../slots.js';
import { placeOf } from './place.js';
import { CoordinatorScreen } from './Screen.js';
import { Sidebar } from './Sidebar.js';
import { startCoordinatorData } from './store.js';

registerSlot('sidebar', () => <Sidebar />);
registerNativeRoute({
  pattern: '/app',
  matches: (path) => placeOf(path) !== null,
  render: () => <CoordinatorScreen />,
});
startCoordinatorData();

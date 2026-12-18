import { onConnectionRestored } from '../api/connection-state.js';
import { createOutbox, indexedDbOutboxStore, pageLockOwner } from './outbox.js';

export const chiefOutbox = createOutbox({
  store: indexedDbOutboxStore(),
  owner: pageLockOwner(),
  reconnect: onConnectionRestored,
});

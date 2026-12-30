import { Hono } from 'hono';
import { disposeWarmWorkersWithoutRunner } from '../services/oar/oar-worker-dispatch.js';
import {
  oarStreamStoreOf,
  oarWorkerDispatchOf,
} from '../services/oar/oar-worker-dispatch-context.js';
import { reconcileOpeningWorkerSessions } from '../services/oar/oar-worker-todo-sync.js';
import type { AppContext } from '../system/context.js';
import { registerMachineOarHostAttachmentRoutes } from './oar-streams/machine-host-attachments.js';
import { registerMachineOarHostHistoryRoutes } from './oar-streams/machine-host-history.js';
import { registerMachineOarHostToolRoutes } from './oar-streams/machine-host-tools.js';
import { registerMachineOarHostWakeToolRoutes } from './oar-streams/machine-host-wake-tools.js';
import { registerMachineOarSessionStatusRoutes } from './oar-streams/machine-session-status.js';
import { registerMachineOarSessionStreamRoutes } from './oar-streams/machine-session-streams.js';
import { createOwnerOarControlRoutes } from './oar-streams/owner-control.js';
import { createOwnerOarSseReplayRoutes } from './oar-streams/owner-sse-replay.js';
import { oarWorkerTodoSyncDepsOf } from './oar-streams/shared.js';

export { oarStreamStoreOf, oarWorkerDispatchOf, oarWorkerTodoSyncDepsOf };

export function registerMachineOarStreamRoutes(app: Hono, ctx: AppContext): void {
  registerMachineOarSessionStreamRoutes(app, ctx);
  registerMachineOarHostToolRoutes(app, ctx);
  registerMachineOarHostWakeToolRoutes(app, ctx);
  registerMachineOarHostAttachmentRoutes(app, ctx);
  registerMachineOarHostHistoryRoutes(app, ctx);
  registerMachineOarSessionStatusRoutes(app, ctx);
}

export function createOarStreamRoutes(ctx: AppContext) {
  disposeWarmWorkersWithoutRunner({ db: ctx.db, machineHub: ctx.machineHub });
  ctx.machineHub.onDisconnect((machineId) => {
    reconcileOpeningWorkerSessions(oarWorkerDispatchOf(ctx), { machineId });
  });
  return new Hono()
    .route('/', createOwnerOarSseReplayRoutes(ctx))
    .route('/', createOwnerOarControlRoutes(ctx));
}

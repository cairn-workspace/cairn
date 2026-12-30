import { Hono } from 'hono';
import type { AppContext } from '../system/context.js';
import { createMachineRouteHelpers, registerMachineAuth } from './machine-auth.js';
import { createMachineCallbackRoutes } from './machine-callbacks.js';
import { createMachinePresenceRoutes } from './machine-presence.js';
import { registerMachineOarRuntimeRoutes } from './oar-runtimes.js';
import { registerMachineOarStreamRoutes } from './oar-streams.js';

export { registerMachineAuth };

export function createMachineRoutes(ctx: AppContext) {
  const machineSub = new Hono();
  registerMachineOarStreamRoutes(machineSub, ctx);
  registerMachineOarRuntimeRoutes(machineSub, ctx);
  const helpers = createMachineRouteHelpers(ctx);
  return new Hono()
    .route('/', machineSub)
    .route('/', createMachinePresenceRoutes(ctx, helpers))
    .route('/', createMachineCallbackRoutes(ctx, helpers));
}

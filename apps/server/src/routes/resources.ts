import { Hono } from 'hono';
import type { AppContext } from '../system/context.js';
import { createEventTriggerRoutes } from './event-triggers.js';
import { createAccountResourceRoutes } from './resources/accounts.js';
import { createAgentSettingsResourceRoutes } from './resources/agent-settings.js';
import { createGithubOAuthResourceRoutes } from './resources/github-oauth.js';
import { createMcpConnectorResourceRoutes } from './resources/mcp-connectors.js';
import { createProviderResourceRoutes } from './resources/providers.js';
import { createSchedulesAndMachinesRoutes } from './resources/schedules-and-machines.js';
import { createSecretResourceRoutes } from './resources/secrets.js';
import { createSkillResourceRoutes } from './resources/skills.js';
import { createTracingResourceRoutes } from './resources/tracing.js';
import { createWebSearchResourceRoutes } from './resources/web-search.js';

export function createResourceRoutes(ctx: AppContext) {
  return new Hono()
    .route('/', createEventTriggerRoutes(ctx))
    .route('/', createSchedulesAndMachinesRoutes(ctx))
    .route('/', createSkillResourceRoutes(ctx))
    .route('/', createAccountResourceRoutes(ctx))
    .route('/', createAgentSettingsResourceRoutes(ctx))
    .route('/', createProviderResourceRoutes(ctx))
    .route('/', createGithubOAuthResourceRoutes(ctx))
    .route('/', createMcpConnectorResourceRoutes(ctx))
    .route('/', createSecretResourceRoutes(ctx))
    .route('/', createTracingResourceRoutes(ctx))
    .route('/', createWebSearchResourceRoutes(ctx));
}

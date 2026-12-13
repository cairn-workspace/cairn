import { Hono } from 'hono';
import type { AppContext } from './context.js';
import { createAgentProfileRoutes } from './routes-agent-profiles.js';
import { registerArtifactRoutes } from './routes-artifacts.js';
import { createBootstrapRoutes } from './routes-bootstrap.js';
import { createBrowserRoutes } from './routes-browser.js';
import { createChiefRoutes } from './routes-chief.js';
import { createConversationRoutes } from './routes-conversations.js';
import { createCoreRoutes } from './routes-core.js';
import { createDeployRoutes } from './routes-deploy.js';
import { createDraftRoutes } from './routes-drafts.js';
import { createImRoutes } from './routes-im.js';
import { createMemoryRoutes } from './routes-memories.js';
import { createMessageFileRoutes } from './routes-message-files.js';
import { createOarRuntimeRoutes } from './routes-oar-runtimes.js';
import { createOarStreamRoutes } from './routes-oar-streams.js';
import { createProjectRoutes } from './routes-projects.js';
import { createPushRoutes } from './routes-push.js';
import { createResourceRoutes } from './routes-resources.js';
import { createRunRoutes } from './routes-runs.js';
import { createScheduleWebhookRoutes } from './routes-schedule-webhook.js';
import { createTodoRoutes } from './routes-todos.js';
import { createUploadRoutes } from './routes-uploads.js';

export function createRoutes(ctx: AppContext) {
  const app = new Hono()
    .route('/', createBootstrapRoutes(ctx))
    .route('/', createCoreRoutes(ctx))
    .route('/', createDeployRoutes(ctx))
    .route('/', createBrowserRoutes(ctx))
    .route('/', createProjectRoutes(ctx))
    .route('/', createTodoRoutes(ctx))
    .route('/', createConversationRoutes(ctx))
    .route('/', createMessageFileRoutes(ctx))
    .route('/', createUploadRoutes(ctx))
    .route('/', createDraftRoutes(ctx))
    .route('/', createChiefRoutes(ctx))
    .route('/', createRunRoutes(ctx))
    .route('/', createMemoryRoutes(ctx))
    .route('/', createResourceRoutes(ctx))
    .route('/', createPushRoutes(ctx))
    .route('/', createImRoutes(ctx))
    .route('/', createOarStreamRoutes(ctx))
    .route('/', createOarRuntimeRoutes(ctx))
    .route('/', createAgentProfileRoutes(ctx))
    .route('/', createScheduleWebhookRoutes(ctx));
  registerArtifactRoutes(app as unknown as Hono, ctx);
  return app;
}

export function registerRoutes(app: Hono, ctx: AppContext): void {
  app.route('/', createRoutes(ctx));
}

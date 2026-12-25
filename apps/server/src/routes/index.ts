import { Hono } from 'hono';
import type { AppContext } from '../context.js';
import { createArtifactNoteRoutes } from './artifact-notes.js';
import { registerArtifactRoutes } from './artifacts.js';
import { createBootstrapRoutes } from './bootstrap.js';
import { createBrowserRoutes } from './browser.js';
import { createBtwAndRecapRoutes } from './btw-and-recap.js';
import { createConversationRoutes } from './conversations.js';
import { createChiefRoutes } from './coordinator.js';
import { createCoreRoutes } from './core.js';
import { createDeployRoutes } from './deploy.js';
import { createDraftRoutes } from './drafts.js';
import { createImRoutes } from './im.js';
import { createMemoryRoutes } from './memories.js';
import { createMessageFileRoutes } from './message-files.js';
import { createOarRuntimeRoutes } from './oar-runtimes.js';
import { createOarStreamRoutes } from './oar-streams.js';
import { createProjectRoutes } from './projects.js';
import { createPushRoutes } from './push.js';
import { createResourceRoutes } from './resources.js';
import { createRunRoutes } from './runs.js';
import { createScheduleWebhookRoutes } from './schedule-webhook.js';
import { createTodoRoutes } from './todos.js';
import { createTranscriptionRoutes } from './transcriptions.js';
import { createUploadRoutes } from './uploads.js';
import { createVoiceRoutes } from './voice.js';

export function createRoutes(ctx: AppContext) {
  const app = new Hono()
    .route('/', createBootstrapRoutes(ctx))
    .route('/', createCoreRoutes(ctx))
    .route('/', createDeployRoutes(ctx))
    .route('/', createBrowserRoutes(ctx))
    .route('/', createProjectRoutes(ctx))
    .route('/', createTodoRoutes(ctx))
    .route('/', createBtwAndRecapRoutes(ctx))
    .route('/', createConversationRoutes(ctx))
    .route('/', createMessageFileRoutes(ctx))
    .route('/', createUploadRoutes(ctx))
    .route('/', createDraftRoutes(ctx))
    .route('/', createArtifactNoteRoutes(ctx))
    .route('/', createChiefRoutes(ctx))
    .route('/', createRunRoutes(ctx))
    .route('/', createMemoryRoutes(ctx))
    .route('/', createResourceRoutes(ctx))
    .route('/', createPushRoutes(ctx))
    .route('/', createImRoutes(ctx))
    .route('/', createOarStreamRoutes(ctx))
    .route('/', createOarRuntimeRoutes(ctx))
    .route('/', createScheduleWebhookRoutes(ctx))
    .route('/', createTranscriptionRoutes(ctx))
    .route('/', createVoiceRoutes(ctx));
  registerArtifactRoutes(app as unknown as Hono, ctx);
  return app;
}

export type AppType = ReturnType<typeof createRoutes>;

export function registerRoutes(app: Hono, ctx: AppContext): void {
  app.route('/', createRoutes(ctx));
}

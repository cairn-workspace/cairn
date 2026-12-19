import type { BuildRecord, GitIdentity, SecretBox, UserRecord } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import type { CommitEffects } from '../../db/commit-effects.js';
import { build, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import type { systemGitOps } from '../../lib/git.js';
import type { FetchLike } from '../../lib/github.js';
import type { OAuthClientConfig } from '../../lib/oauth-client.js';
import type { MachineWakeHub } from '../machines/machine-wake-hub.js';
import type { VapidKeys } from '../notifications/push.js';
import type { OarWorkerDispatchDeps } from '../oar/oar-worker-dispatch.js';
import type { QuestionAnswer } from '../oar/worker-question-store.js';
import type { ConversationStreamHub, TeamStreamHub } from '../system/events.js';
import type { Replacement } from './queued-send.js';

export type MergeRequestOutcome =
  | {
      state: 'merged';
      prNumber: number | null;
      commit: string | null;
      alreadyMerged: boolean;
    }
  | { state: 'requested'; stepId: string | null }
  | { state: 'unconfirmed'; prNumber: number };

export interface BuildDeps extends CommitEffects {
  githubAppTokenSocket?: string | null | undefined;
  githubAppIdentity?: GitIdentity | null | undefined;
  steerOptions?: Pick<BuildSteerOptions, 'human'>;
  sentByAgent?: boolean;
  db: Db;
  hub: TeamStreamHub;
  machineHub?: MachineWakeHub;
  user: UserRecord;
  vapidKeys?: VapidKeys | null;
  convHub?: ConversationStreamHub;
  reposDir?: string;
  box?: SecretBox;
  githubFetch?: FetchLike;
  oauthClient?: OAuthClientConfig | null;
  attachmentsDir?: string;
  skillsDir?: string | undefined;
  mcpConfigPath?: string | undefined;
  gitOps?: typeof systemGitOps;
  oarWorkers?: (() => OarWorkerDispatchDeps) | undefined;
}

export type BuildRow = typeof build.$inferSelect;

export function toBuildRecord(row: BuildRow): BuildRecord {
  return {
    id: row.id,
    todoId: row.todoId,
    withPlan: row.withPlan,
    prevPhase: row.prevPhase ?? null,
    triggerSource: row.triggerSource,
    planDocId: row.planDocId,
    errorMessage: row.errorMessage,
    prUrl: row.prUrl,
    prNumber: row.prNumber,
    diffHash: row.diffHash,
    reportAttachmentId: row.reportAttachmentId,
    stop: row.stop,
    createdAt: row.createdAt,
  };
}

export function clearStop(db: Db, buildId: string): void {
  db.update(build).set({ stop: null }).where(eq(build.id, buildId)).run();
}

export function publishBuild(deps: BuildDeps, row: BuildRow): BuildRecord {
  const record = toBuildRecord(row);
  const todoRow = deps.db.select().from(todo).where(eq(todo.id, row.todoId)).get();
  if (todoRow) deps.hub.publishBuildDoc(todoRow.teamId, record);
  return record;
}

export class BuildContinuationPhaseError extends HttpError {
  constructor() {
    super(409, 'Conversation phase cannot accept a continuation');
  }
}

export interface BuildSteerOptions {
  afterTurn?: boolean;
  human?: boolean;
  actor?: string;
  origin?: 'user' | 'synthetic';
  schedule?: {
    id: string;
    createdBy: string;
    at: number;
    expected: number | null;
    next: number | null;
    triggered: boolean;
  };
  answer?: QuestionAnswer & { grantText: string };
  beforeCommit?: () => void;
  replacing?: Replacement;
  sseClientMessageId?: string;
}

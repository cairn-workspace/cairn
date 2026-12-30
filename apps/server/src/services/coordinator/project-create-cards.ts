import {
  CREATE_PROJECT_TOOL,
  type ProjectCreateAnswer,
  type ProjectCreateCardContent,
  projectCreateApproved,
  projectCreateCardOf,
  projectCreateDeclined,
  projectCreateRequestParamsSchema,
  projectRepositoryLabel,
  SSE_EVENT_TYPES,
  type UserRecord,
  uiText,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { chiefMessage } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { repositoriesOfProjectRow } from '../../state/projects/git.js';
import type { ProjectPatchDeps } from '../../state/projects/project-validation.js';
import { createProject } from '../../state/projects/projects.js';
import type { TeamStreamHub } from '../../system/events.js';
import { publishQuestion } from './coordinator-question-store.js';
import { type ChiefQuestionDeps, persistWaitingCoordinatorCard } from './coordinator-questions.js';
import type { ChiefDeps } from './coordinator-store.js';
import {
  getChiefThread,
  pickedProjectOf,
  promptWithPickedProject,
  requireCoordinatorRule,
  requireWritableQuestionTarget,
} from './helpers.js';
import { enqueueChiefStep } from './steps.js';

type ProjectCreateCardDeps = ChiefDeps & ProjectPatchDeps & { hub?: TeamStreamHub };

function findWaitingCreateCard(
  db: ChiefDeps['db'],
  threadId: string,
  proposedName: string,
): ProjectCreateCardContent | undefined {
  const key = proposedName.trim().toLowerCase();
  const rows = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, threadId))
    .all();
  for (const row of rows) {
    const parsed = projectCreateCardOf(row.content);
    if (parsed?.status === 'waiting' && parsed.proposedName.trim().toLowerCase() === key) {
      return parsed;
    }
  }
  return undefined;
}

export function postProjectCreateCard(
  deps: ChiefQuestionDeps & { user?: UserRecord },
  input: {
    teamId: string;
    threadId: string;
    projectId: string | null;
    askedFor: string[];
    params: Record<string, unknown>;
  },
): ProjectCreateCardContent {
  const parsed = projectCreateRequestParamsSchema.safeParse(input.params);
  if (!parsed.success) {
    throw new HttpError(400, parsed.error.issues[0]?.message ?? 'invalid parameters');
  }
  const existing = findWaitingCreateCard(deps.db, input.threadId, parsed.data.name);
  if (existing !== undefined) return existing;
  const card: ProjectCreateCardContent = {
    kind: CREATE_PROJECT_TOOL,
    requestId: `project-create-${newRecordId()}`,
    status: 'waiting',
    proposedName: parsed.data.name,
    ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
    askedFor: input.askedFor,
  };
  return persistWaitingCoordinatorCard(deps, {
    threadId: input.threadId,
    projectId: input.projectId,
    card,
    notice: uiText(deps.user?.locale ?? 'zh', 'misc.project_create_request.notice', {
      name: card.proposedName,
    }),
  });
}

function loadWaitingCreateRow(deps: ChiefDeps, teamId: string, requestId: string) {
  const row = deps.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get();
  const card = projectCreateCardOf(row?.content);
  const thread = row === undefined ? undefined : getChiefThread(deps, row.threadId);
  if (row === undefined || card === null || thread?.teamId !== teamId) {
    throw notFound(`project create request ${requestId}`);
  }
  requireWritableQuestionTarget(deps.db, thread, [row.projectId]);
  if (card.status !== 'waiting') {
    throw new HttpError(409, `project create request already ${card.status}`);
  }
  return { card, threadId: thread.id, projectId: row.projectId };
}

function commitCreateCardDecision(
  deps: ChiefDeps,
  teamId: string,
  requestId: string,
  outcome: Pick<ProjectCreateCardContent, 'status' | 'created'>,
  wakeText: (card: ProjectCreateCardContent) => string,
): ProjectCreateCardContent {
  const result = deps.db.transaction(() => {
    const target = loadWaitingCreateRow(deps, teamId, requestId);
    requireCoordinatorRule(deps, teamId);
    const nextCard: ProjectCreateCardContent = { ...target.card, ...outcome, settledAt: nowMs() };
    deps.db
      .update(chiefMessage)
      .set({ content: JSON.stringify(nextCard) })
      .where(eq(chiefMessage.id, requestId))
      .run();
    const picked = pickedProjectOf(deps.db, teamId, target.projectId);
    enqueueChiefStep(deps, target.threadId, {
      ownerMessageIds: [...nextCard.askedFor, requestId],
      prompt: promptWithPickedProject(picked, wakeText(nextCard)),
      trigger: 'user',
      turnOrigin: 'woken',
      scopeProjectId: target.projectId,
    });
    return { nextCard, threadId: target.threadId };
  });
  publishQuestion(deps, result.threadId, requestId);
  return result.nextCard;
}

export async function answerProjectCreateCard(
  deps: ProjectCreateCardDeps,
  teamId: string,
  answer: ProjectCreateAnswer,
  pairedDeviceId: string | null,
): Promise<ProjectCreateCardContent> {
  const pending = loadWaitingCreateRow(deps, teamId, answer.requestId).card;
  if (answer.decision === 'cancel') {
    return commitCreateCardDecision(
      deps,
      teamId,
      answer.requestId,
      { status: 'declined' },
      (card) => projectCreateDeclined(card),
    );
  }
  requireCoordinatorRule(deps, teamId);
  const repoFields =
    answer.repository?.repoKind === 'github'
      ? { repoKind: 'github' as const, githubRepo: answer.repository.githubRepo }
      : answer.repository?.repoKind === 'local'
        ? {
            repoKind: 'local' as const,
            localPath: answer.repository.localPath,
            ...(answer.repository.localMachineId !== undefined
              ? { localMachineId: answer.repository.localMachineId }
              : {}),
          }
        : {};
  const { logger: _logger, ...projectCtx } = deps;
  const createdRow = await createProject(
    {
      ...projectCtx,
      reposDir: deps.reposDir ?? '',
      ...(answer.repository?.repoKind === 'local' && deps.resolveWorkspacesDir
        ? { workspacesDir: deps.resolveWorkspacesDir() }
        : {}),
    },
    {
      name: answer.name,
      teamId,
      ...(pending.description !== undefined ? { description: pending.description } : {}),
      ...repoFields,
    },
    pairedDeviceId,
  );
  const repo = repositoriesOfProjectRow(createdRow)?.[0];
  const created: NonNullable<ProjectCreateCardContent['created']> = {
    projectId: createdRow.id,
    projectName: createdRow.name,
    ...(repo !== undefined
      ? { linked: { repoKind: repo.repoKind, label: projectRepositoryLabel(repo) } }
      : {}),
  };
  const settingsUrl = `/app/project/${encodeURIComponent(createdRow.id)}/settings`;
  const settled = commitCreateCardDecision(
    deps,
    teamId,
    answer.requestId,
    { status: 'created', created },
    () => projectCreateApproved(created, settingsUrl),
  );
  deps.hub?.publish(teamId, () => ({
    type: SSE_EVENT_TYPES.projectUpdated,
    projectId: createdRow.id,
  }));
  return settled;
}

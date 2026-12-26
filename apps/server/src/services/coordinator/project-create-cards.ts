import {
  CREATE_PROJECT_TOOL,
  type CreateProjectCardContent,
  createProjectCardOf,
  type ProjectCreateRequestAnswer,
  projectCreateRequestCreated,
  projectCreateRequestDeclined,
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
import { repositoriesOfProjectRow } from '../projects/git.js';
import type { ProjectPatchDeps } from '../projects/project-validation.js';
import { createProject } from '../projects/projects.js';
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

type Db = ChiefDeps['db'];

function waitingCardByName(
  db: Db,
  threadId: string,
  suggestedName: string,
): CreateProjectCardContent | undefined {
  const target = suggestedName.trim().toLowerCase();
  for (const row of db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, threadId))
    .all()) {
    const card = createProjectCardOf(row.content);
    if (card?.status === 'waiting' && card.suggestedName.trim().toLowerCase() === target) {
      return card;
    }
  }
  return undefined;
}

export function postCreateProjectCard(
  deps: ChiefQuestionDeps & { user?: UserRecord },
  input: {
    teamId: string;
    threadId: string;
    projectId: string | null;
    askedFor: string[];
    params: Record<string, unknown>;
  },
): CreateProjectCardContent {
  const parsed = projectCreateRequestParamsSchema.safeParse(input.params);
  if (!parsed.success) {
    throw new HttpError(400, parsed.error.issues[0]?.message ?? 'invalid parameters');
  }
  const open = waitingCardByName(deps.db, input.threadId, parsed.data.name);
  if (open !== undefined) return open;
  const card: CreateProjectCardContent = {
    kind: CREATE_PROJECT_TOOL,
    requestId: `projreq-${newRecordId()}`,
    status: 'waiting',
    suggestedName: parsed.data.name,
    ...(parsed.data.description ? { description: parsed.data.description } : {}),
    askedFor: input.askedFor,
  };
  const locale = deps.user?.locale ?? 'zh';
  return persistWaitingCoordinatorCard(deps, {
    threadId: input.threadId,
    projectId: input.projectId,
    card,
    notice: parsed.data.description
      ? uiText(locale, 'misc.project_create_request.notice', {
          name: card.suggestedName,
          description: parsed.data.description,
        })
      : uiText(locale, 'misc.project_create_request.notice_plain', {
          name: card.suggestedName,
        }),
  });
}

function waitingRow(deps: ChiefDeps, teamId: string, requestId: string) {
  const row = deps.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get();
  const card = createProjectCardOf(row?.content);
  const thread = row === undefined ? undefined : getChiefThread(deps, row.threadId);
  if (row === undefined || card === null || thread?.teamId !== teamId) {
    throw notFound(`project create request ${requestId}`);
  }
  requireWritableQuestionTarget(deps.db, thread, [row.projectId]);
  if (card.status === 'created') {
    throw new HttpError(409, 'project create request already created');
  }
  return { card, threadId: thread.id, projectId: row.projectId };
}

export async function answerCreateProjectCard(
  deps: ChiefDeps &
    ProjectPatchDeps & {
      readonly logger?: {
        warn(fields: object, message: string): void;
        info(obj: object, msg: string): void;
      };
    },
  teamId: string,
  answer: ProjectCreateRequestAnswer,
  pairedDeviceId: string | null,
): Promise<CreateProjectCardContent> {
  const asked = waitingRow(deps, teamId, answer.requestId).card;
  if (answer.decision === 'cancel') {
    if (asked.status !== 'waiting') {
      throw new HttpError(409, 'project create request already declined');
    }
    return settle(deps, teamId, answer.requestId, { status: 'declined' });
  }
  requireCoordinatorRule(deps, teamId);
  const repo = answer.repository;
  const created = await createProject(
    {
      ...deps,
      reposDir: deps.reposDir ?? '',
      logger: deps.logger,
    },
    {
      name: answer.name,
      teamId,
      ...(repo !== undefined
        ? repo.repoKind === 'github'
          ? { repoKind: 'github' as const, githubRepo: repo.githubRepo }
          : {
              repoKind: 'local' as const,
              localPath: repo.localPath,
              ...(repo.localMachineId !== undefined ? { localMachineId: repo.localMachineId } : {}),
            }
        : {}),
    },
    pairedDeviceId,
  );
  deps.hub?.publish(teamId, () => ({
    type: SSE_EVENT_TYPES.projectUpdated,
    projectId: created.id,
  }));
  const repository = repositoriesOfProjectRow(created)?.[0];
  const linked =
    repository !== undefined
      ? { repoKind: repository.repoKind, label: projectRepositoryLabel(repository) }
      : undefined;
  return settle(deps, teamId, answer.requestId, {
    status: 'created',
    created: {
      projectId: created.id,
      projectName: created.name,
      ...(linked !== undefined ? { linked } : {}),
    },
  });
}

function settle(
  deps: ChiefDeps,
  teamId: string,
  requestId: string,
  outcome: Pick<CreateProjectCardContent, 'status' | 'created'>,
): CreateProjectCardContent {
  const settled = deps.db.transaction(() => {
    const { card: before, threadId, projectId } = waitingRow(deps, teamId, requestId);
    requireCoordinatorRule(deps, teamId);
    const card: CreateProjectCardContent = { ...before, ...outcome, settledAt: nowMs() };
    deps.db
      .update(chiefMessage)
      .set({ content: JSON.stringify(card) })
      .where(eq(chiefMessage.id, requestId))
      .run();
    enqueueChiefStep(deps, threadId, {
      ownerMessageIds: [...card.askedFor, requestId],
      prompt: promptWithPickedProject(
        pickedProjectOf(deps.db, teamId, projectId),
        card.created !== undefined
          ? projectCreateRequestCreated(
              card.created.projectId,
              card.created.projectName,
              card.created.linked?.label,
            )
          : projectCreateRequestDeclined(card.suggestedName),
      ),
      trigger: 'user',
      turnOrigin: 'woken',
      scopeProjectId: projectId,
    });
    return { card, threadId };
  });
  publishQuestion(deps, settled.threadId, requestId);
  return settled.card;
}

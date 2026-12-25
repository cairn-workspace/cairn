import {
  type CodeCardContent,
  type CodeRequestAnswer,
  codeCardOf,
  codeRequestDeclined,
  codeRequestLinked,
  codeRequestParamsSchema,
  projectRepositoryLabel,
  REQUEST_CODE_TOOL,
  type UserRecord,
  uiText,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { chiefMessage, project } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { repositoriesOfProjectRow } from '../projects/git.js';
import { listedProjects, projectNotFound } from '../projects/project-scope.js';
import type { ProjectPatchDeps } from '../projects/project-validation.js';
import { updateProject } from '../projects/projects.js';
import { publishQuestion } from './coordinator-question-store.js';
import { type ChiefQuestionDeps, notifyCard } from './coordinator-questions.js';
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

function projectWithoutCode(db: Db, teamId: string, projectId: string) {
  const row = db
    .select()
    .from(project)
    .where(and(eq(project.id, projectId), listedProjects(teamId)))
    .get();
  if (row === undefined) throw projectNotFound(db, teamId, projectId);
  if (row.archivedAt !== null) {
    throw new HttpError(409, `project ${projectId} is archived; unarchive it before changing it`);
  }
  if (row.repoKind !== null) {
    throw new HttpError(
      409,
      `project "${row.name}" already has code linked; dispatch the task in it directly`,
    );
  }
  return row;
}

function waitingCard(db: Db, threadId: string, projectId: string): CodeCardContent | undefined {
  for (const row of db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, threadId))
    .all()) {
    const card = codeCardOf(row.content);
    if (card?.status === 'waiting' && card.projectId === projectId) return card;
  }
  return undefined;
}

export function postCodeCard(
  deps: ChiefQuestionDeps & { user?: UserRecord },
  input: {
    teamId: string;
    threadId: string;
    projectId: string | null;
    askedFor: string[];
    params: Record<string, unknown>;
  },
): CodeCardContent {
  const parsed = codeRequestParamsSchema.safeParse(input.params);
  if (!parsed.success) {
    throw new HttpError(400, parsed.error.issues[0]?.message ?? 'invalid parameters');
  }
  const target = projectWithoutCode(deps.db, input.teamId, parsed.data.projectId);
  const open = waitingCard(deps.db, input.threadId, target.id);
  if (open !== undefined) return open;
  const card: CodeCardContent = {
    kind: REQUEST_CODE_TOOL,
    requestId: `code-${newRecordId()}`,
    status: 'waiting',
    projectId: target.id,
    projectName: target.name,
    description: parsed.data.description,
    askedFor: input.askedFor,
  };
  deps.db.transaction(() => {
    deps.db
      .insert(chiefMessage)
      .values({
        id: card.requestId,
        threadId: input.threadId,
        role: 'assistant',
        content: JSON.stringify(card),
        projectId: input.projectId,
        createdAt: nowMs(),
      })
      .run();
    notifyCard(
      deps,
      input.threadId,
      uiText(deps.user?.locale ?? 'zh', 'misc.code_request.notice', {
        project: card.projectName,
        description: card.description,
      }),
      card.requestId,
    );
  });
  publishQuestion(deps, input.threadId, card.requestId);
  return card;
}

function waitingRow(deps: ChiefDeps, teamId: string, requestId: string) {
  const row = deps.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get();
  const card = codeCardOf(row?.content);
  const thread = row === undefined ? undefined : getChiefThread(deps, row.threadId);
  if (row === undefined || card === null || thread?.teamId !== teamId) {
    throw notFound(`code request ${requestId}`);
  }
  requireWritableQuestionTarget(deps.db, thread, [row.projectId, card.projectId]);
  if (card.status === 'linked') throw new HttpError(409, 'code request already linked');
  return { card, threadId: thread.id, projectId: row.projectId };
}

export async function answerCodeCard(
  deps: ChiefDeps & ProjectPatchDeps,
  teamId: string,
  answer: CodeRequestAnswer,
  pairedDeviceId: string | null,
): Promise<CodeCardContent> {
  const asked = waitingRow(deps, teamId, answer.requestId).card;
  if (answer.decision === 'cancel') {
    if (asked.status !== 'waiting') throw new HttpError(409, `code request already declined`);
    return settle(deps, teamId, answer.requestId, { status: 'declined' });
  }
  requireCoordinatorRule(deps, teamId);
  const before = deps.db.select().from(project).where(eq(project.id, asked.projectId)).get();
  const updated =
    before?.repoKind === null
      ? await updateProject(
          deps,
          asked.projectId,
          { repositories: [answer.repository] },
          pairedDeviceId,
        )
      : before;
  const repository = updated == null ? undefined : repositoriesOfProjectRow(updated)?.[0];
  if (repository === undefined) throw notFound(`project ${asked.projectId}`);
  return settle(deps, teamId, answer.requestId, {
    status: 'linked',
    linked: { repoKind: repository.repoKind, label: projectRepositoryLabel(repository) },
  });
}

function settle(
  deps: ChiefDeps,
  teamId: string,
  requestId: string,
  outcome: Pick<CodeCardContent, 'status' | 'linked'>,
): CodeCardContent {
  const settled = deps.db.transaction(() => {
    const { card: before, threadId, projectId } = waitingRow(deps, teamId, requestId);
    requireCoordinatorRule(deps, teamId);
    const card: CodeCardContent = { ...before, ...outcome, settledAt: nowMs() };
    deps.db
      .update(chiefMessage)
      .set({ content: JSON.stringify(card) })
      .where(eq(chiefMessage.id, requestId))
      .run();
    enqueueChiefStep(deps, threadId, {
      ownerMessageIds: [...card.askedFor, requestId],
      prompt: promptWithPickedProject(
        pickedProjectOf(deps.db, teamId, projectId),
        card.linked !== undefined
          ? codeRequestLinked(card, card.linked.label)
          : codeRequestDeclined(card),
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

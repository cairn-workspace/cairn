import {
  isReservedSecretEnvName,
  isWebSearchSecretName,
  REQUEST_SECRET_TOOL,
  type SecretCardContent,
  type SecretRequestAnswer,
  type SecretRequestAnswered,
  type SecretRequestParams,
  secretCardOf,
  secretRequestDeclined,
  secretRequestParamsSchema,
  secretRequestSaved,
  type UserRecord,
  uiText,
  WEB_SEARCH_PROVIDER_META,
  WEB_SEARCH_SECRET_NAMES,
  type WebProvider,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { chiefMessage, project, secret } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { createSecret, type SecretDeps, updateSecret } from '../integrations/secrets.js';
import {
  saveWebSearchConfig,
  testWebSearchConnection,
  type WebSearchDeps,
} from '../integrations/web-search.js';
import { refusesKey } from '../integrations/web-search-providers.js';
import { listedProjects, projectNotFound } from '../projects/project-scope.js';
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
type AnswerDeps = ChiefDeps & SecretDeps & Pick<WebSearchDeps, 'fetchImpl'>;

function engineOf(params: SecretRequestParams): WebProvider | undefined {
  if (params.scope !== 'team' || !isWebSearchSecretName(params.name)) return undefined;
  const engines = Object.entries(WEB_SEARCH_SECRET_NAMES) as [WebProvider, string][];
  const engine = engines.find(([, name]) => name === params.name)?.[0];
  return engine !== undefined && WEB_SEARCH_PROVIDER_META[engine].requiresApiKey
    ? engine
    : undefined;
}

export function secretRequestParams(
  db: Db,
  teamId: string,
  raw: Record<string, unknown>,
): SecretRequestParams {
  const parsed = secretRequestParamsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(400, parsed.error.issues[0]?.message ?? 'invalid parameters');
  }
  const { name, projectId } = parsed.data;
  if (isReservedSecretEnvName(name)) {
    throw new HttpError(400, `secret name ${name} is reserved and cannot be granted`);
  }
  if (projectId !== undefined) {
    const target = db
      .select({ archivedAt: project.archivedAt })
      .from(project)
      .where(and(eq(project.id, projectId), listedProjects(teamId)))
      .get();
    if (target === undefined) throw projectNotFound(db, teamId, projectId);
    if (target.archivedAt !== null) {
      throw new HttpError(409, `project ${projectId} is archived; unarchive it before changing it`);
    }
  }
  return parsed.data;
}

function writeCard(db: Db, card: SecretCardContent): void {
  db.update(chiefMessage)
    .set({ content: JSON.stringify(card) })
    .where(eq(chiefMessage.id, card.requestId))
    .run();
}

function waitingCard(
  db: Db,
  threadId: string,
  params: SecretRequestParams,
): SecretCardContent | undefined {
  return (
    db
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, threadId))
      .all()
      .map((row) => secretCardOf(row.content))
      .find(
        (card) =>
          card?.status === 'waiting' &&
          card.name === params.name &&
          card.projectId === (params.projectId ?? null),
      ) ?? undefined
  );
}

export function postSecretCard(
  deps: ChiefQuestionDeps & { user?: UserRecord },
  input: {
    teamId: string;
    threadId: string;
    projectId: string | null;
    askedFor: string[];
    params: Record<string, unknown>;
  },
): SecretCardContent {
  const params = secretRequestParams(deps.db, input.teamId, input.params);
  const open = waitingCard(deps.db, input.threadId, params);
  if (open !== undefined) return open;
  const engine = engineOf(params);
  const card: SecretCardContent = {
    kind: REQUEST_SECRET_TOOL,
    requestId: `secret-${newRecordId()}`,
    status: 'waiting',
    name: params.name,
    label: engine === undefined ? params.name : WEB_SEARCH_PROVIDER_META[engine].label,
    projectId: params.projectId ?? null,
    description: params.description,
    ...(engine !== undefined ? { engine } : {}),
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
      uiText(deps.user?.locale ?? 'zh', 'misc.secret_request.notice', {
        name: card.label,
        description: card.description,
      }),
      card.requestId,
    );
  });
  publishQuestion(deps, input.threadId, card.requestId);
  return card;
}

function keepSecret(deps: SecretDeps, teamId: string, card: SecretCardContent, value: string) {
  if (card.engine !== undefined) {
    saveWebSearchConfig(deps, teamId, {
      engines: { [card.engine]: { enabled: true, apiKey: value } },
    });
    return;
  }
  const existing = deps.db
    .select({ id: secret.id })
    .from(secret)
    .where(
      and(
        eq(secret.teamId, teamId),
        eq(secret.name, card.name),
        card.projectId === null ? isNull(secret.projectId) : eq(secret.projectId, card.projectId),
      ),
    )
    .get();
  if (existing === undefined) {
    createSecret(deps, {
      teamId,
      projectId: card.projectId,
      name: card.name,
      value,
      kind: 'secret',
    });
    return;
  }
  updateSecret(deps, teamId, existing.id, { value, kind: 'secret' });
}

function cardRow(deps: ChiefDeps, teamId: string, requestId: string) {
  const row = deps.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get();
  const card = secretCardOf(row?.content);
  const thread = row === undefined ? undefined : getChiefThread(deps, row.threadId);
  if (row === undefined || card === null || thread?.teamId !== teamId) {
    throw notFound(`secret request ${requestId}`);
  }
  requireWritableQuestionTarget(deps.db, thread, [row.projectId, card.projectId]);
  return { card, threadId: thread.id, projectId: row.projectId };
}

export async function answerSecretCard(
  deps: AnswerDeps,
  teamId: string,
  answer: SecretRequestAnswer,
): Promise<SecretRequestAnswered> {
  const asked = cardRow(deps, teamId, answer.requestId).card;
  if (answer.decision === 'cancel') {
    if (asked.status !== 'waiting')
      throw new HttpError(409, `secret request already ${asked.status}`);
    return settle(deps, teamId, answer.requestId, { status: 'declined' });
  }
  if (asked.engine === undefined) {
    return settle(deps, teamId, answer.requestId, { status: 'saved' }, answer.value);
  }
  const tested = await testWebSearchConnection(deps, teamId, {
    provider: asked.engine,
    apiKey: answer.value,
    query: 'Cairn',
  });
  const error = tested.error ?? '';
  if (!tested.ok && refusesKey(error)) return { outcome: 'rejected', error };
  return settle(
    deps,
    teamId,
    answer.requestId,
    {
      status: 'saved',
      check: tested.ok ? { ok: true, latencyMs: tested.latencyMs } : { ok: false, error },
    },
    answer.value,
  );
}

function settle(
  deps: AnswerDeps,
  teamId: string,
  requestId: string,
  outcome: Pick<SecretCardContent, 'status' | 'check'>,
  value?: string,
): SecretRequestAnswered {
  const settled = deps.db.transaction(() => {
    const { card: before, threadId, projectId } = cardRow(deps, teamId, requestId);
    const wakes = before.status !== 'saved';
    if (wakes) requireCoordinatorRule(deps, teamId);
    if (value !== undefined) keepSecret(deps, teamId, before, value);
    const { check: _, ...rest } = before;
    const card: SecretCardContent = { ...rest, ...outcome, settledAt: nowMs() };
    writeCard(deps.db, card);
    if (wakes) {
      enqueueChiefStep(deps, threadId, {
        ownerMessageIds: [...card.askedFor, requestId],
        prompt: promptWithPickedProject(
          pickedProjectOf(deps.db, teamId, projectId),
          card.status === 'saved'
            ? secretRequestSaved(card.name, card.projectId === null ? 'team' : 'project')
            : secretRequestDeclined(card.name),
        ),
        trigger: 'user',
        turnOrigin: 'woken',
        scopeProjectId: projectId,
      });
    }
    return { card, threadId };
  });
  publishQuestion(deps, settled.threadId, requestId);
  return { outcome: 'settled', card: settled.card };
}

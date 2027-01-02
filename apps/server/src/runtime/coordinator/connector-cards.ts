import {
  type ConnectorCardContent,
  type ConnectorRequestAnswer,
  type ConnectorRequestReason,
  connectorCardOf,
  connectorRequestConnected,
  connectorRequestDeclined,
  connectorRequestParamsSchema,
  directoryKey,
  REQUEST_CONNECTOR_TOOL,
  resolveDirectoryConnector,
  safeConnectorActionUrl,
  type UserRecord,
  uiText,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { chiefMessage, mcpConnector } from '../../db/schema.js';
import { verifyGithubInstallationPermissions } from '../../integrations/github-app-permissions.js';
import type { GithubTokenDeps } from '../../integrations/github-connection.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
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

function matchesConnectorRow(
  row: { slug: string; label: string; catalogId: string | null },
  slug: string,
  name: string,
): boolean {
  const slugLower = slug.toLowerCase();
  const key = directoryKey(name);
  return (
    row.slug.toLowerCase() === slugLower ||
    (row.catalogId !== null && row.catalogId.toLowerCase() === slugLower) ||
    directoryKey(row.slug) === key ||
    directoryKey(row.label) === key
  );
}

function findTeamConnector(
  db: Db,
  teamId: string,
  slug: string,
  name: string,
  connectorId?: string,
) {
  const rows = db
    .select({
      id: mcpConnector.id,
      slug: mcpConnector.slug,
      label: mcpConnector.label,
      catalogId: mcpConnector.catalogId,
      status: mcpConnector.status,
    })
    .from(mcpConnector)
    .where(eq(mcpConnector.teamId, teamId))
    .all();
  if (connectorId !== undefined) {
    const byId = rows.find((row) => row.id === connectorId);
    if (byId !== undefined) return byId;
  }
  return rows.find((row) => matchesConnectorRow(row, slug, name));
}

function waitingCard(
  db: Db,
  threadId: string,
  slug: string,
  reason: ConnectorRequestReason,
): ConnectorCardContent | undefined {
  const key = slug.toLowerCase();
  for (const row of db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, threadId))
    .all()) {
    const card = connectorCardOf(row.content);
    if (
      card?.status === 'waiting' &&
      card.slug.toLowerCase() === key &&
      (card.reason ?? 'connect') === reason
    ) {
      return card;
    }
  }
  return undefined;
}

export function postConnectorCard(
  deps: ChiefQuestionDeps & { user?: UserRecord },
  input: {
    teamId: string;
    threadId: string;
    projectId: string | null;
    askedFor: string[];
    params: Record<string, unknown>;
  },
): ConnectorCardContent {
  const parsed = connectorRequestParamsSchema.safeParse(input.params);
  if (!parsed.success) {
    throw new HttpError(400, parsed.error.issues[0]?.message ?? 'invalid parameters');
  }
  const reason: ConnectorRequestReason = parsed.data.reason ?? 'connect';
  let validatedActionUrl: string | undefined;
  if (parsed.data.actionUrl !== undefined) {
    const safeUrl = safeConnectorActionUrl(parsed.data.actionUrl);
    if (safeUrl === null) {
      throw new HttpError(400, 'actionUrl must be an https://github.com URL');
    }
    validatedActionUrl = safeUrl;
  }
  const resolved = resolveDirectoryConnector(parsed.data.connector);
  const existing = findTeamConnector(deps.db, input.teamId, resolved.slug, resolved.name);
  if (reason === 'connect' && existing !== undefined && existing.status === 'connected') {
    throw new HttpError(
      409,
      `connector "${existing.label}" is already connected; use it directly instead of requesting it`,
    );
  }
  const open = waitingCard(deps.db, input.threadId, resolved.slug, reason);
  if (open !== undefined) return open;
  const missingPermissions =
    parsed.data.missingPermissions !== undefined && parsed.data.missingPermissions.length > 0
      ? [...new Set(parsed.data.missingPermissions)].sort()
      : undefined;
  const card: ConnectorCardContent = {
    kind: REQUEST_CONNECTOR_TOOL,
    requestId: `connector-${newRecordId()}`,
    status: 'waiting',
    ...(reason !== 'connect' ? { reason } : {}),
    slug: resolved.slug,
    name: resolved.name,
    description: parsed.data.description,
    logoUrl: resolved.logoUrl,
    ...(missingPermissions !== undefined ? { missingPermissions } : {}),
    ...(validatedActionUrl !== undefined ? { actionUrl: validatedActionUrl } : {}),
    askedFor: input.askedFor,
  };
  return persistWaitingCoordinatorCard(deps, {
    threadId: input.threadId,
    projectId: input.projectId,
    card,
    notice: uiText(deps.user?.locale ?? 'zh', 'misc.connector_request.notice', {
      name: card.name,
      description: card.description,
    }),
  });
}

function waitingRow(deps: ChiefDeps, teamId: string, requestId: string) {
  const row = deps.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get();
  const card = connectorCardOf(row?.content);
  const thread = row === undefined ? undefined : getChiefThread(deps, row.threadId);
  if (row === undefined || card === null || thread?.teamId !== teamId) {
    throw notFound(`connector request ${requestId}`);
  }
  requireWritableQuestionTarget(deps.db, thread, [row.projectId]);
  if (card.status === 'connected') {
    throw new HttpError(409, 'connector request already connected');
  }
  return { card, threadId: thread.id, projectId: row.projectId };
}

export type ConnectorCardAnswerDeps = ChiefDeps &
  Partial<Omit<GithubTokenDeps, 'db'>> & {
    readonly githubApp?: Readonly<{ slug: string }> | null;
  };

function isGithubPermissionsCard(card: ConnectorCardContent): boolean {
  return (
    card.reason === 'permissions' &&
    (card.slug.toLowerCase() === 'github' || directoryKey(card.name) === 'github')
  );
}

function installationIdOf(actionUrl: string | undefined): number | undefined {
  const match = /\/installations\/(\d+)(?:\/|$)/.exec(actionUrl ?? '');
  return match === null ? undefined : Number(match[1]);
}

export async function answerConnectorCard(
  deps: ConnectorCardAnswerDeps,
  teamId: string,
  answer: ConnectorRequestAnswer,
): Promise<ConnectorCardContent> {
  const asked = waitingRow(deps, teamId, answer.requestId).card;
  if (answer.decision === 'cancel') {
    if (asked.status !== 'waiting') {
      throw new HttpError(409, 'connector request already declined');
    }
    return settle(deps, teamId, answer.requestId, { status: 'declined' });
  }
  requireCoordinatorRule(deps, teamId);
  if (isGithubPermissionsCard(asked)) {
    if (deps.box === undefined) {
      throw new HttpError(
        502,
        'Could not verify GitHub permissions. GitHub verification is unavailable; please try again.',
      );
    }
    const verified = await verifyGithubInstallationPermissions(
      {
        db: deps.db,
        box: deps.box,
        ...(deps.githubFetch !== undefined ? { githubFetch: deps.githubFetch } : {}),
        ...(deps.githubBaseFetch !== undefined ? { githubBaseFetch: deps.githubBaseFetch } : {}),
        ...(deps.oauthClient !== undefined ? { oauthClient: deps.oauthClient } : {}),
        ...(deps.githubAppTokenSocket !== undefined
          ? { githubAppTokenSocket: deps.githubAppTokenSocket }
          : {}),
        ...(deps.githubAppIdentity !== undefined
          ? { githubAppIdentity: deps.githubAppIdentity }
          : {}),
        ...(deps.githubApp !== undefined ? { app: deps.githubApp } : {}),
      },
      teamId,
      asked.missingPermissions,
      installationIdOf(asked.actionUrl),
    );
    if (!verified.ok) {
      if (verified.reason === 'not_connected') {
        throw new HttpError(409, `connector "${asked.name}" is not connected yet`);
      }
      const suffix =
        verified.status !== undefined
          ? ` (GitHub returned HTTP ${verified.status}). Please try again.`
          : '. GitHub could not be reached; please try again.';
      throw new HttpError(502, `Could not verify GitHub permissions${suffix}`, undefined, {
        code: 'github_permission_check_failed',
      });
    }
    if (verified.missingPermissions.length > 0) {
      throw new HttpError(
        409,
        `GitHub permissions are still missing: ${verified.missingPermissions.join(', ')}. Accept them on GitHub and try again.`,
        undefined,
        { missingPermissions: verified.missingPermissions },
      );
    }
  }
  const row = findTeamConnector(deps.db, teamId, asked.slug, asked.name, answer.connectorId);
  if (row === undefined) {
    if (asked.reason === 'permissions') {
      return settle(deps, teamId, answer.requestId, {
        status: 'connected',
        connected: { connectorId: answer.connectorId ?? asked.slug, label: asked.name },
      });
    }
    throw new HttpError(409, `connector "${asked.name}" is not connected yet`);
  }
  return settle(deps, teamId, answer.requestId, {
    status: 'connected',
    connected: { connectorId: row.id, label: row.label },
  });
}

function settle(
  deps: ChiefDeps,
  teamId: string,
  requestId: string,
  outcome: Pick<ConnectorCardContent, 'status' | 'connected'>,
): ConnectorCardContent {
  const settled = deps.db.transaction(() => {
    const { card: before, threadId, projectId } = waitingRow(deps, teamId, requestId);
    requireCoordinatorRule(deps, teamId);
    const card: ConnectorCardContent = { ...before, ...outcome, settledAt: nowMs() };
    deps.db
      .update(chiefMessage)
      .set({ content: JSON.stringify(card) })
      .where(eq(chiefMessage.id, requestId))
      .run();
    enqueueChiefStep(deps, threadId, {
      ownerMessageIds: [...card.askedFor, requestId],
      prompt: promptWithPickedProject(
        pickedProjectOf(deps.db, teamId, projectId),
        card.connected !== undefined
          ? connectorRequestConnected(card, card.connected.label)
          : connectorRequestDeclined(card),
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

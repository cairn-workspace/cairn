import {
  isReservedSecretEnvName,
  SECRET_REQUEST_CANCELLED,
  SECRET_REQUEST_NOT_SAVED,
  SECRET_REQUEST_REFUSED_PREFIX,
  type SecretRequestAnswer,
  type SecretRequestAnswered,
  secretRequestParamsSchema,
  secretRequestSaved,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { project, secret } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';

const COMPUTER_HANDOFF_POLL_MS = 250;

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

import { listedProjects, projectNotFound } from '../projects/project-scope.js';
import { createSecret, type SecretDeps, updateSecret } from './secrets.js';

export const NO_WAITING_SECRET_REQUEST = 'no Coordinator request is waiting for this secret';

type Outcome = 'saved' | 'cancelled';

interface WaitingRequest {
  teamId: string;
  projectId: string | null;
  name: string;
  outcome: Outcome | null;
}

const waitingRequests = new WeakMap<Db, Set<WaitingRequest>>();

function waitingRequestsOf(db: Db): Set<WaitingRequest> {
  let set = waitingRequests.get(db);
  if (set === undefined) {
    set = new Set<WaitingRequest>();
    waitingRequests.set(db, set);
  }
  return set;
}

function matching(
  waiting: Set<WaitingRequest>,
  teamId: string,
  projectId: string | null,
  name: string,
): WaitingRequest[] {
  return [...waiting].filter(
    (entry) =>
      entry.outcome === null &&
      entry.teamId === teamId &&
      entry.projectId === projectId &&
      entry.name === name,
  );
}

function projectTarget(db: Db, teamId: string, projectId: string) {
  return db
    .select({ id: project.id, archivedAt: project.archivedAt })
    .from(project)
    .where(and(eq(project.id, projectId), listedProjects(teamId)))
    .get();
}

export async function holdSecretRequest(
  db: Db,
  input: { teamId: string; stepId: string; params: Record<string, unknown> },
  opts: { signal?: AbortSignal; pollMs?: number } = {},
): Promise<string> {
  const parsed = secretRequestParamsSchema.safeParse(input.params);
  if (!parsed.success)
    return `${SECRET_REQUEST_REFUSED_PREFIX}${parsed.error.issues[0]?.message ?? 'invalid parameters'}`;
  const { name, scope, projectId } = parsed.data;
  if (isReservedSecretEnvName(name))
    return `${SECRET_REQUEST_REFUSED_PREFIX}secret name ${name} is reserved and cannot be granted`;
  if (projectId !== undefined) {
    const target = projectTarget(db, input.teamId, projectId);
    if (target === undefined)
      return `${SECRET_REQUEST_REFUSED_PREFIX}${projectNotFound(db, input.teamId, projectId).message}`;
    if (target.archivedAt !== null)
      return `${SECRET_REQUEST_REFUSED_PREFIX}project ${projectId} is archived; unarchive it before changing it`;
  }
  const entry: WaitingRequest = {
    teamId: input.teamId,
    projectId: projectId ?? null,
    name,
    outcome: null,
  };
  const waiting = waitingRequestsOf(db);
  waiting.add(entry);
  const pollMs = opts.pollMs ?? COMPUTER_HANDOFF_POLL_MS;
  try {
    for (;;) {
      if (entry.outcome === 'saved') return secretRequestSaved(name, scope);
      if (entry.outcome === 'cancelled') return SECRET_REQUEST_CANCELLED;
      // The step table that used to prove the asking turn was still claimed is retired; the
      // caller's abort signal is now the only liveness edge this hold can observe.
      if (opts.signal?.aborted === true) return SECRET_REQUEST_NOT_SAVED;
      await pause(pollMs, opts.signal);
    }
  } finally {
    waiting.delete(entry);
  }
}

function existingSecret(db: Db, teamId: string, projectId: string | null, name: string) {
  return db
    .select({ id: secret.id })
    .from(secret)
    .where(
      and(
        eq(secret.teamId, teamId),
        eq(secret.name, name),
        projectId === null ? isNull(secret.projectId) : eq(secret.projectId, projectId),
      ),
    )
    .get();
}

export function answerSecretRequest(
  deps: SecretDeps,
  teamId: string,
  answer: SecretRequestAnswer,
): SecretRequestAnswered {
  const entries = matching(waitingRequestsOf(deps.db), teamId, answer.projectId, answer.name);
  if (entries.length === 0) throw new HttpError(409, NO_WAITING_SECRET_REQUEST);
  if (answer.decision === 'save') {
    const existing = existingSecret(deps.db, teamId, answer.projectId, answer.name);
    if (existing === undefined)
      createSecret(deps, {
        teamId,
        projectId: answer.projectId,
        name: answer.name,
        value: answer.value,
        kind: 'secret',
      });
    else
      updateSecret(deps, teamId, existing.id, {
        value: answer.value,
        kind: 'secret',
      });
  }
  const outcome: Outcome = answer.decision === 'save' ? 'saved' : 'cancelled';
  for (const entry of entries) entry.outcome = outcome;
  return { name: answer.name };
}

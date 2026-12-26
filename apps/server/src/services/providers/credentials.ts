import { createHmac } from 'node:crypto';
import { BRAND, maskApiKey } from '@cairn/shared';
import { timingSafeBytesEqual } from '@cairn/shared/timing-safe';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { apiKey, session, todo } from '../../db/schema.js';
import { hashCredential } from '../../lib/hash.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import type { KeySecretBox } from '../../lib/secret-box.js';

export interface StepGitScope {
  projectId: string;
  buildId: string;
}

export function issueStepGitCredential(
  deps: { db: Db; box: Pick<KeySecretBox, 'keyBytes'> },
  input: { teamId: string; stepId: string; claimedAt: number | null; runEpoch?: number },
): { username: string; password: string } {
  const plaintext = `${BRAND.apiKeyPrefix}${createHmac('sha256', deps.box.keyBytes)
    .update(`step-git-key-v1\0${input.stepId}\0${input.claimedAt ?? 0}`)
    .digest('hex')
    .slice(0, 48)}`;
  const name = stepGitKeyName(input.stepId);
  const hash = hashCredential(plaintext);
  const existing = deps.db.select().from(apiKey).where(eq(apiKey.name, name)).all();
  if (
    existing.length !== 1 ||
    existing[0]?.keyHash !== hash ||
    existing[0]?.claimGeneration !== (input.runEpoch ?? input.claimedAt)
  ) {
    deps.db.delete(apiKey).where(eq(apiKey.name, name)).run();
    deps.db
      .insert(apiKey)
      .values({
        id: newRecordId(),
        teamId: input.teamId,
        name,
        gitAccess: true,
        mcpAccess: false,
        machineAccess: false,
        toolGrants: { read: [], write: [] },
        keyHash: hash,
        masked: maskApiKey(plaintext),
        createdAt: nowMs(),
        claimGeneration: input.runEpoch ?? input.claimedAt,
      })
      .run();
  }
  return { username: 'git', password: plaintext };
}

const STEP_GIT_KEY_PREFIX = 'git-step-';

function stepGitKeyName(stepId: string): string {
  return `${STEP_GIT_KEY_PREFIX}${stepId}`;
}

export function stepIdOfGitKey(name: string | null): string | null {
  return name?.startsWith(STEP_GIT_KEY_PREFIX) === true
    ? name.slice(STEP_GIT_KEY_PREFIX.length)
    : null;
}

export interface ResolvedGitAuth {
  keyId: string;
  stepScope: StepGitScope | null;
}

export function resolveGitAuth(db: Db, secretHash: Buffer): ResolvedGitAuth | null {
  return db.transaction((tx) => {
    const rows = tx
      .select({
        id: apiKey.id,
        name: apiKey.name,
        keyHash: apiKey.keyHash,
        claimGeneration: apiKey.claimGeneration,
      })
      .from(apiKey)
      .where(eq(apiKey.gitAccess, true))
      .all();
    const row = rows.find((candidate) =>
      timingSafeBytesEqual(Buffer.from(candidate.keyHash), secretHash),
    );
    if (row === undefined) return null;
    const stepId = stepIdOfGitKey(row.name);
    if (stepId === null) return { keyId: row.id, stepScope: null };
    const scoped = tx
      .select({ projectId: todo.projectId, status: session.status, runEpoch: session.runEpoch })
      .from(session)
      .innerJoin(todo, eq(todo.latestBuildId, session.id))
      .where(and(eq(session.id, stepId), eq(session.kind, 'worker')))
      .get();
    if (
      scoped === undefined ||
      scoped.projectId === null ||
      row.claimGeneration === null ||
      row.claimGeneration !== scoped.runEpoch ||
      !['opening', 'active', 'warm_idle'].includes(scoped.status)
    ) {
      return null;
    }
    return { keyId: row.id, stepScope: { projectId: scoped.projectId, buildId: stepId } };
  });
}
